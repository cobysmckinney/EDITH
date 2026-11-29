// The Help page's own topic, the keyboard shortcuts, built from the one
// shortcut table (src/desktop/shortcuts.js), and how it joins the topic list
// the main process sends. Pure; unit-tested in Node.
import { SHORTCUTS, shortcutKeys } from '../shortcuts.js';

export const SHORTCUTS_TOPIC_ID = 'shortcuts';
const SHORTCUTS_TITLE = 'Keyboard shortcuts';

export function shortcutsTopic({ mac = false } = {}) {
  const rows = SHORTCUTS.map(shortcut => `| ${shortcutKeys(shortcut.id, { mac })} | ${shortcut.label} |`);
  const markdown = ['Every shortcut works anywhere in the window, also while a page in the browser panel has the keyboard. ' +
    'Each one needs Ctrl' + (mac ? ' (Cmd on this Mac)' : '') + ', and none of them approves or denies a request.',
  '', '| Keys | What it does |', '| --- | --- |', ...rows, '',
  'In the message box: Enter sends, Shift+Enter starts a new line, / lists the commands, and Up in an empty box brings back the message you sent before (Down goes forward again). ' +
  'While you dictate, Enter finishes and Escape throws the recording away.'].join('\n');
  return { id: SHORTCUTS_TOPIC_ID, title: SHORTCUTS_TITLE, markdown };
}

// The list to show: the main process's topics with the shortcuts after the
// commands, when the search (if any) mentions them.
export function withShortcutsTopic(topics, query = '', options) {
  const list = Array.isArray(topics) ? topics.filter(item => item && typeof item.id === 'string' && typeof item.title === 'string') : [];
  const topic = shortcutsTopic(options);
  const needle = String(query ?? '').trim().toLowerCase();
  if (needle && !`${topic.title}\n${topic.markdown}`.toLowerCase().includes(needle)) return list;
  const entry = { id: topic.id, title: topic.title, headings: [] };
  const at = list.findIndex(item => item.id === 'commands');
  return [...list.slice(0, at + 1), entry, ...list.slice(at + 1)];
}
