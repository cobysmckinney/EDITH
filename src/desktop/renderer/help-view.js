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
  const entry = { id: topic.id, title: topic.title, headings: [], section: 'reference' };
  const at = list.findIndex(item => item.id === 'commands');
  return [...list.slice(0, at + 1), entry, ...list.slice(at + 1)];
}

// Help's home (#758, board M10): six "How do I…" cards, the other guides,
// the reference (the commands, the shortcuts, the manual) and, folded away
// at the end, the pages for administrators and developers. Each card is a
// guide (docs/guide/<id>.md); a card whose guide is not in the list is left
// out. A topic without a section (the website demo's) is reference.
export const HELP_CARDS = Object.freeze([
  { id: 'research', icon: 'search', title: 'Ask for research', text: 'Have Wingman read several sources and compare them.' },
  { id: 'use-a-website', icon: 'globe', title: 'Have Wingman use a website', text: 'Watch it work in its browser; take over to sign in.' },
  { id: 'inbox-every-morning', icon: 'bell', title: 'Check my inbox every morning', text: 'Create a bot that sends you a morning report.' },
  { id: 'teach-a-procedure', icon: 'layers', title: 'Teach it a procedure', text: 'Point it at your SOPs with /learn.' },
  { id: 'undo-something', icon: 'undo', title: 'Undo something', text: 'What can be undone, and where to look.' },
  { id: 'what-it-can-see', icon: 'shield', title: 'What it can and cannot see', text: 'Files, the browser, your screen, and what never leaves this computer.' },
].map(card => Object.freeze(card)));

export const sectionOf = topic => (topic?.section === 'guide' || topic?.section === 'admin' ? topic.section : 'reference');

// The home's parts, from the topic list (with the shortcuts topic joined):
// { cards, guides, reference, admin }.
export function helpHome(topics) {
  const list = Array.isArray(topics) ? topics : [];
  const ids = new Set(list.map(topic => topic.id));
  const carded = new Set(HELP_CARDS.map(card => card.id));
  return {
    cards: HELP_CARDS.filter(card => ids.has(card.id)),
    guides: list.filter(topic => sectionOf(topic) === 'guide' && !carded.has(topic.id)),
    reference: list.filter(topic => sectionOf(topic) === 'reference'),
    admin: list.filter(topic => sectionOf(topic) === 'admin'),
  };
}

// The topic list beside an open topic, in groups with their headings.
export const HELP_GROUPS = Object.freeze([
  { section: 'guide', title: 'Guides' },
  { section: 'reference', title: 'Reference' },
  { section: 'admin', title: 'For administrators and developers' },
]);
export function topicGroups(topics) {
  const list = Array.isArray(topics) ? topics : [];
  return HELP_GROUPS.map(group => ({ ...group, topics: list.filter(topic => sectionOf(topic) === group.section) })).filter(group => group.topics.length);
}
