// window.orion.chats: the open chats, addressed by id (PROTOCOL.md,
// Methods). Every chat id is checked before the call leaves the window.
import { arg, chat, events, method, v } from './declare.js';
import { MAX_INVITES } from '../../bot-mentions.js';

export default [
  method('chats.list', 'chats:list', {
    doc: { table: 'chats', returns: '`ChatsView`', notes: 'Same payload as `chats:status`.' },
  }),
  method('chats.create', 'chats:create', {
    params: [arg('options', null, { default: {} })],
    doc: {
      table: 'chats',
      returns: '`ChatSummary`',
      notes: 'Starts the agent once Orion is configured. Up to 24 general sessions can be open, plus one for each specialist.',
      signature: 'create({ title?, activate? = true })',
    },
  }),
  method('chats.close', 'chats:close', {
    params: [chat()],
    doc: {
      table: 'chats',
      returns: '`{ closed, sessionId, activeChatId }`',
      notes: 'Cancels work (bounded, 5 s), saves a recovery checkpoint (or, with recovery off, an automatic save that a later one of the same conversation replaces), quits the agent. Closing the active chat activates the most recently used remaining chat (open ones first); closing the last chat opens a new one.',
    },
  }),
  method('chats.rename', 'chats:rename', {
    params: [chat(), arg('title')],
    doc: { table: 'chats', returns: '`ChatSummary`', notes: 'Sets a custom title (kept across restarts).' },
  }),
  // Done: marks a chat's work complete and moves it to History (true), or brings it back to Chats
  // (false).
  method('chats.settle', 'chats:settle', {
    params: [chat(), arg('settled', v.boolean(), { default: true })],
    invalid: 'Invalid settle request.',
    doc: {
      table: 'chats',
      returns: '`{ settled, activeChatId }`',
      notes: 'Marks the work Done in History or, with `false`, brings it back (Undo). Completing the active session opens an empty one with Orion. Rejects for a specialist, while the session is busy or when it has no conversation. Sending a message in a finished session brings it back. When Orion needs room for more work, the oldest finished session closes if it is idle and off screen.',
    },
  }),
  // Whether the chat on screen is in view (false while a page such as Settings or History covers
  // it): leaving it may let Orion mark it Done.
  method('chats.inView', 'chats:in-view', {
    params: [arg('showing', v.boolean())],
    invalid: 'Invalid view state.',
    doc: {
      table: 'chats',
      returns: '`showing`',
      notes: 'Whether the window shows the chat (`true`) or a page over it, such as Settings or History (`false`): a boolean, validated in the preload and main. Showing a page leaves the chat, which may let Orion mark it Done (see Done by Orion).',
    },
  }),
  // Delete in the chat's menu, once the user has confirmed: closes the chat and deletes its
  // conversation.
  method('chats.delete', 'chats:delete', {
    params: [chat()],
    doc: {
      table: 'chats',
      returns: '`{ deleted, activeChatId }`',
      notes: 'Delete in the chat\'s menu, after the renderer has asked the user: closes the chat without saving it and deletes every saved record of its conversation (as History\'s Delete does). The active chat is replaced by a new chat first. Rejects for a bot\'s chat or while the chat works; rejects after closing when a record could not be deleted.',
    },
  }),
  method('chats.activate', 'chats:activate', {
    params: [chat()],
    doc: {
      table: 'chats',
      returns: '`Snapshot`',
      notes: 'Marks the chat shown (clears `done`/unseen) and returns its snapshot.',
    },
  }),
  method('chats.snapshot', 'chats:snapshot', {
    params: [chat()],
    doc: { table: 'chats', returns: '`Snapshot`', notes: 'Without changing the active chat.' },
  }),
  method('chats.openSession', 'chats:open-session', {
    params: [arg('sessionId'), arg('here', null, { default: false })],
    doc: {
      table: 'chats',
      returns: '`ChatSummary`',
      notes: 'Opens a saved conversation in a new chat, or activates the chat that already has it open. Asked again while that chat is still opening, it resolves (or rejects) with the first call. `here` resumes a session from another workspace in this one (otherwise rejects with `...different workspace...`).',
    },
  }),
  method('chats.submit', 'chats:submit', {
    params: [chat(), arg('text'), arg('attachmentIds', null, { default: [] }),
      arg('invitees', v.botInvites(MAX_INVITES), { optional: true, message: 'Check the bots mentioned in your message.' })],
    doc: {
      table: 'chats',
      returns: '`undefined`',
      notes: 'Starts a turn or slash command and resolves on acceptance. Watch events for completion. Optional invitees must match the @mentions in a plain message in order. They get the message text and the board for that request only. Plain messages including queued browser notes allow 50,000 characters. Send attachment ids only with messages, `/continue`, `/learn`, `/skills run` or `/author-skill`. A refusal leaves files staged. Rejects when the chat is busy or awaiting an answer, or when `maxWorking` chats are already working.',
    },
  }),
  method('chats.cancel', 'chats:cancel', {
    params: [chat()],
    doc: {
      table: 'chats',
      returns: '`true`',
      notes: 'Stop button: dismisses that chat\'s prompt and cancels its request only.',
    },
  }),
  // "Show reasoning in replies": true or false; the chat's `reasoning-visible` event follows.
  method('chats.setReasoning', 'chats:set-reasoning', {
    params: [chat(), arg('visible', v.boolean())],
    invalid: 'Invalid reasoning setting.',
    doc: {
      table: 'chats',
      returns: '`visible`',
      notes: '"Show reasoning in replies": a boolean (validated in the preload and main). The main process owns the flag, which `/thinking` also toggles; the chat\'s `reasoning-visible` event reports it.',
    },
  }),
  // The chat's approval mode: 'ask', 'auto' or 'plan'.
  method('chats.setMode', 'chats:set-mode', {
    params: [chat(), arg('mode', v.oneOf('ask', 'auto', 'plan'))],
    invalid: 'Invalid mode.',
    doc: {
      table: 'chats',
      returns: '`mode`',
      notes: 'The chat\'s approval mode: `\'ask\'`, `\'auto\'` or `\'plan\'` (validated in the preload and main). Allowed while the chat works. The current mode is `meta.approvalMode`.',
    },
  }),
  // The folder the chat works in. The main process shows the folder dialog; no path is ever sent
  // from here. Both resolve the folder now in use (null: the default workspace).
  method('chats.pickDirectory', 'chats:pick-directory', {
    params: [chat()],
    doc: {
      table: 'chats',
      returns: 'path or `null`',
      notes: 'Shows a folder dialog in the main process and makes the chosen folder the chat\'s working folder: its relative paths, `run_shell`, approvals\' workspace, the model\'s `Workspace` and AGENTS.md guidance use it (`src/workspace.js`). The renderer never supplies a path. Resolves the folder now in use; a cancelled dialog changes nothing. Rejects while the chat works or awaits an answer. The folder is `meta.directory`, is saved with the open-chat list and the conversation, and survives `/new`. Changing it ends the chat\'s shell (and Administrator) session.',
    },
  }),
  method('chats.clearDirectory', 'chats:clear-directory', {
    params: [chat()],
    doc: {
      table: 'chats',
      returns: '`string | null`',
      notes: 'Back to the bot’s working folder, or the default workspace if it uses Orion’s folder. Same rules as `pickDirectory`.',
    },
  }),
  // Opens the chat's folder (or the default workspace) in the file manager.
  method('chats.openDirectory', 'chats:open-directory', {
    params: [chat()],
    doc: {
      table: 'chats',
      returns: '`true`',
      notes: 'Opens the chat\'s folder (`meta.directory`), or the default workspace without one, in the file manager. The folder is the chat\'s own; the renderer sends none. Rejects when it no longer exists.',
    },
  }),
  // Selects a file a reply wrote in the file manager. fileId comes from the reply's 'turn-files'
  // event; main resolves the path, never this page.
  method('chats.revealFile', 'chats:reveal-file', {
    params: [chat(), arg('fileId', v.integer({ min: 1 }))],
    invalid: 'Invalid file.',
    doc: {
      table: 'chats',
      returns: '`true`',
      notes: '"Show in folder" for a file a reply wrote: selects it in the file manager (`shell.showItemInFolder`), never opens it. `fileId` is an id from that chat\'s `turn-files` events; main looks the path up in the chat\'s own record. Rejects any id the chat did not record (`That file is not one this chat recorded.`) and a file that is gone.',
    },
  }),
  // Ends that chat's elevated (Administrator) session.
  method('chats.closeAdmin', 'chats:close-admin', {
    params: [chat()],
    doc: {
      table: 'chats',
      returns: '`boolean`',
      notes: 'Ends that chat\'s elevated (Administrator) PowerShell session (`true` if one was running). The header\'s "Admin session ×" button.',
    },
  }),
  method('chats.answer', 'chats:answer', {
    params: [chat(), arg('requestId'), arg('value')],
    doc: {
      table: 'chats',
      returns: '`boolean`',
      notes: '`value`: `null` (dismiss/deny), or a string. Confirm prompts take `\'approve\'`, `\'always\'` (when `allowAlways`), anything else denies. `false` if that prompt is no longer pending.',
    },
  }),
  // Secure credential prompt: { username, password } (strings) or null to cancel. Resolves
  // true/false only; nothing is echoed back.
  method('chats.answerCredential', 'chats:answer-credential', {
    params: [chat(), arg('requestId'), arg('value', v.credential(), { shape: ['credential'] })],
    invalid: 'Invalid credential answer.',
    doc: {
      table: 'chats',
      returns: '`boolean`',
      notes: 'Answers a `credential` prompt only. `value`: `{ username, password }` (strings, at most 256 / 1024 characters, no other keys) or `null` (cancel). Validated in the preload, in main and in the chat UI; the password stays in the main process (stored with DPAPI) and is never echoed back in any event. `answer()` cannot answer a credential prompt, and this cannot answer any other prompt.',
    },
  }),
  method('chats.taskState', 'chats:task-state', {
    params: [chat()],
    doc: { table: 'chats', returns: '`{ taskId, status }`', notes: 'For in-flight follow-ups.' },
  }),
  method('chats.updateTask', 'chats:task-update', {
    params: [chat(), arg('taskId'), arg('text')],
    doc: {
      table: 'chats',
      returns: '`boolean`',
      notes: 'A follow-up for the running task (`/update`): text of at most 50,000 characters, no attachments. `true` once it is queued; the chat then gets `follow-up` events (see Events). The agent keeps one unread follow-up per task, so one sent while an earlier one is still unread is combined with it (earlier text, blank line, new text) and neither is lost.',
    },
  }),
  // A side question (/btw), answered in 'side' events while the task runs; dismissSide stops the
  // question whose panel was closed.
  method('chats.sideQuestion', 'chats:side-question', {
    params: [chat(), arg('text', v.string({ nonBlank: true, max: 4000 }))],
    invalid: 'Type a question of at most 4,000 characters after /btw.',
    doc: {
      table: 'chats',
      returns: '`true`',
      notes: 'A side question (`/btw`): at most 4,000 characters, validated in the preload and main. Works whether or not the chat is working and changes neither its status, its conversation nor its task. The answer arrives as `side` events. A newer question replaces one still being answered.',
    },
  }),
  method('chats.dismissSide', 'chats:side-dismiss', {
    params: [chat(), arg('id', v.integer())],
    invalid: 'Invalid side question.',
    doc: {
      table: 'chats',
      returns: '`boolean`',
      notes: 'The side answer\'s panel was closed: stops question `id` if it is still being answered (`true` when it was).',
    },
  }),
  method('chats.attachDialog', 'chats:attach-dialog', {
    params: [chat()],
    doc: {
      table: 'chats',
      returns: '`[{ id, name, kind, size }]`',
      notes: 'Staged per chat, at most 10 per message. Files attached in one call are staged together or not at all: when one cannot be attached (too large, a folder) or they do not all fit, the call rejects and stages nothing.',
    },
  }),
  // Dropped files: only their paths cross into the main process.
  method('chats.attachFiles', 'chats:attach-paths', {
    params: [chat(), arg('files', null, { prepare: 'filePaths' })],
    doc: { table: 'chats', joinPrevious: true },
  }),
  method('chats.attachData', 'chats:attach-data', {
    params: [chat(), arg('name'), arg('bytes')],
    doc: { table: 'chats', joinPrevious: true },
  }),
  method('chats.removeAttachment', 'chats:remove-attachment', {
    params: [chat(), arg('id')],
    doc: { table: 'chats', returns: '`boolean`', notes: '' },
  }),
  // Keep: History never removes this chat's conversation (true), or may again (false).
  method('chats.keep', 'chats:keep', {
    params: [chat(), arg('kept', v.boolean())],
    invalid: 'Invalid keep request.',
    doc: {
      table: 'chats',
      returns: '`ChatSummary`',
      notes: 'Pin (in the chat\'s menu): `true` exempts the chat\'s conversation from History\'s budget, `false` lets it go again (clearing every record of it). Saves the idle conversation at once; a running task\'s next checkpoint carries it. Rejects for a chat with no conversation.',
    },
  }),
  method('chats.resume', 'chats:resume', {
    params: [chat(), arg('sessionId'), arg('here', null, { default: false })],
    doc: {
      table: 'chats',
      returns: '`{ chatId }`',
      notes: 'Resumes into that chat, replacing its conversation; if another chat already has the session open, activates that chat and returns its id instead.',
    },
  }),
  method('chats.deleteSession', 'sessions:delete', {
    params: [chat(), arg('sessionId')],
    doc: {
      table: 'chats',
      returns: '`true`',
      notes: 'Deletes every record of the conversation, run as a command in that (idle) chat. A recovery record owned by another open chat cannot be deleted.',
    },
  }),
  method('chats.usage', 'chats:usage', {
    params: [chat()],
    doc: {
      table: 'chats',
      returns: 'usage view',
      notes: 'That chat\'s session usage plus totals for the last 24 hours, 7, 30 and 90 days.',
    },
  }),
  // Every event of every chat (chat events carry chatId and seq).
  events('chats.onEvent', {
    doc: { table: 'chats', returns: 'unsubscribe fn', notes: 'Every event (chat events and global events).' },
  }),
  // The providers this chat's requests use (balancing, usage limits).
  method('chats.routing', 'chats:routing', { params: [chat()] }),
  // What the chat's context holds now.
  method('chats.context', 'chats:context', { params: [chat()] }),
];
