import { existsSync } from 'node:fs';
import { delimiter, dirname, join, extname, isAbsolute } from 'node:path';

// Windows npm .cmd shims cannot be spawned safely without a command shell.
// Resolve the official JS entry point and invoke Node directly instead.
export function codexCommand(value = 'codex', platform = process.platform, env = process.env) {
  if (platform !== 'win32') return { file: value, args: ['app-server'] };
  const candidates = isAbsolute(value) ? [value] : (env.PATH || '').split(delimiter)
    .flatMap(directory => [join(directory, value), join(directory, value + '.exe'), join(directory, value + '.cmd')]);
  const path = candidates.find(candidate => existsSync(candidate));
  if (!path) throw new Error('Cannot find Codex. Install it or set EDITH_CODEX_PATH to its executable.');
  const extension = extname(path).toLowerCase();
  if (extension === '.cmd' || !extension) {
    const entry = join(dirname(path), 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
    if (!existsSync(entry)) throw new Error('Set EDITH_CODEX_PATH to codex.exe or the official codex.js entry point.');
    return { file: process.execPath, args: [entry, 'app-server'] };
  }
  if (extension === '.js' || extension === '.mjs') return { file: process.execPath, args: [path, 'app-server'] };
  if (extension !== '.exe') throw new Error('EDITH_CODEX_PATH must point to codex.exe or codex.js.');
  return { file: path, args: ['app-server'] };
}
