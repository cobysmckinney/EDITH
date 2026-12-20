// Builds a release of the last commit in two steps, with the signing of its
// PowerShell scripts between them (docs/github-releases-plan.md, 3.2 step 4):
//
//   --stage  checks the tree is committed and the desktop runtime is
//            published, stamps the version, and writes release/build/:
//              stage.json         what was decided: channel, version, tag,
//                                 commit, the previous release, dependencies
//              tree/<path>        the application bundle, entry points and assets
//              modules/<name>     a dependencies archive built here (npm ci),
//                                 when no published one fits the lockfile
//              to-sign.txt        the PowerShell scripts (.ps1, .psm1, .psd1)
//                                 of tree/, one per line, relative to this
//                                 file: the Artifact Signing action's
//                                 files-catalog
//   (the scripts are signed in place: the release workflow's Artifact
//   Signing action, or signStaged below with SignTool on the desktop)
//   --seal   checks the signatures (--sign: every listed script must carry a
//            valid one), then writes release/build/release/:
//              source-<sha256>.zip          the source archive (scripts/zip.js)
//              unsigned.json                the format-2 manifest without its
//                                           dates and signature, and the
//                                           release assets that hold its files
//            and release/build/deps/modules-<os-arch>-<sha256:16>.zip, a
//            dependencies archive built here, for the deps-<fingerprint:12>
//            release.
//   scripts/release-sign.js then signs both manifests (format 2 and the
//   format-3 envelope) in a job that holds the release key and runs no npm
//   code.
//
// Usage: node scripts/release-build.js --stage [--channel stable|beta] [--tag <tag>] [--fix]
//          [--platform win32-x64[,linux-x64...]] [--override-version <v> | --expect-version <v>]
//          [--state <release-state checkout>] [--out <folder>]
//        node scripts/release-build.js --seal [--sign | --no-sign] [--out <folder>]
//        node scripts/release-build.js --print-version [--channel stable|beta] [--fix] [--state <folder>]
//   --state     what the channels serve is read from a checkout of the
//               release-state branch (scripts/release-state.js) instead of
//               the live release tree; a published dependencies archive is
//               then reused only when a GitHub release holds it
//   --platform  the <os>-<arch> builds of node_modules to include (default: this
//               computer's). Another platform's is installed with npm ci --os/--cpu:
//               every native dependency is a prebuilt optional package, so a Linux
//               computer builds the same win32-x64 set Windows does. Native
//               binaries are not signed (owner decision G).
//   --fix       a stable fix: the live stable's line with the next fix number
//               (27.1.0 gives 27.1.1); without it a stable is the first
//               release of the line package.json names (27.1.0-beta gives 27.1.0)
//   The version is stamped here, never typed (scripts/release-version.js:
//   betas 27.2.0-beta.<Pacific YYYYMMDD>[.k]), and goes into the manifest
//   only; a version that breaks a guard there is refused.
//   --override-version <v>  publish exactly <v>, past the guards
//   --expect-version <v>    refuse unless the stamp is <v> (a tag names it)
//   --print-version         print the version a release would get, and stop
//   Release notes (scripts/release-notes.js): a stable's are its committed
//   docs/releases/<X.Y>.md (<X.Y.Z>.md for a fix), and a stable without one is
//   refused before anything is built; a beta's are the release-note fragments
//   added since the channel's last release, then the commit subjects people
//   would read.
//   EDITH_UPDATE_URL      where the published release is read back from
//                         without --state (notes, files already published);
//                         default the public server
//   ORION_RELEASE_MANIFESTS  the kept manifests without --state (default
//                         release/manifests; scripts/release-manifests.js)
// A dependencies archive a published manifest lists for the same lockfile
// and platform is reused, not built again (publishedModules).
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, renameSync, statSync, writeFileSync } from "node:fs";
import { removeTreeSync } from "../src/core/remove-tree.js";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { assertCommittedTree, committedElectronManifest, git, releaseStamp, sha256File } from "./bundle.js";
import { verifyRelease } from "../src/update/signing.js";
import { CHANNEL_FORMAT, MAX_NOTES_CHARS, parseChannelManifest } from "../src/update/release.js";
import { assetReference, readEnvelope } from "../src/update/release-envelope.js";
import { lockFingerprint, updateBaseUrl } from "../src/update/updater.js";
import { removeUnusedFiles, removeUnusedModules, trimPdfDistribution } from "../src/update/unused-modules.js";
import { downloadBuffer } from "../src/update/transport.js";
import { CHANNELS } from "../src/update/versions.js";
import { windowsSystemTool } from "../src/windows-system.js";
import { hasValidSignature, needsSignature, signingIdentity, signingIdentityWarning, signingSetup, signScripts } from "./code-signing.js";
import { openRelease, openSigned, readHistory } from "./release-manifests.js";
import { channelNotes, stableNotes } from "./release-notes.js";
import { zipFiles } from "./zip.js";
import { stampForChannel } from "./release-version.js";
import { APPLICATION, compileApplication, distributionFiles, readPrepared } from "./release-app.js";

const root = fileURLToPath(new URL("../", import.meta.url));
export const BUILD_DIRECTORY = join(root, "release", "build");
const modulesCache = join(root, "release", "cache", "modules");
// How an archive is made from a lockfile, in its cached name: a change to
// what goes in (removeUnusedModules, #811; removeUnusedFiles) is not served
// from an older cache, nor from a published archive made the older way:
// the recipe is in the name of the dependencies release too (depsTag).
export const MODULES_RECIPE = "r4";
const signedScriptsCache = join(root, "release", "cache", "signed");
const historyDirectory = process.env.ORION_RELEASE_MANIFESTS || process.env.WINGMAN_RELEASE_MANIFESTS || join(root, "release", "manifests");

function argument(name, argv = process.argv) {
  const index = argv.indexOf(name);
  return index > 0 ? argv[index + 1] ?? "" : null;
}

// [{ path, content }] for every file of the release: the regular files git
// archive exports from HEAD. That is every
// tracked file except those .gitattributes marks export-ignore (test/ and
// design/), with
// its line-ending filters applied (.cmd files keep their CRLF endings).
export function releaseFiles() {
  const result = spawnSync("git", ["archive", "--format=tar", "HEAD"], { cwd: root, maxBuffer: 2_000_000_000 });
  if (result.status !== 0) throw new Error(`git archive failed: ${result.stderr}`);
  return [...readTar(result.stdout)].map(([path, content]) => ({ path, content }));
}

// Regular files of a tar stream (ustar with pax headers, as git archive
// writes it), as a Map of path to Buffer.
export function readTar(tar) {
  const files = new Map();
  const text = (start, length) => tar.subarray(start, start + length).toString("utf8").replace(/\0.*$/s, "");
  let longPath = null;
  for (let offset = 0; offset + 512 <= tar.length;) {
    if (tar.subarray(offset, offset + 512).every((byte) => byte === 0)) break;
    const size = parseInt(text(offset + 124, 12).trim() || "0", 8);
    const type = String.fromCharCode(tar[offset + 156] || 48);
    const body = tar.subarray(offset + 512, offset + 512 + size);
    if (type === "x") {
      longPath = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(body.toString("utf8"))?.[1] ?? null;
    } else if (type !== "g") {
      const prefix = text(offset + 345, 155);
      const path = longPath ?? (prefix ? `${prefix}/${text(offset, 100)}` : text(offset, 100));
      if (type === "0") files.set(path, Buffer.from(body));
      longPath = null;
    }
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
}

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

// "required" (--sign), "off" (--no-sign) or "auto".
export function signingMode(argv = process.argv) {
  if (argv.includes("--sign") && argv.includes("--no-sign")) throw new Error("Pass --sign or --no-sign, not both.");
  return argv.includes("--sign") ? "required" : argv.includes("--no-sign") ? "off" : "auto";
}

// The release's files with its PowerShell scripts signed, as the mode asks.
export function signReleaseScripts(files, mode, { setup = signingSetup, sign = signScripts, identity = signingIdentity, log = console.log } = {}) {
  const count = files.filter((file) => needsSignature(file.path)).length;
  if (mode === "off" || !count) {
    if (count) log(`Not signing ${count} PowerShell scripts (--no-sign).`);
    return files;
  }
  const tools = setup();
  if (tools.missing) {
    if (mode === "required") throw new Error(`--sign: cannot sign the PowerShell scripts: ${tools.missing}.`);
    log(`Warning: ${count} PowerShell scripts ship unsigned: ${tools.missing}. Pass --sign to require signatures.`);
    return files;
  }
  const warning = signingIdentityWarning(identity());
  if (warning) log(warning);
  const result = sign(files, tools, { cacheDirectory: signedScriptsCache });
  log(`Signed ${result.signed} PowerShell scripts with Artifact Signing (${result.reused} signature${result.reused === 1 ? "" : "s"} reused from release/cache/signed).`);
  return result.files;
}

// The channel's release notes for HEAD (scripts/release-notes.js): a
// stable's are its committed docs/releases/<X.Y>.md, a beta's the fragments
// added since previousCommit, then the commit subjects people would read.
export function releaseNotes(channel, version, previousCommit) {
  return channelNotes({ channel, version, previousCommit, git, limit: MAX_NOTES_CHARS });
}

// The channel's manifest as currently published: null only when the server
// has none (error.notFound). A manifest the release key did not sign, or one
// this script cannot read, is not trusted and counts as absent (publishing
// replaces it). Anything else, such as an unreachable server, stops the
// release: treated as "never published" it would upload every file again,
// shrink the notes to one commit and miss the dependencies to reuse.
export async function publishedManifest(channel, { base = updateBaseUrl(), download = downloadBuffer, publicKeys, log = console.log } = {}) {
  const url = `${base}channels/${channel}.json`;
  const fetchOrStop = async (address, maxBytes) => {
    try { return await download(address, { maxBytes }); }
    catch (error) {
      if (error.notFound) return null;
      throw new Error(`Could not read the published ${channel} manifest (${error.message}). Nothing was uploaded.`, { cause: error });
    }
  };
  const bytes = await fetchOrStop(url, 4_000_000);
  if (!bytes) return null;
  const signature = await fetchOrStop(`${url}.sig`, 512);
  const untrusted = (why) => { log(`Warning: ignoring the published ${channel} manifest: ${why}.`); return null; };
  if (!signature) return untrusted("it has no signature");
  if (!verifyRelease(bytes, signature.toString("utf8"), publicKeys)) return untrusted("the release key did not sign it");
  try { return parseChannelManifest(bytes, channel); }
  catch (error) { return untrusted(error.message); }
}

const readOptional = (path) => { try { return readFileSync(path); } catch (error) { if (error.code === "ENOENT") return null; throw error; } };

// The channel's release as a checkout of the release-state branch records
// it, or null: the format-3 envelope (live/<channel>.release.json, what
// copies from 27.1 read) when there is one, else the format-2 manifest
// (live/<channel>.json, what /content/ serves). Each dependencies archive of
// an envelope carries `asset`, the "<tag>/<asset>" that holds it, and `url`.
// Unlike publishedManifest, a file the release key did not sign stops the
// run: the branch is written only by the release workflows.
export function stateManifest(state, channel, { publicKeys } = {}) {
  const envelope = readOptional(join(state, "live", `${channel}.release.json`));
  if (envelope) {
    const manifest = readEnvelope(envelope, channel, { publicKeys });
    const raw = JSON.parse(JSON.parse(envelope.toString("utf8")).manifest);
    for (const build of Object.values(manifest.modules?.builds ?? {})) {
      const reference = assetReference(raw.assets.files[build.file], raw.assets.tag);
      build.asset = `${reference.tag}/${reference.name}`;
    }
    return manifest;
  }
  const bytes = readOptional(join(state, "live", `${channel}.json`));
  if (!bytes) return null;
  const signature = readOptional(join(state, "live", `${channel}.json.sig`));
  if (!signature || !verifyRelease(bytes, signature.toString("utf8"), publicKeys)) {
    throw new Error(`live/${channel}.json in the release state is not signed by the release key.`);
  }
  return parseChannelManifest(bytes, channel);
}

// "win32-x64" and friends: the keys of a manifest's modules.builds.
const PLATFORM = /^(win32|linux|darwin)-(x64|arm64)$/;
const thisPlatform = () => `${process.platform}-${process.arch}`;

export function parsePlatforms(value) {
  const platforms = [...new Set((value ?? thisPlatform()).split(",").map((item) => item.trim()).filter(Boolean))];
  if (!platforms.length) throw new Error("--platform needs at least one <os>-<arch>, such as win32-x64.");
  for (const platform of platforms) if (!PLATFORM.test(platform)) throw new Error(`--platform: ${platform} is not one of win32, linux or darwin with x64 or arm64 (win32-x64).`);
  return platforms;
}

// npm ci arguments for one platform's node_modules. This computer's own
// platform installs as it always did; another one is selected with --os/--cpu.
export function npmCiArgs(platform, current = thisPlatform()) {
  const args = ["ci", "--omit=dev", "--no-audit", "--no-fund"];
  if (platform === current) return args;
  const [os, cpu] = platform.split("-");
  return [...args, `--os=${os}`, `--cpu=${cpu}`];
}

function runNpm(directory, platform) {
  const npm = join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
  const command = existsSync(npm) ? [process.execPath, [npm]] : [process.platform === "win32" ? "npm.cmd" : "npm", []];
  const result = spawnSync(command[0], [...command[1], ...npmCiArgs(platform)], { cwd: directory, stdio: "inherit", shell: !existsSync(npm) && process.platform === "win32" });
  if (result.status !== 0) throw new Error("npm ci for the dependencies archive failed.");
}

// Whether the file starts as a zip archive does (a local file header).
export function isZipFile(path) {
  let file;
  try {
    file = openSync(path, "r");
    const start = Buffer.alloc(4);
    return readSync(file, start, 0, 4, 0) === 4 && start.equals(Buffer.from("PK\x03\x04", "latin1"));
  } catch { return false; }
  finally { if (file !== undefined) closeSync(file); }
}

// exclude: paths inside the folder to leave out (zip only). A build for
// another platform leaves out node_modules/.bin: its command shims are made
// for the computer that ran npm (symlinks here, .cmd files on Windows), and
// Orion runs none of them. archive must end in .zip: Windows' tar.exe -a
// picks the format from the name, and writes a tar under any other.
export function zipDirectory(parent, name, archive, exclude = []) {
  const tar = windowsSystemTool("tar.exe");
  const result = process.platform === "win32"
    ? spawnSync(tar, ["-a", "-c", "-f", archive, "-C", parent, name], { encoding: "utf8" })
    : spawnSync("zip", ["-qr", archive, name, ...exclude.flatMap((path) => ["-x", `${name}/${path}`, "-x", `${name}/${path}/*`])], { cwd: parent, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`Could not zip ${name}: ${result.stderr || result.error?.message}`);
}

// The fingerprint of HEAD's lockfile (lockFingerprint: its version left out).
function modulesFingerprint(files) {
  const lock = files.find((file) => file.path === "package-lock.json");
  const work = mkdtempSync(join(tmpdir(), "orion-lock-"));
  try {
    writeFileSync(join(work, "package-lock.json"), lock.content);
    return lockFingerprint(join(work, "package-lock.json"));
  } finally { removeTreeSync(work); }
}

// Build beside the cache entry so a rename can publish it without copying
// a second full archive. Windows tar.exe requires the .zip extension.
export function ensureModulesArchive(cached, build) {
  if (isZipFile(cached)) return;
  mkdirSync(dirname(cached), { recursive: true });
  const scratch = mkdtempSync(join(dirname(cached), ".building-"));
  try {
    const archive = join(scratch, "modules.zip");
    build(archive);
    if (!isZipFile(archive)) throw new Error(`The dependencies for ${cached} are not a zip archive. Nothing was uploaded.`);
    renameSync(archive, cached);
  } finally { removeTreeSync(scratch, { maxRetries: 3 }); }
}

// node_modules for HEAD's lockfile on one platform, cached by fingerprint.
function buildModules(files, fingerprint, platform) {
  const name = `${fingerprint}-${platform}-${MODULES_RECIPE}.zip`;
  const cached = join(modulesCache, name);
  ensureModulesArchive(cached, (archive) => {
    const work = mkdtempSync(join(tmpdir(), "orion-modules-"));
    try {
      for (const path of ["package-lock.json", "package.json"]) {
        writeFileSync(join(work, path), files.find((file) => file.path === path).content);
      }
      console.log(`Building dependencies for ${platform} (npm ci)...`);
      runNpm(work, platform);
      const removed = removeUnusedModules(join(work, "node_modules"));
      trimPdfDistribution(join(work, "node_modules"));
      const count = removeUnusedFiles(join(work, "node_modules"));
      console.log(`Left out of the archive: ${[...removed, `${count} source maps and TypeScript files`].join(", ")}.`);
      zipDirectory(work, "node_modules", archive, platform === thisPlatform() ? [] : [".bin"]);
    } finally { removeTreeSync(work); }
  });
  return { fingerprint, platform, name, path: cached };
}

// The archive's name on the server. Two builds of one lockfile differ byte for
// byte (the desktop's and CI's), and the upload skips names a published
// manifest already lists, so the name carries the content.
export function modulesFileName({ fingerprint, platform }, sha256) {
  return `${fingerprint}-${platform}-${sha256.slice(0, 16)}.zip`;
}

// GitHub release assets (docs/github-releases-plan.md, 2.1): the source
// archive in the release's own tag, each dependencies archive in the
// release of its lockfile's fingerprint, uploaded once.
export const sourceAssetName = (hash) => `source-${hash}.zip`;
export const depsTag = (fingerprint) => `deps-${fingerprint.slice(0, 12)}-${MODULES_RECIPE}`;
export const depsAssetName = (platform, hash) => `modules-${platform}-${hash.slice(0, 16)}.zip`;

// Every entry's timestamp in the source archive: one constant, so the same
// files always give the same bytes and the same name, whatever the commit or
// the release date. A stable built from a tested nightly's tree (another
// commit) ships that archive as it is, as long as both sign their PowerShell
// scripts alike.
export const SOURCE_ARCHIVE_TIME = "2000-01-01T00:00:00Z";

// The release's files as one archive, "source/<sha256>.zip".
export function sourceArchive(files) {
  const bytes = zipFiles(files, { modified: SOURCE_ARCHIVE_TIME });
  const hash = sha256(bytes);
  return { file: `source/${hash}.zip`, size: bytes.length, sha256: hash, bytes };
}

const headRequest = (url) => fetch(url, { method: "HEAD", redirect: "follow", signal: AbortSignal.timeout(30_000) });

// Release files carry no Electron; installs and updates download the archive
// the committed electron-runtime.json names (src/desktop/launch.js), so it
// must be published, whole, before anything is built.
// scripts/sign-electron.js rewrites that file before its archive is published.
// head(url) resolves to a fetch Response (tests pass their own).
export async function assertRuntimePublished(runtime, { head = headRequest } = {}) {
  const missing = (why) => new Error(`The desktop runtime this release names is not on the server: ${runtime.url} ${why}. ` +
    "Publish it in its runtime release (node scripts/sign-electron.js prints the command) or commit the electron-runtime.json that names the published one, then release again.");
  let response;
  try { response = await head(runtime.url); }
  catch (error) { throw new Error(`Could not check that the desktop runtime ${runtime.url} is on the server (${error.message}). Nothing was uploaded.`, { cause: error }); }
  if (!response.ok) throw missing(`answered HTTP ${response.status}`);
  const length = response.headers.get("content-length");
  if (length === null) throw missing("did not say its size");
  if (Number(length) !== runtime.size) throw missing(`is ${length} bytes, not the ${runtime.size} the manifest says`);
}

// A dependencies archive a signed, published manifest already lists for this
// lockfile and platform, still on the server whole, or null. Two builds of
// one lockfile differ byte for byte, so building again would publish a second
// copy under another name (#543); the published one is reused as it is.
// previous: the published manifests (publishedManifest), any of them null.
// A build with a url (from a format-3 envelope) is checked there, and keeps
// its asset; with requireAsset, a build without one is not reused (the
// release workflow names every file by its GitHub release asset). An asset
// of another dependencies release (an older MODULES_RECIPE) is not reused.
export async function publishedModules(previous, fingerprint, platform, { base = updateBaseUrl(), head = headRequest, log = console.log, requireAsset = false } = {}) {
  const candidates = new Map();
  for (const manifest of previous) {
    const build = manifest?.modules?.fingerprint === fingerprint ? manifest.modules.builds?.[platform] : null;
    const current = !build?.asset || build.asset.startsWith(`${depsTag(fingerprint)}/`);
    if (build && current && (!requireAsset || build.asset) && !candidates.has(build.file)) candidates.set(build.file, build);
  }
  for (const build of candidates.values()) {
    let response;
    try { response = await head(build.url ?? `${base}${build.file}`); }
    catch (error) { throw new Error(`Could not check that ${build.file} is on the server (${error.message}). Nothing was uploaded.`, { cause: error }); }
    const length = response.headers.get("content-length");
    if (response.ok && length !== null && Number(length) === build.size) {
      return { file: build.file, size: build.size, sha256: build.sha256, ...(build.asset ? { asset: build.asset } : {}) };
    }
    log(`Not reusing ${build.file}: the server answered HTTP ${response.status}${response.ok ? ` with ${length ?? "no"} bytes, not ${build.size}` : ""}.`);
  }
  return null;
}

// modules.builds for the release: a published archive where one fits
// (publishedModules), else one built here (build(platform) resolves to
// { path, size, sha256 } of a local zip). local: where each new file is.
// Every build names its GitHub release asset ("deps-<fingerprint:12>-<recipe>/...").
export async function modulesBuilds(previous, fingerprint, platforms, { build, log = console.log, ...options }) {
  const builds = {}, local = {};
  for (const platform of platforms) {
    const reused = await publishedModules(previous, fingerprint, platform, { log, ...options });
    if (reused) {
      log(`Reusing the published dependencies for ${platform}: ${reused.file}.`);
      builds[platform] = reused;
      continue;
    }
    const made = await build(platform);
    const file = `modules/${modulesFileName({ fingerprint, platform }, made.sha256)}`;
    builds[platform] = { file, size: made.size, sha256: made.sha256, asset: `${depsTag(fingerprint)}/${depsAssetName(platform, made.sha256)}` };
    local[file] = made.path;
  }
  return { builds, local };
}

// Every beta version published or seen live, so a second build of a day
// gets the next number. Unreadable kept manifests are skipped.
function keptBetaVersions(directory = historyDirectory, open = openSigned) {
  try { return readHistory(directory, "beta", undefined, { open }).map((entry) => entry.raw?.version).filter(Boolean); }
  catch { return []; }
}

// The version a release of channel gets (stampVersion), from package.json at
// HEAD and what the channels serve now (previous: { stable, beta }).
// versioning: { fix, override, expect }.
export function releaseVersion(channel, previous, { fix = false, override = null, expect = null } = {}, { packageVersion = releaseStamp().version, known = keptBetaVersions(), now = Date.now() } = {}) {
  return stampForChannel(channel, { fix, packageVersion, liveStable: previous.stable?.version ?? null, liveBeta: previous.beta?.version ?? null,
    known, now, override, expect });
}

// { stable, beta }: the manifests the channels serve now (null when none),
// from a release-state checkout or the live release tree.
export async function publishedChannels({ state = null, log = console.log } = {}) {
  if (state) return Object.fromEntries(CHANNELS.map((name) => [name, stateManifest(state, name)]));
  return Object.fromEntries(await Promise.all(CHANNELS.map(async (name) => [name, await publishedManifest(name, { log })])));
}

// Beta versions already used: the kept manifests of both formats
// (scripts/release-state.js keeps format 3 under history/releases/).
function knownBetaVersions(state) {
  if (!state) return keptBetaVersions();
  return [...keptBetaVersions(join(state, "history")), ...keptBetaVersions(join(state, "history", "releases"), openRelease)];
}

// to-sign.txt: the release's PowerShell scripts, relative to the folder the
// list is in (the Artifact Signing action's files-catalog format).
export function signingCatalog(paths) {
  return paths.filter(needsSignature).map((path) => join("tree", ...path.split("/"))).join("\n") + "\n";
}

const readStage = (out) => {
  try { return JSON.parse(readFileSync(join(out, "stage.json"), "utf8")); }
  catch { throw new Error(`${join(out, "stage.json")} is missing: run --stage first.`); }
};
const treeFile = (out, path) => join(out, "tree", ...path.split("/"));

// Step 1. Returns the stage record (also written to <out>/stage.json).
// previous: what the channels serve now, when the caller has read it.
export async function stageRelease({ channel, platforms, versioning = {}, state = null, tag = "", out = BUILD_DIRECTORY,
  prepared = null, head, previous = null, log = console.log }) {
  assertCommittedTree();
  await assertRuntimePublished(committedElectronManifest(), { head });
  // Before anything is built: a version the guards refuse stops the run, and
  // a published dependencies archive for this lockfile is reused.
  previous ??= await publishedChannels({ state, log });
  const versioned = releaseVersion(channel, previous, versioning, { known: knownBetaVersions(state) });
  if (versioned.override) log(`Publishing ${versioned.version} as given (--override-version): the version guards were not checked.`);
  else if (versioned.legacy && channel === "beta") log(`package.json names ${versioned.version}, not a coming line such as 27.1.0-beta: the beta keeps that version.`);
  const stamp = { ...releaseStamp(), version: versioned.version };
  // Before anything is built: a stable without its notes file is refused.
  if (channel === "stable") stableNotes(stamp.version, git, MAX_NOTES_CHARS);
  removeTreeSync(out);
  const files = releaseFiles();
  const app = prepared ? readPrepared(prepared, files) : await compileApplication(files);
  const shipped = distributionFiles(files, app);
  for (const file of shipped) {
    const path = treeFile(out, file.path);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, file.content);
  }
  const paths = shipped.map((file) => file.path);
  writeFileSync(join(out, "to-sign.txt"), signingCatalog(paths));
  const fingerprint = modulesFingerprint(shipped);
  const { builds, local } = await modulesBuilds(Object.values(previous), fingerprint, platforms, {
    ...(head ? { head } : {}), requireAsset: Boolean(state), log,
    build: async (platform) => {
      const modules = buildModules(shipped, fingerprint, platform);
      return { path: modules.path, size: statSync(modules.path).size, sha256: await sha256File(modules.path) };
    },
  });
  for (const [file, path] of Object.entries(local)) {
    mkdirSync(join(out, "modules"), { recursive: true });
    copyFileSync(path, join(out, ...file.split("/")));
  }
  const stage = {
    channel, version: stamp.version, commit: stamp.commit, tag, previousCommit: previous[channel]?.commit ?? null,
    notes: releaseNotes(channel, stamp.version, previous[channel]?.commit),
    paths, fingerprint, builds, built: Object.keys(local), minimumNode: releaseNodeFloor(files),
    applicationDigest: sha256(app.code),
  };
  writeFileSync(join(out, "stage.json"), `${JSON.stringify(stage, null, 2)}\n`);
  return stage;
}

// Signs the staged PowerShell scripts in place with this computer's signing
// tools (the desktop; the release workflow signs with the Artifact Signing
// action instead). mode: signingMode.
export function signStaged(out, mode, options = {}) {
  const stage = readStage(out);
  const files = stage.paths.filter(needsSignature).map((path) => ({ path, content: readFileSync(treeFile(out, path)) }));
  for (const file of signReleaseScripts(files, mode, options)) writeFileSync(treeFile(out, file.path), file.content);
}

// SignTool, to check signatures: the desktop's signing tools, else the
// newest one of the Windows SDK (on GitHub's Windows runners).
export function findSigntool({ setup = signingSetup, env = process.env, exists = existsSync, list = readdirSync } = {}) {
  const tools = setup();
  if (!tools.missing) return tools.signtool;
  const kits = join(env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", "Windows Kits", "10", "bin");
  let versions = [];
  try { versions = list(kits).filter((name) => /^\d+(\.\d+)+$/.test(name)).sort((a, b) => a.localeCompare(b, "en", { numeric: true })).reverse(); } catch { /* none */ }
  return versions.map((version) => join(kits, version, "x64", "signtool.exe")).find((path) => exists(path)) ?? null;
}

// Throws unless every listed script carries a signature SignTool accepts.
// verify(path) -> boolean.
export function assertSigned(paths, verify) {
  const unsigned = paths.filter((path) => !verify(path));
  if (unsigned.length) {
    throw new Error(`${unsigned.length} PowerShell script${unsigned.length === 1 ? " is" : "s are"} not validly signed: ${unsigned.slice(0, 5).join(", ")}${unsigned.length > 5 ? ", ..." : ""}.`);
  }
}

// The oldest Node.js major the release starts on: MINIMUM_NODE_MAJOR as its
// own src/node-floor.js writes it (#833), or null for a tree without one.
const NODE_FLOOR_FILE = "src/node-floor.js";
const NODE_FLOOR_LINE = /^export const MINIMUM_NODE_MAJOR = (\d+);$/m;
export function releaseNodeFloor(files) {
  const file = files.find((entry) => entry.path === NODE_FLOOR_FILE);
  if (!file) return null;
  const match = NODE_FLOOR_LINE.exec(String(file.content));
  if (!match) throw new Error(`${NODE_FLOOR_FILE} does not say MINIMUM_NODE_MAJOR as the release build reads it.`);
  return Number(match[1]);
}

// The format-2 manifest of a staged release without its dates (signing sets
// them), and the assets that hold its source and dependencies archives.
export function unsignedRelease(stage, files, source) {
  const minimumNode = stage.minimumNode ?? releaseNodeFloor(files);
  const manifest = {
    // name "EDITH": what every installed copy checks for (releases before 5.5 used this name).
    format: CHANNEL_FORMAT, name: "EDITH", channel: stage.channel, version: stage.version, commit: stage.commit,
    notes: stage.notes,
    // Read by 27.1 and later, which do not stage a release their Node.js cannot start; older copies ignore it.
    ...(minimumNode === null ? {} : { minimumNode }),
    files: files.map((file) => [file.path, sha256(file.content), file.content.length]),
    source: { file: source.file, size: source.size, sha256: source.sha256 },
    modules: { fingerprint: stage.fingerprint, builds: Object.fromEntries(Object.entries(stage.builds).map(([platform, build]) =>
      [platform, { file: build.file, size: build.size, sha256: build.sha256 }])) },
  };
  const assets = { [source.file]: sourceAssetName(source.sha256) };
  for (const build of Object.values(stage.builds)) if (build.asset) assets[build.file] = build.asset;
  return { tag: stage.tag, channel: stage.channel, previousCommit: stage.previousCommit, manifest, assets };
}

// The module that reads format-3 envelopes (#877).
export const FORMAT_THREE_READER = "src/update/release-envelope.js";

// Step 2. mode "required" (--sign) checks every listed script's signature
// with verify(path); "off" or "auto" does not. Returns { unsigned, source,
// files } and writes <out>/release/ and <out>/deps/.
export function sealRelease({ out = BUILD_DIRECTORY, mode = "auto", verify = null, log = console.log } = {}) {
  const stage = readStage(out);
  // Envelopes are published only for releases that read them (#877).
  if (stage.paths.includes(APPLICATION)) {
    // compileApplication requires the envelope reader in its module graph.
    if (sha256(readFileSync(treeFile(out, APPLICATION))) !== stage.applicationDigest) throw new Error("The staged application bundle changed.");
  } else if (!stage.paths.includes(FORMAT_THREE_READER)) throw new Error(`This tree has no ${FORMAT_THREE_READER}: it cannot read the format-3 release it would be published as.`);
  const scripts = stage.paths.filter(needsSignature);
  if (mode === "required") {
    let check = verify;
    if (!check) {
      const signtool = findSigntool();
      if (!signtool) throw new Error("--sign: no SignTool on this computer to check the signatures.");
      check = (path) => hasValidSignature({ signtool }, path, { env: process.env });
    }
    assertSigned(scripts.map((path) => treeFile(out, path)), check);
    log(`All ${scripts.length} PowerShell scripts carry a valid signature.`);
  }
  const files = stage.paths.map((path) => ({ path, content: readFileSync(treeFile(out, path)) }));
  const source = sourceArchive(files);
  const release = join(out, "release"), deps = join(out, "deps");
  removeTreeSync(release);
  removeTreeSync(deps);
  mkdirSync(release, { recursive: true });
  // Always there, so a workflow artifact of release/ and deps/ keeps both folders.
  mkdirSync(deps, { recursive: true });
  writeFileSync(join(deps, "README.txt"), "Dependencies archives this release built, for its deps-<fingerprint> release (none when a published one is reused).\n");
  writeFileSync(join(release, sourceAssetName(source.sha256)), source.bytes);
  for (const file of stage.built) {
    const build = Object.values(stage.builds).find((item) => item.file === file);
    copyFileSync(join(out, ...file.split("/")), join(deps, build.asset.split("/")[1]));
  }
  const unsigned = unsignedRelease(stage, files, source);
  if (stage.built.length) unsigned.depsTag = depsTag(stage.fingerprint);
  writeFileSync(join(release, "unsigned.json"), `${JSON.stringify(unsigned, null, 2)}\n`);
  return { unsigned, source, files };
}

// { fix, override, expect } from the command line.
export function versioningArgs(argv = process.argv) {
  const override = argument("--override-version", argv), expect = argument("--expect-version", argv);
  if (override !== null && expect !== null) throw new Error("Pass --override-version or --expect-version, not both.");
  return { fix: argv.includes("--fix"), override, expect };
}

export function channelArg(argv = process.argv) {
  const channel = argument("--channel", argv) ?? "stable";
  if (!CHANNELS.includes(channel)) throw new Error("--channel must be stable or beta.");
  return channel;
}

async function main(argv = process.argv) {
  const state = argument("--state", argv);
  const out = resolve(argument("--out", argv) ?? BUILD_DIRECTORY);
  const modes = ["--stage", "--seal", "--print-version"].filter((flag) => argv.includes(flag));
  if (modes.length !== 1) throw new Error("Pass one of --stage, --seal and --print-version.");
  if (argv.includes("--print-version")) {
    // Only the version on stdout, for a script to read.
    const previous = await publishedChannels({ state, log: console.error });
    console.log(releaseVersion(channelArg(argv), previous, versioningArgs(argv), { known: knownBetaVersions(state) }).version);
    return;
  }
  if (argv.includes("--stage")) {
    const tag = argument("--tag", argv) ?? "";
    const stage = await stageRelease({ channel: channelArg(argv), platforms: parsePlatforms(argument("--platform", argv) ?? undefined),
      versioning: versioningArgs(argv), state, tag, out, prepared: argument("--prepared", argv) });
    console.log(`Staged ${stage.version} (${stage.commit}) for ${stage.channel}${tag ? ` as ${tag}` : ""}: ${stage.paths.length} files in ${out}.`);
    console.log(`Sign the scripts ${join(out, "to-sign.txt")} lists, then run --seal.`);
    return;
  }
  const { unsigned, source } = sealRelease({ out, mode: signingMode(argv) });
  console.log(`Sealed ${unsigned.manifest.version} (${unsigned.manifest.commit}): ${unsigned.manifest.files.length} files, ` +
    `${relative(out, join(out, "release", sourceAssetName(source.sha256))).split(sep).join("/")} (${(source.size / 1_000_000).toFixed(1)} MB). ` +
    "Sign the manifests with scripts/release-sign.js.");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`Release build failed: ${error.message}`);
    process.exitCode = 1;
  });
}
