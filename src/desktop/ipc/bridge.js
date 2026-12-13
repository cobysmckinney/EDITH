// The preload's half of the bridge: builds window.wingman from the method
// tables. scripts/build-ipc.js copies this file into the sandboxed preload
// after ./contract.js (only the import and `export` are dropped), so it uses
// nothing but those names and what it is given.
import { CHANNEL_PREFIX, EVENT_CHANNEL, checkArguments } from './contract.js';

// A refused call reaches the page with main's own sentence only: Electron
// wraps it as "Error invoking remote method '<channel>': <Name>Error: ...".
export const ownErrorText = text => String(text).replace(/^Error invoking remote method '[^']*': (?:[A-Za-z]*Error: )?/, '');

// A running step's live output: a numeric step id and bounded plain text
// (the main process sends at most 8,192 characters per event).
export const MAX_PROGRESS_CHARS = 8_192;
const validProgress = data => Number.isSafeInteger(data.id) && typeof data.text === 'string'
  && data.text.length > 0 && data.text.length <= MAX_PROGRESS_CHARS;

// electron: { ipcRenderer, webUtils }. methods: the tables' declarations.
// Every method checks its arguments (rejecting with the method's message)
// before anything is sent; main checks them again with the same tables.
export function createBridge({ ipcRenderer, webUtils }, methods) {
  const invoke = (channel, args) => ipcRenderer.invoke(`${CHANNEL_PREFIX}${channel}`, ...args)
    .catch(error => { throw new Error(ownErrorText(error?.message ?? error)); });
  // Dropped files: only their paths cross into the main process.
  const prepares = { filePaths: files => Array.from(files, file => webUtils.getPathForFile(file)).filter(Boolean) };

  const listeners = new Set();
  ipcRenderer.on(EVENT_CHANNEL, (_event, data) => {
    if (data && typeof data === 'object' && data.type === 'step-progress' && !validProgress(data)) return;
    for (const listener of listeners) listener(data);
  });
  const subscribe = callback => {
    if (typeof callback !== 'function') throw new Error('Invalid listener.');
    listeners.add(callback);
    return () => listeners.delete(callback);
  };

  const call = method => (...args) => {
    let checked;
    try { checked = checkArguments(method, args, prepares); } catch (error) { return Promise.reject(error); }
    return invoke(method.channel, checked);
  };

  const root = {};
  for (const method of methods) {
    const keys = method.path.split('.');
    const name = keys.pop();
    let group = root;
    for (const key of keys) group = group[key] ??= {};
    group[name] = method.events ? subscribe : call(method);
  }
  const freeze = object => {
    for (const value of Object.values(object)) if (value && typeof value === 'object') freeze(value);
    return Object.freeze(object);
  };
  return freeze(root);
}
