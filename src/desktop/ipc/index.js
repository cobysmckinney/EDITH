// Every method of the desktop bridge, declared once (#772). The tables
// (./<domain>.js) give each method's path on window.wingman, its channel and
// the checks on its arguments; from them scripts/build-ipc.js writes
// src/desktop/preload.cjs and the method tables in src/desktop/PROTOCOL.md,
// and main.js's handle() checks every call with the same declaration
// before its handler runs. To add a method: a table entry, its handler in
// main (handle('<channel>', ...)), the website demo's stand-in or refusal
// (site/demo/backend.js), then `npm run build:ipc`.
import { CHECKS, ID_PATTERNS, RULES, SHAPES } from './contract.js';
import rdp from './rdp.js';
import app from './app.js';
import artifacts from './artifacts.js';
import automation from './automation.js';
import browser from './browser.js';
import chats from './chats.js';
import connections from './connections.js';
import dictation from './dictation.js';
import history from './history.js';
import library from './library.js';
import settings from './settings.js';
import updates from './updates.js';

// The tables, in the order the preload builds them.
export const IPC_DOMAINS = Object.freeze({ chats, history, browser, rdp, artifacts, settings, library, automation, app, updates, connections, dictation });
export const IPC_METHODS = Object.freeze(Object.values(IPC_DOMAINS).flat());

// PROTOCOL.md's method tables: each one's result column (null: none).
export const PROTOCOL_TABLES = Object.freeze({
  chats: 'Returns', history: 'Returns', browser: 'Resolves to', rdp: 'Resolves to', artifacts: 'Resolves to', subagents: 'Resolves to',
  scripts: 'Resolves to', changes: 'Resolves to', updates: null, tour: 'Resolves to', 'unclean-exit': 'Resolves to',
  connections: 'Resolves to', dictation: 'Resolves to', learning: 'Returns',
});

// What is wrong with the declarations: [] when every path and channel is
// unique, every check, shape and rule exists and every doc row has a table.
export function declarationProblems(methods = IPC_METHODS) {
  const problems = [];
  const paths = new Set(), channels = new Set();
  const groups = new Set(methods.flatMap(method => method.path.split('.').slice(0, -1).map((_, index, keys) => keys.slice(0, index + 1).join('.'))));
  const checkSpec = (where, spec) => {
    if (!Array.isArray(spec) || !Object.hasOwn(CHECKS, spec[0])) return problems.push(`${where}: unknown check ${JSON.stringify(spec)}`);
    if (spec[0] === 'nullOr') checkSpec(where, spec[1]);
    if (spec[0] === 'string' && spec[1]?.pattern !== undefined && !Object.hasOwn(ID_PATTERNS, spec[1].pattern)) problems.push(`${where}: unknown pattern ${spec[1].pattern}`);
    return null;
  };
  for (const method of methods) {
    const where = method.path;
    if (!/^[a-z][A-Za-z]*(\.[a-z][A-Za-z]*)*$/.test(method.path)) problems.push(`${where}: not a dotted path of names`);
    if (paths.has(method.path) || groups.has(method.path)) problems.push(`${where}: declared twice`);
    paths.add(method.path);
    if (!method.events) {
      if (!/^[a-z][a-z-]*(:[a-z][a-z-]*)?$/.test(method.channel ?? '')) problems.push(`${where}: channel ${method.channel}`);
      if (channels.has(method.channel)) problems.push(`${where}: channel ${method.channel} declared twice`);
      channels.add(method.channel);
    }
    const names = new Set();
    for (const param of method.params) {
      if (names.has(param.name)) problems.push(`${where}: parameter ${param.name} twice`);
      names.add(param.name);
      if (param.check) checkSpec(`${where}(${param.name})`, param.check);
      if (param.shape && !Object.hasOwn(SHAPES, param.shape[0])) problems.push(`${where}(${param.name}): unknown shape ${param.shape[0]}`);
      if (param.prepare && param.prepare !== 'filePaths') problems.push(`${where}(${param.name}): unknown prepare step ${param.prepare}`);
      if (Object.hasOwn(param, 'default') && JSON.stringify(param.default) === undefined) problems.push(`${where}(${param.name}): a default must be a JSON value`);
      if (param.check && !param.message && !method.invalid) problems.push(`${where}(${param.name}): checked, but the method has no refusal`);
    }
    for (const [name, ...options] of method.rules ?? []) {
      if (!Object.hasOwn(RULES, name)) problems.push(`${where}: unknown rule ${name}`);
      for (const option of options.slice(0, 2)) if (!names.has(option)) problems.push(`${where}: rule ${name} names ${option}, not a parameter`);
    }
    if (method.doc && !Object.hasOwn(PROTOCOL_TABLES, method.doc.table)) problems.push(`${where}: unknown table ${method.doc.table}`);
  }
  return problems;
}

const problems = declarationProblems();
if (problems.length) throw new Error(`The desktop IPC tables are inconsistent:\n  ${problems.join('\n  ')}`);

const BY_CHANNEL = new Map(IPC_METHODS.filter(method => !method.events).map(method => [method.channel, method]));

// The declaration main checks a channel's calls with. A channel without one
// is a mistake in main, not a request: it throws at registration.
export function methodForChannel(channel) {
  const method = BY_CHANNEL.get(channel);
  if (!method) throw new Error(`No IPC declaration for ${channel}: add it to a table in src/desktop/ipc/.`);
  return method;
}

export const IPC_CHANNELS = Object.freeze([...BY_CHANNEL.keys()]);
