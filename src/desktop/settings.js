import { normalizeConfigValue, normalizeModelId, readTunables } from '../config.js';
import { SETTINGS, readSettings, settingSource, validateSettingText } from '../settings-registry.js';
import { searchKeyConfigured } from '../search-key.js';
import { configWarningList } from './config-warnings.js';

const text = value => value === null || value === undefined ? '' : String(value);

// Another process can hold the config lock. Apply edits in arrival order
// even then, and let the next edit through if the last one was rejected.
export function orderedSettingsWriter(save) {
  let pending = Promise.resolve();
  return values => {
    const write = () => save(values);
    pending = pending.then(write, write);
    return pending;
  };
}

// The settings the desktop shows and saves (src/settings-registry.js, `field`),
// by how a value travels: booleans as true/false, choices and optional
// numbers as text ('' clears an optional number), whole numbers as numbers.
const FIELDS = SETTINGS.filter(entry => entry.field);
const BOOLEAN_FIELDS = FIELDS.filter(entry => entry.type === 'boolean');
const CHOICE_FIELDS = FIELDS.filter(entry => entry.type === 'enum');
const OPTIONAL_NUMBER_FIELDS = FIELDS.filter(entry => (entry.type === 'integer' || entry.type === 'number') && entry.default === null);
const WHOLE_NUMBER_FIELDS = FIELDS.filter(entry => entry.type === 'integer' && entry.default !== null);

// What the renderer may see: values and whether secrets are configured,
// never the secrets themselves.
export function desktopSettingsSnapshot(saved, env, agentsEnabled) {
  const { tunables, warnings } = readTunables(saved);
  const { values } = readSettings(saved, process.env);
  const snapshot = {
    apiUrl: env.API_URL || saved.API_URL || '',
    model: env.MODEL || saved.MODEL || '',
    toolMode: env.TOOL_MODE || saved.TOOL_MODE || 'bridge',
    keyConfigured: Boolean(env.API_KEY || saved.API_KEY),
    // For the provider in use only: a key entered for another one does not count.
    searchKeyConfigured: searchKeyConfigured(saved),
    searchUrl: saved.SEARCH_URL || '',
  };
  for (const entry of [...BOOLEAN_FIELDS, ...CHOICE_FIELDS, ...WHOLE_NUMBER_FIELDS]) snapshot[entry.field] = values[entry.key];
  for (const entry of OPTIONAL_NUMBER_FIELDS) snapshot[entry.field] = text(values[entry.key]);
  // The chat's own reading of AGENTS_ENABLED, and the endpoint-dependent
  // STREAM_USAGE default as this process's requests use it.
  snapshot.agentsEnabled = agentsEnabled;
  snapshot.streamUsage = tunables.streamUsage;
  // ORION_KEEP_AWAKE (or EDITH_KEEP_AWAKE) in the environment wins over
  // the saved value; Settings names the one that is set.
  const keepAwake = settingSource('KEEP_AWAKE', saved, env);
  snapshot.keepAwakeFromEnvironment = keepAwake.source === 'environment';
  snapshot.keepAwakeVariable = snapshot.keepAwakeFromEnvironment ? keepAwake.name : '';
  // Problems in the settings file, which Settings lists (#756).
  snapshot.configWarnings = configWarningList(warnings);
  return snapshot;
}

// Settings that apply to the window and the chat list, not to a chat's
// requests: saving them does not wait for chats to be idle.
const WINDOW_KEYS = new Set(SETTINGS.filter(entry => entry.scope === 'window').map(entry => entry.key));
export const changesNeedIdleChats = changes => Object.keys(changes).some(key => !WINDOW_KEYS.has(key));

// Endpoint, key and tool mode are saved per provider, not here.
const STRING_FIELDS = ['model', 'searchKey', 'searchUrl', ...CHOICE_FIELDS.map(entry => entry.field), ...OPTIONAL_NUMBER_FIELDS.map(entry => entry.field)];
const ALLOWED = new Set([...STRING_FIELDS, ...BOOLEAN_FIELDS.map(entry => entry.field), ...WHOLE_NUMBER_FIELDS.map(entry => entry.field)]);

export function desktopSettingsChanges(values) {
  if (!values || typeof values !== 'object' || Array.isArray(values) ||
      Object.keys(values).some(key => !ALLOWED.has(key))) {
    throw new Error('Invalid settings request.');
  }
  for (const key of STRING_FIELDS) {
    if (values[key] !== undefined && (typeof values[key] !== 'string' || values[key].length > 4096)) {
      throw new Error(`Invalid ${key} value.`);
    }
  }
  const changes = {};
  if (values.model !== undefined) changes.MODEL = normalizeModelId(values.model, process.env.API_DIALECT);
  if (values.searchKey) changes.SEARCH_API_KEY = normalizeConfigValue('SEARCH_API_KEY', values.searchKey);
  if (values.searchUrl !== undefined) changes.SEARCH_URL = values.searchUrl.trim() ? normalizeConfigValue('API_URL', values.searchUrl.trim()) : '';
  for (const entry of CHOICE_FIELDS) {
    if (values[entry.field] === undefined) continue;
    // The exact choice, as the renderer offers it.
    if (!entry.values.includes(values[entry.field])) throw new Error(entry.invalid ?? `Invalid ${entry.field} value.`);
    changes[entry.key] = values[entry.field];
  }
  for (const entry of WHOLE_NUMBER_FIELDS) {
    const value = values[entry.field];
    if (value === undefined) continue;
    if (!Number.isInteger(value)) throw new Error(`${entry.label} must be a whole number from ${entry.min} to ${entry.max}.`);
    changes[entry.key] = validateSettingText(entry, String(value));
  }
  for (const entry of OPTIONAL_NUMBER_FIELDS) {
    if (values[entry.field] !== undefined) changes[entry.key] = validateSettingText(entry, values[entry.field]);
  }
  for (const entry of BOOLEAN_FIELDS) {
    if (values[entry.field] !== undefined) {
      if (typeof values[entry.field] !== 'boolean') throw new Error(`Invalid ${entry.field} value.`);
      changes[entry.key] = values[entry.field] ? '1' : '0';
    }
  }
  return changes;
}
