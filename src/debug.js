import { readFileSync, readdirSync, statSync, mkdirSync, writeFileSync, chmodSync, rmSync } from "node:fs";
import { join, resolve, relative, isAbsolute } from "node:path";
import { release, totalmem, freemem, cpus } from "node:os";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { gzipSync, gunzipSync } from "node:zlib";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { diagnosticEvents, failureKind, errorFingerprint, recordDiagnostic, RUN_ID } from "./diagnostics.js";
import { readRecentEvents, eventLogSummary, eventLogWriting } from "./event-log.js";
import { CONFIG_DIR, DEBUG_DIR } from "./constants.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
const MAX_PACK_BYTES = 8_000_000;
const MAX_SAVED_PACKS = 40;
export const PACK_BEGIN = "-----BEGIN EDITH DEBUG PACK-----";
export const PACK_END = "-----END EDITH DEBUG PACK-----";

const NUMERIC_KEYS = ["CONFIRM_TOOLS", "RECOVERY_ENABLED", "MAX_TOOL_ROUNDS", "MAX_CONTEXT_CHARS", "KEEP_RECENT_MESSAGES",
  "REQUEST_TIMEOUT_MS", "REQUEST_RETRIES", "MAX_TOKENS", "PROMPT_CACHING", "AGENTS_ENABLED", "STREAM_USAGE",
  "CONTEXT_TOKENS", "SCHEDULER_ENABLED", "OLD_RESULT_CHARS"];
const DECIMAL_KEYS = ["TEMPERATURE", "TOP_P"];
const ENUM_KEYS = {
  TOOL_MODE: ["native", "bridge"],
  REASONING_EFFORT: ["minimal", "low", "medium", "high"],
  COMPACTION: ["model", "deterministic"],
  SEARCH_PROVIDER: ["duckduckgo", "brave", "tavily", "searxng"],
};

export function safeConfig(text, env = {}) {
  const config = Object.fromEntries(String(text).split(/\r?\n/).flatMap((line) => {
    const match = /^\s*([A-Z_]+)\s*=(.*)$/.exec(line);
    return match ? [[match[1], match[2].trim()]] : [];
  }));
  let endpoint;
  try {
    const url = new URL(env.API_URL || config.API_URL);
    endpoint = { protocol: url.protocol, loopback: ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname),
      openai: url.hostname === "api.openai.com" };
  } catch { endpoint = { valid: false }; }
  const result = { endpoint, api_key_present: Boolean(env.API_KEY || config.API_KEY), model_configured: Boolean(env.MODEL || config.MODEL),
    search_api_key_present: Boolean(config.SEARCH_API_KEY) };
  for (const key of NUMERIC_KEYS) {
    if (/^\d{1,8}$/.test(config[key] ?? "")) result[key] = Number(config[key]);
  }
  for (const key of DECIMAL_KEYS) {
    if (/^\d{1,2}(?:\.\d{1,4})?$/.test(config[key] ?? "")) result[key] = Number(config[key]);
  }
  for (const [key, values] of Object.entries(ENUM_KEYS)) {
    if (values.includes(config[key])) result[key] = config[key];
  }
  return result;
}

function countEntries(directory, pattern = /./) {
  try { return readdirSync(directory).filter((name) => pattern.test(name)).length; } catch { return 0; }
}

// Counts only: how much EDITH has stored, never what.
function edithDirectorySummary(configDir) {
  let scheduleJobs = 0;
  try { scheduleJobs = readJson(join(configDir, "schedule.json")).jobs?.length ?? 0; } catch {}
  let approvalRules = 0;
  try { approvalRules = readJson(join(configDir, "approvals.json")).rules?.length ?? 0; } catch {}
  return {
    sessions: countEntries(join(configDir, "sessions"), /^(?!recovery-).*\.json$/),
    recovery_records: countEntries(join(configDir, "sessions"), /^recovery-.*\.json$/),
    skills: countEntries(join(configDir, "skills"), /\.(md|txt)$/i),
    tools: countEntries(join(configDir, "tools"), /\.m?js$/i),
    memories: countEntries(join(configDir, "memory"), /\.md$/),
    attachments: countEntries(join(configDir, "attachments")),
    schedule_jobs: scheduleJobs,
    approval_rules: approvalRules,
    debug_packs: countEntries(join(configDir, "debug"), /\.txt$/),
    logs: eventLogSummary(),
  };
}

// Source files do not change under a running process; hash them once.
let cachedSourceHashes;
function sourceHashes() {
  cachedSourceHashes ??= hashSources();
  return { ...cachedSourceHashes };
}

function hashSources() {
  const sources = {};
  const walk = (directory) => {
    for (const entry of readdirSync(join(root, directory), { withFileTypes: true })) {
      const path = `${directory}/${entry.name}`;
      if (entry.isDirectory() && !["dist", "skills"].includes(entry.name)) walk(path);
      else if (entry.isFile() && /\.(m?js|cjs|jsx|css)$/.test(entry.name)) {
        try { sources[path] = createHash("sha256").update(readFileSync(join(root, path))).digest("hex").slice(0, 16); }
        catch { sources[path] = "unreadable"; }
      }
    }
  };
  for (const path of ["package.json", "package-lock.json"]) {
    try { sources[path] = createHash("sha256").update(readFileSync(join(root, path))).digest("hex").slice(0, 16); }
    catch { sources[path] = "missing"; }
  }
  try { walk("src"); } catch {}
  return sources;
}

// Stack frames without the message line: function names and EDITH-relative
// source locations. Frames outside EDITH keep only their module kind.
export function safeStackFrames(error) {
  const stack = typeof error?.stack === "string" ? error.stack : "";
  // Frames are the indented "at" lines that end the stack. A multi-line
  // message can contain a line starting with "at" too; it is never a frame.
  const lines = stack.split("\n").slice(1).filter((line) => line.trim());
  const lastMessageLine = lines.findLastIndex((line) => !/^\s+at /.test(line));
  return lines.slice(lastMessageLine + 1).map((line) => line.trim()).slice(0, 25).map((line) => {
    // The whole path, including folders with spaces or parentheses.
    return line.replace(/(file:\/\/[^\s()]+?|(?:[A-Za-z]:)?[\\/][^:]+)(?=:\d+:\d+)/g, (path) => safeFramePath(path)).slice(0, 200);
  });
}

// ESM frames are file:// URLs (percent-encoded, e.g. %20 for a space); they
// must become real paths before comparing them with the EDITH root.
function safeFramePath(path) {
  let plain = path;
  if (path.startsWith("file://")) {
    try { plain = fileURLToPath(path); } catch { return "<external>"; }
  }
  // A path this platform does not treat as absolute (a Windows path on Linux)
  // cannot be placed relative to the EDITH root, so none of it is kept.
  if (!isAbsolute(plain)) return "<external>";
  const inside = relative(root, plain);
  return inside && !inside.startsWith("..") && !isAbsolute(inside) ? inside.replaceAll("\\", "/") : "<external>";
}

function describeError(error) {
  if (!error) return undefined;
  return {
    name: /^[A-Za-z]{1,40}$/.test(error?.name ?? "") ? error.name : "Error",
    failure: failureKind(error),
    fingerprint: errorFingerprint(error),
    status: Number.isInteger(error?.status) ? error.status : undefined,
    frames: safeStackFrames(error),
  };
}

// The agent registers a function returning metadata about its current state
// (request number, round, tool timeline). It must return metadata only.
let stateProvider = () => null;
export function setDebugStateProvider(provider) {
  stateProvider = typeof provider === "function" ? provider : () => null;
}

function agentState() {
  try { return stateProvider() ?? null; } catch { return { unavailable: true }; }
}

// Synchronous so it also works while the process is crashing.
export function buildDebugPack({ incident = null } = {}) {
  const configDir = CONFIG_DIR;
  let configText = "", configReadable = false;
  try { configText = readFileSync(join(configDir, "config"), "utf8"); configReadable = true; } catch {}
  let manifest = {};
  try { manifest = readJson(join(root, "package.json")); }
  catch (error) { recordDiagnostic("manifest_probe_failure", { error }); }
  const memory = process.memoryUsage();
  return {
    schema: "edith-debug-v2", created_at: new Date().toISOString(), version: manifest.version ?? "unknown", run: RUN_ID,
    trigger: incident ? "incident" : "manual",
    incident: incident ? { kind: /^[a-z0-9_]{1,40}$/.test(incident.kind) ? incident.kind : 'other',
      phase: ['scheduler', 'terminal', 'run-job', 'checkpoint', 'turn', 'desktop', 'process'].includes(incident.phase)
        ? incident.phase : undefined,
      error: describeError(incident.error) } : null,
    system: { node: process.version, electron: process.versions.electron, platform: process.platform, arch: process.arch, os_release: release(),
      cpus: cpus().length, total_memory_mb: Math.round(totalmem() / 1e6), free_memory_mb: Math.round(freemem() / 1e6),
      terminal: { input_tty: Boolean(process.stdin.isTTY), output_tty: Boolean(process.stdout.isTTY), columns: process.stdout.columns, rows: process.stdout.rows } },
    process: { uptime_s: Math.round(process.uptime()), rss_mb: Math.round(memory.rss / 1e6), heap_used_mb: Math.round(memory.heapUsed / 1e6) },
    config_readable: configReadable, settings: safeConfig(configText, process.env),
    interface: process.versions.electron ? "desktop" : "terminal",
    cua: { version: manifest.dependencies?.["@trycua/cua-driver"] || "unknown" },
    edith_dir: edithDirectorySummary(configDir),
    agent: agentState(),
    sources: sourceHashes(),
    // This run's events are already in recent_log while the file log is
    // written; the in-memory buffer is sent only when it is not.
    ...(eventLogWriting() ? {} : { events: diagnosticEvents() }),
    recent_log: readRecentEvents(400),
    scope: "Metadata only. No credentials, conversations, tool arguments, page contents, screenshots, cookies, memories or browser profiles. Errors appear as a category, fingerprint and EDITH-relative stack frames.",
  };
}

export async function collectDebugPack(options = {}) {
  const pack = buildDebugPack(options);
  if (process.platform === "win32") {
    pack.powershell = { supported_platform: true };
    try {
      const { stdout } = await promisify(execFile)("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "$PSVersionTable.PSVersion.ToString()"], { timeout: 5000, windowsHide: true });
      pack.powershell.version = /^[\d.]+$/.test(stdout.trim()) ? stdout.trim() : "unknown";
    } catch (error) { pack.powershell.failure = failureKind(error); }
  } else pack.powershell = { supported_platform: false };
  // Reports the driver as it is; collecting a pack never starts Cua or waits
  // behind queued computer actions.
  if (options.probeCua !== false) {
    const { getCuaState } = await import("./computer/cua.js");
    pack.cua.state = getCuaState();
  }
  return pack;
}

export function encodeDebugPack(pack) { return gzipSync(Buffer.from(JSON.stringify(pack))).toString("base64"); }
export function decodeDebugPack(encoded) {
  return JSON.parse(gunzipSync(Buffer.from(String(encoded).replace(/\s+/g, ""), "base64"), { maxOutputLength: MAX_PACK_BYTES }).toString("utf8"));
}

export function formatDebugPack(pack) {
  const lines = [
    `EDITH DEBUG PACK (${pack.schema}; gzip JSON, base64; not encryption)`,
    `Created: ${pack.created_at}  Trigger: ${pack.trigger}${pack.incident ? ` (${pack.incident.kind})` : ""}`,
    PACK_BEGIN,
  ];
  const encoded = encodeDebugPack(pack);
  for (let index = 0; index < encoded.length; index += 76) lines.push(encoded.slice(index, index + 76));
  lines.push(PACK_END, "");
  return lines.join("\n");
}

export function parseDebugPackFile(text) {
  const start = text.indexOf(PACK_BEGIN), end = text.indexOf(PACK_END);
  if (start < 0 || end < start) throw new Error("No EDITH debug pack block found.");
  return decodeDebugPack(text.slice(start + PACK_BEGIN.length, end));
}

export function listDebugPacks() {
  let names;
  try { names = readdirSync(DEBUG_DIR).filter((name) => /^edith-debug-.*\.txt$/.test(name)); } catch { return []; }
  return names.map((name) => {
    const path = join(DEBUG_DIR, name);
    let stats;
    try { stats = statSync(path); } catch { return null; }
    const match = /^edith-debug-(.+?)-(manual|incident-([a-z0-9_]+))\.txt$/.exec(name);
    return { name, path, size: stats.size, modified: stats.mtime.toISOString(), trigger: match?.[2]?.startsWith("incident") ? "incident" : "manual", kind: match?.[3] ?? null };
  }).filter(Boolean).sort((a, b) => b.modified.localeCompare(a.modified) || b.name.localeCompare(a.name));
}

function pruneDebugPacks() {
  for (const pack of listDebugPacks().slice(MAX_SAVED_PACKS)) {
    try { rmSync(pack.path, { force: true }); } catch {}
  }
}

export function saveDebugPack(pack) {
  mkdirSync(DEBUG_DIR, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") chmodSync(DEBUG_DIR, 0o700);
  const stamp = pack.created_at.replace(/[:.]/g, "-");
  const suffix = pack.incident ? `incident-${pack.incident.kind}` : "manual";
  const path = join(DEBUG_DIR, `edith-debug-${stamp}-${pack.run}-${suffix}.txt`);
  writeFileSync(path, formatDebugPack(pack), { mode: 0o600, flag: "wx" });
  pruneDebugPacks();
  recordDiagnostic("debug_pack_saved", { kind: pack.incident?.kind ?? "manual", bytes: statSync(path).size });
  return path;
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("--list")) {
    const packs = listDebugPacks();
    console.log(packs.length ? packs.map((pack) => `${pack.modified}  ${pack.trigger}${pack.kind ? `:${pack.kind}` : ""}  ${pack.path}`).join("\n") : `No debug packs in ${DEBUG_DIR}.`);
    return;
  }
  if (args.includes("--latest")) {
    const latest = listDebugPacks()[0];
    if (!latest) throw new Error(`No debug packs in ${DEBUG_DIR}.`);
    process.stdout.write(readFileSync(latest.path, "utf8"));
    return;
  }
  if (args.includes("--run")) {
    console.error("Debug capture active. Reproduce the problem, then /exit. No conversation content is captured.");
    try { await (await import("./cli.js")).start(); }
    catch (error) { recordDiagnostic("debug_session_failure", { error }); }
  }
  const pack = await collectDebugPack();
  const path = saveDebugPack(pack);
  if (args.includes("--print")) process.stdout.write(formatDebugPack(pack));
  console.error(`Debug pack saved: ${path}\nPrint it with: npm run debug -- --latest`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`Debug collection failed: ${error.message.startsWith("No debug packs") ? error.message : failureKind(error)}`);
    process.exitCode = 1;
  });
}
