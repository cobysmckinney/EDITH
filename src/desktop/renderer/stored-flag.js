import { legacyStorageKey } from '../../legacy-names.js';

// Values remembered in this window's localStorage. Storage can be
// unavailable: a read then gives the fallback and a write does nothing.
// Preferences from earlier releases stay readable even after two renames.
export function readStoredText(key, fallback = null, storage) {
  try {
    if (storage === undefined) storage = globalThis.localStorage;
    for (let name = key; name != null; name = legacyStorageKey(name)) {
      const saved = storage.getItem(name);
      if (saved != null) return saved;
    }
    return fallback;
  } catch { return fallback; }
}

export function writeStoredText(key, value, storage) {
  try { (storage === undefined ? globalThis.localStorage : storage).setItem(key, value); } catch { /* storage unavailable */ }
}

// An on/off flag, kept as '1' or '0' (useStoredFlag in ui.jsx).
export function readStoredFlag(key, fallback, storage) {
  const saved = readStoredText(key, null, storage);
  return saved === null ? fallback : saved === '1';
}

export function writeStoredFlag(key, value, storage) {
  writeStoredText(key, value ? '1' : '0', storage);
}
