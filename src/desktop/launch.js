import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, statSync, writeSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { recordDiagnostic } from '../diagnostics.js';

const require = createRequire(import.meta.url);
const projectDirectory = fileURLToPath(new URL('../../', import.meta.url));
const defaultBundleDirectory = join(projectDirectory, 'vendor', 'electron', 'win32-x64');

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

function executableRelativePath(platform) {
  if (platform === 'win32') return 'electron.exe';
  if (platform === 'darwin') return join('Electron.app', 'Contents', 'MacOS', 'Electron');
  return 'electron';
}

function readBundleManifest(directory) {
  const path = join(directory, 'manifest.json');
  if (!isFile(path)) return null;
  const manifest = JSON.parse(readFileSync(path, 'utf8'));
  if (!manifest || typeof manifest !== 'object' ||
      manifest.platform !== 'win32' || manifest.arch !== 'x64' ||
      !/^\d+\.\d+\.\d+$/.test(manifest.version) ||
      manifest.archive !== `electron-v${manifest.version}-win32-x64.zip` ||
      !/^[a-f0-9]{64}$/.test(manifest.sha256) ||
      !Number.isSafeInteger(manifest.size) || manifest.size < 1 ||
      !Array.isArray(manifest.parts) || !manifest.parts.length ||
      manifest.parts.some(part => !/^part-[0-9]{2}$/.test(part))) {
    throw new Error(`Invalid bundled Electron manifest: ${path}`);
  }
  return manifest;
}

export function assembleBundledElectronArchive(manifest, bundleDirectory, archivePath) {
  const digest = createHash('sha256');
  let size = 0;
  const output = openSync(archivePath, 'wx', 0o600);
  try {
    for (const part of manifest.parts) {
      const bytes = readFileSync(join(bundleDirectory, part));
      digest.update(bytes);
      size += bytes.length;
      for (let offset = 0; offset < bytes.length;) {
        offset += writeSync(output, bytes, offset, bytes.length - offset);
      }
    }
  } finally { closeSync(output); }
  if (size !== manifest.size || digest.digest('hex') !== manifest.sha256) {
    throw new Error('Bundled Electron archive failed its size or SHA-256 check. Restore the vendor/electron parts before launching.');
  }
}

function extractedVersionMatches(directory, version) {
  try { return readFileSync(join(directory, 'version'), 'utf8').trim().replace(/^v/, '') === version; }
  catch { return false; }
}

function powerShellLiteral(path) {
  return `'${path.replaceAll("'", "''")}'`;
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

// An administrator can unpack the runtime under Program Files
// (scripts/install-edith.ps1 -AllUsers). Organizations that only allow
// programs from Program Files (AppLocker's default rules) can then run it.
export function machineRuntimeDirectory(env = process.env) {
  const programFiles = env.ProgramFiles?.trim();
  return programFiles ? join(programFiles, 'EDITH', 'electron') : null;
}

function runtimeFolder(directory, manifest) {
  return join(directory, `win32-x64-v${manifest.version}-${manifest.sha256.slice(0, 12)}`);
}

// The unpacked runtime for this manifest in a directory, if it is complete.
function preparedExecutable(directory, manifest) {
  const destination = runtimeFolder(directory, manifest);
  const executable = join(destination, 'electron.exe');
  return isFile(executable) && extractedVersionMatches(destination, manifest.version) ? executable : null;
}

// searchDirectories: already-unpacked runtimes to prefer (Program Files);
// otherwise the runtime is verified and unpacked into cacheDirectory.
function prepareBundledElectron(bundleDirectory, cacheDirectory, searchDirectories = []) {
  const manifest = readBundleManifest(bundleDirectory);
  if (!manifest) return null;
  if (manifest.version !== '44.4.5') {
    throw new Error(`Bundled Electron version ${manifest.version} does not match EDITH's tested Electron version 44.4.5.`);
  }
  for (const directory of [...searchDirectories, cacheDirectory]) {
    const ready = directory && preparedExecutable(directory, manifest);
    if (ready) return ready;
  }
  mkdirSync(cacheDirectory, { recursive: true });
  const destination = runtimeFolder(cacheDirectory, manifest);
  const executable = join(destination, 'electron.exe');

  const staging = mkdtempSync(join(cacheDirectory, '.extract-'));
  try {
    const archive = join(staging, manifest.archive);
    assembleBundledElectronArchive(manifest, bundleDirectory, archive);
    const extracted = join(staging, 'contents');
    const command = `$ErrorActionPreference = 'Stop'; Expand-Archive -LiteralPath ${powerShellLiteral(archive)} -DestinationPath ${powerShellLiteral(extracted)} -Force`;
    const result = spawnSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command],
      { encoding: 'utf8', windowsHide: true, timeout: 300_000, maxBuffer: 1_000_000 });
    if (result.error || result.status !== 0) {
      throw new Error(`Could not unpack bundled Electron: ${(result.error?.message || result.stderr || `exit ${result.status}`).trim()}`);
    }
    if (!isFile(join(extracted, 'electron.exe')) || !extractedVersionMatches(extracted, manifest.version)) {
      throw new Error('Bundled Electron did not contain the expected executable and version.');
    }
    if (existsSync(destination)) rmSync(destination, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    renameDirectoryWithRetry(extracted, destination);
    return executable;
  } finally { rmSync(staging, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
}

// Importing the electron npm entrypoint downloads the binary when it is absent.
// Resolve its installed files directly so desktop startup never makes an
// unexpected network request in restricted environments.
export function resolveElectronExecutable({
  env = process.env,
  platform = process.platform,
  arch = process.arch,
  packageDirectory,
  bundleDirectory = defaultBundleDirectory,
  cacheDirectory,
} = {}) {
  const explicit = env.EDITH_ELECTRON_PATH?.trim();
  if (explicit) {
    const path = resolve(explicit);
    if (!isFile(path)) throw new Error(`EDITH_ELECTRON_PATH does not point to an Electron executable: ${path}`);
    return path;
  }

  if (platform === 'win32' && arch === 'x64' && bundleDirectory) {
    // An explicit cache directory is the only place used (install-time
    // preparation); otherwise an administrator's copy is preferred.
    const bundled = cacheDirectory
      ? prepareBundledElectron(bundleDirectory, cacheDirectory)
      : prepareBundledElectron(bundleDirectory, resolveDefaultCacheDirectory(env, platform), [machineRuntimeDirectory(env)]);
    if (bundled) return bundled;
  }

  let directory = packageDirectory;
  if (!directory) {
    try { directory = dirname(require.resolve('electron/package.json')); }
    catch { throw new Error(`No bundled Electron runtime is available for ${platform}/${arch}. Set EDITH_ELECTRON_PATH to an approved Electron executable.`); }
  }
  const path = join(directory, 'dist', executableRelativePath(platform));
  if (isFile(path)) return path;

  throw new Error(
    `Electron's ${platform} executable is missing at ${path}. The npm package alone does not include the binary. ` +
    'Install the approved Electron binary for this platform, or set EDITH_ELECTRON_PATH to an extracted Electron executable. ' +
    'EDITH did not attempt a download.'
  );
}

// When Windows refuses to start a program for a reason Node does not name
// (policy, antivirus), spawn fails with a bare "spawn UNKNOWN". These are the
// Win32 errors behind it, with what to do about each.
const LAUNCH_BLOCKS = {
  1260: 'Your organization\'s AppLocker or Software Restriction policy does not allow programs to run from this folder. ' +
    'Ask IT to allow this file. It is not digitally signed, so the rule must allow its path or file hash rather than a publisher. ' +
    'Or, as an administrator, run scripts\\install-edith.ps1 -AllUsers to install the runtime under Program Files.',
  4551: 'Windows Defender Application Control or Smart App Control blocks this unsigned program. ' +
    'Ask IT to allow it by file hash. Smart App Control cannot allow single programs; it can only be turned off in Windows Security.',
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
export function probeWindowsLaunch(executable, run = spawnSync) {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "$signature = try { [string](Get-AuthenticodeSignature -LiteralPath $env:EDITH_PROBE_EXE).Status } catch { '' }",
    '$result = $null',
    // .NET keeps the numeric Win32 code; Constrained Language Mode refuses
    // the type, and then Start-Process (message only) answers instead.
    'try {',
    '  $info = New-Object System.Diagnostics.ProcessStartInfo $env:EDITH_PROBE_EXE',
    "  $info.Arguments = '--version'; $info.UseShellExecute = $false; $info.CreateNoWindow = $true",
    '  $process = [System.Diagnostics.Process]::Start($info); if (-not $process.WaitForExit(15000)) { $process.Kill() }',
    '  $result = @{ started = $true; signature = $signature }',
    '} catch {',
    '  $e = $_.Exception; while ($e.InnerException) { $e = $e.InnerException }',
    '  if ($e.NativeErrorCode) { $result = @{ started = $false; code = $e.NativeErrorCode; message = $e.Message; signature = $signature } }',
    '}',
    'if (-not $result) {',
    '  try {',
    "    Start-Process -FilePath $env:EDITH_PROBE_EXE -ArgumentList '--version' -WindowStyle Hidden -Wait | Out-Null",
    '    $result = @{ started = $true; signature = $signature }',
    '  } catch {',
    '    $e = $_.Exception; while ($e.InnerException) { $e = $e.InnerException }',
    '    $result = @{ started = $false; code = $e.NativeErrorCode; message = $e.Message; signature = $signature }',
    '  }',
    '}',
    'Write-Output ($result | ConvertTo-Json -Compress)',
  ].join('\n');
  const result = run('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
    { encoding: 'utf8', windowsHide: true, timeout: 30_000, env: { ...process.env, EDITH_PROBE_EXE: executable } });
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
  lines.push('The terminal interface still works without it: npm start');
  const result = new Error(lines.join('\n'), { cause: error });
  result.code = error.code;
  result.windowsCode = code;
  return result;
}

// Install-time check: the runtime unpacks, verifies and actually starts.
// Returns { executable, version } or throws a described launch failure.
export function checkDesktopRuntime(options = {}, { run = spawnSync, describe = describeLaunchFailure } = {}) {
  const executable = resolveElectronExecutable(options);
  const result = run(executable, ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 60_000 });
  if (result.error) throw describe(executable, result.error);
  if (result.status !== 0) throw new Error(`The desktop runtime started but exited with code ${result.status}.\nRuntime: ${executable}`);
  return { executable, version: String(result.stdout ?? '').trim() };
}

export const FORCE_QUIT_GRACE_MS = 20_000;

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
    if (requested) { log('EDITH: forcing the desktop app to quit.'); forceKill(); return; }
    requested = true;
    log('EDITH: closing the desktop app. Press Ctrl+C again to force quit.');
    try { if (child.connected) child.send({ type: 'edith:quit' }); } catch {}
    // The console already delivers Ctrl+C to the child; only forward SIGTERM,
    // and never on Windows, where kill() always terminates immediately.
    if (signal === 'SIGTERM' && platform !== 'win32') child.kill('SIGTERM');
    timer = setTimeout(forceKill, graceMs);
    timer.unref?.();
  };
  return { stop, dispose: () => clearTimeout(timer) };
}

export async function launchDesktop(entrypoint = fileURLToPath(new URL('./main.js', import.meta.url))) {
  const executable = resolveElectronExecutable();
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  // The updater (src/update) runs with this Node.js; inside Electron,
  // process.execPath is the Electron runtime.
  env.EDITH_NODE = process.execPath;
  const failed = error => {
    const described = describeLaunchFailure(executable, error);
    recordDiagnostic('desktop_launch_failed', { status: String(error.code ?? 'error'), exit_code: described.windowsCode });
    return described;
  };
  // Windows refusing the file throws here, synchronously, rather than
  // emitting 'error' on the child.
  let child;
  try { child = spawn(executable, [entrypoint, ...process.argv.slice(3)], { stdio: ['inherit', 'inherit', 'inherit', 'ipc'], env }); }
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

// node src/desktop/launch.js --check [--runtime-dir <folder>]
//   Unpacks and test-starts the runtime (scripts/install-edith.ps1 uses it).
//   --runtime-dir unpacks into that folder, for example under Program Files.
// node src/desktop/launch.js [entrypoint]
//   Starts the desktop app (the smoke test passes its own entrypoint).
function runCli(args) {
  if (args[0] !== '--check') return launchDesktop(args[0] ? resolve(args[0]) : undefined);
  const directoryIndex = args.indexOf('--runtime-dir');
  const runtimeDirectory = directoryIndex > 0 ? args[directoryIndex + 1] : null;
  if (directoryIndex > 0 && !runtimeDirectory) throw new Error('--runtime-dir needs a folder.');
  const { executable, version } = checkDesktopRuntime(runtimeDirectory ? { cacheDirectory: resolve(runtimeDirectory) } : {});
  console.log(`Desktop runtime ${version || ''} starts: ${executable}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  Promise.resolve().then(() => runCli(process.argv.slice(2))).catch(error => {
    console.error(`EDITH: ${error.message}`);
    process.exitCode = 1;
  });
}
