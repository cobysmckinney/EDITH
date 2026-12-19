import { filterByWords } from './search-view.js';

// Stable ids for links in approvals, help and saved messages.
// [id, label, icon, group] drives the rail and the compact menu.
export const SETTINGS_TABS = [
  ['general', 'General', 'settings', 'plain'],
  ['bots', 'Bots and tasks', 'bot', 'plain'],
  ['safety', 'Asking and safety', 'shield', 'plain'],
  ['models', 'AI model', 'layers', 'plain'],
  ['connections', 'Accounts', 'link', 'plain'],
  ['updates', 'Updates', 'download', 'plain'],
  ['model-details', 'Model details', 'pulse', 'advanced'],
  ['subagents', 'Subagents', 'agents', 'advanced'],
  ['web', 'Web search', 'globe', 'advanced'],
  ['permissions', 'Rules', 'lock', 'advanced'],
  ['system', 'Tools and folders', 'folder', 'advanced'],
  ['usage', 'Usage', 'chart', 'advanced'],
  ['learning', 'Learning details', 'memory', 'advanced'],
];

// The tab's [id, label, icon, group], or null for an id no tab has.
export function settingsTab(tab) {
  return SETTINGS_TABS.find(([id]) => id === tab) ?? null;
}

// "Settings, AI model" for 'models'. An unknown id is a mistake in the caller.
export function settingsPointer(tab) {
  const found = settingsTab(tab);
  if (!found) throw new Error(`Unknown Settings tab: ${tab}`);
  return `Settings, ${found[1]}`;
}

// Only search static labels and aliases. Never index saved fields, messages,
// accounts, paths or provider credentials. The id points to a section heading.
const destinations = [
  ['general', 'appearance', 'Appearance', 'theme system light dark avatar animate motion eyes text size font zoom display'],
  ['general', 'window', 'Window and notifications', 'notify chats on close sleep awake power start sign in autostart tray background alerts'],
  ['general', 'dictation', 'Dictation', 'mic microphone voice speak speech audio download language pause filler words'],
  ['bots', 'current-bot', 'Selected bot', 'name avatar profile color shape instructions computer browser sign in folder tasks edit'],
  ['bots', 'scheduling', 'Scheduled tasks', 'scheduler enabled schedule scheduling recurring pause all background runs reminder concurrent max working chats parallel'],
  ['bots', 'history', 'Messages and History', 'done idle recovery enabled saved progress restore crash usage cost'],
  ['bots', 'instructions', 'Folder instructions', 'agents enabled agents.md guidance project files'],
  ['safety', '', 'Approval mode', 'confirm tools asks auto plans first safety permissions default'],
  ['models', 'providers', 'AI model and providers', 'add edit key token model server connection endpoint api codex claude openai routing balancing'],
  ['models', 'context-window', 'Context window', 'context window tokens size'],
  ['connections', '', 'Microsoft 365', 'accounts sign in login sign out graph outlook mail calendar organization tenant connection'],
  ['updates', '', 'Updates', 'new version install check restart upgrade'],
  ['updates', 'update-channel', 'Release channel', 'stable beta'],
  ['updates', 'update-automatic', 'Automatic updates', 'download install schedule'],
  ['updates', 'release-notes', 'Release notes', 'what’s new changes'],
  ['updates', 'tour', 'Tour', 'show walkthrough welcome help'],
  ['model-details', '', 'Message history', 'context tokens compaction summarize memory'],
  ['model-details', 'prices', 'Token prices', 'usage cost price input cached output stream usage counts mtok'],
  ['subagents', '', 'Subagents', 'delegate delegation helper agent roles profiles'],
  ['web', '', 'Web search', 'provider key api url brave tavily searxng duckduckgo'],
  ['permissions', '', 'Rules', 'permissions allow always block deny shell command safety tool'],
  ['system', 'storage', 'Storage', 'data folder location logs event debug packs files downloads outputs reports history size'],
  ['system', 'transfer', 'Move to another computer', 'export import data backup restore transfer migrate'],
  ['system', 'custom-tools', 'Custom tools', 'personal extensions'],
  ['usage', '', 'Usage', 'totals report token cost spending daily limits'],
  ['learning', '', 'Learning', 'learn memory skills auto suggest off'],
];

export function findSettings(query) {
  const words = query.toLowerCase().replace(/[_-]+/g, ' ').trim();
  if (!words) return [];
  const matches = filterByWords(destinations, words, ([id, , label, terms]) => [label, terms, settingsTab(id)[1]]);
  // Rank direct destinations above a word in another section's help text.
  const rank = ([id, , label]) => {
    const title = label.toLowerCase();
    if (title === words) return 0;
    if (title.includes(words)) return 1;
    return settingsTab(id)[1].toLowerCase().includes(words) ? 2 : 3;
  };
  return matches.sort((a, b) => rank(a) - rank(b));
}

// The tab arrow keys, Home and End move to from `tab` along the rail (both
// groups, in order, wrapping), or null for a key the rail does not use.
export function tabAfterKey(tab, key) {
  const ids = SETTINGS_TABS.map(([id]) => id);
  if (key === 'Home') return ids[0];
  if (key === 'End') return ids.at(-1);
  const step = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[key];
  if (!step) return null;
  const index = Math.max(0, ids.indexOf(tab));
  return ids[(index + step + ids.length) % ids.length];
}
