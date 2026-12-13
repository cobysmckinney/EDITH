import { legacyStorageKey } from '../../legacy-names.js';

// Values remembered in this window's localStorage. Storage can be
// unavailable: a read then gives the fallback and a write does nothing.
// Keys are wingman.*. Releases before 27.1 saved edith.* (copied into
// Wingman's own profile once, src/desktop/profile.js): a read falls back to
// the old key while the new one has no value, and a write sets the new one.
export function readStoredText(key, fallback = null, storage = globalThis.localStorage) {
  try {
    const saved = storage.getItem(key);
    if (saved !== null && saved !== undefined) return saved;
    const old = legacyStorageKey(key);
    return (old ? storage.getItem(old) : null) ?? fallback;
  } catch { return fallback; }
}

export function writeStoredText(key, value, storage = globalThis.localStorage) {
  try { storage.setItem(key, value); } catch { /* storage unavailable */ }
}

// An on/off flag, kept as '1' or '0' (useStoredFlag in ui.jsx).
export function readStoredFlag(key, fallback, storage = globalThis.localStorage) {
  const saved = readStoredText(key, null, storage);
  return saved === null ? fallback : saved === '1';
}

export function writeStoredFlag(key, value, storage = globalThis.localStorage) {
  writeStoredText(key, value ? '1' : '0', storage);
}
