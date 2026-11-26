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
// hasFiles: the clipboard carries files; text: its plain text.
export function pasteAction({ hasFiles, text }) {
  return hasFiles && !String(text ?? '').trim() ? 'attach' : 'text';
}

// The commands that work while a task runs.
const BUSY_COMMANDS = new Set(['/stop', '/btw']);

// Slash commands to suggest for the typed text: only while the first word is
// being typed, and while a task runs only the ones that work then.
export function commandSuggestions(text, commands, busy, limit = 8) {
  if (!text.startsWith('/') || /\s/.test(text) || !Array.isArray(commands)) return [];
  return commands.filter(item => typeof item?.command === 'string' && item.command.startsWith(text) && (!busy || BUSY_COMMANDS.has(item.command))).slice(0, limit);
}
