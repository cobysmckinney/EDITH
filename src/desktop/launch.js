import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, statSync, writeSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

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

function prepareBundledElectron(bundleDirectory, cacheDirectory) {
  const manifest = readBundleManifest(bundleDirectory);
  if (!manifest) return null;
  if (manifest.version !== '44.4.5') {
    throw new Error(`Bundled Electron version ${manifest.version} does not match EDITH's tested Electron version 44.4.5.`);
  }
  mkdirSync(cacheDirectory, { recursive: true });
  const destination = join(cacheDirectory, `win32-x64-v${manifest.version}-${manifest.sha256.slice(0, 12)}`);
  const executable = join(destination, 'electron.exe');
  if (isFile(executable) && extractedVersionMatches(destination, manifest.version)) return executable;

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
    const bundled = prepareBundledElectron(bundleDirectory, cacheDirectory ?? resolveDefaultCacheDirectory(env, platform));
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
  const child = spawn(executable, [entrypoint, ...process.argv.slice(3)], { stdio: ['inherit', 'inherit', 'inherit', 'ipc'], env });
  const graceful = createGracefulStop(child);
  const onSigint = () => graceful.stop('SIGINT');
  const onSigterm = () => graceful.stop('SIGTERM');
  process.on('SIGINT', onSigint);
  process.on('SIGTERM', onSigterm);
  try {
    await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', code => { process.exitCode = code ?? 1; resolve(); });
    });
  } finally {
    graceful.dispose();
    process.removeListener('SIGINT', onSigint);
    process.removeListener('SIGTERM', onSigterm);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  launchDesktop(process.argv[2] ? resolve(process.argv[2]) : undefined).catch(error => {
    console.error(`EDITH: ${error.message}`);
    process.exitCode = 1;
  });
}
