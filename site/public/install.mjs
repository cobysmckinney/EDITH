// EDITH installer (install.ps1 checks for this first line), for Orion, which was
// called EDITH before 5.5. Shared by install.ps1 (Windows) and install.sh (macOS,
// Linux), which run it with Node.js 22.13+:
//   node install.mjs --dir <folder> [--channel stable|beta] [--base <url>] [--runtime-dir <folder>]
// It installs the newest release of the channel from the release server, or
// brings the copy installed in <folder> up to date. This file is only the
// bootstrap; the release installs itself:
//   1. downloads the channel's signed release information, and refuses it
//      unless the Ed25519 signature is from the Orion release key below
//      (the same keys as src/update/release-key.js) and it has not expired:
//      the format-3 envelope https://agent.ascii.computer/releases/<channel>.json,
//      else (where there is none yet) channels/<channel>.json and its .sig
//      under --base (src/update/release-envelope.js has the format);
//   2. downloads the release's source archive (from its GitHub Release asset
//      for format 3, else source/<sha256>.zip), refuses it unless its size
//      and SHA-256 match that signed manifest, unpacks it into a temporary
//      folder (as an administrator, install.ps1 makes that one only
//      administrators can change) and refuses it unless every file there is
//      one the manifest lists, with its size and SHA-256;
//   3. runs that release's own src/update/install-release.js, which installs
//      it with the app's updater code (src/update/updater.js, versions.js):
//      the files from the same archive, each checked against the manifest's
//      list; dependencies (the prebuilt node_modules for this platform, else
//      npm ci); for an installed copy the staging lock, versions/<commit>,
//      the desktop runtime and versions/active.json, as Settings, Updates in
//      the desktop app does.
// Nothing downloaded runs before steps 1 and 2 have checked it. A new copy
// is moved into --dir in one step; an installed copy is never written over
// (the newer release goes beside it and Orion starts it the next time it
// is started). Without --channel an installed copy keeps the channel it
// follows. Releases published before the shared installer (no source
// archive, or no src/update/install-release.js) are refused.
// --runtime-dir: where an installed copy's update puts a new desktop runtime
// and prunes old ones (Windows). install.ps1 gives Program Files\Wingman\
// electron whenever this runs as an administrator: without it the release's
// installer works in this user's own %LOCALAPPDATA%\edith-electron, where
// any program running as the user could swap a folder for a junction (#983).
// Exit codes: 0 installed or updated, 3 nothing to do (already up to date,
// or a git checkout), 1 failed.
// Node.js built-ins only: this runs before Orion and its dependencies exist.
import { spawn } from "node:child_process";
import { createHash, createPublicKey, verify } from "node:crypto";
import fs, { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import tls from "node:tls";
import { fileURLToPath, pathToFileURL } from "node:url";

export const DEFAULT_BASE = "https://agent.ascii.computer/content/";
// Format 3 (src/update/release-envelope.js, copied because this file runs
// alone; test/release-envelope.test.js checks they agree): the envelope
// folder and the fixed prefix of release asset addresses.
export const DEFAULT_RELEASES = "https://agent.ascii.computer/releases/";
export const RELEASE_ASSET_URL = "https://github.com/cobysmckinney/orion/releases/download/";
const ENVELOPE_FORMAT = 3;
// Ed25519, SPKI PEM. Keep in sync with src/update/release-key.js (a test checks).
export const RELEASE_PUBLIC_KEYS = Object.freeze([
  "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAt/YSii83MQElF5uSmLekHqIDl2TzlmKnwo2Hu/Mdv74=\n-----END PUBLIC KEY-----\n",
]);
// The release's installer, run from its unpacked source archive.
export const INSTALLER_ENTRY = "src/update/install-release.js";
const CHANNELS = ["stable", "beta"];
const MAX_MANIFEST_BYTES = 4_000_000;
const MAX_SIGNATURE_CHARS = 512;
const MAX_ARCHIVE_BYTES = 1_000_000_000;
const SHA256 = /^[0-9a-f]{64}$/;
const COMMIT = /^[0-9a-f]{7,40}$/;
const VERSION = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]{1,40})?$/;
export const NOTHING_TO_DO = 3;

// Calendar versions (src/update/version-scheme.js, #731), copied because this
// file runs alone: 27.1.0 is shown "27.1", 27.1.2 "27.1.2", a nightly
// 27.2.0-beta.20270415 "27.2 beta (Apr 15)", anything before 27 as stored.
// test/version-scheme.test.js checks the copy gives the same answers.
const CALENDAR = /^(\d{2})\.([1-4])\.(0|[1-9]\d*)(?:-beta(?:\.(\d{4})(\d{2})(\d{2})(?:\.[1-9]\d*)?)?)?$/;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function calendarParts(version) {
  const match = CALENDAR.exec(String(version));
  if (!match || Number(match[1]) < 27) return null;
  const date = match[4] ? new Date(Date.UTC(Number(match[4]), Number(match[5]) - 1, Number(match[6]))) : null;
  if (date && (date.getUTCFullYear() !== Number(match[4]) || date.getUTCMonth() !== Number(match[5]) - 1 || date.getUTCDate() !== Number(match[6]))) return null;
  return { line: `${Number(match[1])}.${match[2]}`, fix: Number(match[3]), beta: String(version).includes("-"), month: date?.getUTCMonth(), day: date?.getUTCDate() };
}

export function displayVersion(version) {
  const parts = calendarParts(version);
  if (!parts) return String(version ?? "");
  if (parts.beta) return parts.day === undefined ? `${parts.line} beta` : `${parts.line} beta (${MONTHS[parts.month]} ${parts.day})`;
  return parts.fix === 0 ? parts.line : `${parts.line}.${parts.fix}`;
}

// Semver precedence of two calendar versions (both checked by calendarParts).
function compareCalendar(a, b) {
  const split = (version) => { const [core, pre] = version.split(/-(.*)/s); return { core: core.split(".").map(Number), pre: pre ? pre.split(".") : null }; };
  const left = split(a), right = split(b);
  for (let index = 0; index < 3; index++) if (left.core[index] !== right.core[index]) return left.core[index] < right.core[index] ? -1 : 1;
  if (!left.pre || !right.pre) return left.pre === right.pre ? 0 : left.pre ? -1 : 1;
  for (let index = 0; index < Math.max(left.pre.length, right.pre.length); index++) {
    const x = left.pre[index], y = right.pre[index];
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1;
    if (x === y) continue;
    const xNumber = /^\d+$/.test(x), yNumber = /^\d+$/.test(y);
    if (xNumber && yNumber) return Number(x) < Number(y) ? -1 : 1;
    if (xNumber !== yNumber) return xNumber ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

// Which of stable's and beta's releases a beta install runs, as the updater
// chooses (preferredRelease): the higher version when both are calendar
// versions, else (or when equal) the later published; stable on a tie.
export function preferredRelease(stable, beta) {
  if (!stable || !beta) return stable ?? beta ?? null;
  if (calendarParts(stable.version) && calendarParts(beta.version)) {
    const byVersion = compareCalendar(stable.version, beta.version);
    if (byVersion) return byVersion > 0 ? stable : beta;
  }
  return Date.parse(beta.releasedAt) > Date.parse(stable.releasedAt) ? beta : stable;
}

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
// scripts/install-orion.ps1 print their steps in the same shape. The
// release's installer reports through it too.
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

class Expired extends Error {}
class NotFound extends Error {}

// Where releases are read, from the format-2 base (--base, ORION_UPDATE_URL
// or DEFAULT_BASE), as src/update/release-envelope.js's updateSources: the
// default base gives the website and GitHub Releases; any other serves both
// layouts itself (releases/<channel>.json, releases/download/<tag>/<asset>).
export function updateSources(base = DEFAULT_BASE) {
  const content = base.endsWith("/") ? base : `${base}/`;
  if (content === DEFAULT_BASE) return { releases: DEFAULT_RELEASES, assets: RELEASE_ASSET_URL, content };
  return { releases: `${content}releases/`, assets: `${content}releases/download/`, content };
}

// One path segment of letters, digits, ".", "_" and "-", never "..": a
// manifest names a tag and an asset, never a host.
const TAG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const ASSET = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const segment = (pattern, text) => typeof text === "string" && pattern.test(text) && !text.includes("..");

// The asset address of the file at a format-2 path, from the manifest's
// assets ("<asset>" in its own tag, or "<tag>/<asset>"); throws when it
// names anything else.
export function assetAddress(assets, path, prefix = RELEASE_ASSET_URL) {
  const outside = () => new Error("The release manifest names a file outside Orion's releases.");
  const files = assets?.files;
  if (!assets || !segment(TAG, assets.tag) || !files || typeof files !== "object" || !Object.hasOwn(files, path) || typeof files[path] !== "string") throw outside();
  const parts = files[path].split("/");
  const [tag, name] = parts.length === 1 ? [assets.tag, parts[0]] : parts.length === 2 ? parts : [null, null];
  if (!segment(TAG, tag) || !segment(ASSET, name)) throw outside();
  const url = new URL(`${tag}/${name}`, prefix);
  if (!url.href.startsWith(prefix) || url.search || url.hash) throw outside();
  return url.href;
}

// What the bootstrap needs from a signed channel manifest: the release, its
// source archive and whether it carries the shared installer. The release's
// own updater checks the rest (every file's path, size and hash) before it
// writes anything.
// format 3: the manifest inside an envelope, whose source archive comes from
// its release asset under assetBase.
export function checkManifest(bytes, channel, now = Date.now(), { format = 2, assetBase = RELEASE_ASSET_URL } = {}) {
  let manifest;
  try { manifest = JSON.parse(bytes.toString("utf8")); } catch { throw new Error("The release manifest is not valid JSON."); }
  // "EDITH": the name releases were signed under before the rename to Orion. It stays, so every installed copy keeps accepting them.
  const valid = manifest && manifest.format === format && manifest.name === "EDITH" && manifest.channel === channel &&
    VERSION.test(manifest.version ?? "") && COMMIT.test(manifest.commit ?? "") && !Number.isNaN(Date.parse(manifest.releasedAt)) &&
    !Number.isNaN(Date.parse(manifest.expires)) && Array.isArray(manifest.files);
  if (!valid) throw new Error("The release manifest is missing fields or has invalid values.");
  if (Date.parse(manifest.expires) <= now) throw new Expired(`The ${channel} release information expired on ${manifest.expires.slice(0, 10)}; ask whoever publishes Orion to republish it.`);
  const listed = manifest.source ?? null;
  if ((listed === null && format === ENVELOPE_FORMAT) || (listed !== null && !(listed && SHA256.test(listed.sha256 ?? "") &&
    listed.file === `source/${listed.sha256}.zip` && Number.isSafeInteger(listed.size) && listed.size > 0 && listed.size <= MAX_ARCHIVE_BYTES))) {
    throw new Error("The release manifest is missing fields or has invalid values.");
  }
  // Only the checked fields, and an address only from the assets of format 3.
  const source = listed && { file: listed.file, size: listed.size, sha256: listed.sha256,
    ...(format === ENVELOPE_FORMAT ? { url: assetAddress(manifest.assets, listed.file, assetBase) } : {}) };
  const installer = manifest.files.some((entry) => Array.isArray(entry) && entry[0] === INSTALLER_ENTRY);
  return { channel, version: manifest.version, commit: manifest.commit, releasedAt: manifest.releasedAt, source, installer, files: listedFiles(manifest.files) };
}

// The manifest's files ([path, sha256, size]) by path, for checking the
// unpacked archive. The release's own updater checks the list itself.
function listedFiles(entries) {
  const files = new Map();
  for (const entry of entries) {
    const [path, hash, size] = Array.isArray(entry) ? entry : [];
    if (typeof path === "string" && SHA256.test(hash ?? "") && Number.isSafeInteger(size) && size >= 0) files.set(path, { sha256: hash, size });
  }
  return files;
}

// A program in System32 (tar.exe, curl.exe). install.ps1 runs this as an
// administrator, so the folder comes from Windows, never from %SystemRoot%
// (#940): \\?\GLOBALROOT\SystemRoot is the kernel's own link to the folder
// Windows started from, and its real path involves no environment variable.
// C:\Windows where it cannot be read. src/windows-system.js does the same.
export function windowsSystemTool(name, resolve = realpathSync.native) {
  let folder = null;
  try { folder = String(resolve("\\\\?\\GLOBALROOT\\SystemRoot")).replace(/\\+$/, ""); } catch { /* not readable */ }
  if (!folder || !/^[A-Za-z]:\\[^\\/:*?"<>|]/.test(folder)) folder = "C:\\Windows";
  return join(folder, "System32", name);
}

// curl, for networks that refuse fetch (some proxies, TLS setups and web
// filters only let curl through): the same flags as src/update/curl.js.
// Resolves the bytes, or null when curl could not get them; a missing file
// rejects with NotFound.
function curlDownload(url, maxBytes) {
  const curl = process.platform === "win32" ? windowsSystemTool("curl.exe") : "curl";
  const secure = new URL(url).protocol === "https:";
  const args = ["--fail", "--silent", "--show-error", "--location", "--max-redirs", "5", "--proto", "=https,http",
    "--proto-redir", secure ? "=https" : "=https,http", "--connect-timeout", "30", "--speed-limit", "1", "--speed-time", "60",
    "--header", "Cache-Control: no-cache", ...(process.platform === "win32" ? ["--ssl-revoke-best-effort"] : []),
    "--max-filesize", String(maxBytes), url];
  return new Promise((done, fail) => {
    const chunks = [];
    let size = 0, stderr = "";
    const child = spawn(curl, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.on("data", (chunk) => { size += chunk.length; if (size > maxBytes) child.kill(); else chunks.push(chunk); });
    child.stderr.setEncoding("utf8").on("data", (text) => { if (stderr.length < 4000) stderr += text; });
    child.once("error", () => done(null));
    child.once("close", (status) => {
      if (status === 22 && /\b(404|410)\b/.test(stderr)) fail(new NotFound(`${url} was not found.`));
      else done(status === 0 && size <= maxBytes ? Buffer.concat(chunks) : null);
    });
  });
}

// Downloads url into memory (at most maxBytes): fetch, then curl when fetch
// cannot connect or is refused.
export async function download(url, maxBytes, { fetchImpl = fetch, curl = curlDownload, onProgress } = {}) {
  let response;
  try { response = await fetchImpl(url, { redirect: "follow", headers: { "Cache-Control": "no-cache" } }); }
  catch (error) {
    const fallback = await curl(url, maxBytes);
    if (fallback) return fallback;
    throw new Error(`Could not reach ${new URL(url).host}: ${error.cause?.code ?? error.message}`);
  }
  if (new URL(url).protocol === "https:" && response.url && new URL(response.url).protocol !== "https:") throw new Error("The release server redirected to an insecure address; refused.");
  if (response.status === 404 || response.status === 410) throw new NotFound(`${url} was not found.`);
  if (!response.ok) {
    // Often a web filter's block page: never shown, and curl may be let through.
    await response.body?.cancel().catch(() => {});
    const fallback = await curl(url, maxBytes);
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

// How long to wait before reading a manifest and its signature again when
// they did not match: a publish replaces the two files one after the other.
const SIGNATURE_RETRY_MS = 3_000;

// The channel's format-3 envelope, its signature checked. cached keeps its
// bytes for the release's installer, which checks them again. Rejects with
// NotFound when there is none.
async function envelopeManifest(sources, channel, options, cached) {
  const url = `${sources.releases}${channel}.json`;
  const bytes = await download(url, 2 * MAX_MANIFEST_BYTES + 4096, options);
  let envelope;
  try { envelope = JSON.parse(bytes.toString("utf8")); } catch { envelope = null; }
  if (!envelope || envelope.format !== ENVELOPE_FORMAT || typeof envelope.manifest !== "string" || typeof envelope.signature !== "string") {
    throw new Error(`The ${channel} release information on ${new URL(url).host} is not valid, so nothing was installed.`);
  }
  const manifest = Buffer.from(envelope.manifest, "utf8");
  if (manifest.length > MAX_MANIFEST_BYTES || !verifySignature(manifest, envelope.signature, options.publicKeys)) {
    throw new Error(`The ${channel} release on ${new URL(url).host} is not signed by the Orion release key, so nothing was installed.`);
  }
  cached.set(url, bytes);
  return checkManifest(manifest, channel, options.now?.() ?? Date.now(), { format: ENVELOPE_FORMAT, assetBase: sources.assets });
}

// A channel's release: its format-3 envelope, else its format-2 manifest,
// whose pair is read once more before it is refused when the signature does
// not match. cached keeps the manifest and signature bytes for the release's
// installer, which checks them again.
async function signedManifest(base, channel, options, cached) {
  const sources = updateSources(base);
  try { return await envelopeManifest(sources, channel, options, cached); }
  catch (error) { if (!(error instanceof NotFound)) throw error; }
  const url = `${sources.content}channels/${channel}.json`;
  for (let attempt = 1; ; attempt++) {
    const bytes = await download(url, MAX_MANIFEST_BYTES, options);
    const signature = await download(`${url}.sig`, MAX_SIGNATURE_CHARS, options);
    if (verifySignature(bytes, signature.toString("utf8"), options.publicKeys)) {
      cached.set(url, bytes).set(`${url}.sig`, signature);
      return checkManifest(bytes, channel, options.now?.() ?? Date.now());
    }
    if (attempt >= 2) throw new Error(`The ${channel} release on ${new URL(base).host} is not signed by the Orion release key, so nothing was installed.`);
    await new Promise((done) => setTimeout(done, options.signatureRetryMs ?? SIGNATURE_RETRY_MS));
  }
}

// The release to run: stable's newest, or for beta the preferred of beta's
// and stable's (preferredRelease, as the updater chooses). Beta reads two manifests, so one
// that is missing or has expired leaves the other; an expired manifest is
// never used.
export async function latestRelease(base, channel, options = {}, cached = new Map()) {
  const unpublished = () => new Error(`No Orion release has been published at ${base} yet.`);
  const expired = {};
  const usable = (name) => signedManifest(base, name, options, cached).catch((error) => {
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
  return preferredRelease(stable, beta);
}

// What came in place of a file, when that tells the release's files (intact
// on the server) from a network that swaps or cuts them: a filter's page by
// its title, never its content, else the size.
export function arrivedInstead(bytes, size) {
  const title = /<title[^>]*>\s*([^<]{1,80}?)\s*<\/title>/i.exec(bytes.subarray(0, 8000).toString("latin1"))?.[1].replace(/[^\x20-\x7E]/g, "");
  if (title) return ` (this network sent a web page instead: "${title}")`;
  return bytes.length === size ? "" : ` (${bytes.length} of ${size} bytes arrived)`;
}

// The release's source archive, only when its size and SHA-256 match the
// signed manifest. Three tries.
async function sourceArchive(base, release, options) {
  const { size, sha256: hash, file, url = `${base}${file}` } = release.source;
  const onProgress = (received) => options.report.update(`${megabytes(received)} of ${megabytes(size)} MB`, received / size);
  for (let attempt = 1; ; attempt++) {
    try {
      const bytes = await download(url, size, { ...options, onProgress });
      if (bytes.length !== size || sha256(bytes) !== hash) throw new Error(`The release archive did not match its signed checksum${arrivedInstead(bytes, size)}, so nothing was installed.`);
      return bytes;
    } catch (error) {
      if (attempt >= 3 || error instanceof NotFound) throw error;
    }
  }
}

// Unpacks a zip with Windows' own tar.exe, or unzip elsewhere, without
// blocking (the running step keeps redrawing).
function extractZip(archive, destination) {
  const [command, args] = process.platform === "win32"
    ? [windowsSystemTool("tar.exe"), ["-xf", archive, "-C", destination]]
    : ["unzip", ["-q", "-o", archive, "-d", destination]];
  return new Promise((done) => {
    const child = spawn(command, args, { windowsHide: true, stdio: "ignore", timeout: 600_000 });
    child.once("error", () => done(false));
    child.once("close", (status) => done(status === 0));
  });
}

const readJson = (path) => { try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; } };
const isInstalled = (directory) => existsSync(join(directory, "src", "main.js")) && existsSync(join(directory, "package.json"));
const sameCommit = (a, b) => Boolean(a && b) && (a.startsWith(b) || b.startsWith(a));

// The installed copy's versions/active.json (src/update/versions.js).
function activeOf(target) {
  const saved = readJson(join(target, "versions", "active.json"));
  const commit = (value) => (typeof value === "string" && COMMIT.test(value) ? value : null);
  return { channel: CHANNELS.includes(saved?.channel) ? saved.channel : "stable", stable: commit(saved?.stable), beta: commit(saved?.beta) };
}

// The commit an installed copy's channel runs (as the launcher chooses it),
// so a copy that already runs the newest release downloads nothing more.
// Only that exact case is decided here; anything else is the release's
// installer's to decide.
function runningRelease(target, active, channel) {
  const commit = channel === "beta" ? active.beta ?? active.stable : active.stable;
  const folder = commit ? join(target, "versions", commit) : null;
  const complete = folder && existsSync(join(folder, ".complete")) && existsSync(join(folder, "src", "main.js"));
  return readJson(join(complete ? folder : target, "release.json"));
}

// Throws unless every file unpacked into directory is one the signed
// manifest lists, with its size and SHA-256, and nothing there is a link:
// the release's installer is imported from there. A file the manifest lists
// that is missing is left to the release's own updater, which checks the
// whole tree again before it installs anything.
async function checkUnpacked(directory, files, report) {
  const wrong = (why) => new Error(`The downloaded release ${why}, so nothing was installed. Try again.`);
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
  for (const [index, path] of found.entries()) {
    const listed = files.get(path);
    if (!listed) throw wrong(`holds ${path}, which its signed manifest does not list`);
    const bytes = await readFile(join(directory, ...path.split("/")));
    if (bytes.length !== listed.size || sha256(bytes) !== listed.sha256) throw wrong(`file ${path} did not match its signed checksum`);
    report.update(`${index + 1} of ${found.length} files`, (index + 1) / found.length);
  }
}

// Cleanup must see the .asar file on disk, even on Electron.
const disk = process.getBuiltinModule?.("original-fs") ?? fs;

// Removes path and everything in it, one entry at a time, never going
// through a link or junction: each is removed itself. Never a recursive
// rmSync: the desktop runtime's Node (24) deletes what a junction inside
// the tree points to (#967), and this runs as an administrator. The same as
// src/core/remove-tree.js, copied because this file runs alone. A busy
// entry is tried again, five times at most.
export function removeTreeNoFollow(path, { maxRetries = 5, retryDelay = 200 } = {}) {
  for (let attempt = 1; ; attempt++) {
    try { return removeEntryNoFollow(path); }
    catch (error) {
      if (attempt > maxRetries || !["EBUSY", "EMFILE", "ENFILE", "ENOTEMPTY", "EPERM"].includes(error?.code)) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, retryDelay * attempt);
    }
  }
}

function removeEntryNoFollow(path) {
  let stats;
  try { stats = disk.lstatSync(path); }
  catch (error) { if (["ENOENT", "ENOTDIR"].includes(error.code)) return; throw error; }
  let link = stats.isSymbolicLink();
  if (!link && stats.isDirectory()) { try { disk.readlinkSync(path); link = true; } catch { /* a real folder */ } }
  if (link) {
    try { unlinkSync(path); }
    catch (error) { try { rmdirSync(path); } catch (second) { if (second.code !== "ENOENT") throw error; } }
    return;
  }
  if (stats.isDirectory()) {
    for (const name of disk.readdirSync(path)) removeEntryNoFollow(join(path, name));
    try { rmdirSync(path); } catch (error) { if (error.code !== "ENOENT") throw error; }
    return;
  }
  try { unlinkSync(path); }
  catch (error) {
    // Only a read-only file with no other name (hard links share the bit).
    if (!["EPERM", "EACCES"].includes(error.code) || (stats.mode & 0o200) || stats.nlink > 1) { if (error.code !== "ENOENT") throw error; return; }
    chmodSync(path, stats.mode | 0o200);
    unlinkSync(path);
  }
}

// Downloads, checks and unpacks the release's source archive into a
// temporary folder, checks what was unpacked, then runs the release's own
// installer from it. Run as an administrator by install.ps1, the temporary
// folder is one in Program Files\Wingman that only administrators can
// change (#923): the user's own would let any program running as the user
// change the archive or the installer before it runs.
async function runReleaseInstaller(release, { target, installed, channel, root, cached, settings }) {
  const { report } = settings;
  const work = mkdtempSync(join(tmpdir(), "orion-install-"));
  try {
    report.start("Downloading", "the release archive");
    const archive = join(work, "source.zip");
    writeFileSync(archive, await sourceArchive(root, release, settings));
    report.start("Unpacking", "the release archive");
    const code = join(work, "release");
    mkdirSync(code);
    if (!(await extractZip(archive, code))) throw new Error("The release archive could not be unpacked, so nothing was installed.");
    const entry = join(code, ...INSTALLER_ENTRY.split("/"));
    if (!existsSync(entry)) throw new Error(`The release archive has no ${INSTALLER_ENTRY}, so nothing was installed.`);
    report.start("Unpacking", "checking every file");
    await checkUnpacked(code, release.files, report);
    const { installRelease } = await import(pathToFileURL(entry).href);
    if (typeof installRelease !== "function") throw new Error(`Orion ${displayVersion(release.version)} cannot be installed by this installer. Download the installer again.`);
    const { publicKeys, report: _, fetchImpl, curl, ...passed } = settings;
    return await installRelease({ ...passed, directory: target, installed, channel, base: root, publicKeys, cached, sourceArchive: archive, report, node: process.execPath });
  } finally { removeTreeNoFollow(work); }
}

// Installs the channel's newest release into `directory`, or brings the
// installed copy there up to date. channel: stable when a new copy is
// installed without one; an installed copy keeps its own unless one is given.
export async function install({ directory, channel = null, base = DEFAULT_BASE, publicKeys = RELEASE_PUBLIC_KEYS, report = createReporter(), ...options }) {
  if (channel !== null && !CHANNELS.includes(channel)) throw new Error("--channel must be stable or beta.");
  const target = resolve(directory);
  const root = base.endsWith("/") ? base : `${base}/`;
  const installed = isInstalled(target);
  if (installed) {
    // A developer's tree is updated with git, never from here.
    if (existsSync(join(target, ".git"))) return { status: "checkout", directory: target };
    // Copies from before 5.2 have a launcher that never looks in versions/.
    if (!existsSync(join(target, "src", "update", "versions.js"))) return { status: "too-old", directory: target };
  } else if (existsSync(target) && readdirSync(target).length) {
    throw new Error(`${target} already exists and is not an Orion install. Choose another folder.`);
  }
  const active = installed ? activeOf(target) : null;
  const followed = channel ?? active?.channel ?? "stable";
  const settings = { publicKeys, report, ...options };
  const cached = new Map();
  try {
    report.start(`Checking the ${followed} release`, new URL(root).host);
    const release = await latestRelease(root, followed, settings, cached);
    const running = installed ? runningRelease(target, active, followed) : null;
    if (running && followed === active.channel && sameCommit(running.commit, release.commit)) {
      return { status: "up-to-date", directory: target, channel: followed, version: running.version ?? release.version, commit: running.commit };
    }
    if (!release.source || !release.installer) {
      throw new Error(`Orion ${displayVersion(release.version)} (${followed}) was published before this installer and cannot be installed by it; nothing was changed. ` +
        "Ask whoever publishes Orion to publish a newer release.");
    }
    report.done(`Orion ${displayVersion(release.version)} (${release.commit.slice(0, 7)})`, "signature verified");
    return await runReleaseInstaller(release, { target, installed, channel, root, cached, settings });
  } finally { report.stop(); }
}

// Says what install() did and returns the exit code.
export function reportResult(result, report) {
  if (result.status === "checkout") {
    report.done("This Orion is a git checkout", result.directory);
    report.note("Update it with git pull; nothing was changed.");
    return NOTHING_TO_DO;
  }
  if (result.status === "too-old") {
    report.done("This Orion is too old to be updated from here", result.directory);
    report.note("Update it from Settings, Updates in the desktop app, or delete the folder and install again; nothing was changed.");
    return NOTHING_TO_DO;
  }
  if (result.status === "up-to-date") {
    report.done(`Orion ${displayVersion(result.version)} is up to date`, `${result.channel} channel, ${result.directory}`);
    return NOTHING_TO_DO;
  }
  if (result.status === "updated") {
    report.done(`Updated Orion${result.from ? ` ${displayVersion(result.from)}` : ""} to ${displayVersion(result.version)}`, result.directory);
    report.note("The update takes effect the next time you start Orion.");
    return 0;
  }
  report.done(`Installed Orion ${displayVersion(result.version)}`, result.directory);
  return 0;
}

function argument(argv, name) {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] ?? "" : null;
}

const USAGE = "Usage: node install.mjs --dir <folder> [--channel stable|beta] [--base <url>] [--runtime-dir <folder>]";

// install()'s options from the command line (and the environment).
export function installOptions(argv, env = process.env) {
  const directory = argument(argv, "--dir");
  if (!directory) throw new Error(USAGE);
  // Allow existing deployment settings to select the same server.
  const base = argument(argv, "--base") ?? (env.ORION_UPDATE_URL || env.WINGMAN_UPDATE_URL || env.EDITH_UPDATE_URL || DEFAULT_BASE);
  if (new URL(base).protocol !== "https:" && !argument(argv, "--base")) throw new Error("The release server must use HTTPS.");
  const runtimeDirectory = argument(argv, "--runtime-dir");
  if (runtimeDirectory === "") throw new Error(`--runtime-dir needs a folder.\n${USAGE}`);
  return { directory, channel: argument(argv, "--channel"), base, ...(runtimeDirectory ? { runtimeDirectory: resolve(runtimeDirectory) } : {}) };
}

async function main(argv = process.argv.slice(2)) {
  const options = installOptions(argv);
  trustSystemCertificates();
  const report = createReporter();
  return reportResult(await install({ ...options, report }), report);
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
    createReporter(process.stderr).fail(`Orion install failed: ${error.message}`);
    process.exitCode = 1;
  });
}
