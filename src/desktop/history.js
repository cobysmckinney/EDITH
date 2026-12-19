// Storage information and the current chat's Keep action. The renderer
// has no API to enumerate, search or edit another bot's conversations.
import { updateSavedConversation, historyStorage } from '../sessions.js';

export function installHistoryHandlers({ handle, chats, sessionList }) {
  // The Keep button of a chat: the chat saves its conversation as kept, and
  // letting go also clears the older records of it (a save made earlier).
  handle('chats:keep', (chatId, kept) => {
    const summary = chats.keep(chatId, kept);
    if (!kept) {
      const saved = chats.get(chatId).agent.reopenSessionId ?? summary.sessionId;
      if (saved) {
        const row = sessionList().find(item => item.ids.includes(saved));
        if (row) updateSavedConversation(row.ids, { kept });
      }
    }
    return summary;
  });

  // { conversations, kept, bytes, limits: { conversations, bytes } } (Settings, Data and transfer).
  handle('sessions:storage', () => historyStorage());
}
