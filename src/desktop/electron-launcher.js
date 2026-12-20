// The launcher inside the desktop runtime's main process (#565).
//
// On Windows the shortcuts, a taskbar pin and the sign-in entry start the
// pinned, signed electron.exe with the install folder's launcher:
//   electron.exe <install>\src\main.js desktop
// No Node.js is needed. The launcher (src/main.js) reads versions/active.json
// and runs the active release's run(argv) as it always has; that reaches
// runCli (src/cli.js), which sends it here because this is Electron's main
// process, not Node. A launcher an older release installed does the same.
//
//   desktop  When this release runs on this very runtime (the usual case),
//            the desktop app starts in this process: its main module is
//            imported, as `electron src/desktop/main.js` would run it.
//            Otherwise (an update pins another runtime, or it is not
//            unpacked yet) the launcher is started again as Node, which
//            prepares that runtime and starts the desktop on it, and this
//            process exits. The desktop then moves the shortcuts over to
//            the runtime it runs on (src/desktop/app-identity.js).
//   other    (the sign-in entry's `scheduler --detach --sign-in`) The same
//            command runs as Node in a hidden process of its own, and this
//            process exits.
//
// Electron's main process does not end when its work does, so every path
// here ends with the app quitting or a window running; a failure is shown
// in a text file, as a detached launch shows it (showDetachedFailure).
import { spawn } from 'node:child_process';
import { LAUNCHED_AT_ENV } from './launch-timings.js';
import { asNodeEnvironment, samePath } from '../launcher-executable.js';
import { setEnv } from '../env-names.js';
import { warmMachineFolders } from '../windows-system.js';

// The launcher again, as Node, hidden and on its own.
function startAsNode(args, { spawnChild = spawn, execPath = process.execPath, env = process.env } = {}) {
  const child = spawnChild(execPath, args, { detached: true, stdio: 'ignore', windowsHide: true, env: asNodeEnvironment(execPath, env) });
  child.on?.('error', () => {});
  child.unref?.();
}

const importDesktopMain = () => import('./main.js');

// Starts warmup (best effort) without waiting for it: a failure of any kind
// leaves the work to whoever needs its result.
function startWarmup(warmup) {
  try { Promise.resolve(warmup?.()).catch(() => {}); } catch { /* best effort */ }
}

// Starts the desktop app for argv ([electron.exe, <launcher>, 'desktop', ...]).
// Resolves 'here' once its main module ran in this process, or 'handed-over'.
// warmup: started just before the main module is imported, while its modules
// load. By default the registry reads behind the machine policy
// (warmMachineFolders), and only for the real main module, so a stand-in
// (tests) starts nothing.
export async function startDesktop(argv, { runtime, execPath = process.execPath, env = process.env, now = Date.now,
  importMain = importDesktopMain, spawnChild = spawn, warmup = importMain === importDesktopMain ? warmMachineFolders : null } = {}) {
  const launchedAt = now();
  const ready = runtime === undefined ? (await import('./launch.js')).preparedDesktopRuntime({ env }) : runtime;
  // undefined: no pinned runtime on this platform; this one is the runtime.
  if (ready === undefined || (ready && samePath(ready, execPath))) {
    env[LAUNCHED_AT_ENV] = String(launchedAt);
    setEnv(env, 'NODE', execPath);
    delete env.ELECTRON_RUN_AS_NODE;
    startWarmup(warmup);
    await importMain();
    return 'here';
  }
  // Its options go along (--hidden: the sign-in entry starts it in the tray).
  startAsNode([argv[1], 'desktop', '--detach', ...argv.slice(3).filter(arg => arg !== '--detach')], { spawnChild, execPath, env });
  return 'handed-over';
}

// Runs src/main.js's mode in Electron's main process (see above).
// onStartFailure(error): the boot guard's (src/update/boot-guard.js); when a
// desktop that fails to start has a release to fall back to, it resolves
// true and the app starts again, in a fresh process that runs that release.
export async function runInElectronMain(argv, { app, showFailure, onStartFailure = null, ...options } = {}) {
  const electron = app ?? (await import('electron')).app;
  try {
    if (argv[2] === 'desktop') {
      if (await startDesktop(argv, options) === 'here') return;
    } else {
      startAsNode(argv.slice(1), options);
    }
    electron.exit(0);
  } catch (error) {
    if (argv[2] === 'desktop' && onStartFailure) {
      let restart = false;
      try { restart = await onStartFailure(error); } catch { /* show the failure instead */ }
      if (restart) { electron.relaunch(); electron.exit(0); return; }
    }
    try { (showFailure ?? (await import('./launch.js')).showDetachedFailure)(error); } catch { /* nothing to show it in */ }
    electron.exit(1);
  }
}
