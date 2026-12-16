// Safe changes: plan, snapshot, preview, apply (with verification), roll back,
// and a durable change log. The parts live in their own modules:
//   src/change-targets.js   the target types (one descriptor table)
//   src/change-records.js   record storage, diffs, change_log and the
//                           desktop Changes page (never runs PowerShell)
//   src/change-runners.js   where the PowerShell runs: locally, in the chat's
//                           elevated session, or on a WinRM inventory host
//   src/changes-powershell.js  the snapshot and restore programs
// This module holds the change_* operations and their approval text.
//
// Statuses: planned, applying, applied, verify_failed, failed, rolling_back,
// rolled_back, rollback_failed. Windows only: every program here is
// PowerShell.
//
// A snapshot, or a restore from snapshots, runs one program for all of a
// change's targets (one PowerShell process, or one WinRM round trip), each target
// with its own reply. On an inventory host the snapshot artifacts (state
// JSON, .reg export, file copy, task XML, policy export) come back as content
// into this record's folder (bounded, REMOTE_FILE_BUDGET_BYTES per run; a
// target whose files did not fit is taken again on its own), and rollback
// sends them back. read_only hosts refuse apply/rollback; production hosts
// are shown prominently in the approval.
import { closeSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, writeFileSync } from "node:fs";
import { removeTreeSync } from "./core/remove-tree.js";
import { basename, join } from "node:path";
import { randomUUID } from "node:crypto";
import { classifyCommand, describeRisk, mergeFindings } from "./command-safety.js";
import { preflightShellCommand, parsePowerShell, scriptReport, syntaxErrorsFor, SCRIPT_REPORT_PARSE } from "./script-check.js";
import { assignmentProblem, commandProblem, memberCallProblem, redirectionProblem, readOnlyCommandProblem, typeConversionProblem, READ_ONLY_PARSE } from "./read-only-commands.js";
import { writeOutputFile, fileStamp } from "./output-files.js";
import { recordDiagnostic } from "./diagnostics.js";
import { targetsProgram } from "./changes-powershell.js";
import { getHost, isLocalHostName } from "./hosts.js";
import { connectionLabel } from "./remote-approval.js";
import { powerShellHost } from "./windows-system.js";
import { winRmTarget, assessRemoteCommand, remoteSyntaxTarget, REMOTE_FILE_BUDGET_BYTES } from "./remote.js";
import { normalizeTarget, artifactName, stateName, targetArgs, targetType } from "./change-targets.js";
import {
  ROLLBACKABLE, isChangeId, recordDir, nowIso, text, reserveId, loadRecord, withChangeOperation, saveRecord, addHistory, readScript, scriptHash,
  statePath, readState, flattenState, clip, computeDiff, writeDiff, readDiff, boundedDiff, headLines,
} from "./change-records.js";
import {
  isRemoteRecord, isElevated, runnerFor, ensureRunner, approveElevation, runTargetsProgram, scriptPreamble, scriptEpilogue,
  changeDestination, changedPlace, rememberChangePlace,
} from "./change-runners.js";

const APPLYABLE = new Set(["planned", "failed"]);
const MAX_TARGETS = 25;
const MAX_SCRIPT_CHARS = 64_000;
const SNAPSHOT_TIMEOUT_MS = 180_000;
const DEFAULT_APPLY_TIMEOUT_S = 600;
const VERIFY_TIMEOUT_MS = 180_000;
// Parts of an apply script that prevent a dry run, kept in the record.
const MAX_STORED_BLOCKERS = 20;
// The input files one remote restore program is sent at most; a rollback
// with more is split into several programs.
const REMOTE_INPUT_BUDGET_BYTES = 16 * 1024 * 1024;
const WINDOWS_ONLY = "Safe changes (change_*) currently support Windows only.";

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

// ---------------------------------------------------------------------------
// Validation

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
function planHost(value, { hosts } = {}) {
  const name = text(value) || "localhost";
  if (isLocalHostName(name)) return "localhost";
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
// Refusals and locking

// The refusal when a record's script no longer has the text it was planned
// with (records from before script_sha256 are not checked), else null.
function changedScriptRefusal(record, names) {
  const hashes = record.script_sha256;
  if (!hashes) return null;
  const changed = names.filter((name) => hashes[name] && scriptHash(readScript(record.id, name)) !== hashes[name]);
  if (!changed.length) return null;
  return { error: `Not executed: ${changed.map((name) => `scripts/${name}.ps1`).join(", ")} of ${record.id} changed after the change was planned. Plan a new change to run a different script.`, not_executed: true };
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
  try { return await withLock(id, () => withChangeOperation(id, work)); }
  catch (error) { return { error: error.message, ...(error.not_executed === true ? { not_executed: true } : {}) }; }
}

// ---------------------------------------------------------------------------
// Script checks

// Parses each script once with PowerShell's own parser (the shared parse
// worker): its syntax errors, its check_script report (check) and, for names
// in classify, what preview needs (which commands declare -WhatIf, method
// calls and redirections).
async function analyzeScripts(scripts, classify = [], signal, target = undefined) {
  const result = {};
  for (const [name, value] of Object.entries(scripts)) {
    const script = String(value ?? "");
    let parsed;
    try {
      parsed = await parsePowerShell(script, { ...SCRIPT_REPORT_PARSE, signal, ...(classify.includes(name) ? READ_ONLY_PARSE : {}) });
    } catch (error) { return { error: `Could not parse the scripts: ${error.message}` }; }
    if (!parsed.available) return { error: `Could not parse the scripts: ${parsed.reason}` };
    result[name] = { parse_errors: syntaxErrorsFor(parsed, target).map((error) => `line ${error.line}: ${error.message}`), parsed,
      ...(script ? { check: scriptReport(parsed, { text: script, target }) } : {}) };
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
  const remoteHost = isRemoteRecord(plan) ? getHost(plan.host) : null;
  if (isRemoteRecord(plan) && !remoteHost) return { error: "The inventory host is no longer available.", not_executed: true };
  const scripts = Object.fromEntries(Object.entries(plan.scripts).filter(([, value]) => value));
  const analysis = await analyzeScripts(scripts, ["apply"], signal, scriptTarget({ host: plan.host }));
  if (analysis.error) return { error: analysis.error };
  const core = mayRunInPowerShell7({ host: plan.host });
  const dryRun = previewAnalysis(analysis.result.apply?.parsed, scripts.apply, { core });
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
    ...(remoteHost ? { destination: changeDestination(remoteHost) } : {}),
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
  const elevated = remoteHost ? null : await isElevated(signal);
  const warnings = [];
  if (record.requires_admin && elevated === false) warnings.push("This change needs administrator rights and Wingman is not elevated: change_apply and change_rollback will ask the user to run it as Administrator in this chat's elevated session (Windows shows one UAC prompt), and snapshots, preview and verify ask before running elevated.");
  if (remoteHost?.read_only) warnings.push(`${remoteHost.name} is marked read-only: change_apply and change_rollback will be refused there.`);
  if (core && dryRun.compatibilityModules.length) {
    warnings.push(`apply_script uses ${dryRun.compatibilityModules.join(", ")}, which PowerShell 7 loads only through the Windows PowerShell compatibility layer: it starts powershell.exe, which policy may block. Prefer commands PowerShell 7 runs natively (for Windows features, the DISM cmdlets such as Enable-WindowsOptionalFeature).`);
  }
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

// Remote programs see these paths relative to their own temp folder (see
// changes-powershell.js); "out-" files come back, "in-" files are sent.
// Files come back in name order within REMOTE_FILE_BUDGET_BYTES: the states,
// which restore needs, sort before the optional artifacts ("0" < "a").
const REMOTE_ROOT = "@@ROOT@@";
const REMOTE_STATE = "out-0-state-";
const REMOTE_ARTIFACT = "out-artifact-";

// What a snapshot program is given for one target: where it writes the state
// and the artifact (on a remote host, files the run collects).
function snapshotArgs(record, phase, target, remote) {
  if (!remote) return { ...targetArgs(target), state_path: statePath(record.id, phase, target), artifact: join(recordDir(record.id), phase, artifactName(target)) };
  return { ...targetArgs(target), state_path: `${REMOTE_ROOT}${REMOTE_STATE}${stateName(target)}`, artifact: `${REMOTE_ROOT}${REMOTE_ARTIFACT}${artifactName(target)}`,
    max_copy: Math.floor(REMOTE_FILE_BUDGET_BYTES * 0.8) };
}

// Runs one snapshot program for `targets` (see runTargetsProgram).
function runSnapshotProgram(record, phase, targets, { signal, runner }) {
  const remote = runner.kind === "remote";
  const program = targetsProgram("snapshot", targets.map((target) => ({ index: target.index, type: target.type, args: snapshotArgs(record, phase, target, remote) })));
  return runTargetsProgram(runner, program, targets.map((target) => target.index),
    { signal, timeoutMs: SNAPSHOT_TIMEOUT_MS * targets.length, ...(remote ? { collect: "out-" } : {}) });
}

// Stores what a remote snapshot returned for one target (its state JSON and
// artifacts) under this record's phase folder, and returns its reply.
function storeRemoteSnapshot(record, phase, target, reply, { files, skipped }) {
  if (!reply.ok) return reply;
  const stateFile = `${REMOTE_STATE}${stateName(target)}`;
  if (!files[stateFile]) {
    return { ok: false, error: skipped.includes(stateFile) ? "The target's state is too large to transfer from the remote host; choose a narrower target." : "The remote host returned no state for this target." };
  }
  const dir = join(recordDir(record.id), phase);
  const state = JSON.parse(files[stateFile].toString("utf8").replace(/^﻿/, ""));
  const own = (name) => name.startsWith(`${REMOTE_ARTIFACT}t${target.index}-`) && !/[\\/]/.test(name.slice(REMOTE_ARTIFACT.length));
  const notTransferred = skipped.filter(own).map((name) => name.slice(REMOTE_ARTIFACT.length));
  // A file copy that could not be transferred cannot be restored from.
  if (target.type === "file" && notTransferred.length && state.copied) state.copied = false;
  writeFileSync(statePath(record.id, phase, target), JSON.stringify(state), { mode: 0o600 });
  for (const [name, content] of Object.entries(files)) {
    if (own(name)) writeFileSync(join(dir, name.slice(REMOTE_ARTIFACT.length)), content, { mode: 0o600 });
  }
  return notTransferred.length ? { ...reply, result: { ...reply.result, artifacts_not_transferred: notTransferred } } : reply;
}

// Whether some of a remote target's files did not fit in the run's budget
// beside the other targets' files.
const filesSkipped = (target, skipped) => skipped.some((name) => name === `${REMOTE_STATE}${stateName(target)}` || name.startsWith(`${REMOTE_ARTIFACT}t${target.index}-`));

// Snapshots every target in one program and returns Map(index -> reply). On
// a remote host a target whose files did not all fit is taken again on its
// own, with the whole budget, before what came back is stored.
async function snapshotTargets(record, phase, { signal, runner }) {
  const run = await runSnapshotProgram(record, phase, record.targets, { signal, runner });
  if (runner.kind !== "remote") return run.replies;
  const replies = new Map();
  for (const target of record.targets) {
    let returned = run;
    if (run.replies.get(target.index).ok && record.targets.length > 1 && filesSkipped(target, run.skipped) && !signal?.aborted) {
      returned = await runSnapshotProgram(record, phase, [target], { signal, runner });
    }
    replies.set(target.index, storeRemoteSnapshot(record, phase, target, returned.replies.get(target.index), returned));
  }
  return replies;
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

// A failed target's error; nothing ran for it when the host could not be reached.
const replyError = (reply) => reply.connect_failed ? `not attempted: ${reply.error}` : reply.error;

// Exported for tests, which pass their own runner.
export async function takeSnapshot(record, phase, { signal, runner }) {
  const dir = join(recordDir(record.id), phase);
  removeTreeSync(dir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const elevated = runner.kind === "elevated" ? true : runner.kind === "remote" ? null : await isElevated(signal);
  const results = [];
  if (!signal?.aborted) {
    let replies;
    try { replies = await snapshotTargets(record, phase, { signal, runner }); }
    catch (error) { replies = new Map(record.targets.map((target) => [target.index, { ok: false, error: error.message }])); }
    for (const target of record.targets) {
      const reply = replies.get(target.index);
      const needsAdmin = reply.ok && reply.result?.needs_admin === true;
      if (needsAdmin) markNeedsAdmin(record, target);
      results.push({
        index: target.index, label: target.label, ok: reply.ok === true && !needsAdmin,
        ...(reply.ok ? { summary: reply.result } : { error: replyError(reply) }),
        ...(needsAdmin ? { needs_admin: true, error: "Reading this target needs administrator rights." } : {}),
      });
    }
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
      if (rollbackUnconfirmed(record)) checkInterruptedRollback(record, summary, diff, result);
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
// Running the record's scripts


async function runRecordScript(record, name, { signal, runner, whatIf = false, timeoutMs }) {
  const dir = recordDir(record.id);
  mkdirSync(join(dir, "logs"), { recursive: true, mode: 0o700 });
  const label = whatIf ? "preview" : name;
  const logPath = join(dir, "logs", `${label}-${fileStamp()}-${randomUUID().slice(0, 4)}.log`);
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

const passed = (run) => finished(run) && run.exit_code === 0 && !run.error;
// The script ran to its own end: it reported an exit code and was not stopped
// (cancel, timeout) or prevented from starting (unreachable host, no session).
const finished = (run) => typeof run.exit_code === "number" && !run.timed_out && !run.cancelled && !run.not_executed && !run.outcome_unknown;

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
// redirection, conversion to a type, assignment and -WhatIf override, each
// with its line and text.
function previewItems(parsed, script = "") {
  const items = [];
  for (const command of parsed?.commands ?? []) {
    const source = Number.isInteger(command.start) && Number.isInteger(command.end) ? script.slice(command.start, command.end) : "";
    items.push({ ...command, name: command.resolved ?? command.name ?? "", kind: command.kind ?? "unknown", source });
  }
  for (const member of parsed?.members ?? []) items.push({ line: member.line, text: member.text, name: member.name, kind: member.static ? "static_method" : "method" });
  for (const redirect of parsed?.redirects ?? []) items.push({ line: redirect.line, text: redirect.text, target: redirect.target, kind: "redirect" });
  for (const type of parsed?.types ?? []) if (!type.member) items.push({ line: type.line, text: `[${type.name}]`, name: type.name, kind: "type" });
  for (const assignment of parsed?.assignments ?? []) items.push({ line: assignment.line, text: assignment.text, target: assignment.target, variable: assignment.variable, name: "", kind: "assignment" });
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

// Modules that PowerShell 7 loads only through the Windows PowerShell
// compatibility layer: their commands are proxies that run in a hidden
// powershell.exe (implicit remoting), which may not pass the preview's
// $WhatIfPreference on, so they could really make the change. The layer also
// starts Windows PowerShell, which policy blocks on some machines. Matched by
// command name: the parse does not say which module a command comes from.
// Microsoft.PowerShell.LocalAccounts and GroupPolicy are listed to be safe:
// whether PowerShell 7 loads them natively depends on the Windows version.
const COMPATIBILITY_LAYER_COMMANDS = [
  { module: "ServerManager", pattern: /^[a-z]+-windowsfeature$|^[a-z]+-servermanagerstandarduserremoting$/i },
  { module: "WebAdministration", pattern: /^(?!invoke-webrequest$)[a-z]+-web[a-z]*$/i },
  { module: "ADDSDeployment", pattern: /^[a-z]+-adds[a-z]*$/i },
  { module: "RemoteDesktop", pattern: /^[a-z]+-rd[a-z]+$/i },
  { module: "WindowsServerBackup", pattern: /^[a-z]+-wb[a-z]+$/i },
  { module: "UpdateServices", pattern: /^[a-z]+-wsus[a-z]*$/i },
  { module: "PSScheduledJob", pattern: /^[a-z]+-(scheduledjob|scheduledjoboption|jobtrigger)$/i },
  { module: "BestPractices", pattern: /^[a-z]+-bpa[a-z]+$/i },
  { module: "ADFS", pattern: /^[a-z]+-adfs[a-z]+$/i },
  { module: "GroupPolicy", pattern: /^[a-z]+-gp(o|link|inheritance|permission|prefregistryvalue|registryvalue|resultantsetofpolicy|startergpo)$/i },
  { module: "Microsoft.PowerShell.LocalAccounts", pattern: /^[a-z]+-local(user|group|groupmember)$/i },
];
const COMMAND_KINDS = new Set(["cmdlet", "function", "unknown", null, undefined]);

// The compatibility-layer module a parsed command belongs to, or null.
export function compatibilityLayerModule(item) {
  if (!COMMAND_KINDS.has(item?.kind)) return null;
  const name = String(item.name ?? "");
  return COMPATIBILITY_LAYER_COMMANDS.find((entry) => entry.pattern.test(name))?.module ?? null;
}

// The command itself was given -WhatIf (or an abbreviation, or -WhatIf:$true).
const explicitWhatIf = (item) => !item.whatifDisabled
  && (item.elements ?? []).some((element) => element?.kind === "parameter" && /^-?wh(a(t(if?)?)?)?$/i.test(String(element.name ?? "")));

// Whether a change's scripts may run in PowerShell 7: this machine's
// PowerShell (the resolver's), or a host's endpoint unless it is pinned to
// Windows PowerShell 5.1 (auto prefers PowerShell 7).
// The PowerShell version a change's scripts must parse in: the local host's,
// or on a remote host 5.1 unless it is pinned to PowerShell 7.
function scriptTarget(record) {
  if (!isRemoteRecord(record)) return undefined;
  const entry = getHost(record.host);
  return entry ? remoteSyntaxTarget([entry]) : "5.1";
}

export function mayRunInPowerShell7(record, { host = powerShellHost(), hosts } = {}) {
  if (!isRemoteRecord(record)) return host.edition === "core";
  const entry = hosts ? hosts.find((candidate) => candidate.name === record.host) : getHost(record.host);
  return (entry?.endpoint ?? "auto") !== "Microsoft.PowerShell";
}

// One item of previewItems -> { blocking, whatif, native, reason }.
// core: the preview may run in PowerShell 7 (mayRunInPowerShell7).
export function classifyPreviewCommand(item, { core = false } = {}) {
  const name = String(item.name ?? "");
  const compatibility = core ? compatibilityLayerModule(item) : null;
  if (compatibility && !explicitWhatIf(item)) {
    return { blocking: true, compatibility,
      reason: `${name} is in the ${compatibility} module, which PowerShell 7 loads through the Windows PowerShell compatibility layer (a hidden powershell.exe, blocked by policy on some machines); it may not pass the preview's -WhatIf on and could really run. A command given -WhatIf itself is previewed` };
  }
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
    case "assignment": return assignmentProblem(item)
      ? { blocking: true, reason: "an assignment to anything but a variable of the session ignores -WhatIf and would really be made" }
      : { blocking: false, reason: "sets a variable of the session" };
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
function previewAnalysis(parsed, script, { core = false } = {}) {
  const classified = previewItems(parsed, script).map((item) => ({ ...item, ...classifyPreviewCommand(item, { core }) }));
  const item = (command) => ({ line: command.line, command: command.text, reason: command.reason });
  const blocking = classified.filter((command) => command.blocking);
  return {
    blocking: blocking.map(item),
    nativeCommands: [...new Set(blocking.filter((command) => command.native).map((command) => command.name))],
    whatIfCapable: classified.filter((command) => command.whatif).map(item),
    compatibilityModules: core ? [...new Set(classified.map(compatibilityLayerModule).filter(Boolean))] : [],
  };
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
    const analysis = await analyzeScripts({ apply }, ["apply"], signal, scriptTarget(record));
    if (analysis.error) return { error: analysis.error };
    const dryRun = previewAnalysis(analysis.result.apply?.parsed, apply, { core: mayRunInPowerShell7(record) });
    const { blocking, nativeCommands, whatIfCapable, compatibilityModules } = dryRun;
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
        ...(compatibilityModules.length ? { compatibility_layer_modules: compatibilityModules } : {}),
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

// A process that died after the checkpoint leaves "applying". A stopped
// runner can return without a final result. Neither is evidence that the
// script failed before making changes, even after a chat or app restart.
function applyUnconfirmed(record) {
  return record.status === "applying" || (record.status === "failed" && record.apply?.outcome_unknown === true);
}

function unconfirmedRefusal(record) {
  return { error: `${record.id} may already have changed the target. Run change_verify before deciding whether to roll back or plan a new change.`,
    not_executed: true, verification_required: true };
}

export async function applyChange(args = {}, context = {}) {
  const { signal } = context;
  return changeOperation(args, async (record) => {
    if (applyUnconfirmed(record)) return unconfirmedRefusal(record);
    if (!APPLYABLE.has(record.status)) {
      return { error: `${record.id} is ${record.status}; only planned (or failed) changes can be applied. Roll it back or plan a new change.` };
    }
    const changed = changedScriptRefusal(record, ["apply", "verify"]);
    if (changed) return changed;
    const { runner, refusal } = await changingRunner(record, "change_apply", { signal, args, context });
    if (refusal) return refusal;
    const snapshotDue = await beforeSnapshotIsDue(record, runner, signal);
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
    record.apply = { at: nowIso(), exit_code: applyRun.exit_code ?? null, ...(!finished(applyRun) ? { outcome_unknown: true } : {}),
      ...(applyRun.error ? { error: applyRun.error } : {}), log: applyRun.log, duration_ms: applyRun.duration_ms };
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
      ...(record.apply.outcome_unknown ? { outcome_unknown: true, error: "The apply script did not report a final result. Inspect the target before retrying." }
        : record.status !== "applied" ? { error: record.status === "verify_failed" ? "The change did not pass verification." : "The apply script failed." } : {}),
      ...(runner.kind === "elevated" ? { elevated: true } : {}),
      apply: scriptSummary(applyRun),
      ...(verifyRun ? { verify: { passed: passed(verifyRun), ...scriptSummary(verifyRun) } } : { verify: "not run (apply did not succeed)" }),
      ...(diff ? { diff: boundedDiff(diff) } : { diff: "not captured (cancelled)" }),
      ...(outputFile ? { output_file: outputFile } : {}),
      record_path: recordDir(record.id),
      next: record.apply.outcome_unknown ? "Check the recorded change and its current state with change_verify before deciding how to proceed."
        : record.status === "applied"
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
    if (applyUnconfirmed(record) || record.status === "applied" || record.status === "verify_failed") {
      record.status = ok ? "applied" : "verify_failed";
    }
    addHistory(record, ok ? "verify_passed" : "verify_failed");
    saveRecord(record);
    recordDiagnostic("change", { action: "verify", outcome: ok ? "passed" : "failed", exit_code: run.exit_code ?? undefined });
    return {
      action: "change_verified", id: record.id, host: record.host, passed: ok, status: record.status, ...scriptSummary(run),
      ...(!ok && record.status !== "rolled_back" ? { error: run.error || "The change did not pass verification." } : {}),
      ...(record.status === "rolled_back" ? { note: "This change was rolled back; a failing verify_script is expected." } : {}),
      ...(rollbackUnconfirmed(record) ? { note: "This checks the applied state. Use change_snapshot with phase after to check the interrupted rollback." } : {}),
    };
  });
}

// ---------------------------------------------------------------------------
// change_rollback

function rollbackUnconfirmed(record) {
  return record.status === "rolling_back" || (record.status === "rollback_failed" && record.rollback?.outcome_unknown === true);
}

function interruptedRollback(record) {
  return { error: `${record.id} may already have been rolled back. Run change_snapshot with phase after to compare the current state with the before snapshot before retrying.`,
    not_executed: true, verification_required: true };
}

// A verify script checks the desired (applied) state, not the original
// one. Only a complete comparison can resolve an interrupted rollback.
function checkInterruptedRollback(record, summary, diff, result) {
  if (!summary.complete || !diff.targets.every(target => target.comparable)) {
    result.error = "The interrupted rollback is still unconfirmed. A complete snapshot of every target is required.";
    result.verification_required = true;
    return;
  }
  const restored = diff.count === 0;
  record.status = restored ? "rolled_back" : "rollback_failed";
  record.rollback = { ...record.rollback, checked_at: nowIso(), ok: restored, outcome_unknown: false, remaining_differences: diff.count };
  addHistory(record, "rollback_checked", { remaining: diff.count });
  saveRecord(record);
  result.status = record.status;
  result.restored_matches_before = restored;
  if (!restored) result.error = "Rollback left differences. Review the comparison before requesting another rollback.";
}

function restorableProblems(record) {
  const before = record.snapshots.before;
  if (!before) return record.targets.map((target) => `${target.label}: no before snapshot`);
  return record.targets.flatMap((target) => {
    const snap = before.targets.find((entry) => entry.index === target.index);
    if (targetType(target.type).restorable === false) return [`${target.label}: ${target.type} targets need a rollback_script`];
    if (!snap?.ok) return [`${target.label}: ${snap?.error ?? "not captured"}`];
    return [];
  });
}

// What a restore program is given for one target, and on a remote host the
// files it is sent: the before state and artifacts ("in-" names).
function restoreItem(record, target, remote) {
  const dir = recordDir(record.id);
  const files = {};
  if (remote) {
    files[`in-state-${stateName(target)}`] = readFileSync(statePath(record.id, "before", target));
    for (const name of readdirSync(join(dir, "before"))) {
      if (name !== stateName(target) && name.startsWith(artifactName(target))) files[`in-artifact-${name}`] = readFileSync(join(dir, "before", name));
    }
  }
  const args = {
    ...targetArgs(target),
    before_path: remote ? `${REMOTE_ROOT}in-state-${stateName(target)}` : statePath(record.id, "before", target),
    before_artifact: remote ? `${REMOTE_ROOT}in-artifact-${artifactName(target)}` : join(dir, "before", artifactName(target)),
    before_elevated: record.snapshots.before?.elevated ?? null,
  };
  return { index: target.index, type: target.type, args, files, bytes: Object.values(files).reduce((sum, content) => sum + content.length, 0) };
}

// Consecutive items, split so that no group is sent more than `budget`
// bytes of files (an item larger than that goes alone).
function groupsWithin(items, budget) {
  const groups = [];
  let size = 0;
  for (const item of items) {
    if (!groups.length || size + item.bytes > budget) { groups.push([]); size = 0; }
    groups.at(-1).push(item);
    size += item.bytes;
  }
  return groups;
}

// Restores every target from the before snapshot, last target first, in one
// program (on a remote host, one per REMOTE_INPUT_BUDGET_BYTES of files).
// The program that ran is kept as scripts/restore.ps1 (restore-N.ps1 for
// more than one). Returns the steps, one per target.
async function restoreTargets(record, { signal, runner }) {
  const remote = runner.kind === "remote";
  const targets = [...record.targets].reverse();
  const items = targets.map((target) => restoreItem(record, target, remote));
  const groups = remote ? groupsWithin(items, REMOTE_INPUT_BUDGET_BYTES) : [items];
  const replies = new Map();
  let unreachable = null;
  for (const [number, group] of groups.entries()) {
    const indexes = group.map((item) => item.index);
    if (signal?.aborted || unreachable) {
      for (const index of indexes) replies.set(index, { ok: false, error: unreachable ? `not attempted: ${unreachable}` : "cancelled before this target" });
      continue;
    }
    const program = targetsProgram("restore", group);
    writeFileSync(join(recordDir(record.id), "scripts", groups.length > 1 ? `restore-${number + 1}.ps1` : "restore.ps1"), program, { mode: 0o600 });
    const files = Object.assign({}, ...group.map((item) => item.files));
    const run = await runTargetsProgram(runner, program, indexes, { signal, timeoutMs: SNAPSHOT_TIMEOUT_MS * group.length, ...(remote ? { files } : {}) });
    if (run.connect_failed) unreachable = run.replies.get(indexes[0]).error;
    for (const [index, reply] of run.replies) replies.set(index, reply.connect_failed ? { ...reply, error: replyError(reply) } : reply);
  }
  return targets.map((target) => {
    const reply = replies.get(target.index);
    return { label: target.label, ok: reply.ok === true, ...(reply.ok ? reply.result : { error: reply.error }) };
  });
}

export async function rollbackChange(args = {}, context = {}) {
  const { signal } = context;
  return changeOperation(args, async (record) => {
    if (rollbackUnconfirmed(record)) return interruptedRollback(record);
    if (!ROLLBACKABLE.has(record.status)) return { error: `${record.id} is ${record.status}; there is nothing to roll back.` };
    const useScript = Boolean(record.scripts.rollback);
    const problems = useScript ? [] : restorableProblems(record);
    if (problems.length) return { error: `${record.id} cannot be restored from its snapshots: ${problems.join("; ")}. Nothing was changed.`, not_executed: true };
    const changed = changedScriptRefusal(record, useScript ? ["rollback"] : []);
    if (changed) return changed;
    const { runner, refusal } = await changingRunner(record, "change_rollback", { signal, args, context });
    if (refusal) return refusal;
    if (signal?.aborted) return { error: "Cancelled before rollback; nothing executed.", not_executed: true };

    record.status = "rolling_back";
    addHistory(record, "rollback_started", { method: useScript ? "script" : "snapshot" });
    saveRecord(record);
    const dir = recordDir(record.id);
    let steps;
    let scriptRun = null;
    if (useScript) {
      scriptRun = await runRecordScript(record, "rollback", { signal, runner, timeoutMs: (record.timeout_seconds ?? DEFAULT_APPLY_TIMEOUT_S) * 1000 });
      steps = [{ method: "rollback_script", ok: passed(scriptRun), ...scriptSummary(scriptRun) }];
    } else {
      try { steps = await restoreTargets(record, { signal, runner }); }
      catch (error) { steps = [...record.targets].reverse().map((target) => ({ label: target.label, ok: false, error: error.message })); }
    }
    const restored = signal?.aborted ? null : await takeSnapshot(record, "restored", { runner });
    const comparison = restored ? computeDiff(record, "before", "restored") : null;
    const ran = steps.every((step) => step.ok);
    const remaining = comparison ? comparison.targets.filter((target) => target.changes.length || !target.comparable) : [];
    const unknown = !restored?.complete || !comparison?.targets.every(target => target.comparable)
      || Boolean(scriptRun && !finished(scriptRun) && !scriptRun.not_executed);
    record.status = ran && !unknown && remaining.length === 0 ? "rolled_back" : "rollback_failed";
    record.rollback = { at: nowIso(), method: useScript ? "script" : "snapshot", ok: record.status === "rolled_back", remaining_differences: comparison?.count ?? null,
      ...(unknown ? { outcome_unknown: true } : {}), ...(scriptRun ? { log: scriptRun.log } : {}) };
    addHistory(record, record.status, { remaining: comparison?.count ?? null });
    saveRecord(record);
    const outputFile = scriptRun ? saveOutputFile(`change-rollback-${record.id}`, [["rollback", scriptRun]]) : undefined;
    recordDiagnostic("change", { action: "rollback", outcome: record.status, count: record.targets.length });
    return {
      action: "change_rolled_back", id: record.id, host: record.host, status: record.status, method: useScript ? "rollback_script" : "restore from before snapshot",
      ...(record.status === "rolled_back" ? {} : { error: "Rollback did not confirm the original state. Inspect the remaining differences." }),
      ...(unknown ? { outcome_unknown: true, verification_required: true } : {}),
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
  const host = place.host ? { name: place.host.name, production: place.host.production === true, read_only: place.host.read_only === true,
    destination: `${place.host.address} · ${connectionLabel(place.host)}` } : { name: "localhost" };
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

// Risk findings for a script that runs on this machine, found the way
// run_shell finds them: the text classifier, plus the parsed commands when
// PowerShell's parser is available.
async function localScriptFindings(script, signal) {
  const findings = mergeFindings([], scriptRisk(script));
  let parsed = null;
  try { parsed = await preflightShellCommand(script, { signal }); }
  catch (error) { if (signal?.aborted) throw error; }
  return parsed?.available && !parsed.blocked ? mergeFindings(findings, parsed.findings) : findings;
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
//   (then no UAC prompt appears). Unattended runs never elevate, and the
//   dispatcher refuses a subagent's call that comes back elevated.
// - remote change: read_only hosts refuse apply and rollback; preview and
//   verify scripts and custom snapshot read_commands get run_remote's checks
//   (read_only hosts and unattended runs refuse what is not read-only,
//   production asks).
export async function assessChangeTool(name, args = {}, { headless = false, signal } = {}) {
  let record;
  try { record = loadRecord(text(args.id)); } catch { return null; }
  if (name === "change_apply" && applyUnconfirmed(record)) return { blocked: unconfirmedRefusal(record) };
  if (name === "change_rollback" && rollbackUnconfirmed(record)) return { blocked: interruptedRollback(record) };
  const place = await executionPlace(record, signal);
  if (place.host?.missing) return { blocked: { error: `Not executed: ${record.host} is no longer in the host inventory.`, not_executed: true } };
  const moved = changedPlace(record, place.host);
  if (moved) return { blocked: { error: `Not executed: ${moved}`, not_executed: true } };
  rememberChangePlace(args, place.host);
  const commands = scriptsRunBy(name, record).map((script) => script.text);
  if (!place.host) {
    const findings = [];
    for (const command of commands) mergeFindings(findings, await localScriptFindings(command, signal));
    if (headless) return findings.length ? { blocked: unattendedScriptRefusal(name, record, findings) } : null;
    // targets (with a risk) keeps "always allow" off the prompt: a rule for
    // the whole tool could not answer for the next record's script.
    if (!place.elevate) return findings.length ? { findings, targets: placeTargets(place) } : null;
    approveElevation(args);
    const always = name === "change_apply" || name === "change_rollback";
    const reasons = [ELEVATION_REASON];
    return { elevated: true, ...(findings.length ? { findings } : {}), targets: placeTargets(place, reasons), ...(always ? {} : { policy: { reasons } }) };
  }
  if ((name === "change_apply" || name === "change_rollback") && place.host.read_only) return { blocked: readOnlyHostError(record, name) };
  const findings = [];
  const reasons = [];
  for (const command of commands) {
    const assessment = await assessRemoteCommand({ hosts: [record.host], command }, { headless, signal, hosts: [place.host] });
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
  const findings = mergeFindings([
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

