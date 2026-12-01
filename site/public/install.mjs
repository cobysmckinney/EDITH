// EDITH installer (install.ps1 checks for this first line), for Wingman, which was
// called EDITH before 5.5. Shared by install.ps1 (Windows) and install.sh (macOS,
// Linux), which run it with Node.js 22.13+:
//   node install.mjs --dir <folder> [--channel stable|beta] [--base <url>]
// It installs the newest release of the channel from the release server:
//   1. downloads channels/<channel>.json and its .sig, and refuses it unless
//      the Ed25519 signature is from the Wingman release key below (the same
//      keys as src/update/release-key.js) and it has not expired;
//   2. downloads the release's source archive (source/<sha256>.zip), checks
//      its size and SHA-256 against that signed manifest, unpacks it and
//      checks every file's size and SHA-256 against the manifest's list (a
//      release published before the archive: each file from objects/<sha256>);
//   3. adds dependencies: the release's prebuilt node_modules for this
//      platform (checked the same way), else npm ci;
//   4. moves the finished copy into --dir in one step. Nothing is left
//      behind when any check fails.
// The result is an installed copy (release.json, no .git). The desktop app
// updates it from Settings, Updates. Running this again on it updates it
// too, which is how a copy used from the terminal (macOS, Linux) gets new
// releases: the newer release goes beside the installed one, in
// versions/<commit>, and Wingman starts it the next time it is started.
// Without --channel an installed copy keeps the channel it follows.
// Exit codes: 0 installed or updated, 3 nothing to do (already up to date,
// or a git checkout), 1 failed.
// Node.js built-ins only: this runs before Wingman and its dependencies exist.
import { spawn, spawnSync } from "node:child_process";
import { createHash, createPublicKey, verify } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import tls from "node:tls";
import { fileURLToPath } from "node:url";

export const DEFAULT_BASE = "https://agent.ascii.computer/content/";
// Ed25519, SPKI PEM. Keep in sync with src/update/release-key.js (a test checks).
export const RELEASE_PUBLIC_KEYS = Object.freeze([
  "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAt/YSii83MQElF5uSmLekHqIDl2TzlmKnwo2Hu/Mdv74=\n-----END PUBLIC KEY-----\n",
]);
const CHANNELS = ["stable", "beta"];
const MAX_MANIFEST_BYTES = 4_000_000;
const MAX_SIGNATURE_CHARS = 512;
const MAX_FILES = 20_000;
const MAX_FILE_BYTES = 200_000_000;
const MAX_RELEASE_BYTES = 1_000_000_000;
const CONCURRENCY = 8;
const MAX_OUTPUT_CHARS = 20_000;
const NPM_ERROR_LINES = 12;
const SHA256 = /^[0-9a-f]{64}$/;
const COMMIT = /^[0-9a-f]{7,40}$/;
const VERSION = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]{1,40})?$/;
const SEGMENT = /^[A-Za-z0-9._@+-][A-Za-z0-9._@+ -]{0,127}$/;
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;
const MODULES_FILE = /^modules\/[A-Za-z0-9._-]{1,160}\.zip$/;
const RESERVED = new Set(["release.json", ".complete", "node_modules", "versions"]);
export const NOTHING_TO_DO = 3;

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const megabytes = (bytes) => (bytes / 1_000_000).toFixed(1);

// Marks, spinner frames and bar cells the terminal can draw. Windows consoles
// other than Windows Terminal lack most symbols, so they get the few that the
// classic console fonts have; output that is not a terminal gets plain ASCII.
const GLYPHS = {
  unicode: { ok: "\u2713", fail: "\u2717", frames: [..."\u280B\u2819\u2839\u2838\u283C\u2834\u2826\u2827\u2807\u280F"], full: "\u2588", empty: "\u2591" },
  classic: { ok: "\u221A", fail: "x", frames: ["|", "/", "-", "\\"], full: "\u2588", empty: "\u2591" },
  ascii: { ok: "+", fail: "x", frames: ["|", "/", "-", "\\"], full: "#", empty: "-" },
};
const BAR_CELLS = 20;

export function glyphsFor(isTerminal, env = process.env, platform = process.platform) {
  if (!isTerminal) return GLYPHS.ascii;
  if (platform === "win32") return env.WT_SESSION || env.TERM_PROGRAM || env.ConEmuTask ? GLYPHS.unicode : GLYPHS.classic;
  return /utf-?8/i.test(env.LC_ALL || env.LC_CTYPE || env.LANG || "") ? GLYPHS.unicode : GLYPHS.ascii;
}

// The installer's output: one line per finished step. On a terminal the
// running step is a single line that redraws (spinner, progress bar);
// anywhere else only finished steps are written. install.ps1, install.sh and
// scripts/install-edith.ps1 print their steps in the same shape.
export function createReporter(stream = process.stdout, env = process.env) {
  const live = Boolean(stream.isTTY);
  const glyphs = glyphsFor(live, env);
  const colors = live && !env.NO_COLOR;
  const paint = (code, text) => (colors && text ? `\x1b[${code}m${text}\x1b[0m` : text);
  let running = null, timer = null, frame = 0;

  const draw = () => {
    const head = `  ${glyphs.frames[frame % glyphs.frames.length]} `;
    const filled = running.fraction === null ? 0 : Math.round(Math.min(1, Math.max(0, running.fraction)) * BAR_CELLS);
    const bar = running.fraction === null ? "" : `  ${paint(96, glyphs.full.repeat(filled))}${paint(90, glyphs.empty.repeat(BAR_CELLS - filled))}`;
    // Never wider than the terminal: a wrapped line cannot be redrawn in place.
    const room = (stream.columns || 80) - 1 - head.length - running.label.length - (bar ? BAR_CELLS + 2 : 0);
    const detail = running.detail ? `  ${running.detail}`.slice(0, Math.max(0, room)) : "";
    stream.write(`\r\x1b[2K${paint(96, head)}${running.label}${bar}${paint(90, detail)}`);
  };
  const stop = () => {
    if (timer) { clearInterval(timer); timer = null; stream.write("\r\x1b[2K"); }
    running = null;
  };
  const finish = (mark, text, detail) => {
    stop();
    const [first, ...rest] = String(text).split("\n");
    stream.write(`  ${mark} ${first}${detail ? `  ${paint(90, detail)}` : ""}\n`);
    for (const line of rest) stream.write(`    ${line}\n`);
  };
  return {
    // Begins the running step; the next start, done or fail replaces it.
    start(label, detail = "") {
      stop();
      if (!live) return;
      running = { label, detail, fraction: null };
      draw();
      timer = setInterval(() => { frame++; draw(); }, 80);
      timer.unref();
    },
    // What the running step is doing now; a fraction (0 to 1) adds a progress bar.
    update(detail, fraction = null) { if (running) Object.assign(running, { detail, fraction }); },
    done(label, detail = "") { finish(paint(92, glyphs.ok), label, detail); },
    fail(message) { finish(paint(91, glyphs.fail), message, ""); },
    note(text) { stop(); stream.write(`    ${paint(90, text)}\n`); },
    stop,
  };
}

export const silentReporter = Object.freeze({ start() {}, update() {}, done() {}, fail() {}, note() {}, stop() {} });

// Work networks that inspect HTTPS re-sign it with a company root that IT
// adds to the system store; Node only trusts its own list unless told to.
export function trustSystemCertificates(api = tls) {
  try {
    if (typeof api.getCACertificates !== "function" || typeof api.setDefaultCACertificates !== "function") return;
    const same = (pem) => pem.replace(/\s+/g, "");
    const current = api.getCACertificates("default");
    const known = new Set(current.map(same));
    const extra = api.getCACertificates("system").filter((pem) => !known.has(same(pem)));
    if (extra.length) api.setDefaultCACertificates([...current, ...extra]);
  } catch { /* the bundled list still works for most networks */ }
}

export function verifySignature(bytes, signatureText, publicKeys = RELEASE_PUBLIC_KEYS) {
  const text = String(signatureText ?? "").trim();
  if (!text || text.length > MAX_SIGNATURE_CHARS || !/^[A-Za-z0-9+/]+={0,2}$/.test(text)) return false;
  const signature = Buffer.from(text, "base64");
  return publicKeys.some((pem) => { try { return verify(null, bytes, createPublicKey(pem), signature); } catch { return false; } });
}

// A relative path that cannot leave the install folder on any platform.
export function safePath(path) {
  if (typeof path !== "string" || !path || path.length > 400) return false;
  const segments = path.split("/");
  if (RESERVED.has(segments[0].toLowerCase()) || segments[0] === ".git") return false;
  return segments.every((segment) => SEGMENT.test(segment) && segment !== "." && segment !== ".." &&
    !/[. ]$/.test(segment) && !WINDOWS_RESERVED.test(segment) && segment.toLowerCase() !== "node_modules");
}

class Expired extends Error {}

// The signed channel manifest, checked field by field. Throws on anything unexpected.
export function parseManifest(bytes, channel, now = Date.now()) {
  let manifest;
  try { manifest = JSON.parse(bytes.toString("utf8")); } catch { throw new Error("The release manifest is not valid JSON."); }
  // "EDITH": the name releases were signed under before the rename to Wingman. It stays, so every installed copy keeps accepting them.
  const valid = manifest && manifest.format === 2 && manifest.name === "EDITH" && manifest.channel === channel &&
    VERSION.test(manifest.version ?? "") && COMMIT.test(manifest.commit ?? "") && !Number.isNaN(Date.parse(manifest.releasedAt)) &&
    !Number.isNaN(Date.parse(manifest.expires)) && Array.isArray(manifest.files) && manifest.files.length > 0 && manifest.files.length <= MAX_FILES;
  if (!valid) throw new Error("The release manifest is missing fields or has invalid values.");
  if (Date.parse(manifest.expires) <= now) throw new Expired(`The ${channel} release information expired on ${manifest.expires.slice(0, 10)}; ask whoever publishes Wingman to republish it.`);
  const seen = new Set();
  let total = 0;
  const files = manifest.files.map((entry) => {
    const [path, hash, size] = Array.isArray(entry) ? entry : [];
    if (!safePath(path) || !SHA256.test(hash ?? "") || !Number.isSafeInteger(size) || size < 0 || size > MAX_FILE_BYTES) {
      throw new Error("The release manifest lists a file with an invalid path, hash or size.");
    }
    if (seen.has(path.toLowerCase())) throw new Error("The release manifest lists a file twice.");
    seen.add(path.toLowerCase());
    total += size;
    return { path, sha256: hash, size };
  });
  if (total > MAX_RELEASE_BYTES) throw new Error("The release is too large.");
  if (!seen.has("src/main.js")) throw new Error("The release manifest does not contain Wingman.");
  const builds = manifest.modules?.builds && typeof manifest.modules.builds === "object" ? manifest.modules.builds : {};
  const modules = Object.fromEntries(Object.entries(builds).filter(([, build]) => build && MODULES_FILE.test(build.file ?? "") &&
    Number.isSafeInteger(build.size) && build.size > 0 && build.size <= MAX_RELEASE_BYTES && SHA256.test(build.sha256 ?? "")));
  // The source archive, named by its own SHA-256 (optional: older releases have none).
  const source = manifest.source ?? null;
  if (source !== null && !(source && SHA256.test(source.sha256 ?? "") && source.file === `source/${source.sha256}.zip` &&
    Number.isSafeInteger(source.size) && source.size > 0 && source.size <= MAX_RELEASE_BYTES)) {
    throw new Error("The release manifest is missing fields or has invalid values.");
  }
  return { channel, version: manifest.version, commit: manifest.commit, releasedAt: manifest.releasedAt, files, source, modules };
}

class NotFound extends Error {}

// Downloads url into memory (at most maxBytes). fetch first; curl when fetch
// cannot connect or is refused (some proxies, TLS setups and web filters only
// let curl through).
export async function download(url, maxBytes, { fetchImpl = fetch, curl = curlDownload, onProgress } = {}) {
  let response;
  try { response = await fetchImpl(url, { redirect: "follow", headers: { "Cache-Control": "no-cache" } }); }
  catch (error) {
    const fallback = curl(url, maxBytes);
    if (fallback) return fallback;
    throw new Error(`Could not reach ${new URL(url).host}: ${error.cause?.code ?? error.message}`);
  }
  if (new URL(url).protocol === "https:" && response.url && new URL(response.url).protocol !== "https:") throw new Error("The release server redirected to an insecure address; refused.");
  if (response.status === 404) throw new NotFound(`${url} was not found.`);
  if (!response.ok) {
    // Often a web filter's block page: never shown, and curl may be let through.
    await response.body?.cancel().catch(() => {});
    const fallback = curl(url, maxBytes);
    if (fallback) return fallback;
    throw new Error(`${url} returned HTTP ${response.status}. If this network filters the web, ask IT to allow ${new URL(url).host}.`);
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > maxBytes) throw new Error(`${url} is larger than expected.`);
    chunks.push(chunk);
    onProgress?.(size);
  }
  return Buffer.concat(chunks);
}

function curlDownload(url, maxBytes) {
  const curl = process.platform === "win32" ? join(process.env.SystemRoot || "C:\\Windows", "System32", "curl.exe") : "curl";
  const secure = new URL(url).protocol === "https:";
  const result = spawnSync(curl, ["--fail", "--silent", "--show-error", "--location", "--max-redirs", "5", "--proto", secure ? "=https" : "=https,http",
    "--proto-redir", secure ? "=https" : "=https,http", "--max-filesize", String(maxBytes), url], { maxBuffer: maxBytes + 1, windowsHide: true });
  return result.status === 0 && Buffer.isBuffer(result.stdout) ? result.stdout : null;
}

async function signedManifest(base, channel, options) {
  const url = `${base}channels/${channel}.json`;
  const bytes = await download(url, MAX_MANIFEST_BYTES, options);
  const signature = await download(`${url}.sig`, MAX_SIGNATURE_CHARS, options);
  if (!verifySignature(bytes, signature.toString("utf8"), options.publicKeys)) {
    throw new Error(`The ${channel} release on ${new URL(base).host} is not signed by the Wingman release key, so nothing was installed.`);
  }
  return parseManifest(bytes, channel, options.now?.() ?? Date.now());
}

// The release to install: stable's newest, or for beta whichever of beta and
// stable is newer (as the updater does). Beta reads two manifests, so one
// that is missing or has expired leaves the other; an expired manifest is
// never installed.
export async function latestRelease(base, channel, options = {}) {
  const unpublished = () => new Error(`No Wingman release has been published at ${base} yet.`);
  const expired = {};
  const usable = (name) => signedManifest(base, name, options).catch((error) => {
    if (error instanceof NotFound) return null;
    if (!(error instanceof Expired) || channel !== "beta") throw error;
    expired[name] = error;
    return null;
  });
  const stable = await usable("stable");
  if (channel !== "beta") {
    if (!stable) throw unpublished();
    return stable;
  }
  const beta = await usable("beta");
  if (!beta && !stable) throw expired.beta ?? expired.stable ?? unpublished();
  return beta && (!stable || Date.parse(beta.releasedAt) > Date.parse(stable.releasedAt)) ? beta : stable;
}

async function inParallel(items, limit, work) {
  let next = 0;
  const worker = async () => { while (next < items.length) await work(items[next++]); };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

// What came in place of a file, when that tells the release's files (intact
// on the server) from a network that swaps or cuts them: a filter's page by
// its title, never its content, else the size.
export function arrivedInstead(bytes, size) {
  const title = /<title[^>]*>\s*([^<]{1,80}?)\s*<\/title>/i.exec(bytes.subarray(0, 8000).toString("latin1"))?.[1].replace(/[^\x20-\x7E]/g, "");
  if (title) return ` (this network sent a web page instead: "${title}")`;
  return bytes.length === size ? "" : ` (${bytes.length} of ${size} bytes arrived)`;
}

async function verifiedDownload(base, file, size, hash, label, options) {
  for (let attempt = 1; ; attempt++) {
    try {
      const bytes = await download(`${base}${file}`, size, options);
      if (bytes.length !== size || sha256(bytes) !== hash) throw Object.assign(new Error(`${label} did not match its signed checksum${arrivedInstead(bytes, size)}, so nothing was installed.`), { mismatch: true });
      return bytes;
    } catch (error) {
      if (attempt >= 3 || error instanceof NotFound) throw error;
    }
  }
}

// Writes every file of the release into staging, each checked against the manifest.
async function writeFiles(release, staging, base, options) {
  const bySha = new Map();
  for (const file of release.files) bySha.set(file.sha256, [...(bySha.get(file.sha256) ?? []), file]);
  const groups = [...bySha.values()];
  const total = groups.reduce((sum, [file]) => sum + file.size, 0);
  let received = 0;
  await inParallel(groups, CONCURRENCY, async ([first, ...copies]) => {
    const bytes = first.size === 0 ? Buffer.alloc(0) : await verifiedDownload(base, `objects/${first.sha256}`, first.size, first.sha256, first.path, options);
    if (first.size === 0 && first.sha256 !== sha256(bytes)) throw new Error(`${first.path} did not match its signed checksum.`);
    for (const file of [first, ...copies]) {
      const path = join(staging, ...file.path.split("/"));
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, bytes);
    }
    received += first.size;
    options.report.update(`${megabytes(received)} of ${megabytes(total)} MB`, total ? received / total : 1);
  });
}

// The release's files: its source archive, unpacked and checked file by file
// against the manifest, else (a release published before the archive) each
// file on its own. The archive goes beside staging, never inside it.
async function writeRelease(release, staging, base, options) {
  const { source } = release;
  if (!source) return writeFiles(release, staging, base, options);
  const archive = `${staging}.source.zip`;
  try {
    const onProgress = (received) => options.report.update(`${megabytes(received)} of ${megabytes(source.size)} MB`, received / source.size);
    writeFileSync(archive, await verifiedDownload(base, source.file, source.size, source.sha256, "The release archive", { ...options, onProgress }));
    if (!(await extractZip(archive, staging))) throw new Error("The release archive could not be unpacked, so nothing was installed.");
  } finally { rmSync(archive, { force: true }); }
  checkUnpacked(release, staging);
}

// Throws unless staging holds exactly the manifest's files, each with its
// signed size and SHA-256.
function checkUnpacked(release, staging) {
  const listed = new Map(release.files.map((file) => [file.path, file]));
  const wrong = (why) => new Error(`The release archive ${why}, so nothing was installed.`);
  const walk = (folder, prefix) => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = join(folder, entry.name);
      if (entry.isDirectory()) { walk(full, path); continue; }
      const file = listed.get(path);
      if (!entry.isFile() || !file) throw wrong(`holds ${path}, which its signed manifest does not list`);
      listed.delete(path);
      if (statSync(full).size !== file.size || sha256(readFileSync(full)) !== file.sha256) throw wrong(`file ${path} did not match its signed checksum`);
    }
  };
  walk(staging, "");
  if (listed.size) throw wrong(`is missing ${[...listed.keys()][0]}`);
}

// Runs a program without blocking, so the running step keeps redrawing.
// Resolves { status, output }: the exit code (null if it could not start or
// was stopped) and the end of what it wrote.
function run(command, args, options) {
  return new Promise((done) => {
    let output = "";
    const keep = (chunk) => { output = `${output}${chunk}`.slice(-MAX_OUTPUT_CHARS); };
    const child = spawn(command, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"], ...options });
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    child.once("error", () => done({ status: null, output }));
    child.once("close", (status) => done({ status, output }));
  });
}

async function extractZip(archive, destination) {
  const command = process.platform === "win32"
    ? [join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe"), ["-xf", archive, "-C", destination]]
    : ["unzip", ["-q", "-o", archive, "-d", destination]];
  return (await run(command[0], command[1], { timeout: 600_000 })).status === 0;
}

async function npmCi(directory, node) {
  const npm = [join(dirname(node), "node_modules", "npm", "bin", "npm-cli.js"), join(dirname(node), "..", "lib", "node_modules", "npm", "bin", "npm-cli.js")]
    .find((candidate) => existsSync(candidate));
  if (!npm) throw new Error("npm was not found next to Node.js, so the dependencies could not be installed.");
  const result = await run(node, [npm, "ci", "--omit=dev", "--no-audit", "--no-fund"], { cwd: directory, timeout: 900_000 });
  if (result.status === 0) return;
  // npm's own last lines say why (no registry access, a proxy, a full disk).
  const reason = result.output.trim().split(/\r?\n/).slice(-NPM_ERROR_LINES).join("\n");
  throw new Error(`npm ci failed. This computer needs access to the npm registry (or your proxy or mirror).${reason ? `\n${reason}` : ""}`);
}

// node_modules: the release's prebuilt archive for this platform, else npm ci.
async function addDependencies(release, staging, base, options) {
  const { report } = options;
  const platformKey = options.platformKey ?? `${process.platform}-${process.arch}`;
  const build = release.modules[platformKey];
  if (build) {
    const archive = join(staging, ".modules.zip");
    try {
      report.start("Dependencies", "downloading");
      const onProgress = (received) => report.update(`${megabytes(received)} of ${megabytes(build.size)} MB`, received / build.size);
      writeFileSync(archive, await verifiedDownload(base, build.file, build.size, build.sha256, "The dependencies archive", { ...options, onProgress }));
      report.start("Dependencies", "unpacking");
      if (await extractZip(archive, staging) && existsSync(join(staging, "node_modules"))) {
        report.done("Dependencies", `prebuilt for ${platformKey}, ${megabytes(build.size)} MB`);
        return "prebuilt";
      }
      rmSync(join(staging, "node_modules"), { recursive: true, force: true });
    } finally { rmSync(archive, { force: true }); }
  }
  report.start("Dependencies", "installing with npm ci (this can take a few minutes)");
  await (options.npmCi ?? npmCi)(staging, options.node ?? process.execPath);
  report.done("Dependencies", "installed with npm ci");
  return "npm";
}

function isInstalled(directory) {
  return existsSync(join(directory, "src", "main.js")) && existsSync(join(directory, "package.json"));
}

// --- Updating an installed copy ---------------------------------------------
// An installed copy is never written over: a running Wingman may be using its
// files. A newer release is staged beside it in versions/<commit> and made
// the channel's release, and the launcher (src/main.js) starts it next time.
// This is the layout of src/update/versions.js and what Settings, Updates
// does in the desktop app, kept here because the terminal has no Settings
// and this file runs without Wingman. test/installer-update.test.js runs the
// app's own updater over what this leaves.

const versionsDir = (target) => join(target, "versions");
const versionDir = (target, commit) => join(versionsDir(target), commit);
const modulesDir = (target) => join(versionsDir(target), "modules");
const readJson = (path) => { try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; } };
const validCommit = (value) => (typeof value === "string" && COMMIT.test(value) ? value : null);
// Short hashes differ in length: one being a prefix of the other is the same commit.
const sameCommit = (a, b) => Boolean(a && b) && (a.startsWith(b) || b.startsWith(a));
const isComplete = (directory) => existsSync(join(directory, ".complete")) && existsSync(join(directory, "src", "main.js"));
const isLink = (path) => { try { return lstatSync(path).isSymbolicLink(); } catch { return false; } };

// { channel, stable, beta }: the chosen channel and each channel's release
// (null: the install folder's own copy).
function readActive(target) {
  const saved = readJson(join(versionsDir(target), "active.json"));
  return { channel: CHANNELS.includes(saved?.channel) ? saved.channel : "stable", stable: validCommit(saved?.stable), beta: validCommit(saved?.beta) };
}

function writeActive(target, active) {
  mkdirSync(versionsDir(target), { recursive: true });
  const temporary = join(versionsDir(target), `active.json.${process.pid}.tmp`);
  writeFileSync(temporary, `${JSON.stringify({ channel: active.channel, stable: active.stable, beta: active.beta }, null, 2)}\n`);
  renameSync(temporary, join(versionsDir(target), "active.json"));
}

// The folder a channel runs from: its complete release (beta without one of
// its own runs stable's), else the install folder's own copy.
function channelFolder(target, active, channel) {
  const commit = channel === "beta" ? active.beta ?? active.stable : active.stable;
  return commit && isComplete(versionDir(target, commit)) ? versionDir(target, commit) : target;
}

// Newer: released later, and a different commit.
function isNewer(release, current) {
  if (!validCommit(current?.commit) || Number.isNaN(Date.parse(current?.releasedAt))) return true;
  return !sameCommit(release.commit, current.commit) && Date.parse(release.releasedAt) > Date.parse(current.releasedAt);
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === "EPERM"; }
}

// The lock a process holds while it stages into versions/ (the app's updater
// takes the same one). Returns the function that releases it.
function lockStaging(target) {
  const path = join(versionsDir(target), ".staging.lock");
  mkdirSync(versionsDir(target), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(path, String(process.pid), { flag: "wx" });
      return () => rmSync(path, { force: true });
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      let owner = 0;
      try { owner = Number(readFileSync(path, "utf8")); } catch { /* released meanwhile */ }
      if (Number.isSafeInteger(owner) && owner > 0 && owner !== process.pid && alive(owner)) break;
      rmSync(path, { force: true });
    }
  }
  throw new Error("Wingman is downloading an update into this folder right now. Run this again when it has finished.");
}

// Removes a staged or old release. Its node_modules is a link to a shared
// set, which is unlinked first so the shared files are never followed.
function removeTree(directory) {
  const modules = join(directory, "node_modules");
  if (isLink(modules)) unlinkSync(modules);
  rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

// The lockfile's dependencies without Wingman's own version, so a version bump
// alone does not change which node_modules a release uses.
export function lockFingerprint(path) {
  let text;
  try { text = readFileSync(path, "utf8"); } catch { return null; }
  try {
    const lock = JSON.parse(text);
    delete lock.version;
    if (lock.packages?.[""]) delete lock.packages[""].version;
    return sha256(JSON.stringify(lock));
  } catch { return sha256(text); }
}

// node_modules for the staged release, as a link: the set for its lockfile
// in versions/modules/<fingerprint> (releases with the same dependencies
// share it), the install folder's own when its lockfile is the same, else a
// new set from the release's prebuilt archive or npm ci.
async function linkDependencies(release, staging, target, base, options) {
  const fingerprint = lockFingerprint(join(staging, "package-lock.json"));
  if (!fingerprint) return "none";
  const link = (source) => symlinkSync(source, join(staging, "node_modules"), process.platform === "win32" ? "junction" : "dir");
  const shared = join(modulesDir(target), fingerprint);
  let source = "shared";
  if (!existsSync(join(shared, ".complete"))) {
    const own = join(target, "node_modules");
    if (lockFingerprint(join(target, "package-lock.json")) === fingerprint && existsSync(own) && !isLink(own)) {
      link(own);
      options.report.done("Dependencies", "unchanged");
      return "install_folder";
    }
    const building = join(modulesDir(target), `.staging-${fingerprint}`);
    removeTree(building);
    mkdirSync(building, { recursive: true });
    try {
      for (const name of ["package.json", "package-lock.json"]) copyFileSync(join(staging, name), join(building, name));
      source = await addDependencies(release, building, base, options);
      writeFileSync(join(building, ".complete"), `${fingerprint}\n`);
      removeTree(shared);
      renameSync(building, shared);
    } catch (error) {
      removeTree(building);
      throw error;
    }
  } else options.report.done("Dependencies", "unchanged");
  link(join(shared, "node_modules"));
  return source;
}

// Downloads the release into versions/<commit>, complete with dependencies.
// A release already there (the other channel's) is kept as it is.
async function stageRelease(release, target, base, options) {
  const { report } = options;
  const directory = versionDir(target, release.commit);
  if (isComplete(directory)) return "on disk";
  const staging = join(versionsDir(target), `.staging-${release.commit}`);
  removeTree(staging);
  mkdirSync(staging, { recursive: true });
  try {
    const size = release.files.reduce((sum, file) => sum + file.size, 0);
    report.start("Downloading", `${release.files.length} files`);
    await writeRelease(release, staging, base, options);
    report.done(`${release.files.length} files, ${megabytes(size)} MB`, "every file matches its signed SHA-256");
    const dependencies = await linkDependencies(release, staging, target, base, options);
    writeFileSync(join(staging, "release.json"), `${JSON.stringify(releaseStamp(release), null, 2)}\n`);
    writeFileSync(join(staging, ".complete"), `${JSON.stringify({ commit: release.commit, staged: new Date().toISOString(), modules: dependencies })}\n`);
    removeTree(directory);
    renameSync(staging, directory);
    return dependencies;
  } catch (error) {
    removeTree(staging);
    throw error;
  }
}

// Commits that live processes run (versions/running/<pid>.json, written by
// the launcher). Records of processes that have exited are removed.
function runningCommits(target) {
  const directory = join(versionsDir(target), "running");
  const commits = new Set();
  let names = [];
  try { names = readdirSync(directory); } catch { return commits; }
  for (const name of names) {
    const record = readJson(join(directory, name));
    if (record && Number.isSafeInteger(record.pid) && alive(record.pid)) {
      if (validCommit(record.commit)) commits.add(record.commit);
    } else if (record) rmSync(join(directory, name), { force: true });
  }
  return commits;
}

// Removes releases that no channel uses and no running Wingman runs, and the
// node_modules sets no remaining release links to. Called holding the lock.
function pruneVersions(target, active) {
  const kept = new Set([active.stable, active.beta, ...runningCommits(target)].filter(Boolean));
  const list = (directory) => { try { return readdirSync(directory); } catch { return []; } };
  for (const name of list(versionsDir(target))) {
    if ((validCommit(name) && !kept.has(name)) || name.startsWith(".staging-")) {
      try { removeTree(versionDir(target, name)); } catch { /* in use: next time */ }
    }
  }
  const used = new Set();
  for (const name of list(versionsDir(target)).filter((entry) => validCommit(entry) && isComplete(versionDir(target, entry)))) {
    try { used.add(basename(dirname(realpathSync(join(versionDir(target, name), "node_modules"))))); } catch { /* none */ }
  }
  for (const name of list(modulesDir(target))) {
    if (!used.has(name)) {
      try { removeTree(join(modulesDir(target), name)); } catch { /* in use: next time */ }
    }
  }
}

const releaseStamp = (release) => ({ version: release.version, commit: release.commit, releasedAt: release.releasedAt, channel: release.channel });

// Brings the installed copy at target up to date. channel: the one asked
// for, which the copy then follows; null keeps the copy's own.
async function updateInstalled(target, channel, base, options) {
  const { report } = options;
  // A developer's tree is updated with git, never from here.
  if (existsSync(join(target, ".git"))) return { status: "checkout", directory: target };
  // Copies from before 5.2 have a launcher that never looks in versions/.
  if (!existsSync(join(target, "src", "update", "versions.js"))) return { status: "too-old", directory: target };
  const followed = channel ?? readActive(target).channel;
  let unlock = () => {};
  try {
    report.start(`Checking the ${followed} release`, new URL(base).host);
    const release = await latestRelease(base, followed, options);
    unlock = lockStaging(target);
    const active = readActive(target);
    const current = readJson(join(channelFolder(target, active, followed), "release.json"));
    if (!isNewer(release, current)) {
      if (active.channel !== followed) writeActive(target, { ...active, channel: followed });
      return { status: "up-to-date", directory: target, channel: followed, version: current.version ?? release.version, commit: current.commit };
    }
    report.done(`Wingman ${release.version} (${release.commit.slice(0, 7)})`, "signature verified");
    const dependencies = await stageRelease(release, target, base, options);
    // A stable release that a beta copy receives (it was newer than beta) is stable's too.
    const next = { ...active, channel: followed, [followed]: release.commit, ...(release.channel === "stable" ? { stable: release.commit } : {}) };
    writeActive(target, next);
    pruneVersions(target, next);
    return { status: "updated", directory: target, channel: followed, version: release.version, commit: release.commit, from: current?.version ?? null, dependencies };
  } catch (error) {
    report.stop();
    throw error;
  } finally { unlock(); }
}

// Installs the channel's newest release into `directory`, or brings the
// installed copy there up to date. channel: stable when a new copy is
// installed without one; an installed copy keeps its own unless one is given.
export async function install({ directory, channel = null, base = DEFAULT_BASE, publicKeys = RELEASE_PUBLIC_KEYS, report = createReporter(), ...options }) {
  if (channel !== null && !CHANNELS.includes(channel)) throw new Error("--channel must be stable or beta.");
  const target = resolve(directory);
  const root = base.endsWith("/") ? base : `${base}/`;
  if (isInstalled(target)) return updateInstalled(target, channel, root, { publicKeys, report, ...options });
  channel ??= "stable";
  if (existsSync(target) && readdirSync(target).length) throw new Error(`${target} already exists and is not a Wingman install. Choose another folder.`);
  const settings = { publicKeys, report, ...options };
  const staging = `${target}.partial-${process.pid}`;
  try {
    report.start(`Checking the ${channel} release`, new URL(root).host);
    const release = await latestRelease(root, channel, settings);
    const size = release.files.reduce((sum, file) => sum + file.size, 0);
    report.done(`Wingman ${release.version} (${release.commit.slice(0, 7)})`, "signature verified");
    mkdirSync(dirname(target), { recursive: true });
    rmSync(staging, { recursive: true, force: true });
    mkdirSync(staging, { recursive: true });
    report.start("Downloading", `${release.files.length} files`);
    await writeRelease(release, staging, root, settings);
    report.done(`${release.files.length} files, ${megabytes(size)} MB`, "every file matches its signed SHA-256");
    const dependencies = await addDependencies(release, staging, root, settings);
    writeFileSync(join(staging, "release.json"), `${JSON.stringify(releaseStamp(release), null, 2)}\n`);
    // The updater follows the chosen channel (src/update/versions.js).
    mkdirSync(join(staging, "versions"), { recursive: true });
    writeFileSync(join(staging, "versions", "active.json"), `${JSON.stringify({ channel, stable: null, beta: null }, null, 2)}\n`);
    if (existsSync(target)) rmSync(target, { recursive: true, force: true });
    renameSync(staging, target);
    return { status: "installed", directory: target, version: release.version, commit: release.commit, dependencies };
  } catch (error) {
    report.stop();
    rmSync(staging, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    throw error;
  }
}

// Says what install() did and returns the exit code.
export function reportResult(result, report) {
  if (result.status === "checkout") {
    report.done("This Wingman is a git checkout", result.directory);
    report.note("Update it with git pull; nothing was changed.");
    return NOTHING_TO_DO;
  }
  if (result.status === "too-old") {
    report.done("This Wingman is too old to be updated from here", result.directory);
    report.note("Update it from Settings, Updates in the desktop app, or delete the folder and install again; nothing was changed.");
    return NOTHING_TO_DO;
  }
  if (result.status === "up-to-date") {
    report.done(`Wingman ${result.version} is up to date`, `${result.channel} channel, ${result.directory}`);
    return NOTHING_TO_DO;
  }
  if (result.status === "updated") {
    report.done(`Updated Wingman${result.from ? ` ${result.from}` : ""} to ${result.version}`, result.directory);
    report.note("A Wingman that is running keeps its release until it is closed; the new one starts the next time Wingman does.");
    return 0;
  }
  report.done(`Installed Wingman ${result.version}`, result.directory);
  return 0;
}

function argument(argv, name) {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] ?? "" : null;
}

async function main(argv = process.argv.slice(2)) {
  const directory = argument(argv, "--dir");
  if (!directory) throw new Error("Usage: node install.mjs --dir <folder> [--channel stable|beta] [--base <url>]");
  const base = argument(argv, "--base") ?? process.env.EDITH_UPDATE_URL ?? DEFAULT_BASE;
  if (new URL(base).protocol !== "https:" && !argument(argv, "--base")) throw new Error("The release server must use HTTPS.");
  trustSystemCertificates();
  const report = createReporter();
  return reportResult(await install({ directory, channel: argument(argv, "--channel"), base, report }), report);
}

// Node.js gives this file its real path but leaves argv[1] as typed, so the
// two are compared by real path: install.sh runs this from the temporary
// folder, which macOS reaches through a symbolic link (/var, /tmp).
function isEntryPoint(script = process.argv[1]) {
  if (!script) return false;
  const self = fileURLToPath(import.meta.url);
  if (resolve(script) === self) return true;
  try { return realpathSync(script) === realpathSync(self); } catch { return false; }
}

if (isEntryPoint()) {
  main().then((code) => { process.exitCode = code; }, (error) => {
    createReporter(process.stderr).fail(`Wingman install failed: ${error.message}`);
    process.exitCode = 1;
  });
}
