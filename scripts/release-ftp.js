// Builds a signed release of the last commit for the update server, in
// release/ftp/edith/:
//   source/<sha256>.zip              every tracked file but the tests, in one archive
//                                    (scripts/zip.js), named by its content
//   objects/<sha256>                 the same files one by one, named by content: what
//                                    copies up to 6.1 download (see "Transition" below)
//   modules/<fingerprint>-<os-arch>-<sha256, 16 chars>.zip  node_modules for the lockfile, built
//                                    here with npm ci (installs then need no npm)
//   channels/<channel>.json(.sig)    the signed channel manifest (format 2)
//
// Usage: node scripts/release-ftp.js [--channel stable|beta] [--platform win32-x64[,linux-x64...]]
//                                   [--upload ftp://agent.ascii.computer:2121/content/] [--sign | --no-sign]
//   --platform  the <os>-<arch> builds of node_modules to include (default: this
//               computer's). Another platform's is installed with npm ci --os/--cpu:
//               every native dependency is a prebuilt optional package, so a Linux
//               computer builds the same win32-x64 set Windows does.
//   --sign / --no-sign    require / skip Authenticode signatures on the shipped
//                         PowerShell scripts (scripts/code-signing.js: SignTool
//                         on Windows, jsign elsewhere). Without either, they are
//                         signed when this computer has the signing tools, and
//                         the run says so when it has not.
//   Release notes (scripts/release-notes.js): a stable's are its
//   docs/releases/<X.Y>.md, and a stable without one is refused; a beta's
//   are the release-note fragments added since the channel's last release,
//   then the commit subjects people would read.
//   EDITH_RELEASE_KEY     private key file (default ~/.edith-release/edith-release-key.pem)
//   EDITH_FTP_USER / EDITH_FTP_PASSWORD   the upload account (sent to curl on stdin;
//                         uploads require TLS, explicit FTPS)
//   EDITH_UPDATE_URL      where the published release is read back from (notes,
//                         files already on the server); default the public server
// Uploads send only files the server does not have yet, and the manifests last,
// so a client never sees a manifest whose files are missing.
// A dependencies archive a published manifest lists for the same lockfile
// and platform is reused, not built again (publishedModules).
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, statSync, writeFileSync, copyFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { assertCommittedTree, committedElectronManifest, git, releaseStamp, sha256File } from "./bundle.js";
import { signRelease, verifyRelease } from "../src/update/signing.js";
import { CHANNEL_FORMAT, MAX_NOTES_CHARS, parseChannelManifest } from "../src/update/release.js";
import { lockFingerprint, updateBaseUrl } from "../src/update/updater.js";
import { downloadBuffer } from "../src/update/transport.js";
import { CHANNELS } from "../src/update/versions.js";
import { needsSignature, scriptSigningEnvironment, scriptSigningSetup, signingIdentity, signingIdentityWarning, signScripts } from "./code-signing.js";
import { channelNotes, stableNotes } from "./release-notes.js";
import { zipFiles } from "./zip.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const outputDirectory = join(root, "release", "ftp", "edith");
const modulesCache = join(root, "release", "cache", "modules");
const signedScriptsCache = join(root, "release", "cache", "signed");
const keyPath = process.env.EDITH_RELEASE_KEY || join(homedir(), ".edith-release", "edith-release-key.pem");
// A manifest older than this is refused by clients; publishing renews it.
const MANIFEST_LIFETIME_MS = 180 * 24 * 60 * 60 * 1000;

function argument(name) {
  const index = process.argv.indexOf(name);
  return index > 0 ? process.argv[index + 1] ?? "" : null;
}

function readPrivateKey() {
  try { return readFileSync(keyPath, "utf8"); }
  catch { throw new Error(`No release key at ${keyPath}. Create one with: node scripts/release-key.js`); }
}

// [{ path, content }] for every file of the release: the regular files git
// archive exports from HEAD. That is every
// tracked file except those .gitattributes marks export-ignore (test/), with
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
export async function signReleaseScripts(files, mode, { setup = scriptSigningSetup, environment = scriptSigningEnvironment, sign = signScripts, identity = signingIdentity, log = console.log } = {}) {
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
  const env = await environment(tools);
  const result = sign(files, tools, { cacheDirectory: signedScriptsCache, env });
  log(`Signed ${result.signed} PowerShell scripts with Artifact Signing${tools.backend === "jsign" ? " (jsign)" : ""} (${result.reused} signature${result.reused === 1 ? "" : "s"} reused from release/cache/signed).`);
  return result.files;
}

// The channel's release notes for HEAD (scripts/release-notes.js).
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
// Wingman runs none of them. archive must end in .zip: Windows' tar.exe -a
// picks the format from the name, and writes a tar under any other.
export function zipDirectory(parent, name, archive, exclude = []) {
  const tar = join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe");
  const result = process.platform === "win32"
    ? spawnSync(tar, ["-a", "-c", "-f", archive, "-C", parent, name], { encoding: "utf8" })
    : spawnSync("zip", ["-qr", archive, name, ...exclude.flatMap((path) => ["-x", `${name}/${path}`, "-x", `${name}/${path}/*`])], { cwd: parent, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`Could not zip ${name}: ${result.stderr || result.error?.message}`);
}

// The fingerprint of HEAD's lockfile (lockFingerprint: its version left out).
function modulesFingerprint(files) {
  const lock = files.find((file) => file.path === "package-lock.json");
  const work = mkdtempSync(join(tmpdir(), "edith-lock-"));
  try {
    writeFileSync(join(work, "package-lock.json"), lock.content);
    return lockFingerprint(join(work, "package-lock.json"));
  } finally { rmSync(work, { recursive: true, force: true }); }
}

// node_modules for HEAD's lockfile on one platform, cached by fingerprint.
function buildModules(files, fingerprint, platform) {
  const lock = files.find((file) => file.path === "package-lock.json");
  const manifest = files.find((file) => file.path === "package.json");
  const work = mkdtempSync(join(tmpdir(), "edith-modules-"));
  try {
    writeFileSync(join(work, "package-lock.json"), lock.content);
    writeFileSync(join(work, "package.json"), manifest.content);
    const name = `${fingerprint}-${platform}.zip`;
    const cached = join(modulesCache, name);
    // A cached archive that is not a zip (built as "<name>.zip.part", which
    // Windows' tar.exe wrote as a tar) is built again.
    if (!isZipFile(cached)) {
      console.log(`Building dependencies for ${platform} (npm ci)...`);
      runNpm(work, platform);
      mkdirSync(modulesCache, { recursive: true });
      const building = join(modulesCache, `building-${name}`);
      rmSync(building, { force: true });
      zipDirectory(work, "node_modules", building, platform === thisPlatform() ? [] : [".bin"]);
      if (!isZipFile(building)) throw new Error(`The dependencies archive built for ${platform} is not a zip archive (${building}). Nothing was uploaded.`);
      rmSync(cached, { force: true });
      copyFileSync(building, cached);
      rmSync(building, { force: true });
    }
    return { fingerprint, platform, name, path: cached };
  } finally { rmSync(work, { recursive: true, force: true }); }
}

// The archive's name on the server. Two builds of one lockfile differ byte for
// byte (the desktop's and CI's), and the upload skips names a published
// manifest already lists, so the name carries the content.
export function modulesFileName({ fingerprint, platform }, sha256) {
  return `${fingerprint}-${platform}-${sha256.slice(0, 16)}.zip`;
}

function writeSigned(path, value, privateKey) {
  const bytes = Buffer.from(`${JSON.stringify(value, null, 2)}\n`);
  const signature = signRelease(bytes, privateKey);
  // A key the app does not trust would publish a release nobody can install.
  if (!verifyRelease(bytes, signature)) throw new Error(`The key at ${keyPath} does not match the public key in src/update/release-key.js.`);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes);
  writeFileSync(`${path}.sig`, `${signature}\n`);
  return bytes;
}

// The release's files as one archive, "source/<sha256>.zip". Its timestamp is
// the commit's, so rebuilding a commit (promoting a beta) gives the same name.
export function sourceArchive(files, releasedAt) {
  const bytes = zipFiles(files, { modified: releasedAt });
  const hash = sha256(bytes);
  return { file: `source/${hash}.zip`, size: bytes.length, sha256: hash, bytes };
}

// Transition: copies up to 6.1 read only files[] and download objects/<sha256>;
// they ignore `source`. So each release publishes both until those copies
// have updated, and files[] stays in the manifest either way: newer copies
// check the unpacked archive against it.

const headRequest = (url) => fetch(url, { method: "HEAD", redirect: "follow", signal: AbortSignal.timeout(30_000) });

// Release files carry no Electron; installs and updates download the archive
// the committed electron-runtime.json names (src/desktop/launch.js), so it
// must be on the server, whole, before anything is uploaded.
// scripts/sign-electron.js without --upload rewrites that file anyway.
// head(url) resolves to a fetch Response (tests pass their own).
export async function assertRuntimePublished(runtime, { head = headRequest } = {}) {
  const missing = (why) => new Error(`The desktop runtime this release names is not on the server: ${runtime.url} ${why}. ` +
    "Upload it (node scripts/sign-electron.js --upload) or commit the electron-runtime.json that names the published one, then release again.");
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
export async function publishedModules(previous, fingerprint, platform, { base = updateBaseUrl(), head = headRequest, log = console.log } = {}) {
  const candidates = new Map();
  for (const manifest of previous) {
    const build = manifest?.modules?.fingerprint === fingerprint ? manifest.modules.builds?.[platform] : null;
    if (build && !candidates.has(build.file)) candidates.set(build.file, build);
  }
  for (const build of candidates.values()) {
    let response;
    try { response = await head(`${base}${build.file}`); }
    catch (error) { throw new Error(`Could not check that ${build.file} is on the server (${error.message}). Nothing was uploaded.`, { cause: error }); }
    const length = response.headers.get("content-length");
    if (response.ok && length !== null && Number(length) === build.size) return { file: build.file, size: build.size, sha256: build.sha256 };
    log(`Not reusing ${build.file}: the server answered HTTP ${response.status}${response.ok ? ` with ${length ?? "no"} bytes, not ${build.size}` : ""}.`);
  }
  return null;
}

// modules.builds for the release: a published archive where one fits
// (publishedModules), else one built here (build(platform) resolves to
// { path, size, sha256 } of a local zip). local: where each new file is.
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
    builds[platform] = { file, size: made.size, sha256: made.sha256 };
    local[file] = made.path;
  }
  return { builds, local };
}

async function buildRelease(channel, platforms, signing, { head } = {}) {
  assertCommittedTree();
  await assertRuntimePublished(committedElectronManifest(), { head });
  const privateKey = readPrivateKey();
  const stamp = releaseStamp();
  // Before anything is built: a stable without its notes file is refused.
  if (channel === "stable") stableNotes(stamp.version, git, MAX_NOTES_CHARS);
  rmSync(outputDirectory, { recursive: true, force: true });
  const files = await signReleaseScripts(releaseFiles(), signing);
  for (const file of files) {
    const path = join(outputDirectory, "objects", sha256(file.content));
    if (!existsSync(path)) { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, file.content); }
  }
  // Before the dependencies: a published archive for this lockfile is reused.
  const previous = Object.fromEntries(await Promise.all(CHANNELS.map(async (name) => [name, await publishedManifest(name)])));
  const fingerprint = modulesFingerprint(files);
  const { builds, local } = await modulesBuilds(Object.values(previous), fingerprint, platforms, {
    ...(head ? { head } : {}),
    build: async (platform) => {
      const modules = buildModules(files, fingerprint, platform);
      return { path: modules.path, size: statSync(modules.path).size, sha256: await sha256File(modules.path) };
    },
  });
  mkdirSync(join(outputDirectory, "modules"), { recursive: true });
  for (const [file, path] of Object.entries(local)) copyFileSync(path, join(outputDirectory, file));
  const releasedAt = stamp.releasedAt;
  const source = sourceArchive(files, releasedAt);
  mkdirSync(join(outputDirectory, "source"), { recursive: true });
  writeFileSync(join(outputDirectory, source.file), source.bytes);
  const manifest = {
    // name "EDITH": what every installed copy checks for (Wingman was called EDITH before 5.5).
    format: CHANNEL_FORMAT, name: "EDITH", channel, ...stamp,
    expires: new Date(Math.max(Date.now(), Date.parse(releasedAt)) + MANIFEST_LIFETIME_MS).toISOString(),
    notes: releaseNotes(channel, stamp.version, previous[channel]?.commit),
    files: files.map((file) => [file.path, sha256(file.content), file.content.length]),
    source: { file: source.file, size: source.size, sha256: source.sha256 },
    modules: { fingerprint, builds },
  };
  const bytes = writeSigned(join(outputDirectory, "channels", `${channel}.json`), manifest, privateKey);
  parseChannelManifest(bytes, channel);
  // Already on the server: anything a published channel manifest lists.
  const published = new Set(Object.values(previous).filter(Boolean).flatMap((item) => [
    ...item.files.map((file) => `objects/${file.sha256}`), ...(item.source ? [item.source.file] : []), ...Object.values(item.modules?.builds ?? {}).map((build) => build.file)]));
  const uploads = [...new Set([source.file, ...files.map((file) => `objects/${sha256(file.content)}`), ...Object.values(builds).map((build) => build.file)])].filter((path) => !published.has(path));
  const manifests = [`channels/${channel}.json.sig`, `channels/${channel}.json`];
  return { manifest, uploads: [...uploads, ...manifests] };
}

// A value inside double quotes in a curl config file: backslash and quote
// are its escape characters.
const curlQuoted = (value) => value.replaceAll("\\", "\\\\").replaceAll('"', '\\"');

// curl arguments for one upload. --ssl-reqd: the login and the files go over
// TLS (explicit FTPS) or not at all; the account and password come on stdin.
// --tls-max 1.2: over TLS 1.3 the server answers 426 to most uploads above
// about 16 KB (seen 2026-11-30, every attempt for some files); TLS 1.2 works.
export function uploadArgs(localPath, remoteUrl) {
  return ["--fail", "--silent", "--show-error", "--ssl-reqd", "--tls-max", "1.2", "--ftp-create-dirs", "-K", "-", "-T", localPath, remoteUrl];
}

// The server drops about one data transfer in a hundred (curl error 18,
// reply 426); sending the same file again replaces it whole.
const UPLOAD_ATTEMPTS = 3;

export function uploadFile(localPath, remoteUrl, credentials) {
  let failure = "";
  for (let attempt = 1; attempt <= UPLOAD_ATTEMPTS; attempt += 1) {
    const result = spawnSync("curl", uploadArgs(localPath, remoteUrl),
      { input: credentials, encoding: "utf8", stdio: ["pipe", "inherit", "pipe"] });
    if (!result.error && result.status === 0) return;
    failure = (result.error?.message || result.stderr || "").trim();
    if (attempt < UPLOAD_ATTEMPTS) console.log(`  attempt ${attempt} failed (${failure}); retrying...`);
  }
  throw new Error(failure);
}

// The upload account as a curl config line, for curl's stdin.
export function uploadCredentials(env = process.env) {
  const user = env.EDITH_FTP_USER, password = env.EDITH_FTP_PASSWORD;
  if (!user || !password) throw new Error("Set EDITH_FTP_USER and EDITH_FTP_PASSWORD for the upload account.");
  return `user = "${curlQuoted(user)}:${curlQuoted(password)}"\n`;
}

function upload(url, files) {
  const credentials = uploadCredentials();
  const base = url.endsWith("/") ? url : `${url}/`;
  for (const [index, file] of files.entries()) {
    console.log(`Uploading ${file} (${index + 1}/${files.length})...`);
    try { uploadFile(join(outputDirectory, ...file.split("/")), `${base}${file}`, credentials); }
    catch (error) { throw new Error(`Upload of ${file} failed: ${error.message}`); }
  }
}

async function main() {
  const channel = argument("--channel") ?? "stable";
  if (!CHANNELS.includes(channel)) throw new Error("--channel must be stable or beta.");
  const platforms = parsePlatforms(argument("--platform") ?? undefined);
  const { manifest, uploads } = await buildRelease(channel, platforms, signingMode());
  const size = manifest.files.reduce((sum, [, , bytes]) => sum + bytes, 0);
  console.log(`Release ${manifest.version} (${manifest.commit}) on ${channel}: ${manifest.files.length} files, ${(size / 1_000_000).toFixed(1)} MB (${manifest.source.file}, ${(manifest.source.size / 1_000_000).toFixed(1)} MB), signed.`);
  console.log(`New on the server: ${uploads.length} files (manifests last). Files in ${outputDirectory}.`);
  const target = argument("--upload");
  if (target !== null) {
    upload(target, uploads);
    console.log(`Uploaded. Installed copies on ${channel} download it within a few hours, or at once from Settings, Updates.`);
  } else {
    console.log("Copy these to /content/ on the release server (https://agent.ascii.computer/content/), manifests last:");
    for (const file of uploads) console.log(`  ${file}`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`Release failed: ${error.message}`);
    process.exitCode = 1;
  });
}
