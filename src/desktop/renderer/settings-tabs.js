// Settings' tabs: [id, label, icon]. One tab per area; only the chosen one
// is shown (SettingsPanel.jsx). A pointer to Settings names a tab by its id
// (SettingsLink in ui.jsx), so it always says a tab that exists.
export const SETTINGS_TABS = [
  ['general', 'General', 'settings'],
  ['models', 'Models', 'layers'],
  ['subagents', 'Subagents', 'agents'],
  ['connections', 'Connections', 'link'],
  ['web', 'Web search', 'globe'],
  ['permissions', 'Permissions', 'shield'],
  ['system', 'System', 'folder'],
  ['updates', 'Updates', 'download'],
  ['usage', 'Usage', 'chart'],
];

// "Settings, Models" for 'models'. An unknown id is a mistake in the caller.
export function settingsPointer(tab) {
  const found = SETTINGS_TABS.find(([id]) => id === tab);
  if (!found) throw new Error(`Unknown Settings tab: ${tab}`);
  return `Settings, ${found[1]}`;
}
