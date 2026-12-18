// Settings, AI model and the chat's model picker: the saved model providers,
// load balancing and the provider and model in use. The rules live here,
// apart from Electron, so they can be tested with a fake chat manager;
// main.js only wires handle() to them. The renderer sees names, endpoints
// and models, never keys.
//
// Model, provider, endpoint and tool mode are process-wide: they change only
// while no chat is working, then apply to every chat. Provider switches are
// also allowed during first-run setup.
//
//   chats        the chat manager (src/desktop/chats.js)
//   store        src/providers.js (the saved providers)
//   listModels   src/api.js fetchAvailableModels
//   checkFields  src/provider-check.js checkProviderFields
//   saveConfig   src/config.js saveConfigAsync
//
// Saves go through the stores' *Async writers: waiting for another process's
// lock on providers.json or config never holds up the window (#915).
//   env          process.env (MODEL and the provider values the agent reads)
import * as providerStore from "../providers.js";
import { fetchAvailableModels } from "../api.js";
import { checkProviderFields } from "../provider-check.js";
import { saveConfigAsync as saveConfigFile } from "../config.js";
import { ENVISION_TOKEN_LIMIT, palantirDialect } from "../provider-presets.js";
import { PROVIDER_ID_PATTERN } from "./ids.js";

// contextTokens: the chosen model's context window ('' clears it);
// profile: the model profile chosen for it ('' for the detected one);
// instructionRole: the connection check's finding, "user" when the
// provider refuses system messages ('' when it takes them; #791);
// envisionModels: the model names added to an Envision provider, one per line.
const PROVIDER_FIELDS = new Set(["id", "name", "kind", "dialect", "timeoutSeconds", "apiUrl", "apiKey", "toolMode", "model", "contextTokens", "profile", "instructionRole", "envisionModels"]);
// Fields a save takes that a connection check does not.
const SAVE_ONLY_FIELDS = new Set(["toolMode", "contextTokens", "profile", "instructionRole", "envisionModels"]);
// How long a passed connection check vouches for an Envision model name.
const VERIFIED_MS = 15 * 60_000;

function validateFields(fields, checking = false) {
  if (!fields || typeof fields !== "object" || Array.isArray(fields)) throw new Error("Invalid provider.");
  const foundry = fields.dialect === "envision" || palantirDialect(fields.apiUrl);
  for (const [key, value] of Object.entries(fields)) {
    if (checking && key === "probe" && value === "capabilities" && fields.kind === "api" && fields.dialect === "envision") continue;
    const max = key === "apiKey" && foundry ? ENVISION_TOKEN_LIMIT : 4096;
    if (!PROVIDER_FIELDS.has(key) || (checking && SAVE_ONLY_FIELDS.has(key)) || typeof value !== "string" || value.length > max) {
      throw new Error("Invalid provider.");
    }
  }
}

const checkProviderId = (id) => {
  if (typeof id !== "string" || !PROVIDER_ID_PATTERN.test(id)) throw new Error("Invalid provider.");
};
const checkModelId = (model) => {
  if (typeof model !== "string" || !model.trim() || model.length > 200) throw new Error("Choose a model.");
};

// The checks every process-wide settings change makes (here and main.js):
// assertIdle throws while a chat works (or before setup, unless allowed);
// settingsChat is the chat whose agent applies the change.
export function settingsGuards(chats) {
  return {
    assertIdle({ requireReady = true } = {}) {
      if (requireReady && !chats.configured) throw new Error("Finish setup first.");
      chats.assertNoneWorking();
    },
    settingsChat() {
      const chat = chats.settingsChat();
      if (!chat) throw new Error("Wingman is still starting.");
      return chat;
    },
  };
}

export function createProvidersController({ chats, store = providerStore, listModels = fetchAvailableModels, checkFields = checkProviderFields,
  saveConfig = saveConfigFile, env = process.env }) {
  const { assertIdle, settingsChat } = settingsGuards(chats);
  const view = () => store.providersView();

  // A provider a working chat chose changes (or goes) only once that chat
  // is idle: its next request must not reach another endpoint mid-task.
  function assertNotInUse(id) {
    if (!chats.providersInUse().ids.has(id)) return;
    let name = "This provider";
    try { name = store.findProvider(id).name; } catch { /* an unknown id is refused by the store */ }
    throw new Error(`A chat is working with ${name}. Finish or stop its task before changing or deleting this provider.`);
  }

  // Envision model names that answered a connection check here, by query
  // address: name -> when. Adding one to a provider needs that answer.
  const verified = new Map();
  const verifiedKey = (apiUrl, model) => `${String(apiUrl ?? "").trim()}\n${model}`;
  function noteVerified(fields, result) {
    if (fields.dialect !== "envision" || !result || result.error || result.auth !== "ok" || !fields.model) return;
    verified.set(verifiedKey(fields.apiUrl, fields.model.trim()), Date.now());
  }

  // Each Envision model name a save adds must answer a query: one checked
  // recently is taken, any other is checked now. Names already saved stay.
  async function verifyAddedModels(fields) {
    if (fields.dialect !== "envision" || typeof fields.envisionModels !== "string") return;
    const saved = fields.id ? store.findProvider(fields.id) : null;
    const known = new Set(saved?.dialect === "envision" ? saved.catalog : []);
    for (const name of store.parseEnvisionModels(fields.envisionModels)) {
      const at = verified.get(verifiedKey(fields.apiUrl, name));
      if (known.has(name) || (at && Date.now() - at < VERIFIED_MS)) continue;
      const { toolMode, contextTokens, profile, instructionRole, envisionModels, ...connection } = fields;
      const result = await checkFields({ ...connection, model: name });
      if (result.error || result.auth !== "ok") throw new Error(`${name} was not added: ${result.error || result.message}`);
      noteVerified({ ...connection, model: name }, result);
    }
  }

  async function save(fields) {
    validateFields(fields);
    if (fields.id) checkProviderId(fields.id);
    const { active } = store.providersView();
    if (fields.id) assertNotInUse(fields.id);
    if (fields.id === active) {
      assertIdle({ requireReady: false });
      const previous = store.findProvider(active);
      if (!fields.model?.trim() && ((fields.kind && fields.kind !== (previous.kind || "api")) ||
          (fields.dialect && fields.dialect !== (previous.dialect ?? "openai")))) {
        throw new Error("Choose a model when changing the active provider’s connection type.");
      }
    }
    await verifyAddedModels(fields);
    const saved = await store.saveProviderAsync(fields);
    // Edits to the provider in use (endpoint, key, tool mode) apply at once.
    if (saved.id === active && env.MODEL) {
      settingsChat().agent.useProvider({ ...saved, model: fields.model || env.MODEL });
    }
    // Chats on this provider re-read its tool mode, whether or not it is the
    // default; a chat on a deleted provider falls back to the default.
    chats.afterSettingsChange();
    return store.providersView();
  }

  async function remove(id) { checkProviderId(id); assertNotInUse(id); await store.deleteProviderAsync(id); chats.afterSettingsChange(); return store.providersView(); }
  // One model's context window, from Settings, AI model (#742): a whole number
  // of tokens, or null to clear it. A working chat keeps its budget until its
  // next request.
  async function setWindow(id, model, tokens) {
    checkProviderId(id); checkModelId(model);
    if (tokens !== null && !Number.isSafeInteger(tokens)) throw new Error("Enter the window in tokens.");
    await store.setProviderWindowAsync(id, model.trim(), tokens);
    chats.afterSettingsChange();
    return store.providersView();
  }
  // A provider switched off after a usage limit, back on before the next day.
  async function enable(id) { checkProviderId(id); await store.enableProviderAsync(id); chats.afterSettingsChange(); return store.providersView(); }

  const listProviderModels = async (provider) =>
    (await listModels(null, provider.apiUrl, provider.apiKey, 15000, provider.kind ?? "api", provider.dialect)).filter((value) => typeof value === "string" && value.length <= 200).slice(0, 500);
  // A listed catalog is kept so load balancing knows which providers serve a model.
  async function models(id) {
    checkProviderId(id);
    const provider = store.findProvider(id);
    // The query lists no models: an Envision provider offers its catalog.
    if (provider.dialect === "envision") return [...provider.catalog];
    const listed = await listProviderModels(provider);
    await store.setProviderCatalogAsync(id, listed);
    return listed;
  }

  // Checks a provider's unsaved form fields: does the address answer, is the
  // key accepted, which models are listed, do native tool calls work
  // (src/provider-check.js). The key stays here; a newer check ends an older one.
  let providerCheck = null;
  async function check(fields) {
    validateFields(fields, true);
    if (fields.id) checkProviderId(fields.id);
    providerCheck?.abort(new DOMException("A newer connection check started.", "AbortError"));
    const controller = providerCheck = new AbortController();
    try {
      const result = await checkFields(fields, { signal: controller.signal });
      noteVerified(fields, result);
      return result;
    }
    finally { if (providerCheck === controller) providerCheck = null; }
  }

  // Load balancing: one model across every saved API provider that lists it.
  // Turning it on refreshes each provider's model list.
  async function setBalancing(enabled) {
    if (typeof enabled !== "boolean") throw new Error("Invalid setting.");
    await store.setBalancingAsync(enabled);
    return enabled ? refreshCatalogs() : { view: store.providersView(), failed: [] };
  }
  async function refreshCatalogs() {
    const listed = store.readProviders().providers.filter((provider) => (provider.kind ?? "api") === "api" && provider.apiKey);
    const results = await Promise.allSettled(listed.map(listProviderModels));
    const failed = [];
    for (const [index, result] of results.entries()) {
      if (result.status === "fulfilled") await store.setProviderCatalogAsync(listed[index].id, result.value);
      else failed.push(listed[index].name);
    }
    return { view: store.providersView(), failed };
  }

  // Switches provider and model together, from the chat picker or Settings.
  // With a chat: that chat's provider and model (other chats keep theirs and
  // may keep working), which also becomes the default for new chats, the
  // terminal and scheduled runs (unless a working chat uses the default).
  // Without one (first-run setup): the default.
  async function useModel(id, model, chatId) {
    checkProviderId(id); checkModelId(model);
    const global = chatId === undefined || !chats.configured;
    if (global) assertIdle({ requireReady: false });
    const saved = store.findProvider(id);
    if ((!saved.kind || saved.kind === "api") && !saved.apiKey) throw new Error(`${saved.name} has no saved API key. Add one in Settings, AI model.`);
    if (saved.dialect === "envision") store.offeredEnvisionModel(saved, model.trim());
    if (global) {
      const chosen = await store.activateProviderAsync(id, model.trim());
      settingsChat().agent.useProvider(chosen);
      chats.afterSettingsChange();
      return store.providersView();
    }
    chats.setModel(chatId, { providerId: id, model: model.trim() });
    // Another chat working on the default keeps it until it is idle: the
    // default for new chats is left as it was.
    if (chats.providersInUse({ except: chatId }).usesDefault) { chats.afterSettingsChange(); return store.providersView(); }
    const values = store.providerConfigValues(await store.activateProviderAsync(id, model.trim()));
    await saveConfig(values);
    Object.assign(env, values);
    chats.afterSettingsChange();
    return store.providersView();
  }

  return { view, save, remove, enable, setWindow, models, check, setBalancing, refreshCatalogs, useModel };
}
