// First-run setup: choose a model runtime, then ask for whatever connection
// values are not already configured, and save them.
import { runtimeKind } from "../model-runtimes/common.js";
import { CONFIG_PATH } from "../constants.js";
import { readSavedConfig, saveConfig, normalizeToolMode, promptConfigValue } from "../config.js";
import { fetchAvailableModels } from "../api.js";
import { sameEndpoint } from "../providers.js";

const DEFAULT_API_URL = "https://api.openai.com/v1";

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
async function pickListedModel(ui, { state, notice, url = "", key = "", timeoutMs, kind }) {
  ui.setState(state, true);
  try {
    const models = await fetchAvailableModels(null, url, key, timeoutMs, kind);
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
  const values = { MODEL_RUNTIME: kind, MODEL: model, TOOL_MODE: "bridge" };
  saveConfig(values);
  Object.assign(process.env, values);
  return values;
}

async function setupApiRuntime(ui, saved) {
  const config = { MODEL_RUNTIME: "api" };

  const configuredUrl = process.env.API_URL?.trim() || saved.API_URL || "";
  const defaultUrl = configuredUrl || DEFAULT_API_URL;
  config.API_URL = await promptConfigValue(ui, "API_URL", `API base URL (without /chat/completions) [default: ${defaultUrl}]`, {
    askOptions: { title: "EDITH Setup (1/3)", initial: defaultUrl }, fallback: defaultUrl,
  });
  process.env.API_URL = config.API_URL;

  // A key that is already configured was entered for the configured address.
  // It is used again only for that address; another one asks for its key.
  const keyKept = !configuredUrl || sameEndpoint(configuredUrl, config.API_URL);
  if (!keyKept && (process.env.API_KEY?.trim() || saved.API_KEY)) {
    ui.message("SETUP", "This address differs from the configured one, so it needs its own API key. The configured key is not sent to it.");
  }
  const environmentKey = keyKept ? process.env.API_KEY?.trim() || "" : "";
  config.API_KEY = environmentKey || (keyKept && saved.API_KEY) || await promptConfigValue(ui, "API_KEY", "API key (masked here; saved in plaintext on disk)", {
    secret: true, askOptions: { title: "EDITH Setup (2/3)" }, emptyMessage: "API key cannot be empty.",
  });
  process.env.API_KEY = config.API_KEY;

  let model = process.env.MODEL?.trim() || saved.MODEL || "";
  if (!model) {
    model = await pickListedModel(ui, { state: "Fetching models for setup", notice: (error) => `Auto model listing notice: ${error.message}`,
      url: config.API_URL, key: config.API_KEY, timeoutMs: 8000, kind: "api" });
  }
  if (!model) {
    model = await promptConfigValue(ui, "MODEL", "Model identifier (e.g. gpt-4o, claude-3-5-sonnet, gemini-2.5-flash)", {
      askOptions: { title: "EDITH Setup (3/3)", initial: saved.MODEL || "" }, emptyMessage: "Model cannot be empty.",
    });
  }
  config.MODEL = model;
  process.env.MODEL = model;

  config.TOOL_MODE = normalizeToolMode(process.env.TOOL_MODE?.trim() || saved.TOOL_MODE || "bridge");

  // An environment-supplied key stays in the environment, never on disk.
  const { API_KEY: _key, ...persisted } = config;
  saveConfig(environmentKey ? persisted : config);
  Object.assign(process.env, config);
  ui.activity(`Configuration configured & saved to ${CONFIG_PATH}`);
  return config;
}

export async function interactiveSetup(ui) {
  const saved = readSavedConfig();
  const kind = await pickRuntimeKind(ui, saved);
  return kind === "api" ? setupApiRuntime(ui, saved) : setupLocalRuntime(ui, saved, kind);
}
