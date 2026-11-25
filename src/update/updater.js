// Updates from the release server (HTTPS, or FTP): check (signed manifest), stage (download,
// verify, unpack, install changed dependencies) and hand over to
// scripts/apply-update.js, which replaces the files once EDITH has quit.
// Nothing in the install folder changes until the staged release is complete.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, copyFileSync, createReadStream, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { CONFIG_DIR, PACKAGE_ROOT } from "../constants.js";
import { downloadBuffer, retrieve as transportRetrieve } from "./transport.js";
import { verifyRelease, MAX_SIGNATURE_CHARS } from "./signing.js";
import { currentRelease, isNewer, parseManifest, sameCommit, MAX_MANIFEST_BYTES } from "./release.js";

// HTTPS (Caddy) serves the same tree as the FTP server; ftp:// addresses
// still work through EDITH_UPDATE_URL.
export const DEFAULT_UPDATE_URL = "https://ftp.ascii.computer/pub/edith/";
export const UPDATES_DIR = join(CONFIG_DIR, "updates");
export const LAST_UPDATE_PATH = join(UPDATES_DIR, "last-update.json");

export function updateBaseUrl(env = process.env) {
  const url = env.EDITH_UPDATE_URL?.trim() || DEFAULT_UPDATE_URL;
  return url.endsWith("/") ? url : `${url}/`;
}

// Why this copy cannot install updates itself, or null.
export function installBlocker(current, env = process.env) {
  if (current.checkout) return "This copy is a git checkout. Update it with git pull instead.";
  if (!env.EDITH_NODE) return "Start EDITH from its shortcut (node src/main.js desktop) to install updates.";
  return null;
}

// { current, latest, available, blocker }. Throws if the manifest is not
// signed by a trusted release key.
export async function checkForUpdate({ root = PACKAGE_ROOT, baseUrl = updateBaseUrl(), download = downloadBuffer, publicKeys, env = process.env, signal } = {}) {
  const current = currentRelease(root);
  const bytes = await download(`${baseUrl}latest.json`, { maxBytes: MAX_MANIFEST_BYTES, signal }).catch((error) => {
    if (error.notFound) throw new Error(`No EDITH release has been published at ${baseUrl} yet.`);
    throw error;
  });
  const signature = await download(`${baseUrl}latest.json.sig`, { maxBytes: MAX_SIGNATURE_CHARS, signal });
  if (!verifyRelease(bytes, signature.toString("utf8"), publicKeys)) {
    throw new Error("The release on the update server is not signed by the EDITH release key, so it was not used. Ask whoever publishes EDITH to republish it.");
  }
  const latest = parseManifest(bytes);
  return { current, latest, available: isNewer(latest, current), blocker: installBlocker(current, env) };
}

function hashFile(path) {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    let size = 0;
    // 8 MiB chunks: the default 64 KiB makes a 158 MB file take many seconds.
    createReadStream(path, { highWaterMark: 8 << 20 }).on("data", (chunk) => { hash.update(chunk); size += chunk.length; })
      .once("error", reject).once("end", () => resolve({ size, sha256: hash.digest("hex") }));
  });
}

// Streams the zip through `retrieve`, hashing as it arrives.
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

// Downloads the release zip, checking its size and SHA-256 against the
// signed manifest before it is kept. downloadFile(url, path, options), when
// given (curl.exe on Windows), writes the file itself; it is hashed after.
// mismatch: the error message when the file fails that check.
export async function downloadRelease(manifest, path, { baseUrl = updateBaseUrl(), retrieve = transportRetrieve, downloadFile = null,
  onProgress = () => {}, signal, mismatch = "The downloaded release did not match its signed checksum, so it was discarded. Try again." } = {}) {
  const partial = `${path}.part`;
  const url = `${baseUrl}${manifest.file}`;
  let result;
  try {
    if (downloadFile) {
      await downloadFile(url, partial, { maxBytes: manifest.size, signal,
        onProgress: ({ received }) => onProgress({ phase: "downloading", received, total: manifest.size }) });
      result = await hashFile(partial);
    } else {
      result = await streamToFile(url, partial, manifest, { retrieve, onProgress, signal });
    }
  } catch (error) {
    rmSync(partial, { force: true });
    throw error;
  }
  if (result.size !== manifest.size || result.sha256 !== manifest.sha256) {
    rmSync(partial, { force: true });
    throw new Error(mismatch);
  }
  renameSync(partial, path);
}

export function extractZip(archive, destination, run = spawnSync) {
  const result = process.platform === "win32"
    ? run("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
      "$ErrorActionPreference = 'Stop'; Expand-Archive -LiteralPath $env:EDITH_ZIP -DestinationPath $env:EDITH_DEST -Force"],
    { encoding: "utf8", windowsHide: true, timeout: 600_000, env: { ...process.env, EDITH_ZIP: archive, EDITH_DEST: destination } })
    : run("unzip", ["-q", "-o", archive, "-d", destination], { encoding: "utf8", timeout: 600_000 });
  if (result.error || result.status !== 0) throw new Error(`Could not unpack the release: ${(result.error?.message || result.stderr || `exit ${result.status}`).trim()}`);
}

// The lockfile's dependencies, without EDITH's own version, so a version
// bump alone does not reinstall dependencies.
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

// npm ci in the staged copy, so the running app's dependencies are untouched
// until the swap. Needs registry access, like the first install.
export function installDependencies(directory, node, run = spawnSync) {
  // Windows keeps npm beside node.exe; Linux and macOS keep it under ../lib.
  const npm = [join(dirname(node), "node_modules", "npm", "bin", "npm-cli.js"),
    join(dirname(node), "..", "lib", "node_modules", "npm", "bin", "npm-cli.js")].find((candidate) => existsSync(candidate));
  if (!npm) throw new Error("The release changes dependencies, but npm was not found next to Node.js.");
  const result = run(node, [npm, "ci", "--omit=dev", "--no-audit", "--no-fund"], { cwd: directory, encoding: "utf8", windowsHide: true, timeout: 900_000 });
  if (result.error || result.status !== 0) {
    throw new Error(`The release changes dependencies and npm ci failed, so nothing was installed: ${(result.error?.message || result.stderr || "").trim().split("\n").slice(-3).join(" ")}`);
  }
}

// Earlier releases staged here were installed or abandoned; each is a full
// copy of EDITH, so they are removed before the next one is downloaded.
function removeStagedReleases(updatesDir) {
  let names = [];
  try { names = readdirSync(updatesDir); } catch { return; }
  for (const name of names) {
    if (!/^[0-9a-f]{7,40}$/.test(name)) continue;
    try { rmSync(join(updatesDir, name), { recursive: true, force: true }); } catch { /* left for the next update */ }
  }
}

// Returns { source, replaceModules } for apply-update.js.
export async function stageRelease(manifest, { root = PACKAGE_ROOT, updatesDir = UPDATES_DIR, env = process.env, extract = extractZip,
  install = installDependencies, onProgress = () => {}, ...options } = {}) {
  const directory = join(updatesDir, manifest.commit);
  removeStagedReleases(updatesDir);
  rmSync(directory, { recursive: true, force: true });
  mkdirSync(directory, { recursive: true });
  const archive = join(directory, manifest.file);
  await downloadRelease(manifest, archive, { ...options, onProgress });
  onProgress({ phase: "unpacking" });
  extract(archive, join(directory, "contents"));
  rmSync(archive, { force: true });
  const source = join(directory, "contents", "EDITH");
  const stamped = (() => { try { return JSON.parse(readFileSync(join(source, "release.json"), "utf8")); } catch { return null; } })();
  if (!existsSync(join(source, "src", "main.js")) || !sameCommit(stamped?.commit, manifest.commit)) {
    throw new Error("The downloaded release does not contain the expected EDITH files.");
  }
  const replaceModules = lockFingerprint(join(source, "package-lock.json")) !== lockFingerprint(join(root, "package-lock.json"));
  if (replaceModules) {
    onProgress({ phase: "installing dependencies" });
    install(source, env.EDITH_NODE);
  }
  return { source, replaceModules };
}

// Writes the plan, copies the updater out of the install folder and starts
// it detached. The caller then quits EDITH; the updater waits for pids.
export function launchApply({ source, replaceModules, current, latest }, { root = PACKAGE_ROOT, updatesDir = UPDATES_DIR, env = process.env,
  pids = [process.pid, process.ppid], start = spawn } = {}) {
  const script = join(updatesDir, "apply-update.mjs");
  copyFileSync(join(root, "scripts", "apply-update.js"), script);
  const plan = {
    source, target: root, pids, node: env.EDITH_NODE, replaceModules,
    backupDir: join(updatesDir, "backup"), resultPath: join(updatesDir, "last-update.json"),
    from: current.commit, to: latest.commit,
  };
  const planPath = join(updatesDir, "apply-plan.json");
  writeFileSync(planPath, JSON.stringify(plan, null, 2));
  start(env.EDITH_NODE, [script, planPath], { detached: true, stdio: "ignore", windowsHide: true }).unref?.();
  return plan;
}

export function lastUpdateResult(path = LAST_UPDATE_PATH) {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; }
}
