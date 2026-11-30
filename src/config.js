import { runtimeKind } from "./model-runtimes/common.js";
import {
  readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, unlinkSync, statSync,
  realpathSync, openSync, closeSync, fsyncSync,
} from "node:fs";
import { join, dirname, basename, relative, resolve as _resolve, isAbsolute } from "node:path";
import { randomUUID } from "node:crypto";
import {
  CONFIG_DIR, CONFIG_PATH, SESSION_DIR, LEGACY_NOTES_PATH,
  SKILLS_DIR, TOOLS_DIR, SUBAGENTS_DIR, MAX_GUIDANCE_CHARS, MAX_SKILLS_CHARS,
  MAX_AGENTS_FILES, MAX_AGENTS_TOTAL_CHARS,
} from "./constants.js";
import { readSettings, readSetting, settingDefault, isOpenAiEndpoint, DEFAULT_REQUEST_DEADLINE_MS } from "./settings-registry.js";
import { agentsPathChain, workspaceAgentsPath } from "./paths.js";
import { workspaceDirectory } from "./workspace.js";

export { agentsPathChain };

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

  if (key === "MODEL" && /\s|[\x00-\x1f\x7f]/.test(value)) {
    throw new Error("MODEL must be a model ID without spaces or control characters.");
  }

  if (key !== "API_URL") {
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

export function readSavedConfig() {
  try {
    return parseConfig(readFileSync(CONFIG_PATH, "utf8"), CONFIG_PATH);
  } catch (err) {
    if (err.code !== "ENOENT") {
      throw err;
    }
    return Object.create(null);
  }
}

function readConfigLines() {
  try {
    const lines = readFileSync(CONFIG_PATH, "utf8").split(/\r?\n/);
    if (lines.at(-1) === "") lines.pop();
    return lines;
  } catch (err) {
    if (err.code === "ENOENT") return [];
    throw err;
  }
}

function configLineKey(line) {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith("#")) return null;
  return trimmed.slice(0, trimmed.indexOf("=")).trim();
}

// Updates keys where they already appear (every occurrence, since the last
// one wins on read), appends new keys, and keeps comments and ordering.
// The file is replaced atomically and always ends up owner-only (0600).
export function saveConfig(config) {
  for (const [key, value] of Object.entries(config)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || /[\r\n\0]/.test(String(value))) {
      throw new Error(`Configuration ${key} must be a single-line KEY=value entry.`);
    }
  }
  readSavedConfig(); // Refuse to rewrite a file that does not parse.

  const written = new Set();
  const lines = readConfigLines().map((line) => {
    const key = configLineKey(line);
    if (key === null || !Object.hasOwn(config, key)) return line;
    written.add(key);
    return `${key}=${config[key]}`;
  });
  for (const [key, value] of Object.entries(config)) {
    if (!written.has(key)) lines.push(`${key}=${value}`);
  }

  mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  // Write through a symlinked config file instead of replacing the link.
  const target = existsSync(CONFIG_PATH) ? realpathSync(CONFIG_PATH) : CONFIG_PATH;
  replaceFile(target, lines.join("\n") + "\n");
}

// Same-directory temp file plus rename: readers see the old or the new file,
// never a partial one. The temp file is created 0600, so the result is too.
function replaceFile(filePath, text) {
  const temporary = join(dirname(filePath), `.${basename(filePath)}-${process.pid}-${randomUUID()}.tmp`);
  let fd;
  try {
    fd = openSync(temporary, "wx", 0o600);
    writeFileSync(fd, text, "utf8");
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(temporary, filePath);
  } finally {
    if (fd !== undefined) closeSync(fd);
    try {
      unlinkSync(temporary);
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
    }
  }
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

export { DEFAULT_REQUEST_DEADLINE_MS, isOpenAiEndpoint };

const defaultOf = (key) => settingDefault(key, {}, {});

export const DEFAULT_TUNABLES = {
  maxContextChars: defaultOf("MAX_CONTEXT_CHARS"),
  maxContextCharsExplicit: false,
  keepRecentMessages: defaultOf("KEEP_RECENT_MESSAGES"),
  oldResultChars: defaultOf("OLD_RESULT_CHARS"),
  requestRetries: defaultOf("REQUEST_RETRIES"),
  requestTimeoutMs: defaultOf("REQUEST_TIMEOUT_MS"),
  requestDeadlineMs: defaultOf("REQUEST_DEADLINE_MS"),
  temperature: defaultOf("TEMPERATURE"),
  topP: defaultOf("TOP_P"),
  maxTokens: defaultOf("MAX_TOKENS"),
  reasoningEffort: defaultOf("REASONING_EFFORT"),
  confirmTools: defaultOf("CONFIRM_TOOLS"),
  confirmToolsSkip: new Set(),
  recoveryEnabled: defaultOf("RECOVERY_ENABLED"),
  promptCaching: defaultOf("PROMPT_CACHING"),
  streamUsage: false,
  streamUsageAuto: true,
  contextTokens: defaultOf("CONTEXT_TOKENS"),
  compaction: defaultOf("COMPACTION"),
  prices: { input: null, cachedInput: null, output: null },
  schedulerEnabled: defaultOf("SCHEDULER_ENABLED"),
  keepAwake: defaultOf("KEEP_AWAKE"),
};

// Reads and validates every key in one place so the agent loop has a single,
// already-clamped settings object to use for a request. warnings lists every
// problem in the file (invalid values, unknown keys with the nearest known
// key), whichever part of Wingman reads that key.
export function readTunables(config = readSavedConfig()) {
  const { values, warnings } = readSettings(config, process.env);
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
    // a scheduled task running. The EDITH_KEEP_AWAKE environment variable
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

  return { tunables, warnings, raw: config };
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
      return { path: candidate, size: stats.size, mtimeMs: stats.mtimeMs, isWorkspaceFile: dirname(candidate) === _resolve(startDirectory) };
    });
}

// refreshGuidance() re-reads every AGENTS.md on every tool round of every
// turn (up to MAX_AGENTS_FILES=8 files), though the content almost never
// changes mid-turn. findAgentsFiles() already stats each candidate, so its
// mtime is reused here (no extra syscall) to skip re-reading/normalizing a
// file that hasn't changed since the last check.
const agentsFileCache = new Map();

function readAgentsFileCached(path, mtimeMs) {
  const cached = agentsFileCache.get(path);
  if (cached && cached.mtimeMs === mtimeMs) return cached.content;
  const content = normalizeGuidance(readFileSync(path, "utf8"));
  agentsFileCache.set(path, { mtimeMs, content });
  return content;
}

// Returns the guidance text for a request: every AGENTS.md from the repository
// root down to the workspace, labeled so the model can tell them apart, capped
// so a huge file cannot consume the whole request budget.
export function readAgentsContext(startDirectory = workspaceDirectory()) {
  const files = findAgentsFiles(startDirectory);
  const warnings = [];
  const sections = [];
  let totalChars = 0;

  for (const file of files) {
    if (file.size > MAX_GUIDANCE_CHARS * 4) {
      warnings.push(`${file.path} is too large to include; the limit is ${MAX_GUIDANCE_CHARS.toLocaleString()} characters.`);
      continue;
    }

    let content;
    try {
      content = readAgentsFileCached(file.path, file.mtimeMs);
    } catch (err) {
      warnings.push(`${file.path} could not be read: ${err.message}`);
      continue;
    }
    if (!content.trim()) continue;
    if (totalChars + content.length > MAX_AGENTS_TOTAL_CHARS) {
      warnings.push(`Additional AGENTS.md files were skipped after reaching ${MAX_AGENTS_TOTAL_CHARS.toLocaleString()} characters.`);
      break;
    }

    totalChars += content.length;
    sections.push({ path: file.path, content, ...file });
  }

  const closest = sections.at(-1);
  const text = sections
    .map((section) => {
      const depth = relative(startDirectory, dirname(section.path));
      const scope = depth === "" ? "workspace" : `parent scope ${depth}`;
      return `From ${section.path} (${scope}, applied ${section === closest ? "last" : "earlier"}):\n${section.content}`;
    })
    .join("\n\n");

  return { sections, text, warnings, files };
}

export function writeAgentsFile(filePath, text) {
  const normalized = normalizeGuidance(text);
  replaceFile(filePath, normalized);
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
// user typed are written, so an API key kept in the environment never lands in
// the plaintext config file.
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
  const prompts = kind !== 'api' ? { MODEL: 'Model' } : {
    API_KEY: "API key (masked here; saved in plaintext)",
    API_URL: "API base URL (without /chat/completions)",
    MODEL: "Model",
  };

  for (const [key, label] of Object.entries(prompts)) {
    const existing = process.env[key]?.trim() || saved[key] || "";

    if (existing) {
      config[key] = normalizeConfigValue(key, existing);
      continue;
    }

    const value = await promptConfigValue(ui, key, label, { secret: key === "API_KEY", emptyMessage: `${key} cannot be empty.` });
    config[key] = value;
    entered[key] = value;
  }

  config.TOOL_MODE = kind !== 'api' ? 'bridge' : normalizeToolMode(
    process.env.TOOL_MODE?.trim() || saved.TOOL_MODE || "bridge"
  );

  if (Object.keys(entered).length) {
    saveConfig(entered);
    ui.activity(`Configuration saved to ${CONFIG_PATH}`);
  }

  Object.assign(process.env, config);
  return config;
}
