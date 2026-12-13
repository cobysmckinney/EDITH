// History's IPC beyond listing, resuming and deleting (those are in
// main.js): searching inside conversations, naming a conversation, keeping
// it (Keep) and the budget History keeps them within. Every handler works on
// History's rows (sessionList: bots' conversations and runs are left out), so
// a bot's sessions cannot be found, renamed or kept from here.
//
// A conversation open in a chat of this window is changed through that chat
// (the chat saves it, src/desktop/chats.js); the saved records nobody holds
// are rewritten here (src/sessions.js updateSavedConversation). A record a
// running Wingman elsewhere holds is that process's: the change is refused.
import { savedSessionInfo, updateSavedConversation, historyStorage, cleanConversationTitle } from '../sessions.js';
import { searchConversations } from '../learning/session-index.js';

const MAX_SEARCH_CHARS = 500;
const HELD_ELSEWHERE = 'This conversation is open in another Wingman window or terminal. Change it there, or close it first.';

export function validSearchQuery(query) {
  if (typeof query !== 'string' || !query.trim() || query.length > MAX_SEARCH_CHARS) throw new Error(`Search for 1 to ${MAX_SEARCH_CHARS} characters.`);
  return query;
}

// handle(name, fn): main.js's IPC registration. chats: the chat manager.
// sessionList(): History's rows. sendSessions(): tells the renderer they changed.
export function installHistoryHandlers({ handle, chats, sessionList, sendSessions, checkSessionId }) {
  const rowOf = id => {
    const row = sessionList().find(item => item.ids.includes(id));
    if (!row) throw new Error('That conversation is no longer in History.');
    return row;
  };
  // The chat of this window that has the row's conversation open, or will
  // reopen it (a chat not started since launch), if any.
  const openChat = row => chats.chatWithSession(row.id, { conversationId: savedSessionInfo(row.id)?.conversationId ?? '' });
  const started = chat => Boolean(chat?.agent.ready && chat.agent.conversation.length);

  // { results: [{ id, snippet }], pending }: ids are History rows, best
  // first; snippets are plain, redacted text. pending: sessions not indexed
  // yet (searching again indexes more of them).
  handle('sessions:search', query => {
    validSearchQuery(query);
    const rowByRecord = new Map(sessionList().flatMap(row => row.ids.map(id => [id, row.id])));
    return searchConversations(query, { group: id => rowByRecord.get(id) ?? null });
  });

  handle('sessions:rename', (id, title) => {
    checkSessionId(id);
    const name = cleanConversationTitle(title);
    const row = rowOf(id);
    const chat = openChat(row);
    if (chat) chats.rename(chat.id, name);
    if (!started(chat)) {
      const { held } = updateSavedConversation([row.id], { title: name });
      if (held && !chat) throw new Error(HELD_ELSEWHERE);
    }
    sendSessions();
    return true;
  });

  // Keeping marks every record of the conversation, so no record of it
  // counts as unkept; letting go clears all of them.
  handle('sessions:keep', (id, kept) => {
    checkSessionId(id);
    if (typeof kept !== 'boolean') throw new Error('Invalid keep request.');
    const row = rowOf(id);
    const chat = openChat(row);
    if (started(chat)) chats.keep(chat.id, kept);
    const { held } = updateSavedConversation(row.ids, { kept });
    if (held && !started(chat)) throw new Error(HELD_ELSEWHERE);
    sendSessions();
    return true;
  });

  // The Keep button of a chat: the chat saves its conversation as kept, and
  // letting go also clears the older records of it (a save made earlier).
  handle('chats:keep', (chatId, kept) => {
    const summary = chats.keep(chatId, kept);
    if (!kept) {
      const saved = chats.get(chatId).agent.reopenSessionId ?? summary.sessionId;
      try { updateSavedConversation(rowOf(saved).ids, { kept }); } catch { /* the chat's own record is clear */ }
    }
    sendSessions();
    return summary;
  });

  // { conversations, kept, bytes, limits: { conversations, bytes } } (Settings, Tools and folders).
  handle('sessions:storage', () => historyStorage());
}
