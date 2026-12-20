// The desktop bridge's rename to Orion (#766): the renderer's
// global, its IPC channels, the artifact scheme and the artifact sessions'
// partitions. Mechanical and idempotent, so it can be run again on a tree
// that gained code written against the old names:
//
//   node scripts/rename-bridge.js           rewrite the files in place
//   node scripts/rename-bridge.js --check   list what is left, exit 1 if any
//
// then `npm run build:ipc` (the preload and PROTOCOL.md's tables come from
// src/desktop/ipc/). test/bridge-names.test.js runs the check.
//
// Only the bridge is renamed. The model's text-bridge prefix (`name:` before
// a tool call, src/protocol.js), the data folder, the `edith` command and the
// other names in src/legacy-names.js are a different thing and stay.
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// Both former names in one noncapturing group keep replacement numbers stable.
const OLD = '(?:edith|wingman)';
const NEW = 'orion';

// Folders that hold build output, dependencies or other people's files.
const SKIPPED_FOLDERS = new Set(['.git', 'node_modules', 'src/desktop/dist', 'site/public', 'release', 'vendor', 'eval/results', 'test/fixtures/wingman-6.4']);
// The list of names kept on purpose, and the rename's own files.
const SKIPPED_FILES = new Set(['src/legacy-names.js', 'scripts/rename-bridge.js', 'test/bridge-names.test.js']);
const TEXT = /\.(?:js|mjs|cjs|jsx|ts|tsx|json|md|html|css|yml|yaml|ps1|sh|cmd|txt)$/;
// Unreleased fragments are still being written; past release notes are history.
const UNRELEASED = 'docs/releases/unreleased';

// Each rule: what to find, what it becomes, and the files it applies to
// (all text files when `only` is absent).
export const RULES = Object.freeze([
  // The global the preload exposes: window.<name>, window?.<name>, as a
  // regular expression writes it (window\.<name>), or window['<name>'].
  { name: 'window global', find: new RegExp(`\\b(window|globalThis|self)(\\?\\.|\\\\?\\.)${OLD}(?![\\w-])`, 'g'), replace: `$1$2${NEW}` },
  { name: 'window global', find: new RegExp(`\\b(window|globalThis|self)\\[(['"\`])${OLD}\\2\\]`, 'g'), replace: `$1[$2${NEW}$2]` },
  // The artifact scheme (<name>-artifact:) and the in-memory partitions.
  { name: 'artifact scheme or partition', find: new RegExp(`(?<![\\w.-])${OLD}-(artifacts?|pdf-print)(?![\\w])`, 'g'), replace: `${NEW}-$1` },
  // An IPC channel or the launcher's quit message: <name>:<kebab-name>, or
  // <name>:<channel> in the docs. Not a tool call the model writes
  // ("<name>: read_file(...)", "<name>:read_file("), which has a space, an
  // underscore or a parenthesis.
  { name: 'IPC channel', find: new RegExp(`(?<![\\w.-])${OLD}:(?=(?:[a-z][a-z0-9-]*|<channel>)(?![\\w(-]))`, 'g'), replace: `${NEW}:` },
  // The names' single definition (src/desktop/ipc/contract.js), and the
  // tests that pin them.
  { name: 'bridge name', find: new RegExp(`\\bBRIDGE_NAME = '${OLD}'`, 'g'), replace: `BRIDGE_NAME = '${NEW}'` },
  { name: 'channel prefix', find: new RegExp(`\\bCHANNEL_PREFIX = '${OLD}:'`, 'g'), replace: `CHANNEL_PREFIX = '${NEW}:'` },
  { name: 'pinned bridge name', find: new RegExp(`(contract\\.BRIDGE_NAME, |assert\\.equal\\(key, )"${OLD}"`, 'g'), replace: `$1"${NEW}"`, only: ['test/desktop-ipc-parity.test.js'] },
  { name: 'pinned channel prefix', find: new RegExp(`(contract\\.CHANNEL_PREFIX, )"${OLD}:"`, 'g'), replace: `$1"${NEW}:"`, only: ['test/desktop-ipc-parity.test.js'] },
  { name: 'exposed global', find: new RegExp(`exposeInMainWorld\\((['"\`])${OLD}\\1`, 'g'), replace: `exposeInMainWorld($1${NEW}$1` },
  // The protocol's prose names the bridge without `window.`: `<name>.ready()`.
  { name: 'bridge in the protocol', find: new RegExp(`\`${OLD}\\.(?=[a-z])`, 'g'), replace: `\`${NEW}.`, only: ['src/desktop/PROTOCOL.md'] },
]);

const posix = (path) => path.split('\\').join('/');

// Every text file the rename looks at, relative to root, in POSIX form.
export function bridgeFiles(root = ROOT, dir = root) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    const name = posix(relative(root, path));
    if (entry.isDirectory()) {
      if (name === 'docs/releases') return existsSync(join(root, UNRELEASED)) ? bridgeFiles(root, join(root, UNRELEASED)) : [];
      return SKIPPED_FOLDERS.has(name) ? [] : bridgeFiles(root, path);
    }
    return entry.isFile() && TEXT.test(entry.name) && !SKIPPED_FILES.has(name) ? [name] : [];
  });
}

const applies = (rule, file) => !rule.only || rule.only.includes(file);

// The old names left in a text: [{ rule, line, text }].
export function oldNamesIn(text, file) {
  const found = [];
  const lines = text.split('\n');
  for (const rule of RULES) {
    if (!applies(rule, file)) continue;
    lines.forEach((line, index) => {
      if (new RegExp(rule.find.source, rule.find.flags).test(line)) found.push({ rule: rule.name, line: index + 1, text: line.trim().slice(0, 160) });
    });
  }
  return found;
}

export function renamed(text, file) {
  return RULES.reduce((result, rule) => (applies(rule, file) ? result.replace(rule.find, rule.replace) : result), text);
}

// { file: [{ rule, line, text }] } for every file that still has an old name.
export function findOldBridgeNames(root = ROOT) {
  const result = {};
  for (const file of bridgeFiles(root)) {
    const found = oldNamesIn(readFileSync(join(root, file), 'utf8'), file);
    if (found.length) result[file] = found;
  }
  return result;
}

// Rewrites every file with an old name; returns the files changed.
export function renameBridge(root = ROOT) {
  const changed = [];
  for (const file of bridgeFiles(root)) {
    const path = join(root, file);
    const text = readFileSync(path, 'utf8');
    const next = renamed(text, file);
    if (next !== text) { writeFileSync(path, next); changed.push(file); }
  }
  return changed;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--check')) {
    const left = findOldBridgeNames();
    for (const [file, found] of Object.entries(left)) for (const { rule, line, text } of found) console.log(`${file}:${line} (${rule}) ${text}`);
    process.exitCode = Object.keys(left).length ? 1 : 0;
  } else {
    const changed = renameBridge();
    for (const file of changed) console.log(`renamed: ${file}`);
    console.log(`${changed.length} file(s) changed. Now run: npm run build:ipc`);
  }
}
