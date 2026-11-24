// Saved model providers: API endpoints and local sign-in runtimes, with tool mode
// and recently used models. The active provider is also written to the
// config file (MODEL_RUNTIME, API_URL, API_KEY, MODEL, TOOL_MODE), which the rest of EDITH
// and scheduled runs read, so providers.json only adds the choices.
// Keys stay in the main process; views sent to a UI never include them.
import { readFileSync, writeFileSync, renameSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { PROVIDERS_PATH } from "./constants.js";
import { readSavedConfig, normalizeConfigValue, normalizeToolMode } from "./config.js";

import { runtimeKind } from "./model-runtimes/common.js";

const MAX_PROVIDERS = 20;
const MAX_RECENT_MODELS = 12;
const PROVIDER_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;

function hostName(apiUrl) {
  try { return new URL(apiUrl).hostname; } catch { return "Provider"; }
}

function cleanName(name, apiUrl) {
  const value = typeof name === "string" ? name.replace(/\s+/g, " ").trim().slice(0, 40) : "";
  return value || hostName(apiUrl);
}

function cleanModels(models) {
  if (!Array.isArray(models)) return [];
  const valid = models.filter((model) => typeof model === "string")
    .map((model) => { try { return normalizeConfigValue("MODEL", model.trim()); } catch { return ""; } })
    .filter(Boolean);
  return [...new Set(valid)].slice(0, MAX_RECENT_MODELS);
}

function validProvider(entry) {
  if (!entry || typeof entry !== "object" || typeof entry.id !== "string" || !PROVIDER_ID.test(entry.id)) return null;
  try {
    const kind = runtimeKind(entry.kind ?? 'api');
    if (kind !== 'api') return { id: entry.id, kind, name: cleanName(entry.name || (kind === 'codex' ? 'Codex' : 'Claude Code'), ''),
      apiUrl: '', apiKey: '', toolMode: 'bridge', models: cleanModels(entry.models) };
    const apiUrl = normalizeConfigValue("API_URL", String(entry.apiUrl ?? ""));
    if (!apiUrl) return null;
    return {
      id: entry.id, kind, name: cleanName(entry.name, apiUrl), apiUrl,
      apiKey: typeof entry.apiKey === "string" ? entry.apiKey : "",
      toolMode: normalizeToolMode(entry.toolMode ?? "bridge"), models: cleanModels(entry.models),
    };
  } catch { return null; }
}

// Before any provider is saved, the current config is the one provider.
function providerFromConfig(config) {
  if (config.MODEL_RUNTIME && config.MODEL_RUNTIME !== 'api') return validProvider({ id: 'default', kind: config.MODEL_RUNTIME, models: config.MODEL ? [config.MODEL] : [] });
  if (!config.API_URL) return null;
  return validProvider({ id: "default", name: hostName(config.API_URL), apiUrl: config.API_URL, apiKey: config.API_KEY ?? "",
    toolMode: config.TOOL_MODE ?? "bridge", models: config.MODEL ? [config.MODEL] : [] });
}

export function readProviders(path = PROVIDERS_PATH, config = readSavedConfig()) {
  let stored;
  try { stored = JSON.parse(readFileSync(path, "utf8")); } catch (error) {
    if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
  }
  const providers = Array.isArray(stored?.providers) ? stored.providers.map(validProvider).filter(Boolean).slice(0, MAX_PROVIDERS) : [];
  if (!providers.length) {
    const fallback = providerFromConfig(config);
    return { providers: fallback ? [fallback] : [], active: fallback?.id ?? "" };
  }
  const active = providers.some((provider) => provider.id === stored.active) ? stored.active : providers[0].id;
  return { providers, active };
}

function writeProviders(state, path = PROVIDERS_PATH) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temporary, `${JSON.stringify({ version: 1, ...state }, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  renameSync(temporary, path);
  return state;
}

// What a UI may see: everything except the keys.
export function providersView(state = readProviders(), currentModel = process.env.MODEL || "") {
  return {
    active: state.active, model: currentModel,
    providers: state.providers.map(({ apiKey, ...provider }) => ({ ...provider, keyConfigured: Boolean(apiKey) })),
  };
}

export function findProvider(id, state = readProviders()) {
  const provider = state.providers.find((entry) => entry.id === id);
  if (!provider) throw new Error("That provider is no longer saved.");
  return provider;
}

// Adds a provider, or updates one by id. A blank key keeps the saved key.
export function saveProvider(fields, path = PROVIDERS_PATH) {
  if (!fields || typeof fields !== "object") throw new Error("Invalid provider.");
  const state = readProviders(path);
  const existing = fields.id ? state.providers.find((entry) => entry.id === fields.id) : null;
  if (fields.id && !existing) throw new Error("That provider is no longer saved.");
  if (!existing && state.providers.length >= MAX_PROVIDERS) throw new Error(`At most ${MAX_PROVIDERS} providers can be saved.`);
  const kind = runtimeKind(fields.kind ?? existing?.kind ?? 'api');
  let apiUrl = '', apiKey = '';
  if (kind === 'api') {
    apiUrl = normalizeConfigValue("API_URL", String(fields.apiUrl ?? "").trim());
    apiKey = typeof fields.apiKey === 'string' && fields.apiKey.trim()
      ? normalizeConfigValue('API_KEY', fields.apiKey.trim()) : existing?.apiKey ?? '';
    if (!apiKey) throw new Error("Enter an API key. For a local server that needs none, enter any placeholder.");
  }
  const provider = {
    id: existing?.id ?? `p-${randomUUID().slice(0, 8)}`, kind,
    name: cleanName(fields.name || (kind === 'codex' ? 'Codex' : kind === 'claude' ? 'Claude Code' : ''), apiUrl), apiUrl, apiKey,
    toolMode: kind === 'api' ? normalizeToolMode(fields.toolMode ?? existing?.toolMode ?? 'bridge') : 'bridge',
    models: cleanModels([...(fields.model ? [fields.model] : []), ...(existing?.kind === kind ? existing.models : [])]),
  };
  const providers = existing ? state.providers.map((entry) => entry.id === provider.id ? provider : entry) : [...state.providers, provider];
  writeProviders({ providers, active: state.active || provider.id }, path);
  return provider;
}

export function deleteProvider(id, path = PROVIDERS_PATH) {
  const state = readProviders(path);
  if (id === state.active) throw new Error("Switch to another provider before deleting this one.");
  findProvider(id, state);
  return writeProviders({ providers: state.providers.filter((entry) => entry.id !== id), active: state.active }, path);
}

// Marks a provider active and moves the model to the front of its recent
// list. Returns the provider (with its key) for the caller to apply.
export function activateProvider(id, model, path = PROVIDERS_PATH) {
  const state = readProviders(path);
  const provider = findProvider(id, state);
  const chosen = normalizeConfigValue("MODEL", String(model ?? "").trim());
  if (!chosen) throw new Error("Choose a model.");
  const updated = { ...provider, models: cleanModels([chosen, ...provider.models]) };
  writeProviders({ providers: state.providers.map((entry) => entry.id === id ? updated : entry), active: id }, path);
  return { ...updated, model: chosen };
}

// Keeps the active provider in step when the tool mode or model is changed
// elsewhere (Settings, /tools, /model).
export function updateActiveProvider(changes, path = PROVIDERS_PATH) {
  const state = readProviders(path);
  if (!state.active) return;
  const provider = findProvider(state.active, state);
  const updated = { ...provider,
    ...(changes.toolMode ? { toolMode: normalizeToolMode(changes.toolMode) } : {}),
    ...(changes.model ? { models: cleanModels([changes.model, ...provider.models]) } : {}) };
  writeProviders({ providers: state.providers.map((entry) => entry.id === updated.id ? updated : entry), active: state.active }, path);
}
