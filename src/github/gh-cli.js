// GitHub runs through the user's own GitHub CLI (gh): Orion never bundles,
// downloads or installs it, and keeps no GitHub token of its own. gh keeps
// its sign-ins where it always does (the system keyring or its own config);
// bots reach GitHub by running gh in the shell like any other program.
//
// This module finds gh where its installers put it and runs it without a
// shell. Nothing here asks gh for a token (no `gh auth token`, no
// --show-token), and every line read back passes through redact() anyway.
import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { posix, win32 } from 'node:path';
import { isFullyQualifiedPath, isProgram, searchablePathEntries } from '../model-runtimes/executable.js';

export const GH_INSTALL_URL = 'https://cli.github.com/';
export const GH_MISSING = 'GitHub CLI (gh) is not installed on this computer. Orion uses your own GitHub CLI: '
  + `install it from ${GH_INSTALL_URL}, then check again.`;
const RUN_TIMEOUT_MS = 20_000;
const MAX_OUTPUT = 256 * 1024;

// Where gh is usually installed, in the order looked at. Only fully
// qualified folders: an empty or relative PATH entry is skipped, so a gh in
// the current folder never runs (#906).
export function ghCandidates(platform = process.platform, env = process.env, home = homedir()) {
  const path = platform === 'win32' ? win32 : posix;
  const homeOk = isFullyQualifiedPath(home, platform);
  const pathFolders = searchablePathEntries(env.PATH ?? env.Path ?? '', platform);
  if (platform === 'win32') {
    const programFiles = isFullyQualifiedPath(env.ProgramFiles, platform) ? env.ProgramFiles : 'C:\\Program Files';
    const local = isFullyQualifiedPath(env.LOCALAPPDATA, platform) ? env.LOCALAPPDATA : homeOk ? path.join(home, 'AppData', 'Local') : null;
    return [
      // The MSI and winget's machine-wide install.
      path.join(programFiles, 'GitHub CLI', 'gh.exe'),
      ...pathFolders.map(folder => path.join(folder, 'gh.exe')),
      ...(local ? [path.join(local, 'Programs', 'GitHub CLI', 'gh.exe'), path.join(local, 'Microsoft', 'WinGet', 'Links', 'gh.exe')] : []),
      ...(homeOk ? [path.join(home, 'scoop', 'shims', 'gh.exe')] : []),
    ];
  }
  return [
    ...pathFolders.map(folder => path.join(folder, 'gh')),
    // An app started from the macOS Finder gets a short PATH.
    ...(platform === 'darwin' ? ['/opt/homebrew/bin/gh', '/usr/local/bin/gh'] : []),
    ...(platform === 'linux' ? ['/usr/bin/gh', '/usr/local/bin/gh', '/snap/bin/gh', '/home/linuxbrew/.linuxbrew/bin/gh'] : []),
  ];
}

// { installed, path, problem }: the gh Orion would run.
export function ghStatus({ platform = process.platform, env = process.env, home = homedir(), exists = isProgram } = {}) {
  const found = ghCandidates(platform, env, home).find(candidate => exists(candidate, platform));
  return found ? { installed: true, path: found, problem: null } : { installed: false, path: null, problem: GH_MISSING };
}

// Anything that looks like a GitHub token, hidden. gh prints tokens masked
// unless asked otherwise, and Orion never asks; this is the second guard.
const TOKEN = /\b(?:gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,})/g;
export const redact = value => String(value ?? '').replace(TOKEN, '[hidden]');

// The environment gh runs with: the user's own (so it sees the sign-ins the
// shell sees), without colors, prompts, spinners or the update notice.
export function ghEnv(env = process.env) {
  return { ...env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', GH_SPINNER_DISABLED: '1', NO_COLOR: '1', CLICOLOR: '0', GH_PAGER: '', PAGER: '' };
}

// Runs gh once and resolves { code, stdout, stderr } (both redacted). It
// never throws for gh's own exit code: `gh auth status` exits 1 when an
// account has a problem, and its output still says which.
export function runGh(ghPath, args, { run = execFile, env = process.env, timeoutMs = RUN_TIMEOUT_MS, signal } = {}) {
  return new Promise((resolve, reject) => {
    run(ghPath, args, { env: ghEnv(env), windowsHide: true, timeout: timeoutMs, maxBuffer: MAX_OUTPUT, encoding: 'utf8', signal }, (error, stdout, stderr) => {
      if (error && typeof error.code !== 'number') {
        reject(new Error(error.killed || error.signal ? 'GitHub CLI did not answer in time.' : `GitHub CLI could not be started: ${redact(error.message).slice(0, 300)}`));
        return;
      }
      resolve({ code: error ? error.code : 0, stdout: redact(stdout), stderr: redact(stderr) });
    });
  });
}
