// Builds one zip of the last commit for moving Wingman to another computer
// (for example through OneDrive). The zip holds the tracked source and the
// official Electron archive once, at vendor/electron/, so the destination
// needs no download: no .git history and no node_modules. Run `npm ci` on
// the destination to install dependencies.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const outputDirectory = join(root, "release", "vendored");
// Downloaded archives are kept here (release/ is ignored by git).
const electronCacheDirectory = join(root, "release", "cache", "electron");
const electronManifestPath = "src/desktop/electron-runtime.json";

export function git(...args) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 16_000_000 }).trimEnd();
}

// The bundle is built from HEAD, so uncommitted edits would silently be left
// out. Untracked files are never bundled and do not matter here.
export function assertCommittedTree() {
  const changes = git("status", "--porcelain", "--untracked-files=no");
  if (changes) {
    throw new Error(`Commit or stash these changes first; the bundle is built from the last commit:\n${changes}`);
  }
}

// The Electron manifest as committed: the archive must match this commit.
export function committedElectronManifest() {
  const manifest = JSON.parse(git("show", `HEAD:${electronManifestPath}`));
  if (!manifest.archive || !manifest.url || !/^[a-f0-9]{64}$/.test(manifest.sha256) || !Number.isSafeInteger(manifest.size)) {
    throw new Error(`${electronManifestPath} does not name an archive, url, size and SHA-256.`);
  }
  return manifest;
}

// The zip's name and its top folder. Bundles before 27.1 were
// EDITH-<version>-vendored-<commit>.zip with an EDITH folder.
const BUNDLE_FOLDER = "Wingman";

function bundlePath() {
  const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  return join(outputDirectory, `${BUNDLE_FOLDER}-${version}-vendored-${git("rev-parse", "--short", "HEAD")}.zip`);
}

// Which release a copy is (src/update/release.js reads it): the commit and
// its date, so installed copies can tell whether an update is newer.
export function releaseStamp() {
  const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  return { version, commit: git("rev-parse", "--short=12", "HEAD"), releasedAt: git("log", "-1", "--format=%cI", "HEAD") };
}

// Level 0 stores entries without recompressing: the Electron archive is
// already a zip, so compressing it again only costs time. electronArchive,
// when given, is added as Wingman/vendor/electron/<its name>.
export function writeArchive(path, stamp = releaseStamp(), { electronArchive = null } = {}) {
  mkdirSync(dirname(path), { recursive: true });
  // --prefix does not apply to a virtual file, so its path names the folder.
  // --add-file uses the last --prefix before it; tracked files the last one.
  const electron = electronArchive ? [`--prefix=${BUNDLE_FOLDER}/vendor/electron/`, `--add-file=${electronArchive}`] : [];
  git("archive", "--format=zip", "-0", `--add-virtual-file=${BUNDLE_FOLDER}/release.json:${JSON.stringify(stamp, null, 2)}\n`,
    ...electron, `--prefix=${BUNDLE_FOLDER}/`, "-o", path, "HEAD");
}

export function sha256File(path) {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    createReadStream(path).on("data", (chunk) => hash.update(chunk)).on("error", reject)
      // Settled once the file is closed (an error rejects first): on Windows a
      // file still open cannot be replaced under the same name.
      .on("close", () => resolve(hash.digest("hex")));
  });
}

async function matchesManifest(path, manifest) {
  try { if (statSync(path).size !== manifest.size) return false; }
  catch { return false; }
  return (await sha256File(path)) === manifest.sha256;
}

async function defaultDownload(manifest, path) {
  const { createProgressReporter, downloadElectronArchive } = await import("../src/desktop/launch.js");
  await downloadElectronArchive(manifest, path, { onProgress: createProgressReporter(process.stdout).progress });
}

// A verified copy of the Electron archive in cacheDirectory, downloaded from
// the manifest's url when it is missing or does not match.
export async function ensureElectronArchive(manifest, { cacheDirectory = electronCacheDirectory, download = defaultDownload, log = console.log } = {}) {
  const path = join(cacheDirectory, manifest.archive);
  if (await matchesManifest(path, manifest)) return path;
  rmSync(path, { force: true });
  mkdirSync(cacheDirectory, { recursive: true });
  log(`Downloading ${manifest.url} (${(manifest.size / 1_000_000).toFixed(0)} MB)...`);
  await download(manifest, path);
  if (!(await matchesManifest(path, manifest))) {
    rmSync(path, { force: true });
    throw new Error(`The downloaded ${manifest.archive} did not match the size and SHA-256 in ${electronManifestPath}; it was deleted.`);
  }
  return path;
}

function printSummary(path, digest, manifest) {
  const megabytes = (statSync(path).size / 1_000_000).toFixed(1);
  const name = relative(outputDirectory, path);
  console.log(`Bundle: ${relative(root, path)} (${megabytes} MB, Electron ${manifest.version})`);
  console.log(`SHA-256: ${digest}`);
  console.log("");
  console.log("On the Windows computer, after copying the zip from OneDrive:");
  console.log(`  (Get-FileHash .\\${name} -Algorithm SHA256).Hash   # must match the SHA-256 above`);
  console.log(`  Expand-Archive .\\${name} -DestinationPath .`);
  console.log(`  .\\${BUNDLE_FOLDER}\\scripts\\install-wingman.cmd   # runtime check and shortcuts for every user: as an administrator, with the folder under Program Files (add -PerUser for you alone, anywhere)`);
}

async function main() {
  assertCommittedTree();
  const manifest = committedElectronManifest();
  const electronArchive = await ensureElectronArchive(manifest);
  const path = bundlePath();
  writeArchive(path, releaseStamp(), { electronArchive });
  printSummary(path, await sha256File(path), manifest);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`Bundle failed: ${error.message}`);
    process.exitCode = 1;
  });
}
