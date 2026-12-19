// Which model an eval run talks to, and the environment that tells the run's
// process. A real run uses one of the user's saved providers, read where
// Wingman keeps them (providers.json and the config file in the data
// folder); nothing is copied to disk. Its key reaches the run's process only
// in that process's environment, as Wingman itself keeps it (src/config.js),
// and Wingman removes it from every shell it starts
// (src/shell-environment.js). Claude Code and Codex keep their own sign-in:
// the run's process is pointed at their folders in the real home.
//
// A dry run reads nothing of the user's: it talks to the scripted model.
import { homedir } from "node:os";
import { join } from "node:path";
import { SCRIPTED_MODEL } from "./scripted-model.js";
import { envNames } from "../../src/env-names.js";

// Environment names a run must not inherit from the shell `npm run eval`
// was started in: they would choose another provider, key or data folder.
// The settings registry names the rest (src/settings-registry.js `env`).
const ALWAYS_CLEARED = /^(?:EDITH_|WINGMAN_|ORION_)/i;
// Where Claude Code is (WINGMAN_CLAUDE_PATH or EDITH_CLAUDE_PATH, src/env-names.js).
const KEPT = new Set(envNames("CLAUDE_PATH"));
// Set for the run itself; NODE_TEST_CONTEXT (a test runner's) would turn
// the run's event log off.
const RUN_OWN = new Set(["HOME", "USERPROFILE", "NODE_TEST_CONTEXT", "CLAUDE_CONFIG_DIR", "CODEX_HOME"]);

// A large window, as the reference provider has: the scripted model reports none.
export const SCRIPTED_SETTINGS = Object.freeze({ CONTEXT_TOKENS: 200_000 });

export function scriptedProvider(url) {
  return { id: "scripted", kind: "scripted", model: SCRIPTED_MODEL, toolMode: "native",
    env: { MODEL_RUNTIME: "api", API_URL: url, API_KEY: "eval-dry-run", MODEL: SCRIPTED_MODEL, TOOL_MODE: "native" }, settings: SCRIPTED_SETTINGS };
}

// The saved provider to evaluate: providerId, or the active one. model: the
// one given, else the model the config file names for the active provider,
// else the provider's most recent one.
export async function savedProvider({ providerId = null, model = null } = {}) {
  const [{ readProviders, providerWindow, providerToolMode }, { readSavedConfig }] = await Promise.all([
    import("../../src/providers.js"), import("../../src/config.js")]);
  const config = readSavedConfig();
  const state = readProviders(undefined, config);
  const id = providerId ?? state.active;
  const provider = state.providers.find((entry) => entry.id === id);
  if (!provider) {
    const known = state.providers.map((entry) => entry.id).join(", ") || "none saved";
    throw new Error(`No saved provider ${id ? `"${id}"` : "is active"} (saved: ${known}). Choose one with --provider <id>.`);
  }
  const chosen = model ?? (provider.id === state.active && config.MODEL ? config.MODEL : provider.models[0]);
  if (!chosen) throw new Error(`Provider ${provider.id} has no model yet. Pass --model <id>.`);
  const kind = provider.kind ?? "api";
  const toolMode = providerToolMode(provider);
  const env = kind === "api"
    ? { MODEL_RUNTIME: "api", ...(provider.dialect ? { API_DIALECT: provider.dialect } : {}), API_URL: provider.apiUrl, API_KEY: provider.apiKey, MODEL: chosen, TOOL_MODE: toolMode }
    : { MODEL_RUNTIME: kind, MODEL: chosen, TOOL_MODE: "bridge", ...runtimeSignIn(kind) };
  if (kind === "api" && !provider.apiKey) throw new Error(`Provider ${provider.id} has no saved API key.`);
  const window = providerWindow(provider, chosen);
  return { id: provider.id, kind, model: chosen, toolMode, env, settings: window ? { CONTEXT_TOKENS: window } : {} };
}

// Claude Code and Codex read their sign-in from their own folder under the
// home folder; the run's home is the fixture, so they are told where it is.
function runtimeSignIn(kind, env = process.env, home = homedir()) {
  if (kind === "claude") return { CLAUDE_CONFIG_DIR: env.CLAUDE_CONFIG_DIR || join(home, ".claude") };
  if (kind === "codex") return { CODEX_HOME: env.CODEX_HOME || join(home, ".codex") };
  return {};
}

// The run's environment: the parent's, without anything that would choose
// a provider or data folder, with the fixture's home and the provider's
// settings. settingNames: every environment name the settings registry reads.
export function runEnvironment(fixture, provider, { base = process.env, settingNames = [] } = {}) {
  const cleared = new Set(settingNames.map((name) => name.toUpperCase()));
  const env = {};
  for (const [name, value] of Object.entries(base)) {
    const upper = name.toUpperCase();
    if (KEPT.has(upper) || (!ALWAYS_CLEARED.test(name) && !cleared.has(upper) && !RUN_OWN.has(upper))) env[name] = value;
  }
  return {
    ...env,
    HOME: fixture.home,
    USERPROFILE: fixture.home,
    WINGMAN_HOME: fixture.dataDir,
    WINGMAN_EVAL_ROOT: fixture.root,
    // The run's counts are read from its own event log, in the fixture.
    WINGMAN_LOG: "1",
    ...provider.env,
  };
}
