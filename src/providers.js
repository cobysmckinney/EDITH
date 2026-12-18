// Saved model providers: API endpoints and local sign-in runtimes, with tool mode,
// recently used models and, when the person chose one, a model profile
// (`profile`, src/model-profiles.js; absent: detected from the address). The active provider is also written to the
// config file (MODEL_RUNTIME, API_URL, API_KEY, MODEL, TOOL_MODE), which the rest of Wingman
// and scheduled runs read, so providers.json only adds the choices.
// Keys stay in the main process; views sent to a UI never include them.
import { randomUUID } from "node:crypto";
import { PROVIDERS_PATH } from "./constants.js";
import { defineStore } from "./core/store.js";
import { readSavedConfig, normalizeConfigValue, normalizeModelId, normalizeToolMode } from "./config.js";
import { isRecord } from "./is-record.js";
import { keyStore } from "./key-store.js";
import { apiDialect, checkEnvisionToken, envisionModel, envisionTimeout } from "./envision.js";
import { DEFAULT_TOOL_MODE, palantirDialect, sameAddress, ENVISION_MODELS, ENVISION_ADDED_MODELS, isEnvisionModelName } from "./provider-presets.js";

import { runtimeKind } from "./model-runtimes/common.js";
import { claudeCodeStatus, CLAUDE_CODE_SETUP_URL } from "./model-runtimes/claude-code.js";
import { isProfileId, profileChoices, profileView } from "./model-profiles.js";
import { modelKey, validWindowTokens, MIN_WINDOW_TOKENS, MAX_WINDOW_TOKENS } from "./context-window.js";

const MAX_PROVIDERS = 20;
const MAX_RECENT_MODELS = 12;
// Model lists fetched from each provider, used to find every provider that
// serves the selected model when load balancing is on.
const MAX_CATALOG_MODELS = 500;
const PROVIDER_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;

function hostName(apiUrl) {
  try { return new URL(apiUrl).hostname; } catch { return "Provider"; }
}

// A saved API key is only ever sent to the address it was entered for. Any
// other address needs its key entered again: another scheme, host or port,
// and another path too, because gateways serve different services and
// accounts under one host and a corrected path cannot be told from a move
// to another of them.
export function sameEndpoint(savedUrl, apiUrl) {
  return sameAddress(savedUrl, apiUrl);
}

export function keyNeededMessage(apiUrl) {
  return `The address changed, so enter the API key for ${hostName(apiUrl)}. A saved key is only sent to the address it was saved for.`;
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

// Context windows the user set (or a server stated in an overflow error)
// for this provider's models, in tokens: { [modelId]: tokens }, the newest
// last. At most MAX_WINDOWS are kept: the newest ones, so a window just
// saved is always read back.
const MAX_WINDOWS = 50;
export { validWindowTokens, MIN_WINDOW_TOKENS, MAX_WINDOW_TOKENS };

function cleanWindows(windows) {
  if (!isRecord(windows)) return {};
  const entries = Object.entries(windows)
    .filter(([model, tokens]) => model.length > 0 && model.length <= 200 && (isEnvisionModelName(model) || !/[\s\x00-\x1f\x7f]/.test(model)) && Number.isInteger(validWindowTokens(tokens)))
    .map(([model, tokens]) => [model, validWindowTokens(tokens)])
    .slice(-MAX_WINDOWS);
  return Object.fromEntries(entries);
}

// The windows with one model's set as the newest (null removes it); the
// oldest make room once there are MAX_WINDOWS.
function withWindow(windows, model, tokens) {
  const others = Object.entries(windows).filter(([id]) => id !== model);
  return Object.fromEntries((tokens === null ? others : [...others, [model, tokens]]).slice(-MAX_WINDOWS));
}

function cleanCatalog(models) {
  if (!Array.isArray(models)) return [];
  const valid = models.filter((model) => typeof model === "string" && model.length > 0 && model.length <= 200 && !/[\s\x00-\x1f\x7f]/.test(model));
  return [...new Set(valid)].slice(0, MAX_CATALOG_MODELS);
}

// A provider that hit its usage limit stays off until disabledUntil (the
// next day). An expired or malformed value means it is on.
function disabledFields(entry) {
  const until = typeof entry.disabledUntil === "string" ? Date.parse(entry.disabledUntil) : NaN;
  if (!Number.isFinite(until)) return {};
  const reason = typeof entry.disabledReason === "string" ? entry.disabledReason.replace(/\s+/g, " ").trim().slice(0, 120) : "";
  return { disabledUntil: new Date(until).toISOString(), disabledReason: reason || "Usage limit reached" };
}

export function isProviderDisabled(provider, now = Date.now()) {
  return Boolean(provider?.disabledUntil) && Date.parse(provider.disabledUntil) > now;
}

// The model profile chosen for a provider of this kind, as saved: only a
// choice among several (a sign-in runtime has one), else nothing. Releases
// up to 6.4 ignore the field (#826).
function chosenProfile(profile, kind) {
  return isProfileId(profile) && profileChoices(kind).length > 1 && profileChoices(kind).includes(profile) ? { profile } : {};
}

// How a provider takes Wingman's instructions (#791): "user" when it refuses
// system and developer messages (found by the connection check), else
// nothing. Releases up to 6.4 ignore the field (#826).
function instructionRoleField(role) {
  return role === "user" ? { instructionRole: "user" } : {};
}

// An Envision provider's catalog: the built-in models, then the names added
// to it (each saved only after a query with it answered,
// src/desktop/providers-controller.js).
function envisionCatalog(catalog) {
  const added = (Array.isArray(catalog) ? catalog : []).filter((name) => isEnvisionModelName(name) && !ENVISION_MODELS.includes(name));
  return [...ENVISION_MODELS, ...new Set(added)].slice(0, ENVISION_MODELS.length + ENVISION_ADDED_MODELS);
}

// The names added to an Envision provider, beyond the built-in ones.
export function addedEnvisionModels(provider) {
  return provider?.dialect === "envision" ? provider.catalog.filter((name) => !ENVISION_MODELS.includes(name)) : [];
}

// The dialect is explicit. An older provider with no dialect is OpenAI-compatible.
// The query supplies no model listing or native tool interface: its models
// are its catalog, recent ones first.
function apiFields(entry, apiUrl, models, catalog) {
  const dialect = apiDialect(apiUrl, entry.dialect);
  if (dialect === "envision") {
    const offered = envisionCatalog(catalog);
    const recent = models.filter((id) => offered.includes(id));
    return { dialect, timeoutSeconds: envisionTimeout(entry.timeoutSeconds), toolMode: "bridge",
      models: [...new Set([...recent, ...offered])], catalog: offered };
  }
  return { ...(entry.dialect ? { dialect } : {}), toolMode: normalizeToolMode(entry.toolMode ?? DEFAULT_TOOL_MODE),
    models: cleanModels(models), catalog: cleanCatalog(catalog), ...chosenProfile(entry.profile, "api"), ...instructionRoleField(entry.instructionRole) };
}

function validProvider(entry) {
  if (!entry || typeof entry !== "object" || typeof entry.id !== "string" || !PROVIDER_ID.test(entry.id)) return null;
  try {
    const kind = runtimeKind(entry.kind ?? 'api');
    if (kind !== 'api') return { id: entry.id, kind, name: cleanName(entry.name || (kind === 'codex' ? 'Codex' : 'Claude Code'), ''),
      apiUrl: '', apiKey: '', toolMode: 'bridge', models: cleanModels(entry.models), catalog: [], windows: {}, ...disabledFields(entry) };
    const apiUrl = normalizeConfigValue("API_URL", String(entry.apiUrl ?? ""));
    if (!apiUrl) return null;
    return {
      id: entry.id, kind, name: cleanName(entry.name, apiUrl), apiUrl,
      apiKey: typeof entry.apiKey === "string" ? entry.apiKey : "",
      ...apiFields(entry, apiUrl, Array.isArray(entry.models) ? entry.models : [], entry.catalog), windows: cleanWindows(entry.windows), ...disabledFields(entry),
    };
  } catch { return null; }
}

// Before any provider is saved, the current config is the one provider.
function providerFromConfig(config) {
  if (config.MODEL_RUNTIME && config.MODEL_RUNTIME !== 'api') return validProvider({ id: 'default', kind: config.MODEL_RUNTIME, models: config.MODEL ? [config.MODEL] : [] });
  if (!config.API_URL) return null;
  return validProvider({ id: "default", name: hostName(config.API_URL), dialect: config.API_DIALECT, apiUrl: config.API_URL, apiKey: config.API_KEY ?? "",
    toolMode: config.TOOL_MODE ?? DEFAULT_TOOL_MODE, models: config.MODEL ? [config.MODEL] : [] });
}

// providers.json as stored, or null when there is no such file. A file that
// cannot be read as a provider list is damaged (src/core/store.js): it is
// set aside as it is, keys and all, and its last good copy takes its place.
// It is never read as "no providers" and then written over: the next change
// would have replaced it with the one provider from the config file (#79).
// The parser's own message quotes the file, which holds keys: it goes nowhere.
export function parseProviders(text) {
  const stored = JSON.parse(text);
  if (!isRecord(stored) || (stored.providers !== undefined && !Array.isArray(stored.providers))) throw new Error("Not a provider list.");
  return stored;
}

const providersStore = (path) => defineStore({ name: "providers", path, parse: parseProviders, empty: () => null });

// The file's provider entries: the ones this version shows, and the rest (an
// entry it cannot read, such as a newer version's or a hand edit gone wrong,
// and any past the limit), which every write puts back as they were.
function storedEntries(stored, resolvedIds = null) {
  const shown = [], kept = [];
  const entries = stored?.providers ?? [];
  const ids = new Set(entries.map((entry) => entry?.id));
  for (const entry of entries) {
    const provider = shown.length < MAX_PROVIDERS ? validProvider(entry) : null;
    if (!provider) { kept.push(entry); continue; }
    // A copied entry in a hand-edited file can repeat an id. Keys and
    // edits belong to one entry only. Keep the first (also the active
    // selection) and give each copy a stable unused id until the next save.
    if (shown.some((item) => item.id === provider.id)) {
      for (let i = 2; ; i++) {
        const suffix = `-${i}`;
        const id = provider.id.slice(0, 40 - suffix.length) + suffix;
        if (ids.has(id)) continue;
        provider.id = id;
        ids.add(id);
        break;
      }
    }
    resolvedIds?.set(entry, provider.id);
    shown.push(provider);
  }
  return { shown, kept };
}

// Match each raw entry to the id Settings uses for its key. An export must
// preserve unknown fields and never trigger key migration in the source.
// Entries this version cannot show can keep a key of their own, but must
// never borrow the key of another entry with the same id.
export function providerKeyIds(stored) {
  const ids = new Map();
  const { kept } = storedEntries(stored, ids);
  const taken = new Set(ids.values());
  for (const entry of kept) {
    if (typeof entry?.id !== "string" || taken.has(entry.id)) continue;
    ids.set(entry, entry.id);
    taken.add(entry.id);
  }
  return ids;
}

// Provider keys are kept in the protected store (src/key-store.js) under
// "provider:<id>", each for the address it was saved for.
const keyName = (provider) => `provider:${provider.id}`;
const holdsKey = (provider) => (provider.kind ?? "api") === "api";

// The providers with their keys: a key found in the file is moved to the
// store, a key held only there is read back while the provider's address is
// the one it was saved for. strip: whether the file still has keys the store
// now holds (removed by the next write).
function withStoredKeys(providers) {
  const store = keyStore();
  if (!store.active) return { providers, strip: false };
  const items = providers.filter(holdsKey).map((provider) => ({ name: keyName(provider), fileValue: provider.apiKey, binding: provider.apiUrl }));
  const { values, strip } = store.resolve(items, { sameBinding: sameEndpoint });
  return { providers: providers.map((provider) => holdsKey(provider) ? { ...provider, apiKey: values.get(keyName(provider)) ?? "" } : provider), strip: strip.size > 0 };
}

// The providers as the file gets them, their keys put in the store: a key
// the store took is left out while it keeps no copies for earlier releases.
// The keys of providers that are gone, or no longer use one, are deleted. A
// provider without a key in memory (one the store could not read just now,
// or saved for another address) leaves its stored key alone. `kept`:
// entries this version cannot read, whose ids keep their keys.
function forFile(providers, kept) {
  const store = keyStore();
  if (!store.active) return providers;
  const items = providers.filter((provider) => provider.apiKey || !holdsKey(provider))
    .map((provider) => ({ name: keyName(provider), value: holdsKey(provider) ? provider.apiKey : "", binding: provider.apiUrl }));
  const plain = store.keep(items, { sameBinding: sameEndpoint });
  const ids = new Set([...providers, ...kept].map((entry) => String(entry?.id ?? "")));
  store.prune("provider:", (name) => ids.has(name.slice("provider:".length)));
  return providers.map((provider) => !provider.apiKey || plain.has(keyName(provider)) ? provider : { ...provider, apiKey: "" });
}

// { state, strip } (see withStoredKeys).
function resolvedState(stored, config) {
  const { providers, strip } = withStoredKeys(storedEntries(stored).shown);
  const balance = { enabled: stored?.balance?.enabled === true };
  if (!providers.length) {
    const fallback = providerFromConfig(config);
    return { state: { providers: fallback ? [fallback] : [], active: fallback?.id ?? "", balance }, strip };
  }
  const active = providers.some((provider) => provider.id === stored.active) ? stored.active : providers[0].id;
  return { state: { providers, active, balance }, strip };
}

function providerState(stored, config) {
  return resolvedState(stored, config).state;
}

export function readProviders(path = PROVIDERS_PATH, config = readSavedConfig()) {
  const { state, strip } = resolvedState(providersStore(path).read(), config);
  // Keys this read moved to the protected store leave the file (when it keeps no copies).
  if (strip) {
    try { changeProviders(path, (saved) => saved); } catch { /* moved on a later read */ }
  }
  return state;
}

// The file to save for a state, its keys put in the protected store (see
// forFile). stored: the file as it was read, for the parts this version does
// not use.
function storedProviders(state, stored) {
  const { kept } = storedEntries(stored);
  return { ...stored, version: 1, providers: [...forFile(state.providers, kept), ...kept], active: state.active,
    balance: { enabled: state.balance?.enabled === true } };
}

// Every change reads the file and writes it back while holding the store's
// lock, so two Wingman processes (the desktop, a terminal session, a scheduled
// run) cannot undo each other's change. `change` gets the saved state and
// returns the state to save, or null to leave the file as it is. Returns the
// state saved, or null.
function changeProviders(path, change) {
  const saved = { state: null };
  providersStore(path).update(fileChange(change, saved));
  return saved.state;
}

// changeProviders for the desktop's main process: waiting for another
// process's lock does not hold up the window (src/core/store.js updateAsync).
async function changeProvidersAsync(path, change) {
  const saved = { state: null };
  await providersStore(path).updateAsync(fileChange(change, saved));
  return saved.state;
}

// The store change for a state change; saved.state gets the state saved.
function fileChange(change, saved) {
  return (stored) => {
    const next = change(providerState(stored, readSavedConfig()));
    if (!next) return undefined;
    saved.state = next;
    return storedProviders(next, stored);
  };
}

function replaceProvider(state, updated) {
  return { ...state, providers: state.providers.map((entry) => entry.id === updated.id ? updated : entry) };
}

// The models a provider lists as recent: for Envision, only ones its catalog offers.
function recentModels(provider, models) {
  return provider.dialect === "envision" ? [...new Set(models.filter((id) => provider.catalog.includes(id)))] : cleanModels(models);
}

// An Envision model the provider offers, or an error saying how to add it.
export function offeredEnvisionModel(provider, model) {
  envisionModel(model);
  if (!provider.catalog.includes(model)) throw new Error(`${provider.name} does not offer ${model}. Add it to the provider in Settings, AI model.`);
  return model;
}

// This provider's own ID for the model, or null when it does not list it.
export function matchModel(provider, model) {
  if (provider.dialect === "envision") return provider.catalog.includes(model) ? model : null;
  const offered = [...provider.models, ...(provider.catalog ?? [])];
  if (offered.includes(model)) return model;
  const key = modelKey(model);
  return key ? offered.find((id) => modelKey(id) === key) ?? null : null;
}

// Every saved API provider that can serve the selected model, the active one
// first, skipping providers switched off by a usage limit. Other providers
// qualify only with the active tool mode, since the conversation is
// formatted for that mode. Routes carry keys: main process only.
//   - Balancing on: the routes when at least two qualify, else none.
//   - The active provider switched off: the other providers that serve the
//     model (even one, balancing on or off), so work continues elsewhere.
//   - Otherwise none: requests use the configured endpoint.
export function balanceRoutes(state, { model, toolMode, kind = "api", now = Date.now() } = {}) {
  const active = state.providers.find((provider) => provider.id === state.active);
  if (!active || !model) return [];
  const activeOff = isProviderDisabled(active, now);
  if (!activeOff && (!state.balance?.enabled || (kind || "api") !== "api" || (active.kind ?? "api") !== "api")) return [];
  const routes = [];
  for (const provider of [active, ...state.providers.filter((entry) => entry !== active)]) {
    if (isProviderDisabled(provider, now) || (provider.kind ?? "api") !== "api" || !provider.apiKey) continue;
    if ((provider.dialect ?? "openai") !== (active.dialect ?? "openai")) continue;
    if (provider.dialect === "envision" && !provider.catalog.includes(model)) continue;
    if (provider !== active && provider.toolMode !== toolMode) continue;
    const id = provider === active ? model : matchModel(provider, model);
    if (id) routes.push({ ...providerTransport(provider), id: provider.id, name: provider.name, apiUrl: provider.apiUrl, apiKey: provider.apiKey, model: id });
  }
  if (activeOff) return routes;
  return routes.length > 1 ? routes : [];
}

// What a request to the provider needs besides its address, key and model:
// its dialect when it is not OpenAI's, and Envision's own timeout.
export function providerTransport(provider) {
  if (provider?.dialect === "envision") return { dialect: "envision", timeoutSeconds: provider.timeoutSeconds };
  return provider?.dialect === "google" ? { dialect: "google" } : {};
}

// What a UI may see: everything except the keys and full model catalogs.
export function providersView(state = readProviders(), currentModel = process.env.MODEL || "") {
  const routes = balanceRoutes(state, { model: currentModel, toolMode: normalizeToolMode(process.env.TOOL_MODE || "bridge"),
    kind: process.env.MODEL_RUNTIME || "api" });
  const activeProvider = state.providers.find((provider) => provider.id === state.active);
  return {
    active: state.active, model: currentModel,
    // The active provider is off for the day; requests go to these instead.
    activeDisabled: isProviderDisabled(activeProvider),
    balance: { enabled: state.balance?.enabled === true, providers: routes.map(({ id, name, model }) => ({ id, name, model })) },
    providers: state.providers.map(({ apiKey, catalog, ...provider }) => ({ ...provider, keyConfigured: Boolean(apiKey), catalogSize: catalog?.length ?? 0,
      modelCount: offeredModelCount(provider, catalog), modelProfile: profileView(provider),
      ...(provider.dialect === "envision" ? { addedModels: addedEnvisionModels({ ...provider, catalog }) } : {}) })),
    claudeCode: claudeCodeView(),
  };
}

// Whether the user's own Claude Code is installed (#811), for Settings,
// Models: Wingman does not bundle it.
function claudeCodeView(status = claudeCodeStatus()) {
  return { installed: status.installed, path: status.path, problem: status.problem, setupUrl: CLAUDE_CODE_SETUP_URL };
}

// How many models a provider offers in all (the ones used and its listed
// catalog), or null while its catalog has never been listed.
function offeredModelCount(provider, catalog) {
  return catalog?.length ? new Set([...provider.models, ...catalog]).size : null;
}

export function findProvider(id, state = readProviders()) {
  const provider = state.providers.find((entry) => entry.id === id);
  if (!provider) throw new Error("That provider is no longer saved.");
  return provider;
}

// The provider an edit describes: a new one, or a saved one with its changes.
function editedProvider(fields, state) {
  const existing = fields.id ? state.providers.find((entry) => entry.id === fields.id) : null;
  if (fields.id && !existing) throw new Error("That provider is no longer saved.");
  if (!existing && state.providers.length >= MAX_PROVIDERS) throw new Error(`At most ${MAX_PROVIDERS} providers can be saved.`);
  const kind = runtimeKind(fields.kind ?? existing?.kind ?? 'api');
  let apiUrl = '', apiKey = '';
  const dialect = kind === 'api' ? fields.dialect ?? existing?.dialect : undefined;
  if (kind === 'api') {
    const address = String(fields.apiUrl ?? "").trim();
    apiDialect(address, dialect);
    apiUrl = normalizeConfigValue("API_URL", address);
    const entered = typeof fields.apiKey === 'string' ? fields.apiKey.trim() : '';
    const kept = existing && sameEndpoint(existing.apiUrl, apiUrl) ? existing.apiKey : '';
    apiKey = entered ? normalizeConfigValue('API_KEY', entered) : kept;
    if (palantirDialect(apiUrl)) checkEnvisionToken(apiKey);
    if (dialect === "envision") {
      checkEnvisionToken(apiKey);
      if (fields.model !== undefined) envisionModel(fields.model.trim());
    }
    if (!apiKey) throw new Error(existing?.apiKey ? keyNeededMessage(apiUrl) : "Enter an API key. For a local server that needs none, enter any placeholder.");
  }
  const recent = existing?.kind === kind && (existing.dialect ?? "openai") === (dialect ?? "openai") ? existing.models : [];
  const models = fields.model ? [fields.model, ...recent] : recent;
  const settings = kind === "api" ? apiFields({
    dialect, timeoutSeconds: fields.timeoutSeconds ?? existing?.timeoutSeconds, toolMode: fields.toolMode ?? existing?.toolMode,
    ...editedProfile(fields, existing, kind), ...editedInstructionRole(fields, existing, kind, apiUrl),
  }, apiUrl, models, editedCatalog(fields, existing, apiUrl, dialect)) : { models: cleanModels(models), catalog: [], toolMode: "bridge" };
  if (settings.dialect === "envision" && fields.model && !settings.catalog.includes(fields.model.trim())) {
    throw new Error(`Add ${fields.model.trim()} to this provider's models before choosing it.`);
  }
  return {
    id: existing?.id ?? `p-${randomUUID().slice(0, 8)}`, kind,
    name: cleanName(fields.name || (kind === 'codex' ? 'Codex' : kind === 'claude' ? 'Claude Code' : ''), apiUrl), apiUrl, apiKey,
    ...settings, windows: editedWindows(fields, existing, kind, apiUrl),
    // A usage limit belongs to the account: a new endpoint or key clears it.
    ...(existing?.kind === kind && existing.apiUrl === apiUrl && existing.apiKey === apiKey ? disabledFields(existing) : {}),
  };
}

// The catalog a saved edit keeps: the one listed for the same endpoint. For
// Envision, envisionModels (one name per line) replaces the added names;
// the caller checked that each new one answers a query
// (src/desktop/providers-controller.js).
function editedCatalog(fields, existing, apiUrl, dialect) {
  const kept = existing?.apiUrl === apiUrl && (existing.dialect ?? "openai") === (dialect ?? "openai") ? existing.catalog : [];
  if (dialect !== "envision" || typeof fields.envisionModels !== "string") return kept;
  const added = parseEnvisionModels(fields.envisionModels);
  return [...ENVISION_MODELS, ...added];
}

// The added Envision model names a form sent, one per line.
export function parseEnvisionModels(text) {
  const names = [...new Set(String(text ?? "").split("\n").map((name) => name.trim()).filter(Boolean))]
    .filter((name) => !ENVISION_MODELS.includes(name));
  for (const name of names) envisionModel(name);
  if (names.length > ENVISION_ADDED_MODELS) throw new Error(`Add at most ${ENVISION_ADDED_MODELS} Envision models.`);
  return names;
}

// The model profile a saved edit keeps: the form's choice when it sent one
// ("" for the detected profile), else the saved one while the kind stays.
function editedProfile(fields, existing, kind) {
  if (typeof fields.profile !== "string") return existing?.kind === kind ? chosenProfile(existing.profile, kind) : {};
  const value = fields.profile.trim();
  if (value && !profileChoices(kind).includes(value)) throw new Error("Choose a model profile this kind of provider can use.");
  return chosenProfile(value, kind);
}

// How a saved edit says the provider takes instructions: the connection
// check's finding when the form sent one ("" when it took a system
// message), else the saved one while the address stays.
function editedInstructionRole(fields, existing, kind, apiUrl) {
  if (kind !== "api") return {};
  if (typeof fields.instructionRole === "string") return instructionRoleField(fields.instructionRole);
  return existing?.kind === kind && sameEndpoint(existing.apiUrl, apiUrl) ? instructionRoleField(existing.instructionRole) : {};
}

// The windows a saved edit keeps: the server's (same address), with the
// edited model's window set or cleared when the form sent contextTokens.
function editedWindows(fields, existing, kind, apiUrl) {
  if (kind !== "api") return {};
  const windows = existing?.kind === kind && sameEndpoint(existing.apiUrl, apiUrl) ? { ...existing.windows } : {};
  if (typeof fields.contextTokens !== "string") return windows;
  const model = String(fields.model ?? "").trim() || existing?.models[0] || "";
  if (!model) return windows;
  if (!fields.contextTokens.trim()) return withWindow(windows, model, null);
  const tokens = validWindowTokens(fields.contextTokens);
  if (!tokens) throw new Error(`Enter the context window in tokens, between ${MIN_WINDOW_TOKENS.toLocaleString("en-US")} and ${MAX_WINDOW_TOKENS.toLocaleString("en-US")}, or leave it blank.`);
  return cleanWindows(withWindow(windows, model, tokens));
}

// Adds a provider, or updates one by id. A blank key keeps the saved key
// while the address stays the same (sameEndpoint); a changed address needs
// its key, so a saved key never goes to a host it was not entered for.
export function saveProvider(fields, path = PROVIDERS_PATH) {
  return runEdit(path, providerSave(fields));
}

// The *Async writers are for the desktop's main process: waiting for another
// process's lock on the file never holds up the window (#915).
export async function saveProviderAsync(fields, path = PROVIDERS_PATH) {
  return runEditAsync(path, providerSave(fields));
}

// An edit: { apply, result }. apply is changeProviders's change; result(saved)
// is what the writer returns once it ran (saved: the state saved, or null).
function runEdit(path, edit) {
  return edit.result(changeProviders(path, edit.apply));
}

async function runEditAsync(path, edit) {
  return edit.result(await changeProvidersAsync(path, edit.apply));
}

function providerSave(fields) {
  if (!fields || typeof fields !== "object") throw new Error("Invalid provider.");
  let provider;
  return {
    apply: (state) => {
      provider = editedProvider(fields, state);
      const saved = state.providers.some((entry) => entry.id === provider.id);
      const next = saved ? replaceProvider(state, provider) : { ...state, providers: [...state.providers, provider] };
      return { ...next, active: state.active || provider.id };
    },
    result: () => provider,
  };
}

export function deleteProvider(id, path = PROVIDERS_PATH) {
  return runEdit(path, providerDelete(id));
}

export async function deleteProviderAsync(id, path = PROVIDERS_PATH) {
  return runEditAsync(path, providerDelete(id));
}

function providerDelete(id) {
  return {
    apply: (state) => {
      if (id === state.active) throw new Error("Switch to another provider before deleting this one.");
      findProvider(id, state);
      return { ...state, providers: state.providers.filter((entry) => entry.id !== id) };
    },
    result: (saved) => saved,
  };
}

// Marks a provider active and moves the model to the front of its recent
// list. Returns the provider (with its key) for the caller to apply.
export function activateProvider(id, model, path = PROVIDERS_PATH) {
  return runEdit(path, providerActivation(id, model));
}

export async function activateProviderAsync(id, model, path = PROVIDERS_PATH) {
  return runEditAsync(path, providerActivation(id, model));
}

function providerActivation(id, model) {
  let updated, chosen;
  return {
    apply: (state) => {
      const provider = findProvider(id, state);
      chosen = normalizeModelId(String(model ?? "").trim(), provider.dialect);
      if (provider.dialect === "envision") offeredEnvisionModel(provider, chosen);
      if (!chosen) throw new Error("Choose a model.");
      updated = { ...provider, models: recentModels(provider, [chosen, ...provider.models]) };
      return { ...replaceProvider(state, updated), active: id };
    },
    result: () => ({ ...updated, model: chosen }),
  };
}

// Keeps the active provider in step when the tool mode or model is changed
// elsewhere (Settings, /tools, /model).
export function updateActiveProvider(changes, path = PROVIDERS_PATH, id = null) {
  changeProviders(path, (state) => {
    const target = id ?? state.active;
    if (!target) return null;
    const provider = findProvider(target, state);
    if (provider.dialect === "envision") {
      if (changes.model) offeredEnvisionModel(provider, changes.model);
      if (changes.toolMode && normalizeToolMode(changes.toolMode) !== "bridge") throw new Error("Envision uses the text bridge.");
    }
    return replaceProvider(state, { ...provider,
      ...(changes.toolMode && (provider.kind ?? "api") === "api" ? { toolMode: normalizeToolMode(changes.toolMode) } : {}),
      ...(changes.model ? { models: recentModels(provider, [changes.model, ...provider.models]) } : {}) });
  });
}

// The config values (~/.edith/config) that make a provider and model the
// default: what new chats, the terminal and scheduled runs use.
export function providerConfigValues({ kind = "api", apiUrl, apiKey, model, toolMode, dialect }) {
  runtimeKind(kind);
  const transport = kind === "api" ? apiDialect(apiUrl, dialect) : "openai";
  if (transport === "envision") {
    envisionModel(model);
    checkEnvisionToken(apiKey);
    toolMode = "bridge";
  }
  return {
    MODEL_RUNTIME: kind, API_DIALECT: transport,
    ...(kind === "api" ? { API_URL: normalizeConfigValue("API_URL", apiUrl), API_KEY: normalizeConfigValue("API_KEY", apiKey) } : { API_URL: "", API_KEY: "" }),
    MODEL: normalizeModelId(model, transport), TOOL_MODE: kind === "api" ? normalizeToolMode(toolMode) : "bridge",
  };
}

// The tool mode requests to a provider use (local sign-ins: the text bridge).
export function providerToolMode(provider) {
  return provider?.dialect !== "envision" && (provider?.kind ?? "api") === "api" ? normalizeToolMode(provider?.toolMode ?? "bridge") : "bridge";
}

// Remembers the models a provider listed, for matching when balancing.
const withCatalog = (models) => (provider) => (provider.kind ?? "api") === "api" ? { ...provider, catalog: provider.dialect === "envision" ? provider.catalog : cleanCatalog(models) } : provider;

export function setProviderCatalog(id, models, path = PROVIDERS_PATH) {
  return updateProvider(id, withCatalog(models), path);
}

// setProviderCatalog for the desktop's main process, which saves catalogs
// after listing models over the network: it never waits on another
// process's lock with the window held up.
export async function setProviderCatalogAsync(id, models, path = PROVIDERS_PATH) {
  const edit = providerEdit(id, withCatalog(models));
  await changeProvidersAsync(path, edit.apply);
  return edit.updated;
}

// Saves one provider as `change` returns it; the same object leaves the file alone.
function updateProvider(id, change, path) {
  const edit = providerEdit(id, change);
  changeProviders(path, edit.apply);
  return edit.updated;
}

function providerEdit(id, change) {
  const edit = {
    updated: undefined,
    apply: (state) => {
      const provider = findProvider(id, state);
      edit.updated = change(provider);
      return edit.updated === provider ? null : replaceProvider(state, edit.updated);
    },
  };
  return edit;
}

// The window saved for one of a provider's models, or null.
export function providerWindow(provider, model) {
  const windows = provider?.windows ?? {};
  if (!model) return null;
  if (Number.isInteger(windows[model])) return windows[model];
  const key = modelKey(model);
  const match = Object.keys(windows).find((id) => modelKey(id) === key);
  return match ? windows[match] : null;
}

// The provider an endpoint of a request belongs to: by id, else the active
// provider or another one at the same address.
export function endpointProvider(state, endpoint) {
  return endpointProviders(state, endpoint)[0] ?? null;
}

// Every provider an endpoint may belong to, the likeliest first.
function endpointProviders(state, endpoint) {
  const providers = state?.providers ?? [];
  if (endpoint?.id) return providers.filter((provider) => provider.id === endpoint.id);
  // No active provider when none is saved (the endpoint came from the environment).
  const at = (provider) => Boolean(provider) && (provider.kind ?? "api") === "api" && sameEndpoint(provider.apiUrl, endpoint?.apiUrl);
  const active = providers.find((provider) => provider.id === state?.active);
  return [...(at(active) ? [active] : []), ...providers.filter((provider) => provider !== active && at(provider))];
}

// The smallest saved window of the endpoints' models, or null when any of
// them has none (a balanced request may go to any of them). An endpoint
// known only by its address takes the window any provider there saved.
export function configuredWindow(state, endpoints) {
  if (!endpoints?.length) return null;
  let smallest = null;
  for (const endpoint of endpoints) {
    const tokens = endpointProviders(state, endpoint).map((provider) => providerWindow(provider, endpoint.model)).find(Boolean) ?? null;
    if (!tokens) return null;
    smallest = smallest === null ? tokens : Math.min(smallest, tokens);
  }
  return smallest;
}

// Saves the window of one of a provider's models; null clears it.
export function setProviderWindow(id, model, tokens, path = PROVIDERS_PATH) {
  return updateProvider(id, windowChange(model, tokens), path);
}

// setProviderWindow for the desktop's main process (Settings, AI model).
export async function setProviderWindowAsync(id, model, tokens, path = PROVIDERS_PATH) {
  const edit = providerEdit(id, windowChange(model, tokens));
  await changeProvidersAsync(path, edit.apply);
  return edit.updated;
}

// The change that saves (or with null, clears) one model's window; checked
// before anything is read.
function windowChange(model, tokens) {
  const value = tokens === null ? null : validWindowTokens(tokens);
  if (tokens !== null && !value) throw new Error(`A context window is between ${MIN_WINDOW_TOKENS.toLocaleString("en-US")} and ${MAX_WINDOW_TOKENS.toLocaleString("en-US")} tokens.`);
  const typed = String(model ?? "").trim();
  const modelId = isEnvisionModelName(typed) ? typed : normalizeConfigValue("MODEL", typed);
  return (provider) => {
    if ((provider.kind ?? "api") !== "api") throw new Error("A local sign-in runtime keeps its own context window.");
    return { ...provider, windows: withWindow(provider.windows, normalizeModelId(modelId, provider.dialect), value) };
  };
}

// Switches a provider off until `until` (a Date) after a usage limit.
export function disableProvider(id, until, reason = "Usage limit reached", path = PROVIDERS_PATH) {
  return updateProvider(id, (provider) => ({ ...provider, ...disabledFields({ disabledUntil: until.toISOString(), disabledReason: reason }) }), path);
}

const withoutDisabled = ({ disabledUntil, disabledReason, ...provider }) => provider;

export function enableProvider(id, path = PROVIDERS_PATH) {
  return updateProvider(id, withoutDisabled, path);
}

export async function enableProviderAsync(id, path = PROVIDERS_PATH) {
  const edit = providerEdit(id, withoutDisabled);
  await changeProvidersAsync(path, edit.apply);
  return edit.updated;
}

export function setBalancing(enabled, path = PROVIDERS_PATH) {
  return changeProviders(path, balancingChange(enabled));
}

export async function setBalancingAsync(enabled, path = PROVIDERS_PATH) {
  return changeProvidersAsync(path, balancingChange(enabled));
}

const balancingChange = (enabled) => (state) => {
  if (!state.providers.length) throw new Error("Add a provider first.");
  return { ...state, balance: { enabled: enabled === true } };
};
