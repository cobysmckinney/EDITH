// /config: the settings of ~/.edith/config as the registry knows them
// (src/settings-registry.js). Without an argument it lists the settings that
// are set (in the file or the environment) and every problem with the file;
// `all` lists every setting; `KEY` explains one; `KEY value` checks the
// value and saves it; `KEY default` removes it. Secrets are never shown or
// taken here (they would sit in the chat), and the model connection is set
// with the provider flows.
import { CONFIG_PATH } from "../constants.js";
import { readSavedConfig, saveConfig } from "../config.js";
import {
  SETTINGS, settingDefinition, settingSource, parseSetting, formatSettingValue, describeSettingRange,
  readSettings, nearestSettingKey, validateSettingText, settingDefault, settingEnvNames,
} from "../settings-registry.js";
import { withSearchKeyOwner } from "../search-key.js";

const SCOPE_NOTES = {
  request: "Applies from the next request.",
  window: "The desktop window uses it the next time it needs it.",
  app: "Orion uses it the next time it needs it.",
  provider: "Set with /model, /models or Settings, AI model.",
};

function sourceText(entry, { source, name }) {
  if (source === "environment") return `environment ${name}`;
  if (source === "config") return name === entry.key ? "config file" : `config file, as ${name}`;
  return "default";
}

// A setting's value for this config and environment, with where it is from.
function describeValue(entry, config, env) {
  const origin = settingSource(entry, config, env);
  const warnings = [];
  const value = parseSetting(entry, origin.raw, { config, env, warnings });
  return { origin, value, warnings, text: formatSettingValue(entry, value) };
}

function settingLine(entry, config, env) {
  const { origin, text, warnings } = describeValue(entry, config, env);
  const from = sourceText(entry, origin);
  return `  ${entry.key} = ${text}  (${from}${warnings.length ? "; invalid value, default used" : ""})`;
}

function listSet(config, env) {
  const set = SETTINGS.filter((entry) => settingSource(entry, config, env).source !== "default");
  const { warnings } = readSettings(config, env);
  const lines = [set.length ? `Set in ${CONFIG_PATH} or the environment:` : `Nothing is set in ${CONFIG_PATH}; every setting has its default.`,
    ...set.map((entry) => settingLine(entry, config, env))];
  if (warnings.length) lines.push("", "Problems:", ...warnings.map((warning) => `  ${warning}`));
  lines.push("", "/config all lists every setting; /config <KEY> explains one; /config <KEY> <value> changes it.");
  return lines.join("\n");
}

function listAll(config, env) {
  return [`Every setting (${CONFIG_PATH}):`, ...SETTINGS.map((entry) => settingLine(entry, config, env)),
    "", "/config <KEY> explains one; /config <KEY> <value> changes it."].join("\n");
}

function explain(entry, config, env) {
  const { origin, text, warnings } = describeValue(entry, config, env);
  const defaultText = formatSettingValue(entry, settingDefault(entry, config, env));
  const lines = [`${entry.key}: ${entry.label}`, entry.description,
    `Value: ${text} (${sourceText(entry, origin)}); default ${defaultText}.`,
    `Takes ${describeSettingRange(entry)}.`];
  if (entry.aliases?.length) lines.push(`Older name, still read: ${entry.aliases.join(", ")}.`);
  const [variable] = settingEnvNames(entry);
  if (variable) lines.push(`${origin.source === "environment" ? origin.name : variable} in the environment overrides the saved value${origin.source === "environment" ? " (it does now)" : ""}.`);
  if (warnings.length) lines.push(`Problem: ${warnings.join(" ")}`);
  lines.push(`${SCOPE_NOTES[entry.scope] ?? ""}${entry.field ? " Also in Settings." : ""}`.trim());
  return lines.join("\n");
}

function unknownKey(key) {
  const suggestion = nearestSettingKey(key);
  return `${key} is not an Orion setting${suggestion ? `; did you mean ${suggestion}?` : "."} /config all lists every setting.`;
}

// Saves one setting; returns what /config says. busy: this chat is working.
function change(entry, value, config, env, { busy, onSaved }) {
  if (entry.scope === "provider") return `${entry.key} is part of the model connection. ${SCOPE_NOTES.provider}`;
  if (entry.type === "secret") return `${entry.key} is a secret. Set it in ${entry.changedIn || "Settings"} instead of typing it in a message.`;
  if (busy) return "This chat is working. Change settings once its task has finished.";
  const cleared = /^default$/i.test(value.trim());
  let text;
  try { text = cleared ? "" : validateSettingText(entry, value); } catch (error) { return error.message; }
  // Older names saved for this setting are cleared with it, so the file
  // never says two things.
  const changes = { [entry.key]: text };
  if (cleared) for (const alias of entry.aliases ?? []) if (Object.hasOwn(config, alias)) changes[alias] = "";
  try { saveConfig(withSearchKeyOwner(changes, config)); } catch (error) { return `Not saved: ${error.message}`; }
  const saved = { ...config, ...changes };
  onSaved?.(entry);
  const after = describeValue(entry, saved, env);
  const override = after.origin.source === "environment" ? ` ${after.origin.name} in the environment still overrides it in this process.` : "";
  return `${entry.key} ${cleared ? "is back to its default" : "saved"}: ${after.text}.${override} ${SCOPE_NOTES[entry.scope] ?? ""}`.trim();
}

// The text /config shows for an argument. options: { busy, onSaved(entry),
// config, env } (config and env default to the saved file and the process).
export function configCommandText(argument = "", { busy = false, onSaved, config, env = process.env } = {}) {
  let saved = config;
  if (!saved) {
    try { saved = readSavedConfig(); } catch (error) { return `${CONFIG_PATH} could not be read: ${error.message}`; }
  }
  const trimmed = String(argument).trim();
  if (!trimmed) return listSet(saved, env);
  if (/^all$/i.test(trimmed)) return listAll(saved, env);
  const separator = trimmed.search(/\s/);
  const key = (separator < 0 ? trimmed : trimmed.slice(0, separator)).toUpperCase();
  const value = separator < 0 ? "" : trimmed.slice(separator + 1);
  const entry = settingDefinition(key);
  if (!entry) return unknownKey(key);
  return value ? change(entry, value, saved, env, { busy, onSaved }) : explain(entry, saved, env);
}
