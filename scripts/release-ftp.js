// Builds a signed release of the last commit for the update server, in
// release/ftp/edith/:
//   objects/<sha256>                 every tracked file but the tests, named by its content
//   modules/<fingerprint>-<os-arch>-<sha256, 16 chars>.zip  node_modules for the lockfile, built
//                                    here with npm ci (installs then need no npm)
//   channels/<channel>.json(.sig)    the signed channel manifest (format 2)
// A stable release also writes the format-1 files that copies before the
// channel updater read: EDITH-<version>-<commit>.zip and latest.json(.sig).
//
// Usage: node scripts/release-ftp.js [--channel stable|beta] [--upload ftp://agent.ascii.computer:2121/content/] [--sign | --no-sign]
//   --sign / --no-sign    require / skip Authenticode signatures on the shipped
//                         PowerShell scripts (scripts/code-signing.js). Without
//                         either, they are signed when this computer has the
//                         signing tools, and the run says so when it has not.
//   EDITH_RELEASE_KEY     private key file (default ~/.edith-release/edith-release-key.pem)
//   EDITH_FTP_USER / EDITH_FTP_PASSWORD   the upload account (sent to curl on stdin;
//                         uploads require TLS, explicit FTPS)
//   EDITH_UPDATE_URL      where the published release is read back from (notes,
//                         files already on the server); default the public server
// Uploads send only files the server does not have yet, and the manifests last,
// so a client never sees a manifest whose files are missing.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, copyFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { assertCommittedTree, committedElectronManifest, git, releaseStamp, sha256File, writeArchive } from "./bundle.js";
import { signRelease, verifyRelease } from "../src/update/signing.js";
import { CHANNEL_FORMAT, MANIFEST_FORMAT, MAX_NOTES_CHARS, parseChannelManifest, parseManifest } from "../src/update/release.js";
import { lockFingerprint, updateBaseUrl } from "../src/update/updater.js";
import { downloadBuffer } from "../src/update/transport.js";
import { CHANNELS } from "../src/update/versions.js";
import { OBSOLETE_FILES } from "../src/update/cleanup.js";
import { needsSignature, signingSetup, signScripts } from "./code-signing.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const outputDirectory = join(root, "release", "ftp", "edith");
const modulesCache = join(root, "release", "cache", "modules");
const signedScriptsCache = join(root, "release", "cache", "signed");
const keyPath = process.env.EDITH_RELEASE_KEY || join(homedir(), ".edith-release", "edith-release-key.pem");
// A manifest older than this is refused by clients; publishing renews it.
const MANIFEST_LIFETIME_MS = 180 * 24 * 60 * 60 * 1000;
const LEGACY_NOTES_CHARS = 2000;

function argument(name) {
  const index = process.argv.indexOf(name);
  return index > 0 ? process.argv[index + 1] ?? "" : null;
}

function readPrivateKey() {
  try { return readFileSync(keyPath, "utf8"); }
  catch { throw new Error(`No release key at ${keyPath}. Create one with: node scripts/release-key.js`); }
}

// [{ path, content }] for every file of the release: the regular files git
// archive exports from HEAD, as the format-1 zip holds them. That is every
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
export function signReleaseScripts(files, mode, { setup = signingSetup, sign = signScripts, log = console.log } = {}) {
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
  const result = sign(files, tools, { cacheDirectory: signedScriptsCache });
  log(`Signed ${result.signed} PowerShell scripts with Artifact Signing (${result.reused} signature${result.reused === 1 ? "" : "s"} reused from release/cache/signed).`);
  return result.files;
}

// Release notes: every commit subject since the channel's previous release,
// else the last commit's.
export function releaseNotes(previousCommit, limit = MAX_NOTES_CHARS) {
  let subjects = [];
  if (previousCommit && spawnSync("git", ["merge-base", "--is-ancestor", previousCommit, "HEAD"], { cwd: root }).status === 0) {
    subjects = git("log", "--no-merges", "--format=%s", `${previousCommit}..HEAD`).split("\n").filter(Boolean);
  }
  if (!subjects.length) subjects = [git("log", "-1", "--format=%s", "HEAD")];
  const lines = [];
  for (const [index, subject] of subjects.entries()) {
    const line = `- ${subject}`;
    const rest = subjects.length - index;
    if ([...lines, line].join("\n").length > limit - 40) { lines.push(`- …and ${rest} more`); break; }
    lines.push(line);
  }
  return subjects.length === 1 ? subjects[0].slice(0, limit) : lines.join("\n");
}

// The channel's manifest as currently published, or null.
async function publishedManifest(channel) {
  const base = updateBaseUrl();
  try {
    const bytes = await downloadBuffer(`${base}channels/${channel}.json`, { maxBytes: 4_000_000 });
    const signature = await downloadBuffer(`${base}channels/${channel}.json.sig`, { maxBytes: 512 });
    return verifyRelease(bytes, signature.toString("utf8")) ? parseChannelManifest(bytes, channel) : null;
  } catch { return null; }
}

function runNpm(directory) {
  const npm = join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
  const command = existsSync(npm) ? [process.execPath, [npm]] : [process.platform === "win32" ? "npm.cmd" : "npm", []];
  const result = spawnSync(command[0], [...command[1], "ci", "--omit=dev", "--no-audit", "--no-fund"], { cwd: directory, stdio: "inherit", shell: !existsSync(npm) && process.platform === "win32" });
  if (result.status !== 0) throw new Error("npm ci for the dependencies archive failed.");
}

function zipDirectory(parent, name, archive) {
  const tar = join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe");
  const result = process.platform === "win32"
    ? spawnSync(tar, ["-a", "-c", "-f", archive, "-C", parent, name], { encoding: "utf8" })
    : spawnSync("zip", ["-qr", archive, name], { cwd: parent, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`Could not zip ${name}: ${result.stderr || result.error?.message}`);
}

// node_modules for HEAD's lockfile on this platform, cached by fingerprint.
function buildModules(files) {
  const lock = files.find((file) => file.path === "package-lock.json");
  const manifest = files.find((file) => file.path === "package.json");
  const work = mkdtempSync(join(tmpdir(), "edith-modules-"));
  try {
    writeFileSync(join(work, "package-lock.json"), lock.content);
    writeFileSync(join(work, "package.json"), manifest.content);
    const fingerprint = lockFingerprint(join(work, "package-lock.json"));
    const platform = `${process.platform}-${process.arch}`;
    const name = `${fingerprint}-${platform}.zip`;
    const cached = join(modulesCache, name);
    if (!existsSync(cached)) {
      console.log(`Building dependencies for ${platform} (npm ci)...`);
      runNpm(work);
      mkdirSync(modulesCache, { recursive: true });
      zipDirectory(work, "node_modules", `${cached}.part`);
      rmSync(cached, { force: true });
      copyFileSync(`${cached}.part`, cached);
      rmSync(`${cached}.part`, { force: true });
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

// Releases installed by copying files over the previous ones (up to 5.1.0).
// Copies of them still update that way, so whatever they shipped and HEAD
// lacks must be in OBSOLETE_FILES for the launcher to remove.
const COPY_OVER_RELEASES = ["816ebd03c455", "6bd8fdfe3479", "c477b51d5bfb", "06a631f87b4a", "a30ede784024", "63218406652a"];

export function assertObsoleteFilesListed(listed = OBSOLETE_FILES, releases = COPY_OVER_RELEASES) {
  const files = (revision) => git("ls-tree", "-r", "--name-only", revision).split("\n").filter(Boolean);
  const head = new Set(files("HEAD"));
  const known = new Set(listed);
  const missing = [...new Set(releases.flatMap(files))].filter((path) => !head.has(path) && !known.has(path));
  if (missing.length) throw new Error(`Add these files to OBSOLETE_FILES in src/update/cleanup.js; older installs would keep them: ${missing.join(", ")}`);
  const shipped = listed.filter((path) => head.has(path));
  if (shipped.length) throw new Error(`Remove these files from OBSOLETE_FILES in src/update/cleanup.js; this release ships them: ${shipped.join(", ")}`);
}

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

async function buildRelease(channel, signing, { head } = {}) {
  assertCommittedTree();
  assertObsoleteFilesListed();
  await assertRuntimePublished(committedElectronManifest(), { head });
  const privateKey = readPrivateKey();
  const stamp = releaseStamp();
  rmSync(outputDirectory, { recursive: true, force: true });
  const files = signReleaseScripts(releaseFiles(), signing);
  for (const file of files) {
    const path = join(outputDirectory, "objects", sha256(file.content));
    if (!existsSync(path)) { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, file.content); }
  }
  const modules = buildModules(files);
  const modulesSha256 = await sha256File(modules.path);
  const modulesFile = `modules/${modulesFileName(modules, modulesSha256)}`;
  mkdirSync(join(outputDirectory, "modules"), { recursive: true });
  copyFileSync(modules.path, join(outputDirectory, modulesFile));
  const previous = Object.fromEntries(await Promise.all(CHANNELS.map(async (name) => [name, await publishedManifest(name)])));
  const releasedAt = stamp.releasedAt;
  const manifest = {
    // name "EDITH" and the EDITH-*.zip file names: what every installed copy checks for and expects (Wingman was called EDITH before 5.5).
    format: CHANNEL_FORMAT, name: "EDITH", channel, ...stamp,
    expires: new Date(Math.max(Date.now(), Date.parse(releasedAt)) + MANIFEST_LIFETIME_MS).toISOString(),
    notes: releaseNotes(previous[channel]?.commit),
    files: files.map((file) => [file.path, sha256(file.content), file.content.length]),
    modules: { fingerprint: modules.fingerprint, builds: { [modules.platform]: {
      file: modulesFile, size: statSync(modules.path).size, sha256: modulesSha256 } } },
  };
  const bytes = writeSigned(join(outputDirectory, "channels", `${channel}.json`), manifest, privateKey);
  parseChannelManifest(bytes, channel);
  // Already on the server: anything a published channel manifest lists.
  const published = new Set(Object.values(previous).filter(Boolean).flatMap((item) => [
    ...item.files.map((file) => `objects/${file.sha256}`), ...Object.values(item.modules?.builds ?? {}).map((build) => build.file)]));
  const uploads = [...new Set([...files.map((file) => `objects/${sha256(file.content)}`), modulesFile])].filter((path) => !published.has(path));
  const manifests = [`channels/${channel}.json.sig`, `channels/${channel}.json`];
  if (channel === "stable") {
    const file = `EDITH-${stamp.version}-${stamp.commit}.zip`;
    writeArchive(join(outputDirectory, file), stamp);
    const legacy = { format: MANIFEST_FORMAT, name: "EDITH", ...stamp, file, size: statSync(join(outputDirectory, file)).size,
      sha256: await sha256File(join(outputDirectory, file)), notes: releaseNotes(previous.stable?.commit, LEGACY_NOTES_CHARS) };
    parseManifest(writeSigned(join(outputDirectory, "latest.json"), legacy, privateKey));
    uploads.push(file);
    manifests.push("latest.json.sig", "latest.json");
  }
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
  const { manifest, uploads } = await buildRelease(channel, signingMode());
  const size = manifest.files.reduce((sum, [, , bytes]) => sum + bytes, 0);
  console.log(`Release ${manifest.version} (${manifest.commit}) on ${channel}: ${manifest.files.length} files, ${(size / 1_000_000).toFixed(1)} MB, signed.`);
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
