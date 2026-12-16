// Where a safe change's PowerShell runs (src/changes.js). A runner has a kind
// ("local", "elevated", "remote") and two methods:
//   runProgram(script, { timeoutMs, signal, outputLimit?, files?, collect? })
//     -> { stdout, files?, skipped?, error?, outcome_unknown?, not_executed?, connect_failed? }
//     A generated program (src/changes-powershell.js). stdout is what it
//     printed, also when it was stopped, so the replies it gave are kept.
//   runScript({ script, scriptPath, logPath, timeoutMs, signal })
//     -> { exit_code, output_head, output_tail, bytes, error?, timed_out?, cancelled?, not_executed? }
//     A change's own apply, verify or rollback script, logged in full.
// The local runner runs as Wingman's own user; the others are chosen per call
// from the handler context (runnerFor):
// - host "localhost": Wingman's own process. When the change needs admin and
//   Wingman is not elevated, the change_* call runs in the chat's elevated
//   session (src/elevation.js runElevated, owner = the handler context) --
//   only for calls the user approved as "Runs as Administrator"
//   (approveElevation, from the approval-time assessment). Unattended runs,
//   subagents and direct calls without that approval never elevate.
// - an inventory host (WinRM, Windows): every program and script runs there
//   through the chat's cached PSSession (src/remote.js runRemoteChild), in a
//   private temp folder.
import { closeSync, mkdtempSync, openSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import { removeTreeSync } from "./core/remove-tree.js";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { runPowerShellProcess, runPowerShellScript } from "./powershell-run.js";
import { POWERSHELL_EXECUTABLE, powerShellArguments, encodePowerShellCommand, fitsWindowsCommandLine } from "./shell.js";
import { psEmbeddedText, psQuote } from "./powershell-quote.js";
import { ELEVATION_PROGRAM } from "./changes-powershell.js";
import { hasReply, readReplies, readReply } from "./powershell-reply.js";
import { runElevated } from "./elevation.js";
import { runRemoteChild, winRmTarget, chatWinRm } from "./remote.js";
import { hostFingerprint } from "./remote-approval.js";

const DEFAULT_PROGRAM_TIMEOUT_MS = 180_000;
const DEFAULT_SCRIPT_TIMEOUT_MS = 600_000;
const HEAD_CHARS = 6_000;
const TAIL_CHARS = 6_000;
const MAX_ENCODED_COMMAND = 24_000;
// The stdout a program may print per target before it is stopped.
const OUTPUT_PER_TARGET = 16_000;

export const isRemoteRecord = (record) => Boolean(record?.host) && record.host !== "localhost";

// Every runner honors the caller's timeout: a change's apply and rollback
// scripts keep their timeout_seconds (up to an hour) in the elevated session
// and on a remote host too, not run_shell's 300 s.
const runTimeout = (ms) => ms ?? DEFAULT_PROGRAM_TIMEOUT_MS;

// Runs a generated program in its own PowerShell process. A program too long for
// -EncodedCommand (Windows limits a command line to 32,766 characters; a
// service restore is about 12,000 characters before encoding) is written to a
// private temp file, and the command line only loads and runs it.
export async function runLocalProgram(script, timeoutMs, signal, run = runPowerShellScript, options = {}) {
  if (fitsWindowsCommandLine(POWERSHELL_EXECUTABLE, powerShellArguments(script))) return run(script, timeoutMs, signal, options);
  const directory = mkdtempSync(join(tmpdir(), "wingman-change-"));
  try {
    const path = join(directory, "program.ps1");
    writeFileSync(path, `﻿${script}`, { mode: 0o600 });
    return await run(`& ([scriptblock]::Create([System.IO.File]::ReadAllText(${psEmbeddedText(path)}, [System.Text.Encoding]::UTF8)))`, timeoutMs, signal, options);
  } finally { removeTreeSync(directory); }
}

const localRunner = {
  kind: "local",
  runProgram: (script, { timeoutMs, signal, outputLimit = OUTPUT_PER_TARGET } = {}) =>
    runLocalProgram(script, timeoutMs, signal, runPowerShellScript, { outputLimit, keepOutput: true }),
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
// child PowerShell -File of the session's own edition (pwsh.exe or
// powershell.exe from $PSHOME, so a PowerShell 7 session never starts
// Windows PowerShell), which inherits the session's elevation. The script's
// preferences ($WhatIfPreference, $ConfirmPreference, ...) are then that
// process's global ones. Module functions, which is what the CDXML cmdlets
// are (Set-NetFirewallRule, Register-ScheduledTask, ...), read preferences
// from the global scope and never from a calling script's scope, so a script
// run as `& file.ps1` inside the session would really apply them during a
// preview. A child that is missing or did not start is an error (exit 1),
// never exit 0. Its own scope keeps $edithExe out of the session.
export function elevatedScriptCommand(scriptPath) {
  return [
    "& {",
    "  $edithExe = Join-Path $PSHOME $(if ($PSVersionTable.PSEdition -eq 'Core') { 'pwsh.exe' } else { 'powershell.exe' })",
    "  if (-not (Test-Path -LiteralPath $edithExe -PathType Leaf)) { throw ('PowerShell was not found at ' + $edithExe + '; the change script did not run.') }",
    "  $global:LASTEXITCODE = $null",
    `  & $edithExe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File ${psQuote(scriptPath)}`,
    "  if ($null -eq $global:LASTEXITCODE) { throw ('PowerShell (' + $edithExe + ') did not start; the change script did not run.') }",
    "}",
  ].join("\n");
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
      // Long output is shortened to its head and tail; the replies of the
      // targets in between are in the saved full output.
      const stdout = run?.full_output_path ? sessionOutput(run) : String(run?.stdout ?? "");
      if (run?.timed_out || run?.cancelled || run?.error) return { stdout, error: run.error, outcome_unknown: true };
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
  const bom = (body) => Buffer.from(`﻿${body}`, "utf8");
  return {
    kind: "remote", host,
    async runProgram(script, { timeoutMs, signal, files = {}, collect = "" } = {}) {
      const run = await runRemoteChild(host, { files: { ...files, "main.ps1": bom(script) }, collect, timeoutMs: runTimeout(timeoutMs), signal, state, winrm: transport });
      const printed = { stdout: run.output ?? "", files: run.files, skipped: run.skipped };
      if (!run.error) return printed;
      return { ...printed, error: `${host.name}: ${run.error}`, outcome_unknown: !run.connect_failed, ...(run.connect_failed ? { connect_failed: true } : {}) };
    },
    async runScript({ script, scriptPath, logPath, timeoutMs, signal }) {
      if (signal?.aborted) return { error: "Cancelled before the script started; nothing executed.", not_executed: true };
      writeFileSync(scriptPath, `﻿${script}`, { mode: 0o600 });
      const run = await runRemoteChild(host, { files: { "main.ps1": bom(script) }, timeoutMs: runTimeout(timeoutMs), signal, state, winrm: transport });
      const output = `${run.output ?? ""}${run.error ? `\r\n---- ${host.name}: ${run.error} ----\r\n` : ""}`;
      const status = run.connect_failed || run.not_executed ? { error: `${host.name}: ${run.error}`, not_executed: true }
        : run.timed_out ? { error: `${host.name}: ${run.error}`, timed_out: true, exit_code: null }
          : run.cancelled ? { error: `${host.name}: ${run.error}`, cancelled: true, exit_code: null }
            : run.error ? { error: `${host.name}: ${run.error}`, exit_code: run.exit_code ?? null }
              : { exit_code: run.exit_code ?? null };
      if (run.outcome_unknown && !status.not_executed) status.outcome_unknown = true;
      return loggedRun(logPath, output, status);
    },
  };
}

// Calls the user approved as "Runs as Administrator" (assessChangeTool),
// keyed by the args object the dispatcher passes to assess and handler.
const elevationApproved = new WeakSet();
export const approveElevation = (args) => { elevationApproved.add(args); };

// A record can outlive an inventory edit. Keep its destination across
// operations, but bind the account and policy only for one approval so that
// legitimate credential rotation doesn't make a later rollback impossible.
export const changeDestination = host => ({
  address: host.address, port: host.port ?? (host.use_ssl ? 5986 : 5985), use_ssl: Boolean(host.use_ssl),
  endpoint: host.endpoint ?? "auto",
});
const approvedPlaces = new WeakMap();
export function rememberChangePlace(args, host) {
  approvedPlaces.set(args, host ? hostFingerprint(host) : "local");
}

export function changedPlace(record, host, args) {
  if (approvedPlaces.has(args) && approvedPlaces.get(args) !== (host ? hostFingerprint(host) : "local")) {
    return "The change destination, account or permissions changed during approval. Review the inventory and request a new approval.";
  }
  if (record.destination && (!host || Object.entries(changeDestination(host)).some(([key, value]) => record.destination[key] !== value))) {
    return `The destination for ${record.id} has changed since planning. Restore the original inventory settings or plan a new change.`;
  }
  const taken = record.snapshots?.before?.address;
  if (taken && taken !== host?.address) {
    return `${record.host} now points to ${host?.address ?? "localhost"}, but the before snapshot of ${record.id} was taken on ${taken}. Restore the original address or plan a new change.`;
  }
  return null;
}

// Unattended runs have no one to approve Administrator, and a subagent runs
// nothing elevated (the dispatcher refuses such a call before it gets here).
const mayElevate = (context) => context.headless?.() !== true && context.subagent !== true;

// The runner for one change_* call: the record's remote host, else the
// chat's elevated session when the change needs admin, Wingman is not
// elevated and the user approved this call to run elevated, else local.
export async function runnerFor(record, { signal, args, context } = {}) {
  const host = isRemoteRecord(record) ? winRmTarget(record.host) : null;
  const moved = changedPlace(record, host, args);
  if (moved) throw Object.assign(new Error(`Not executed: ${moved}`), { not_executed: true });
  if (host) return { runner: remoteRunner(host, context), elevated: null, via: "remote" };
  const elevated = await isElevated(signal);
  if (!record.requires_admin || elevated) return { runner: localRunner, elevated, via: "local" };
  if (context && args && elevationApproved.has(args) && mayElevate(context)) {
    return { runner: elevatedSessionRunner(context), elevated, via: "elevated-session" };
  }
  return { runner: localRunner, elevated, via: "local" };
}

// An approved elevated call first makes sure the session starts (UAC), so a
// declined prompt changes nothing and says so.
export async function ensureRunner(runner, signal) {
  if (runner.kind !== "elevated") return null;
  const reply = await runner.runProgram(ELEVATION_PROGRAM, { timeoutMs: 60_000, signal });
  // A reply means the session ran the probe, whatever else it reported.
  if (!reply?.error || hasReply(reply.stdout)) return null;
  return { error: `Not executed: the elevated (Administrator) session is not available: ${reply.error}`, not_executed: true, needs_admin: true };
}

// Runs one generated program and parses its reply line: the program's reply
// wins over an error the runner reported after it.
async function runProgram(runner, script, { timeoutMs = DEFAULT_PROGRAM_TIMEOUT_MS, signal } = {}) {
  const reply = await runner.runProgram(script, { timeoutMs, signal });
  const text = String(reply?.stdout ?? "");
  if (reply?.error && !hasReply(text)) return { ok: false, error: reply.error };
  const read = readReply(text);
  if (read.missing) return { ok: false, error: `Unexpected PowerShell reply: ${text.trim().slice(0, 300) || "(empty)"}` };
  if (read.unreadable !== undefined) return { ok: false, error: `Unreadable PowerShell reply: ${read.unreadable}` };
  return read.value;
}

// Runs a targetsProgram (src/changes-powershell.js) for the targets with
// these indexes. Resolves { replies: Map(index -> { ok, result } | { ok:
// false, error }), files, skipped, connect_failed? }: a target that did not
// reply (the program was stopped or never started) gets the run's error.
export async function runTargetsProgram(runner, script, indexes, { timeoutMs = DEFAULT_PROGRAM_TIMEOUT_MS, signal, files, collect } = {}) {
  const run = await runner.runProgram(script, { timeoutMs, signal, outputLimit: OUTPUT_PER_TARGET * Math.max(1, indexes.length),
    ...(files ? { files } : {}), ...(collect ? { collect } : {}) });
  const given = new Map(readReplies(run?.stdout).filter((reply) => indexes.includes(reply?.index)).map((reply) => [reply.index, reply]));
  const unanswered = { ok: false, error: run?.error ?? "The program ended before this target replied; its outcome is unknown.",
    outcome_unknown: !run?.not_executed && !run?.connect_failed, ...(run?.connect_failed ? { connect_failed: true } : {}) };
  const replies = new Map(indexes.map((index) => {
    const reply = given.get(index);
    if (!reply) return [index, unanswered];
    return [index, reply.ok === true ? { ok: true, result: reply.result } : { ok: false, error: String(reply.error ?? "The target failed.") }];
  }));
  return { replies, files: run?.files ?? {}, skipped: run?.skipped ?? [], ...(run?.connect_failed ? { connect_failed: true } : {}) };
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
function decodeCliXml(textValue) {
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

// Runs a change script in its own PowerShell process, streaming all output to
// logPath. Resolves { exit_code, output_head, output_tail, bytes } or an
// error with timed_out / cancelled / not_executed.
async function runScriptProcess({ script, scriptPath, logPath, timeoutMs = DEFAULT_SCRIPT_TIMEOUT_MS, signal }) {
  if (signal?.aborted) return { error: "Cancelled before the script started; nothing executed.", not_executed: true };
  writeFileSync(scriptPath, `﻿${script}`, { mode: 0o600 });
  const args = encodePowerShellCommand(script).length <= MAX_ENCODED_COMMAND
    ? powerShellArguments(script)
    : ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", scriptPath];
  const fd = openSync(logPath, "w", 0o600);
  let head = "", tail = "", bytes = 0, chars = 0, stderrBytes = 0;
  const stderrChunks = [];
  const collect = (chunk) => {
    try { writeSync(fd, chunk); } catch {}
    bytes += chunk.length;
    const textValue = chunk.toString("utf8");
    chars += textValue.length;
    if (head.length < HEAD_CHARS) head += textValue.slice(0, HEAD_CHARS - head.length);
    tail = (tail + textValue).slice(-TAIL_CHARS);
  };
  // stderr is CLIXML under -EncodedCommand; it is decoded once complete.
  const collectErrors = (chunk) => {
    if (stderrBytes < 8 * 1024 * 1024) stderrChunks.push(chunk);
    stderrBytes += chunk.length;
  };
  const run = await runPowerShellProcess(args, { timeoutMs, signal, onStdout: collect, onStderr: collectErrors });
  const result = run.startError ? { error: run.startError, not_executed: true }
    : run.stopped === "timed_out" ? { error: `The script timed out after ${Math.round(timeoutMs / 1000)} s and was stopped; it may have partly run.`, timed_out: true, exit_code: run.code }
      : run.stopped === "cancelled" ? { error: "Cancelled while the script was running; it may have partly run.", cancelled: true, exit_code: run.code }
        : { exit_code: run.code };
  const errors = decodeCliXml(Buffer.concat(stderrChunks).toString("utf8")).trim();
  if (errors) collect(Buffer.from(`${bytes ? "\r\n" : ""}---- errors and warnings ----\r\n${errors}\r\n`, "utf8"));
  try { closeSync(fd); } catch {}
  // Only what the head does not already show.
  const tailChars = Math.min(TAIL_CHARS, chars - head.length);
  return { ...result, output_head: head, output_tail: tailChars > 0 ? tail.slice(-tailChars) : "", bytes };
}
