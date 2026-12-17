// Subagent settings from the desktop app: whether Wingman may delegate at all,
// and per subagent (built in or personal) whether it is offered, which model
// it uses and its budget. Kept in ~/.edith/subagents/settings.json, beside
// the personal subagent files; a missing or broken file means the defaults.
//
// Pure data, like profiles.js: the engine applies them when it reloads its
// extensions (src/agent/settings.js), so a change takes effect on the next
// model round without a restart.
import { ENVISION_MODELS } from "../provider-presets.js";
import { join } from "node:path";
import { SUBAGENTS_DIR } from "../constants.js";
import { isRecord as record } from "../is-record.js";
import { defineStore } from "../core/store.js";
import { SUBAGENT_NAME_PATTERN, MAX_SUBAGENT_ROUNDS, MAX_SUBAGENT_TOOL_CALLS } from "./profiles.js";

export const SUBAGENT_SETTINGS_FILE = "settings.json";
const MAX_OVERRIDES = 64;
const MODEL_PATTERN = /^[^\s\x00-\x1f\x7f]{1,120}$/;

export const DEFAULT_SUBAGENT_SETTINGS = Object.freeze({ enabled: true, profiles: Object.freeze({}) });

function wholeNumber(value, field, max) {
  if (value === undefined || value === null) return undefined;
  if (!Number.isInteger(value) || value < 1 || value > max) throw new Error(`${field} must be a whole number from 1 to ${max}.`);
  return value;
}

// One subagent's overrides; only fields that differ from its own defaults
// are kept. model: null means the subagent's own model (or the chat's).
function normalizeOverride(name, value) {
  if (!SUBAGENT_NAME_PATTERN.test(name)) throw new Error(`Invalid subagent name: ${String(name).slice(0, 40)}.`);
  if (!record(value)) throw new Error(`Settings for ${name} must be an object.`);
  const unknown = Object.keys(value).find((key) => !["enabled", "model", "maxRounds", "maxToolCalls"].includes(key));
  if (unknown) throw new Error(`Unknown subagent setting: ${unknown}.`);
  const override = {};
  if (value.enabled !== undefined) {
    if (typeof value.enabled !== "boolean") throw new Error(`enabled for ${name} must be true or false.`);
    if (!value.enabled) override.enabled = false;
  }
  if (value.model !== undefined && value.model !== null && value.model !== "") {
    if (typeof value.model !== "string" || (!ENVISION_MODELS.includes(value.model.trim()) && !MODEL_PATTERN.test(value.model.trim()))) throw new Error(`The model for ${name} must be a model ID without spaces (at most 120 characters).`);
    override.model = value.model.trim();
  }
  const rounds = wholeNumber(value.maxRounds, `Replies for ${name}`, MAX_SUBAGENT_ROUNDS);
  const calls = wholeNumber(value.maxToolCalls, `Tool calls for ${name}`, MAX_SUBAGENT_TOOL_CALLS);
  if (rounds !== undefined) override.maxRounds = rounds;
  if (calls !== undefined) override.maxToolCalls = calls;
  return override;
}

// Validates settings from the renderer or the file. Throws on anything
// unexpected; the result holds only what differs from the defaults.
export function normalizeSubagentSettings(value) {
  if (!record(value)) throw new Error("Invalid subagent settings.");
  const unknown = Object.keys(value).find((key) => !["enabled", "profiles"].includes(key));
  if (unknown) throw new Error(`Unknown subagent setting: ${unknown}.`);
  if (value.enabled !== undefined && typeof value.enabled !== "boolean") throw new Error("enabled must be true or false.");
  const entries = Object.entries(value.profiles ?? {});
  if (!record(value.profiles ?? {}) || entries.length > MAX_OVERRIDES) throw new Error("Invalid subagent settings.");
  const profiles = {};
  for (const [name, override] of entries) {
    const normalized = normalizeOverride(name, override);
    if (Object.keys(normalized).length) profiles[name] = normalized;
  }
  return { enabled: value.enabled !== false, profiles };
}

export function subagentSettingsPath(directory = SUBAGENTS_DIR) {
  return join(directory, SUBAGENT_SETTINGS_FILE);
}

// The file through the store layer (src/core/store.js): one that is not JSON
// (cut short, garbage) is set aside and its last good copy put back. JSON
// with a setting this version does not accept is not damaged: it is kept as
// it is, and read as the defaults with a warning.
const settingsStore = (directory) => defineStore({ name: "subagent-settings", path: subagentSettingsPath(directory), empty: () => null });

// Returns { settings, warning }. A broken file falls back to the defaults
// with a warning instead of stopping delegation.
export function readSubagentSettings(directory = SUBAGENTS_DIR) {
  let saved, incident;
  try { ({ value: saved, incident } = settingsStore(directory).check()); }
  catch (error) { return { settings: DEFAULT_SUBAGENT_SETTINGS, warning: `Subagent settings not read: ${error.message}` }; }
  const kept = incident ? `${SUBAGENT_SETTINGS_FILE} could not be read; it is kept as ${incident.kept ?? "it was"}` : "";
  if (saved === null) return { settings: DEFAULT_SUBAGENT_SETTINGS, warning: kept ? `Subagent settings ignored (${kept}).` : "" };
  try { return { settings: normalizeSubagentSettings(saved), warning: kept ? `Subagent settings restored from their last good copy (${kept}).` : "" }; }
  catch (error) { return { settings: DEFAULT_SUBAGENT_SETTINGS, warning: `Subagent settings ignored (${SUBAGENT_SETTINGS_FILE}): ${error.message}` }; }
}

// Validates, then replaces the file atomically (owner-only), under its lock.
export function saveSubagentSettings(value, directory = SUBAGENTS_DIR) {
  const settings = normalizeSubagentSettings(value);
  settingsStore(directory).replace(settings);
  return settings;
}

// Reads, changes and saves the settings in one step under the file's lock,
// so a change made meanwhile by another process is not lost, without
// holding up the desktop's main process (#915). change gets the saved
// settings (the defaults when there are none, or none this version accepts)
// and returns the settings to save, or undefined to save nothing. Returns
// what was saved, or undefined.
export async function updateSubagentSettingsAsync(change, directory = SUBAGENTS_DIR) {
  return settingsStore(directory).updateAsync((saved) => {
    let current = DEFAULT_SUBAGENT_SETTINGS;
    if (saved !== null) { try { current = normalizeSubagentSettings(saved); } catch { /* read as the defaults, as readSubagentSettings does */ } }
    const next = change(current);
    return next === undefined ? undefined : normalizeSubagentSettings(next);
  });
}

// The profiles Wingman may delegate to: every profile with its overrides
// applied, minus the ones switched off. None when delegation is off.
export function applySubagentSettings(profiles, settings = DEFAULT_SUBAGENT_SETTINGS) {
  if (settings.enabled === false) return [];
  return profiles.flatMap((profile) => {
    const override = settings.profiles?.[profile.name];
    if (!override) return [profile];
    if (override.enabled === false) return [];
    return [{
      ...profile,
      ...(override.model ? { model: override.model } : {}),
      ...(override.maxRounds ? { maxRounds: override.maxRounds } : {}),
      ...(override.maxToolCalls ? { maxToolCalls: override.maxToolCalls } : {}),
    }];
  });
}
