// Safe changes: plan, snapshot, preview, apply (with verification), roll back,
// and a durable change log. Each change is a record directory:
//
//   ~/.edith/changes/CHG-YYYYMMDD-NNN/
//     change.json          title, reason, host, targets, status, history
//     scripts/             apply.ps1, verify.ps1, rollback.ps1 (optional),
//                          run-*.ps1 (what actually ran) and restore-*.ps1
//     before/ after/ restored/   per-target state JSON + raw artifacts
//                          (.reg export, file copy, task XML, secedit .inf...)
//     logs/                full output of every script run
//     diff.json            before -> after differences
//
// Statuses: planned, applying, applied, verify_failed, failed, rolling_back,
// rolled_back, rollback_failed. Targets are local for now; records carry a
// host field ("localhost") so remote execution can be added later.
// Windows only: every program here is PowerShell (see changes-powershell.js).
import { closeSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { join, win32 } from "node:path";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { CONFIG_DIR } from "./constants.js";
import { runPowerShellScript } from "./powershell-run.js";
import { POWERSHELL_EXECUTABLE, powerShellArguments, encodePowerShellCommand } from "./shell.js";
import { classifyCommand, describeRisk, isSystemPath } from "./command-safety.js";
import { writeOutputFile } from "./output-files.js";
import { recordDiagnostic } from "./diagnostics.js";
import { snapshotProgram, restoreProgram, analyzeProgram, ELEVATION_PROGRAM } from "./changes-powershell.js";

export const TARGET_TYPES = ["registry", "service", "file", "scheduled_task", "firewall_rule", "local_policy", "windows_feature", "custom"];
const APPLYABLE = new Set(["planned", "failed"]);
const ROLLBACKABLE = new Set(["applied", "verify_failed", "failed", "applying", "rolling_back", "rollback_failed"]);
const ID_PATTERN = /^CHG-\d{8}-\d{3,}$/;
const MAX_TARGETS = 25;
const MAX_SCRIPT_CHARS = 64_000;
const SNAPSHOT_TIMEOUT_MS = 180_000;
const DEFAULT_APPLY_TIMEOUT_S = 600;
const VERIFY_TIMEOUT_MS = 180_000;
const HEAD_CHARS = 6_000;
const TAIL_CHARS = 6_000;
const MAX_ENCODED_COMMAND = 24_000;
const WINDOWS_ONLY = "Safe changes (change_*) currently support Windows only.";

export function changesDir() { return join(CONFIG_DIR, "changes"); }

// ---------------------------------------------------------------------------
// Runners. The local runner runs as EDITH's own user. An admin helper can
// install an elevated runner with the same two methods; it is used for
// changes that need admin when EDITH itself is not elevated.

const localRunner = {
  runProgram: (script, { timeoutMs, signal } = {}) => runPowerShellScript(script, timeoutMs, signal),
  runScript: (options) => runScriptProcess(options),
};
let elevatedRunner = null;
let elevationOverride = null;
let elevationCache;

export function setElevatedRunner(runner) { elevatedRunner = runner ?? null; }
// Tests (and the future admin helper) may answer the elevation question.
export function setElevationProbe(probe) { elevationOverride = probe ?? null; elevationCache = undefined; }

export async function isElevated(signal) {
  if (elevationOverride) return Boolean(await elevationOverride());
  if (elevationCache === undefined) {
    const reply = await runProgram(localRunner, ELEVATION_PROGRAM, { timeoutMs: 30_000, signal });
    if (!reply.ok) return false;
    elevationCache = reply.result === true;
  }
  return elevationCache;
}

async function runnerFor(record, signal) {
  const elevated = await isElevated(signal);
  if (record.requires_admin && !elevated && elevatedRunner) return { runner: elevatedRunner, elevated, via: "elevated-runner" };
  return { runner: localRunner, elevated, via: "local" };
}

function needsAdminError(record) {
  const targets = record.targets.filter((target) => target.needs_admin).map((target) => target.label);
  return {
    error: `${record.id} needs administrator rights (${targets.join("; ")}), and EDITH is not running elevated. Nothing was changed. `
      + "Restart EDITH as administrator (or run the steps in an elevated session) and try again.",
    needs_admin: true, not_executed: true,
  };
}

// Runs one generated program and parses its @@EDITH@@ JSON reply.
async function runProgram(runner, script, { timeoutMs = SNAPSHOT_TIMEOUT_MS, signal } = {}) {
  const reply = await runner.runProgram(script, { timeoutMs, signal });
  if (reply?.error) return { ok: false, error: reply.error, outcome_unknown: reply.outcome_unknown === true };
  const text = String(reply?.stdout ?? "");
  const marker = text.lastIndexOf("@@EDITH@@");
  if (marker < 0) return { ok: false, error: `Unexpected PowerShell reply: ${text.trim().slice(0, 300) || "(empty)"}` };
  try { return JSON.parse(text.slice(marker + 9)); }
  catch { return { ok: false, error: `Unreadable PowerShell reply: ${text.slice(marker + 9, marker + 309)}` }; }
}

// Large inputs (scripts) go through a JSON file: -EncodedCommand is limited
// by the command-line length.
async function runProgramWithArgsFile(build, args, options) {
  const argsFile = join(tmpdir(), `edith-change-${randomUUID()}.json`);
  writeFileSync(argsFile, JSON.stringify(args), { mode: 0o600 });
  try { return await runProgram(localRunner, build({ args_file: argsFile }), options); }
  finally { rmSync(argsFile, { force: true }); }
}

// Apply, verify and rollback scripts stop at the first error. A preview keeps
// going: under -WhatIf nothing is created, so later steps often fail.
export function scriptPreamble({ whatIf = false } = {}) {
  return [
    whatIf ? "$ErrorActionPreference = 'Continue'" : "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    "$ConfirmPreference = 'None'",
    "try { [Console]::OutputEncoding = New-Object Text.UTF8Encoding $false } catch {}",
    ...(whatIf ? ["$WhatIfPreference = $true"] : []),
    "# ---- change script ----", "",
  ].join("\r\n");
}

const XML_ENTITIES = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };

// powershell.exe -EncodedCommand writes errors and warnings to a redirected
// stderr as CLIXML; this turns them back into readable lines.
export function decodeCliXml(textValue) {
  if (!textValue.startsWith("#< CLIXML")) return textValue;
  const lines = [];
  for (const match of textValue.matchAll(/<S S="(\w+)">([\s\S]*?)<\/S>/g)) {
    const body = match[2].replace(/&(lt|gt|amp|quot|apos);/g, (_, name) => XML_ENTITIES[name])
      .replace(/_x([0-9A-Fa-f]{4})_/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
    const stream = match[1].toLowerCase();
    lines.push(stream === "error" ? body : `${stream.toUpperCase()}: ${body}`);
  }
  return lines.join("");
}

function killTree(child) {
  try { spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" }).on("error", () => {}); } catch {}
  try { child.kill(); } catch {}
}

// Runs a change script in its own powershell.exe, streaming all output to
// logPath. Resolves { exit_code, output_head, output_tail, bytes } or an
// error with timed_out / cancelled / not_executed.
export function runScriptProcess({ script, scriptPath, logPath, timeoutMs = DEFAULT_APPLY_TIMEOUT_S * 1000, signal }) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve({ error: "Cancelled before the script started; nothing executed.", not_executed: true });
    writeFileSync(scriptPath, `\uFEFF${script}`, { mode: 0o600 });
    const args = encodePowerShellCommand(script).length <= MAX_ENCODED_COMMAND
      ? powerShellArguments(script)
      : ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", scriptPath];
    const fd = openSync(logPath, "w", 0o600);
    let head = "", tail = "", bytes = 0, stopped = "", settled = false, timer = null, onAbort = null;
    const stderrChunks = [];
    let stderrBytes = 0;
    const collect = (chunk) => {
      try { writeSync(fd, chunk); } catch {}
      bytes += chunk.length;
      const textValue = chunk.toString("utf8");
      if (head.length < HEAD_CHARS) head += textValue.slice(0, HEAD_CHARS - head.length);
      tail = (tail + textValue).slice(-TAIL_CHARS);
    };
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (onAbort) signal?.removeEventListener("abort", onAbort);
      const errors = decodeCliXml(Buffer.concat(stderrChunks).toString("utf8")).trim();
      if (errors) collect(Buffer.from(`${bytes ? "\r\n" : ""}---- errors and warnings ----\r\n${errors}\r\n`, "utf8"));
      try { closeSync(fd); } catch {}
      resolve({ ...result, output_head: head, output_tail: bytes > HEAD_CHARS ? tail : "", bytes });
    };
    let child;
    try { child = spawn(POWERSHELL_EXECUTABLE, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }); }
    catch (error) { return finish({ error: `Could not start ${POWERSHELL_EXECUTABLE}: ${error.message}`, not_executed: true }); }
    child.stdout.on("data", collect);
    // stderr is CLIXML under -EncodedCommand; it is decoded once complete.
    child.stderr.on("data", (chunk) => {
      if (stderrBytes < 8 * 1024 * 1024) stderrChunks.push(chunk);
      stderrBytes += chunk.length;
    });
    const stop = (reason) => { stopped = reason; killTree(child); };
    timer = setTimeout(() => stop("timed_out"), timeoutMs);
    onAbort = () => stop("cancelled");
    signal?.addEventListener("abort", onAbort, { once: true });
    child.on("error", (error) => finish({ error: `Could not start ${POWERSHELL_EXECUTABLE}: ${error.message}`, not_executed: true }));
    child.on("close", (code) => {
      if (stopped === "timed_out") return finish({ error: `The script timed out after ${Math.round(timeoutMs / 1000)} s and was stopped; it may have partly run.`, timed_out: true, exit_code: code });
      if (stopped === "cancelled") return finish({ error: "Cancelled while the script was running; it may have partly run.", cancelled: true, exit_code: code });
      finish({ exit_code: code });
    });
  });
}

// ---------------------------------------------------------------------------
// Validation

const HIVES = {
  HKLM: "HKLM", HKEY_LOCAL_MACHINE: "HKLM", HKCU: "HKCU", HKEY_CURRENT_USER: "HKCU",
  HKCR: "HKCR", HKEY_CLASSES_ROOT: "HKCR", HKU: "HKU", HKEY_USERS: "HKU", HKCC: "HKCC", HKEY_CURRENT_CONFIG: "HKCC",
};

export function normalizeRegistryPath(input) {
  const text = String(input ?? "").trim().replace(/\//g, "\\").replace(/^Registry::/i, "").replace(/\\+$/, "");
  const match = text.match(/^([A-Za-z_]+):?\\+(.+)$/);
  const hive = match && HIVES[match[1].toUpperCase()];
  if (!hive) throw new Error(`Registry path "${input}" must start with a hive such as HKLM:\\ or HKCU:\\ and name a key below it.`);
  const subkey = match[2].replace(/\\{2,}/g, "\\");
  if (/[*?]/.test(subkey)) throw new Error(`Registry path "${input}" must not contain wildcards.`);
  if (hive === "HKLM" && /^(SAM|SECURITY)(\\|$)/i.test(subkey)) throw new Error(`${hive}\\${subkey} holds credentials and is not supported.`);
  return { hive, subkey, reg_path: `${hive}\\${subkey}` };
}

const text = (value) => typeof value === "string" ? value.trim() : "";
const noControl = (value) => !/[\u0000-\u001f]/.test(value);

function normalizeTarget(raw, index) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`targets[${index}] must be an object.`);
  const type = raw.type;
  if (!TARGET_TYPES.includes(type)) throw new Error(`targets[${index}].type must be one of ${TARGET_TYPES.join(", ")}.`);
  const named = (field, pattern = /^.{1,256}$/) => {
    const value = text(raw[field]);
    if (!value || !pattern.test(value) || !noControl(value)) throw new Error(`targets[${index}] (${type}) needs a valid ${field}.`);
    return value;
  };
  switch (type) {
    case "registry": {
      const key = normalizeRegistryPath(named("path", /^.{1,1024}$/));
      return { index, type, path: key.reg_path, ...key, label: `registry ${key.reg_path}`, needs_admin: key.hive !== "HKCU" };
    }
    case "service": {
      const name = named("name", /^[^\\/"]{1,256}$/);
      return { index, type, name, label: `service ${name}`, needs_admin: true };
    }
    case "file": {
      const value = named("path", /^.{1,1024}$/);
      if (!win32.isAbsolute(value) || !/^([a-zA-Z]:\\|\\\\)/.test(value.replace(/\//g, "\\"))) throw new Error(`targets[${index}].path must be an absolute Windows file path.`);
      if (/[*?]/.test(value)) throw new Error(`targets[${index}].path must not contain wildcards.`);
      const path = win32.normalize(value);
      return { index, type, path, label: `file ${path}`, needs_admin: isSystemPath(path) };
    }
    case "scheduled_task": {
      const path = named("path", /^\\[^*?]{0,512}[^\\]$/);
      return { index, type, path, label: `scheduled_task ${path}`, needs_admin: path.lastIndexOf("\\") !== 0 };
    }
    case "firewall_rule": {
      const name = named("name");
      return { index, type, name, label: `firewall_rule ${name}`, needs_admin: true };
    }
    case "local_policy":
      return { index, type, label: "local_policy (security policy + audit policy)", needs_admin: true };
    case "windows_feature": {
      const name = named("name", /^[\w.-]{1,128}$/);
      return { index, type, name, label: `windows_feature ${name}`, needs_admin: true };
    }
    case "custom": {
      const readCommand = typeof raw.read_command === "string" ? raw.read_command.trim() : "";
      if (!readCommand || readCommand.length > 4000) throw new Error(`targets[${index}] (custom) needs a read_command (PowerShell, up to 4000 characters) that prints the current state.`);
      const firstLine = readCommand.split(/\r?\n/, 1)[0];
      return { index, type, read_command: readCommand, label: `custom ${firstLine.length > 80 ? `${firstLine.slice(0, 77)}...` : firstLine}`, needs_admin: raw.requires_admin === true };
    }
  }
  throw new Error(`targets[${index}] has an unsupported type.`);
}

function checkScript(name, value, required) {
  if (value === undefined || value === null || value === "") {
    if (required) throw new Error(`${name} is required.`);
    return "";
  }
  if (typeof value !== "string" || !value.trim()) throw new Error(`${name} must be a non-empty PowerShell script.`);
  if (value.length > MAX_SCRIPT_CHARS) throw new Error(`${name} is longer than ${MAX_SCRIPT_CHARS} characters.`);
  return value;
}

// Validates change_plan arguments; returns the normalized plan or throws.
export function validatePlan(args = {}) {
  const title = text(args.title);
  const reason = text(args.reason);
  if (!title || title.length > 200) throw new Error("title is required (up to 200 characters).");
  if (!reason || reason.length > 2000) throw new Error("reason is required (up to 2000 characters).");
  const host = text(args.host) || "localhost";
  if (!/^(localhost|\.|127\.0\.0\.1)$/i.test(host)) throw new Error("Only local changes are supported for now; plan with host \"localhost\".");
  if (!Array.isArray(args.targets) || !args.targets.length) throw new Error("targets must list at least one target.");
  if (args.targets.length > MAX_TARGETS) throw new Error(`A change may have at most ${MAX_TARGETS} targets; split it.`);
  const targets = args.targets.map(normalizeTarget);
  if (targets.filter((target) => target.type === "local_policy").length > 1) throw new Error("List local_policy at most once.");
  const apply = checkScript("apply_script", args.apply_script, true);
  const verify = checkScript("verify_script", args.verify_script, true);
  const rollback = checkScript("rollback_script", args.rollback_script, false);
  if (!rollback && targets.some((target) => target.type === "custom")) {
    throw new Error("custom targets cannot be restored from a snapshot; provide a rollback_script.");
  }
  let timeoutSeconds = DEFAULT_APPLY_TIMEOUT_S;
  if (args.timeout_seconds !== undefined) {
    timeoutSeconds = Number(args.timeout_seconds);
    if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 10 || timeoutSeconds > 3600) throw new Error("timeout_seconds must be an integer from 10 to 3600.");
  }
  return { title, reason, host: "localhost", targets, scripts: { apply, verify, rollback }, timeout_seconds: timeoutSeconds };
}

// ---------------------------------------------------------------------------
// Record storage

export function isChangeId(id) { return typeof id === "string" && ID_PATTERN.test(id); }
const recordDir = (id) => join(changesDir(), id);
const nowIso = () => new Date().toISOString();

function localDay(date = new Date()) {
  const pad = (value) => String(value).padStart(2, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`;
}

// Reserves the next CHG-YYYYMMDD-NNN by creating its directory (atomic, so
// two chats planning at once never share an id).
function reserveId(now = new Date()) {
  const root = changesDir();
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const prefix = `CHG-${localDay(now)}-`;
  for (let attempt = 0; attempt < 100; attempt++) {
    const used = readdirSync(root).filter((name) => name.startsWith(prefix)).map((name) => Number(name.slice(prefix.length))).filter(Number.isInteger);
    const id = `${prefix}${String((used.length ? Math.max(...used) : 0) + 1 + attempt).padStart(3, "0")}`;
    try { mkdirSync(join(root, id), { mode: 0o700 }); return id; }
    catch (error) { if (error.code !== "EEXIST") throw error; }
  }
  throw new Error("Could not reserve a change id.");
}

export function loadRecord(id) {
  if (!isChangeId(id)) throw new Error("id must be a change id like CHG-20260115-001.");
  let raw;
  try { raw = readFileSync(join(recordDir(id), "change.json"), "utf8"); }
  catch (error) { if (error.code === "ENOENT") throw new Error(`No change record ${id}. List changes with change_log.`); throw error; }
  return JSON.parse(raw);
}

function saveRecord(record) {
  record.updated_at = nowIso();
  const path = join(recordDir(record.id), "change.json");
  const temporary = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporary, path);
}

function addHistory(record, event, extra = {}) {
  record.history.push({ at: nowIso(), event, status: record.status, ...extra });
  if (record.history.length > 200) record.history.splice(0, record.history.length - 200);
}

const readScript = (id, name) => {
  try { return readFileSync(join(recordDir(id), "scripts", `${name}.ps1`), "utf8"); } catch { return ""; }
};

// One operation at a time per change id, across this process's chats.
const locks = new Map();
async function withLock(id, work) {
  const previous = locks.get(id) ?? Promise.resolve();
  let release;
  const mine = new Promise((resolve) => { release = resolve; });
  const chained = previous.then(() => mine);
  locks.set(id, chained);
  await previous;
  try { return await work(); }
  finally { release(); if (locks.get(id) === chained) locks.delete(id); }
}

// Runs a change operation: Windows only, valid id, serialized per id, and
// errors become { error } results.
async function changeOperation(args, work) {
  if (process.platform !== "win32") return { error: WINDOWS_ONLY };
  const id = text(args?.id);
  if (!isChangeId(id)) return { error: "id must be a change id like CHG-20260115-001." };
  try { return await withLock(id, () => work(loadRecord(id))); }
  catch (error) { return { error: error.message }; }
}

// ---------------------------------------------------------------------------
// Script checks

async function externalScriptCheck(scripts) {
  let checker;
  try { ({ checkScript: checker } = await import("./script-check.js")); } catch { return null; }
  if (typeof checker !== "function") return null;
  const results = {};
  for (const [name, script] of Object.entries(scripts)) {
    if (!script) continue;
    try { results[name] = await checker({ text: script, target_version: "5.1" }); }
    catch (error) { results[name] = { error: error.message }; }
  }
  return results;
}

const externalCheckFailed = (result) => result && typeof result === "object" && (result.ok === false || result.valid === false);

// Parses scripts with PowerShell's own parser; for names in classify, also
// lists every command, method call and redirection.
async function analyzeScripts(scripts, classify = [], signal) {
  const outPath = join(tmpdir(), `edith-change-analysis-${randomUUID()}.json`);
  try {
    const reply = await runProgramWithArgsFile(analyzeProgram, { scripts, classify, out_path: outPath }, { timeoutMs: 60_000, signal });
    if (!reply.ok) return { error: `Could not parse the scripts: ${reply.error}` };
    return { result: JSON.parse(readFileSync(outPath, "utf8").replace(/^\uFEFF/, "")) };
  } catch (error) {
    return { error: `Could not parse the scripts: ${error.message}` };
  } finally { rmSync(outPath, { force: true }); }
}

function scriptRisk(script) {
  return script ? classifyCommand(script, { shell: "powershell" }).findings : [];
}

// ---------------------------------------------------------------------------
// change_plan

export async function planChange(args = {}, { agentId, signal } = {}) {
  if (process.platform !== "win32") return { error: WINDOWS_ONLY };
  let plan;
  try { plan = validatePlan(args); } catch (error) { return { error: error.message }; }
  const scripts = Object.fromEntries(Object.entries(plan.scripts).filter(([, value]) => value));
  const analysis = await analyzeScripts(scripts, [], signal);
  if (analysis.error) return { error: analysis.error };
  const parseErrors = Object.entries(analysis.result).flatMap(([name, item]) => (item.parse_errors ?? []).map((message) => `${name}_script ${message}`));
  if (parseErrors.length) return { error: "The scripts have PowerShell syntax errors; nothing was recorded.", parse_errors: parseErrors };
  const scriptCheck = await externalScriptCheck(scripts);
  const failedChecks = Object.entries(scriptCheck ?? {}).filter(([, result]) => externalCheckFailed(result)).map(([name]) => name);
  if (failedChecks.length) return { error: `Script check failed for ${failedChecks.join(", ")}; nothing was recorded.`, script_check: scriptCheck };

  const id = reserveId();
  const dir = recordDir(id);
  for (const sub of ["scripts", "logs"]) mkdirSync(join(dir, sub), { mode: 0o700 });
  for (const [name, script] of Object.entries(scripts)) writeFileSync(join(dir, "scripts", `${name}.ps1`), script, { mode: 0o600 });
  const risk = scriptRisk(plan.scripts.apply);
  const record = {
    id, version: 1, title: plan.title, reason: plan.reason, host: plan.host,
    created_at: nowIso(), updated_at: nowIso(), ...(agentId ? { agent: String(agentId) } : {}),
    status: "planned",
    targets: plan.targets,
    requires_admin: plan.targets.some((target) => target.needs_admin),
    timeout_seconds: plan.timeout_seconds,
    scripts: { apply: "scripts/apply.ps1", verify: "scripts/verify.ps1", rollback: plan.scripts.rollback ? "scripts/rollback.ps1" : null },
    risk: risk.map(({ category, label }) => ({ category, label })),
    ...(scriptCheck ? { script_check: scriptCheck } : {}),
    snapshots: {},
    history: [],
  };
  addHistory(record, "planned");
  saveRecord(record);
  recordDiagnostic("change", { action: "plan", outcome: "planned", count: plan.targets.length });
  const elevated = await isElevated(signal);
  return {
    action: "change_planned", id, status: record.status, record_path: dir,
    targets: plan.targets.map((target) => target.label),
    requires_admin: record.requires_admin, elevated,
    ...(record.requires_admin && !elevated ? { warning: `This change needs administrator rights and EDITH is not elevated${elevatedRunner ? "; an elevated helper will be used" : "; apply will be refused until EDITH runs as administrator"}.` } : {}),
    rollback: plan.scripts.rollback ? "rollback_script provided" : "generated from the before snapshot",
    ...(risk.length ? { risk: describeRisk(risk) } : {}),
    ...(scriptCheck ? { script_check: scriptCheck } : {}),
    next: `change_snapshot {"id":"${id}","phase":"before"}, then change_preview, then change_apply (asks for approval, verifies, keeps an after snapshot).`,
  };
}

// ---------------------------------------------------------------------------
// Snapshots

function artifactName(target) {
  const prefix = `t${target.index}-${target.type}`;
  return {
    registry: `${prefix}.reg`, service: `${prefix}-qc.txt`, file: `${prefix}.bin`, scheduled_task: `${prefix}.xml`,
    firewall_rule: `${prefix}-rule.json`, local_policy: prefix, windows_feature: `${prefix}.txt`, custom: `${prefix}-output.txt`,
  }[target.type];
}

const statePath = (id, phase, target) => join(recordDir(id), phase, `t${target.index}-${target.type}.json`);

function targetArgs(target) {
  const { hive, subkey, reg_path: regPath, path, name, read_command: readCommand } = target;
  return { hive, subkey, reg_path: regPath, path, name, read_command: readCommand };
}

export function readState(id, phase, target) {
  try { return JSON.parse(readFileSync(statePath(id, phase, target), "utf8").replace(/^\uFEFF/, "")); } catch { return null; }
}

async function takeSnapshot(record, phase, { signal, runner }) {
  const dir = join(recordDir(record.id), phase);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const elevated = await isElevated(signal);
  const results = [];
  for (const target of record.targets) {
    if (signal?.aborted) break;
    const args = { ...targetArgs(target), state_path: statePath(record.id, phase, target), artifact: join(dir, artifactName(target)) };
    const reply = await runProgram(runner, snapshotProgram(target.type, args), { signal });
    const needsAdmin = reply.ok && reply.result?.needs_admin === true;
    results.push({
      index: target.index, label: target.label, ok: reply.ok === true && !needsAdmin,
      ...(reply.ok ? { summary: reply.result } : { error: reply.error }),
      ...(needsAdmin ? { needs_admin: true, error: "Reading this target needs administrator rights." } : {}),
    });
  }
  const summary = { at: nowIso(), elevated, complete: results.length === record.targets.length && results.every((result) => result.ok), targets: results };
  record.snapshots[phase] = summary;
  addHistory(record, `snapshot_${phase}`, { complete: summary.complete });
  saveRecord(record);
  return summary;
}

export async function snapshotChange(args = {}, { signal } = {}) {
  return changeOperation(args, async (record) => {
    const phase = args.phase;
    if (!["before", "after"].includes(phase)) return { error: 'phase must be "before" or "after".' };
    if (phase === "before" && record.status !== "planned") {
      return { error: `${record.id} is ${record.status}; its before snapshot is locked once a change has been applied.` };
    }
    if (phase === "after" && record.status === "planned") return { error: `${record.id} has not been applied yet; take a before snapshot instead.` };
    const { runner } = await runnerFor(record, signal);
    const summary = await takeSnapshot(record, phase, { signal, runner });
    recordDiagnostic("change", { action: `snapshot_${phase}`, outcome: summary.complete ? "complete" : "incomplete", count: summary.targets.length });
    const result = { action: "change_snapshot", id: record.id, phase, complete: summary.complete, elevated: summary.elevated, targets: summary.targets, snapshot_path: join(recordDir(record.id), phase) };
    if (phase === "after" && record.snapshots.before) {
      const diff = computeDiff(record, "before", "after");
      writeDiff(record, diff);
      result.diff = boundedDiff(diff);
    }
    if (summary.targets.some((target) => target.needs_admin)) result.warning = "Some targets need administrator rights to read; run EDITH as administrator for a complete snapshot.";
    return result;
  });
}

// ---------------------------------------------------------------------------
// Diff: each state is flattened into field -> text, then compared.

const TEXT_FIELDS = { scheduled_task: "xml", custom: "output" };

function flattenState(type, state) {
  const out = new Map();
  if (!state) return out;
  if (state.available === false) { out.set("(snapshot)", "needs admin"); return out; }
  if (state.exists === false) { out.set("exists", "false"); return out; }
  const put = (field, value) => out.set(field, Array.isArray(value) ? value.join(", ") : value === null || value === undefined ? "" : String(value));
  switch (type) {
    case "registry":
      put("exists", true);
      for (const key of state.keys ?? []) {
        const keyName = key.key ? key.key : "(key)";
        put(`[${keyName}]`, key.error ? `unreadable: ${key.error}` : "present");
        for (const value of key.values ?? []) put(`[${keyName}] ${value.name || "(default)"}`, `${value.kind}: ${Array.isArray(value.data) ? JSON.stringify(value.data) : value.data}`);
      }
      break;
    case "local_policy":
      for (const [key, value] of Object.entries(state.policy ?? {})) put(`policy ${key}`, value);
      for (const [key, value] of Object.entries(state.audit ?? {})) put(`audit ${key}`, value);
      break;
    default:
      for (const [field, value] of Object.entries(state)) {
        if (["type", "copied", "truncated", "audit_error"].includes(field)) continue;
        if (type === "scheduled_task" && field === "state") continue; // Ready/Running is not configuration
        put(field, value);
      }
  }
  return out;
}

const clip = (value, limit = 200) => {
  const string = String(value ?? "");
  return string.length > limit ? `${string.slice(0, limit - 3)}...` : string;
};

function textChange(field, before, after) {
  const beforeLines = String(before ?? "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const afterLines = String(after ?? "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const beforeSet = new Set(beforeLines), afterSet = new Set(afterLines);
  return {
    field, before: `${beforeLines.length} lines`, after: `${afterLines.length} lines`,
    removed: beforeLines.filter((line) => !afterSet.has(line)).slice(0, 20).map((line) => clip(line)),
    added: afterLines.filter((line) => !beforeSet.has(line)).slice(0, 20).map((line) => clip(line)),
  };
}

export function diffStates(type, before, after) {
  if (!before || !after) return { comparable: false, changes: [] };
  const a = flattenState(type, before), b = flattenState(type, after);
  const textField = TEXT_FIELDS[type];
  const changes = [];
  for (const field of new Set([...a.keys(), ...b.keys()])) {
    const from = a.get(field), to = b.get(field);
    if (from === to) continue;
    if (field === textField) changes.push(textChange(field, from, to));
    else changes.push({ field, before: from === undefined ? null : from, after: to === undefined ? null : to });
  }
  return { comparable: true, changes };
}

export function computeDiff(record, fromPhase, toPhase) {
  const targets = record.targets.map((target) => {
    const { comparable, changes } = diffStates(target.type, readState(record.id, fromPhase, target), readState(record.id, toPhase, target));
    return { index: target.index, label: target.label, comparable, changes };
  });
  return { from: fromPhase, to: toPhase, at: nowIso(), count: targets.reduce((sum, target) => sum + target.changes.length, 0), targets };
}

function writeDiff(record, diff) {
  writeFileSync(join(recordDir(record.id), "diff.json"), `${JSON.stringify(diff, null, 2)}\n`, { mode: 0o600 });
  record.diff = { file: "diff.json", count: diff.count, at: diff.at };
}

function readDiff(id) {
  try { return JSON.parse(readFileSync(join(recordDir(id), "diff.json"), "utf8")); } catch { return null; }
}

// Diff for a tool result: values clipped, at most 30 changes per target.
function boundedDiff(diff) {
  return {
    count: diff.count,
    targets: diff.targets.map((target) => ({
      label: target.label, comparable: target.comparable, changes: target.changes.length,
      details: target.changes.slice(0, 30).map((change) => ({ ...change, before: change.before === null ? null : clip(change.before), after: change.after === null ? null : clip(change.after) })),
    })),
  };
}

// ---------------------------------------------------------------------------
// Running the record's scripts

const stamp = () => new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "");

async function runRecordScript(record, name, { signal, runner, whatIf = false, timeoutMs }) {
  const dir = recordDir(record.id);
  mkdirSync(join(dir, "logs"), { recursive: true, mode: 0o700 });
  const label = whatIf ? "preview" : name;
  const logPath = join(dir, "logs", `${label}-${stamp()}-${randomUUID().slice(0, 4)}.log`);
  const started = Date.now();
  const result = await runner.runScript({
    script: scriptPreamble({ whatIf }) + readScript(record.id, name),
    scriptPath: join(dir, "scripts", `run-${label}.ps1`), logPath, timeoutMs, signal,
  });
  return { ...result, log: logPath, duration_ms: Date.now() - started };
}

function scriptSummary(run) {
  return {
    exit_code: run.exit_code ?? null, ...(run.error ? { error: run.error } : {}),
    output: run.output_tail ? `${run.output_head}\n...\n${run.output_tail}` : run.output_head ?? "",
    log: run.log,
  };
}

const passed = (run) => run.exit_code === 0 && !run.error;

function saveOutputFile(kind, runs) {
  const body = runs.filter(([, run]) => run?.log).map(([title, run]) => {
    let content = "";
    try { content = readFileSync(run.log, "utf8"); } catch { content = "(log unavailable)"; }
    return `===== ${title} (exit ${run.exit_code ?? "none"}) =====\n${content}`;
  }).join("\n\n");
  try { return writeOutputFile({ kind, text: body }).path; } catch { return undefined; }
}

// ---------------------------------------------------------------------------
// change_preview: -WhatIf where PowerShell honors it, refusal otherwise.

const READ_ONLY_VERBS = new Set(["get", "test", "find", "search", "select", "measure", "compare", "convertfrom", "convertto", "format", "where", "foreach", "sort", "group", "join", "split", "resolve", "trace", "wait", "watch"]);
const READ_ONLY_CMDLETS = new Set([
  "write-host", "write-output", "write-verbose", "write-warning", "write-debug", "write-information", "write-error", "write-progress",
  "out-null", "out-string", "out-host", "out-default", "start-sleep", "new-object", "new-timespan", "new-guid",
  "import-module", "import-csv", "import-clixml", "import-powershelldatafile", "import-localizeddata",
]);
const MUTATING_STATIC = /^(Set|Write|Delete|Create|Remove|Add|Save|Kill|Start|Stop|Copy|Move|Replace|Append|Commit|Install|Uninstall|Register|Invoke|Execute|Put|Post|Send|Change|Modify|Update|Grant|Revoke|Reset|Restart|Shutdown|Enable|Disable|Rename|Clear|Import|Encrypt|Decrypt|Purge|Flush)/i;
const MUTATING_INSTANCE = /^(Set|Write|Delete|Create|Save|Kill|Start|Stop|Copy|Move|Append|Commit|Install|Uninstall|Register|Invoke|Execute|Put|Change|Modify|Grant|Revoke|Reset|Restart|Shutdown|Enable|Disable|Rename|Import|Encrypt|Decrypt|Purge|Flush)/i;
const IN_MEMORY_ACL = /(AccessRule|AuditRule|AccessRuleProtection|AuditRuleProtection|Owner|Group|SecurityDescriptorSddlForm)$/i;
const SC_READ = new Set(["query", "queryex", "qc", "qdescription", "qfailure", "qfailureflag", "qsidtype", "qprivs", "qtriggerinfo", "qpreferrednode", "qmanagedaccount", "qprotection", "sdshow", "getdisplayname", "getkeyname", "enumdepend", "showsid"]);

function readOnlyNative(name, args) {
  const a = (args ?? []).map((arg) => String(arg).replace(/^['"]|['"]$/g, "").toLowerCase());
  const flags = a.filter((arg) => arg.startsWith("/"));
  switch (name) {
    case "reg": return a[0] === "query";
    case "sc": return SC_READ.has(a[0]);
    case "auditpol": return /^\/(get|list)/.test(a[0] ?? "");
    case "netsh": return a.includes("show") && !a.some((arg) => /^(set|add|delete|reset|dump|install|uninstall)$/.test(arg));
    case "whoami": case "hostname": case "where": case "findstr": case "systeminfo": return true;
    case "ipconfig": return a.every((arg) => arg === "/all" || arg === "/displaydns");
    case "icacls": return a.length > 0 && flags.every((arg) => /^\/(t|c|l|q)$/.test(arg));
    case "dism": return flags.some((arg) => arg.startsWith("/get-")) && flags.every((arg) => /^\/(online|english|get-|format:|featurename:|packagename:|capabilityname:|image:)/.test(arg));
    case "bcdedit": return a.length === 0 || a[0] === "/enum";
    case "gpresult": return !flags.some((arg) => /^\/(h|x)$/.test(arg));
    default: return false;
  }
}

// One parsed command -> { blocking, whatif, reason }.
export function classifyPreviewCommand(command) {
  const name = String(command.name ?? "");
  const lower = name.toLowerCase().replace(/\.exe$/, "");
  const verb = lower.includes("-") ? lower.split("-")[0] : "";
  switch (command.kind) {
    case "dynamic": return { blocking: true, reason: "the command name is computed at run time, so EDITH cannot tell whether it honors -WhatIf" };
    case "unknown": return { blocking: true, reason: `"${name}" was not found on this machine, so EDITH cannot tell whether it honors -WhatIf` };
    case "script_function": return { blocking: false, reason: "function defined in the script (its body is checked too)" };
    case "native": return readOnlyNative(lower, command.args)
      ? { blocking: false, reason: "read-only use of a native command" }
      : { blocking: true, native: true, reason: `${name} is a native command; native commands ignore -WhatIf and would really run` };
    case "whatif": return command.whatif_disabled
      ? { blocking: true, reason: "-WhatIf:$false overrides the preview" }
      : { blocking: false, whatif: true, reason: "honors -WhatIf" };
    case "cmdlet": return READ_ONLY_CMDLETS.has(lower) || READ_ONLY_VERBS.has(verb)
      ? { blocking: false, reason: "read-only cmdlet" }
      : { blocking: true, reason: `${name} has no -WhatIf support, so it would really run` };
    case "static_method": return MUTATING_STATIC.test(name)
      ? { blocking: true, reason: ".NET method calls ignore -WhatIf" }
      : { blocking: false, reason: "read-only .NET call" };
    case "method": return MUTATING_INSTANCE.test(name) && !IN_MEMORY_ACL.test(name)
      ? { blocking: true, reason: ".NET method calls ignore -WhatIf" }
      : { blocking: false, reason: "method call on an in-memory object" };
    case "redirect": return { blocking: true, reason: "output redirection writes a file even under -WhatIf" };
    default: return { blocking: true, reason: "unrecognized construct" };
  }
}

export async function previewChange(args = {}, { signal } = {}) {
  return changeOperation(args, async (record) => {
    const apply = readScript(record.id, "apply");
    const analysis = await analyzeScripts({ apply }, ["apply"], signal);
    if (analysis.error) return { error: analysis.error };
    const commands = (analysis.result.apply?.commands ?? []).map((command) => ({ ...command, ...classifyPreviewCommand(command) }));
    const item = (command) => ({ line: command.line, command: command.text, reason: command.reason });
    const blocking = commands.filter((command) => command.blocking);
    const whatIfCapable = commands.filter((command) => command.whatif).map(item);
    const scriptCheck = await externalScriptCheck({ apply });
    const note = "Preview is best effort: it relies on each cmdlet's own -WhatIf support. Native commands (reg.exe, sc.exe, secedit, auditpol, netsh, dism...) and .NET method calls never honor -WhatIf.";
    if (blocking.length) {
      record.preview = { at: nowIso(), executed: false, blocking: blocking.length };
      addHistory(record, "preview_refused", { blocking: blocking.length });
      saveRecord(record);
      recordDiagnostic("change", { action: "preview", outcome: "refused", count: blocking.length });
      return {
        action: "change_preview", id: record.id, executed: false,
        message: "Preview was not run: these parts of apply_script would really change the system even under -WhatIf. Nothing was executed. Review them against the plan, or rewrite them with cmdlets that support -WhatIf.",
        blocking: blocking.slice(0, 50).map(item),
        native_commands: [...new Set(blocking.filter((command) => command.native).map((command) => command.name))],
        whatif_capable: whatIfCapable.slice(0, 50), note,
        ...(scriptCheck ? { script_check: scriptCheck } : {}),
      };
    }
    const run = await runRecordScript(record, "apply", { signal, runner: localRunner, whatIf: true, timeoutMs: 120_000 });
    record.preview = { at: nowIso(), executed: true, exit_code: run.exit_code ?? null, log: run.log };
    addHistory(record, "previewed", { exit_code: run.exit_code ?? null });
    saveRecord(record);
    recordDiagnostic("change", { action: "preview", outcome: passed(run) ? "ok" : "error", exit_code: run.exit_code ?? undefined });
    return {
      action: "change_preview", id: record.id, executed: true, whatif: true, ...scriptSummary(run),
      whatif_capable: whatIfCapable.slice(0, 50), note,
      ...(scriptCheck ? { script_check: scriptCheck } : {}),
    };
  });
}

// ---------------------------------------------------------------------------
// change_apply

export async function applyChange(args = {}, { signal } = {}) {
  return changeOperation(args, async (record) => {
    if (!APPLYABLE.has(record.status)) {
      return { error: `${record.id} is ${record.status}; only planned (or failed) changes can be applied. Roll it back or plan a new change.` };
    }
    const { runner, elevated } = await runnerFor(record, signal);
    if (record.requires_admin && !elevated && runner === localRunner) return needsAdminError(record);
    if (!record.snapshots.before) await takeSnapshot(record, "before", { signal, runner });
    const incomplete = record.snapshots.before.targets.filter((target) => !target.ok);
    if (incomplete.length && !record.scripts.rollback) {
      return {
        error: `The before snapshot is incomplete (${incomplete.map((target) => `${target.label}: ${target.error}`).join("; ")}), so EDITH could not roll this change back. Nothing was applied.`,
        not_executed: true,
      };
    }
    if (signal?.aborted) return { error: "Cancelled before the change was applied; nothing executed.", not_executed: true };

    record.status = "applying";
    addHistory(record, "apply_started");
    saveRecord(record);
    const applyRun = await runRecordScript(record, "apply", { signal, runner, timeoutMs: (record.timeout_seconds ?? DEFAULT_APPLY_TIMEOUT_S) * 1000 });
    let verifyRun = null;
    if (passed(applyRun) && !signal?.aborted) verifyRun = await runRecordScript(record, "verify", { signal, runner, timeoutMs: VERIFY_TIMEOUT_MS });
    record.status = !passed(applyRun) ? "failed" : verifyRun && passed(verifyRun) ? "applied" : "verify_failed";
    record.apply = { at: nowIso(), exit_code: applyRun.exit_code ?? null, ...(applyRun.error ? { error: applyRun.error } : {}), log: applyRun.log, duration_ms: applyRun.duration_ms };
    if (verifyRun) record.verify = { at: nowIso(), passed: passed(verifyRun), exit_code: verifyRun.exit_code ?? null, log: verifyRun.log };
    addHistory(record, record.status, { exit_code: applyRun.exit_code ?? null });
    saveRecord(record);

    let diff = null;
    if (!signal?.aborted) {
      await takeSnapshot(record, "after", { runner });
      diff = computeDiff(record, "before", "after");
      writeDiff(record, diff);
      saveRecord(record);
    }
    const outputFile = saveOutputFile(`change-apply-${record.id}`, [["apply", applyRun], ["verify", verifyRun]]);
    recordDiagnostic("change", { action: "apply", outcome: record.status, count: record.targets.length, exit_code: applyRun.exit_code ?? undefined });
    return {
      action: "change_applied", id: record.id, status: record.status,
      apply: scriptSummary(applyRun),
      ...(verifyRun ? { verify: { passed: passed(verifyRun), ...scriptSummary(verifyRun) } } : { verify: "not run (apply did not succeed)" }),
      ...(diff ? { diff: boundedDiff(diff) } : { diff: "not captured (cancelled)" }),
      ...(outputFile ? { output_file: outputFile } : {}),
      record_path: recordDir(record.id),
      next: record.status === "applied"
        ? `Verified. Offer change_rollback {"id":"${record.id}"} if the user wants to undo it.`
        : `The change did not verify. Inspect the output, then offer change_rollback {"id":"${record.id}"} to restore the before state.`,
    };
  });
}

// ---------------------------------------------------------------------------
// change_verify

export async function verifyChange(args = {}, { signal } = {}) {
  return changeOperation(args, async (record) => {
    if (record.status === "planned") return { error: `${record.id} has not been applied yet.` };
    const { runner } = await runnerFor(record, signal);
    const run = await runRecordScript(record, "verify", { signal, runner, timeoutMs: VERIFY_TIMEOUT_MS });
    const ok = passed(run);
    record.verify = { at: nowIso(), passed: ok, exit_code: run.exit_code ?? null, log: run.log };
    if (record.status === "applied" && !ok) record.status = "verify_failed";
    else if (record.status === "verify_failed" && ok) record.status = "applied";
    addHistory(record, ok ? "verify_passed" : "verify_failed");
    saveRecord(record);
    recordDiagnostic("change", { action: "verify", outcome: ok ? "passed" : "failed", exit_code: run.exit_code ?? undefined });
    return {
      action: "change_verified", id: record.id, passed: ok, status: record.status, ...scriptSummary(run),
      ...(["rolled_back", "rollback_failed"].includes(record.status) ? { note: "This change was rolled back; a failing verify_script is expected." } : {}),
    };
  });
}

// ---------------------------------------------------------------------------
// change_rollback

function restorableProblems(record) {
  const before = record.snapshots.before;
  if (!before) return record.targets.map((target) => `${target.label}: no before snapshot`);
  return record.targets.flatMap((target) => {
    const snap = before.targets.find((entry) => entry.index === target.index);
    if (target.type === "custom") return [`${target.label}: custom targets need a rollback_script`];
    if (!snap?.ok) return [`${target.label}: ${snap?.error ?? "not captured"}`];
    return [];
  });
}

export async function rollbackChange(args = {}, { signal } = {}) {
  return changeOperation(args, async (record) => {
    if (!ROLLBACKABLE.has(record.status)) return { error: `${record.id} is ${record.status}; there is nothing to roll back.` };
    const useScript = Boolean(record.scripts.rollback);
    const problems = useScript ? [] : restorableProblems(record);
    if (problems.length) return { error: `${record.id} cannot be restored from its snapshots: ${problems.join("; ")}. Nothing was changed.`, not_executed: true };
    const { runner, elevated } = await runnerFor(record, signal);
    if (record.requires_admin && !elevated && runner === localRunner) return needsAdminError(record);
    if (signal?.aborted) return { error: "Cancelled before rollback; nothing executed.", not_executed: true };

    record.status = "rolling_back";
    addHistory(record, "rollback_started", { method: useScript ? "script" : "snapshot" });
    saveRecord(record);
    const dir = recordDir(record.id);
    const steps = [];
    let scriptRun = null;
    if (useScript) {
      scriptRun = await runRecordScript(record, "rollback", { signal, runner, timeoutMs: (record.timeout_seconds ?? DEFAULT_APPLY_TIMEOUT_S) * 1000 });
      steps.push({ method: "rollback_script", ok: passed(scriptRun), ...scriptSummary(scriptRun) });
    } else {
      for (const target of [...record.targets].reverse()) {
        if (signal?.aborted) { steps.push({ label: target.label, ok: false, error: "cancelled before this target" }); continue; }
        const program = restoreProgram(target.type, {
          ...targetArgs(target), before_path: statePath(record.id, "before", target), before_artifact: join(dir, "before", artifactName(target)),
        });
        writeFileSync(join(dir, "scripts", `restore-t${target.index}-${target.type}.ps1`), program, { mode: 0o600 });
        const reply = await runProgram(runner, program, { signal });
        steps.push({ label: target.label, ok: reply.ok === true, ...(reply.ok ? reply.result : { error: reply.error }) });
      }
    }
    const restored = signal?.aborted ? null : await takeSnapshot(record, "restored", { runner });
    const comparison = restored ? computeDiff(record, "before", "restored") : null;
    const ran = steps.every((step) => step.ok);
    const remaining = comparison ? comparison.targets.filter((target) => target.changes.length || !target.comparable) : [];
    record.status = ran && comparison && remaining.length === 0 ? "rolled_back" : "rollback_failed";
    record.rollback = { at: nowIso(), method: useScript ? "script" : "snapshot", ok: ran, remaining_differences: comparison?.count ?? null, ...(scriptRun ? { log: scriptRun.log } : {}) };
    addHistory(record, record.status, { remaining: comparison?.count ?? null });
    saveRecord(record);
    const outputFile = scriptRun ? saveOutputFile(`change-rollback-${record.id}`, [["rollback", scriptRun]]) : undefined;
    recordDiagnostic("change", { action: "rollback", outcome: record.status, count: record.targets.length });
    return {
      action: "change_rolled_back", id: record.id, status: record.status, method: useScript ? "rollback_script" : "restore from before snapshot",
      steps,
      restored_matches_before: record.status === "rolled_back",
      ...(remaining.length ? { differences_from_before: boundedDiff({ count: comparison.count, targets: remaining }) } : {}),
      ...(outputFile ? { output_file: outputFile } : {}),
      record_path: dir,
    };
  });
}

// ---------------------------------------------------------------------------
// change_log

function parseWhen(value, name) {
  if (value === undefined || value === null || value === "") return null;
  const time = Date.parse(String(value));
  if (!Number.isFinite(time)) throw new Error(`${name} must be an ISO date or date-time, like 2026-11-17 or 2026-11-17T09:00.`);
  return time;
}

function listRecords() {
  let names = [];
  try { names = readdirSync(changesDir()).filter(isChangeId); } catch { return []; }
  return names.flatMap((name) => { try { return [loadRecord(name)]; } catch { return []; } });
}

function headLines(script, count) {
  const lines = script.split(/\r?\n/);
  return lines.length > count ? `${lines.slice(0, count).join("\n")}\n... (${lines.length - count} more lines)` : script;
}

function describeRecord(record) {
  const diff = readDiff(record.id);
  return {
    id: record.id, title: record.title, reason: record.reason, host: record.host, status: record.status,
    created_at: record.created_at, updated_at: record.updated_at,
    targets: record.targets.map((target) => target.label), requires_admin: record.requires_admin,
    scripts: {
      apply: headLines(readScript(record.id, "apply"), 60), verify: headLines(readScript(record.id, "verify"), 30),
      rollback: record.scripts.rollback ? headLines(readScript(record.id, "rollback"), 30) : "generated from the before snapshot",
    },
    snapshots: Object.fromEntries(Object.entries(record.snapshots ?? {}).map(([phase, snap]) => [phase, { at: snap.at, complete: snap.complete }])),
    ...(record.preview ? { preview: record.preview } : {}), ...(record.apply ? { apply: record.apply } : {}),
    ...(record.verify ? { verify: record.verify } : {}), ...(record.rollback ? { rollback: record.rollback } : {}),
    ...(diff ? { diff: boundedDiff(diff) } : {}),
    history: record.history.slice(-30), record_path: recordDir(record.id),
  };
}

export async function changeLog(args = {}) {
  try {
    if (args.id) return { action: "change_log", change: describeRecord(loadRecord(text(args.id))) };
    const since = parseWhen(args.since, "since");
    const until = parseWhen(args.until, "until");
    const status = text(args.status);
    const target = text(args.target).toLowerCase();
    const limit = Number.isInteger(args.limit) && args.limit > 0 ? Math.min(args.limit, 200) : 50;
    const inRange = (at) => { const time = Date.parse(at); return (since === null || time >= since) && (until === null || time <= until); };
    const matches = listRecords().filter((record) => (!status || record.status === status)
      && (!target || record.targets.some((entry) => entry.label.toLowerCase().includes(target)))
      && (since === null && until === null || [record.created_at, ...record.history.map((event) => event.at)].some(inRange)))
      .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
    return {
      action: "change_log", total: matches.length, changes_dir: changesDir(),
      changes: matches.slice(0, limit).map((record) => ({
        id: record.id, title: record.title, status: record.status, host: record.host,
        created_at: record.created_at, updated_at: record.updated_at,
        targets: record.targets.map((entry) => entry.label),
        events: record.history.filter((event) => since === null && until === null || inRange(event.at)).slice(-8).map((event) => `${event.at} ${event.event}`),
      })),
    };
  } catch (error) { return { error: error.message }; }
}

// ---------------------------------------------------------------------------
// Approval text for change_apply / change_rollback (always asked).

const ADMIN_FINDING = { category: "privilege", label: "Needs administrator rights", reason: "EDITH is not elevated, so this will be refused unless an elevated helper is available." };

function indent(block) { return block.split(/\r?\n/).map((line) => `    ${line}`).join("\n"); }

export function applyApprovalDetail(args = {}) {
  const record = loadRecord(text(args.id));
  const apply = readScript(record.id, "apply");
  const before = record.snapshots.before;
  const lines = [
    `${record.id}: ${record.title}`, `Reason: ${record.reason}`, `Host: ${record.host}   Status: ${record.status}`,
    "Targets:", ...record.targets.map((target) => `  - ${target.label}${target.needs_admin ? " (admin)" : ""}`),
    before ? `Before snapshot: ${before.at}${before.complete ? "" : " (INCOMPLETE)"}` : "Before snapshot: will be taken first",
    `Rollback: ${record.scripts.rollback ? "rollback_script" : "restore from the before snapshot"}`,
    "", "Apply script:", indent(headLines(apply, 40)),
    "", "Verify script:", indent(headLines(readScript(record.id, "verify"), 12)),
  ];
  const findings = [
    { category: "system_config", label: "Applies a recorded system change", reason: "Runs the apply script with your privileges, then verifies it and snapshots the result for rollback." },
    ...scriptRisk(apply),
    ...(record.requires_admin && elevationCache === false && !elevatedRunner ? [ADMIN_FINDING] : []),
  ];
  return { approval_text: lines.join("\n"), risk: { findings } };
}

export function rollbackApprovalDetail(args = {}) {
  const record = loadRecord(text(args.id));
  const diff = readDiff(record.id);
  const rollback = record.scripts.rollback ? readScript(record.id, "rollback") : "";
  const lines = [
    `${record.id}: ${record.title}`, `Status: ${record.status}   Host: ${record.host}`,
    `Method: ${rollback ? "run rollback_script" : "restore each target from the before snapshot"}`,
    "Targets:", ...record.targets.map((target) => `  - ${target.label}`),
  ];
  if (diff) {
    lines.push("", `Changes to revert (${diff.count}):`);
    for (const target of diff.targets.filter((entry) => entry.changes.length)) {
      lines.push(`  ${target.label}:`);
      for (const change of target.changes.slice(0, 10)) lines.push(`    ${change.field}: ${clip(change.after, 80)} -> ${clip(change.before, 80)}`);
      if (target.changes.length > 10) lines.push(`    ... ${target.changes.length - 10} more`);
    }
  }
  if (rollback) lines.push("", "Rollback script:", indent(headLines(rollback, 40)));
  const findings = [
    { category: "system_config", label: "Rolls back a recorded system change", reason: "Restores the targets to their before state, then compares them with the before snapshot." },
    ...scriptRisk(rollback),
    ...(record.targets.some((target) => target.type === "local_policy") ? [{ category: "system_config", label: "Reapplies local security policy", reason: "secedit /configure from the before export; needs admin, and domain Group Policy can override it." }] : []),
    ...(record.requires_admin && elevationCache === false && !elevatedRunner ? [ADMIN_FINDING] : []),
  ];
  return { approval_text: lines.join("\n"), risk: { findings } };
}

