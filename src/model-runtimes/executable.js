import { existsSync } from 'node:fs';
import { dirname, join, extname, isAbsolute, win32 } from 'node:path';
import { Worker } from 'node:worker_threads';

const WARM_UP_TIMEOUT_MS = 60_000;
const WARM_UP_WORKER = `
const { spawnSync } = require('node:child_process');
const { parentPort, workerData } = require('node:worker_threads');
spawnSync(workerData.path, ['--version'], { stdio: 'ignore', windowsHide: true, timeout: workerData.timeoutMs });
parentPort.postMessage('done');`;
const warmedExecutables = new Map();

// Windows scans an executable inside CreateProcess, so spawn() does not return
// until the scan ends. A large binary (Claude Code's is about 240 MB) that the
// scanner has not seen since an install or a definitions update holds the
// calling thread for seconds, and on Electron's main thread the window shows
// "Not Responding". Launching it once from a worker thread takes that wait off
// the caller; later launches find the scan cached. Never rejects: the real
// launch reports any problem with the executable.
export function warmExecutable(path, timeoutMs = WARM_UP_TIMEOUT_MS) {
  if (!warmedExecutables.has(path)) warmedExecutables.set(path, launchInWorker(path, timeoutMs));
  return warmedExecutables.get(path);
}

function launchInWorker(path, timeoutMs) {
  return new Promise(resolve => {
    let worker;
    try { worker = new Worker(WARM_UP_WORKER, { eval: true, workerData: { path, timeoutMs } }); }
    catch { resolve(); return; }
    worker.unref();
    worker.once('message', resolve);
    worker.once('error', () => resolve());
    worker.once('exit', () => resolve());
  });
}

// A PATH entry that names a folder by itself: on Windows a drive path
// (C:\...) or a UNC share, elsewhere one that starts at /. An empty entry (a
// doubled or trailing separator), "." or any other relative one would be
// looked up in the current folder, so a codex or claude file in whatever
// folder Wingman started in would run as the user (#906).
const FULLY_QUALIFIED_WINDOWS_PATH = /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/])/;
export function isFullyQualifiedPath(path, platform = 'win32') {
  return typeof path === 'string' && (platform === 'win32' ? FULLY_QUALIFIED_WINDOWS_PATH.test(path) : path.startsWith('/'));
}
export function searchablePathEntries(pathValue = '', platform = 'win32') {
  return pathValue.split(platform === 'win32' ? win32.delimiter : ':').filter(entry => isFullyQualifiedPath(entry, platform));
}

// Windows npm .cmd shims cannot be spawned safely without a command shell.
// Resolve the official JS entry point and invoke Node directly instead.
export function codexCommand(value = 'codex', platform = process.platform, env = process.env) {
  if (platform !== 'win32') return { file: value, args: ['app-server'] };
  const candidates = isAbsolute(value) ? [value] : searchablePathEntries(env.PATH || '')
    .flatMap(directory => [join(directory, value), join(directory, value + '.exe'), join(directory, value + '.cmd')]);
  const path = candidates.find(candidate => existsSync(candidate));
  if (!path) throw new Error('Cannot find Codex. Install it or set WINGMAN_CODEX_PATH to its executable.');
  const extension = extname(path).toLowerCase();
  if (extension === '.cmd' || !extension) {
    const entry = join(dirname(path), 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
    if (!existsSync(entry)) throw new Error('Set WINGMAN_CODEX_PATH to codex.exe or the official codex.js entry point.');
    return { file: process.execPath, args: [entry, 'app-server'] };
  }
  if (extension === '.js' || extension === '.mjs') return { file: process.execPath, args: [path, 'app-server'] };
  if (extension !== '.exe') throw new Error('WINGMAN_CODEX_PATH must point to codex.exe or codex.js.');
  return { file: path, args: ['app-server'] };
}
