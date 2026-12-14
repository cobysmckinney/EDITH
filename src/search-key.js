// The one saved search key (SEARCH_API_KEY) belongs to the provider it was
// entered for, recorded in SEARCH_KEY_PROVIDER: it is never sent to another
// provider's host (#640). A key saved before the record existed counts as
// the key of the provider in use, and gets its record the first time the
// provider is changed through Wingman.
import { readSetting } from "./settings-registry.js";
import { DATA_DIR_LABEL } from "./data-dir.js";

const PROVIDER_NAMES = { duckduckgo: "DuckDuckGo", brave: "Brave", tavily: "Tavily", searxng: "SearXNG" };
const providerName = (provider) => PROVIDER_NAMES[provider] ?? "another provider";

// The record as written, not as a setting: a value that is no provider is
// still a record, and it matches none.
const recordedOwner = (config) => String(config.SEARCH_KEY_PROVIDER ?? "").trim().toLowerCase();

// The saved key when it may go to `provider`, else "".
export function searchKeyFor(provider, config) {
  const key = config.SEARCH_API_KEY || "";
  const owner = recordedOwner(config);
  return key && (!owner || owner === provider) ? key : "";
}

// Why `provider` has no usable key, in words for the tool result.
export function missingSearchKeyMessage(provider, config) {
  if (!config.SEARCH_API_KEY) return `SEARCH_PROVIDER=${provider} needs SEARCH_API_KEY in ${DATA_DIR_LABEL}/config.`;
  return `The saved search key was entered for ${providerName(recordedOwner(config))}, so it is not sent to ${providerName(provider)}. Enter ${providerName(provider)}'s key in Settings, Web search.`;
}

// Whether the provider in use has what it needs from the saved key.
export function searchKeyConfigured(config) {
  return Boolean(searchKeyFor(readSetting("SEARCH_PROVIDER", config), config));
}

// Config changes with the key's record kept right: a new key belongs to the
// provider these changes leave in use, and an unrecorded key stays with the
// provider it was used with when that provider changes.
export function withSearchKeyOwner(changes, saved) {
  const before = readSetting("SEARCH_PROVIDER", saved);
  const after = readSetting("SEARCH_PROVIDER", { ...saved, ...changes });
  if (changes.SEARCH_API_KEY) return { ...changes, SEARCH_KEY_PROVIDER: after };
  if (saved.SEARCH_API_KEY && !recordedOwner(saved) && after !== before) return { ...changes, SEARCH_KEY_PROVIDER: before };
  return changes;
}
