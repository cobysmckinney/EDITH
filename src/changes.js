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
// rolled_back, rollback_failed. Windows only: every program here is
// PowerShell (see changes-powershell.js).
//
// Where the PowerShell runs (runnerFor):
// - host "localhost": Wingman's own process. When the change needs admin and
//   Wingman is not elevated, the change_* call runs in the chat's elevated
//   session (src/elevation.js runElevated, owner = the handler context) --
//   only for calls the user approved as "Runs as Administrator": change_apply
//   and change_rollback always ask, and change_snapshot/preview/verify ask
//   whenever they would run elevated (assessChangeTool). Unattended runs and
//   direct calls without that approval never elevate.
// - an inventory host (WinRM, Windows): every program and script runs there
//   through the chat's cached PSSession (src/remote.js runRemoteChild), in a
//   private temp folder; snapshot artifacts (state JSON, .reg export, file
//   copy, task XML, policy export) come back as content into this record's
//   folder (bounded, REMOTE_FILE_BUDGET_BYTES per target), and rollback sends
//   them back. read_only hosts refuse apply/rollback; production hosts are
//   shown prominently in the approval.
import { closeSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { basename, join, win32 } from "node:path";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import { stopChildTree } from "./process-tree.js";
import { shellEnvironment } from "./shell-environment.js";
import { createHash, randomUUID } from "node:crypto";
import { CONFIG_DIR } from "./constants.js";
import { runPowerShellScript } from "./powershell-run.js";
import { POWERSHELL_EXECUTABLE, powerShellArguments, encodePowerShellCommand, fitsWindowsCommandLine } from "./shell.js";
import { psEmbeddedText } from "./powershell-quote.js";
import { classifyCommand, describeRisk, isSystemPath } from "./command-safety.js";
import { preflightShellCommand, parsePowerShell, scriptReport, SCRIPT_REPORT_PARSE } from "./script-check.js";
import { commandProblem, memberCallProblem, redirectionProblem, readOnlyCommandProblem, typeConversionProblem, READ_ONLY_PARSE } from "./read-only-commands.js";
import { writeOutputFile } from "./output-files.js";
import { replaceJsonStoreFile } from "./store-file.js";
import { recordDiagnostic } from "./diagnostics.js";
import { snapshotProgram, restoreProgram, ELEVATION_PROGRAM } from "./changes-powershell.js";
import { hasReply, readReply } from "./powershell-reply.js";
import { runElevated } from "./elevation.js";
import { getHost, isLocalHostName } from "./hosts.js";
import { runRemoteChild, winRmTarget, chatWinRm, assessRemoteCommand, REMOTE_FILE_BUDGET_BYTES } from "./remote.js";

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
// How long a finished script's output pipes are read before it is reported.
const EXIT_GRACE_MS = 1_000;
const MAX_ENCODED_COMMAND = 24_000;
// Parts of an apply script that prevent a dry run, kept in the record.
const MAX_STORED_BLOCKERS = 20;
const WINDOWS_ONLY = "Safe changes (change_*) currently support Windows only.";

export function changesDir() { return join(CONFIG_DIR, "changes"); }

// ---------------------------------------------------------------------------
// Runners. Each has kind ("local", "elevated", "remote") and two methods:
//   runProgram(script, { timeoutMs, signal, files?, collect? })
//     -> { stdout, files?, skipped? } | { error, outcome_unknown?, not_executed? }
//   runScript({ script, scriptPath, logPath, timeoutMs, signal })
//     -> runScriptProcess-shaped { exit_code, output_head, output_tail, bytes, error?, ... }
// The local runner runs as Wingman's own user; the others are chosen per call
// from the handler context (runnerFor).

// Runs a generated program in its own powershell.exe. A program too long for
// -EncodedCommand (Windows limits a command line to 32,766 characters; a
// service restore is about 12,000 characters before encoding) is written to a
// private temp file, and the command line only loads and runs it.
export async function runLocalProgram(script, timeoutMs, signal, run = runPowerShellScript) {
  if (fitsWindowsCommandLine(POWERSHELL_EXECUTABLE, powerShellArguments(script))) return run(script, timeoutMs, signal);
  const directory = mkdtempSync(join(tmpdir(), "edith-change-"));
  try {
    const path = join(directory, "program.ps1");
    writeFileSync(path, `\uFEFF${script}`, { mode: 0o600 });
    return await run(`& ([scriptblock]::Create([System.IO.File]::ReadAllText(${psEmbeddedText(path)}, [System.Text.Encoding]::UTF8)))`, timeoutMs, signal);
  } finally { rmSync(directory, { recursive: true, force: true }); }
}

const localRunner = {
  kind: "local",
  runProgram: (script, { timeoutMs, signal } = {}) => runLocalProgram(script, timeoutMs, signal),
  runScript: (options) => runScriptProcess(options),
};
let elevationOverride = null;
let elevationCache;

// Tests may answer the "is Wingman itself elevated" question.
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

const isRemoteRecord = (record) => Boolean(record?.host) && record.host !== "localhost";
// Every runner honors the caller's timeout: a change's apply and rollback
// scripts keep their timeout_seconds (up to an hour) in the elevated session
// and on a remote host too, not run_shell's 300 s.
const runTimeout = (ms) => ms ?? SNAPSHOT_TIMEOUT_MS;
const psLiteral = (value) => `'${String(value).replace(/['‘’‚‛]/g, "$&$&")}'`;

// Writes a run's complete output to logPath; returns the runScriptProcess
// shape (head/tail for the tool result).
function loggedRun(logPath, output, result) {
  const body = String(output ?? "");
  try { writeFileSync(logPath, body, { mode: 0o600 }); } catch { /* the result still carries head/tail */ }
  // The tail never repeats text the head already shows.
  return { ...result, output_head: body.slice(0, HEAD_CHARS),
    output_tail: body.length > HEAD_CHARS ? body.slice(Math.max(HEAD_CHARS, body.length - TAIL_CHARS)) : "", bytes: Buffer.byteLength(body) };
}

function sessionOutput(run) {
  if (run?.full_output_path) { try { return readFileSync(run.full_output_path, "utf8"); } catch { /* below */ } }
  const errors = String(run?.stderr ?? "").trim();
  return `${run?.stdout ?? ""}${errors ? `\r\n---- errors and warnings ----\r\n${errors}\r\n` : ""}`;
}

// The command that runs a change script from the chat's elevated session: a
// child powershell.exe -File, which inherits the session's elevation. The
// script's preferences ($WhatIfPreference, $ConfirmPreference, ...) are then
// that process's global ones. Module functions, which is what the CDXML
// cmdlets are (Set-NetFirewallRule, Register-ScheduledTask, ...), read
// preferences from the global scope and never from a calling script's scope,
// so a script run as `& file.ps1` inside the session would really apply them
// during a preview.
export function elevatedScriptCommand(scriptPath) {
  return `& (Join-Path $PSHOME 'powershell.exe') -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File ${psLiteral(scriptPath)}`;
}

// Programs and scripts in the chat's elevated session (one UAC prompt per
// session). Programs run in their own scope (& { }), scripts in their own
// process (elevatedScriptCommand), so nothing (preferences such as
// $WhatIfPreference, variables, functions) leaks into the session that
// run_shell_elevated shares.
function elevatedSessionRunner(owner) {
  return {
    kind: "elevated",
    async runProgram(script, { timeoutMs, signal } = {}) {
      const run = await runElevated(owner, `& {\n${script}\n}`, { signal, timeoutMs: runTimeout(timeoutMs), maxTimeoutMs: runTimeout(timeoutMs) });
      if (run?.not_executed) return { error: run.error, not_executed: true };
      if (run?.timed_out || run?.cancelled) return { error: run.error, outcome_unknown: true };
      const stdout = String(run?.stdout ?? "");
      if (run?.error && !hasReply(stdout)) return { error: run.error, outcome_unknown: true };
      return { stdout };
    },
    async runScript({ script, scriptPath, logPath, timeoutMs, signal }) {
      if (signal?.aborted) return { error: "Cancelled before the script started; nothing executed.", not_executed: true };
      writeFileSync(scriptPath, `﻿${script}`, { mode: 0o600 });
      const run = await runElevated(owner, elevatedScriptCommand(scriptPath), { signal, timeoutMs: runTimeout(timeoutMs), maxTimeoutMs: runTimeout(timeoutMs) });
      if (run?.not_executed) return loggedRun(logPath, "", { error: run.error, not_executed: true });
      const status = run.timed_out ? { error: run.error, timed_out: true, exit_code: null }
        : run.cancelled ? { error: run.error, cancelled: true, exit_code: null }
          : { exit_code: run.exit_code ?? null, ...(run.error ? { error: run.error } : {}) };
      return loggedRun(logPath, sessionOutput(run), status);
    },
  };
}

// Programs and scripts on a WinRM inventory host (see runRemoteChild).
// context: the handler context (featureStates["shell-session"] holds the
// chat's PSSessions); tests may pass winrm and shellState.
function remoteRunner(host, context = {}) {
  const transport = context.winrm ?? chatWinRm;
  const state = context.shellState ?? context.featureStates?.["shell-session"];
  const bom = (text) => Buffer.from(`﻿${text}`, "utf8");
  return {
    kind: "remote", host,
    async runProgram(script, { timeoutMs, signal, files = {}, collect = "" } = {}) {
      const run = await runRemoteChild(host, { files: { ...files, "main.ps1": bom(script) }, collect, timeoutMs: runTimeout(timeoutMs), signal, state, winrm: transport });
      if (run.error && !hasReply(run.output)) return { error: `${host.name}: ${run.error}`, outcome_unknown: !run.connect_failed, ...(run.connect_failed ? { connect_failed: true } : {}) };
      return { stdout: run.output, files: run.files, skipped: run.skipped };
    },
    async runScript({ script, scriptPath, logPath, timeoutMs, signal }) {
      if (signal?.aborted) return { error: "Cancelled before the script started; nothing executed.", not_executed: true };
      writeFileSync(scriptPath, `﻿${script}`, { mode: 0o600 });
      const run = await runRemoteChild(host, { files: { "main.ps1": bom(script) }, timeoutMs: runTimeout(timeoutMs), signal, state, winrm: transport });
      const output = `${run.output ?? ""}${run.error ? `\r\n---- ${host.name}: ${run.error} ----\r\n` : ""}`;
      const status = run.connect_failed ? { error: `${host.name}: ${run.error}`, not_executed: true }
        : run.timed_out ? { error: `${host.name}: ${run.error}`, timed_out: true, exit_code: null }
          : run.cancelled ? { error: `${host.name}: ${run.error}`, cancelled: true, exit_code: null }
            : run.error && typeof run.exit_code !== "number" ? { error: `${host.name}: ${run.error}`, exit_code: null }
              : { exit_code: run.exit_code ?? null };
      return loggedRun(logPath, output, status);
    },
  };
}

// Calls the user approved as "Runs as Administrator" (assessChangeTool),
// keyed by the args object the dispatcher passes to assess and handler.
const elevationApproved = new WeakSet();

// The runner for one change_* call: the record's remote host, else the
// chat's elevated session when the change needs admin, Wingman is not
// elevated and the user approved this call to run elevated, else local.
async function runnerFor(record, { signal, args, context } = {}) {
  if (isRemoteRecord(record)) return { runner: remoteRunner(winRmTarget(record.host), context), elevated: null, via: "remote" };
  const elevated = await isElevated(signal);
  if (!record.requires_admin || elevated) return { runner: localRunner, elevated, via: "local" };
  if (context && args && elevationApproved.has(args) && context.headless?.() !== true) {
    return { runner: elevatedSessionRunner(context), elevated, via: "elevated-session" };
  }
  return { runner: localRunner, elevated, via: "local" };
}

// An approved elevated call first makes sure the session starts (UAC), so a
// declined prompt changes nothing and says so.
async function ensureRunner(runner, signal) {
  if (runner.kind !== "elevated") return null;
  const reply = await runner.runProgram(ELEVATION_PROGRAM, { timeoutMs: 60_000, signal });
  if (!reply?.error) return null;
  return { error: `Not executed: the elevated (Administrator) session is not available: ${reply.error}`, not_executed: true, needs_admin: true };
}

function needsAdminError(record) {
  const targets = record.targets.filter((target) => target.needs_admin).map((target) => target.label);
  return {
    error: `${record.id} needs administrator rights (${targets.join("; ")}), and Wingman is not running elevated. Nothing was changed. `
      + "Call it again through the agent so the user can approve running it as Administrator (UAC), or restart Wingman as administrator.",
    needs_admin: true, not_executed: true,
  };
}

function readOnlyHostError(record, action) {
  return { error: `Not executed: ${record.host} is marked read-only, so ${action} is refused. Nothing was changed. The user can clear read_only with host_update if this change is intended.`, not_executed: true, read_only_host: true };
}

// Runs one generated program and parses its reply line. Remote
// runners also return the files the program wrote (collect prefix).
async function runProgram(runner, script, { timeoutMs = SNAPSHOT_TIMEOUT_MS, signal, files, collect } = {}) {
  const reply = await runner.runProgram(script, { timeoutMs, signal, ...(files ? { files } : {}), ...(collect ? { collect } : {}) });
  if (reply?.error) return { ok: false, error: reply.error, outcome_unknown: reply.outcome_unknown === true, ...(reply.connect_failed ? { connect_failed: true } : {}) };
  const text = String(reply?.stdout ?? "");
  const read = readReply(text);
  if (read.missing) return { ok: false, error: `Unexpected PowerShell reply: ${text.trim().slice(0, 300) || "(empty)"}` };
  if (read.unreadable !== undefined) return { ok: false, error: `Unreadable PowerShell reply: ${read.unreadable}` };
  return reply.files ? { ...read.value, files: reply.files, skipped: reply.skipped ?? [] } : read.value;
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
    "$global:LASTEXITCODE = 0",
    "# ---- change script ----", "",
  ].join("\r\n");
}

// Decides the exit code of a script that runs to its end, the same way in
// every runner (-EncodedCommand, -File, a remote child, the elevated
// session's child): 0 when the last statement succeeded, else the exit code
// of the native command that failed there, else 1. A native command that
// fails earlier (reg.exe query as an existence probe) does not fail the
// script. `exit N` and a terminating error never reach these lines.
export function scriptEpilogue() {
  return ["", "", "# ---- end of change script ----", "$edithLastOk = $?",
    "if ($edithLastOk) { exit 0 }", "if ($LASTEXITCODE) { exit $LASTEXITCODE }", "exit 1", ""].join("\r\n");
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
    let head = "", tail = "", bytes = 0, chars = 0, stopped = "", settled = false, timer = null, graceTimer = null, onAbort = null;
    const stderrChunks = [];
    let stderrBytes = 0;
    const collect = (chunk) => {
      try { writeSync(fd, chunk); } catch {}
      bytes += chunk.length;
      const textValue = chunk.toString("utf8");
      chars += textValue.length;
      if (head.length < HEAD_CHARS) head += textValue.slice(0, HEAD_CHARS - head.length);
      tail = (tail + textValue).slice(-TAIL_CHARS);
    };
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(graceTimer);
      if (onAbort) signal?.removeEventListener("abort", onAbort);
      const errors = decodeCliXml(Buffer.concat(stderrChunks).toString("utf8")).trim();
      if (errors) collect(Buffer.from(`${bytes ? "\r\n" : ""}---- errors and warnings ----\r\n${errors}\r\n`, "utf8"));
      try { closeSync(fd); } catch {}
      // Only what the head does not already show.
      const tailChars = Math.min(TAIL_CHARS, chars - head.length);
      resolve({ ...result, output_head: head, output_tail: tailChars > 0 ? tail.slice(-tailChars) : "", bytes });
    };
    let child;
    try { child = spawn(POWERSHELL_EXECUTABLE, args, { env: shellEnvironment(), windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }); }
    catch (error) { return finish({ error: `Could not start ${POWERSHELL_EXECUTABLE}: ${error.message}`, not_executed: true }); }
    child.stdout.on("data", collect);
    // stderr is CLIXML under -EncodedCommand; it is decoded once complete.
    child.stderr.on("data", (chunk) => {
      if (stderrBytes < 8 * 1024 * 1024) stderrChunks.push(chunk);
      stderrBytes += chunk.length;
    });
    const stop = (reason) => { stopped = reason; stopChildTree(child); };
    timer = setTimeout(() => stop("timed_out"), timeoutMs);
    onAbort = () => stop("cancelled");
    signal?.addEventListener("abort", onAbort, { once: true });
    child.on("error", (error) => finish({ error: `Could not start ${POWERSHELL_EXECUTABLE}: ${error.message}`, not_executed: true }));
    const ended = (code) => {
      if (stopped === "timed_out") return finish({ error: `The script timed out after ${Math.round(timeoutMs / 1000)} s and was stopped; it may have partly run.`, timed_out: true, exit_code: code });
      if (stopped === "cancelled") return finish({ error: "Cancelled while the script was running; it may have partly run.", cancelled: true, exit_code: code });
      finish({ exit_code: code });
    };
    // "close" waits for every holder of the output pipes, including a program
    // the script left running in the background. Report the script's own exit
    // shortly after it instead of a false timeout once that program ends.
    child.on("exit", (code) => {
      if (settled) return;
      graceTimer = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        ended(code);
      }, EXIT_GRACE_MS);
      graceTimer.unref?.();
    });
    child.on("close", ended);
  });
}

// ---------------------------------------------------------------------------
// Validation

const HIVES = {
  HKLM: "HKLM", HKEY_LOCAL_MACHINE: "HKLM", HKCU: "HKCU", HKEY_CURRENT_USER: "HKCU",
  HKCR: "HKCR", HKEY_CLASSES_ROOT: "HKCR", HKU: "HKU", HKEY_USERS: "HKU", HKCC: "HKCC", HKEY_CURRENT_CONFIG: "HKCC",
};

// "/" is legal inside a key name (...\Ciphers\RC4 128/128), so it separates
// keys only in a path written without any backslash (HKLM:/SOFTWARE/X).
export function normalizeRegistryPath(input) {
  const trimmed = String(input ?? "").trim();
  const text = (trimmed.includes("\\") ? trimmed : trimmed.replace(/\//g, "\\")).replace(/^Registry::/i, "").replace(/\\+$/, "");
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
// host: "localhost" (or this machine's name) or one WinRM inventory host.
export function planHost(value, { hosts } = {}) {
  const name = text(value) || "localhost";
  if (/^(localhost|\.|127\.0\.0\.1)$/i.test(name) || isLocalHostName(name)) return "localhost";
  return winRmTarget(name, hosts).name;
}

export function validatePlan(args = {}, { hosts } = {}) {
  const title = text(args.title);
  const reason = text(args.reason);
  if (!title || title.length > 200) throw new Error("title is required (up to 200 characters).");
  if (!reason || reason.length > 2000) throw new Error("reason is required (up to 2000 characters).");
  const host = planHost(args.host, { hosts });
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
  return { title, reason, host, targets, scripts: { apply, verify, rollback }, timeout_seconds: timeoutSeconds };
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
  replaceJsonStoreFile(join(recordDir(record.id), "change.json"), record);
}

function addHistory(record, event, extra = {}) {
  record.history.push({ at: nowIso(), event, status: record.status, ...extra });
  if (record.history.length > 200) record.history.splice(0, record.history.length - 200);
}

const readScript = (id, name) => {
  try { return readFileSync(join(recordDir(id), "scripts", `${name}.ps1`), "utf8"); } catch { return ""; }
};

const scriptHash = (script) => createHash("sha256").update(String(script ?? ""), "utf8").digest("hex");

// The refusal when a record's script no longer has the text it was planned
// with (records from before script_sha256 are not checked), else null.
function changedScriptRefusal(record, names) {
  const hashes = record.script_sha256;
  if (!hashes) return null;
  const changed = names.filter((name) => hashes[name] && scriptHash(readScript(record.id, name)) !== hashes[name]);
  if (!changed.length) return null;
  return { error: `Not executed: ${changed.map((name) => `scripts/${name}.ps1`).join(", ")} of ${record.id} changed after the change was planned. Plan a new change to run a different script.`, not_executed: true };
}

// The refusal when the record's inventory host now names another address
// than the one its before snapshot was taken on, else null.
function movedHostRefusal(record, runner) {
  const taken = record.snapshots?.before?.address;
  if (runner.kind !== "remote" || !taken || taken === runner.host.address) return null;
  return { error: `Not executed: ${record.host} now points to ${runner.host.address}, but the before snapshot of ${record.id} was taken on ${taken}. Restore the host's address with host_update, or plan a new change.`, not_executed: true };
}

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

// Parses each script once with PowerShell's own parser (the shared parse
// worker): its syntax errors, its check_script report (check) and, for names
// in classify, what preview needs (which commands declare -WhatIf, method
// calls and redirections).
async function analyzeScripts(scripts, classify = [], signal) {
  const result = {};
  for (const [name, value] of Object.entries(scripts)) {
    const script = String(value ?? "");
    let parsed;
    try {
      parsed = await parsePowerShell(script, { ...SCRIPT_REPORT_PARSE, signal, ...(classify.includes(name) ? READ_ONLY_PARSE : {}) });
    } catch (error) { return { error: `Could not parse the scripts: ${error.message}` }; }
    if (!parsed.available) return { error: `Could not parse the scripts: ${parsed.reason}` };
    result[name] = { parse_errors: parsed.errors.map((error) => `line ${error.line}: ${error.message}`), parsed,
      ...(script ? { check: scriptReport(parsed, { text: script }) } : {}) };
  }
  return { result };
}

// The check_script reports of the scripts analyzeScripts parsed, by name.
const scriptChecks = (analysis) => Object.fromEntries(Object.entries(analysis.result).filter(([, item]) => item.check).map(([name, item]) => [name, item.check]));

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
  const analysis = await analyzeScripts(scripts, ["apply"], signal);
  if (analysis.error) return { error: analysis.error };
  const dryRun = previewAnalysis(analysis.result.apply?.parsed, scripts.apply);
  const parseErrors = Object.entries(analysis.result).flatMap(([name, item]) => (item.parse_errors ?? []).map((message) => `${name}_script ${message}`));
  if (parseErrors.length) return { error: "The scripts have PowerShell syntax errors; nothing was recorded.", parse_errors: parseErrors };
  const scriptCheck = scriptChecks(analysis);
  const failedChecks = Object.entries(scriptCheck).filter(([, result]) => result.ok === false).map(([name]) => name);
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
    // What the user approved runs, not whatever scripts/*.ps1 holds later.
    script_sha256: Object.fromEntries(Object.entries(scripts).map(([name, script]) => [name, scriptHash(script)])),
    risk: risk.map(({ category, label }) => ({ category, label })),
    // Whether change_preview can dry-run the apply script, and what prevents it.
    analysis: storedAnalysis(dryRun),
    ...(scriptCheck ? { script_check: scriptCheck } : {}),
    snapshots: {},
    history: [],
  };
  addHistory(record, "planned");
  saveRecord(record);
  recordDiagnostic("change", { action: "plan", outcome: "planned", count: plan.targets.length });
  const remoteHost = isRemoteRecord(record) ? getHost(record.host) : null;
  const elevated = remoteHost ? null : await isElevated(signal);
  const warnings = [];
  if (record.requires_admin && elevated === false) warnings.push("This change needs administrator rights and Wingman is not elevated: change_apply and change_rollback will ask the user to run it as Administrator in this chat's elevated session (Windows shows one UAC prompt), and snapshots, preview and verify ask before running elevated.");
  if (remoteHost?.read_only) warnings.push(`${remoteHost.name} is marked read-only: change_apply and change_rollback will be refused there.`);
  return {
    action: "change_planned", id, status: record.status, host: record.host, record_path: dir,
    targets: plan.targets.map((target) => target.label),
    requires_admin: record.requires_admin, ...(remoteHost ? { production: remoteHost.production, read_only: remoteHost.read_only } : { elevated }),
    ...(warnings.length ? { warning: warnings.join(" ") } : {}),
    rollback: plan.scripts.rollback ? "rollback_script provided" : "generated from the before snapshot",
    ...(risk.length ? { risk: describeRisk(risk) } : {}),
    ...(scriptCheck ? { script_check: scriptCheck } : {}),
    previewable: record.analysis.previewable,
    ...(record.analysis.previewable ? {} : { preview_blockers: record.analysis.blocking, preview_blockers_total: record.analysis.blocking_total }),
    next: nextAfterPlan(record),
  };
}

// The shortest safe path from a new plan: a dry run only when one can exist,
// then change_apply, which takes the before snapshot itself.
function nextAfterPlan(record) {
  const apply = `change_apply {"id":"${record.id}"} (asks the user for approval, takes the before snapshot itself, verifies, keeps an after snapshot)`;
  if (record.analysis.previewable) return `change_preview {"id":"${record.id}"} for a dry run with -WhatIf, then ${apply}.`;
  const count = record.analysis.blocking_total;
  return `${apply}. Skip change_preview: no dry run is possible, because ${count} part${count === 1 ? "" : "s"} of apply_script would really run under -WhatIf (preview_blockers). The approval shows them to the user.`;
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

// Remote programs see these paths relative to their own temp folder (see
// changes-powershell.js); "out-" files come back, "in-" files are sent.
// Files come back in name order within REMOTE_FILE_BUDGET_BYTES: the state,
// which restore needs, sorts before the optional artifact ("0" < "a").
const REMOTE_ROOT = "@@ROOT@@";
const REMOTE_STATE = "out-0-state.json";
const REMOTE_ARTIFACT = "out-artifact-";

// Snapshots one target on a remote host and stores the state JSON and the
// artifacts it returned under this record's phase folder.
async function remoteSnapshotTarget(record, phase, target, { signal, runner }) {
  const args = { ...targetArgs(target), state_path: `${REMOTE_ROOT}${REMOTE_STATE}`, artifact: `${REMOTE_ROOT}${REMOTE_ARTIFACT}${artifactName(target)}`,
    max_copy: Math.floor(REMOTE_FILE_BUDGET_BYTES * 0.8) };
  const reply = await runProgram(runner, snapshotProgram(target.type, args), { signal, collect: "out-" });
  if (!reply.ok) return reply;
  const files = reply.files ?? {};
  if (!files[REMOTE_STATE]) {
    return { ok: false, error: reply.skipped?.includes(REMOTE_STATE) ? "The target's state is too large to transfer from the remote host; choose a narrower target." : "The remote host returned no state for this target." };
  }
  const dir = join(recordDir(record.id), phase);
  const state = JSON.parse(files[REMOTE_STATE].toString("utf8").replace(/^﻿/, ""));
  const skipped = (reply.skipped ?? []).filter((name) => name.startsWith(REMOTE_ARTIFACT)).map((name) => name.slice(REMOTE_ARTIFACT.length));
  // A file copy that could not be transferred cannot be restored from.
  if (target.type === "file" && skipped.length && state.copied) state.copied = false;
  writeFileSync(statePath(record.id, phase, target), JSON.stringify(state), { mode: 0o600 });
  for (const [name, content] of Object.entries(files)) {
    if (!name.startsWith(REMOTE_ARTIFACT)) continue;
    const local = name.slice(REMOTE_ARTIFACT.length);
    if (local.startsWith(`t${target.index}-`) && !/[\\/]/.test(local)) writeFileSync(join(dir, local), content, { mode: 0o600 });
  }
  return { ...reply, ...(skipped.length ? { result: { ...reply.result, artifacts_not_transferred: skipped } } : {}) };
}

function snapshotTarget(record, phase, target, { signal, runner }) {
  if (runner.kind === "remote") return remoteSnapshotTarget(record, phase, target, { signal, runner });
  const args = { ...targetArgs(target), state_path: statePath(record.id, phase, target), artifact: join(recordDir(record.id), phase, artifactName(target)) };
  return runProgram(runner, snapshotProgram(target.type, args), { signal });
}

// A target that turned out to need administrator rights to read (a scheduled
// task hidden from this user) makes the change one that needs them, so the
// next change_* call offers to run as Administrator.
function markNeedsAdmin(record, target) {
  target.needs_admin = true;
  record.requires_admin = true;
}

// A before snapshot taken without administrator rights may have missed what
// only an administrator can read. While nothing has been applied, a run that
// has those rights takes it again instead of trusting it.
async function beforeSnapshotIsDue(record, runner, signal) {
  const before = record.snapshots.before;
  if (!before) return true;
  if (record.status !== "planned") return false;
  // A snapshot that missed targets (unreachable host, cancel) is taken again.
  if (before.complete === false) return true;
  if (before.elevated !== false) return false;
  return runner.kind === "elevated" || (runner.kind === "local" && await isElevated(signal));
}

// Exported for tests, which pass their own runner.
export async function takeSnapshot(record, phase, { signal, runner }) {
  const dir = join(recordDir(record.id), phase);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const elevated = runner.kind === "elevated" ? true : runner.kind === "remote" ? null : await isElevated(signal);
  const results = [];
  let unreachable = null;
  for (const target of record.targets) {
    if (signal?.aborted) break;
    if (unreachable) { results.push({ index: target.index, label: target.label, ok: false, error: `not attempted: ${unreachable}` }); continue; }
    let reply;
    try { reply = await snapshotTarget(record, phase, target, { signal, runner }); }
    catch (error) { reply = { ok: false, error: error.message }; }
    // The host could not be reached: the other targets would each wait out
    // the same connection timeout.
    if (reply.connect_failed) unreachable = reply.error;
    const needsAdmin = reply.ok && reply.result?.needs_admin === true;
    if (needsAdmin) markNeedsAdmin(record, target);
    results.push({
      index: target.index, label: target.label, ok: reply.ok === true && !needsAdmin,
      ...(reply.ok ? { summary: reply.result } : { error: reply.error }),
      ...(needsAdmin ? { needs_admin: true, error: "Reading this target needs administrator rights." } : {}),
    });
  }
  const summary = { at: nowIso(), elevated, ...(runner.kind === "remote" ? { host: record.host, address: runner.host.address } : {}),
    complete: results.length === record.targets.length && results.every((result) => result.ok), targets: results };
  record.snapshots[phase] = summary;
  addHistory(record, `snapshot_${phase}`, { complete: summary.complete });
  saveRecord(record);
  return summary;
}

export async function snapshotChange(args = {}, context = {}) {
  const { signal } = context;
  return changeOperation(args, async (record) => {
    const phase = args.phase;
    if (!["before", "after"].includes(phase)) return { error: 'phase must be "before" or "after".' };
    if (phase === "before" && record.status !== "planned") {
      return { error: `${record.id} is ${record.status}; its before snapshot is locked once a change has been applied.` };
    }
    if (phase === "after" && record.status === "planned") return { error: `${record.id} has not been applied yet; take a before snapshot instead.` };
    const { runner } = await runnerFor(record, { signal, args, context });
    const unavailable = await ensureRunner(runner, signal);
    if (unavailable) return unavailable;
    const summary = await takeSnapshot(record, phase, { signal, runner });
    recordDiagnostic("change", { action: `snapshot_${phase}`, outcome: summary.complete ? "complete" : "incomplete", count: summary.targets.length });
    const result = { action: "change_snapshot", id: record.id, host: record.host, phase, complete: summary.complete, elevated: summary.elevated, targets: summary.targets, snapshot_path: join(recordDir(record.id), phase) };
    if (phase === "after" && record.snapshots.before) {
      const diff = computeDiff(record, "before", "after");
      writeDiff(record, diff);
      result.diff = boundedDiff(diff);
    }
    if (summary.targets.some((target) => target.needs_admin)) {
      result.warning = runner.kind === "local" && !summary.elevated
        ? "Some targets need administrator rights to read. Call change_snapshot again through the agent so the user can approve running it as Administrator, for a complete snapshot."
        : "Some targets need administrator rights to read and could not be read.";
    }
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

// Service and firewall snapshots record more settings than they used to. A
// setting only one of two existing states has was not recorded in the other
// (an older snapshot), which is not a difference.
const notRecorded = (type, field, before, after) => (type === "service" || type === "firewall_rule")
  && before.exists === true && after.exists === true && !(field in before && field in after);

export function diffStates(type, before, after) {
  if (!before || !after) return { comparable: false, changes: [] };
  const a = flattenState(type, before), b = flattenState(type, after);
  const textField = TEXT_FIELDS[type];
  const changes = [];
  for (const field of new Set([...a.keys(), ...b.keys()])) {
    const from = a.get(field), to = b.get(field);
    if (from === to || notRecorded(type, field, before, after)) continue;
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

// Diff for a tool result: values clipped, at most 30 changes per target (the
// desktop's Changes page asks for wider bounds).
function boundedDiff(diff, { changes = 30, chars = 200 } = {}) {
  return {
    count: diff.count,
    targets: diff.targets.map((target) => ({
      label: target.label, comparable: target.comparable, changes: target.changes.length,
      details: target.changes.slice(0, changes).map((change) => ({ ...change, before: change.before === null ? null : clip(change.before, chars), after: change.after === null ? null : clip(change.after, chars) })),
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
    script: scriptPreamble({ whatIf }) + readScript(record.id, name) + scriptEpilogue(),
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
// The script ran to its own end: it reported an exit code and was not stopped
// (cancel, timeout) or prevented from starting (unreachable host, no session).
const finished = (run) => typeof run.exit_code === "number" && !run.timed_out && !run.cancelled && !run.not_executed;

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
//
// Whether a part of the script changes anything is the admin pack's one
// read-only test (src/read-only-commands.js), the same that run_remote and
// the health checks use. Preview adds its -WhatIf dimension on top: a
// command that declares -WhatIf runs as a dry run, unless the script
// switches that off.

// The parts of a parsed apply script (parsePowerShell with resolveTypes and
// READ_ONLY_PARSE) that preview judges: every command, method call, file
// redirection, conversion to a type and -WhatIf override, each with its
// line and text.
function previewItems(parsed, script = "") {
  const items = [];
  for (const command of parsed?.commands ?? []) {
    const source = Number.isInteger(command.start) && Number.isInteger(command.end) ? script.slice(command.start, command.end) : "";
    items.push({ ...command, name: command.resolved ?? command.name ?? "", kind: command.kind ?? "unknown", source });
  }
  for (const member of parsed?.members ?? []) items.push({ line: member.line, text: member.text, name: member.name, kind: member.static ? "static_method" : "method" });
  for (const redirect of parsed?.redirects ?? []) items.push({ line: redirect.line, text: redirect.text, target: redirect.target, kind: "redirect" });
  for (const type of parsed?.types ?? []) if (!type.member) items.push({ line: type.line, text: `[${type.name}]`, name: type.name, kind: "type" });
  for (const override of parsed?.whatifOverrides ?? []) items.push({ line: override.line, text: override.text, name: "", kind: "whatif_override" });
  if (parsed?.truncated) items.push({ line: 0, text: "(the rest of the script)", name: "", kind: "truncated" });
  return items;
}

// What keeps a command from being read-only: the parsed test, then its text
// (the safety classifier and the verbs and methods named in it; redirection
// is an item of its own).
function readOnlyCommandReason(item) {
  const parsed = commandProblem(item);
  if (parsed) return parsed;
  const text = item.source ? readOnlyCommandProblem(item.source, "", { redirection: false }) : null;
  return text ? text.replace(/^Refused: /, "").trim() : null;
}

// One item of previewItems -> { blocking, whatif, native, reason }.
export function classifyPreviewCommand(item) {
  const name = String(item.name ?? "");
  switch (item.kind) {
    case "dynamic": return { blocking: true, reason: "the command name is computed at run time, so Wingman cannot tell whether it honors -WhatIf" };
    // Decision: a command this machine does not have (repadmin without the
    // RSAT tools, a module installed only on the host) gets the read-only
    // verdict by its name, as run_remote gives it; anything else blocks.
    case "unknown": return readOnlyCommandReason(item)
      ? { blocking: true, reason: `"${name}" was not found on this machine, so Wingman cannot tell whether it honors -WhatIf` }
      : { blocking: false, reason: "not found on this machine, but read-only by its name" };
    case "script-function": return { blocking: false, reason: "function defined in the script (its body is checked too)" };
    case "whatif_override": return { blocking: true, reason: "sets -WhatIf or $WhatIfPreference itself, which could switch the dry run off" };
    case "truncated": return { blocking: true, reason: "the script has more parts than Wingman can check" };
    case "redirect": return redirectionProblem(item)
      ? { blocking: true, reason: "output redirection writes a file even under -WhatIf" }
      : { blocking: false, reason: "redirection to $null writes nothing" };
    case "static_method": return memberCallProblem({ name, static: true, text: item.text })
      ? { blocking: true, reason: ".NET method calls ignore -WhatIf" }
      : { blocking: false, reason: "read-only .NET call" };
    case "type": return typeConversionProblem({ name })
      ? { blocking: true, reason: `converting a value to [${name}] runs its constructor, which ignores -WhatIf` }
      : { blocking: false, reason: "type that builds nothing outside memory" };
    case "method": return memberCallProblem({ name, static: false })
      ? { blocking: true, reason: `method calls ignore -WhatIf, and the script does not say what .${name}() is called on` }
      : { blocking: false, reason: "method that only reads or computes in memory" };
    default: break;
  }
  if (item.whatif) {
    return item.whatifDisabled
      ? { blocking: true, reason: "sets -WhatIf itself, which overrides the preview" }
      : { blocking: false, whatif: true, reason: "honors -WhatIf" };
  }
  const native = item.kind === "application" || item.kind === "script";
  const problem = readOnlyCommandReason(item);
  if (!problem) return { blocking: false, reason: native ? "read-only use of a native command" : "read-only cmdlet" };
  return native
    ? { blocking: true, native: true, reason: `${name} is a native command; native commands ignore -WhatIf and would really run (${problem})` }
    : { blocking: true, reason: `${name} has no -WhatIf support, so it would really run (${problem})` };
}

// What a dry run of an apply script would meet, from its parse: the parts
// that would really run under -WhatIf (blocking, as { line, command, reason }),
// the native commands among them, and the commands that honor -WhatIf.
// change_plan stores the verdict and change_preview decides on it again
// before it runs anything.
function previewAnalysis(parsed, script, { whatIf = true } = {}) {
  const classified = previewItems(parsed, script).map((item) => ({ ...item, ...classifyPreviewCommand(whatIf ? item : { ...item, whatif: false }) }));
  const item = (command) => ({ line: command.line, command: command.text, reason: command.reason });
  const blocking = classified.filter((command) => command.blocking);
  return {
    blocking: blocking.map(item),
    nativeCommands: [...new Set(blocking.filter((command) => command.native).map((command) => command.name))],
    whatIfCapable: classified.filter((command) => command.whatif).map(item),
  };
}

// The dry-run verdict of a script as change_plan and change_preview reach
// it. whatIf: false judges it as if no command honored -WhatIf, which is the
// read-only verdict run_remote and the health checks give (tests compare them).
export async function analyzePreview(script, { signal, whatIf = true } = {}) {
  const analysis = await analyzeScripts({ apply: script }, ["apply"], signal);
  if (analysis.error) return { error: analysis.error };
  return previewAnalysis(analysis.result.apply.parsed, script, { whatIf });
}

// The verdict kept in the record (record.analysis). Records planned before
// change_plan analyzed the script have none until a preview is asked for.
function storedAnalysis(dryRun) {
  return { previewable: !dryRun.blocking.length, blocking_total: dryRun.blocking.length, blocking: dryRun.blocking.slice(0, MAX_STORED_BLOCKERS) };
}

export async function previewChange(args = {}, context = {}) {
  const { signal } = context;
  return changeOperation(args, async (record) => {
    const apply = readScript(record.id, "apply");
    const analysis = await analyzeScripts({ apply }, ["apply"], signal);
    if (analysis.error) return { error: analysis.error };
    const dryRun = previewAnalysis(analysis.result.apply?.parsed, apply);
    const { blocking, nativeCommands, whatIfCapable } = dryRun;
    record.analysis = storedAnalysis(dryRun);
    const scriptCheck = scriptChecks(analysis);
    const note = "Preview is best effort: it relies on each cmdlet's own -WhatIf support. Native commands (reg.exe, sc.exe, secedit, auditpol, netsh, dism...) and .NET method calls never honor -WhatIf.";
    if (blocking.length) {
      record.preview = { at: nowIso(), executed: false, blocking: blocking.length };
      addHistory(record, "preview_refused", { blocking: blocking.length });
      saveRecord(record);
      recordDiagnostic("change", { action: "preview", outcome: "refused", count: blocking.length });
      return {
        action: "change_preview", id: record.id, executed: false,
        message: "Preview was not run: these parts of apply_script would really change the system even under -WhatIf. Nothing was executed. Review them against the plan, or rewrite them with cmdlets that support -WhatIf.",
        blocking: blocking.slice(0, 50),
        native_commands: nativeCommands,
        whatif_capable: whatIfCapable.slice(0, 50), note,
        ...(scriptCheck ? { script_check: scriptCheck } : {}),
      };
    }
    const changed = changedScriptRefusal(record, ["apply"]);
    if (changed) return changed;
    const { runner } = await runnerFor(record, { signal, args, context });
    const unavailable = await ensureRunner(runner, signal);
    if (unavailable) return unavailable;
    const run = await runRecordScript(record, "apply", { signal, runner, whatIf: true, timeoutMs: 120_000 });
    record.preview = { at: nowIso(), executed: true, exit_code: run.exit_code ?? null, log: run.log, ...(runner.kind !== "local" ? { via: runner.kind } : {}) };
    addHistory(record, "previewed", { exit_code: run.exit_code ?? null });
    saveRecord(record);
    recordDiagnostic("change", { action: "preview", outcome: passed(run) ? "ok" : "error", exit_code: run.exit_code ?? undefined });
    return {
      action: "change_preview", id: record.id, host: record.host, executed: true, whatif: true, ...scriptSummary(run),
      whatif_capable: whatIfCapable.slice(0, 50), note,
      ...(scriptCheck ? { script_check: scriptCheck } : {}),
    };
  });
}

// ---------------------------------------------------------------------------
// change_apply

// The runner for apply/rollback, or the refusal: read-only host, admin
// needed without an approved elevated session, or a declined UAC prompt.
async function changingRunner(record, action, { signal, args, context }) {
  if (isRemoteRecord(record) && getHost(record.host)?.read_only) return { refusal: readOnlyHostError(record, action) };
  const { runner, elevated } = await runnerFor(record, { signal, args, context });
  if (record.requires_admin && elevated === false && runner.kind === "local") return { refusal: needsAdminError(record) };
  const unavailable = await ensureRunner(runner, signal);
  return unavailable ? { refusal: unavailable } : { runner };
}

// What the before snapshot does not hold, per target: a target that failed
// to read, and a target a cancelled snapshot never reached (it has no entry).
function beforeSnapshotGaps(record) {
  const before = record.snapshots.before;
  const entries = new Map((before?.targets ?? []).map((entry) => [entry.index, entry]));
  const gaps = record.targets.flatMap((target) => {
    const entry = entries.get(target.index);
    if (!entry) return [`${target.label}: not captured`];
    return entry.ok ? [] : [`${target.label}: ${entry.error ?? "not captured"}`];
  });
  return gaps.length || before?.complete !== false ? gaps : ["the snapshot was cut short"];
}

export async function applyChange(args = {}, context = {}) {
  const { signal } = context;
  return changeOperation(args, async (record) => {
    if (!APPLYABLE.has(record.status)) {
      return { error: `${record.id} is ${record.status}; only planned (or failed) changes can be applied. Roll it back or plan a new change.` };
    }
    const changed = changedScriptRefusal(record, ["apply", "verify"]);
    if (changed) return changed;
    const { runner, refusal } = await changingRunner(record, "change_apply", { signal, args, context });
    if (refusal) return refusal;
    const snapshotDue = await beforeSnapshotIsDue(record, runner, signal);
    if (!snapshotDue) { const moved = movedHostRefusal(record, runner); if (moved) return moved; }
    if (snapshotDue) await takeSnapshot(record, "before", { signal, runner });
    if (signal?.aborted) return { error: "Cancelled before the change was applied; nothing executed.", not_executed: true };
    const missing = beforeSnapshotGaps(record);
    if (missing.length && !record.scripts.rollback) {
      return {
        error: `The before snapshot is incomplete (${missing.join("; ")}), so Wingman could not roll this change back. Nothing was applied.`
          + (record.status === "planned" ? ` Take it again with change_snapshot {"id":"${record.id}","phase":"before"}.` : ""),
        not_executed: true,
      };
    }

    const previousStatus = record.status;
    record.status = "applying";
    addHistory(record, "apply_started");
    saveRecord(record);
    const applyRun = await runRecordScript(record, "apply", { signal, runner, timeoutMs: (record.timeout_seconds ?? DEFAULT_APPLY_TIMEOUT_S) * 1000 });
    if (applyRun.not_executed) return applyNotStarted(record, previousStatus, applyRun);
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
      action: "change_applied", id: record.id, host: record.host, status: record.status,
      ...(runner.kind === "elevated" ? { elevated: true } : {}),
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

// The apply script never started (unreachable host, no elevated session,
// cancelled first): nothing changed, so the record keeps its status and its
// before snapshot stays open to be taken again.
function applyNotStarted(record, status, run) {
  record.status = status;
  addHistory(record, "apply_not_started");
  saveRecord(record);
  recordDiagnostic("change", { action: "apply", outcome: "not_started" });
  return {
    action: "change_applied", id: record.id, host: record.host, status: record.status, not_executed: true,
    error: `The apply script did not start (${run.error ?? "no reason reported"}); nothing was changed and ${record.id} stays ${record.status}. Call change_apply again when the cause is fixed.`,
    apply: scriptSummary(run), record_path: recordDir(record.id),
  };
}

// ---------------------------------------------------------------------------
// change_verify

// A verify script that never ran, or was stopped, checked nothing: the
// record keeps its status and its last real verification.
function verifyNotFinished(record, run) {
  addHistory(record, "verify_not_finished");
  saveRecord(record);
  recordDiagnostic("change", { action: "verify", outcome: "not_finished" });
  const why = run.error ?? "it reported no exit code";
  return {
    action: "change_verified", id: record.id, host: record.host, passed: null, status: record.status, ...scriptSummary(run),
    error: `The verify script did not run to its end (${why}), so the configuration was not checked and ${record.id} stays ${record.status}. Run change_verify again.`,
    ...(run.not_executed ? { not_executed: true } : {}),
  };
}

export async function verifyChange(args = {}, context = {}) {
  const { signal } = context;
  return changeOperation(args, async (record) => {
    if (record.status === "planned") return { error: `${record.id} has not been applied yet.` };
    const changed = changedScriptRefusal(record, ["verify"]);
    if (changed) return changed;
    const { runner } = await runnerFor(record, { signal, args, context });
    const unavailable = await ensureRunner(runner, signal);
    if (unavailable) return unavailable;
    const run = await runRecordScript(record, "verify", { signal, runner, timeoutMs: VERIFY_TIMEOUT_MS });
    if (!finished(run)) return verifyNotFinished(record, run);
    const ok = passed(run);
    record.verify = { at: nowIso(), passed: ok, exit_code: run.exit_code ?? null, log: run.log };
    if (record.status === "applied" && !ok) record.status = "verify_failed";
    else if (record.status === "verify_failed" && ok) record.status = "applied";
    addHistory(record, ok ? "verify_passed" : "verify_failed");
    saveRecord(record);
    recordDiagnostic("change", { action: "verify", outcome: ok ? "passed" : "failed", exit_code: run.exit_code ?? undefined });
    return {
      action: "change_verified", id: record.id, host: record.host, passed: ok, status: record.status, ...scriptSummary(run),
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

// Restores one target from the before snapshot. On a remote host the before
// state and artifacts are sent along as files ("in-" names).
function restoreTarget(record, target, { signal, runner }) {
  const dir = recordDir(record.id);
  const remote = runner.kind === "remote";
  const files = {};
  if (remote) {
    files["in-before.json"] = readFileSync(statePath(record.id, "before", target));
    const stateName = `t${target.index}-${target.type}.json`;
    for (const name of readdirSync(join(dir, "before"))) {
      if (name !== stateName && name.startsWith(artifactName(target))) files[`in-artifact-${name}`] = readFileSync(join(dir, "before", name));
    }
  }
  const program = restoreProgram(target.type, {
    ...targetArgs(target),
    before_path: remote ? `${REMOTE_ROOT}in-before.json` : statePath(record.id, "before", target),
    before_artifact: remote ? `${REMOTE_ROOT}in-artifact-${artifactName(target)}` : join(dir, "before", artifactName(target)),
    before_elevated: record.snapshots.before?.elevated ?? null,
  });
  writeFileSync(join(dir, "scripts", `restore-t${target.index}-${target.type}.ps1`), program, { mode: 0o600 });
  return runProgram(runner, program, { signal, ...(remote ? { files } : {}) });
}

export async function rollbackChange(args = {}, context = {}) {
  const { signal } = context;
  return changeOperation(args, async (record) => {
    if (!ROLLBACKABLE.has(record.status)) return { error: `${record.id} is ${record.status}; there is nothing to roll back.` };
    const useScript = Boolean(record.scripts.rollback);
    const problems = useScript ? [] : restorableProblems(record);
    if (problems.length) return { error: `${record.id} cannot be restored from its snapshots: ${problems.join("; ")}. Nothing was changed.`, not_executed: true };
    const changed = changedScriptRefusal(record, useScript ? ["rollback"] : []);
    if (changed) return changed;
    const { runner, refusal } = await changingRunner(record, "change_rollback", { signal, args, context });
    if (refusal) return refusal;
    const moved = movedHostRefusal(record, runner);
    if (moved) return moved;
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
      let unreachable = null;
      for (const target of [...record.targets].reverse()) {
        if (signal?.aborted) { steps.push({ label: target.label, ok: false, error: "cancelled before this target" }); continue; }
        if (unreachable) { steps.push({ label: target.label, ok: false, error: `not attempted: ${unreachable}` }); continue; }
        let reply;
        try { reply = await restoreTarget(record, target, { signal, runner }); }
        catch (error) { reply = { ok: false, error: error.message }; }
        if (reply.connect_failed) unreachable = reply.error;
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
      action: "change_rolled_back", id: record.id, host: record.host, status: record.status, method: useScript ? "rollback_script" : "restore from before snapshot",
      ...(runner.kind === "elevated" ? { elevated: true } : {}),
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

// A bound of change_log's time range, in the user's local time. A date
// without a time means that whole day: `since` starts at its first instant
// and `until` (endOfDay) ends at its last. Date.parse reads a bare date as
// UTC midnight, which would shift `since` by the UTC offset and make
// until: "2026-11-17" exclude the 17th.
export function parseWhen(value, name, { endOfDay = false } = {}) {
  if (value === undefined || value === null || value === "") return null;
  const text = String(value).trim();
  const time = dayBound(text, endOfDay) ?? Date.parse(text);
  if (!Number.isFinite(time)) throw new Error(`${name} must be an ISO date or date-time, like 2026-11-17 or 2026-11-17T09:00.`);
  return time;
}

// The first (or last) millisecond of a YYYY-MM-DD day in local time; NaN for
// a date that does not exist (2026-02-30), null when the text is not a bare date.
function dayBound(text, endOfDay) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!match) return null;
  const [year, month, day] = match.slice(1).map(Number);
  const start = new Date(year, month - 1, day);
  if (start.getFullYear() !== year || start.getMonth() !== month - 1 || start.getDate() !== day) return NaN;
  return endOfDay ? new Date(year, month - 1, day + 1).getTime() - 1 : start.getTime();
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
    ...(record.analysis ? { previewable: record.analysis.previewable } : {}),
    ...(record.preview ? { preview: record.preview } : {}), ...(record.apply ? { apply: record.apply } : {}),
    ...(record.verify ? { verify: record.verify } : {}), ...(record.rollback ? { rollback: record.rollback } : {}),
    ...(diff ? { diff: boundedDiff(diff) } : {}),
    history: record.history.slice(-30), record_path: recordDir(record.id),
  };
}

// ---------------------------------------------------------------------------
// The desktop Changes page (src/desktop/changes-data.js): read from the record
// folders only. Nothing here runs PowerShell, and nothing here changes a
// record; verify and roll back stay change_verify / change_rollback calls the
// user approves in a chat.

const MAX_LISTED = 1000;

// Every record, newest first: what changed, where, and its status.
export function changesListView() {
  const records = listRecords().sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
  return {
    total: records.length, folder: changesDir(),
    changes: records.slice(0, MAX_LISTED).map((record) => ({
      id: record.id, title: String(record.title ?? ""), host: record.host || "localhost", status: record.status,
      created_at: record.created_at, updated_at: record.updated_at,
      targets: (record.targets ?? []).map((target) => target.label), requires_admin: Boolean(record.requires_admin),
    })),
  };
}

// One record in full for the page: its scripts as written (each at most
// MAX_SCRIPT_CHARS), the before -> after diff with wider bounds than a tool
// result, its whole history, and which requests the page may offer.
export function changeDetailView(id) {
  const record = loadRecord(id);
  const diff = readDiff(record.id);
  return {
    ...describeRecord(record),
    host: record.host || "localhost",
    scripts: {
      apply: readScript(record.id, "apply"), verify: readScript(record.id, "verify"),
      rollback: record.scripts?.rollback ? readScript(record.id, "rollback") : null,
    },
    diff: diff ? { ...boundedDiff(diff, { changes: 200, chars: 2000 }), from: diff.from, to: diff.to, at: diff.at } : null,
    history: record.history.slice(),
    can_verify: record.status !== "planned",
    can_rollback: ROLLBACKABLE.has(record.status),
  };
}

export async function changeLog(args = {}) {
  try {
    if (args.id) return { action: "change_log", change: describeRecord(loadRecord(text(args.id))) };
    const since = parseWhen(args.since, "since");
    const until = parseWhen(args.until, "until", { endOfDay: true });
    const status = text(args.status);
    const target = text(args.target).toLowerCase();
    const hostArg = text(args.host).toLowerCase();
    const host = !hostArg ? "" : /^(localhost|\.|127\.0\.0\.1)$/.test(hostArg) || isLocalHostName(hostArg) ? "localhost" : hostArg;
    const limit = Number.isInteger(args.limit) && args.limit > 0 ? Math.min(args.limit, 200) : 50;
    const inRange = (at) => { const time = Date.parse(at); return (since === null || time >= since) && (until === null || time <= until); };
    const matches = listRecords().filter((record) => (!status || record.status === status)
      && (!host || String(record.host ?? "localhost").toLowerCase() === host)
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
// Approval: text for change_apply / change_rollback (always asked) and the
// approval-time assessment of every change_* call that runs PowerShell.

const ELEVATION_REASON = "runs as Administrator in this chat's elevated PowerShell session (Wingman is not elevated); Windows shows a UAC prompt if that session is not open yet";
const ELEVATION_FINDING = { category: "privilege", label: "Runs as Administrator", reason: `This change needs administrator rights: it ${ELEVATION_REASON}.` };

function indent(block) { return block.split(/\r?\n/).map((line) => `    ${line}`).join("\n"); }

// Where a record's PowerShell will run: { host (inventory record) } for a
// remote change, else { elevate } when it needs the elevated session.
async function executionPlace(record, signal) {
  if (isRemoteRecord(record)) return { host: getHost(record.host) ?? { name: record.host, missing: true } };
  return { elevate: record.requires_admin && !(await isElevated(signal)) };
}

function hostLine(record, place) {
  if (!place.host) return `Host: localhost (this machine)${place.elevate ? "   RUNS AS ADMINISTRATOR" : ""}`;
  const flags = [place.host.production ? "PRODUCTION" : "", place.host.read_only ? "read-only" : "", place.host.missing ? "NOT IN THE INVENTORY" : ""].filter(Boolean);
  return `Host: ${place.host.name}${flags.length ? ` [${flags.join(", ")}]` : ""} (remote, WinRM)`;
}

function placeLines(place) {
  if (place.elevate) return ["Runs as Administrator: Wingman is not elevated, so the scripts run in this chat's elevated PowerShell session.", "Windows shows a UAC prompt if that session is not open yet."];
  if (place.host) return [`Runs on ${place.host.name} through this chat's PowerShell remoting session; snapshots are copied back to this machine.`];
  return [];
}

const placeFindings = (place) => [
  ...(place.elevate ? [ELEVATION_FINDING] : []),
  ...(place.host?.production ? [{ category: "remote", label: `Production host ${place.host.name}`, reason: "The change runs on a host marked production." }] : []),
];

// The approval card's host view (desktop and terminal).
function placeTargets(place, reasons = []) {
  const host = place.host ? { name: place.host.name, production: place.host.production === true, read_only: place.host.read_only === true } : { name: "localhost" };
  return { count: 1, hosts: [host], ...(reasons.length ? { reasons } : {}) };
}

// The model-written PowerShell that change_snapshot, change_preview and
// change_verify run: [{ title, text }]. change_plan stores it without asking
// anyone, so these calls are where it is checked and shown. (change_apply
// and change_rollback always ask and show their record themselves.)
function scriptsRunBy(name, record) {
  const scripts = name === "change_verify" ? [{ title: "Verify script", text: readScript(record.id, "verify") }]
    : name === "change_preview" ? [{ title: "Apply script (run with $WhatIfPreference = $true)", text: readScript(record.id, "apply") }]
      : name === "change_snapshot" ? customReadCommands(record) : [];
  return scripts.filter((script) => script.text);
}

function customReadCommands(record) {
  return record.targets.filter((target) => target.type === "custom")
    .map((target) => ({ title: `Read command of custom target ${target.index + 1}`, text: target.read_command }));
}

function addFindings(target, findings = []) {
  for (const finding of findings) {
    if (!target.some((known) => known.category === finding.category && known.label === finding.label)) target.push(finding);
  }
  return target;
}

// Risk findings for a script that runs on this machine, found the way
// run_shell finds them: the text classifier, plus the parsed commands when
// PowerShell's parser is available.
async function localScriptFindings(script, signal) {
  const findings = addFindings([], scriptRisk(script));
  let parsed = null;
  try { parsed = await preflightShellCommand(script, { signal }); }
  catch (error) { if (signal?.aborted) throw error; }
  return parsed?.available && !parsed.blocked ? addFindings(findings, parsed.findings) : findings;
}

function unattendedScriptRefusal(name, record, findings) {
  return {
    error: `Not executed: the PowerShell that ${name} would run for ${record.id} was flagged as risky (${findings.map((finding) => finding.label).join("; ")}), `
      + "and this unattended run has no one to approve it. Do not retry or work around it. Tell the user so they can run it in an interactive Wingman chat.",
    denied: true, not_executed: true,
  };
}

// Approval-time assessment for change_snapshot, change_preview,
// change_verify, change_apply and change_rollback (see assessFeatureTool):
// - local change: the scripts that snapshot, preview and verify run
//   (scriptsRunBy) get run_shell's risk check. Findings make the call ask,
//   whatever CONFIRM_TOOLS says, and refuse it in an unattended run.
// - local change that needs admin while Wingman is not elevated (interactive
//   runs only): marks this call as approved to run elevated and returns
//   elevated: true; snapshot/preview/verify are made to ask (policy), since
//   they would otherwise run as Administrator without a prompt. Simple and
//   safe: every elevated call is approved, even when the session is open
//   (then no UAC prompt appears). Unattended runs never elevate.
// - remote change: read_only hosts refuse apply and rollback; preview and
//   verify scripts and custom snapshot read_commands get run_remote's checks
//   (read_only hosts and unattended runs refuse what is not read-only,
//   production asks).
export async function assessChangeTool(name, args = {}, { headless = false, signal } = {}) {
  let record;
  try { record = loadRecord(text(args.id)); } catch { return null; }
  const place = await executionPlace(record, signal);
  const commands = scriptsRunBy(name, record).map((script) => script.text);
  if (!place.host) {
    const findings = [];
    for (const command of commands) addFindings(findings, await localScriptFindings(command, signal));
    if (headless) return findings.length ? { blocked: unattendedScriptRefusal(name, record, findings) } : null;
    // targets (with a risk) keeps "always allow" off the prompt: a rule for
    // the whole tool could not answer for the next record's script.
    if (!place.elevate) return findings.length ? { findings, targets: placeTargets(place) } : null;
    elevationApproved.add(args);
    const always = name === "change_apply" || name === "change_rollback";
    const reasons = [ELEVATION_REASON];
    return { elevated: true, ...(findings.length ? { findings } : {}), targets: placeTargets(place, reasons), ...(always ? {} : { policy: { reasons } }) };
  }
  if (place.host.missing) return { blocked: { error: `Not executed: ${record.host} is no longer in the host inventory.`, not_executed: true } };
  if ((name === "change_apply" || name === "change_rollback") && place.host.read_only) return { blocked: readOnlyHostError(record, name) };
  const findings = [];
  const reasons = [];
  for (const command of commands) {
    const assessment = await assessRemoteCommand({ hosts: [record.host], command }, { headless, signal });
    if (assessment.blocked) return { blocked: { ...assessment.blocked, error: String(assessment.blocked.error).replace("this command is", `this ${name} script is`) } };
    findings.push(...(assessment.findings ?? []));
    reasons.push(...(assessment.policy?.reasons ?? []));
  }
  if (place.host.production && !headless && !reasons.length && name !== "change_snapshot") reasons.push(`production host: ${place.host.name}`);
  const unique = [...new Set(reasons)];
  return { findings, ...(unique.length ? { policy: { reasons: unique } } : {}), targets: placeTargets(place, unique) };
}

const SCRIPT_LINES_SHOWN = 40;

// "Title:" and the script text, indented, for an approval.
function scriptLines(scripts, count = SCRIPT_LINES_SHOWN) {
  return scripts.flatMap((script) => ["", `${script.title}:`, indent(headLines(script.text, count))]);
}

const CALL_PURPOSE = {
  change_snapshot: (args) => `Snapshot (${text(args.phase) || "?"}): reads the state of every target into the change record.`,
  change_preview: () => "Preview: a dry run of the apply script. Wingman first refuses it if a part would really run under -WhatIf.",
  change_verify: () => "Verify: runs the verify script and records whether the desired state holds.",
};

// The approval text of change_snapshot, change_preview and change_verify:
// where the call runs and the model-written PowerShell it runs, so a prompt
// (asked for a risk finding, for Administrator, for a production host, or in
// Ask mode) shows what is approved. The findings come from assessChangeTool.
export async function scriptApprovalDetail(name, args = {}) {
  const record = loadRecord(text(args.id));
  const place = await executionPlace(record);
  const scripts = scriptsRunBy(name, record);
  const lines = [
    hostLine(record, place), ...placeLines(place), "",
    `${record.id}: ${record.title}`, `Status: ${record.status}`, CALL_PURPOSE[name]?.(args) ?? name,
    "Targets:", ...record.targets.map((target) => `  - ${target.label}${target.needs_admin ? " (admin)" : ""}`),
    ...(scripts.length ? scriptLines(scripts) : ["", "Runs only Wingman's own read-only programs for these targets."]),
  ];
  return { approval_text: lines.join("\n") };
}

const PREVIEW_LINES_SHOWN = 8;
const STATE_FIELDS_SHOWN = 6;
const PREVIEW_LOG_BYTES = 64 * 1024;

// The start of a preview's log, read from this record's own logs folder.
function previewLogHead(record) {
  let fd;
  try {
    fd = openSync(join(recordDir(record.id), "logs", basename(String(record.preview?.log ?? ""))), "r");
    const buffer = Buffer.alloc(PREVIEW_LOG_BYTES);
    return buffer.toString("utf8", 0, readSync(fd, buffer, 0, buffer.length, 0));
  } catch { return ""; }
  finally { if (fd !== undefined) { try { closeSync(fd); } catch { /* already closed */ } } }
}

const shownLines = (lines, count) => [
  ...lines.slice(0, count).map((line) => `    ${line}`),
  ...(lines.length > count ? [`    ... ${lines.length - count} more`] : []),
];

// What the dry run said, for the apply approval: its "What if:" lines (its
// first output lines when PowerShell words them differently), or the parts
// of the script that make a dry run impossible, or that none was run.
function previewLines(record) {
  const { preview, analysis } = record;
  if (preview?.executed) {
    const output = previewLogHead(record).split(/\r?\n/).map((line) => clip(line.trim(), 160)).filter(Boolean)
      .filter((line) => !line.startsWith("---- "));
    const whatIf = output.filter((line) => /^what ?if:/i.test(line));
    return [`Preview: dry run at ${preview.at}, exit code ${preview.exit_code ?? "none"}${whatIf.length ? "" : "; it reported no \"What if:\" lines"}`,
      ...shownLines(whatIf.length ? whatIf : output, PREVIEW_LINES_SHOWN)];
  }
  const total = analysis?.previewable === false ? analysis.blocking_total : preview?.executed === false ? preview.blocking : 0;
  if (!total) return [`Preview: not run${analysis?.previewable ? " (a dry run is possible: change_preview)" : ""}`];
  const blockers = (analysis?.blocking ?? []).slice(0, PREVIEW_LINES_SHOWN).map((item) => `    line ${item.line}: ${clip(item.command, 100)} (${item.reason})`);
  return [`Preview: cannot be previewed: ${total} part${total === 1 ? "" : "s"} of the apply script would really run under -WhatIf`,
    ...blockers, ...(blockers.length && total > blockers.length ? [`    ... ${total - blockers.length} more`] : [])];
}

// One captured field as a line: long text (task XML, a custom target's
// output) is its line count and first line.
function stateValue(value) {
  const lines = String(value ?? "").split(/\r?\n/).filter((line) => line.trim());
  return lines.length > 1 ? `${lines.length} lines, first: ${clip(lines[0].trim(), 80)}` : clip(lines[0]?.trim() ?? "", 100);
}

// The targets as the before snapshot captured them, for the apply approval:
// the values the change is about to replace.
function currentStateLines(record) {
  const before = record.snapshots.before;
  if (!before) return [];
  const lines = ["", `Current state (before snapshot of ${before.at}):`];
  for (const target of record.targets) {
    const entry = (before.targets ?? []).find((candidate) => candidate.index === target.index);
    lines.push(`  ${target.label}:`);
    if (!entry?.ok) { lines.push(`    not captured${entry?.error ? `: ${clip(entry.error, 120)}` : ""}`); continue; }
    const state = flattenState(target.type, readState(record.id, "before", target));
    const fields = [...(state.size ? state : Object.entries(entry.summary ?? {}))].map(([field, value]) => `${field}: ${stateValue(value)}`);
    lines.push(...(fields.length ? shownLines(fields, STATE_FIELDS_SHOWN) : ["    (captured)"]));
  }
  return lines;
}

export async function applyApprovalDetail(args = {}) {
  const record = loadRecord(text(args.id));
  const place = await executionPlace(record);
  const apply = readScript(record.id, "apply");
  const verify = readScript(record.id, "verify");
  const readCommands = customReadCommands(record);
  const before = record.snapshots.before;
  const lines = [
    hostLine(record, place), ...placeLines(place), "",
    `${record.id}: ${record.title}`, `Reason: ${record.reason}`, `Status: ${record.status}`,
    "Targets:", ...record.targets.map((target) => `  - ${target.label}${target.needs_admin ? " (admin)" : ""}`),
    before ? `Before snapshot: ${before.at}${before.complete ? "" : " (INCOMPLETE)"}` : "Before snapshot: will be taken first",
    `Rollback: ${record.scripts.rollback ? "rollback_script" : "restore from the before snapshot"}`,
    ...previewLines(record),
    ...currentStateLines(record),
    "", "Apply script:", indent(headLines(apply, SCRIPT_LINES_SHOWN)),
    "", "Verify script:", indent(headLines(verify, 12)),
    // The snapshots around the apply run these too.
    ...scriptLines(readCommands, 12),
  ];
  const findings = addFindings([
    { category: "system_config", label: "Applies a recorded system change", reason: place.host
      ? `Runs the apply script on ${place.host.name}, then verifies it and snapshots the result for rollback.`
      : "Runs the apply script with your privileges, then verifies it and snapshots the result for rollback." },
  ], [...scriptRisk(apply), ...scriptRisk(verify), ...readCommands.flatMap((script) => scriptRisk(script.text)), ...placeFindings(place)]);
  return { approval_text: lines.join("\n"), risk: { findings } };
}

export async function rollbackApprovalDetail(args = {}) {
  const record = loadRecord(text(args.id));
  const place = await executionPlace(record);
  const diff = readDiff(record.id);
  const rollback = record.scripts.rollback ? readScript(record.id, "rollback") : "";
  const lines = [
    hostLine(record, place), ...placeLines(place), "",
    `${record.id}: ${record.title}`, `Status: ${record.status}`,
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
    ...placeFindings(place),
  ];
  return { approval_text: lines.join("\n"), risk: { findings } };
}

