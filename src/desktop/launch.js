import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LOG_DIR } from '../constants.js';
import { recordDiagnostic } from '../diagnostics.js';
import { LAUNCHED_AT_ENV } from './launch-timings.js';
import { isEntryPoint } from '../entry-point.js';
import { downloadRelease } from '../update/updater.js';
import { elevatedPowerShellHost, POWERSHELL_UTF8_OUTPUT, powerShellChildEnv, powerShellHost, standardMachineFolders, windowsSystemTool } from '../windows-system.js';
import { asNodeEnvironment, isElectronExecutable } from '../launcher-executable.js';
import { deleteEnv, envSource, readEnv, setEnv } from '../env-names.js';
import { updateDownloads } from './updates.js';
import { HIDDEN_FLAG } from './tray-host.js';

const require = createRequire(import.meta.url);
const projectDirectory = fileURLToPath(new URL('../../', import.meta.url));
// The committed trust anchor: which Electron archive, its size and SHA-256.
export const defaultManifestPath = join(projectDirectory, 'src', 'desktop', 'electron-runtime.json');
// A copy of the archive placed here (the vendored bundle carries one) is
// verified and used instead of downloading it.
const defaultArchiveDirectory = join(projectDirectory, 'vendor', 'electron');
const EXECUTABLE_HASH_FILE = 'electron.exe.sha256';
// Which electron.exe was last hashed and found to match (see executableStamp).
const EXECUTABLE_STAMP_FILE = 'electron.exe.verified';
// The approved runtime (#827): on whitelisted machines only this signed
// Electron may run, at the path its manifest gives it. It changes only with a
// new approval (AGENTS.md; test/electron-pin.test.js).
export const TESTED_ELECTRON_VERSION = '44.4.5';

function resolveDefaultCacheDirectory(env = process.env, platform = process.platform) {
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA?.trim();
    if (localAppData) return join(localAppData, 'edith-electron');
  }
  return join(projectDirectory, 'node_modules', '.cache', 'edith-electron');
}

function isFile(path) {
  try { return statSync(path).isFile(); }
  catch { return false; }
}

// { size, sha256 } of a file, read in 8 MiB blocks. electron.exe is checked
// whenever its size or time changed (see preparedExecutable); a 64 KiB read
// stream took tens of seconds for it on a busy machine, this under one.
export function hashFileSync(path) {
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(8 << 20);
  const descriptor = openSync(path, 'r');
  let size = 0;
  try {
    for (let read; (read = readSync(descriptor, buffer, 0, buffer.length, null)) > 0;) {
      hash.update(buffer.subarray(0, read));
      size += read;
    }
  } finally { closeSync(descriptor); }
  return { size, sha256: hash.digest('hex') };
}

function executableRelativePath(platform) {
  if (platform === 'win32') return 'electron.exe';
  if (platform === 'darwin') return join('Electron.app', 'Contents', 'MacOS', 'Electron');
  return 'electron';
}

function isHttpsUrlFor(url, archive) {
  try { return new URL(url).protocol === 'https:' && url.endsWith(`/${archive}`); }
  catch { return false; }
}

export function readRuntimeManifest(path) {
  if (!path || !isFile(path)) return null;
  const manifest = JSON.parse(readFileSync(path, 'utf8'));
  if (!manifest || typeof manifest !== 'object' ||
      manifest.platform !== 'win32' || manifest.arch !== 'x64' ||
      !/^\d+\.\d+\.\d+$/.test(manifest.version) ||
      manifest.archive !== `electron-v${manifest.version}-win32-x64.zip` ||
      !isHttpsUrlFor(manifest.url, manifest.archive) ||
      !/^[a-f0-9]{64}$/.test(manifest.sha256) ||
      !Number.isSafeInteger(manifest.size) || manifest.size < 1) {
    throw new Error(`Invalid Electron runtime manifest: ${path}`);
  }
  return manifest;
}

const sizeInMegabytes = bytes => (bytes / 1_000_000).toFixed(0);

// Progress for a terminal: one updating line on a TTY, a few lines otherwise.
// everyPercent writes a line per percent even when not a TTY, for a program
// that follows the output (scripts/install-wingman.ps1 draws its own line).
export function createProgressReporter(stream = process.stderr, { everyPercent = false } = {}) {
  let shown = -1;
  return {
    status: message => stream.write(`Wingman: ${message}\n`),
    progress: ({ received, total }) => {
      const percent = Math.min(100, Math.floor((received / total) * 100));
      const step = stream.isTTY || everyPercent ? percent : percent - (percent % 25);
      if (step === shown) return;
      shown = step;
      const line = `Wingman: downloading the desktop runtime ${step}% (${sizeInMegabytes(received)} of ${sizeInMegabytes(total)} MB)`;
      stream.write(stream.isTTY ? `\r${line}${step === 100 ? '\n' : ''}` : `${line}\n`);
    },
  };
}

const silentReporter = { status: () => {}, progress: () => {} };

// Downloads the archive named by the manifest to path with the updater's
// transport (curl.exe from System32 on Windows, which uses Windows' TLS and
// certificate store). The size and SHA-256 must match the manifest exactly;
// otherwise the partial file is deleted and this throws.
export async function downloadElectronArchive(manifest, path, { downloads = updateDownloads(), onProgress = () => {}, signal } = {}) {
  const baseUrl = manifest.url.slice(0, -manifest.archive.length);
  await downloadRelease({ file: manifest.archive, size: manifest.size, sha256: manifest.sha256 }, path, {
    baseUrl, retrieve: downloads.retrieve, downloadFile: downloads.downloadFile ?? null, onProgress, signal,
    mismatch: `The downloaded desktop runtime (${manifest.archive}) did not match the size and SHA-256 in src/desktop/electron-runtime.json, so it was deleted. Try again.`,
  });
}

// The archive to unpack: a verified local copy in archiveDirectory, or a
// verified download into downloadPath.
async function obtainElectronArchive(manifest, downloadPath, { archiveDirectory, download, report }) {
  const local = archiveDirectory && join(archiveDirectory, manifest.archive);
  if (local && isFile(local)) {
    const { size, sha256 } = hashFileSync(local);
    if (size !== manifest.size || sha256 !== manifest.sha256) {
      throw new Error(`${local} does not match the size and SHA-256 in src/desktop/electron-runtime.json. Delete it to download the runtime instead.`);
    }
    return local;
  }
  report.status(`downloading the desktop runtime (Electron ${manifest.version}, ${sizeInMegabytes(manifest.size)} MB) from ${new URL(manifest.url).host}...`);
  await download(manifest, downloadPath, { onProgress: report.progress });
  return downloadPath;
}

function extractedVersionMatches(directory, version) {
  try { return readFileSync(join(directory, 'version'), 'utf8').trim().replace(/^v/, '') === version; }
  catch { return false; }
}

function failureText(result) {
  return (result.error?.message || result.stderr || `exit ${result.status}`).trim();
}

// Unpacks archive into destination with Windows' own tar.exe (Windows 10+,
// much faster than Expand-Archive), falling back to Expand-Archive when tar
// is missing or fails. Returns the tool that succeeded.
export function unpackElectronArchive(archive, destination, { run = spawnSync, env = process.env, exists = isFile } = {}) {
  const options = { encoding: 'utf8', windowsHide: true, timeout: 300_000, maxBuffer: 1_000_000 };
  const tar = windowsSystemTool('tar.exe');
  let tarFailure = 'tar.exe is not available';
  mkdirSync(destination, { recursive: true });
  if (exists(tar)) {
    const result = run(tar, ['-xf', archive, '-C', destination], options);
    if (!result.error && result.status === 0) return 'tar';
    tarFailure = `tar.exe: ${failureText(result)}`;
    rmSync(destination, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    mkdirSync(destination, { recursive: true });
  }
  const command = "$ErrorActionPreference = 'Stop'; Expand-Archive -LiteralPath $env:WINGMAN_ZIP -DestinationPath $env:WINGMAN_DEST -Force";
  // PowerShell 7 when installed (src/windows-system.js): Windows PowerShell
  // 5.1 may be blocked by policy. An elevated update unpacks a runtime under
  // Program Files with this, so PowerShell 7 is looked for under the Program
  // Files Windows names (#945).
  const host = elevatedPowerShellHost(exists);
  const result = run(host.path, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command],
    { ...options, env: powerShellChildEnv(host, { ...env, WINGMAN_ZIP: archive, WINGMAN_DEST: destination }) });
  if (result.error || result.status !== 0) {
    throw new Error(`Could not unpack the desktop runtime (${tarFailure}; Expand-Archive: ${failureText(result)}).`);
  }
  return 'Expand-Archive';
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function renameDirectoryWithRetry(source, destination) {
  const delays = [100, 250, 500, 1000, 1500];
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(source, destination);
      return;
    } catch (error) {
      if ((error.code !== 'EPERM' && error.code !== 'EBUSY' && error.code !== 'EACCES') || attempt >= delays.length) {
        throw error;
      }
      sleepSync(delays[attempt]);
    }
  }
}

// The runtime under Program Files, where an administrator unpacked it: the
// website's install.ps1 puts it there (it asks for one), as does
// scripts/install-wingman.ps1 unless -PerUser. No program is then kept in the user's
// own folders, and organizations that only allow programs from Program Files
// (AppLocker's default rules) can run it. It is beside the copy that
// installer installs (Program Files\Wingman\app), so all of Wingman is in
// one folder. Program Files is the one Windows has on the drive it runs
// from (standardMachineFolders), never %ProgramFiles% (#945): this runs at
// every desktop start, so it starts no program to ask. null off Windows.
// programFiles: a stand-in (tests); an environment is never read (on
// Windows, process.env.programFiles is %ProgramFiles%).
export function machineRuntimeDirectory(options = {}) {
  const { programFiles = null, platform = process.platform } = options === process.env ? {} : options;
  if (typeof programFiles === 'string' && programFiles) return join(programFiles, 'Wingman', 'electron');
  return platform === 'win32' ? join(standardMachineFolders().programFiles, 'Wingman', 'electron') : null;
}

// The folder a runtime is unpacked into: its version and the first 12 of its
// archive's SHA-256. Re-signing or repacking the same version moves it, and
// whitelisting allows electron.exe by this path (#827).
export function runtimeFolderName(manifest) {
  return `win32-x64-v${manifest.version}-${manifest.sha256.slice(0, 12)}`;
}

function runtimeFolder(directory, manifest) {
  return join(directory, runtimeFolderName(manifest));
}

// What identifies the electron.exe that was hashed: the hash it had, its size
// and its modification time (nanoseconds).
function executableStamp(executable, sha256) {
  const stats = statSync(executable, { bigint: true });
  return `${sha256} ${stats.size} ${stats.mtimeNs}`;
}

function stampRecorded(destination, stamp) {
  try { return readFileSync(join(destination, EXECUTABLE_STAMP_FILE), 'utf8').trim() === stamp; }
  catch { return false; }
}

// Best effort: in a folder this user cannot write (Program Files) the
// executable is hashed on every launch instead.
function recordStamp(destination, stamp) {
  try { writeFileSync(join(destination, EXECUTABLE_STAMP_FILE), `${stamp}\n`); }
  catch { /* hashed again next time */ }
}

// The unpacked runtime for this manifest in a directory, if it is complete
// and electron.exe still has the SHA-256 recorded when it was unpacked. The
// version file alone is not trusted. Hashing the executable (246 MB) takes
// most of a second, so it is skipped while the file has the size and time it
// had when it last matched. The recorded hash sits beside the executable, so
// this check finds a damaged or replaced file; it was never a defence
// against someone who can write to that folder.
function preparedExecutable(directory, manifest) {
  const destination = runtimeFolder(directory, manifest);
  const executable = join(destination, 'electron.exe');
  if (!isFile(executable) || !extractedVersionMatches(destination, manifest.version)) return null;
  let recorded, stamp;
  try {
    recorded = readFileSync(join(destination, EXECUTABLE_HASH_FILE), 'utf8').trim();
    if (!/^[a-f0-9]{64}$/.test(recorded)) return null;
    stamp = executableStamp(executable, recorded);
  } catch { return null; }
  if (stampRecorded(destination, stamp)) return executable;
  if (hashFileSync(executable).sha256 !== recorded) return null;
  recordStamp(destination, stamp);
  return executable;
}

const STALE_STAGING_MS = 6 * 60 * 60 * 1000;

// A launch that was killed mid-download leaves its .extract-* folder (up to
// 158 MB). Ones older than any download could take are removed; a newer one
// may belong to a launch still running.
export function removeStaleStaging(cacheDirectory, now = Date.now()) {
  let entries;
  try { entries = readdirSync(cacheDirectory, { withFileTypes: true }); }
  catch { return; }
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith('.extract-')) continue;
    const path = join(cacheDirectory, entry.name);
    try {
      if (now - statSync(path).mtimeMs > STALE_STAGING_MS) rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch { /* in use or already gone */ }
  }
}

// Windows does not let a running program's file be opened for writing.
function executableInUse(executable) {
  try { if (existsSync(executable)) closeSync(openSync(executable, 'r+')); return false; }
  catch { return true; }
}

// Puts the unpacked runtime at destination. A folder already there is
// replaced only when its electron.exe is not running, and is moved aside
// whole (into `aside`, which the caller deletes) rather than deleted in
// place, so a runtime in use is never left half-removed.
function replaceRuntimeFolder(extracted, destination, aside) {
  if (existsSync(destination)) {
    if (executableInUse(join(destination, 'electron.exe'))) throw Object.assign(new Error('The runtime there is running.'), { code: 'EBUSY' });
    renameDirectoryWithRetry(destination, aside);
  }
  renameDirectoryWithRetry(extracted, destination);
}

// searchDirectories: already-unpacked runtimes to prefer (Program Files);
// otherwise the archive is obtained (local copy or download), verified and
// unpacked into cacheDirectory.
async function prepareRuntime({ manifestPath, cacheDirectory, searchDirectories = [], archiveDirectory, download, unpack, report, anyVersion = false }) {
  const manifest = readRuntimeManifest(manifestPath);
  if (!manifest) return null;
  if (!anyVersion && manifest.version !== TESTED_ELECTRON_VERSION) {
    throw new Error(`Electron runtime version ${manifest.version} does not match Wingman's tested Electron version ${TESTED_ELECTRON_VERSION}.`);
  }
  for (const directory of [...searchDirectories, cacheDirectory]) {
    const ready = directory && preparedExecutable(directory, manifest);
    if (ready) return ready;
  }
  mkdirSync(cacheDirectory, { recursive: true });
  const destination = runtimeFolder(cacheDirectory, manifest);
  const executable = join(destination, 'electron.exe');

  removeStaleStaging(cacheDirectory);
  const staging = mkdtempSync(join(cacheDirectory, '.extract-'));
  try {
    const archive = await obtainElectronArchive(manifest, join(staging, manifest.archive), { archiveDirectory, download, report });
    // Another launch may have prepared this runtime while the archive was
    // downloading, and may be running from it by now: use it as it is.
    const preparedMeanwhile = preparedExecutable(cacheDirectory, manifest);
    if (preparedMeanwhile) return preparedMeanwhile;
    report.status('unpacking the desktop runtime...');
    const extracted = join(staging, 'contents');
    unpack(archive, extracted);
    if (!isFile(join(extracted, 'electron.exe')) || !extractedVersionMatches(extracted, manifest.version)) {
      throw new Error('The desktop runtime archive did not contain the expected executable and version.');
    }
    const { sha256 } = hashFileSync(join(extracted, 'electron.exe'));
    writeFileSync(join(extracted, EXECUTABLE_HASH_FILE), `${sha256}\n`);
    // Moving the folder into place keeps the file's size and time.
    recordStamp(extracted, executableStamp(join(extracted, 'electron.exe'), sha256));
    try { replaceRuntimeFolder(extracted, destination, join(staging, 'replaced')); }
    catch (error) {
      // Lost a race with another launch that put the same runtime there.
      const preparedByAnother = preparedExecutable(cacheDirectory, manifest);
      if (preparedByAnother) return preparedByAnother;
      throw new Error(`Could not put the desktop runtime in place (${error.code ?? error.message}): ${destination}\n` +
        'A running Wingman may be using that folder. Close every Wingman window and start Wingman again.', { cause: error });
    }
    return executable;
  } finally { rmSync(staging, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
}

// Prepares the runtime a staged release names (its electron-runtime.json),
// so its first launch does not wait for a download. That release checks the
// version it was tested with when it starts; this copy may predate it.
// Windows x64 only; returns the executable, or null elsewhere.
export async function prepareElectronRuntime(manifestPath, { env = process.env, platform = process.platform, arch = process.arch,
  cacheDirectory = resolveDefaultCacheDirectory(env, platform), downloads, onProgress = () => {}, signal, programFiles } = {}) {
  if (platform !== 'win32' || arch !== 'x64') return null;
  return prepareRuntime({ manifestPath, cacheDirectory, searchDirectories: [machineRuntimeDirectory({ programFiles })], archiveDirectory: null, anyVersion: true,
    download: (manifest, path, options) => downloadElectronArchive(manifest, path, { ...options, ...(downloads ? { downloads } : {}), signal }),
    unpack: (archive, destination) => unpackElectronArchive(archive, destination, { env }),
    report: { status: () => {}, progress: onProgress } });
}

// Deletes unpacked runtimes in the per-user cache that none of manifestPaths
// (the releases kept on disk) names. A runtime in use cannot be deleted on
// Windows and is left for next time.
export function pruneElectronRuntimes(manifestPaths, { env = process.env, platform = process.platform,
  cacheDirectory = resolveDefaultCacheDirectory(env, platform) } = {}) {
  if (platform !== 'win32') return [];
  const keep = new Set();
  for (const path of manifestPaths) {
    try { const manifest = readRuntimeManifest(path); if (manifest) keep.add(basename(runtimeFolder(cacheDirectory, manifest))); }
    catch { /* an unreadable manifest keeps nothing */ }
  }
  // Nothing to compare against: never delete everything by mistake.
  if (!keep.size) return [];
  let names = [];
  try { names = readdirSync(cacheDirectory); } catch { return []; }
  const removed = [];
  for (const name of names.filter(name => /^win32-x64-v\d/.test(name) && !keep.has(name))) {
    // Checked before deleting anything, so a running runtime is never left
    // half-removed.
    if (executableInUse(join(cacheDirectory, name, 'electron.exe'))) continue;
    try { rmSync(join(cacheDirectory, name), { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); removed.push(name); }
    catch { /* next time */ }
  }
  return removed;
}

// The executable this copy's desktop runs on, when it is ready to start
// now: WINGMAN_ELECTRON_PATH (or EDITH_ELECTRON_PATH), or on Windows x64 the pinned runtime already
// unpacked and verified (nothing is downloaded or unpacked). null: it must
// be prepared first (resolveElectronExecutable); undefined: no pinned
// runtime on this platform.
export function preparedDesktopRuntime({ env = process.env, platform = process.platform, arch = process.arch,
  manifestPath = defaultManifestPath, cacheDirectory, programFiles } = {}) {
  const explicit = readEnv(env, 'ELECTRON_PATH')?.trim();
  if (explicit) return isFile(resolve(explicit)) ? resolve(explicit) : null;
  if (platform !== 'win32' || arch !== 'x64') return undefined;
  let manifest;
  try { manifest = readRuntimeManifest(manifestPath); } catch { return null; }
  if (!manifest) return undefined;
  const directories = cacheDirectory ? [cacheDirectory] : [machineRuntimeDirectory({ programFiles }), resolveDefaultCacheDirectory(env, platform)];
  for (const directory of directories) {
    const ready = directory && preparedExecutable(directory, manifest);
    if (ready) return ready;
  }
  return null;
}

// Importing the electron npm entrypoint downloads the binary when it is absent.
// Resolve its installed files directly instead. On Windows x64 the pinned
// runtime from electron-runtime.json is used, downloaded once from its
// GitHub release and verified; other platforms never download anything.
export async function resolveElectronExecutable({
  env = process.env,
  platform = process.platform,
  arch = process.arch,
  packageDirectory,
  manifestPath = defaultManifestPath,
  archiveDirectory = defaultArchiveDirectory,
  cacheDirectory,
  download = downloadElectronArchive,
  unpack = (archive, destination) => unpackElectronArchive(archive, destination, { env }),
  report = silentReporter,
  programFiles,
} = {}) {
  const explicit = readEnv(env, 'ELECTRON_PATH')?.trim();
  if (explicit) {
    const path = resolve(explicit);
    if (!isFile(path)) throw new Error(`${envSource(env, 'ELECTRON_PATH')} does not point to an Electron executable: ${path}`);
    return path;
  }

  if (platform === 'win32' && arch === 'x64' && manifestPath) {
    // An explicit cache directory is the only place used (install-time
    // preparation); otherwise an administrator's copy is preferred.
    const common = { manifestPath, archiveDirectory, download, unpack, report };
    const prepared = cacheDirectory
      ? await prepareRuntime({ ...common, cacheDirectory })
      : await prepareRuntime({ ...common, cacheDirectory: resolveDefaultCacheDirectory(env, platform), searchDirectories: [machineRuntimeDirectory({ programFiles })] });
    if (prepared) return prepared;
  }

  let directory = packageDirectory;
  if (!directory) {
    try { directory = dirname(require.resolve('electron/package.json')); }
    catch { throw new Error(`No bundled Electron runtime is available for ${platform}/${arch}. Set WINGMAN_ELECTRON_PATH to an approved Electron executable.`); }
  }
  const path = join(directory, 'dist', executableRelativePath(platform));
  if (isFile(path)) return path;

  throw new Error(
    `Electron's ${platform} executable is missing at ${path}. The npm package alone does not include the binary. ` +
    'Install the approved Electron binary for this platform, or set WINGMAN_ELECTRON_PATH to an extracted Electron executable. ' +
    'Wingman did not attempt a download.'
  );
}

// When Windows refuses to start a program for a reason Node does not name
// (policy, antivirus), spawn fails with a bare "spawn UNKNOWN". These are the
// Win32 errors behind it, with what to do about each.
const LAUNCH_BLOCKS = {
  1260: 'Your organization\'s AppLocker or Software Restriction policy does not allow programs to run from this folder. ' +
    'Ask IT to allow this file by its publisher (Properties, Digital Signatures), path or file hash. ' +
    'Or run scripts\\install-wingman.ps1 as an administrator (install-edith.ps1 in a copy first installed before Wingman 27.1): it installs the runtime under Program Files.',
  4551: 'Windows Defender Application Control or Smart App Control blocks this program. ' +
    'Ask IT to allow it by its publisher or file hash. Smart App Control cannot allow single programs; it can only be turned off in Windows Security.',
  225: 'Antivirus software blocked this program. Ask IT to review the detection or exclude the folder.',
  5: 'Windows denied access to this program. Check the folder\'s permissions, or ask IT whether a security tool blocks it.',
};
LAUNCH_BLOCKS[4556] = LAUNCH_BLOCKS[4551];
LAUNCH_BLOCKS[226] = LAUNCH_BLOCKS[225];
const BLOCKED_SPAWN_CODES = new Set(['UNKNOWN', 'EACCES', 'EPERM', 'EFTYPE']);
// When only a message is available (Constrained Language Mode), the
// standard English Windows messages identify the same causes.
const BLOCK_MESSAGES = [[/group policy/i, 1260], [/application control|smart app control/i, 4551], [/virus|potentially unwanted/i, 225]];

function blockCode(found) {
  if (Number.isInteger(found.code)) return found.code;
  return BLOCK_MESSAGES.find(([pattern]) => pattern.test(String(found.message ?? '')))?.[1] ?? null;
}

// Starts the runtime with --version through PowerShell, whose error keeps
// the Win32 code and message that Node reports only as UNKNOWN. Uses only
// cmdlets and property reads, so it also works where policy puts PowerShell
// in Constrained Language Mode. Returns { started, code, message, signature },
// or null if the probe itself could not run.
export function probeWindowsLaunch(executable, run = spawnSync, host = powerShellHost()) {
  const script = [
    // Windows' message may be in the user's language: read as UTF-8 below.
    POWERSHELL_UTF8_OUTPUT,
    "$ErrorActionPreference = 'Stop'",
    "$signature = try { [string](Get-AuthenticodeSignature -LiteralPath $env:WINGMAN_PROBE_EXE).Status } catch { '' }",
    '$result = $null',
    // .NET keeps the numeric Win32 code; Constrained Language Mode refuses
    // the type, and then Start-Process (message only) answers instead.
    'try {',
    '  $info = New-Object System.Diagnostics.ProcessStartInfo $env:WINGMAN_PROBE_EXE',
    "  $info.Arguments = '--version'; $info.UseShellExecute = $false; $info.CreateNoWindow = $true",
    '  $process = [System.Diagnostics.Process]::Start($info); if (-not $process.WaitForExit(15000)) { $process.Kill() }',
    '  $result = @{ started = $true; signature = $signature }',
    '} catch {',
    '  $e = $_.Exception; while ($e.InnerException) { $e = $e.InnerException }',
    '  if ($e.NativeErrorCode) { $result = @{ started = $false; code = $e.NativeErrorCode; message = $e.Message; signature = $signature } }',
    '}',
    'if (-not $result) {',
    '  try {',
    "    Start-Process -FilePath $env:WINGMAN_PROBE_EXE -ArgumentList '--version' -WindowStyle Hidden -Wait | Out-Null",
    '    $result = @{ started = $true; signature = $signature }',
    '  } catch {',
    '    $e = $_.Exception; while ($e.InnerException) { $e = $e.InnerException }',
    '    $result = @{ started = $false; code = $e.NativeErrorCode; message = $e.Message; signature = $signature }',
    '  }',
    '}',
    'Write-Output ($result | ConvertTo-Json -Compress)',
  ].join('\n');
  const result = run(host.path, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
    { encoding: 'utf8', windowsHide: true, timeout: 30_000, env: powerShellChildEnv(host, { ...process.env, WINGMAN_PROBE_EXE: executable }) });
  try { return JSON.parse(result.stdout); } catch { return null; }
}

// A launch error that says what Windows refused and what to do about it.
export function describeLaunchFailure(executable, error, { platform = process.platform, probe = probeWindowsLaunch } = {}) {
  const lines = [`Could not start the desktop runtime (${error.code ?? error.message}).`, `Runtime: ${executable}`];
  const found = platform === 'win32' && BLOCKED_SPAWN_CODES.has(error.code) ? probe(executable) : null;
  const code = found && !found.started ? blockCode(found) : null;
  if (found && !found.started) {
    lines.push(`Windows says: ${String(found.message ?? '').trim()}${Number.isInteger(found.code) ? ` (error ${found.code})` : ''}`);
    if (LAUNCH_BLOCKS[code]) lines.push(LAUNCH_BLOCKS[code]);
  } else if (found?.started) {
    lines.push('Windows can start this file directly, so the failure may be intermittent (for example an antivirus scan of a new file). Try again.');
  }
  if (found?.signature === 'NotSigned' && !LAUNCH_BLOCKS[code]) lines.push('The runtime is not digitally signed; policies that allow only signed programs will block it.');
  // On Windows the terminal interface runs on this same runtime.
  if (platform !== 'win32') lines.push('The terminal interface still works without it: npm start');
  const result = new Error(lines.join('\n'), { cause: error });
  result.code = error.code;
  result.windowsCode = code;
  return result;
}

// Install-time check: the runtime unpacks, verifies and actually starts.
// Returns { executable, version } or throws a described launch failure.
export async function checkDesktopRuntime(options = {}, { run = spawnSync, describe = describeLaunchFailure } = {}) {
  const executable = await resolveElectronExecutable(options);
  options.report?.status('starting the desktop runtime...');
  // As Electron: run as Node (the Windows setup runs this check that way) it would answer with Node's version.
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const result = run(executable, ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 60_000, env });
  if (result.error) throw describe(executable, result.error);
  if (result.status !== 0) throw new Error(`The desktop runtime started but exited with code ${result.status}.\nRuntime: ${executable}`);
  return { executable, version: String(result.stdout ?? '').trim() };
}

const FORCE_QUIT_GRACE_MS = 20_000;

// Ctrl+C or SIGTERM asks Electron to quit through its normal path (before-quit
// stops the scheduler, the window close handler runs agent.quit). A hard kill
// (TerminateProcess on Windows) would skip that and leave a stale scheduler
// lock, so it is only used after a grace period or a second signal.
export function createGracefulStop(child, { platform = process.platform, graceMs = FORCE_QUIT_GRACE_MS, log = message => console.error(message) } = {}) {
  let requested = false, timer = null;
  const forceKill = () => {
    clearTimeout(timer);
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  };
  const stop = signal => {
    if (requested) { log('Wingman: forcing the desktop app to quit.'); forceKill(); return; }
    requested = true;
    log('Wingman: closing the desktop app. Press Ctrl+C again to force quit.');
    try { if (child.connected) child.send({ type: 'wingman:quit' }); } catch {}
    // The console already delivers Ctrl+C to the child; only forward SIGTERM,
    // and never on Windows, where kill() always terminates immediately.
    if (signal === 'SIGTERM' && platform !== 'win32') child.kill('SIGTERM');
    timer = setTimeout(forceKill, graceMs);
    timer.unref?.();
  };
  return { stop, dispose: () => clearTimeout(timer) };
}

// --detach (the shortcut's mode): once the runtime is ready (a first-run
// download shows its progress in the console first), the desktop starts on
// its own and this process exits, so no console stays open. A failure then
// has no console to be read in, so it is also shown in a text file opened
// for the user (showDetachedFailure).
export const DETACH_FLAG = '--detach';

export async function launchDesktop(entrypoint = fileURLToPath(new URL('./main.js', import.meta.url)),
  { args = process.argv.slice(3), showFailure = showDetachedFailure } = {}) {
  // When the launcher started: the desktop's launch timings count from here.
  const launchedAt = Date.now();
  const detach = args.includes(DETACH_FLAG);
  const electronArgs = [entrypoint, ...args.filter(arg => arg !== DETACH_FLAG)];
  if (!detach) return launchAttached(electronArgs, { launchedAt });
  try { await launchDetached(electronArgs, { launchedAt }); }
  catch (error) { showFailure(error); throw error; }
}

// The environment the desktop runs with. WINGMAN_NODE names the program that
// runs the launcher (src/launcher-executable.js): on Windows the desktop
// runtime itself, so the desktop moves shortcuts that still start node.exe
// over to it (src/desktop/app-identity.js); elsewhere this Node.js. It is
// set as EDITH_NODE too, for a release before 27.1 (src/env-names.js).
// Elsewhere WINGMAN_LAUNCHER_NODE_VERSION says which Node.js that is, since the
// desktop's own is Electron's: updates that need a newer one wait (#833,
// src/node-floor.js).
export function desktopEnvironment(executable, { launchedAt = Date.now(), env: base = process.env, platform = process.platform, execPath = process.execPath,
  nodeVersion = process.versions.node } = {}) {
  const env = { ...base, [LAUNCHED_AT_ENV]: String(launchedAt) };
  delete env.ELECTRON_RUN_AS_NODE;
  deleteEnv(env, 'LAUNCHER_NODE_VERSION');
  if (platform !== 'win32') env.WINGMAN_LAUNCHER_NODE_VERSION = nodeVersion;
  return setEnv(env, 'NODE', platform === 'win32' ? executable : execPath);
}

function launchFailure(executable) {
  return error => {
    const described = describeLaunchFailure(executable, error);
    recordDiagnostic('desktop_launch_failed', { kind: String(error.code ?? 'error'), exit_code: described.windowsCode });
    return described;
  };
}

// Started on its own (no console, no IPC channel to this process); resolves
// once Windows (or the OS) has started it.
async function launchDetached(electronArgs, { spawnChild = spawn, launchedAt } = {}) {
  const executable = await resolveElectronExecutable({ report: createProgressReporter() });
  const failed = launchFailure(executable);
  let child;
  try { child = spawnChild(executable, electronArgs, { detached: true, stdio: 'ignore', env: desktopEnvironment(executable, { launchedAt }) }); }
  catch (error) { throw failed(error); }
  await new Promise((resolveSpawn, reject) => {
    child.once('spawn', resolveSpawn);
    child.once('error', error => reject(failed(error)));
  });
  child.unref();
}

// Where a detached launch leaves its failure for the user.
const LAUNCH_FAILURE_PATH = join(LOG_DIR, 'desktop-launch-failed.txt');

// Writes the explanation to a text file and opens it (Notepad on Windows),
// so it stays on screen until the user closes it. Best effort: the console
// line written by the caller stands when this cannot open anything.
// heading: its first line (the boot guard's fallback notice has its own).
export function showDetachedFailure(error, { path = LAUNCH_FAILURE_PATH, platform = process.platform, spawnChild = spawn, now = new Date(),
  heading = 'Wingman could not start.' } = {}) {
  const lines = [heading, '', String(error?.message ?? error), '', `(${now.toISOString()}) This file is ${path}`, ''];
  // Notepad needs Windows line ends, also in the message's own lines.
  const text = lines.join('\n').replace(/\r?\n/g, platform === 'win32' ? '\r\n' : '\n');
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, text, { mode: 0o600 });
    const [file, args] = platform === 'win32' ? [windowsSystemTool('notepad.exe'), [path]] : [platform === 'darwin' ? 'open' : 'xdg-open', [path]];
    const viewer = spawnChild(file, args, { detached: true, stdio: 'ignore' });
    viewer.on?.('error', () => {});
    viewer.unref?.();
    return path;
  } catch { return null; }
}

async function launchAttached(electronArgs, { launchedAt } = {}) {
  const executable = await resolveElectronExecutable({ report: createProgressReporter() });
  const failed = launchFailure(executable);
  // Windows refusing the file throws here, synchronously, rather than
  // emitting 'error' on the child.
  let child;
  try { child = spawn(executable, electronArgs, { stdio: ['inherit', 'inherit', 'inherit', 'ipc'], env: desktopEnvironment(executable, { launchedAt }) }); }
  catch (error) { throw failed(error); }
  const graceful = createGracefulStop(child);
  const onSigint = () => graceful.stop('SIGINT');
  const onSigterm = () => graceful.stop('SIGTERM');
  process.on('SIGINT', onSigint);
  process.on('SIGTERM', onSigterm);
  try {
    await new Promise((resolve, reject) => {
      child.once('error', error => reject(failed(error)));
      child.once('exit', code => { process.exitCode = code ?? 1; resolve(); });
    });
  } finally {
    graceful.dispose();
    process.removeListener('SIGINT', onSigint);
    process.removeListener('SIGTERM', onSigterm);
  }
}

function existingDirectory(read) {
  try { const path = read(); return statSync(path).isDirectory() ? path : null; }
  catch { return null; }
}

// What "Restart to update" spawns: the install folder's launcher, in the
// folder this Wingman was started in. That folder is the workspace, and saved
// chats only restore into the workspace they were saved in. The home folder
// stands in when it is gone. Detached: the launcher exits once the window
// starts. The desktop runtime (Windows) runs the launcher as Node, which
// starts the active release's runtime, whichever release that is.
// hidden: the new one starts in the tray with no window (the hidden host's
// restart into an update, src/desktop/tray-host.js).
export function relaunchCommand({ node, root, hidden = false, cwd = () => process.cwd(), env = process.env }) {
  const options = { detached: true, stdio: 'ignore', windowsHide: true, cwd: existingDirectory(cwd) ?? homedir() };
  return [node, [join(root, 'src', 'main.js'), 'desktop', DETACH_FLAG, ...(hidden ? [HIDDEN_FLAG] : [])],
    isElectronExecutable(node) ? { ...options, env: asNodeEnvironment(node, env) } : options];
}

// node src/desktop/launch.js --check [--runtime-dir <folder>] [--every-percent]
//   Unpacks and test-starts the runtime (scripts/install-wingman.ps1 uses it).
//   --runtime-dir unpacks into that folder, for example under Program Files.
//   --every-percent reports each percent of the download on its own line.
// node src/desktop/launch.js [entrypoint]
//   Starts the desktop app (the smoke test passes its own entrypoint).
async function runCli(args) {
  if (args[0] !== '--check') return launchDesktop(args[0] ? resolve(args[0]) : undefined, { args: args.slice(1) });
  return runRuntimeCheck(args.slice(1));
}

// The check as a command, with its options ([--runtime-dir <folder>]
// [--every-percent]): `launch.js --check` above, and the launcher's `check`
// mode (src/cli.js), which runs it in the active release.
export async function runRuntimeCheck(options = []) {
  const directoryIndex = options.indexOf('--runtime-dir');
  const runtimeDirectory = directoryIndex >= 0 ? options[directoryIndex + 1] : null;
  if (directoryIndex >= 0 && !runtimeDirectory) throw new Error('--runtime-dir needs a folder.');
  const report = createProgressReporter(process.stderr, { everyPercent: options.includes('--every-percent') });
  const { executable, version } = await checkDesktopRuntime(runtimeDirectory ? { cacheDirectory: resolve(runtimeDirectory), report } : { report });
  console.log(`Desktop runtime ${version || ''} starts: ${executable}`);
}

if (isEntryPoint(import.meta.url)) {
  Promise.resolve().then(() => runCli(process.argv.slice(2))).catch(error => {
    console.error(`Wingman: ${error.message}`);
    process.exitCode = 1;
  });
}
