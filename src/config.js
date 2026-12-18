import { isEnvisionAddress, apiDialect, checkEnvisionToken, envisionModel } from "./envision.js";
import { runtimeKind } from "./model-runtimes/common.js";
import {
  readFileSync, existsSync, mkdirSync, statSync, lstatSync, realpathSync,
} from "node:fs";
import { join, dirname, relative } from "node:path";
import {
  CONFIG_DIR, CONFIG_PATH, SESSION_DIR,
  SKILLS_DIR, TOOLS_DIR, SUBAGENTS_DIR, MAX_GUIDANCE_CHARS,
  MAX_AGENTS_FILES, MAX_AGENTS_TOTAL_CHARS,
} from "./constants.js";
import { readSettings, readSetting, isOpenAiEndpoint, SETTINGS } from "./settings-registry.js";
import { keyStore, keySavedNote } from "./key-store.js";
import { palantirDialect, sameAddress, ENVISION_MODELS } from "./provider-presets.js";
import { agentsPathChain, workspaceAgentsPath } from "./paths.js";
import { fitGuidance } from "./guidance-budget.js";
import { retryWhileBusy } from "./store-file.js";
import { defineStore } from "./core/store.js";
import { atomicWriteFile } from "./file-writes.js";
import { replaceableFile } from "./file-destination.js";
import { workspaceDirectory } from "./workspace.js";

export function ensureExtensionDirs() {
  try {
    mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
    mkdirSync(SKILLS_DIR, { recursive: true, mode: 0o700 });
    mkdirSync(TOOLS_DIR, { recursive: true, mode: 0o700 });
    mkdirSync(SUBAGENTS_DIR, { recursive: true, mode: 0o700 });
    mkdirSync(SESSION_DIR, { recursive: true, mode: 0o700 });
  } catch {}
}

export function parseConfig(text, configPath) {
  const config = Object.create(null);
  const lines = text.split(/\r?\n/);

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index].trim();
    if (!line || line.startsWith("#")) continue;

    const separator = line.indexOf("=");
    const key = line.slice(0, separator).trim();

    if (separator < 1 || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      throw new Error(`Invalid configuration at ${configPath}:${index + 1}. Expected KEY=value.`);
    }

    const value = line.slice(separator + 1).trim();
    if (/[\r\n\0]/.test(value)) {
      throw new Error(`Invalid configuration at ${configPath}:${index + 1}. Values must be single-line text without null characters.`);
    }

    config[key] = value;
  }

  return config;
}

export function normalizeConfigValue(key, value) {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${key} cannot be empty.`);
  }

  if (/[\r\n\0]/.test(value)) {
    throw new Error(`${key} must be single-line text without null characters.`);
  }

  if (key === "MODEL_RUNTIME") return runtimeKind(value);

  if (key === "MODEL" && !ENVISION_MODELS.includes(value) && /\s|[\x00-\x1f\x7f]/.test(value)) {
    throw new Error("MODEL must be a model ID without spaces or control characters.");
  }

  if (key !== "API_URL" || isEnvisionAddress(value)) {
    return value;
  }

  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error("API_URL must be a valid http:// or https:// base URL.");
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("API_URL must use http:// or https://.");
  }

  if (url.username || url.password) {
    throw new Error("Put authentication in API_KEY, not in API_URL.");
  }

  if (url.search || url.hash) {
    throw new Error("API_URL must not contain a query string or fragment.");
  }

  return value.replace(/\/+$/, "");
}

// A model ID for a provider of this dialect: an Envision name may have
// spaces (envisionModel), any other ID may not.
export function normalizeModelId(value, dialect = "openai") {
  if (dialect !== "envision") return normalizeConfigValue("MODEL", value);
  if (typeof value !== "string" || !value.trim()) throw new Error("MODEL cannot be empty.");
  return envisionModel(value.trim());
}

// The config file through the store layer (src/core/store.js). Its value is
// the file's text, which must parse: a file that does not (cut short, garbage,
// a line that is not KEY=value) is set aside as config.unreadable-<time> and
// its last good copy, config.bak, put back. An empty file is no settings, as
// it always was: someone who empties it to remove a key does not get the key
// back from config.bak. A symlinked config file is the file it points to, so
// writes go through the link.
const configStore = defineStore({
  name: "config",
  path: () => {
    try { return lstatSync(CONFIG_PATH).isSymbolicLink() ? realpathSync(CONFIG_PATH) : CONFIG_PATH; }
    catch { return CONFIG_PATH; }
  },
  parse: (text) => { parseConfig(text, CONFIG_PATH); return text; },
  format: (text) => text,
  empty: () => "",
  allowEmpty: true,
});

// What was done about the last config file that could not be read, until
// Wingman saves the config again: readTunables warns about it, so a typo in a
// hand edit is still pointed out although the request goes ahead.
let configDamage = null;

// The file as written, without the keys kept in the protected store.
function readConfigFile() {
  const { value, incident, problem } = configStore.check();
  if (incident) configDamage = { incident, problem };
  return parseConfig(value, CONFIG_PATH);
}

// The settings that hold a secret (API_KEY, SEARCH_API_KEY): kept in the
// protected store (src/key-store.js) and read back here.
const SECRET_KEYS = SETTINGS.filter((entry) => entry.type === "secret").map((entry) => entry.key);
const secretName = (key) => `config:${key}`;
// API_KEY belongs to the address it was saved for; the search key's owner is
// recorded separately (SEARCH_KEY_PROVIDER, src/search-key.js).
const secretBinding = (key, config) => (key === "API_KEY" ? String(config.API_URL ?? "") : null);

// The saved configuration with its keys: a key found in the file is moved to
// the protected store on this first read, and a key held only there is read
// back (API_KEY only for the address it was saved for).
export function readSavedConfig() {
  const config = readConfigFile();
  const store = keyStore();
  if (!store.active) return config;
  const items = SECRET_KEYS.map((key) => ({ name: secretName(key), fileValue: config[key] ?? "", binding: secretBinding(key, config) }));
  const { values, strip } = store.resolve(items, { sameBinding: sameAddress });
  for (const key of SECRET_KEYS) {
    const value = values.get(secretName(key));
    if (value) config[key] = value; else delete config[key];
  }
  if (strip.size) removePlainKeys(SECRET_KEYS.filter((key) => strip.has(secretName(key))), config);
  return config;
}

// Removes keys the store now holds from the file, each only while the file
// still has the value that was stored (another process may have changed it).
// Read and replaced under the file's lock, like every config write.
function removePlainKeys(keys, stored) {
  try {
    configStore.update((text) => {
      const now = parseConfig(text, CONFIG_PATH);
      const gone = new Set(keys.filter((key) => now[key] && now[key] === stored[key]));
      if (!gone.size) return undefined;
      return configLines(text).filter((line) => !gone.has(configLineKey(line))).join("\n") + "\n";
    });
  } catch { /* moved on a later read */ }
}

function configDamageWarning() {
  if (!configDamage) return null;
  const { incident, problem } = configDamage;
  const using = incident.outcome === "set_aside" ? "the defaults" : "its last good copy";
  const kept = incident.kept ? ` Your file is kept as ${incident.kept} beside it: correct it there and copy it back.` : "";
  return `${CONFIG_PATH} could not be read (${problem ?? "damaged"}), so Wingman uses ${using}.${kept}`;
}

function configLines(text) {
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

function configLineKey(line) {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith("#")) return null;
  return trimmed.slice(0, trimmed.indexOf("=")).trim();
}

// Updates keys where they already appear (every occurrence, since the last
// one wins on read), appends new keys, and keeps comments and ordering.
// The file is read and replaced under its lock, so two Wingman processes
// saving settings at once both keep their change; it is replaced atomically
// (a same-directory temporary file, flushed, then renamed) and always ends up
// owner-only (0600).
export function saveConfig(config) {
  configStore.update(configChange(config));
}

// saveConfig for the desktop's main process (Settings): waiting for another
// process's lock on the file never holds up the window (updateAsync). The
// request is checked, and secrets go to the protected store, at once.
export async function saveConfigAsync(config) {
  await configStore.updateAsync(configChange(config));
}

// Whether the config file is there at all (an empty one counts: its owner
// emptied it, and it is not a new install).
function configFileExists() {
  try { lstatSync(CONFIG_PATH); return true; } catch { return false; }
}

// The file change that saves `config`, after checking it.
function configChange(config) {
  for (const [key, value] of Object.entries(config)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || /[\r\n\0]/.test(String(value))) {
      throw new Error(`Configuration ${key} must be a single-line KEY=value entry.`);
    }
  }
  const inFile = keptInFile(config, readConfigFile());
  configDamage = null;
  const fresh = !configFileExists();

  // A key the protected store took leaves the file (every line of it).
  return (text) => {
    // A configuration Wingman creates starts new chats in Asks first (#751).
    // One that exists keeps its mode: without the key it stays Works on its
    // own, the default every earlier release used (6.4 reads both the same).
    if (fresh && !text.trim() && !Object.hasOwn(config, "CONFIRM_TOOLS")) config = { CONFIRM_TOOLS: "1", ...config };
    const written = new Set();
    const lines = configLines(text).flatMap((line) => {
      const key = configLineKey(line);
      if (key === null || !Object.hasOwn(config, key)) return [line];
      if (!inFile(key)) return [];
      written.add(key);
      return [`${key}=${config[key]}`];
    });
    for (const [key, value] of Object.entries(config)) {
      if (!written.has(key) && inFile(key)) lines.push(`${key}=${value}`);
    }
    return lines.join("\n") + "\n";
  };
}

// Puts the secrets among the changes into the protected store. Returns
// whether a setting is (also) written to the file: every other setting is,
// and a secret is while copies are kept for earlier releases or when the
// store is missing or fails (src/key-store.js).
function keptInFile(changes, saved) {
  const secrets = SECRET_KEYS.filter((key) => Object.hasOwn(changes, key));
  const store = secrets.length ? keyStore() : null;
  if (!store?.active) return () => true;
  const after = { ...saved, ...changes };
  const items = secrets.map((key) => ({ name: secretName(key), value: String(changes[key] ?? ""), binding: secretBinding(key, after) }));
  const plain = store.keep(items, { sameBinding: sameAddress });
  return (key) => !secrets.includes(key) || plain.has(secretName(key));
}

export function normalizeGuidance(text) {
  if (typeof text !== "string") throw new Error("AGENTS.md must be text.");
  const normalized = text.replace(/\r\n?/g, "\n");
  if (normalized.length > MAX_GUIDANCE_CHARS) {
    throw new Error(`AGENTS.md is limited to ${MAX_GUIDANCE_CHARS.toLocaleString()} characters.`);
  }
  if (/[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(normalized)) {
    throw new Error("AGENTS.md must be plain text without terminal control codes.");
  }
  return normalized;
}

// The workspace AGENTS.md on its own, which is what the editor loads and
// saves: the file of the folder the chat works in. Parent-scope files are
// read-only from within Wingman. An edit names its file once (path), so loading
// and saving cannot end up in different folders.
export function readWorkspaceGuidance(path = workspaceAgentsPath()) {
  try {
    if (statSync(path).size > MAX_GUIDANCE_CHARS * 4) {
      throw new Error(`AGENTS.md is too large; the limit is ${MAX_GUIDANCE_CHARS.toLocaleString()} characters.`);
    }
    return normalizeGuidance(readFileSync(path, "utf8"));
  } catch (err) {
    if (err.code === "ENOENT") return "";
    throw err;
  }
}

export function saveGuidance(text, expectedText, path = workspaceAgentsPath()) {
  const normalized = normalizeGuidance(text);
  if (expectedText !== undefined && readWorkspaceGuidance(path) !== expectedText) {
    throw new Error("AGENTS.md changed on disk. Reopen Settings before saving.");
  }

  writeAgentsFile(path, normalized);
  return normalized;
}

// AGENTS_ENABLED (or its old name NOTES_ENABLED); an invalid value is
// reported by readTunables and counts as the default, on.
export function guidanceSharingEnabled(config = readSavedConfig()) {
  return readSetting("AGENTS_ENABLED", config);
}

// ---------------------------------------------------------------------------
// Tunable configuration. Every key is defined once in src/settings-registry.js
// (type, default, range); every tunable is optional and every failure falls
// back to that default with a warning instead of breaking the session, because
// these values are edited by hand in ~/.edith/config.
// ---------------------------------------------------------------------------

export { isOpenAiEndpoint };

// Reads and validates every key in one place so the agent loop has a single,
// already-clamped settings object to use for a request. warnings lists every
// problem in the file (invalid values, unknown keys with the nearest known
// key), whichever part of Wingman reads that key.
export function readTunables(config = readSavedConfig()) {
  const { values, warnings } = readSettings(config, process.env);
  const damage = configDamageWarning();
  if (damage) warnings.unshift(damage);
  const tunables = {
    maxContextChars: values.MAX_CONTEXT_CHARS,
    keepRecentMessages: values.KEEP_RECENT_MESSAGES,
    // Tool results from earlier turns are sent shortened to this many
    // characters (0 sends them in full). The saved history keeps them whole.
    oldResultChars: values.OLD_RESULT_CHARS,
    requestRetries: values.REQUEST_RETRIES,
    requestTimeoutMs: values.REQUEST_TIMEOUT_MS,
    requestDeadlineMs: values.REQUEST_DEADLINE_MS,
    temperature: values.TEMPERATURE,
    topP: values.TOP_P,
    maxTokens: values.MAX_TOKENS,
    reasoningEffort: values.REASONING_EFFORT,
    confirmTools: values.CONFIRM_TOOLS,
    confirmToolsSkip: values.CONFIRM_TOOLS_SKIP,
    recoveryEnabled: values.RECOVERY_ENABLED,
    // Off by default: marking the static preamble as cacheable only helps
    // against a provider/gateway that understands Anthropic-style
    // cache_control blocks, and could confuse one that does not, so it is
    // opt-in rather than auto-detected.
    promptCaching: values.PROMPT_CACHING,
    // Asks for token counts at the end of each streamed reply. Without a
    // saved STREAM_USAGE the default is decided for the endpoint each request
    // goes to (tunables.streamUsageAuto, applied in src/api.js); this value,
    // for the default endpoint, is what Settings shows.
    streamUsage: values.STREAM_USAGE,
    // A context window in tokens. When set, it replaces MAX_CONTEXT_CHARS
    // using the characters-per-token ratio measured from recent replies.
    contextTokens: values.CONTEXT_TOKENS,
    compaction: values.COMPACTION,
    // US dollars per million tokens, for cost estimates only.
    prices: {
      input: values.PRICE_INPUT_PER_MTOK,
      cachedInput: values.PRICE_CACHED_INPUT_PER_MTOK,
      output: values.PRICE_OUTPUT_PER_MTOK,
    },
    schedulerEnabled: values.SCHEDULER_ENABLED,
    // Keeps the PC from idle sleep while the desktop app has a chat working or
    // a scheduled task running. The WINGMAN_KEEP_AWAKE (or EDITH_KEEP_AWAKE)
    // environment variable
    // overrides the saved KEEP_AWAKE value. The display may still turn off/lock.
    keepAwake: values.KEEP_AWAKE,
    // The desktop flashes the taskbar and notifies when a chat finishes or
    // needs an answer while Wingman is not in front (src/desktop/attention.js).
    notifyChats: values.NOTIFY_CHATS,
  };
  // A saved MAX_CONTEXT_CHARS that parsed is the user's own budget and wins
  // over a detected or assumed context window (src/context-window.js).
  tunables.maxContextCharsExplicit = String(config.MAX_CONTEXT_CHARS ?? "").trim() !== "" &&
    tunables.maxContextChars === Number(String(config.MAX_CONTEXT_CHARS).trim());
  // No saved STREAM_USAGE (or an invalid one): each request decides by the
  // endpoint it is sent to, which may not be the default endpoint.
  tunables.streamUsageAuto = !["0", "1"].includes(String(config.STREAM_USAGE ?? "").trim());

  return { tunables, warnings };
}

// The warnings of this read that the last one did not have: a problem in the
// config is reported once, when it appears, not on every request. shown is
// the caller's memory ({ warnings: Set }), updated here.
export function freshConfigWarnings(shown, warnings) {
  const previous = shown.warnings ?? new Set();
  shown.warnings = new Set(warnings);
  return warnings.filter((warning) => !previous.has(warning));
}

// ---------------------------------------------------------------------------
// Hierarchical project guidance. Wingman reads AGENTS.md from the workspace root
// down to the current directory so a nested package with its own AGENTS.md is
// honored, with the closest file applied last.
// ---------------------------------------------------------------------------

export function findAgentsFiles(startDirectory = workspaceDirectory()) {
  return agentsPathChain(startDirectory)
    .filter((candidate) => existsSync(candidate))
    .slice(-MAX_AGENTS_FILES)
    .map((candidate) => {
      const stats = statSync(candidate);
      return { path: candidate, size: stats.size, mtimeMs: stats.mtimeMs };
    });
}

// refreshGuidance() re-reads every AGENTS.md on every tool round of every
// turn (up to MAX_AGENTS_FILES=8 files), though the content almost never
// changes mid-turn. findAgentsFiles() already stats each candidate, so its
// mtime and size are reused here (no extra syscall) to skip
// re-reading/normalizing a file that hasn't changed since the last check.
// The size is compared too: a file saved twice within one tick of the
// file system's clock keeps its modified time.
const agentsFileCache = new Map();

function readAgentsFileCached({ path, mtimeMs, size }) {
  const cached = agentsFileCache.get(path);
  if (cached && cached.mtimeMs === mtimeMs && cached.size === size) return cached.content;
  const content = normalizeGuidance(readFileSync(path, "utf8"));
  agentsFileCache.set(path, { mtimeMs, size, content });
  return content;
}

// One AGENTS.md for a request: its text ("" when it says nothing), or the
// warning for a file that cannot be included.
function readAgentsSection(file) {
  if (file.size > MAX_GUIDANCE_CHARS * 4) {
    return { file, content: "", warning: `${file.path} is too large to include; the limit is ${MAX_GUIDANCE_CHARS.toLocaleString()} characters.` };
  }
  try {
    const content = readAgentsFileCached(file);
    return { file, content: content.trim() ? content : "" };
  } catch (err) {
    return { file, content: "", warning: `${file.path} could not be read: ${err.message}` };
  }
}

// Returns the guidance text for a request: every AGENTS.md from the repository
// root down to the workspace, labeled so the model can tell them apart, and
// fitted to the total limit (src/guidance-budget.js): the closest file whole
// where it fits, parents beyond the limit by their headings. A file not sent
// whole is named in a warning.
export function readAgentsContext(startDirectory = workspaceDirectory()) {
  const read = findAgentsFiles(startDirectory).map(readAgentsSection);
  const warnings = read.filter((entry) => entry.warning).map((entry) => entry.warning);
  const sections = read.filter((entry) => entry.content).map(({ file, content }) => {
    const depth = relative(startDirectory, dirname(file.path));
    return { path: file.path, scope: depth === "" ? "workspace" : `parent scope ${depth}`, content };
  });
  const { text, shortened } = fitGuidance(sections);
  for (const path of shortened) {
    warnings.push(`${path} is not sent whole: with the AGENTS.md files closer to the workspace it passes the limit of ${MAX_AGENTS_TOTAL_CHARS.toLocaleString("en-US")} characters, so the rest is listed by heading.`);
  }
  return { text, warnings };
}

// AGENTS.md is the project's file, usually checked in and readable by
// others, and often a link to a shared file; it is not one of Wingman's
// private files in ~/.edith. An existing one is checked like any file a tool
// replaces (src/file-destination.js): nothing protects it from its own editor.
const AGENTS_DESTINATION = {
  protectionOf: () => "", isKind: () => true, extension: ".md",
  refuse: (reason) => { throw new Error(`AGENTS.md was not saved. ${reason}`); },
};

// The file a save replaces (the one a link leads to) with what the writer
// needs to keep its mode and owner, or null when there is no file yet.
function existingAgentsFile(filePath) {
  try { return replaceableFile(filePath, AGENTS_DESTINATION); }
  catch (error) {
    if (error.code !== "ENOENT") throw error;
    if (lstatSync(filePath, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Error(`${filePath} is a link to a file that does not exist. Create that file or remove the link, then save again.`);
    }
    return null;
  }
}

// Saved with the writer for the user's files (src/file-writes.js): through a
// link, keeping the file's mode and owner; a new file gets an ordinary mode
// and is never written over one that appeared meanwhile.
export function writeAgentsFile(filePath, text) {
  const normalized = normalizeGuidance(text);
  const existing = existingAgentsFile(filePath);
  if (!existing) mkdirSync(dirname(filePath), { recursive: true });
  try {
    retryWhileBusy(() => atomicWriteFile(existing?.writePath ?? filePath, normalized, existing?.previous ?? null));
  } catch (error) {
    if (error.code === "EEXIST") throw new Error("AGENTS.md changed on disk. Reopen Settings before saving.");
    throw error;
  }
  return normalized;
}

export function normalizeToolMode(value) {
  let mode = String(value || "bridge").trim().toLowerCase();
  if (mode === "text") mode = "bridge";
  if (!["native", "bridge"].includes(mode)) {
    throw new Error("TOOL_MODE must be bridge or native. Use /tools bridge or /tools native.");
  }
  return mode;
}

// Values from the environment are used for this process only. Only answers the
// user typed are written, so an API key kept in the environment is never saved.
// Asks until the answer is a valid value for key. An empty answer uses
// fallback when one is given; otherwise it shows emptyMessage (or the
// validation error) and asks again.
export async function promptConfigValue(ui, key, label, { secret = false, askOptions, fallback = "", emptyMessage } = {}) {
  for (;;) {
    const answer = (await ui.ask(label, secret, ...(askOptions ? [askOptions] : []))).trim() || fallback;
    if (!answer && emptyMessage) {
      ui.message("SETUP", emptyMessage);
      continue;
    }
    try {
      return normalizeConfigValue(key, answer);
    } catch (err) {
      ui.message("SETUP", err.message);
    }
  }
}

export async function loadConfig(ui) {
  const saved = readSavedConfig();
  const config = {};
  const entered = {};

  const kind = runtimeKind(process.env.MODEL_RUNTIME || saved.MODEL_RUNTIME || 'api');
  config.MODEL_RUNTIME = kind;
  if (kind === "api" && !process.env.API_KEY?.trim() && saved.API_KEY && saved.API_URL && process.env.API_URL &&
      !sameAddress(saved.API_URL, process.env.API_URL) && [saved.API_URL, process.env.API_URL].some(url => isEnvisionAddress(url) || palantirDialect(url))) {
    throw new Error("The configured address changed. Enter the API key for the selected service.");
  }
  const prompts = kind !== 'api' ? { MODEL: 'Model' } : {
    API_KEY: `API key (masked here; ${keySavedNote()})`,
    API_URL: "API base URL (without /chat/completions)",
    MODEL: "Model",
  };

  for (const [key, label] of Object.entries(prompts)) {
    const existing = process.env[key]?.trim() || saved[key] || "";

    if (existing) {
      // API_URL comes before MODEL, so an Envision model's name is known as one.
      config[key] = key === "MODEL" && kind === "api" && isEnvisionAddress(config.API_URL)
        ? normalizeModelId(existing, "envision") : normalizeConfigValue(key, existing);
      continue;
    }

    const value = await promptConfigValue(ui, key, label, { secret: key === "API_KEY", emptyMessage: `${key} cannot be empty.` });
    config[key] = value;
    entered[key] = value;
  }

  config.API_DIALECT = kind === "api" ? apiDialect(config.API_URL, process.env.API_DIALECT || saved.API_DIALECT) : "openai";
  if (palantirDialect(config.API_URL)) checkEnvisionToken(config.API_KEY);
  if (config.API_DIALECT === "envision") {
    checkEnvisionToken(config.API_KEY);
    envisionModel(config.MODEL);
  }
  config.TOOL_MODE = kind !== 'api' || config.API_DIALECT === "envision" ? 'bridge' : normalizeToolMode(
    process.env.TOOL_MODE?.trim() || saved.TOOL_MODE || "bridge"
  );

  if (Object.keys(entered).length) {
    saveConfig(entered);
    ui.activity(`Configuration saved to ${CONFIG_PATH}`);
  }

  Object.assign(process.env, config);
  return config;
}
