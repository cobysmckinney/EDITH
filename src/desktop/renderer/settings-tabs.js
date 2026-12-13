// Settings' tabs (board M6, #756): [id, label, icon, group]. Five plain tabs
// for everyday choices, then Advanced under a divider. Only the chosen tab
// is shown (SettingsPanel.jsx). A pointer to Settings names a tab by its id
// (SettingsLink in ui.jsx), so it always says a tab that exists.
//
// The ids are kept from before the regroup (a link in an approval, a doc or
// an older message names one): 'models' is AI model, 'connections' Accounts,
// 'permissions' Rules and 'system' Tools and folders. New tabs got new ids.
export const SETTINGS_TABS = [
  ['general', 'General', 'settings', 'plain'],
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
