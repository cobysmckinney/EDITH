// What release this copy of Wingman is, and the release manifest format.
// A copy installed from a release zip has release.json at its root (added by
// scripts/release-ftp.js); a git checkout reports its commit instead and is
// updated with git, never by overwriting its files.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const MANIFEST_FORMAT = 1;
export const MAX_MANIFEST_BYTES = 16_000;
export const MAX_RELEASE_BYTES = 1_000_000_000;
const COMMIT = /^[0-9a-f]{7,40}$/;
const VERSION = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]{1,40})?$/;
const FILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}\.zip$/;

function readJson(path) {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; }
}

function gitValue(root, args) {
  try { return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true }).trim(); }
  catch { return ""; }
}

// { version, commit, releasedAt, checkout } for the copy at root.
export function currentRelease(root) {
  const version = readJson(join(root, "package.json"))?.version ?? "0.0.0";
  const stamped = readJson(join(root, "release.json"));
  if (stamped && COMMIT.test(stamped.commit ?? "") && !Number.isNaN(Date.parse(stamped.releasedAt))) {
    return { version: stamped.version ?? version, commit: stamped.commit, releasedAt: stamped.releasedAt, checkout: false };
  }
  const checkout = existsSync(join(root, ".git"));
  return {
    version, checkout,
    commit: checkout ? gitValue(root, ["rev-parse", "--short", "HEAD"]) || null : null,
    releasedAt: checkout ? gitValue(root, ["log", "-1", "--format=%cI"]) || null : null,
  };
}

// The release manifest after its signature was checked. Throws on anything
// unexpected, so a malformed manifest never reaches the download step.
export function parseManifest(bytes) {
  if (bytes.length > MAX_MANIFEST_BYTES) throw new Error("The release manifest is too large.");
  let manifest;
  try { manifest = JSON.parse(bytes.toString("utf8")); } catch { throw new Error("The release manifest is not valid JSON."); }
  const valid = manifest && manifest.format === MANIFEST_FORMAT && manifest.name === "EDITH" &&
    VERSION.test(manifest.version ?? "") && COMMIT.test(manifest.commit ?? "") && !Number.isNaN(Date.parse(manifest.releasedAt)) &&
    FILE.test(manifest.file ?? "") && Number.isSafeInteger(manifest.size) && manifest.size > 0 && manifest.size <= MAX_RELEASE_BYTES &&
    /^[0-9a-f]{64}$/.test(manifest.sha256 ?? "") && (manifest.notes === undefined || (typeof manifest.notes === "string" && manifest.notes.length <= 2000));
  if (!valid) throw new Error("The release manifest is missing fields or has invalid values.");
  return manifest;
}

// Channel manifests (channels/<channel>.json, format 2) list every file of a
// release by SHA-256; the files themselves are at objects/<sha256>, so an
// update downloads only the files that changed. node_modules comes as one
// prebuilt archive per platform, named by the lockfile's fingerprint.
export const CHANNEL_FORMAT = 2;
export const MAX_CHANNEL_MANIFEST_BYTES = 4_000_000;
export const MAX_FILES = 20_000;
export const MAX_FILE_BYTES = 200_000_000;
export const MAX_NOTES_CHARS = 8000;
const SHA256 = /^[0-9a-f]{64}$/;
const SEGMENT = /^[A-Za-z0-9._@+-][A-Za-z0-9._@+ -]{0,127}$/;
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;
const MODULES_FILE = /^modules\/[A-Za-z0-9._-]{1,160}\.zip$/;
const PLATFORM = /^[a-z0-9]{2,16}-[a-z0-9]{2,16}$/;
// Written by the updater beside the release's files, never taken from a manifest.
const RESERVED_PATHS = new Set(["release.json", ".complete", "node_modules"]);

// A relative path that cannot leave the release folder on any platform.
export function safeReleasePath(path) {
  if (typeof path !== "string" || !path || path.length > 400) return false;
  const segments = path.split("/");
  if (RESERVED_PATHS.has(segments[0].toLowerCase()) || segments[0] === ".git") return false;
  return segments.every((segment) => SEGMENT.test(segment) && segment !== "." && segment !== ".." &&
    !/[. ]$/.test(segment) && !WINDOWS_RESERVED.test(segment) && segment.toLowerCase() !== "node_modules");
}

function validModules(modules) {
  if (modules === null || modules === undefined) return true;
  if (!modules || typeof modules !== "object" || !SHA256.test(modules.fingerprint ?? "") || !modules.builds || typeof modules.builds !== "object") return false;
  return Object.entries(modules.builds).every(([platform, build]) => PLATFORM.test(platform) && build && MODULES_FILE.test(build.file ?? "") &&
    Number.isSafeInteger(build.size) && build.size > 0 && build.size <= MAX_RELEASE_BYTES && SHA256.test(build.sha256 ?? ""));
}

// Files as [{ path, sha256, size }]. Throws on unsafe or duplicate paths
// (compared case-insensitively, as Windows does).
function parseFiles(files) {
  if (!Array.isArray(files) || !files.length || files.length > MAX_FILES) throw new Error("The release manifest lists no files or too many.");
  const seen = new Set();
  let total = 0;
  const parsed = files.map((entry) => {
    const [path, sha256, size] = Array.isArray(entry) ? entry : [];
    if (!safeReleasePath(path) || !SHA256.test(sha256 ?? "") || !Number.isSafeInteger(size) || size < 0 || size > MAX_FILE_BYTES) {
      throw new Error("The release manifest lists a file with an invalid path, hash or size.");
    }
    const key = path.toLowerCase();
    if (seen.has(key)) throw new Error("The release manifest lists a file twice.");
    seen.add(key);
    total += size;
    return { path, sha256, size };
  });
  if (total > MAX_RELEASE_BYTES) throw new Error("The release is too large.");
  if (!seen.has("src/main.js")) throw new Error("The release manifest does not contain Wingman.");
  return parsed;
}

// A channel manifest after its signature was checked, as
// { format, channel, version, commit, releasedAt, expires, notes, files, modules }.
export function parseChannelManifest(bytes, channel) {
  if (bytes.length > MAX_CHANNEL_MANIFEST_BYTES) throw new Error("The release manifest is too large.");
  let manifest;
  try { manifest = JSON.parse(bytes.toString("utf8")); } catch { throw new Error("The release manifest is not valid JSON."); }
  const valid = manifest && manifest.format === CHANNEL_FORMAT && manifest.name === "EDITH" && manifest.channel === channel &&
    VERSION.test(manifest.version ?? "") && COMMIT.test(manifest.commit ?? "") && !Number.isNaN(Date.parse(manifest.releasedAt)) &&
    !Number.isNaN(Date.parse(manifest.expires)) && Date.parse(manifest.expires) > Date.parse(manifest.releasedAt) &&
    (manifest.notes === undefined || (typeof manifest.notes === "string" && manifest.notes.length <= MAX_NOTES_CHARS)) &&
    validModules(manifest.modules);
  if (!valid) throw new Error("The release manifest is missing fields or has invalid values.");
  const files = parseFiles(manifest.files);
  return { format: CHANNEL_FORMAT, name: "EDITH", channel, version: manifest.version, commit: manifest.commit, releasedAt: manifest.releasedAt,
    expires: manifest.expires, notes: manifest.notes ?? "", files, modules: manifest.modules ?? null,
    size: files.reduce((sum, file) => sum + file.size, 0) };
}

// A signed manifest stops being accepted after its expiry, so a server that
// keeps serving an old one cannot hide newer releases indefinitely.
export function isExpired(manifest, now = Date.now()) {
  return Boolean(manifest.expires) && Date.parse(manifest.expires) <= now;
}

// Short hashes can differ in length, so one being a prefix of the other is
// the same commit.
export function sameCommit(a, b) {
  return Boolean(a && b) && (a.startsWith(b) || b.startsWith(a));
}

// A release is newer when it was released later and is a different commit.
export function isNewer(manifest, current) {
  if (!current.commit || !current.releasedAt) return true;
  return !sameCommit(manifest.commit, current.commit) && Date.parse(manifest.releasedAt) > Date.parse(current.releasedAt);
}
