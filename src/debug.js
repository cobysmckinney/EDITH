import { readFileSync, readdirSync, statSync, mkdirSync, writeFileSync, chmodSync, rmSync, existsSync } from "node:fs";
import { join, relative, isAbsolute } from "node:path";
import { release, totalmem, freemem, cpus } from "node:os";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { gzipSync, gunzipSync } from "node:zlib";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { diagnosticEvents, failureKind, errorFingerprint, recordDiagnostic, RUN_ID, NAME_FIELDS, NUMBER_FIELDS, ERROR_FIELDS } from "./diagnostics.js";
import { readRecentEvents, eventLogSummary, eventLogWriting, eventLogHealth } from "./event-log.js";
import { stallSummary } from "./watchdog-state.js";
import { CONFIG_DIR, DEBUG_DIR, POWERSHELL_HOST } from "./constants.js";
import { powerShell7, windowsPowerShell } from "./windows-system.js";
import { shellEnvironment } from "./shell-environment.js";
import { isEntryPoint } from "./entry-point.js";
import { insideElectronMain } from "./launcher-executable.js";
import { SETTINGS } from "./settings-registry.js";
import { storedKeyNames } from "./key-store.js";
import { listCrashDumps } from "./crash-dumps.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
const MAX_PACK_BYTES = 8_000_000;
const MAX_SAVED_PACKS = 40;
export const PACK_BEGIN = "-----BEGIN ORION DEBUG PACK-----";
export const PACK_END = "-----END ORION DEBUG PACK-----";
// What this release writes: orion-debug-<stamp>-<run>-<trigger>.txt, schema
// orion-debug-v3, the data folder's counts as data_dir. Releases before
// 27.1 wrote edith-debug-* files, EDITH markers, schema edith-debug-v2 and
// edith_dir (src/legacy-names.js). Packs are read, listed and pruned under
// either name, so a pack saved by another copy of Orion, older or newer,
// still opens and still counts against the bound. 6.4 lists only its own
// names, so it leaves these alone.
const PACK_SCHEMA_WRITTEN = "orion-debug-v3";
const PACK_FILE_PREFIX = "orion-debug-";
const PACK_MARKERS = [[PACK_BEGIN, PACK_END], ["-----BEGIN WINGMAN DEBUG PACK-----", "-----END WINGMAN DEBUG PACK-----"], ["-----BEGIN EDITH DEBUG PACK-----", "-----END EDITH DEBUG PACK-----"]];
const PACK_FILE = /^(?:orion|wingman|edith)-debug-.*\.txt$/;
const PACK_FILE_PARTS = /^(?:orion|wingman|edith)-debug-(.+?)-(manual|incident-([a-z0-9_]+))\.txt$/;
const PACK_SCHEMA = /^(?:orion|wingman|edith)-debug-v\d+$/;

// The settings a debug pack may show (safeForDiagnostics in
// src/settings-registry.js), only when their value has the expected shape:
// whole numbers and 0/1 switches, small decimals, and listed choices.
const SAFE_SETTINGS = SETTINGS.filter((entry) => entry.safeForDiagnostics);
const NUMERIC_KEYS = SAFE_SETTINGS.filter((entry) => entry.type === "integer" || entry.type === "boolean").map((entry) => entry.key);
const DECIMAL_KEYS = SAFE_SETTINGS.filter((entry) => entry.type === "number").map((entry) => entry.key);
const ENUM_KEYS = Object.fromEntries(SAFE_SETTINGS.filter((entry) => entry.type === "enum").map((entry) => [entry.key, entry.values]));

// stored: the names of the keys held in the protected store (src/key-store.js
// storedKeyNames), which say a key is saved without reading it.
export function safeConfig(text, env = {}, stored = []) {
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
  const result = { endpoint, api_key_present: Boolean(env.API_KEY || config.API_KEY || stored.includes("config:API_KEY")), model_configured: Boolean(env.MODEL || config.MODEL),
    search_api_key_present: Boolean(config.SEARCH_API_KEY || stored.includes("config:SEARCH_API_KEY")) };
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

// Counts only: how much Orion has stored, never what.
function dataDirectorySummary(configDir) {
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
    debug_packs: countEntries(join(configDir, "debug"), PACK_FILE),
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

// Stack frames without the message line: function names and Orion-relative
// source locations. Frames outside Orion keep only their module kind.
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
// must become real paths before comparing them with the Orion root.
function safeFramePath(path) {
  let plain = path;
  if (path.startsWith("file://")) {
    try { plain = fileURLToPath(path); } catch { return "<external>"; }
  }
  // A path this platform does not treat as absolute (a Windows path on Linux)
  // cannot be placed relative to the Orion root, so none of it is kept.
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

// What an unclean-exit incident (previous_run_unclean, #774) says of the run
// before: times, how long it was up, its version and diagnostics run id, and
// the names of its last events. Nothing else is kept.
const PREVIOUS_RUN_EVENTS = 10;
const isoTime = (value) => (typeof value === "string" && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null);
function previousRunFacts(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const started = isoTime(value.started), lastSeen = isoTime(value.seenAt);
  const uptime = started && lastSeen ? Math.max(0, Math.round((Date.parse(lastSeen) - Date.parse(started)) / 1000)) : null;
  return {
    started, last_seen: lastSeen, uptime_s: uptime,
    version: typeof value.version === "string" && /^[0-9A-Za-z.+-]{1,40}$/.test(value.version) ? value.version : null,
    healthy: value.healthy === true,
    run: typeof value.run === "string" && /^[0-9a-f]{8}$/.test(value.run) ? value.run : null,
    last_events: (Array.isArray(value.lastEvents) ? value.lastEvents : [])
      .filter((name) => typeof name === "string" && /^[a-z0-9_]{1,40}$/.test(name)).slice(-PREVIOUS_RUN_EVENTS),
  };
}

// Crash dumps in the data folder: names, sizes and times only, never what
// they hold (src/crash-dumps.js).
function crashDumpFacts() {
  try { return listCrashDumps(); } catch { return []; }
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

function storedKeys(configDir) {
  try { return storedKeyNames(join(configDir, "keys")); } catch { return []; }
}

// Synchronous so it also works while the process is crashing.
export function buildDebugPack({ incident = null } = {}) {
  const configDir = CONFIG_DIR;
  let configText = "", configReadable = false;
  try { configText = readFileSync(join(configDir, "config"), "utf8"); configReadable = true; } catch {}
  let manifest = {};
  try { manifest = readJson(join(root, "package.json")); }
  catch (error) { recordDiagnostic("manifest_probe_failure", { error }); }
  // Reading the log flushes pending lines. Include a failure of that very
  // write in this pack's health counters and in-memory fallback.
  const recentLog = readRecentEvents(400);
  const memory = process.memoryUsage();
  return {
    schema: PACK_SCHEMA_WRITTEN, created_at: new Date().toISOString(), version: manifest.version ?? "unknown", run: RUN_ID,
    trigger: incident ? "incident" : "manual",
    incident: incident ? { kind: /^[a-z0-9_]{1,40}$/.test(incident.kind) ? incident.kind : 'other',
      phase: ['scheduler', 'terminal', 'run-job', 'checkpoint', 'turn', 'desktop', 'process'].includes(incident.phase)
        ? incident.phase : undefined,
      error: describeError(incident.error) } : null,
    ...(incident?.previousRun ? { previous_run: previousRunFacts(incident.previousRun) } : {}),
    crash_dumps: crashDumpFacts(),
    system: { node: process.version, electron: process.versions.electron, platform: process.platform, arch: process.arch, os_release: release(),
      cpus: cpus().length, total_memory_mb: Math.round(totalmem() / 1e6), free_memory_mb: Math.round(freemem() / 1e6),
      terminal: { input_tty: Boolean(process.stdin.isTTY), output_tty: Boolean(process.stdout.isTTY), columns: process.stdout.columns, rows: process.stdout.rows } },
    process: { uptime_s: Math.round(process.uptime()), rss_mb: Math.round(memory.rss / 1e6), heap_used_mb: Math.round(memory.heapUsed / 1e6) },
    // Counts of this process: event-log writes that failed, and stalls the
    // watchdog measured (src/watchdog.js).
    event_log: eventLogHealth(),
    stalls: stallSummary(),
    config_readable: configReadable, settings: safeConfig(configText, process.env, storedKeys(configDir)),
    // Electron run as Node (the edith command on Windows) is the terminal.
    interface: insideElectronMain() ? "desktop" : "terminal",
    data_dir: dataDirectorySummary(configDir),
    agent: agentState(),
    sources: sourceHashes(),
    // This run's events are already in recent_log while the file log is
    // written; the in-memory buffer is sent only when it is not.
    ...(eventLogWriting() ? {} : { events: diagnosticEvents() }),
    recent_log: recentLog,
    scope: "Metadata only. No credentials, conversations, tool arguments, page contents, screenshots, cookies, memories or browser profiles. Errors appear as a category, fingerprint and Orion-relative stack frames.",
  };
}

// PowerShell 7 starts slower than Windows PowerShell 5.1.
const POWERSHELL_START_TIMEOUT_MS = 20_000;

// The PowerShell Orion uses (src/windows-system.js): its edition and
// version, and whether pwsh.exe (PowerShell 7) and powershell.exe (Windows
// PowerShell 5.1) are installed. Started by full path, never by bare name;
// no paths, names or output beyond the version string.
export async function powerShellFacts({ host = POWERSHELL_HOST, env = process.env, exists = existsSync, run = promisify(execFile) } = {}) {
  const facts = { supported_platform: true, edition: host.edition,
    pwsh_installed: exists(powerShell7(env)), windows_powershell_installed: exists(windowsPowerShell(env)) };
  if (!host.installed) { facts.failure = "not_installed"; return facts; }
  try {
    const { stdout } = await run(host.path, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", "$PSVersionTable.PSVersion.ToString()"],
      { timeout: POWERSHELL_START_TIMEOUT_MS, windowsHide: true, env: shellEnvironment({}, env) });
    const version = String(stdout).trim();
    facts.version = /^\d+(\.\d+){1,3}(-[0-9A-Za-z.]{1,20})?$/.test(version) ? version : "unknown";
  } catch (error) { facts.failure = failureKind(error); }
  return facts;
}

export async function collectDebugPack(options = {}) {
  const pack = buildDebugPack(options);
  pack.powershell = process.platform === "win32" ? await powerShellFacts() : { supported_platform: false };
  return pack;
}

export function encodeDebugPack(pack) { return gzipSync(Buffer.from(JSON.stringify(pack))).toString("base64"); }
export function decodeDebugPack(encoded) {
  return JSON.parse(gunzipSync(Buffer.from(String(encoded).replace(/\s+/g, ""), "base64"), { maxOutputLength: MAX_PACK_BYTES }).toString("utf8"));
}

export function formatDebugPack(pack) {
  const lines = [
    `ORION DEBUG PACK (${pack.schema}; gzip JSON, base64; not encryption)`,
    `Created: ${pack.created_at}  Trigger: ${pack.trigger}${pack.incident ? ` (${pack.incident.kind})` : ""}`,
    PACK_BEGIN,
  ];
  const encoded = encodeDebugPack(pack);
  for (let index = 0; index < encoded.length; index += 76) lines.push(encoded.slice(index, index + 76));
  lines.push(PACK_END, "");
  return lines.join("\n");
}

// Where the encoded pack is in a pack file: [start, end] of its text, or null.
function packBlock(text) {
  for (const [begin, finish] of PACK_MARKERS) {
    const start = text.indexOf(begin), end = text.indexOf(finish);
    if (start >= 0 && end > start) return [start + begin.length, end];
  }
  return null;
}

export function parseDebugPackFile(text) {
  const block = packBlock(text);
  if (!block) throw new Error("No Orion debug pack block found.");
  return decodeDebugPack(text.slice(...block));
}

export function listDebugPacks() {
  let names;
  try { names = readdirSync(DEBUG_DIR).filter((name) => PACK_FILE.test(name)); } catch { return []; }
  return names.map((name) => {
    const path = join(DEBUG_DIR, name);
    let stats;
    try { stats = statSync(path); } catch { return null; }
    const match = PACK_FILE_PARTS.exec(name);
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
  const path = join(DEBUG_DIR, `${PACK_FILE_PREFIX}${stamp}-${pack.run}-${suffix}.txt`);
  writeFileSync(path, formatDebugPack(pack), { mode: 0o600, flag: "wx" });
  pruneDebugPacks();
  recordDiagnostic("debug_pack_saved", { kind: pack.incident?.kind ?? "manual", bytes: statSync(path).size });
  return path;
}

// --- Reading a pack ----------------------------------------------------------
// A plain-text summary of a decoded pack, for the user who wants to see what
// a pack holds before sending it and for whoever receives one. The file may
// come from anyone: every value is printed as a short line without control
// characters, lists are cut to a fixed length, and nothing outside the fields
// a pack is built from is shown.

const MAX_PACK_FILE_BYTES = 16_000_000;
export const DEFAULT_READ_EVENTS = 30;
const MAX_READ_EVENTS = 400;
const MAX_READ_FRAMES = 25;
const MAX_READ_TOOLS = 40;
const SETTING_KEYS = [...NUMERIC_KEYS, ...DECIMAL_KEYS, ...Object.keys(ENUM_KEYS)];
const STORED_KEYS = ["sessions", "recovery_records", "skills", "tools", "memories", "attachments", "schedule_jobs", "approval_rules", "debug_packs"];
// Every field an event is recorded with (src/diagnostics.js), so none is
// left out when a pack is read.
const EVENT_FIELDS = [...NAME_FIELDS, ...NUMBER_FIELDS, ...ERROR_FIELDS];

function plain(value, max = 80) {
  return String(value ?? "").replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").slice(0, max);
}

const known = (value) => value !== undefined && value !== null && value !== "";
const list = (value) => (Array.isArray(value) ? value : []);
const record = (value) => (value && typeof value === "object" && !Array.isArray(value) ? value : {});
const clock = (at) => plain(at, 40).replace(/^\d{4}-\d{2}-\d{2}T(\d{2}:\d{2}:\d{2}).*$/, "$1");
const yesNo = (value) => (value ? "yes" : "no");

function incidentLines(pack) {
  const incident = record(pack.incident);
  if (pack.trigger !== "incident" || !known(incident.kind)) return [`Trigger:   ${plain(pack.trigger) || "unknown"}`];
  const error = record(incident.error);
  const lines = [`Trigger:   incident: ${plain(incident.kind)}${known(incident.phase) ? ` (while: ${plain(incident.phase)})` : ""}`];
  if (known(error.failure) || known(error.name)) {
    lines.push(`Error:     ${plain(error.name) || "Error"}, category ${plain(error.failure) || "unknown"}, fingerprint ${plain(error.fingerprint) || "none"}` +
      `${known(error.status) ? `, HTTP status ${plain(error.status, 8)}` : ""}`);
  }
  const frames = list(error.frames).slice(0, MAX_READ_FRAMES);
  if (frames.length) lines.push("Frames:", ...frames.map((frame) => `  ${plain(frame, 200)}`));
  return lines;
}

// "started 13:40:02, last seen 14:02:11 (up 1329 s), Orion 27.1.0, healthy; last events: a, b".
function previousRunLine(run) {
  const facts = [`started ${clock(run.started) || "unknown"}`, `last seen ${clock(run.last_seen) || "unknown"}` +
    `${Number.isFinite(run.uptime_s) ? ` (up ${run.uptime_s} s)` : ""}`];
  if (known(run.version)) facts.push(`Orion ${plain(run.version, 40)}`);
  facts.push(run.healthy ? "had started fully" : "had not finished starting");
  if (known(run.run)) facts.push(`run ${plain(run.run, 8)}`);
  const events = list(run.last_events).slice(-PREVIOUS_RUN_EVENTS).map((name) => plain(name, 40));
  return `${facts.join(", ")}; last events: ${events.length ? events.join(", ") : "none recorded"}`;
}

// "2 (3a1b...dmp 812 kB, ...)": names and sizes, as the pack has them.
function crashDumpsLine(dumps) {
  const shown = dumps.slice(0, 10).map(record).map((dump) => `${plain(dump.name, 90)} ${Math.round((Number(dump.bytes) || 0) / 1000)} kB`);
  return `${dumps.length} in the data folder${shown.length ? ` (${shown.join(", ")})` : ""}; kept on this computer, never in a pack`;
}

function settingsLine(settings) {
  const { endpoint, api_key_present: apiKey, model_configured: model, search_api_key_present: searchKey, ...flags } = record(settings);
  const address = record(endpoint);
  const where = address.valid === false ? "not set or not a URL"
    : `${plain(address.protocol, 10)} ${address.loopback ? "this computer" : address.openai ? "api.openai.com" : "another host"}`;
  // Only the settings a pack is built from (safeConfig), whatever the file holds.
  const pairs = SETTING_KEYS.filter((key) => known(flags[key])).map((key) => `${key}=${plain(flags[key], 20)}`);
  return `endpoint ${where}; API key saved: ${yesNo(apiKey)}; model chosen: ${yesNo(model)}; search key saved: ${yesNo(searchKey)}` +
    `${pairs.length ? `; ${pairs.join(", ")}` : ""}`;
}

function storedLine(stored) {
  const counts = record(stored);
  const parts = STORED_KEYS.filter((key) => Number.isFinite(counts[key])).map((key) => `${counts[key]} ${key.replaceAll("_", " ")}`);
  const log = record(counts.logs);
  if (Number.isFinite(log.files)) parts.push(`${log.files} log files (${Math.round((Number(log.bytes) || 0) / 1000)} kB)`);
  return parts.join(", ") || "unknown";
}

function agentLines(agent) {
  if (!agent || typeof agent !== "object") return ["Agent:     no state recorded"];
  if (agent.unavailable) return ["Agent:     state could not be read"];
  const request = record(agent.active_request);
  const working = known(request.id)
    ? `request ${plain(request.id, 12)}${known(request.kind) ? ` (${plain(request.kind, 30)})` : ""}: ${Number(request.rounds) || 0} rounds, ` +
      `${Number(request.tool_calls) || 0} tool calls, ${Number(request.failures) || 0} failed, running ${Math.round((Number(request.elapsed_ms) || 0) / 1000)} s`
    : "no request running";
  const facts = [["tool_mode", "tool mode"], ["messages", "messages"], ["compactions", "compactions"], ["skills", "skills"], ["custom_tools", "custom tools"]]
    .filter(([key]) => known(agent[key])).map(([key, label]) => `${label} ${plain(agent[key], 20)}`);
  const lines = [`Agent:     ${working}${facts.length ? `; ${facts.join(", ")}` : ""}`];
  const tools = list(agent.tool_timeline).slice(-MAX_READ_TOOLS);
  if (!tools.length) return lines;
  lines.push("Recent tools (oldest first):");
  for (const item of tools.map(record)) {
    const name = `${plain(item.tool, 40) || "?"}${known(item.action) ? ` ${plain(item.action, 30)}` : ""}`;
    lines.push(`  ${clock(item.at)}  ${name.padEnd(28)} ${item.ok ? "ok    " : "FAILED"}  ${Number(item.duration_ms) || 0} ms${item.ok || !known(item.failure) ? "" : `  ${plain(item.failure, 40)}`}`);
  }
  return lines;
}

const POWERSHELL_EDITIONS = { core: "PowerShell 7", desktop: "Windows PowerShell 5.1" };

// "7.4.6 (PowerShell 7); pwsh.exe present, powershell.exe absent". Packs
// from before PowerShell 7 have only the version.
function powerShellLine(powershell) {
  const failure = plain(powershell.failure, 40);
  const state = plain(powershell.version, 30) || (failure === "not_installed" ? "not installed" : `could not be started (${failure || "unknown"})`);
  const edition = POWERSHELL_EDITIONS[powershell.edition];
  const present = (value) => value === true ? "present" : value === false ? "absent" : "unknown";
  const installed = "pwsh_installed" in powershell || "windows_powershell_installed" in powershell
    ? `; pwsh.exe ${present(powershell.pwsh_installed)}, powershell.exe ${present(powershell.windows_powershell_installed)}` : "";
  return `${state}${edition ? ` (${edition})` : ""}${installed}`;
}

// "2 write failures since start; failing now, retried later". Packs from
// before 27.1 have neither this line nor the stalls line.
function eventLogLine(health) {
  const failures = Number(health.write_failures) || 0, dropped = Number(health.dropped_lines) || 0;
  return `${failures} write failure${failures === 1 ? "" : "s"} since start` +
    `${dropped ? `, ${dropped} lines dropped` : ""}${health.capped ? ", daily log full" : ""}${health.failing ? "; failing now, retried later" : ""}`;
}

function stallsLine(stalls) {
  if (stalls.watched === false) return "not measured in this process";
  const count = Number(stalls.last_24h) || 0;
  const longest = Number(stalls.longest_ms) || 0;
  return `${count} in the last 24 h${count ? ` (longest ${(longest / 1000).toFixed(1)} s)` : ""}, ${Number(stalls.since_start) || 0} since start (this process)`;
}

function eventLine(event) {
  const fields = EVENT_FIELDS.filter((key) => known(event[key])).map((key) => `${key}=${plain(event[key], 40)}`).join(" ").slice(0, 1000);
  return `  ${clock(event.at)}  ${plain(event.event, 40) || "?"}${fields ? `  ${fields}` : ""}`;
}

// events: how many of the newest events to list (0 to 400).
export function describeDebugPack(pack, { events = DEFAULT_READ_EVENTS } = {}) {
  if (!pack || typeof pack !== "object" || !PACK_SCHEMA.test(pack.schema ?? "")) throw new Error("This is not an Orion debug pack.");
  const system = record(pack.system), running = record(pack.process), cua = record(pack.cua), powershell = record(pack.powershell);
  const lines = [
    `Orion debug pack (${plain(pack.schema, 30)})`,
    `Created:   ${plain(pack.created_at, 40)}`,
    `Version:   Orion ${plain(pack.version, 40)}, ${plain(pack.interface, 20) || "unknown"} interface, run ${plain(pack.run, 40)}`,
    ...incidentLines(pack),
    ...(known(pack.previous_run) ? [`Last run:  ${previousRunLine(record(pack.previous_run))}`] : []),
    `System:    ${plain(system.platform, 20)} ${plain(system.arch, 10)}, OS ${plain(system.os_release, 40)}, Node.js ${plain(system.node, 20)}` +
      `${known(system.electron) ? `, Electron ${plain(system.electron, 20)}` : ""}, ${Number(system.cpus) || 0} CPUs, ` +
      `${Number(system.total_memory_mb) || 0} MB memory (${Number(system.free_memory_mb) || 0} MB free)`,
    `Process:   running ${Number(running.uptime_s) || 0} s, ${Number(running.rss_mb) || 0} MB in use (${Number(running.heap_used_mb) || 0} MB JavaScript heap)`,
    `Settings:  ${pack.config_readable === false ? "the config file could not be read; " : ""}${settingsLine(pack.settings)}`,
    `Stored:    ${storedLine(pack.data_dir ?? pack.orion_dir ?? pack.wingman_dir ?? pack.edith_dir)}`,
    ...(known(pack.event_log) ? [`Event log: ${eventLogLine(record(pack.event_log))}`] : []),
    ...(known(pack.stalls) ? [`Stalls:    ${stallsLine(record(pack.stalls))}`] : []),
    ...(Array.isArray(pack.crash_dumps) ? [`Crashes:   ${crashDumpsLine(pack.crash_dumps)}`] : []),
  ];
  // Packs from 6.4 and earlier describe the Cua driver too.
  if (pack.cua && typeof pack.cua === "object") {
    lines.push(`Cua:       driver ${plain(cua.version, 40) || "unknown"}${known(record(cua.state).driver) ? `, ${plain(record(cua.state).driver, 40).replaceAll("_", " ")}` : ""}`);
  }
  if (powershell.supported_platform) lines.push(`PowerShell: ${powerShellLine(powershell)}`);
  lines.push(...agentLines(pack.agent));
  const all = [...list(pack.recent_log), ...list(pack.events)].filter((event) => event && typeof event === "object");
  const count = Math.min(MAX_READ_EVENTS, Math.max(0, Math.trunc(Number(events)) || 0));
  const shown = count ? all.slice(-count) : [];
  lines.push(`Events:    ${all.length} in the pack${shown.length ? `; the last ${shown.length}, oldest first:` : ""}`, ...shown.map(eventLine));
  lines.push(`Sources:   ${Object.keys(record(pack.sources)).length} files hashed (compare with a release to see local changes)`);
  if (known(pack.scope)) lines.push(`Scope:     ${plain(pack.scope, 400)}`);
  return `${lines.join("\n")}\n`;
}

// The decoded pack in a saved pack file.
export function readDebugPackFile(path) {
  let size;
  try { size = statSync(path).size; } catch { throw userError(`No such file: ${path}`); }
  if (size > MAX_PACK_FILE_BYTES) throw userError("That file is too large to be a debug pack.");
  try { return parseDebugPackFile(readFileSync(path, "utf8")); }
  catch { throw userError("That file does not hold a readable Orion debug pack."); }
}

// A saved pack's text, chosen by its name in listDebugPacks (never a path):
// "contents" is the plain-text summary above, "file" the pack file itself
// (what the user pastes into a report). Both are plain text.
const SAVED_PACK_NAME = /^(?:orion|wingman|edith)-debug-[A-Za-z0-9._-]{1,200}\.txt$/;
export function savedDebugPackText(name, view = "contents") {
  if (typeof name !== "string" || !SAVED_PACK_NAME.test(name)) throw userError("Unknown debug pack.");
  if (view !== "contents" && view !== "file") throw userError("Choose the pack's contents or its file.");
  const pack = listDebugPacks().find((entry) => entry.name === name);
  if (!pack) throw userError("That debug pack is no longer saved.");
  if (view === "contents") return describeDebugPack(readDebugPackFile(pack.path));
  if (pack.size > MAX_PACK_FILE_BYTES) throw userError("That file is too large to be a debug pack.");
  const text = readFileSync(pack.path, "utf8");
  if (!packBlock(text)) throw userError("That file does not hold a readable Orion debug pack.");
  return text;
}

// --- The debug command ---------------------------------------------------------
// node src/main.js debug [options] (and npm run debug -- [options]).

export const DEBUG_USAGE = [
  "debug                   save a debug pack now (metadata only) and print its path",
  "debug --list            list the saved packs, newest first",
  "debug --latest          print the newest saved pack, for sending",
  "debug --read [file]     show what a pack holds in plain text (the newest saved one without a file)",
  "      --events <n>      with --read: list the last n events (default 30)",
  "debug --run             start the terminal to reproduce a problem; saves a pack after /exit",
  "      --print           with a save: also print the new pack",
].join("\n");
const DEBUG_FLAGS = new Set(["--list", "--latest", "--read", "--events", "--run", "--print", "--help"]);

// An error whose message is written for the user and safe to print.
function userError(message) {
  return Object.assign(new Error(message), { forUser: true });
}

function newestPack() {
  const latest = listDebugPacks()[0];
  if (!latest) throw userError(`No debug packs in ${DEBUG_DIR}.`);
  return latest;
}

// The value after a flag, or null when the next argument is another flag.
function valueAfter(args, flag) {
  const value = args[args.indexOf(flag) + 1];
  return value === undefined || value.startsWith("--") ? null : value;
}

function checkDebugArguments(args) {
  const values = new Set(["--read", "--events"].filter((flag) => args.includes(flag)).map((flag) => valueAfter(args, flag)).filter((value) => value !== null));
  const unknown = args.find((argument) => !DEBUG_FLAGS.has(argument) && !values.has(argument));
  if (unknown !== undefined) throw Object.assign(userError(`Unknown debug option: ${plain(unknown, 60)}\n\n${DEBUG_USAGE}`), { usage: true });
}

function readCommand(args, write) {
  const file = valueAfter(args, "--read");
  const events = args.includes("--events") ? Number(valueAfter(args, "--events")) : DEFAULT_READ_EVENTS;
  if (!Number.isInteger(events) || events < 0) throw Object.assign(userError(`--events needs a number from 0 to ${MAX_READ_EVENTS}.`), { usage: true });
  const path = file ?? newestPack().path;
  write(`${path}\n${describeDebugPack(readDebugPackFile(path), { events })}`);
}

// write: where printed packs and listings go (stdout); note: progress lines (stderr).
export async function runDebugCli(args = process.argv.slice(2), { write = (text) => process.stdout.write(text), note = (text) => console.error(text) } = {}) {
  checkDebugArguments(args);
  if (args.includes("--help")) { write(`${DEBUG_USAGE}\n`); return; }
  if (args.includes("--list")) {
    const packs = listDebugPacks();
    write(`${packs.length ? packs.map((pack) => `${pack.modified}  ${pack.trigger}${pack.kind ? `:${pack.kind}` : ""}  ${pack.path}`).join("\n") : `No debug packs in ${DEBUG_DIR}.`}\n`);
    return;
  }
  if (args.includes("--latest")) { write(readFileSync(newestPack().path, "utf8")); return; }
  if (args.includes("--read")) { readCommand(args, write); return; }
  if (args.includes("--run")) {
    note("Debug capture active. Reproduce the problem, then /exit. No conversation content is captured.");
    try { await (await import("./cli.js")).start(); }
    catch (error) { recordDiagnostic("debug_session_failure", { error }); }
  }
  const pack = await collectDebugPack();
  const path = saveDebugPack(pack);
  if (args.includes("--print")) write(formatDebugPack(pack));
  note(`Debug pack saved: ${path}\nSee what it holds with: debug --read   Print it for sending with: debug --latest`);
}

// Prints why the debug command failed and sets the exit code (2: wrong usage).
// Only messages written for the user are printed; any other error is named
// by its category, since its text could carry local details.
export function reportDebugFailure(error, note = (text) => console.error(text)) {
  note(error?.forUser ? error.message : `Debug collection failed: ${failureKind(error)}`);
  process.exitCode = error?.usage ? 2 : 1;
}

if (isEntryPoint(import.meta.url)) runDebugCli().catch((error) => reportDebugFailure(error));
