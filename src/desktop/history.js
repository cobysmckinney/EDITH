// Storage information and the current chat's history actions. The renderer
// has no API to enumerate, search or edit another bot's conversations.
import { updateSavedConversation, historyStorage } from '../sessions.js';
import { fileRevision } from '../file-writes.js';
import { actionRows } from './action-rows.js';
import { listFileChanges, undoFileChange, clearFileChanges } from '../file-undo.js';

function changeScope(chats, chatId) {
  const chat = chats.get(chatId);
  const conversationId = chat.agent?.conversationId;
  if (!chat.agent?.ready || chat.closing || !conversationId) throw new Error('Reopen Action history when this conversation is idle.');
  return { chatId, botId: chat.botId ?? null, conversationId, directory: chat.agent.directory ?? null };
}

// Confirmation covers precisely the visible receipts. A new change in
// another window must not have its only backup cleared by a stale dialog.
const reviewKey = (scope, files) => fileRevision(JSON.stringify([scope, files]));
function reviewed(chats, scope, expected) {
  return files => {
    const current = changeScope(chats, scope.chatId);
    return !chats.busy(scope.chatId) && reviewKey(current, files) === expected && reviewKey(scope, files) === expected;
  };
}

export function installHistoryHandlers({ handle, chats, sessionList }) {
  handle('chats:changes', async chatId => {
    const scope = changeScope(chats, chatId);
    const files = await listFileChanges(scope);
    const key = reviewKey(scope, files);
    if (key !== reviewKey(changeScope(chats, chatId), files)) throw new Error('The conversation changed.');
    return { actions: actionRows(chats.get(chatId).agent.sessionSnapshot().taskEvidence), files, scope: key };
  });
  handle('chats:undo-change', (chatId, expected, id) => {
    const scope = changeScope(chats, chatId);
    return undoFileChange(scope, id, reviewed(chats, scope, expected));
  });
  handle('chats:clear-changes', (chatId, expected) => {
    const scope = changeScope(chats, chatId);
    return clearFileChanges(scope, reviewed(chats, scope, expected));
  });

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
