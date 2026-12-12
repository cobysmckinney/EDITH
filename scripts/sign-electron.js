// Builds the signed desktop runtime: Electron's official Windows x64 archive
// with every program and library that is not already validly signed
// (electron.exe, ffmpeg.dll, ...) signed with Azure Artifact Signing
// (scripts/code-signing.js), so policies that allow only signed programs
// (Smart App Control, App Control, AppLocker publisher rules) run it.
//
// Usage: node scripts/sign-electron.js [--upload ftp://agent.ascii.computer:2121/content/] [--new-approval]
//   Reads src/desktop/electron-runtime.json; its "source" names the official
//   archive (until the first signed build, the manifest's own archive is the
//   official one). Downloads and verifies that archive, signs, repacks, checks
//   the repacked archive unpacks to the same bytes and starts, writes it to
//   release/electron/signed-<sha256, 12>/<archive> and rewrites the manifest
//   to point there. --upload (EDITH_FTP_USER / EDITH_FTP_PASSWORD) uploads it
//   to electron/signed-<sha256, 12>/ under that address and downloads it back
//   over HTTPS to check it. Commit the manifest after the upload. When the
//   manifest already names a signed build that is in release/electron/,
//   --upload sends that one instead of signing again.
//
// Signing again moves electron.exe (#827): installs unpack each build into a
// folder named after its archive's SHA-256, and on the owner's managed
// computers application whitelisting allows only the approved electron.exe
// at its path. So while the manifest names a signed build, building another
// needs --new-approval: pass it only once the owner has arranged approval of
// the new runtime (AGENTS.md; docs/maintaining.md).
// The archive keeps the official file name, which the manifest requires (and
// installed copies check new releases' manifests with that rule); the folder
// tells builds apart, and installs unpack each one into its own folder.
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureElectronArchive, sha256File } from "./bundle.js";
import { hasValidSignature, signFilesInPlace, signingSetup } from "./code-signing.js";
import { uploadCredentials, uploadFile } from "./release-ftp.js";
import { defaultManifestPath, downloadElectronArchive, hashFileSync, readRuntimeManifest, unpackElectronArchive } from "../src/desktop/launch.js";
import { updateBaseUrl } from "../src/update/updater.js";
import { windowsSystemTool } from "../src/windows-system.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const officialCache = join(root, "release", "cache", "electron-official");
const outputDirectory = join(root, "release", "electron");
const EXECUTABLE_EXTENSIONS = [".exe", ".dll", ".node"];

export const officialArchiveUrl = (version, archive) => `https://github.com/electron/electron/releases/download/v${version}/${archive}`;

// The official archive a manifest's runtime is built from.
export function officialSource(manifest) {
  if (manifest.source) return manifest.source;
  return { url: officialArchiveUrl(manifest.version, manifest.archive), size: manifest.size, sha256: manifest.sha256 };
}

export const signedFolder = (sha256) => `signed-${sha256.slice(0, 12)}`;

export const NEW_APPROVAL_FLAG = "--new-approval";

// Throws unless building a signed runtime from this manifest is allowed:
// it names no signed build yet, or the new one is approved (see above).
export function checkSigningAllowed(manifest, argv = process.argv) {
  if (!manifest.signedFiles || argv.includes(NEW_APPROVAL_FLAG)) return;
  throw new Error(`src/desktop/electron-runtime.json already names the approved signed runtime (Electron ${manifest.version}, ${signedFolder(manifest.sha256)}). ` +
    "Signing again would change its SHA-256 and the folder electron.exe is installed in, which application whitelisting does not allow. " +
    `Pass ${NEW_APPROVAL_FLAG} only once a new runtime is approved (AGENTS.md, docs/maintaining.md).`);
}

// The manifest for a signed build: same runtime, new archive bytes, and the
// official archive and signed files it came from.
export function signedRuntimeManifest(manifest, { size, sha256, signedFiles, baseUrl = updateBaseUrl() }) {
  const { version, platform, arch, archive } = manifest;
  return { version, platform, arch, archive, url: `${baseUrl}electron/${signedFolder(sha256)}/${archive}`, size, sha256,
    source: officialSource(manifest), signedFiles: [...signedFiles].sort() };
}

// Programs and libraries in a folder, as paths relative to it with "/".
export function portableExecutables(directory, list = (path) => readdirSync(path, { withFileTypes: true })) {
  const found = [];
  const walk = (folder) => {
    for (const entry of list(folder)) {
      const path = join(folder, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (EXECUTABLE_EXTENSIONS.includes(extname(entry.name).toLowerCase())) found.push(relative(directory, path).replaceAll("\\", "/"));
    }
  };
  walk(directory);
  return found.sort();
}

function filesBySha(directory) {
  const result = new Map();
  const walk = (folder) => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const path = join(folder, entry.name);
      if (entry.isDirectory()) walk(path);
      else result.set(relative(directory, path).replaceAll("\\", "/"), hashFileSync(path).sha256);
    }
  };
  walk(directory);
  return result;
}

function zipFolder(directory, archive) {
  const tar = windowsSystemTool("tar.exe");
  const result = spawnSync(tar, ["-a", "-c", "-f", archive, "-C", directory, ...readdirSync(directory)], { encoding: "utf8", windowsHide: true, maxBuffer: 16_000_000 });
  if (result.error || result.status !== 0) throw new Error(`Could not zip the signed runtime: ${result.error?.message || result.stderr}`);
}

function checkStarts(executable, version) {
  const result = spawnSync(executable, ["--version"], { encoding: "utf8", windowsHide: true, timeout: 60_000 });
  const reported = String(result.stdout ?? "").trim().replace(/^v/, "");
  if (result.error || result.status !== 0 || reported !== version) {
    throw new Error(`The signed electron.exe did not report version ${version} (${result.error?.message || `exit ${result.status}, "${reported}"`}).`);
  }
}

// Signs the unpacked runtime in place; returns the files it signed.
function signRuntimeFolder(directory, setup) {
  const unsigned = portableExecutables(directory).filter((path) => !hasValidSignature(setup, join(directory, path)));
  if (!unsigned.includes("electron.exe")) throw new Error("electron.exe in the official archive is already signed or missing; nothing to do.");
  console.log(`Signing ${unsigned.length} files: ${unsigned.join(", ")}`);
  signFilesInPlace(unsigned.map((path) => join(directory, path)), setup);
  return unsigned;
}

async function buildSignedRuntime(manifest, setup, work) {
  const source = officialSource(manifest);
  const official = await ensureElectronArchive({ ...source, archive: manifest.archive }, { cacheDirectory: officialCache });
  const contents = join(work, "contents");
  unpackElectronArchive(official, contents);
  const signedFiles = signRuntimeFolder(contents, setup);
  checkStarts(join(contents, "electron.exe"), manifest.version);
  const zipped = join(work, manifest.archive);
  zipFolder(contents, zipped);
  // The archive must unpack, the way installs unpack it, to exactly what was signed.
  const check = join(work, "check");
  unpackElectronArchive(zipped, check);
  const expected = filesBySha(contents), actual = filesBySha(check);
  const differing = [...new Set([...expected.keys(), ...actual.keys()])].filter((path) => expected.get(path) !== actual.get(path));
  if (differing.length) throw new Error(`The repacked archive does not unpack to the signed files: ${differing.slice(0, 5).join(", ")}`);
  const sha256 = await sha256File(zipped);
  const result = signedRuntimeManifest(manifest, { size: statSync(zipped).size, sha256, signedFiles });
  const output = join(outputDirectory, signedFolder(sha256), manifest.archive);
  mkdirSync(join(outputDirectory, signedFolder(sha256)), { recursive: true });
  copyFileSync(zipped, output);
  return { manifest: result, output };
}

async function uploadSignedRuntime(manifest, output, target) {
  const base = target.endsWith("/") ? target : `${target}/`;
  const remote = `${base}electron/${signedFolder(manifest.sha256)}/${manifest.archive}`;
  console.log(`Uploading ${remote}...`);
  uploadFile(output, remote, uploadCredentials());
  const work = mkdtempSync(join(tmpdir(), "wingman-electron-check-"));
  try {
    console.log(`Downloading ${manifest.url} to check it...`);
    await downloadElectronArchive(manifest, join(work, manifest.archive));
  } finally { rmSync(work, { recursive: true, force: true }); }
}

async function main() {
  const index = process.argv.indexOf("--upload");
  const target = index > 0 ? process.argv[index + 1] ?? "" : null;
  if (target === "") throw new Error("--upload needs the upload address of content/.");
  if (target !== null) uploadCredentials();
  const current = readRuntimeManifest(defaultManifestPath);
  // The manifest already names a signed build that is here: upload it as it
  // is (signing again would change its bytes).
  const built = current.signedFiles && join(outputDirectory, signedFolder(current.sha256), current.archive);
  if (built && target !== null && existsSync(built) && statSync(built).size === current.size && await sha256File(built) === current.sha256) {
    console.log(`${relative(root, built)} is the signed build the manifest names; uploading it.`);
    await uploadSignedRuntime(current, built, target);
    console.log(`Uploaded and checked. Commit ${relative(root, defaultManifestPath)}.`);
    return;
  }
  checkSigningAllowed(current);
  const setup = signingSetup();
  if (setup.missing) throw new Error(`Cannot sign: ${setup.missing}.`);
  const work = mkdtempSync(join(tmpdir(), "wingman-electron-sign-"));
  try {
    const { manifest, output } = await buildSignedRuntime(current, setup, work);
    readRuntimeManifest(writeManifest(join(work, "electron-runtime.json"), manifest));
    console.log(`Signed runtime: ${relative(root, output)} (${manifest.size} bytes, SHA-256 ${manifest.sha256})`);
    if (target !== null) await uploadSignedRuntime(manifest, output, target);
    writeManifest(defaultManifestPath, manifest);
    console.log(`Wrote ${relative(root, defaultManifestPath)}${target === null ? "; upload the archive (--upload) before committing it" : "; commit it"}.`);
  } finally { rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
}

function writeManifest(path, manifest) {
  writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`);
  return path;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.platform !== "win32") { console.error("Signing the runtime needs Windows (SignTool)."); process.exit(1); }
  main().catch((error) => {
    console.error(`Signing the runtime failed: ${error.message}`);
    process.exitCode = 1;
  });
}
