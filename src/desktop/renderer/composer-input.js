// What the composer does with text typed while a task is running. Plain text
// is a follow-up for the running task; /stop stops it; /btw asks a side
// question; any other known slash command is refused, since it would
// otherwise reach the task as a follow-up.
export function busyInputAction(value, commands) {
  const word = /^\/[A-Za-z][\w-]*/.exec(value.trim())?.[0]?.toLowerCase();
  if (!word) return 'update';
  if (word === '/stop' && value.trim().toLowerCase() === '/stop') return 'stop';
  if (sideQuestion(value) !== null) return 'side';
  return commands.some(item => item.command.split(' ')[0] === word) ? 'refuse' : 'update';
}

export const BUSY_COMMAND_MESSAGE = 'Only /stop and /btw work while a task is running. Stop it first, or send plain text as a follow-up.';
export const EMPTY_SIDE_QUESTION_MESSAGE = 'Type a question after /btw.';

// The question of a "/btw question" line ('' for a bare /btw), or null when
// the text is not a side question. A side question works with or without a
// running task and is never part of the conversation.
export function sideQuestion(value) {
  const match = /^\/btw(?:\s+([\s\S]*))?$/i.exec(String(value ?? '').trim());
  return match ? (match[1] ?? '').trim() : null;
}

// What a paste into the message box does. Clipboard content that carries
// text is pasted as text, even when a picture of it comes along (cells
// copied from a spreadsheet arrive as text and as an image of them).
//   'text'    leave it to the text box
//   'attach'  only files: attach them
//   'refuse'  only files, while a task runs: a follow-up cannot carry them
// hasFiles: the clipboard carries files; text: its plain text.
export function pasteAction({ hasFiles, text, busy = false }) {
  if (!hasFiles || String(text ?? '').trim()) return 'text';
  return busy ? 'refuse' : 'attach';
}

export const BUSY_ATTACH_MESSAGE = 'Files cannot be added while a task is running. Attach them to your next message, after the task ends.';
// Shown with attachments that were staged before the task started.
export const STAGED_ATTACHMENTS_NOTE = 'Not sent with a follow-up. These stay here for your next message.';

// File copies and rejected sends can finish after a chat switch. A draft
// may already include some of those files when the message box reopens.
export function mergeAttachments(first, second) {
  return [...new Map([...first, ...second].map(file => [file.id, file])).values()];
}

// Whether the message box has something it can send now. While a task runs
// that is text: a follow-up carries no attachments, and the ones already
// staged stay staged for the next message. attachments: how many are staged.
export function canSend({ text, attachments = 0, busy = false, waiting = false }) {
  if (waiting) return false;
  const hasText = Boolean(String(text ?? '').trim());
  return busy ? hasText : hasText || attachments > 0;
}

// The commands that work while a task runs.
const BUSY_COMMANDS = new Set(['/stop', '/btw']);

// Slash commands to suggest for the typed text: only while the first word is
// being typed, and while a task runs only the ones that work then. Commands
// marked desktop: false (the app has a control for them) are not offered.
// A bare "/" lists every command (not their subcommands) in the given order;
// more text lists the commands it starts, then those whose name or
// description contains it.
export function commandSuggestions(text, commands, busy) {
  if (!text.startsWith('/') || /\s/.test(text) || !Array.isArray(commands)) return [];
  const offered = commands.filter(item => typeof item?.command === 'string' && item.desktop !== false && (!busy || BUSY_COMMANDS.has(item.command)));
  if (text === '/') return offered.filter(item => !item.command.includes(' '));
  const typed = text.toLowerCase(), word = typed.slice(1);
  const starts = offered.filter(item => item.command.toLowerCase().startsWith(typed));
  const contains = offered.filter(item => !starts.includes(item) && !item.command.includes(' ')
    && (item.command.toLowerCase().includes(word) || String(item.description ?? '').toLowerCase().includes(word)));
  return [...starts, ...contains];
}

// The highlighted suggestion: `selected` kept inside a list of `count`, which
// can shrink while it is shown (a task starts, the commands change).
export function activeSuggestion(selected, count) {
  return Math.max(0, Math.min(selected, count - 1));
}

// Whether Enter sends the typed text rather than filling in the highlighted
// suggestion: the command is typed in full and needs nothing after it (no
// <required> argument), as "/stop" is.
export function sendsAsTyped(text, suggestion) {
  if (typeof suggestion?.command !== 'string' || text !== suggestion.command) return false;
  return !String(suggestion.usage ?? '').trim().startsWith('<');
}

// The user's own messages in a chat, oldest first, for Up-arrow recall:
// what they typed, without the attachment lines the conversation adds.
const ATTACHMENT_LINES = /(?:\n\n📎 [^\n]*(?:\n📎 [^\n]*)*)$/u;
export function sentMessages(entries) {
  if (!Array.isArray(entries)) return [];
  return entries.filter(entry => entry?.role === 'YOU' || entry?.role === 'HISTORY')
    .map(entry => String(entry.text ?? '').replace(ATTACHMENT_LINES, '').trim()).filter(Boolean);
}

// Up and Down through the sent messages, in an empty box or while a recalled
// one is unchanged. position: the index in `sent` being shown, or null for
// the box's own (empty) text. Returns the next { position, text }, or null
// when the key does not recall (the box holds other text, or nothing to go to).
export function recallStep({ key, text, sent, position }) {
  if (!Array.isArray(sent) || !sent.length) return null;
  const showing = position === null ? '' : sent[position];
  if (text !== showing) return null;
  if (key === 'ArrowUp') {
    const next = position === null ? sent.length - 1 : position - 1;
    return next < 0 ? null : { position: next, text: sent[next] };
  }
  if (key === 'ArrowDown') {
    if (position === null) return null;
    const next = position + 1;
    return next >= sent.length ? { position: null, text: '' } : { position: next, text: sent[next] };
  }
  return null;
}
