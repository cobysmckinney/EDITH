// Builds one zip of the last commit for moving EDITH to another computer
// (for example through OneDrive). The zip holds the tracked source and the
// vendored Electron archive exactly once: no .git history and no
// node_modules. Run `npm ci` on the destination to install dependencies.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const outputDirectory = join(root, "release", "vendored");
const electronManifestPath = "vendor/electron/win32-x64/manifest.json";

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

// Every Electron part named by the committed manifest must be in the commit,
// or the destination could not assemble and verify the runtime.
export function assertElectronCommitted() {
  const manifest = JSON.parse(git("show", `HEAD:${electronManifestPath}`));
  const tracked = new Set(git("ls-tree", "--name-only", "HEAD", "vendor/electron/win32-x64/").split("\n"));
  const missing = manifest.parts.filter((part) => !tracked.has(`vendor/electron/win32-x64/${part}`));
  if (missing.length) throw new Error(`Electron parts missing from the commit: ${missing.join(", ")}`);
  return manifest;
}

function bundlePath() {
  const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  return join(outputDirectory, `EDITH-${version}-vendored-${git("rev-parse", "--short", "HEAD")}.zip`);
}

// Which release a copy is (src/update/release.js reads it): the commit and
// its date, so installed copies can tell whether an update is newer.
export function releaseStamp() {
  const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  return { version, commit: git("rev-parse", "--short=12", "HEAD"), releasedAt: git("log", "-1", "--format=%cI", "HEAD") };
}

// Level 0 stores entries without recompressing: the Electron parts are
// already a zip, so compressing them again only costs time.
export function writeArchive(path, stamp = releaseStamp()) {
  mkdirSync(dirname(path), { recursive: true });
  // --prefix does not apply to a virtual file, so its path names the folder.
  git("archive", "--format=zip", "-0", "--prefix=EDITH/", `--add-virtual-file=EDITH/release.json:${JSON.stringify(stamp, null, 2)}\n`, "-o", path, "HEAD");
}

export function sha256File(path) {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    createReadStream(path).on("data", (chunk) => hash.update(chunk)).on("error", reject)
      .on("end", () => resolve(hash.digest("hex")));
  });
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
  console.log("  .\\EDITH\\scripts\\install-edith.cmd   # dependencies, runtime check and shortcuts");
}

async function main() {
  assertCommittedTree();
  const manifest = assertElectronCommitted();
  const path = bundlePath();
  writeArchive(path);
  printSummary(path, await sha256File(path), manifest);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`Bundle failed: ${error.message}`);
    process.exitCode = 1;
  });
}
