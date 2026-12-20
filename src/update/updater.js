// Updates from the release server (HTTPS): check a channel's signed
// manifest, stage the release side by side under <install>/versions (its
// source archive, unpacked and checked file by file; a release published
// before the archive comes file by file, copying unchanged files from
// releases already on disk), prepare its dependencies and desktop runtime,
// then make it the channel's release. The launcher (src/main.js) starts it on
// the next launch; running copies are never modified. See src/update/versions.js.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, copyFileSync, createReadStream, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync,
  renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { removeTreeSync } from "../core/remove-tree.js";
import { basename, dirname, join, resolve } from "node:path";
import { CONFIG_DIR } from "../constants.js";
import { removeUnusedFiles, removeUnusedModules, trimPdfDistribution } from "./unused-modules.js";
import { elevatedPowerShellHost, powerShellChildEnv, windowsSystemTool } from "../windows-system.js";
import { asNodeEnvironment } from "../launcher-executable.js";
import { pause } from "../core/wait.js";
import { recordDiagnostic } from "../diagnostics.js";
import { renameWithRetry } from "../store-file.js";
import { downloadBuffer, retrieve as transportRetrieve } from "./transport.js";
import { verifyRelease, MAX_SIGNATURE_CHARS } from "./signing.js";
import { currentRelease, isExpired, isNewer, parseChannelManifest, sameCommit, MAX_CHANNEL_MANIFEST_BYTES } from "./release.js";
import { readEnvelope, updateSources, MAX_ENVELOPE_BYTES } from "./release-envelope.js";
import { outranksAcrossChannels, preferredRelease } from "./version-scheme.js";
import { CHANNELS, channelCommit, COMPLETE_MARKER, isCompleteVersion, readActive, runningCommits, runningRecordsKnown, validCommit, versionPath, versionsDir, writeActive } from "./versions.js";
import { readEnv } from "../env-names.js";
import { launcherNodeVersion, releaseNodeHold } from "../node-floor.js";

// The format-2 release tree on the Orion website (channels/, source/,
// objects/, modules/, models/). Releases are read first from the format-3
// envelopes beside it, with their files on GitHub Releases, and from this
// tree when there is none (updateSources, src/update/release-envelope.js).
// ORION_UPDATE_URL (or EDITH_UPDATE_URL) overrides it (https:// or http://),
// and every other address with it.
export const DEFAULT_UPDATE_URL = "https://agent.ascii.computer/content/";
export const UPDATES_DIR = join(CONFIG_DIR, "updates");
export const LAST_UPDATE_PATH = join(UPDATES_DIR, "last-update.json");
const DOWNLOAD_CONCURRENCY = 6;
const EMPTY_SHA256 = createHash("sha256").digest("hex");

export function updateBaseUrl(env = process.env) {
  const url = readEnv(env, "UPDATE_URL")?.trim() || DEFAULT_UPDATE_URL;
  return url.endsWith("/") ? url : `${url}/`;
}

// Why this copy cannot install updates itself, or null. install: the
// install folder's own release (currentRelease of the install root).
export function installBlocker(install, env = process.env) {
  if (install.checkout) return "This copy is a git checkout. Update it with git pull instead.";
  if (!readEnv(env, "NODE")) return "Start Orion from its shortcut to install updates.";
  return null;
}

export function hashFile(path, { signal } = {}) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const hash = createHash("sha256");
    let size = 0;
    // 8 MiB chunks: the default 64 KiB makes a 158 MB file take many seconds.
    // Settled once the file is closed, not at its end: on Windows a file still
    // open when the caller removes it stays in its folder until it closes.
    let ended = false, failure = null;
    createReadStream(path, { highWaterMark: 8 << 20, signal }).on("data", (chunk) => { hash.update(chunk); size += chunk.length; })
      .once("end", () => { ended = true; })
      .once("error", error => { failure = error; })
      .once("close", () => {
        if (signal?.aborted) reject(signal.reason);
        else if (failure || !ended) reject(failure ?? new Error(`${path} was closed before it was read whole.`));
        else resolve({ size, sha256: hash.digest("hex") });
      });
  });
}

// Streams the file through `retrieve`, hashing as it arrives.
async function streamToFile(url, partial, manifest, { retrieve, onProgress, signal }) {
  const hash = createHash("sha256");
  const output = openSync(partial, "w", 0o600);
  let received = 0;
  try {
    await retrieve(url, (chunk) => {
      hash.update(chunk);
      for (let offset = 0; offset < chunk.length;) offset += writeSync(output, chunk, offset);
      received += chunk.length;
      onProgress({ phase: "downloading", received, total: manifest.size });
    }, { maxBytes: manifest.size, signal });
  } finally { closeSync(output); }
  return { size: received, sha256: hash.digest("hex") };
}

// Downloads manifest.file (relative to baseUrl, or manifest.url when a
// format-3 manifest gave the file's release asset) to path, checking its size
// and SHA-256 against the signed manifest before it is kept.
// downloadFile(url, path, options), when given (curl.exe on Windows), writes
// the file itself; it is hashed after. Its options carry the expected size
// (maxBytes) and sha256, so the update task can take the file from its inbox
// (src/update/update-inbox.js). mismatch: the error for a bad file.
export async function downloadRelease(manifest, path, { baseUrl = updateBaseUrl(), retrieve = transportRetrieve, downloadFile = null,
  onProgress = () => {}, signal, mismatch = "The downloaded release did not match its signed checksum, so it was discarded. Try again." } = {}) {
  signal?.throwIfAborted();
  const partial = `${path}.part`;
  const url = manifest.url ?? `${baseUrl}${manifest.file}`;
  let result;
  try {
    if (downloadFile) {
      await downloadFile(url, partial, { maxBytes: manifest.size, sha256: manifest.sha256, signal,
        onProgress: ({ received }) => onProgress({ phase: "downloading", received, total: manifest.size }) });
      result = await hashFile(partial, { signal });
    } else {
      result = await streamToFile(url, partial, manifest, { retrieve, onProgress, signal });
    }
    signal?.throwIfAborted();
    if (result.size !== manifest.size || result.sha256 !== manifest.sha256) throw new Error(mismatch);
    renameSync(partial, path);
  } catch (error) {
    rmSync(partial, { force: true });
    throw error;
  }
}

// Unpacks a zip with Windows' own tar.exe (much faster than Expand-Archive),
// falling back to Expand-Archive; unzip elsewhere. What a failed tar.exe left
// is cleared before the fallback only from a folder that was empty: files
// already there (the release, when its dependencies are unpacked beside it)
// are not this function's to remove, and Expand-Archive overwrites (#630).
export function extractZip(archive, destination, { run = spawnSync, env = process.env, platform = process.platform, exists = existsSync } = {}) {
  mkdirSync(destination, { recursive: true });
  const wasEmpty = readdirSync(destination).length === 0;
  const options = { encoding: "utf8", windowsHide: true, timeout: 600_000, maxBuffer: 4_000_000 };
  const failure = (result) => (result.error?.message || result.stderr || `exit ${result.status}`).trim();
  if (platform !== "win32") {
    const result = run("unzip", ["-q", "-o", archive, "-d", destination], options);
    if (result.error || result.status !== 0) throw new Error(`Could not unpack ${basename(archive)}: ${failure(result)}`);
    return "unzip";
  }
  // From System32 as Windows reports it, never %SystemRoot%: this runs elevated (#940).
  const tar = windowsSystemTool("tar.exe");
  let tarFailure = "tar.exe is not available";
  if (exists(tar)) {
    const result = run(tar, ["-xf", archive, "-C", destination], options);
    if (!result.error && result.status === 0) return "tar";
    tarFailure = `tar.exe: ${failure(result)}`;
    if (wasEmpty) {
      removeTreeSync(destination, { maxRetries: 5, retryDelay: 200 });
      mkdirSync(destination, { recursive: true });
    }
  }
  // PowerShell 7 when installed (src/windows-system.js): Windows PowerShell
  // 5.1 may be blocked by policy. This runs elevated too, so PowerShell 7 is
  // looked for under the Program Files Windows names (#945).
  const host = elevatedPowerShellHost(exists);
  const result = run(host.path, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
    "$ErrorActionPreference = 'Stop'; Expand-Archive -LiteralPath $env:ORION_ZIP -DestinationPath $env:ORION_DEST -Force"],
  { ...options, env: powerShellChildEnv(host, { ...env, ORION_ZIP: archive, ORION_DEST: destination }) });
  if (result.error || result.status !== 0) throw new Error(`Could not unpack ${basename(archive)} (${tarFailure}; Expand-Archive: ${failure(result)}).`);
  return "Expand-Archive";
}

// The lockfile's dependencies, without Orion's own version, so a version
// bump alone does not change which node_modules a release uses.
export function lockFingerprint(path) {
  if (!existsSync(path)) return null;
  const text = readFileSync(path, "utf8");
  try {
    const lock = JSON.parse(text);
    delete lock.version;
    if (lock.packages?.[""]) delete lock.packages[""].version;
    return createHash("sha256").update(JSON.stringify(lock)).digest("hex");
  } catch { return createHash("sha256").update(text).digest("hex"); }
}

const NPM_OUTPUT_CHARS = 20_000;
const NPM_ERROR_LINES = 12;

// Runs a program without blocking (a progress line keeps redrawing).
// Resolves { status, error, output }: the exit code (null when it could not
// start or was stopped) and the end of what it wrote.
function runQuietly(command, args, options, run = spawn) {
  return new Promise((done) => {
    let output = "";
    const keep = (chunk) => { output = `${output}${chunk}`.slice(-NPM_OUTPUT_CHARS); };
    const child = run(command, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"], ...options });
    child.stdout?.on("data", keep);
    child.stderr?.on("data", keep);
    child.once("error", (error) => done({ status: null, error, output }));
    child.once("close", (status) => done({ status, error: null, output }));
  });
}

// npm ci in directory (package.json and package-lock.json only). Needs
// registry access; used only when no prebuilt node_modules fits.
export async function installModules(directory, node, run = spawn) {
  // Windows keeps npm beside node.exe; Linux and macOS keep it under ../lib.
  const npm = node && [join(dirname(node), "node_modules", "npm", "bin", "npm-cli.js"),
    join(dirname(node), "..", "lib", "node_modules", "npm", "bin", "npm-cli.js")].find((candidate) => existsSync(candidate));
  if (!npm) throw new Error("npm was not found next to Node.js, so the dependencies could not be installed.");
  // The desktop runtime (Windows) runs npm as Node; it has no npm of its own, so npm comes from a Node.js beside it, if any.
  const result = await runQuietly(node, [npm, "ci", "--omit=dev", "--no-audit", "--no-fund"], { cwd: directory, timeout: 900_000, env: asNodeEnvironment(node) }, run);
  if (result.status === 0) {
    const modules = join(directory, "node_modules");
    removeUnusedModules(modules);
    trimPdfDistribution(modules);
    removeUnusedFiles(modules);
    return;
  }
  // npm's own last lines say why (no registry access, a proxy, a full disk).
  const reason = (result.error?.message || result.output).trim().split(/\r?\n/).slice(-NPM_ERROR_LINES).join("\n");
  throw new Error(`npm ci failed, so nothing was installed. This computer needs access to the npm registry (or your proxy or mirror).${reason ? `\n${reason}` : ""}`);
}

// --- Checking ---------------------------------------------------------------

// How long to wait before reading a manifest and its signature again when
// they did not match: a publish replaces the two files one after the other.
export const SIGNATURE_RETRY_MS = 3_000;

// The file at url when its signature (url.sig) verifies. A pair that does
// not match is read once more, after retryMs, before it is refused.
async function downloadSigned(url, { download, maxBytes, publicKeys, signal, retryMs = SIGNATURE_RETRY_MS }) {
  for (let attempt = 1; ; attempt++) {
    const bytes = await download(url, { maxBytes, signal });
    const signature = await download(`${url}.sig`, { maxBytes: MAX_SIGNATURE_CHARS, signal });
    if (verifyRelease(bytes, signature.toString("utf8"), publicKeys)) return bytes;
    if (attempt >= 2) {
      throw new Error("The release on the update server is not signed by the Orion release key, so it was not used. Ask whoever publishes Orion to republish it.");
    }
    await pause(retryMs, signal);
  }
}

// The channel's format-3 envelope (releases/<channel>.json), its signature
// checked: the release, with an address on each file it downloads. Rejects
// with error.notFound when there is none.
async function envelopeManifest(channel, { sources, download, publicKeys, signal }) {
  const bytes = await download(`${sources.releases}${channel}.json`, { maxBytes: MAX_ENVELOPE_BYTES, signal });
  return readEnvelope(bytes, channel, { publicKeys, assetBase: sources.assets });
}

// The channel's format-2 manifest (channels/<channel>.json and its .sig).
async function contentManifest(channel, { sources, download, publicKeys, signal, signatureRetryMs }) {
  const bytes = await downloadSigned(`${sources.content}channels/${channel}.json`, { download, maxBytes: MAX_CHANNEL_MANIFEST_BYTES, publicKeys, signal,
    ...(signatureRetryMs === undefined ? {} : { retryMs: signatureRetryMs }) });
  return parseChannelManifest(bytes, channel);
}

// One channel's newest release, or null if the server has no manifest for
// the channel: its format-3 envelope, else (while releases move to GitHub,
// until 27.2) its format-2 manifest. Throws when it has expired
// (error.expired), is malformed or is not signed. Only channel manifests are
// read: they expire, so a server cannot keep serving an old release forever.
export async function channelManifest(channel, { baseUrl = updateBaseUrl(), download = downloadBuffer, publicKeys, signal, now = Date.now(), signatureRetryMs } = {}) {
  const options = { sources: updateSources(baseUrl), download, publicKeys, signal, signatureRetryMs };
  let manifest;
  try { manifest = await envelopeManifest(channel, options); }
  catch (error) {
    if (!error.notFound) throw error;
    try { manifest = await contentManifest(channel, options); }
    catch (fallbackError) {
      if (fallbackError.notFound) return null;
      throw fallbackError;
    }
  }
  if (isExpired(manifest, now)) {
    throw Object.assign(new Error(`The ${channel} release information on the update server expired on ${manifest.expires.slice(0, 10)}, so it was not used. Ask whoever publishes Orion to republish it.`), { expired: true });
  }
  return manifest;
}

const releasedAt = (manifest) => Date.parse(manifest?.releasedAt ?? "") || 0;

// Beta reads two manifests, so one that is missing or has expired leaves the
// other: a channel nothing was published to for a while does not stop the
// other channel's releases. An expired manifest is never the answer itself.
async function publishedReleases(channel, options) {
  const unpublished = () => new Error(`No Orion release has been published at ${options.baseUrl ?? updateBaseUrl()} yet.`);
  if (channel !== "beta") {
    const stable = await channelManifest("stable", options);
    if (!stable) throw unpublished();
    return { stable, beta: null };
  }
  const expired = {};
  const usable = async (name) => {
    try { return await channelManifest(name, options); }
    catch (error) {
      if (!error.expired) throw error;
      expired[name] = error;
      return null;
    }
  };
  const stable = await usable("stable");
  const beta = await usable("beta");
  if (!stable && !beta) throw expired.beta ?? expired.stable ?? unpublished();
  return { stable, beta };
}

// A new installation follows the preferred release across its channels.
export async function latestForChannel(channel, options = {}) {
  const { stable, beta } = await publishedReleases(channel, options);
  return preferredRelease(stable, beta);
}

function updateTarget(stable, beta, installed) {
  const preferred = preferredRelease(stable, beta);
  // Do not roll back only to reinstall the very same commit from beta.
  if (sameCommit(preferred.commit, installed.commit)) return preferred;
  // A promoted stable build can outrank both live releases after a stable
  // rollback. Apply that rollback first. Otherwise the older beta is refused
  // on every check, or discarded during activation in favour of stale stable.
  if (installed.channel === "stable" && stable && beta && isNewer(stable, installed) &&
      preferredRelease(installed, beta) === installed) return stable;
  return preferred;
}

// Whether a copy running installed should take latest: a later published
// release of another commit (isNewer, as every copy decides inside a
// channel, so a rollback reaches it), or another channel's release that
// outranks it by version (a beta copy that ran a stable fix goes back to
// beta's higher version).
export function isUpdate(latest, installed) {
  return isNewer(latest, installed) || (!sameCommit(latest.commit, installed.commit) && outranksAcrossChannels(latest, installed));
}

// The folder a channel runs from: its complete release, else the install
// folder's own copy.
export function channelRoot(root, channel, active = readActive(root)) {
  const commit = channelCommit(active, channel);
  const directory = commit ? versionPath(root, commit) : null;
  return directory && isCompleteVersion(directory) ? directory : resolve(root);
}

// { latest, installed, available, held } for a channel of the install at
// root. held: why a newer release is not staged, else null (available is
// then false): it needs a newer Node.js than the one that starts Orion
// here (#833). options.nodeVersion: that Node.js (default
// launcherNodeVersion; null when not known, which holds nothing).
export async function checkChannel(root, channel, options = {}) {
  const { stable, beta } = await publishedReleases(channel, options);
  const installed = currentRelease(channelRoot(root, channel));
  const latest = updateTarget(stable, beta, installed);
  const newer = isUpdate(latest, installed);
  const nodeVersion = "nodeVersion" in options ? options.nodeVersion : launcherNodeVersion({ env: options.env ?? process.env });
  const held = newer ? releaseNodeHold(latest, nodeVersion) : null;
  return { latest, installed, available: newer && !held, held };
}

// --- Staging ----------------------------------------------------------------

const modulesRoot = (root) => join(versionsDir(root), "modules");

function isLink(path) {
  try { return lstatSync(path).isSymbolicLink(); } catch { return false; }
}

// Removes a staged or old release. Its node_modules is a link to a shared
// set: removeTreeSync removes the link itself, never the shared files.
export function removeTree(directory) {
  removeTreeSync(directory, { maxRetries: 5, retryDelay: 200 });
}

function linkDirectory(target, path) {
  if (isLink(path)) unlinkSync(path);
  symlinkSync(target, path, process.platform === "win32" ? "junction" : "dir");
}

// Copies a file from a release already on disk when one has the same path
// and content. A source of the right size but other content (a version
// number changed in place) is passed over before anything is copied: a
// copy removed again can stay pending deletion on Windows while another
// program (an antivirus scan) holds it, and the next copy to that name then
// fails (EPERM, seen with the desktop runtime's Node). The copy is verified
// too, not only the source.
async function copyFromLocal(file, trees, destination) {
  for (const tree of trees) {
    const source = join(tree, ...file.path.split("/"));
    try { if (!statSync(source).isFile() || statSync(source).size !== file.size) continue; } catch { continue; }
    try { if ((await hashFile(source)).sha256 !== file.sha256) continue; } catch { continue; }
    copyFileSync(source, destination);
    if ((await hashFile(destination)).sha256 === file.sha256) return true;
    rmSync(destination, { force: true });
    return false;
  }
  return false;
}

// Runs work(item, signal) over items, `limit` at a time. When one fails the
// others are cancelled, and its error is thrown only once every worker has
// ended: nothing is still downloading into staging when the caller removes
// it and gives up the staging lock.
async function inParallel(items, limit, signal, work) {
  const stop = new AbortController();
  const either = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
  let next = 0, failure = null;
  const worker = async () => {
    while (next < items.length && !either.aborted) {
      try { await work(items[next++], either); }
      catch (error) {
        failure ??= { error };
        stop.abort(error);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  if (failure) throw failure.error;
  signal?.throwIfAborted();
}

// Writes every listed file into staging: from a release on disk when it is
// unchanged, else from objects/<sha256> on the server. Returns counts.
async function gatherFiles(manifest, staging, { trees, baseUrl, retrieve, downloadFile, onProgress, signal }) {
  const missing = [];
  let copied = 0;
  for (const file of manifest.files) {
    signal?.throwIfAborted();
    const destination = join(staging, ...file.path.split("/"));
    mkdirSync(dirname(destination), { recursive: true });
    if (file.size === 0 && file.sha256 === EMPTY_SHA256) { writeFileSync(destination, ""); continue; }
    if (await copyFromLocal(file, trees, destination)) copied++;
    else missing.push({ ...file, destination });
  }
  // One download per distinct content; duplicates are copied from it.
  const bySha = new Map();
  for (const file of missing) bySha.set(file.sha256, [...(bySha.get(file.sha256) ?? []), file]);
  const unique = [...bySha.values()];
  const total = unique.reduce((sum, [file]) => sum + file.size, 0);
  const progress = new Map();
  const report = () => onProgress({ phase: "downloading", received: [...progress.values()].reduce((sum, value) => sum + value, 0), total });
  report();
  await inParallel(unique, DOWNLOAD_CONCURRENCY, signal, async ([first, ...duplicates], stopSignal) => {
    await downloadRelease({ file: `objects/${first.sha256}`, size: first.size, sha256: first.sha256 }, first.destination, {
      baseUrl, retrieve, downloadFile, signal: stopSignal, onProgress: ({ received }) => { progress.set(first.sha256, received); report(); },
      mismatch: `A downloaded file (${first.path}) did not match its signed checksum, so nothing was installed. Try again.`,
    });
    progress.set(first.sha256, first.size);
    report();
    for (const duplicate of duplicates) copyFileSync(first.destination, duplicate.destination);
  });
  return { copied, downloaded: unique.length, bytes: total };
}

// Throws unless directory holds exactly the listed files (no more, no fewer,
// nothing but regular files and folders), each with its signed size and SHA-256.
export async function checkReleaseTree(directory, files, { signal } = {}) {
  const wrong = (why) => new Error(`The downloaded release ${why}, so nothing was installed. Try again.`);
  const listed = new Map(files.map((file) => [file.path, file]));
  const found = [];
  const walk = (folder, prefix) => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(join(folder, entry.name), path);
      else if (entry.isFile()) found.push(path);
      else throw wrong(`holds ${path}, which is not a plain file`);
    }
  };
  walk(directory, "");
  for (const path of found) {
    signal?.throwIfAborted();
    const file = listed.get(path);
    if (!file) throw wrong(`holds ${path}, which its signed manifest does not list`);
    listed.delete(path);
    const actual = await hashFile(join(directory, ...path.split("/")), { signal });
    if (actual.size !== file.size || actual.sha256 !== file.sha256) throw wrong(`file ${path} did not match its signed checksum`);
  }
  if (listed.size) throw wrong(`is missing ${[...listed.keys()][0]}`);
}

// Every file of the release from its source archive: one download checked
// against the signed size and SHA-256, unpacked into staging, then the
// unpacked tree checked against the signed file list. sourceArchive: the
// archive already on disk (the installer downloaded it to run this code);
// it is checked again here and left where it is.
async function unpackSource(manifest, staging, { sourceArchive, baseUrl, retrieve, downloadFile, onProgress, signal, extract }) {
  const local = sourceArchive ? await hashFile(sourceArchive, { signal }).catch(() => null) : null;
  signal?.throwIfAborted();
  const reuse = local?.size === manifest.source.size && local?.sha256 === manifest.source.sha256;
  const archive = reuse ? sourceArchive : `${staging}.zip`;
  try {
    if (!reuse) {
      await downloadRelease(manifest.source, archive, { baseUrl, retrieve, downloadFile, onProgress, signal,
        mismatch: "The downloaded release did not match its signed checksum, so nothing was installed. Try again." });
    }
    signal?.throwIfAborted();
    onProgress({ phase: "unpacking" });
    extract(archive, staging);
  } finally { if (!reuse) rmSync(archive, { force: true }); }
  await checkReleaseTree(staging, manifest.files, { signal });
  return { copied: 0, downloaded: reuse ? 0 : 1, bytes: reuse ? 0 : manifest.source.size };
}

// Writes every file of the release into staging (an empty folder), each
// checked against the signed manifest: its source archive, or for a release
// published before the archive, file by file (copying unchanged files from
// `trees`). Returns { copied, downloaded, bytes }.
export async function writeReleaseFiles(manifest, staging, { trees = [], sourceArchive = null, baseUrl = updateBaseUrl(), retrieve = transportRetrieve,
  downloadFile = null, onProgress = () => {}, signal, extract = extractZip } = {}) {
  const common = { baseUrl, retrieve, downloadFile, onProgress, signal, extract };
  return manifest.source ? unpackSource(manifest, staging, { ...common, sourceArchive }) : gatherFiles(manifest, staging, { ...common, trees });
}

// node_modules in folder (which holds the release's package.json and
// package-lock.json): the release's prebuilt archive for this platform when
// it was built from this lockfile (fingerprint), else npm ci. Returns
// "prebuilt" or "npm".
export async function addModules(manifest, fingerprint, folder, { baseUrl = updateBaseUrl(), retrieve = transportRetrieve, downloadFile = null,
  onProgress = () => {}, signal, extract = extractZip, install = installModules, node, platformKey = `${process.platform}-${process.arch}` } = {}) {
  const build = fingerprint && manifest.modules?.fingerprint === fingerprint ? manifest.modules.builds?.[platformKey] : null;
  if (!build) {
    onProgress({ phase: "installing dependencies" });
    signal?.throwIfAborted();
    await install(folder, node);
    signal?.throwIfAborted();
    return "npm";
  }
  const archive = `${folder}.modules.zip`;
  try {
    await downloadRelease(build, archive, { baseUrl, retrieve, downloadFile, signal,
      onProgress: (progress) => onProgress({ ...progress, phase: "downloading dependencies" }),
      mismatch: "The downloaded dependencies did not match their signed checksum, so nothing was installed. Try again." });
    onProgress({ phase: "unpacking dependencies" });
    signal?.throwIfAborted();
    extract(archive, folder);
  } finally { rmSync(archive, { force: true }); }
  if (!existsSync(join(folder, "node_modules"))) throw new Error("The downloaded dependencies archive has no node_modules folder.");
  return "prebuilt";
}

// node_modules for the staged release: a shared set for its lockfile,
// reused when another release has it, else unpacked from the release's
// prebuilt archive, else installed with npm ci. Returns where it came from.
async function prepareModules(manifest, staging, { root, baseUrl, retrieve, downloadFile, onProgress, signal, extract, install, node, platformKey }) {
  const fingerprint = lockFingerprint(join(staging, "package-lock.json"));
  if (!fingerprint) return "none";
  const shared = join(modulesRoot(root), fingerprint);
  let source = "shared";
  if (!existsSync(join(shared, COMPLETE_MARKER))) {
    const rootModules = join(root, "node_modules");
    if (lockFingerprint(join(root, "package-lock.json")) === fingerprint && existsSync(rootModules) && !isLink(rootModules)) {
      linkDirectory(rootModules, join(staging, "node_modules"));
      return "install_folder";
    }
    const building = join(modulesRoot(root), `.staging-${fingerprint}`);
    removeTree(building);
    mkdirSync(building, { recursive: true });
    try {
      copyFileSync(join(staging, "package.json"), join(building, "package.json"));
      copyFileSync(join(staging, "package-lock.json"), join(building, "package-lock.json"));
      source = await addModules(manifest, fingerprint, building, { baseUrl, retrieve, downloadFile, onProgress, signal, extract, install, node, platformKey });
      signal?.throwIfAborted();
      writeFileSync(join(building, COMPLETE_MARKER), `${fingerprint}\n`);
      removeTree(shared);
      renameWithRetry(building, shared);
    } catch (error) {
      removeTree(building);
      throw error;
    }
  }
  linkDirectory(join(shared, "node_modules"), join(staging, "node_modules"));
  return source;
}

const releaseStamp = (manifest) => ({ version: manifest.version, commit: manifest.commit, releasedAt: manifest.releasedAt, channel: manifest.channel });
const stampText = (stamp) => `${JSON.stringify(stamp, null, 2)}\n`;

// release.json of a copy of the release (currentRelease in release.js reads it).
export function writeReleaseStamp(directory, manifest) {
  writeFileSync(join(directory, "release.json"), stampText(releaseStamp(manifest)));
}

// release.json of a release already on disk, from the manifest that uses it
// now: a beta promoted to stable, or a release published again, keeps its
// commit but not its version, channel or date (#925). Replaced in one step,
// and only when it says something else: a running copy may read it.
function restampRelease(directory, manifest) {
  const path = join(directory, "release.json");
  const stamp = releaseStamp(manifest);
  let saved = null;
  try { saved = JSON.parse(readFileSync(path, "utf8")); } catch { /* missing or unreadable: written below */ }
  if (saved && Object.entries(stamp).every(([key, value]) => saved[key] === value)) return;
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(temporary, stampText(stamp));
    renameWithRetry(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

// Stages a release into versions/<commit>. Returns { directory, reused,
// modules } (modules: where its node_modules came from, when staged now). A
// release already there is reused, its release.json rewritten from manifest.
// options: root (install folder), trees (folders to copy unchanged files
// from), sourceArchive (the release's source archive already on disk),
// baseUrl, retrieve, downloadFile, onProgress, signal, env, extract,
// install, platformKey, prepareRuntime(manifestPath, { onProgress, signal }),
// record (diagnostics).
export async function stageVersion(manifest, { root, trees = [], sourceArchive = null, baseUrl = updateBaseUrl(), retrieve = transportRetrieve, downloadFile = null,
  onProgress = () => {}, signal, env = process.env, extract = extractZip, install = installModules,
  platformKey = `${process.platform}-${process.arch}`, prepareRuntime = null, record = recordDiagnostic } = {}) {
  signal?.throwIfAborted();
  const commit = validCommit(manifest.commit);
  if (!commit) throw new Error("The release manifest has an invalid commit.");
  const directory = versionPath(root, commit);
  if (isCompleteVersion(directory)) {
    restampRelease(directory, manifest);
    return { directory, reused: true };
  }
  const staging = join(versionsDir(root), `.staging-${commit}`);
  removeTree(staging);
  mkdirSync(staging, { recursive: true });
  const timed = async (phase, work) => {
    signal?.throwIfAborted();
    const started = Date.now();
    const result = await work();
    record("update_stage", { phase, duration_ms: Date.now() - started, ...(result && typeof result === "object" ? result : {}) });
    return result;
  };
  const common = { root, baseUrl, retrieve, downloadFile, onProgress, signal, extract };
  try {
    const localTrees = [...new Set([...trees, root, ...completeVersions(root)].map((tree) => resolve(tree)))];
    await timed("files", async () => {
      const counts = await writeReleaseFiles(manifest, staging, { ...common, trees: localTrees, sourceArchive });
      return { count: counts.downloaded, items: counts.copied, bytes: counts.bytes };
    });
    const modules = await timed("dependencies", async () => ({ source: await prepareModules(manifest, staging, { ...common, install, node: readEnv(env, "NODE"), platformKey }) }));
    if (prepareRuntime && existsSync(join(staging, "src", "desktop", "electron-runtime.json"))) {
      await timed("runtime", async () => {
        await prepareRuntime(join(staging, "src", "desktop", "electron-runtime.json"), {
          signal, onProgress: (progress) => onProgress({ ...progress, phase: "downloading runtime" }) });
      });
    }
    // A dependency install or runtime preparation can finish after the
    // caller cancelled. Never publish the staging folder in that case.
    signal?.throwIfAborted();
    writeReleaseStamp(staging, manifest);
    writeFileSync(join(staging, COMPLETE_MARKER), `${JSON.stringify({ commit, staged: new Date().toISOString(), modules: modules.source })}\n`);
    removeTree(directory);
    renameWithRetry(staging, directory);
    return { directory, reused: false, modules: modules.source };
  } catch (error) {
    // The error that stopped the update is the one to report, also when the
    // half-staged folder cannot be removed now; pruneVersions removes it later.
    try { removeTree(staging); } catch { /* still in use */ }
    throw error;
  }
}

export function completeVersions(root) {
  let names = [];
  try { names = readdirSync(versionsDir(root)); } catch { return []; }
  return names.filter(validCommit).map((name) => versionPath(root, name)).filter(isCompleteVersion);
}

// Beta runs the preferred of the two channels' releases (preferredRelease),
// but the launcher (an install keeps the one it was installed with) starts
// beta's own release whenever active.json names one. So a beta release that
// stable has overtaken stops being beta's: beta then runs stable's, and the
// old one is pruned. Without both release dates nothing changes.
function withoutOvertakenBeta(root, active) {
  if (!active.beta || active.beta === active.stable) return active;
  const betaFolder = versionPath(root, active.beta);
  const beta = isCompleteVersion(betaFolder) ? currentRelease(betaFolder) : null;
  const stable = currentRelease(channelRoot(root, "stable", active));
  if (!releasedAt(beta) || !releasedAt(stable)) return active;
  // A beta pointer to a promoted stable release follows stable's rollbacks.
  if (beta.channel === "stable" && isNewer(stable, beta)) return { ...active, beta: null };
  return preferredRelease(beta, stable) === stable ? { ...active, beta: null } : active;
}

// previous for each channel whose release changes from `before` to `after`:
// the release it ran until now. A channel that keeps its release keeps its
// previous one.
function withPrevious(before, after) {
  const previous = { ...before.previous };
  for (const channel of CHANNELS) {
    const was = channelCommit(before, channel), now = channelCommit(after, channel);
    if (was && was !== now) previous[channel] = was;
  }
  return { ...after, previous };
}

// Makes a staged release the channel's release. A stable release that a
// beta user receives (it was newer than beta) also becomes stable's. The
// release each changed channel ran until now is kept as its previous one.
export function activateVersion(root, channel, manifest, { resultPath = LAST_UPDATE_PATH } = {}) {
  const before = readActive(root);
  const active = { ...before };
  active[channel] = manifest.commit;
  if (manifest.channel === "stable") active.stable = manifest.commit;
  const written = writeActive(root, withPrevious(before, withoutOvertakenBeta(root, active)), renameWithRetry);
  try {
    mkdirSync(dirname(resultPath), { recursive: true });
    writeFileSync(resultPath, JSON.stringify({ ok: true, to: manifest.commit, version: manifest.version, channel, at: new Date().toISOString() }, null, 2));
  } catch { /* the record is informational */ }
  return written;
}

export function selectChannel(root, channel) {
  return writeActive(root, withoutOvertakenBeta(root, { ...readActive(root), channel }), renameWithRetry);
}

// Removes releases no channel uses or used last, and no live process runs,
// and node_modules sets no remaining release links to. keep: more commits to
// keep. A copy without running records to rely on (runningRecordsKnown)
// cannot tell which releases are in use, so no release is removed in that
// run: disk space is cheaper than removing one a user runs. Returns the
// folders of the releases that remain. Call it while holding lockStaging.
export function pruneVersions(root, { keep = [], isAlive } = {}) {
  const active = readActive(root);
  const known = runningRecordsKnown(root);
  const kept = new Set([active.stable, active.beta, active.previous.stable, active.previous.beta,
    ...runningCommits(root, isAlive ? { isAlive } : {}), ...keep].filter(Boolean));
  let names = [];
  try { names = readdirSync(versionsDir(root)); } catch { return []; }
  for (const name of names) {
    if ((known && validCommit(name) && !kept.has(name)) || name.startsWith(".staging-")) {
      try { removeTree(versionPath(root, name)); } catch { /* in use: next time */ }
    }
  }
  const remaining = completeVersions(root);
  const usedModules = new Set();
  for (const directory of remaining) {
    try { usedModules.add(basename(dirname(realpathSync(join(directory, "node_modules"))))); } catch { /* none */ }
  }
  let sets = [];
  try { sets = readdirSync(modulesRoot(root)); } catch { /* none */ }
  for (const name of sets) {
    if (!usedModules.has(name)) {
      try { removeTree(join(modulesRoot(root), name)); } catch { /* in use: next time */ }
    }
  }
  return remaining;
}

export function lastUpdateResult(path = LAST_UPDATE_PATH) {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; }
}
