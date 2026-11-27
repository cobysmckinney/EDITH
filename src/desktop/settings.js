import { normalizeConfigValue, readTunables } from '../config.js';
import { SEARCH_PROVIDERS } from '../web.js';
import { readLearningConfig, LEARNING_MODES } from '../learning/state.js';
import { normalizeMaxWorking, HARD_MAX_WORKING } from './chats.js';
import { onCloseSetting, ON_CLOSE_CHOICES } from './close-prompt.js';

const text = value => value === null || value === undefined ? '' : String(value);

// What the renderer may see: values and whether secrets are configured,
// never the secrets themselves.
export function desktopSettingsSnapshot(saved, env, agentsEnabled) {
  const tunables = readTunables(saved).tunables;
  return {
    apiUrl: env.API_URL || saved.API_URL || '',
    model: env.MODEL || saved.MODEL || '',
    toolMode: env.TOOL_MODE || saved.TOOL_MODE || 'bridge',
    keyConfigured: Boolean(env.API_KEY || saved.API_KEY),
    confirmTools: tunables.confirmTools,
    recoveryEnabled: tunables.recoveryEnabled,
    agentsEnabled,
    searchProvider: SEARCH_PROVIDERS.includes(saved.SEARCH_PROVIDER) ? saved.SEARCH_PROVIDER : 'duckduckgo',
    searchKeyConfigured: Boolean(saved.SEARCH_API_KEY),
    searchUrl: saved.SEARCH_URL || '',
    compaction: tunables.compaction,
    contextTokens: text(tunables.contextTokens),
    streamUsage: tunables.streamUsage,
    priceInput: text(tunables.prices.input),
    priceCachedInput: text(tunables.prices.cachedInput),
    priceOutput: text(tunables.prices.output),
    schedulerEnabled: tunables.schedulerEnabled,
    learningMode: readLearningConfig(saved).mode,
    // The desktop window's own behavior (no chat needs to be idle to change these).
    maxWorkingChats: normalizeMaxWorking(saved.MAX_WORKING_CHATS),
    keepAwake: tunables.keepAwake,
    // EDITH_KEEP_AWAKE in the environment wins over the saved value.
    keepAwakeFromEnvironment: env.EDITH_KEEP_AWAKE !== undefined,
    notifyChats: tunables.notifyChats,
    onClose: onCloseSetting(saved),
  };
}

// Settings that apply to the window and the chat list, not to a chat's
// requests: saving them does not wait for chats to be idle.
const WINDOW_KEYS = new Set(['MAX_WORKING_CHATS', 'KEEP_AWAKE', 'NOTIFY_CHATS', 'ON_CLOSE']);
export const changesNeedIdleChats = changes => Object.keys(changes).some(key => !WINDOW_KEYS.has(key));

const BOOLEAN_FIELDS = [['confirmTools', 'CONFIRM_TOOLS'], ['recoveryEnabled', 'RECOVERY_ENABLED'], ['agentsEnabled', 'AGENTS_ENABLED'],
  ['streamUsage', 'STREAM_USAGE'], ['schedulerEnabled', 'SCHEDULER_ENABLED'], ['keepAwake', 'KEEP_AWAKE'], ['notifyChats', 'NOTIFY_CHATS']];
// Optional numbers: an empty string clears the setting back to its default.
const NUMBER_FIELDS = [
  ['contextTokens', 'CONTEXT_TOKENS', /^\d{4,7}$/, 'a whole number of tokens between 4000 and 2000000', value => value >= 4000 && value <= 2_000_000],
  ['priceInput', 'PRICE_INPUT_PER_MTOK', /^\d{1,5}(?:\.\d{1,6})?$/, 'a price in dollars', () => true],
  ['priceCachedInput', 'PRICE_CACHED_INPUT_PER_MTOK', /^\d{1,5}(?:\.\d{1,6})?$/, 'a price in dollars', () => true],
  ['priceOutput', 'PRICE_OUTPUT_PER_MTOK', /^\d{1,5}(?:\.\d{1,6})?$/, 'a price in dollars', () => true],
];
// Endpoint, key and tool mode are saved per provider, not here.
const STRING_FIELDS = ['model', 'searchProvider', 'searchKey', 'searchUrl', 'compaction', 'learningMode', 'onClose',
  ...NUMBER_FIELDS.map(([field]) => field)];
const ALLOWED = new Set([...STRING_FIELDS, ...BOOLEAN_FIELDS.map(([field]) => field), 'maxWorkingChats']);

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
  if (values.model !== undefined) changes.MODEL = normalizeConfigValue('MODEL', values.model);
  if (values.searchProvider !== undefined) {
    if (!SEARCH_PROVIDERS.includes(values.searchProvider)) throw new Error('Choose a supported search provider.');
    changes.SEARCH_PROVIDER = values.searchProvider;
  }
  if (values.searchKey) changes.SEARCH_API_KEY = normalizeConfigValue('SEARCH_API_KEY', values.searchKey);
  if (values.searchUrl !== undefined) changes.SEARCH_URL = values.searchUrl.trim() ? normalizeConfigValue('API_URL', values.searchUrl.trim()) : '';
  if (values.compaction !== undefined) {
    if (!['model', 'deterministic'].includes(values.compaction)) throw new Error('Choose how older messages are summarized.');
    changes.COMPACTION = values.compaction;
  }
  if (values.learningMode !== undefined) {
    if (!LEARNING_MODES.includes(values.learningMode)) throw new Error('Choose how EDITH learns from your work.');
    changes.LEARNING = values.learningMode;
  }
  if (values.onClose !== undefined) {
    if (!ON_CLOSE_CHOICES.includes(values.onClose)) throw new Error('Choose what closing the window does with working chats.');
    changes.ON_CLOSE = values.onClose;
  }
  if (values.maxWorkingChats !== undefined) {
    if (!Number.isInteger(values.maxWorkingChats) || values.maxWorkingChats < 1 || values.maxWorkingChats > HARD_MAX_WORKING) {
      throw new Error(`Chats working at once must be a whole number from 1 to ${HARD_MAX_WORKING}.`);
    }
    changes.MAX_WORKING_CHATS = String(values.maxWorkingChats);
  }
  for (const [field, key, pattern, description, inRange] of NUMBER_FIELDS) {
    if (values[field] === undefined) continue;
    const value = values[field].trim();
    if (value && (!pattern.test(value) || !inRange(Number(value)))) throw new Error(`${key} must be ${description}.`);
    changes[key] = value;
  }
  for (const [field, key] of BOOLEAN_FIELDS) {
    if (values[field] !== undefined) {
      if (typeof values[field] !== 'boolean') throw new Error(`Invalid ${field} value.`);
      changes[key] = values[field] ? '1' : '0';
    }
  }
  return changes;
}
