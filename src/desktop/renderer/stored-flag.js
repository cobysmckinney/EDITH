// An on/off flag remembered in this window's localStorage, as '1' or '0'
// (useStoredFlag in ui.jsx). Storage can be unavailable: a read then gives
// the fallback and a write does nothing.
export function readStoredFlag(key, fallback, storage = globalThis.localStorage) {
  try { const saved = storage.getItem(key); return saved === null ? fallback : saved === '1'; } catch { return fallback; }
}

export function writeStoredFlag(key, value, storage = globalThis.localStorage) {
  try { storage.setItem(key, value ? '1' : '0'); } catch { /* storage unavailable */ }
}
