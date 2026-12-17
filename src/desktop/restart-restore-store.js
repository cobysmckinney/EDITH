// What a restart into an update brings back (#736), kept by the main
// process (#998): the chat that was open and the text in its message box.
// The window that restarts hands it over with Restart (updates.restart),
// main writes it here, and the next window's main process gives it to that
// window once, in ready(). The window's own localStorage may still be held
// by a process finishing chats, so it is not relied on (the renderer keeps
// writing it too, for a release before this one; renderer/restart-restore.js).
//
// ~/.wingman/desktop-restart.json { chatId, text, at }: a file of its own,
// which no older release reads.
import { join } from "node:path";
import { CONFIG_DIR } from "../constants.js";
import { defineStore } from "../core/store.js";
import { CHAT_ID_PATTERN } from "./ids.js";
import { MAX_RESTORE_TEXT } from "./ipc/contract.js";

export const RESTART_RESTORE_PATH = join(CONFIG_DIR, "desktop-restart.json");
// A restore older than this is left alone: the restart did not happen.
export const RESTORE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
// The longest message-box text kept (as the renderer's restart-restore.js).
export { MAX_RESTORE_TEXT };

// { chatId, text } when value is a restore Wingman can bring back, else null.
export function restartRestoreOf(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  if (typeof value.chatId !== "string" || !CHAT_ID_PATTERN.test(value.chatId)) return null;
  if (value.text !== undefined && (typeof value.text !== "string" || value.text.length > MAX_RESTORE_TEXT)) return null;
  return { chatId: value.chatId, text: value.text ?? "" };
}

const restoreStore = (path) => defineStore({ name: "desktop-restart", path, kind: "record", empty: () => null,
  parse: (text) => {
    const value = JSON.parse(text);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Not a desktop-restart record.");
    return value;
  } });

// Saves what the next window brings back; resolves once it is written.
export async function saveRestartRestore(restore, { path = RESTART_RESTORE_PATH, now = Date.now() } = {}) {
  const valid = restartRestoreOf(restore);
  if (!valid) return false;
  await restoreStore(path).replaceAsync({ ...valid, at: now });
  return true;
}

// The saved restore, once: { chatId, text } or null. Taking it removes the
// file, whatever it held.
export function takeRestartRestore({ path = RESTART_RESTORE_PATH, now = Date.now() } = {}) {
  const store = restoreStore(path);
  let saved = null;
  try { saved = store.read(); } catch { /* nothing to bring back */ }
  try { store.remove(); } catch { /* read once anyway: the caller asks once */ }
  const valid = restartRestoreOf(saved);
  if (!valid || !Number.isFinite(saved.at)) return null;
  if (now - saved.at > RESTORE_MAX_AGE_MS || saved.at > now + 60_000) return null;
  return valid;
}

// Why Restart (or Try again) waits: chats that are working, or waiting for
// the user, would go on in this process beside the new release, which could
// not open the window's storage or the browser's sign-ins they hold (#998).
export function restartWaitsMessage(count, scheduled = false) {
  if (scheduled) return count
    ? "Chats and a scheduled run are still working. Restart once they finish."
    : "A scheduled task or bot is still working. Restart once it finishes.";
  if (!count) return null;
  const chats = count === 1 ? "A chat is" : `${count} chats are`;
  return `${chats} still working. Restart once ${count === 1 ? "it finishes" : "they finish"}, or stop ${count === 1 ? "it" : "them"} first.`;
}
