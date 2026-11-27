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
  DEFAULT_MAX_CONTEXT_CHARS, MIN_CONTEXT_CHARS, MAX_CONTEXT_CHARS_LIMIT,
  DEFAULT_KEEP_RECENT_MESSAGES, DEFAULT_OLD_RESULT_CHARS, MAX_TOOL_RESULT_CHARS, REASONING_EFFORTS,
  MIN_TEMPERATURE, MAX_TEMPERATURE, MIN_TOP_P, MAX_TOP_P,
  MIN_REQUEST_TIMEOUT_MS, MAX_REQUEST_TIMEOUT_MS, MAX_MAX_TOKENS,
  DEFAULT_REQUEST_RETRIES, MAX_REQUEST_RETRIES, CHAT_TIMEOUT_MS,
  MAX_AGENTS_FILES, MAX_AGENTS_TOTAL_CHARS, TOOL_NAME_PATTERN,
} from "./constants.js";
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
// read-only from within EDITH. An edit names its file once (path), so loading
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

export function guidanceSharingEnabled() {
  const config = readSavedConfig();
  const value = config.AGENTS_ENABLED ?? config.NOTES_ENABLED ?? "1";
  if (value !== "0" && value !== "1") {
    throw new Error("AGENTS_ENABLED in the config must be 1 or 0.");
  }
  return value === "1";
}

// ---------------------------------------------------------------------------
// Tunable configuration. Every tunable is optional and every failure falls back
// to a safe default with a warning instead of breaking the session, because
// these values are edited by hand in ~/.edith/config.
// ---------------------------------------------------------------------------

function parseOptionalNumber(key, raw, { min, max, integer, fallback, warnings }) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;

  const numeric = Number(String(raw).trim());
  const valid = Number.isFinite(numeric) && (!integer || Number.isInteger(numeric));

  if (!valid) {
    warnings.push(`${key} must be ${integer ? "a whole number" : "a number"}; got ${JSON.stringify(raw)}. Using ${fallback}.`);
    return fallback;
  }
  if (numeric < min || numeric > max) {
    warnings.push(`${key} must be between ${min} and ${max}; got ${numeric}. Using ${fallback}.`);
    return fallback;
  }
  return numeric;
}

function parseOptionalEnum(key, raw, allowed, fallback, warnings) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
  const value = String(raw).trim().toLowerCase();
  if (!allowed.includes(value)) {
    warnings.push(`${key} must be one of ${allowed.join(", ")}; got ${JSON.stringify(raw)}. Using ${fallback}.`);
    return fallback;
  }
  return value;
}

function parseOptionalBoolean(key, raw, fallback, warnings) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
  const value = String(raw).trim();
  if (value !== "0" && value !== "1") {
    warnings.push(`${key} must be 0 or 1; got ${JSON.stringify(raw)}. Using ${fallback ? "1" : "0"}.`);
    return fallback;
  }
  return value === "1";
}


function parseToolNameSet(key, raw, warnings) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return new Set();
  const names = String(raw).split(",").map((name) => name.trim()).filter(Boolean);
  const valid = names.filter((name) => TOOL_NAME_PATTERN.test(name));
  const invalid = names.filter((name) => !TOOL_NAME_PATTERN.test(name));
  if (invalid.length) {
    warnings.push(`${key} contains invalid tool name(s), ignored: ${invalid.join(", ")}.`);
  }
  return new Set(valid);
}

// Whole-request deadline (all model rounds and tools of one message).
export const DEFAULT_REQUEST_DEADLINE_MS = 30 * 60 * 1000;
const MIN_REQUEST_DEADLINE_MS = 60 * 1000;
const MAX_REQUEST_DEADLINE_MS = 24 * 60 * 60 * 1000;

export const DEFAULT_TUNABLES = {
  maxContextChars: DEFAULT_MAX_CONTEXT_CHARS,
  maxContextCharsExplicit: false,
  keepRecentMessages: DEFAULT_KEEP_RECENT_MESSAGES,
  oldResultChars: DEFAULT_OLD_RESULT_CHARS,
  requestRetries: DEFAULT_REQUEST_RETRIES,
  requestTimeoutMs: CHAT_TIMEOUT_MS,
  requestDeadlineMs: DEFAULT_REQUEST_DEADLINE_MS,
  temperature: null,
  topP: null,
  maxTokens: null,
  reasoningEffort: null,
  confirmTools: false,
  confirmToolsSkip: new Set(),
  recoveryEnabled: true,
  promptCaching: false,
  streamUsage: false,
  streamUsageAuto: true,
  contextTokens: null,
  compaction: "model",
  prices: { input: null, cachedInput: null, output: null },
  schedulerEnabled: true,
  keepAwake: true,
};

// OpenAI documents stream_options; other gateways may reject it, so it is
// only on by default there. Without a saved STREAM_USAGE the default is
// decided for the endpoint each request goes to (tunables.streamUsageAuto,
// applied in src/api.js); this value, for the default endpoint, is what
// Settings shows.
export function isOpenAiEndpoint(apiUrl) {
  try { return new URL(apiUrl).hostname === "api.openai.com"; } catch { return false; }
}

function defaultStreamUsage(config) {
  return isOpenAiEndpoint(process.env.API_URL || config.API_URL);
}

function parsePrice(key, raw, warnings) {
  return parseOptionalNumber(key, raw, { min: 0, max: 10_000, integer: false, fallback: null, warnings });
}

// Reads and validates every optional tuning key in one place so the agent loop
// has a single, already-clamped settings object to use for a request.
export function readTunables(config = readSavedConfig()) {
  const warnings = [];
  const tunables = {
    maxContextChars: parseOptionalNumber("MAX_CONTEXT_CHARS", config.MAX_CONTEXT_CHARS, {
      min: MIN_CONTEXT_CHARS, max: MAX_CONTEXT_CHARS_LIMIT, integer: true,
      fallback: DEFAULT_MAX_CONTEXT_CHARS, warnings,
    }),
    keepRecentMessages: parseOptionalNumber("KEEP_RECENT_MESSAGES", config.KEEP_RECENT_MESSAGES, {
      min: 1, max: 100, integer: true, fallback: DEFAULT_KEEP_RECENT_MESSAGES, warnings,
    }),
    // Tool results from earlier turns are sent shortened to this many
    // characters (0 sends them in full). The saved history keeps them whole.
    oldResultChars: parseOptionalNumber("OLD_RESULT_CHARS", config.OLD_RESULT_CHARS, {
      min: 0, max: MAX_TOOL_RESULT_CHARS, integer: true, fallback: DEFAULT_OLD_RESULT_CHARS, warnings,
    }),
    requestRetries: parseOptionalNumber("REQUEST_RETRIES", config.REQUEST_RETRIES, {
      min: 0, max: MAX_REQUEST_RETRIES, integer: true, fallback: DEFAULT_REQUEST_RETRIES, warnings,
    }),
    requestTimeoutMs: parseOptionalNumber("REQUEST_TIMEOUT_MS", config.REQUEST_TIMEOUT_MS, {
      min: MIN_REQUEST_TIMEOUT_MS, max: MAX_REQUEST_TIMEOUT_MS, integer: true,
      fallback: CHAT_TIMEOUT_MS, warnings,
    }),
    requestDeadlineMs: parseOptionalNumber("REQUEST_DEADLINE_MS", config.REQUEST_DEADLINE_MS, {
      min: MIN_REQUEST_DEADLINE_MS, max: MAX_REQUEST_DEADLINE_MS, integer: true,
      fallback: DEFAULT_REQUEST_DEADLINE_MS, warnings,
    }),
    temperature: parseOptionalNumber("TEMPERATURE", config.TEMPERATURE, {
      min: MIN_TEMPERATURE, max: MAX_TEMPERATURE, integer: false, fallback: null, warnings,
    }),
    topP: parseOptionalNumber("TOP_P", config.TOP_P, {
      min: MIN_TOP_P, max: MAX_TOP_P, integer: false, fallback: null, warnings,
    }),
    maxTokens: parseOptionalNumber("MAX_TOKENS", config.MAX_TOKENS, {
      min: 1, max: MAX_MAX_TOKENS, integer: true, fallback: null, warnings,
    }),
    reasoningEffort: parseOptionalEnum("REASONING_EFFORT", config.REASONING_EFFORT, REASONING_EFFORTS, null, warnings),
    confirmTools: parseOptionalBoolean("CONFIRM_TOOLS", config.CONFIRM_TOOLS, false, warnings),
    confirmToolsSkip: parseToolNameSet("CONFIRM_TOOLS_SKIP", config.CONFIRM_TOOLS_SKIP, warnings),
    recoveryEnabled: parseOptionalBoolean("RECOVERY_ENABLED", config.RECOVERY_ENABLED, true, warnings),
    // Off by default: marking the static preamble as cacheable only helps
    // against a provider/gateway that understands Anthropic-style
    // cache_control blocks, and could confuse one that does not, so it is
    // opt-in rather than auto-detected.
    promptCaching: parseOptionalBoolean("PROMPT_CACHING", config.PROMPT_CACHING, false, warnings),
    // Asks for token counts at the end of each streamed reply.
    streamUsage: parseOptionalBoolean("STREAM_USAGE", config.STREAM_USAGE, defaultStreamUsage(config), warnings),
    // A context window in tokens. When set, it replaces MAX_CONTEXT_CHARS
    // using the characters-per-token ratio measured from recent replies.
    contextTokens: parseOptionalNumber("CONTEXT_TOKENS", config.CONTEXT_TOKENS, {
      min: 4_000, max: 2_000_000, integer: true, fallback: null, warnings,
    }),
    compaction: parseOptionalEnum("COMPACTION", config.COMPACTION, ["model", "deterministic"], "model", warnings),
    // US dollars per million tokens, for cost estimates only.
    prices: {
      input: parsePrice("PRICE_INPUT_PER_MTOK", config.PRICE_INPUT_PER_MTOK, warnings),
      cachedInput: parsePrice("PRICE_CACHED_INPUT_PER_MTOK", config.PRICE_CACHED_INPUT_PER_MTOK, warnings),
      output: parsePrice("PRICE_OUTPUT_PER_MTOK", config.PRICE_OUTPUT_PER_MTOK, warnings),
    },
    schedulerEnabled: parseOptionalBoolean("SCHEDULER_ENABLED", config.SCHEDULER_ENABLED, true, warnings),
    // Keeps the PC from idle sleep while the desktop app has a chat working or
    // a scheduled task running. The EDITH_KEEP_AWAKE environment variable
    // overrides the saved KEEP_AWAKE value. The display may still turn off/lock.
    keepAwake: parseOptionalBoolean("KEEP_AWAKE", process.env.EDITH_KEEP_AWAKE ?? config.KEEP_AWAKE, true, warnings),
    // The desktop flashes the taskbar and notifies when a chat finishes or
    // needs an answer while EDITH is not in front (src/desktop/attention.js).
    notifyChats: parseOptionalBoolean("NOTIFY_CHATS", config.NOTIFY_CHATS, true, warnings),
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

// ---------------------------------------------------------------------------
// Hierarchical project guidance. EDITH reads AGENTS.md from the workspace root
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
