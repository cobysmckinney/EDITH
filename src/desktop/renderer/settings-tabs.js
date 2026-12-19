import { searchWords } from './search-view.js';
import { editDistance } from '../../core/edit-distance.js';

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
// accounts, paths or provider credentials. A target names a heading, an
// input or row id, or the configuration key on a row.
const destinations = [
  ['general', 'appearance', 'Appearance', 'theme system dark light mode display'],
  ['general', 'animate-bots', 'Animate bot avatars', 'animations motion movement reduced moving eyes faces working'],
  ['general', 'text-size', 'Text size', 'font zoom bigger larger smaller display'],
  ['general', 'NOTIFY_CHATS', 'Bot notifications', 'notify chats background alerts finishes tasks'],
  ['general', 'window', 'Window and notifications', 'close closing windows mode quit background keep working tasks'],
  ['general', 'KEEP_AWAKE', 'Stay awake while bots work', 'keep sleep computer power screen task'],
  ['general', 'start-at-sign-in', 'Start at sign-in', 'startup launch logins tray autostart background run scheduled tasks when closed'],
  ['general', 'dictation', 'Dictation', 'mic microphone voice typing input speak speech text audio download language stop when i pause filler words recognition remove dictate'],
  ['bots', 'current-bot', 'Selected bot', 'name avatar picture face profile color colour shape customize instructions local computer web browser sign ins folder edit brief daily'],
  ['bots', 'scheduling', 'Scheduled tasks', 'scheduler enabled schedule schedules scheduling recurring pause all stop background runs running reminders'],
  ['bots', 'MAX_WORKING_CHATS', 'Concurrent tasks', 'max working chats parallel simultaneous requests bots limit'],
  ['bots', 'history', 'Messages and History', 'chats sessions'],
  ['bots', 'auto-done-days', 'Move idle work to History', 'idle days auto done automatic chats sessions archive'],
  ['bots', 'model-done', 'Mark work Done', 'model let finished move history automatically'],
  ['bots', 'show-usage', 'Show usage under replies', 'cost display totals bot menu messages'],
  ['bots', 'RECOVERY_ENABLED', 'Save progress automatically', 'recovery enabled saved restore crash restart resume checkpoint work'],
  ['bots', 'instructions', 'Folder instructions', 'agents enabled agents.md guidance project follow edit working'],
  ['safety', '', 'Approval mode', 'confirm tools asks auto autonomous plans first safety permissions default behavior security much'],
  ['models', 'providers', 'AI model and providers', 'add edit api key token model server connect endpoint api url codex claude openai routing load balance balancing across provider key'],
  ['models', 'context-window', 'Context window', 'context window tokens size'],
  ['connections', '', 'Microsoft 365', 'accounts login sign in sign out graph outlook mail calendar organization tenant connection connections cloud only permissions already approved'],
  ['updates', '', 'Updates', 'app new version install check restart upgrade work'],
  ['updates', 'update-channel', 'Release channel', 'stable beta'],
  ['updates', 'update-automatic', 'Automatic updates', 'download install schedule'],
  ['updates', 'release-notes', 'Release notes', 'whats new changes'],
  ['updates', 'tour', 'Tour and feature guide', 'show walkthrough welcome help learn orion'],
  ['model-details', '', 'Message history', 'context window tokens compaction summarize messages fill budget'],
  ['model-details', 'prices', 'Token prices', 'usage and cost estimates price input cached output stream counts mtok per ask'],
  ['subagents', '', 'Subagents', 'delegate delegation helper agent roles profiles tools use'],
  ['web', '', 'Web search', 'provider engine key api url brave tavily searxng duckduckgo address'],
  ['permissions', '', 'Rules', 'permissions allow always block deny shell command approval tool saved'],
  ['system', 'storage', 'Storage', 'local data folder location logs event diagnostics debug packs files downloads outputs reports history size'],
  ['system', 'transfer', 'Move to another computer', 'export import data backup restore transfer migrate include api keys'],
  ['system', 'custom-tools', 'Custom tools', 'personal extensions'],
  ['usage', '', 'Usage', 'totals report tokens cost spending daily limits'],
  ['learning', '', 'Learning', 'learn memory skills auto suggest work mistakes stop'],
];

// Treat common phrases and configuration keys alike. Use the original
// phrase for ranking and accept a single typo only after exact search fails.
const wordsOf = value => typeof value !== 'string' ? [] : searchWords(value.normalize('NFKC').replace(/[’']/g, '').replace(/[^\p{L}\p{N}]+/gu, ' '));
const filler = /^(a|an|and|are|at|after|by|can|change|disable|do|during|enable|for|from|how|i|is|let|make|me|my|of|off|on|orion|set|show|the|this|to|turn|when|where)$/;
const index = destinations.map(item => {
  const [id, , label, aliases] = item;
  const [, section, , group] = settingsTab(id);
  const keywords = wordsOf([label, section, aliases, group === 'advanced' ? group : ''].join(' '));
  return { item, title: label.toLowerCase(), section: section.toLowerCase(), keywords, text: ` ${keywords.join(' ')} ` };
});

export function findSettings(query) {
  const raw = wordsOf(query);
  const words = raw.filter(word => !filler.test(word));
  if (!words.length) return [];
  const matches = fuzzy => index.filter(({ keywords }) => words.every(word =>
    keywords.some(term => term.includes(word) || (fuzzy && word.length >= 5 && editDistance(term, word, 1, { swaps: true }) <= 1))));
  let results = matches(false);
  if (!results.length) results = matches(true);
  const phrase = raw.join(' ');
  const subject = words.join(' ');
  const rank = ({ title, section, keywords, text }) => {
    if (title === phrase) return 0;
    if (title.includes(phrase) || title.includes(subject)) return 1;
    if (section.includes(phrase)) return 2;
    if (text.includes(` ${phrase} `)) return 3;
    return words.every(word => keywords.includes(word)) ? 4 : 5;
  };
  return results.sort((a, b) => rank(a) - rank(b)).map(result => result.item);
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
