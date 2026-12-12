// The open-chat list (src/desktop/chats.js) as saved in
// ~/.edith/desktop-chats.json. Independent of Electron.
import { readStateText, setAsideFile, writeJsonAtomic } from "../json-file.js";
import { normalizeDirectory } from "../../workspace.js";
import { CHAT_ID_PATTERN, SESSION_ID_PATTERN, BOT_ID_PATTERN, PROVIDER_ID_PATTERN } from "../ids.js";

export const MAX_OPEN_CHATS = 24;
export const MAX_TITLE_CHARS = 80;
export const NEW_CHAT_TITLE = "New chat";

// A chat's own provider and model, as saved in the open-chat list.
export function validSelection(value) {
  if (!value || typeof value !== "object" || !PROVIDER_ID_PATTERN.test(value.providerId ?? "")) return null;
  const model = typeof value.model === "string" ? value.model.trim() : "";
  return model && model.length <= 200 && !/[\s\x00-\x1f\x7f]/.test(model) ? { providerId: value.providerId, model } : null;
}

// Where a list that cannot be used is kept: desktop-chats.unreadable.json.
export const unreadableListPath = (path) => path.replace(/(\.json)?$/, ".unreadable.json");

// The saved list's data, or null when there is none. A list that is there
// but cannot be used is moved aside first, so the next save does not replace
// it; while it can be neither read nor moved, nothing is saved (`blocked`).
function readList(path, state) {
  let text;
  try { text = readStateText(path); }
  catch { state.blocked = true; return null; }
  if (text === null) return null;
  let data = null;
  try { data = JSON.parse(text); } catch { /* set aside below */ }
  if (data && data.version === 1 && Array.isArray(data.chats)) return data;
  try { setAsideFile(path, unreadableListPath(path)); } catch { state.blocked = true; }
  return null;
}

// A saved time (ms since the epoch), or null: a list saved before the times
// were kept has none, and the chat then counts from this start.
const savedTime = (value) => (Number.isFinite(value) && value > 0 ? value : null);

// Persists the open-chat list (ids, titles, session ids, times, working folders) so a restarted
// Wingman shows the same chats. Conversation content stays in the sessions.
export function createChatListStore(path) {
  const state = { blocked: false };
  return {
    load() {
      const data = readList(path, state);
      if (!data) return null;
      const chats = data.chats.slice(0, MAX_OPEN_CHATS).filter((entry) => entry && CHAT_ID_PATTERN.test(entry.id))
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
          // Made Done by Wingman once the user had seen it (#748); 6.4 ignores it too.
          settledByModel: entry.settled === true && entry.settledAuto !== true && entry.settledByModel === true,
          createdAt: savedTime(entry.createdAt), lastActivity: savedTime(entry.lastActivity),
          // The folder the chat works in, or null (the default workspace).
          directory: normalizeDirectory(entry.directory),
        }));
      const activeChatId = chats.some((entry) => entry.id === data.activeChatId) ? data.activeChatId : chats[0]?.id ?? null;
      return { activeChatId, chats };
    },
    save(data) {
      if (state.blocked) throw new Error("The saved chat list could not be read; it is left as it is.");
      writeJsonAtomic(path, { version: 1, ...data });
    },
  };
}
