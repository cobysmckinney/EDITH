import { accessSync, constants, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { posix, win32 } from 'node:path';
import { readEnv } from '../env-names.js';
import { isFullyQualifiedPath, searchablePathEntries } from './executable.js';

// Claude Code is the user's own install (#811): Wingman does not bundle it.
// The Claude Agent SDK Wingman ships is the small JavaScript part only; it
// starts the Claude Code this module finds.

export const CLAUDE_CODE_SETUP_URL = 'https://code.claude.com/docs/en/setup';
export const CLAUDE_CODE_MISSING = 'Claude Code is not installed on this computer. Wingman uses your own Claude Code: ' +
  `install it (${CLAUDE_CODE_SETUP_URL}), run claude once to sign in, then try again. ` +
  'If it is installed somewhere Wingman does not look, set WINGMAN_CLAUDE_PATH to the full path of the claude program.';

// A runnable file: a regular file (links followed), executable outside Windows.
function isProgram(path, platform) {
  try {
    if (!statSync(path).isFile()) return false;
    if (platform !== 'win32') accessSync(path, constants.X_OK);
    return true;
  } catch { return false; }
}

// Where Claude Code is usually installed, in the order looked at. Only fully
// qualified folders: PATH entries that are empty or relative are skipped, so
// a claude file in the current folder never runs (#906, #928).
export function claudeCodeCandidates(platform = process.platform, env = process.env, home = homedir()) {
  const path = platform === 'win32' ? win32 : posix;
  const homeOk = isFullyQualifiedPath(home, platform);
  const pathFolders = searchablePathEntries(env.PATH ?? env.Path ?? '', platform);
  if (platform === 'win32') {
    const npmPackage = folder => path.join(folder, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe');
    const local = isFullyQualifiedPath(env.LOCALAPPDATA, platform) ? env.LOCALAPPDATA : homeOk ? path.join(home, 'AppData', 'Local') : null;
    const roaming = isFullyQualifiedPath(env.APPDATA, platform) ? env.APPDATA : homeOk ? path.join(home, 'AppData', 'Roaming') : null;
    return [
      // The native installer's place, which it does not always add to PATH.
      ...(homeOk ? [path.join(home, '.local', 'bin', 'claude.exe')] : []),
      ...pathFolders.map(folder => path.join(folder, 'claude.exe')),
      // npm's global folder holds a claude.cmd shim beside the package.
      ...pathFolders.map(npmPackage),
      ...(local ? [path.join(local, 'Microsoft', 'WinGet', 'Links', 'claude.exe')] : []),
      ...(roaming ? [npmPackage(path.join(roaming, 'npm'))] : []),
    ];
  }
  return [
    ...(homeOk ? [path.join(home, '.local', 'bin', 'claude')] : []),
    ...pathFolders.map(folder => path.join(folder, 'claude')),
    // An app started from the macOS Finder gets a short PATH.
    ...(platform === 'darwin' ? ['/opt/homebrew/bin/claude', '/usr/local/bin/claude'] : []),
    ...(homeOk ? [path.join(home, '.claude', 'local', 'claude')] : []),
  ];
}

// { installed, path, source, problem }: the Claude Code Wingman would start.
// WINGMAN_CLAUDE_PATH (or EDITH_CLAUDE_PATH) chooses it; otherwise the first
// of claudeCodeCandidates that exists. problem says, in words people read,
// why there is none.
export function claudeCodeStatus({ platform = process.platform, env = process.env, home = homedir(), exists = isProgram } = {}) {
  const chosen = readEnv(env, 'CLAUDE_PATH');
  if (chosen) {
    if (!isFullyQualifiedPath(chosen, platform)) return missing('WINGMAN_CLAUDE_PATH must be the full path of the claude program.');
    if (platform === 'win32' && !/\.exe$/i.test(chosen)) return missing('WINGMAN_CLAUDE_PATH must point to claude.exe.');
    if (!exists(chosen, platform)) return missing(`WINGMAN_CLAUDE_PATH names ${chosen}, which is not there. ${CLAUDE_CODE_MISSING}`);
    return { installed: true, path: chosen, source: 'setting', problem: null };
  }
  const found = claudeCodeCandidates(platform, env, home).find(candidate => exists(candidate, platform));
  return found ? { installed: true, path: found, source: 'found', problem: null } : missing(CLAUDE_CODE_MISSING);
}

const missing = problem => ({ installed: false, path: null, source: null, problem });

// The Claude Code to start, or an error people can act on.
export function requireClaudeCode(options) {
  const status = claudeCodeStatus(options);
  if (!status.installed) throw Object.assign(new Error(status.problem), { code: 'CLAUDE_CODE_MISSING' });
  return status.path;
}
