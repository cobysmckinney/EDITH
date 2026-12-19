// The open-chat list (src/desktop/chats.js) as saved in
// ~/.edith/desktop-chats.json. Independent of Electron.
import { isEnvisionModelName } from "../../provider-presets.js";
import { defineStore } from "../../core/store.js";
import { MAX_BOTS } from "../../bot-tasks.js";
import { normalizeDirectory } from "../../workspace.js";
import { CHAT_ID_PATTERN, SESSION_ID_PATTERN, BOT_ID_PATTERN, PROVIDER_ID_PATTERN } from "../ids.js";

export const MAX_OPEN_CHATS = 24;
export const MAX_SAVED_CHATS = MAX_OPEN_CHATS + MAX_BOTS;
export const MAX_TITLE_CHARS = 80;
export const NEW_CHAT_TITLE = "New task";

// A chat's own provider and model, as saved in the open-chat list.
export function validSelection(value) {
  if (!value || typeof value !== "object" || !PROVIDER_ID_PATTERN.test(value.providerId ?? "")) return null;
  const model = typeof value.model === "string" ? value.model.trim() : "";
  return model && model.length <= 200 && (isEnvisionModelName(model) || !/[\s\x00-\x1f\x7f]/.test(model)) ? { providerId: value.providerId, model } : null;
}

// The list through the store layer (src/core/store.js, #909): a list that
// cannot be used is set aside as desktop-chats.json.unreadable-<time> (the
// newest few are kept), reported as store_unreadable, and read as none. The
// file stays { version: 1, activeChatId, chats } as 6.4 reads it, and top-level
// fields this release does not know are kept when it is saved.
function parseList(text) {
  const data = JSON.parse(text);
  if (!data || typeof data !== "object" || Array.isArray(data) || data.version !== 1 || !Array.isArray(data.chats)) {
    throw new Error("Not an open-chat list.");
  }
  return data;
}

const listStore = (path) => defineStore({ name: "desktop-chats", path, kind: "record", parse: parseList, empty: () => null });

// 6.4 reads its usual list. When it has since reopened a specialist or
// resumed the same conversation, the newer row in that list wins.
function savedChats(data) {
  const rows = data.chats.slice(0, MAX_OPEN_CHATS);
  if (!Array.isArray(data.moreChats)) return rows;
  for (const extra of data.moreChats.slice(0, MAX_BOTS)) {
    if (!extra || rows.some(row => row?.id === extra.id || (extra.botId && row?.botId === extra.botId) ||
        (extra.sessionId && row?.sessionId === extra.sessionId))) continue;
    rows.push(extra);
  }
  return rows;
}

// How long a save waits for the list's lock. Only the window's process
// writes the list, so the wait is short and never holds up the window long;
// a save that gives up is made again with the next change.
const SAVE_WAIT_MS = 500;

// The saved list's data, or null when there is none. A list that is there
// but cannot be used is set aside first, so the next save does not replace
// it; while it can be neither read nor set aside, nothing is saved (`blocked`).
function readList(store, state) {
  try {
    const { value, incident } = store.check();
    if (incident?.outcome === "unrepaired") state.blocked = true;
    return value;
  } catch {
    state.blocked = true;
    return null;
  }
}

// A saved time (ms since the epoch), or null: a list saved before the times
// were kept has none, and the chat then counts from this start.
const savedTime = (value) => (Number.isFinite(value) && value > 0 ? value : null);

// Persists the open-chat list (ids, titles, session ids, times, working folders) so a restarted
// Orion shows the same chats. Conversation content stays in the sessions.
export function createChatListStore(path) {
  const state = { blocked: false };
  const store = listStore(path);
  return {
    load() {
      const data = readList(store, state);
      if (!data) return null;
      const chats = savedChats(data).filter((entry) => entry && CHAT_ID_PATTERN.test(entry.id))
        .map((entry) => ({
          id: entry.id,
          title: typeof entry.title === "string" ? entry.title.slice(0, MAX_TITLE_CHARS) : NEW_CHAT_TITLE,
          customTitle: entry.customTitle === true,
          sessionId: typeof entry.sessionId === "string" && SESSION_ID_PATTERN.test(entry.sessionId) ? entry.sessionId : null,
          settled: entry.settled === true,
          selection: validSelection(entry.selection),
          botId: typeof entry.botId === "string" && BOT_ID_PATTERN.test(entry.botId) ? entry.botId : null,
          settledAt: entry.settled === true && Number.isFinite(entry.settledAt) ? entry.settledAt : null,
          // Made Done by itself after days idle (#748); a field 6.4 ignores.
          settledAuto: entry.settled === true && entry.settledAuto === true,
          // Made Done by Orion once the user had seen it (#748); 6.4 ignores it too.
          settledByModel: entry.settled === true && entry.settledAuto !== true && entry.settledByModel === true,
          createdAt: savedTime(entry.createdAt), lastActivity: savedTime(entry.lastActivity),
          // The folder the chat works in, or null (the default workspace).
          directory: normalizeDirectory(entry.directory),
        }));
      const activeChatId = chats.some((entry) => entry.id === data.activeChatId) ? data.activeChatId : chats[0]?.id ?? null;
      return { activeChatId, chats };
    },
    save(data) {
      if (state.blocked) throw new Error("Orion couldn’t read the list of open sessions. The saved list is unchanged.");
      // Keep the selected item and general work in the part older desktops
      // can open. Most lists fit there unchanged.
      const rank = row => row.id === data.activeChatId ? 0 : row.botId ? 2 : 1;
      const split = data.chats.length > MAX_OPEN_CHATS;
      const rows = split ? data.chats.toSorted((a, b) => rank(a) - rank(b)) : data.chats;
      store.update(saved => ({ ...saved, version: 1, ...data, chats: rows.slice(0, MAX_OPEN_CHATS),
        moreChats: split ? rows.slice(MAX_OPEN_CHATS, MAX_SAVED_CHATS) : undefined }), { waitMs: SAVE_WAIT_MS });
    },
  };
}
