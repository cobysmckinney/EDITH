// EDITH installer, shared by install.ps1 (Windows) and install.sh (macOS,
// Linux), which run it with Node.js 22.13+:
//   node install.mjs --dir <folder> [--channel stable|beta] [--base <url>]
// It installs the newest release of the channel from the release server:
//   1. downloads channels/<channel>.json and its .sig, and refuses it unless
//      the Ed25519 signature is from the EDITH release key below (the same
//      keys as src/update/release-key.js) and it has not expired;
//   2. downloads every file of the release from objects/<sha256> and checks
//      each one's size and SHA-256 against that signed manifest;
//   3. adds dependencies: the release's prebuilt node_modules for this
//      platform (checked the same way), else npm ci;
//   4. moves the finished copy into --dir in one step. Nothing is left
//      behind when any check fails.
// The result is an installed copy (release.json, no .git) that updates
// itself from Settings, Updates. Exit codes: 0 installed, 3 already
// installed there (nothing changed), 1 failed.
// Node.js built-ins only: this runs before EDITH and its dependencies exist.
import { spawnSync } from "node:child_process";
import { createHash, createPublicKey, verify } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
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
const SHA256 = /^[0-9a-f]{64}$/;
const COMMIT = /^[0-9a-f]{7,40}$/;
const VERSION = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]{1,40})?$/;
const SEGMENT = /^[A-Za-z0-9._@+-][A-Za-z0-9._@+ -]{0,127}$/;
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;
const MODULES_FILE = /^modules\/[A-Za-z0-9._-]{1,160}\.zip$/;
const RESERVED = new Set(["release.json", ".complete", "node_modules", "versions"]);
export const ALREADY_INSTALLED = 3;

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const say = (text) => process.stdout.write(`${text}\n`);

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

// The signed channel manifest, checked field by field. Throws on anything unexpected.
export function parseManifest(bytes, channel, now = Date.now()) {
  let manifest;
  try { manifest = JSON.parse(bytes.toString("utf8")); } catch { throw new Error("The release manifest is not valid JSON."); }
  const valid = manifest && manifest.format === 2 && manifest.name === "EDITH" && manifest.channel === channel &&
    VERSION.test(manifest.version ?? "") && COMMIT.test(manifest.commit ?? "") && !Number.isNaN(Date.parse(manifest.releasedAt)) &&
    !Number.isNaN(Date.parse(manifest.expires)) && Array.isArray(manifest.files) && manifest.files.length > 0 && manifest.files.length <= MAX_FILES;
  if (!valid) throw new Error("The release manifest is missing fields or has invalid values.");
  if (Date.parse(manifest.expires) <= now) throw new Error(`The ${channel} release information expired on ${manifest.expires.slice(0, 10)}; ask whoever publishes EDITH to republish it.`);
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
  if (!seen.has("src/main.js")) throw new Error("The release manifest does not contain EDITH.");
  const builds = manifest.modules?.builds && typeof manifest.modules.builds === "object" ? manifest.modules.builds : {};
  const modules = Object.fromEntries(Object.entries(builds).filter(([, build]) => build && MODULES_FILE.test(build.file ?? "") &&
    Number.isSafeInteger(build.size) && build.size > 0 && build.size <= MAX_RELEASE_BYTES && SHA256.test(build.sha256 ?? "")));
  return { channel, version: manifest.version, commit: manifest.commit, releasedAt: manifest.releasedAt, files, modules };
}

class NotFound extends Error {}

// Downloads url into memory (at most maxBytes). fetch first; curl when fetch
// cannot connect or is refused (some proxies, TLS setups and web filters only
// let curl through).
export async function download(url, maxBytes, { fetchImpl = fetch, curl = curlDownload, onReceived } = {}) {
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
    onReceived?.(size);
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
    throw new Error(`The ${channel} release on ${new URL(base).host} is not signed by the EDITH release key, so nothing was installed.`);
  }
  return parseManifest(bytes, channel, options.now?.() ?? Date.now());
}

// The release to install: stable's newest, or for beta whichever of beta and
// stable is newer (as the updater does).
export async function latestRelease(base, channel, options = {}) {
  const stable = await signedManifest(base, "stable", options).catch((error) => {
    if (error instanceof NotFound && channel === "beta") return null;
    if (error instanceof NotFound) throw new Error(`No EDITH release has been published at ${base} yet.`);
    throw error;
  });
  if (channel !== "beta") return stable;
  const beta = await signedManifest(base, "beta", options).catch((error) => { if (error instanceof NotFound) return null; throw error; });
  if (!beta && !stable) throw new Error(`No EDITH release has been published at ${base} yet.`);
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
  let received = 0, shown = -1;
  await inParallel(groups, CONCURRENCY, async ([first, ...copies]) => {
    const bytes = first.size === 0 ? Buffer.alloc(0) : await verifiedDownload(base, `objects/${first.sha256}`, first.size, first.sha256, first.path, options);
    if (first.size === 0 && first.sha256 !== sha256(bytes)) throw new Error(`${first.path} did not match its signed checksum.`);
    for (const file of [first, ...copies]) {
      const path = join(staging, ...file.path.split("/"));
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, bytes);
    }
    received += first.size;
    const percent = total ? Math.floor((received / total) * 10) * 10 : 100;
    if (percent !== shown) { shown = percent; options.progress?.(`  ${percent}%`); }
  });
}

function extractZip(archive, destination) {
  const command = process.platform === "win32"
    ? [join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe"), ["-xf", archive, "-C", destination]]
    : ["unzip", ["-q", "-o", archive, "-d", destination]];
  const result = spawnSync(command[0], command[1], { encoding: "utf8", windowsHide: true, timeout: 600_000 });
  return !result.error && result.status === 0;
}

function npmCi(directory, node) {
  const npm = [join(dirname(node), "node_modules", "npm", "bin", "npm-cli.js"), join(dirname(node), "..", "lib", "node_modules", "npm", "bin", "npm-cli.js")]
    .find((candidate) => existsSync(candidate));
  if (!npm) throw new Error("npm was not found next to Node.js, so the dependencies could not be installed.");
  const result = spawnSync(node, [npm, "ci", "--omit=dev", "--no-audit", "--no-fund"], { cwd: directory, stdio: "inherit", windowsHide: true, timeout: 900_000 });
  if (result.error || result.status !== 0) throw new Error("npm ci failed. This computer needs access to the npm registry (or your proxy or mirror).");
}

// A byte counter that calls show(percent) once for each tenth of total it
// passes (10, 20, ... 100), and again from the start when a download restarts.
export function tenths(total, show) {
  let shown = 0;
  return (received) => {
    const percent = total ? Math.floor((received / total) * 10) * 10 : 100;
    if (percent < shown) shown = 0;
    if (percent > shown) { shown = percent; show(percent); }
  };
}

// node_modules: the release's prebuilt archive for this platform, else npm ci.
async function addDependencies(release, staging, base, options) {
  const build = release.modules[options.platformKey ?? `${process.platform}-${process.arch}`];
  if (build) {
    const archive = join(staging, ".modules.zip");
    try {
      // The largest download by far: silence here looks like a hang.
      options.progress?.(`Downloading the dependencies, ${Math.round(build.size / 1_000_000)} MB...`);
      const onReceived = tenths(build.size, (percent) => options.progress?.(`  ${percent}%`));
      writeFileSync(archive, await verifiedDownload(base, build.file, build.size, build.sha256, "The dependencies archive", { ...options, onReceived }));
      options.progress?.("Unpacking the dependencies...");
      if (extractZip(archive, staging) && existsSync(join(staging, "node_modules"))) return "prebuilt";
      rmSync(join(staging, "node_modules"), { recursive: true, force: true });
    } finally { rmSync(archive, { force: true }); }
  }
  options.progress?.("Installing dependencies with npm ci...");
  (options.npmCi ?? npmCi)(staging, options.node ?? process.execPath);
  return "npm";
}

function isInstalled(directory) {
  return existsSync(join(directory, "src", "main.js")) && existsSync(join(directory, "package.json"));
}

// Installs the channel's newest release into `directory`.
export async function install({ directory, channel = "stable", base = DEFAULT_BASE, publicKeys = RELEASE_PUBLIC_KEYS, progress = say, ...options }) {
  if (!CHANNELS.includes(channel)) throw new Error("--channel must be stable or beta.");
  const target = resolve(directory);
  const root = base.endsWith("/") ? base : `${base}/`;
  if (isInstalled(target)) return { status: "already-installed", directory: target };
  if (existsSync(target) && readdirSync(target).length) throw new Error(`${target} already exists and is not an EDITH install. Choose another folder.`);
  const settings = { publicKeys, progress, ...options };
  progress(`Checking the ${channel} release on ${new URL(root).host}...`);
  const release = await latestRelease(root, channel, settings);
  const size = release.files.reduce((sum, file) => sum + file.size, 0);
  progress(`EDITH ${release.version} (${release.commit.slice(0, 7)}), signature verified. Downloading ${release.files.length} files, ${(size / 1_000_000).toFixed(1)} MB...`);
  mkdirSync(dirname(target), { recursive: true });
  const staging = `${target}.partial-${process.pid}`;
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(staging, { recursive: true });
  try {
    await writeFiles(release, staging, root, settings);
    progress("Every file matches its signed SHA-256.");
    const dependencies = await addDependencies(release, staging, root, settings);
    writeFileSync(join(staging, "release.json"), `${JSON.stringify({ version: release.version, commit: release.commit, releasedAt: release.releasedAt, channel: release.channel }, null, 2)}\n`);
    // The updater follows the chosen channel (src/update/versions.js).
    mkdirSync(join(staging, "versions"), { recursive: true });
    writeFileSync(join(staging, "versions", "active.json"), `${JSON.stringify({ channel, stable: null, beta: null }, null, 2)}\n`);
    if (existsSync(target)) rmSync(target, { recursive: true, force: true });
    renameSync(staging, target);
    return { status: "installed", directory: target, version: release.version, commit: release.commit, dependencies };
  } catch (error) {
    rmSync(staging, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    throw error;
  }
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
  const result = await install({ directory, channel: argument(argv, "--channel") ?? "stable", base });
  if (result.status === "already-installed") {
    say(`EDITH is already installed in ${result.directory}. It updates itself from Settings, Updates; nothing was changed.`);
    return ALREADY_INSTALLED;
  }
  say(`Installed EDITH ${result.version} in ${result.directory}.`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((code) => { process.exitCode = code; }, (error) => {
    process.stderr.write(`EDITH install failed: ${error.message}\n`);
    process.exitCode = 1;
  });
}
