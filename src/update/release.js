// What release this copy of EDITH is, and the release manifest format.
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
