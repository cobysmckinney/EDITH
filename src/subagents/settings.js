// Subagent settings from the desktop app: whether Wingman may delegate at all,
// and per subagent (built in or personal) whether it is offered, which model
// it uses and its budget. Kept in ~/.edith/subagents/settings.json, beside
// the personal subagent files; a missing or broken file means the defaults.
//
// Pure data, like profiles.js: the engine applies them when it reloads its
// extensions (src/agent/settings.js), so a change takes effect on the next
// model round without a restart.
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { SUBAGENTS_DIR } from "../constants.js";
import { SUBAGENT_NAME_PATTERN, MAX_SUBAGENT_ROUNDS, MAX_SUBAGENT_TOOL_CALLS } from "./profiles.js";

export const SUBAGENT_SETTINGS_FILE = "settings.json";
const MAX_OVERRIDES = 64;
const MODEL_PATTERN = /^[^\s\x00-\x1f\x7f]{1,120}$/;

export const DEFAULT_SUBAGENT_SETTINGS = Object.freeze({ enabled: true, profiles: Object.freeze({}) });

const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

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
    if (typeof value.model !== "string" || !MODEL_PATTERN.test(value.model.trim())) throw new Error(`The model for ${name} must be a model ID without spaces (at most 120 characters).`);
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

// Returns { settings, warning }. A broken file falls back to the defaults
// with a warning instead of stopping delegation.
export function readSubagentSettings(directory = SUBAGENTS_DIR) {
  let text;
  try { text = readFileSync(subagentSettingsPath(directory), "utf8"); }
  catch (error) {
    if (error.code === "ENOENT") return { settings: DEFAULT_SUBAGENT_SETTINGS, warning: "" };
    return { settings: DEFAULT_SUBAGENT_SETTINGS, warning: `Subagent settings not read: ${error.message}` };
  }
  try { return { settings: normalizeSubagentSettings(JSON.parse(text)), warning: "" }; }
  catch (error) { return { settings: DEFAULT_SUBAGENT_SETTINGS, warning: `Subagent settings ignored (${SUBAGENT_SETTINGS_FILE}): ${error.message}` }; }
}

// Validates, then replaces the file atomically (owner-only).
export function saveSubagentSettings(value, directory = SUBAGENTS_DIR) {
  const settings = normalizeSubagentSettings(value);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const path = subagentSettingsPath(directory);
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(settings, null, 2) + "\n", { encoding: "utf8", mode: 0o600, flag: "wx" });
    renameSync(temporary, path);
  } finally { rmSync(temporary, { force: true }); }
  return settings;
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
