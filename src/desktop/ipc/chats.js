// window.orion.chats: the open chats, addressed by id (PROTOCOL.md,
// Methods). Every chat id is checked before the call leaves the window.
import { arg, chat, events, method, methodsFor, v } from './declare.js';
import { MAX_INVITES } from '../../bot-mentions.js';

const chats = methodsFor('chats');

export default [
  chats('changes', 'chats:changes', {
    params: [chat()], returns: '`{ actions, files, scope }`',
    notes: 'Latest task receipts and retained local file changes for this conversation. The opaque scope binds confirmation to the same conversation.',
  }),
  chats('undoChange', 'chats:undo-change', {
    params: [chat(), arg('scope', v.string({ nonBlank: true, max: 160 })), arg('id', v.string({ nonBlank: true, max: 64 }))],
    invalid: 'Invalid change.', returns: '`{ id, undoneAt }`',
    notes: 'After confirmation, reverse an eligible file edit or move if the target is unchanged. No paths come from the window.',
  }),
  chats('clearChanges', 'chats:clear-changes', {
    params: [chat(), arg('scope', v.string({ nonBlank: true, max: 160 }))], invalid: 'Invalid conversation.',
    returns: 'count', notes: 'After confirmation, discard this conversation’s retained restore copies. Does not remove the task evidence.',
  }),
  chats('list', 'chats:list', { returns: '`ChatsView`', notes: 'Same payload as `chats:status`.' }),
  chats('create', 'chats:create', {
    params: [arg('options', null, { default: {} })],
    returns: '`ChatSummary`',
    notes: 'Starts the agent once Orion is configured. Up to 24 general sessions can be open, plus one for each specialist.',
    signature: 'create({ title?, activate? = true })',
  }),
  chats('close', 'chats:close', {
    params: [chat()],
    returns: '`{ closed, sessionId, activeChatId }`',
    notes: 'Cancels work (bounded, 5 s), saves a recovery checkpoint, quits the agent. Closing the active chat activates the most recently used remaining chat (open ones first); closing the last chat opens a new one.',
  }),
  chats('rename', 'chats:rename', {
    params: [chat(), arg('title')],
    returns: '`ChatSummary`',
    notes: 'Sets a custom title (kept across restarts).',
  }),
  // Done: marks a chat's work complete (true), or brings it back to Chats
  // (false).
  chats('settle', 'chats:settle', {
    params: [chat(), arg('settled', v.boolean(), { default: true })],
    invalid: 'Invalid settle request.',
    returns: '`{ settled, activeChatId }`',
    notes: 'Marks the work Done or, with `false`, brings it back (Undo). Completing the active session opens an empty one with Orion. Rejects for a specialist, while the session is busy or when it has no conversation. Sending a message in a finished session brings it back. When Orion needs room for more work, the oldest finished session closes if it is idle and off screen.',
  }),
  // Whether the chat on screen is in view (false while a page such as Settings or Usage covers
  // it): leaving it may let Orion mark it Done.
  chats('inView', 'chats:in-view', {
    params: [arg('showing', v.boolean())],
    invalid: 'Invalid view state.',
    returns: '`showing`',
    notes: 'Whether the window shows the chat (`true`) or a page over it, such as Settings or Usage (`false`): a boolean, validated in the preload and main. Showing a page leaves the chat, which may let Orion mark it Done (see Done by Orion).',
  }),
  // Delete in the chat's menu, once the user has confirmed: closes the chat and deletes its
  // conversation.
  chats('delete', 'chats:delete', {
    params: [chat()],
    returns: '`{ deleted, activeChatId }`',
    notes: 'Delete in the chat\'s menu, after the renderer has asked the user: closes the chat without saving it and deletes every saved record of its conversation. The active chat is replaced by a new chat first. Rejects for a bot\'s chat or while the chat works; rejects after closing when a record could not be deleted.',
  }),
  chats('activate', 'chats:activate', {
    params: [chat()],
    returns: '`Snapshot`',
    notes: 'Marks the chat shown (clears `done`/unseen) and returns its snapshot.',
  }),
  chats('snapshot', 'chats:snapshot', {
    params: [chat()],
    returns: '`Snapshot`',
    notes: 'Without changing the active chat.',
  }),
  chats('openSession', 'chats:open-session', {
    params: [arg('sessionId'), arg('here', null, { default: false })],
    returns: '`ChatSummary`',
    notes: 'Opens a saved conversation in a new chat, or activates the chat that already has it open. Asked again while that chat is still opening, it resolves (or rejects) with the first call. `here` resumes a session from another workspace in this one (otherwise rejects with `...different workspace...`).',
  }),
  chats('submit', 'chats:submit', {
    params: [chat(), arg('text'), arg('attachmentIds', null, { default: [] }),
      arg('invitees', v.botInvites(MAX_INVITES), { optional: true, message: 'Check the bots mentioned in your message.' })],
    returns: '`undefined`',
    notes: 'Starts a turn or slash command and resolves on acceptance. Watch events for completion. Optional invitees must match the @mentions in a plain message in order. They get the message text and the board for that request only. Plain messages including queued browser notes allow 50,000 characters. Send attachment ids only with messages, `/continue`, `/learn`, `/skills run` or `/author-skill`. A refusal leaves files staged. Rejects when the chat is busy or awaiting an answer, or when `maxWorking` chats are already working.',
  }),
  chats('cancel', 'chats:cancel', {
    params: [chat()],
    returns: '`true`',
    notes: 'Stop button: dismisses that chat\'s prompt and cancels its request only.',
  }),
  // "Show reasoning in replies": true or false; the chat's `reasoning-visible` event follows.
  chats('setReasoning', 'chats:set-reasoning', {
    params: [chat(), arg('visible', v.boolean())],
    invalid: 'Invalid reasoning setting.',
    returns: '`visible`',
    notes: '"Show reasoning in replies": a boolean (validated in the preload and main). The main process owns the flag, which `/thinking` also toggles; the chat\'s `reasoning-visible` event reports it.',
  }),
  // The folder the chat works in. The main process shows the folder dialog; no path is ever sent
  // from here. Both resolve the folder now in use (null: the default workspace).
  chats('pickDirectory', 'chats:pick-directory', {
    params: [chat()],
    returns: 'path or `null`',
    notes: 'Shows a folder dialog in the main process and makes the chosen folder the chat\'s working folder: its relative paths, `run_shell`, approvals\' workspace, and the model\'s `Workspace` use it (`src/workspace.js`). The renderer never supplies a path. Resolves the folder now in use; a cancelled dialog changes nothing. Rejects while the chat works or awaits an answer. The folder is `meta.directory`, is saved with the open-chat list and the conversation, and survives `/new`. Changing it ends the chat\'s shell (and Administrator) session.',
  }),
  chats('clearDirectory', 'chats:clear-directory', {
    params: [chat()],
    returns: '`string | null`',
    notes: 'Back to the bot’s working folder, or the default workspace if it uses Orion’s folder. Same rules as `pickDirectory`.',
  }),
  // Opens the chat's folder (or the default workspace) in the file manager.
  chats('openDirectory', 'chats:open-directory', {
    params: [chat()],
    returns: '`true`',
    notes: 'Opens the chat\'s folder (`meta.directory`), or the default workspace without one, in the file manager. The folder is the chat\'s own; the renderer sends none. Rejects when it no longer exists.',
  }),
  // Selects a file a reply wrote in the file manager. fileId comes from the reply's 'turn-files'
  // event; main resolves the path, never this page.
  chats('revealFile', 'chats:reveal-file', {
    params: [chat(), arg('fileId', v.integer({ min: 1 }))],
    invalid: 'Invalid file.',
    returns: '`true`',
    notes: '"Show in folder" for a file a reply wrote: selects it in the file manager (`shell.showItemInFolder`), never opens it. `fileId` is an id from that chat\'s `turn-files` events; main looks the path up in the chat\'s own record. Rejects any id the chat did not record (`That file is not one this chat recorded.`) and a file that is gone.',
  }),
  // Ends that chat's elevated (Administrator) session.
  chats('closeAdmin', 'chats:close-admin', {
    params: [chat()],
    returns: '`boolean`',
    notes: 'Ends that chat\'s elevated (Administrator) PowerShell session (`true` if one was running). The header\'s "Admin session ×" button.',
  }),
  chats('answer', 'chats:answer', {
    params: [chat(), arg('requestId'), arg('value')],
    returns: '`boolean`',
    notes: '`value`: `null` (dismiss/deny), or a string. Confirm prompts take `\'approve\'`, `\'always\'` (when `allowAlways`), anything else denies. `false` if that prompt is no longer pending.',
  }),
  // Secure credential prompt: { username, password } (strings) or null to cancel. Resolves
  // true/false only; nothing is echoed back.
  chats('answerCredential', 'chats:answer-credential', {
    params: [chat(), arg('requestId'), arg('value', v.credential(), { shape: ['credential'] })],
    invalid: 'Invalid credential answer.',
    returns: '`boolean`',
    notes: 'Answers a `credential` prompt only. `value`: `{ username, password }` (strings, at most 256 / 1024 characters, no other keys) or `null` (cancel). Validated in the preload, in main and in the chat UI; the password stays in the main process (stored with DPAPI) and is never echoed back in any event. `answer()` cannot answer a credential prompt, and this cannot answer any other prompt.',
  }),
  chats('taskState', 'chats:task-state', {
    params: [chat()],
    returns: '`{ taskId, status }`',
    notes: 'For in-flight follow-ups.',
  }),
  chats('updateTask', 'chats:task-update', {
    params: [chat(), arg('taskId'), arg('text')],
    returns: '`boolean`',
    notes: 'A follow-up for the running task (`/update`): text of at most 50,000 characters, no attachments. `true` once it is queued; the chat then gets `follow-up` events (see Events). The agent keeps one unread follow-up per task, so one sent while an earlier one is still unread is combined with it (earlier text, blank line, new text) and neither is lost.',
  }),
  // A side question (/btw), answered in 'side' events while the task runs; dismissSide stops the
  // question whose panel was closed.
  chats('sideQuestion', 'chats:side-question', {
    params: [chat(), arg('text', v.string({ nonBlank: true, max: 4000 }))],
    invalid: 'Type a question of at most 4,000 characters after /btw.',
    returns: '`true`',
    notes: 'A side question (`/btw`): at most 4,000 characters, validated in the preload and main. Works whether or not the chat is working and changes neither its status, its conversation nor its task. The answer arrives as `side` events. A newer question replaces one still being answered.',
  }),
  chats('dismissSide', 'chats:side-dismiss', {
    params: [chat(), arg('id', v.integer())],
    invalid: 'Invalid side question.',
    returns: '`boolean`',
    notes: 'The side answer\'s panel was closed: stops question `id` if it is still being answered (`true` when it was).',
  }),
  chats('attachDialog', 'chats:attach-dialog', {
    params: [chat()],
    returns: '`[{ id, name, kind, size }]`',
    notes: 'Staged per chat, at most 10 per message. Files attached in one call are staged together or not at all: when one cannot be attached (too large, a folder) or they do not all fit, the call rejects and stages nothing.',
  }),
  // Dropped files: only their paths cross into the main process.
  chats('attachFiles', 'chats:attach-paths', {
    params: [chat(), arg('files', null, { prepare: 'filePaths' })],
    joinPrevious: true,
  }),
  chats('attachData', 'chats:attach-data', { params: [chat(), arg('name'), arg('bytes')], joinPrevious: true }),
  chats('removeAttachment', 'chats:remove-attachment', {
    params: [chat(), arg('id')],
    returns: '`boolean`',
    notes: '',
  }),
  // Keep: protect this conversation from automatic pruning (true), or may again (false).
  chats('keep', 'chats:keep', {
    params: [chat(), arg('kept', v.boolean())],
    invalid: 'Invalid keep request.',
    returns: '`ChatSummary`',
    notes: 'Pin (in the chat\'s menu): `true` exempts the chat\'s conversation from the conversation storage limit, `false` lets it go again (clearing every record of it). Saves the idle conversation at once; a running task\'s next checkpoint carries it. Rejects for a chat with no conversation.',
  }),
  chats('resume', 'chats:resume', {
    params: [chat(), arg('sessionId'), arg('here', null, { default: false })],
    returns: '`{ chatId }`',
    notes: 'Resumes into the supplied general session. Specialists retain their own messages. If the saved work belongs to a bot or is already open, activates its owner and returns that id.',
  }),
  chats('usage', 'chats:usage', {
    params: [chat()],
    returns: 'usage view',
    notes: 'That chat\'s session usage plus totals for the last 24 hours, 7, 30 and 90 days.',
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
