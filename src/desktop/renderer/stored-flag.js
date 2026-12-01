// Values remembered in this window's localStorage. Storage can be
// unavailable: a read then gives the fallback and a write does nothing.
export function readStoredText(key, fallback = null, storage = globalThis.localStorage) {
  try { return storage.getItem(key) ?? fallback; } catch { return fallback; }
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
