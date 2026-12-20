// What release this copy of Orion is, and the release manifest format.
// An installed copy has release.json at its root (added by
// scripts/release-build.js); a git checkout reports its commit instead and is
// updated with git, never by overwriting its files.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const MAX_RELEASE_BYTES = 1_000_000_000;
const COMMIT = /^[0-9a-f]{7,40}$/;
const VERSION = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]{1,40})?$/;

function readJson(path) {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; }
}

function checkoutDetails(root) {
  try {
    const output = execFileSync("git", ["log", "-1", "--no-show-signature", "--no-color", "--format=%h%n%cI"],
      { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    return output.trim().split(/\r?\n/);
  } catch { return []; }
}

// { version, commit, releasedAt, checkout, channel } for the copy at root:
// channel is the one an installed release was published to (release.json),
// null for a checkout or a copy whose release.json does not say.
export function currentRelease(root) {
  const version = readJson(join(root, "package.json"))?.version ?? "0.0.0";
  const stamped = readJson(join(root, "release.json"));
  if (stamped && COMMIT.test(stamped.commit ?? "") && !Number.isNaN(Date.parse(stamped.releasedAt))) {
    const channel = ["stable", "beta"].includes(stamped.channel) ? stamped.channel : null;
    return { version: stamped.version ?? version, commit: stamped.commit, releasedAt: stamped.releasedAt, checkout: false, channel };
  }
  const checkout = existsSync(join(root, ".git"));
  const [commit, releasedAt] = checkout ? checkoutDetails(root) : [];
  return { version, checkout, channel: null, commit: commit || null, releasedAt: releasedAt || null };
}

// The release notes the copy at root carries, as people read them (What's
// new, #736), or "". Only files of the release's own tree are read, never
// the network, and nothing is written: release.json keeps the shape 6.4
// reads. A stable carries its notes file (docs/releases/<X.Y>.md, or
// <X.Y.Z>.md for a fix), read without its title line; a beta or nightly
// carries the release-note fragments added since the last stable
// (docs/releases/unreleased), each one a list item.
export function releaseNotesOf(root) {
  const version = String(readJson(join(root, "release.json"))?.version ?? readJson(join(root, "package.json"))?.version ?? "");
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (match) {
    const label = Number(match[3]) ? match.slice(1, 4).join(".") : `${match[1]}.${match[2]}`;
    const text = readText(join(root, "docs", "releases", `${label}.md`)).replace(/^# [^\n]*\n/, "").trim();
    if (text) return text.slice(0, MAX_NOTES_CHARS);
  }
  return fragmentNotes(join(root, "docs", "releases", "unreleased")).slice(0, MAX_NOTES_CHARS);
}

function readText(path) {
  try { return readFileSync(path, "utf8").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n"); } catch { return ""; }
}

// The fragments in folder (one paragraph each, scripts/release-notes.js) as
// a Markdown list, in name order; README.md is not one.
function fragmentNotes(folder) {
  let names;
  try { names = readdirSync(folder); } catch { return ""; }
  return names.filter((name) => /^[a-z0-9][a-z0-9-]*\.md$/.test(name)).sort()
    .map((name) => readText(join(folder, name)).split("\n").map((line) => line.trim()).filter(Boolean).join(" "))
    .filter(Boolean).map((text) => `- ${text}`).join("\n");
}

// Channel manifests (channels/<channel>.json, format 2) list every file of a
// release by SHA-256. The files come as one archive, `source`
// (source/<sha256>.zip, checked whole and then file by file against that
// list); releases published before it existed have only objects/<sha256>,
// one per file, which copies up to 6.1 still read. node_modules comes as
// one prebuilt archive per platform, named by the lockfile's fingerprint.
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

// The source archive: named by its own SHA-256.
function validSource(source) {
  return Boolean(source) && typeof source === "object" && SHA256.test(source.sha256 ?? "") && source.file === `source/${source.sha256}.zip` &&
    Number.isSafeInteger(source.size) && source.size > 0 && source.size <= MAX_RELEASE_BYTES;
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
  if (!seen.has("src/main.js")) throw new Error("The release manifest does not contain Orion.");
  return parsed;
}

// The prebuilt dependencies, rebuilt from the checked fields only: nothing
// else a manifest puts there (an address, say) reaches the updater.
function checkedModules(modules) {
  if (!modules) return null;
  return { fingerprint: modules.fingerprint, builds: Object.fromEntries(Object.entries(modules.builds)
    .map(([platform, build]) => [platform, { file: build.file, size: build.size, sha256: build.sha256 }])) };
}

// The manifest's JSON, at most MAX_CHANNEL_MANIFEST_BYTES.
export function manifestJson(bytes) {
  if (bytes.length > MAX_CHANNEL_MANIFEST_BYTES) throw new Error("The release manifest is too large.");
  try { return JSON.parse(bytes.toString("utf8")); } catch { throw new Error("The release manifest is not valid JSON."); }
}

// The oldest Node.js major the release starts on (src/node-floor.js), when
// its manifest names one: a release before 27.1 names none, and starts on 22.
const validMinimumNode = (value) => value === undefined || (Number.isSafeInteger(value) && value >= 1 && value <= 999);

// A parsed manifest object of the given format, checked field by field, as
// { format, name, channel, version, commit, releasedAt, expires, notes,
// files, source, modules, size, minimumNode }. Format 3
// (src/update/release-envelope.js) has every field of format 2.
export function checkedManifest(manifest, channel, format = CHANNEL_FORMAT) {
  const valid = manifest && manifest.format === format && manifest.name === "EDITH" && manifest.channel === channel &&
    VERSION.test(manifest.version ?? "") && COMMIT.test(manifest.commit ?? "") && !Number.isNaN(Date.parse(manifest.releasedAt)) &&
    !Number.isNaN(Date.parse(manifest.expires)) && Date.parse(manifest.expires) > Date.parse(manifest.releasedAt) &&
    (manifest.notes === undefined || (typeof manifest.notes === "string" && manifest.notes.length <= MAX_NOTES_CHARS)) &&
    validModules(manifest.modules) && (manifest.source === undefined || validSource(manifest.source)) && validMinimumNode(manifest.minimumNode);
  if (!valid) throw new Error("The release manifest is missing fields or has invalid values.");
  const files = parseFiles(manifest.files);
  const source = manifest.source ? { file: manifest.source.file, size: manifest.source.size, sha256: manifest.source.sha256 } : null;
  return { format, name: "EDITH", channel, version: manifest.version, commit: manifest.commit, releasedAt: manifest.releasedAt,
    expires: manifest.expires, notes: manifest.notes ?? "", files, source, modules: checkedModules(manifest.modules),
    size: files.reduce((sum, file) => sum + file.size, 0), minimumNode: manifest.minimumNode ?? null };
}

// A format-2 channel manifest (channels/<channel>.json) after its signature
// was checked. Its files are addressed relative to the release tree.
export function parseChannelManifest(bytes, channel) {
  return checkedManifest(manifestJson(bytes), channel, CHANNEL_FORMAT);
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
