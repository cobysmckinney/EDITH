// First-run setup: choose a model runtime, then ask for whatever connection
// values are not already configured, and save them.
import { isEnvisionAddress, checkEnvisionToken, envisionModel } from "../envision.js";
import { runtimeKind } from "../model-runtimes/common.js";
import { CONFIG_PATH } from "../constants.js";
import { readSavedConfig, saveConfig, normalizeToolMode, normalizeConfigValue, promptConfigValue } from "../config.js";
import { fetchAvailableModels } from "../api.js";
import { sameEndpoint } from "../providers.js";
import { checkProvider } from "../provider-check.js";
import { explainRequestFailure } from "../request-failure.js";
import { keySavedNote } from "../key-store.js";
import { presetConnection, palantirAddress, PALANTIR_HINT, palantirDialect, OFFERED_PRESETS, OTHER_GOOGLE_PRESET, DEFAULT_TOOL_MODE, PLACEHOLDER_KEY, findPreset, presetForProvider, hasResource, presetAddress } from "../provider-presets.js";

const DEFAULT_API_URL = "https://api.openai.com/v1";
// The services offered by name (any other preset id is still accepted).
const SERVICE_NAMES = [...OFFERED_PRESETS, OTHER_GOOGLE_PRESET].join(", ");

// A setup that belongs in Settings (the desktop: the provider form with its
// presets and connection check) ends here; the window then asks for it.
function setupElsewhere() {
  return Object.assign(new Error("Add a model provider in Settings, AI model, to start."), { setupInSettings: true });
}

// The base URL and its service: a service name (openai, google, ...) for
// its URL, or a typed URL. { url, presetId }: presetId is the service named,
// or null for a typed URL.
async function askApiUrl(ui, defaultUrl) {
  for (;;) {
    const answer = (await ui.ask(`API base URL (without /chat/completions), or a service: ${SERVICE_NAMES} [default: ${defaultUrl}]`, false,
      { title: "Orion Setup (1/3)", initial: defaultUrl })).trim() || defaultUrl;
    const preset = findPreset(answer.toLowerCase());
    if (preset?.dialect === "envision") {
      const url = (await ui.ask("Complete Envision query URL including version", false)).trim();
      if (isEnvisionAddress(url)) return { url, presetId: preset.id };
      ui.message("SETUP", "Enter the complete approved Envision query URL, including its version.");
      continue;
    }
    try {
      if (preset?.id === "palantir") return { url: palantirAddress(await ui.ask(PALANTIR_HINT, false)), presetId: preset.id };
      const address = hasResource(preset) ? await askResourceAddress(ui, preset)
        : preset?.customAddress ? (await ui.ask(`${preset.name} base URL (without /models)`, false, { title: "Orion Setup (1/3)" })).trim()
        : preset?.apiUrl ?? answer;
      return { url: normalizeConfigValue("API_URL", address), presetId: preset?.id ?? null };
    } catch (error) { ui.message("SETUP", error.message); }
  }
}

// The service of a typed URL: Envision's query, a preset's address, or the
// dialect it was configured with when it is the configured address.
function typedPreset(url, configuredUrl, configuredDialect) {
  if (isEnvisionAddress(url)) return "envision";
  const dialect = configuredUrl && sameEndpoint(configuredUrl, url)
    ? configuredDialect ?? "openai" : palantirDialect(url) ?? "openai";
  return presetForProvider({ dialect, apiUrl: url });
}

// An Azure service's address holds the resource's name.
async function askResourceAddress(ui, preset) {
  for (;;) {
    const name = (await ui.ask(`${preset.name} resource name (the name in ${preset.apiUrl})`, false, { title: "Orion Setup (1/3)" })).trim();
    const address = presetAddress(preset, name);
    if (address) return address;
    ui.message("SETUP", "A resource name is 2 to 64 letters, digits and hyphens, starting and ending with a letter or digit.");
  }
}

// The tool mode: a configured one is kept; otherwise the connection check
// decides (native when a native tool call gets through), else the default.
async function chooseToolMode(ui, config, configured, check) {
  if (configured) return config.API_DIALECT === "envision" ? "bridge" : normalizeToolMode(configured);
  ui.setState(config.API_DIALECT === "envision" ? "Checking the Envision connection" : "Checking the connection and tool calls", true);
  try {
    const result = await check({ kind: "api", dialect: config.API_DIALECT, apiUrl: config.API_URL, apiKey: config.API_KEY, model: config.MODEL });
    ui.message("SETUP", result.message);
    if (result.toolMode) return result.toolMode;
  } catch (error) {
    ui.activity(`Connection check: ${error.message}`, "warning");
  }
  return findPreset(presetForProvider({ dialect: config.API_DIALECT, apiUrl: config.API_URL }))?.toolMode ?? DEFAULT_TOOL_MODE;
}

async function pickRuntimeKind(ui, saved) {
  const configured = process.env.MODEL_RUNTIME || saved.MODEL_RUNTIME;
  if (configured) return runtimeKind(configured);
  if (saved.API_URL || process.env.API_URL || !ui.pickSetting) return runtimeKind("api");
  const picked = await ui.pickSetting([
    { key: "api", label: "API endpoint and key" },
    { key: "codex", label: "Codex — existing ChatGPT sign-in" },
    { key: "claude", label: "Claude Code — existing sign-in" },
  ]);
  // Dismissing the choice cancels setup, like dismissing any later step;
  // it must not silently continue as an API setup.
  if (picked === null || picked === undefined) throw new Error("Setup cancelled.");
  return runtimeKind(picked || "api");
}

// Offers the listed models when the endpoint can list them; "" otherwise.
async function pickListedModel(ui, { state, notice, url = "", key = "", timeoutMs, kind, dialect }) {
  ui.setState(state, true);
  try {
    const models = await fetchAvailableModels(null, url, key, timeoutMs, kind, dialect);
    if (models && models.length > 0) return await ui.pickModel(models, models.length) || "";
  } catch (error) {
    ui.activity(notice(error), "warning");
  }
  return "";
}

// Local sign-in runtimes (Codex, Claude Code) need only a model ID.
async function setupLocalRuntime(ui, saved, kind) {
  let model = process.env.MODEL?.trim() || saved.MODEL || "";
  if (!model) {
    model = await pickListedModel(ui, { state: "Checking local sign-in and models", notice: (error) => error.message, timeoutMs: 15000, kind });
  }
  if (!model) {
    model = await promptConfigValue(ui, "MODEL", "Model ID (use Codex model IDs or Claude aliases such as sonnet)");
  }
  const values = { MODEL_RUNTIME: kind, MODEL: model, TOOL_MODE: "bridge" }; // local sign-ins always use the bridge
  saveConfig(values);
  Object.assign(process.env, values);
  return values;
}

async function setupApiRuntime(ui, saved, { check }) {
  const config = { MODEL_RUNTIME: "api" };

  const configuredUrl = process.env.API_URL?.trim() || saved.API_URL || "";
  const defaultUrl = configuredUrl || DEFAULT_API_URL;
  const answer = await askApiUrl(ui, defaultUrl);
  config.API_URL = answer.url;
  const preset = findPreset(answer.presetId ?? typedPreset(answer.url, configuredUrl, process.env.API_DIALECT?.trim() || saved.API_DIALECT));
  config.API_DIALECT = presetConnection(preset, answer.url).dialect ?? "openai";
  process.env.API_URL = config.API_URL;

  // A key that is already configured was entered for the configured address.
  // It is used again only for that address; another one asks for its key.
  const keyKept = !configuredUrl || sameEndpoint(configuredUrl, config.API_URL);
  const savedKey = !saved.API_URL || sameEndpoint(saved.API_URL, config.API_URL) ? saved.API_KEY : "";
  if (!keyKept && (process.env.API_KEY?.trim() || saved.API_KEY)) {
    ui.message("SETUP", "This address differs from the configured one, so it needs its own API key. The configured key is not sent to it.");
  }
  const environmentKey = keyKept ? process.env.API_KEY?.trim() || "" : "";
  const keyless = preset?.keyless === true;
  if (preset?.dialect) ui.message("SETUP", preset.keyHint);
  config.API_KEY = environmentKey || (keyKept && savedKey) || await promptConfigValue(ui, "API_KEY",
    keyless ? "API key (this local server needs none: press Enter)" : `API key (masked here; ${keySavedNote()})`, {
      secret: true, askOptions: { title: "Orion Setup (2/3)" }, ...(keyless ? { fallback: PLACEHOLDER_KEY } : { emptyMessage: "API key cannot be empty." }),
    });
  if (config.API_DIALECT === "envision" || palantirDialect(config.API_URL)) checkEnvisionToken(config.API_KEY);
  process.env.API_KEY = config.API_KEY;

  let model = process.env.MODEL?.trim() || saved.MODEL || "";
  if (preset?.defaultModel || preset?.id === "palantir") {
    const initial = (keyKept && model) || preset.defaultModel || "";
    model = await promptConfigValue(ui, "MODEL", "Model RID", {
      askOptions: { title: "Orion Setup (3/3)", initial },
      fallback: initial, emptyMessage: "Enter the full model RID.",
    });
  }
  if (preset?.models && !preset.models.includes(model)) model = "";
  if (!model) {
    model = await pickListedModel(ui, { dialect: config.API_DIALECT, state: "Fetching models for setup", notice: (error) => `Model listing: ${explainRequestFailure(error, { apiUrl: config.API_URL, apiKey: config.API_KEY })}`,
      url: config.API_URL, key: config.API_KEY, timeoutMs: 8000, kind: "api" });
  }
  if (!model) {
    model = await promptConfigValue(ui, "MODEL", "Model identifier (e.g. gpt-4o, claude-3-5-sonnet, gemini-2.5-flash)", {
      askOptions: { title: "Orion Setup (3/3)", initial: saved.MODEL || "" }, emptyMessage: "Model cannot be empty.",
    });
  }
  if (config.API_DIALECT === "envision") envisionModel(model);
  config.MODEL = model;
  process.env.MODEL = model;

  const configuredMode = process.env.TOOL_MODE?.trim() || saved.TOOL_MODE;
  config.TOOL_MODE = await chooseToolMode(ui, config, !keyKept && palantirDialect(config.API_URL) ? "" : configuredMode, check);

  // An environment-supplied key stays in the environment, never on disk.
  const { API_KEY: _key, ...persisted } = config;
  saveConfig(environmentKey ? persisted : config);
  Object.assign(process.env, config);
  ui.activity(`Configuration configured & saved to ${CONFIG_PATH}`);
  return config;
}

//   check: the connection check (src/provider-check.js; tests pass their own).
export async function interactiveSetup(ui, { check = checkProvider } = {}) {
  if (ui.setupInSettings) throw setupElsewhere();
  const saved = readSavedConfig();
  const kind = await pickRuntimeKind(ui, saved);
  return kind === "api" ? setupApiRuntime(ui, saved, { check }) : setupLocalRuntime(ui, saved, kind);
}
