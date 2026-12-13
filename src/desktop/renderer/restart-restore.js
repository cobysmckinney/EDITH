// What a restart into an update brings back (#736): the chat that was open
// and the text in its message box. Saved in this window's localStorage just
// before Restart, read once by the next window (App.jsx). The side panels
// come back on their own (workspace-layout.js keeps them).
import { readStoredText, writeStoredText } from './stored-flag.js';

export const RESTART_RESTORE_KEY = 'wingman.restartRestore';
// A restore older than this is left alone: the restart did not happen.
export const RESTORE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const MAX_DRAFT_CHARS = 100_000;

export function saveRestartRestore({ chatId, text }, storage = globalThis.localStorage, now = Date.now()) {
  if (typeof chatId !== 'string' || !chatId) return;
  const draft = typeof text === 'string' ? text.slice(0, MAX_DRAFT_CHARS) : '';
  writeStoredText(RESTART_RESTORE_KEY, JSON.stringify({ chatId, text: draft, at: now }), storage);
}

// The saved restore, once: { chatId, text } or null. Reading clears it.
export function takeRestartRestore(storage = globalThis.localStorage, now = Date.now()) {
  const saved = readStoredText(RESTART_RESTORE_KEY, '', storage);
  if (!saved) return null;
  writeStoredText(RESTART_RESTORE_KEY, '', storage);
  try {
    const value = JSON.parse(saved);
    if (typeof value?.chatId !== 'string' || !value.chatId || !Number.isFinite(value.at)) return null;
    if (now - value.at > RESTORE_MAX_AGE_MS || value.at > now + 60_000) return null;
    return { chatId: value.chatId, text: typeof value.text === 'string' ? value.text : '' };
  } catch { return null; }
}
