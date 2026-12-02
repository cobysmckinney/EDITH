// The services the provider editor offers by name, so a provider can be added
// by choosing one and pasting a key instead of typing a base URL. Pure data
// and lookups: the desktop renderer and the main process both import it.
//   apiUrl:    the OpenAI-compatible base URL (without /chat/completions);
//   toolMode:  the tool mode to start with until a connection check says
//              otherwise (src/provider-check.js);
//   keyless:   a local server that takes no key (Wingman saves a placeholder);
//   keyHint:   where to get a key, in one line.

// The tool mode when nothing better is known (no preset, no check). The text
// bridge works through any gateway, including ones that drop tool calls;
// native function calling is chosen once a check shows it works.
export const DEFAULT_TOOL_MODE = "bridge";

// What a keyless local server is sent as its key: the SDK requires one.
export const PLACEHOLDER_KEY = "not-needed";

export const PROVIDER_PRESETS = Object.freeze([
  Object.freeze({ id: "openai", name: "OpenAI", apiUrl: "https://api.openai.com/v1", toolMode: "native", keyless: false,
    keyHint: "Create a key at platform.openai.com, under API keys." }),
  Object.freeze({ id: "openrouter", name: "OpenRouter", apiUrl: "https://openrouter.ai/api/v1", toolMode: "native", keyless: false,
    keyHint: "Create a key at openrouter.ai, under Keys. One key reaches many vendors' models." }),
  Object.freeze({ id: "ollama", name: "Ollama", apiUrl: "http://localhost:11434/v1", toolMode: "bridge", keyless: true,
    keyHint: "Runs on this computer and needs no key. Start Ollama and pull a model first." }),
  Object.freeze({ id: "lmstudio", name: "LM Studio", apiUrl: "http://localhost:1234/v1", toolMode: "bridge", keyless: true,
    keyHint: "Runs on this computer and needs no key. Start LM Studio's local server and load a model first." }),
]);

// "Other (OpenAI-compatible)": the plain address and key fields.
export const OTHER_PRESET = "other";

export function findPreset(id) {
  return PROVIDER_PRESETS.find((preset) => preset.id === id) ?? null;
}

// Whether two endpoint addresses reach the same place: scheme, host, port
// and path compare equal, whatever the spelling (letter case of the scheme
// and host, a default port, trailing slashes).
export function sameAddress(a, b) {
  try {
    const left = new URL(a), right = new URL(b);
    return left.origin === right.origin && left.pathname.replace(/\/+$/, "") === right.pathname.replace(/\/+$/, "");
  } catch { return false; }
}

// The key a provider form sends for what was typed. Blank keeps the saved
// key, which Wingman only does while the address is the one it was saved for
// (src/providers.js); a keyless local server is sent the placeholder unless a
// saved key is kept.
//   provider: the saved provider being edited ({ apiUrl, keyConfigured }), or null.
export function formKey(entered, { preset, provider, apiUrl }) {
  const typed = entered.trim();
  if (typed) return typed;
  const keepsSaved = Boolean(provider?.keyConfigured) && sameAddress(provider.apiUrl, apiUrl);
  return preset?.keyless && !keepsSaved ? PLACEHOLDER_KEY : "";
}

// The preset a saved address belongs to, or OTHER_PRESET.
export function presetForUrl(apiUrl) {
  return PROVIDER_PRESETS.find((preset) => sameAddress(preset.apiUrl, apiUrl))?.id ?? OTHER_PRESET;
}
