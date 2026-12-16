// Script library tools (core in ../scripts.js): save scripts that worked as
// reusable, versioned tools, list/show them, run them with validated
// parameters, test them, and delete or export them.
//
// script_run goes through the same path as run_shell: the approval decision
// (with the script's risk findings, via the preflight below), then this
// chat's persistent PowerShell session (or a fresh process), with timeouts,
// cancellation and full output files. Parameter values are written to a
// temp JSON file and splatted; they never appear in the command text.
import {
  saveScript, listScripts, showScript, prepareScriptRun, loadSavedScript, loadScriptTests, scriptRiskFindings, recordScriptRun, testScript,
  generateTests, deleteScript, exportScript, writeParamsFile, buildRunCommand, SHOWN_SCRIPT_ORIGINS, validateScriptName, scriptSaveSource,
  checkLibraryScript,
} from "../scripts.js";
import { formatParseErrors } from "../script-check.js";
import { runShellInSession } from "./shell-session.js";
import { runRemoteScript, assessRemoteCommand } from "../remote.js";
import { resolveTargets } from "../hosts.js";
import { checkRemoteCall } from "../remote-approval.js";
import { writeOutputFile } from "../output-files.js";
import { commonTarget } from "../tool-presentation.js";
import { toolDefinition } from "./tool-definition.js";
import { formatArgValue, formatGenericApproval, formatRiskLines, formatTargetLines } from "../ui-helpers.js";
import { DATA_DIR_LABEL } from "../data-dir.js";

const definition = toolDefinition;

const NAME = { type: "string", description: "Script name, e.g. Get-DiskReport (letters, digits, - and _)." };

const definitions = [
  definition("script_save",
    `Save a PowerShell script to the script library (${DATA_DIR_LABEL}/scripts) as a reusable, versioned tool. It is parsed first: scripts with `
      + "syntax errors are refused. Parameters come from its param() block (types, Mandatory, ValidateSet, help), and risky operations, "
      + "admin needs and PowerShell compatibility are recorded (checked for the PowerShell its #Requires names, else the one scripts run in here). If it has no comment-based help, help is generated from the "
      + "description and parameters and added at the top (the code itself is not changed). Saving over an existing name needs "
      + "overwrite: true and keeps every earlier version. Give exactly one of text or path: to save a .ps1 file that is already on "
      + "disk pass its path, never read it and retype it as text.",
    {
      name: NAME,
      text: { type: "string", description: "The full script text. Use a param() block for inputs instead of hard-coded values." },
      path: { type: "string", description: "Instead of text: a .ps1 file to import exactly as it is (UTF-8 or UTF-16). The user is shown the file; origin defaults to user." },
      description: { type: "string", maxLength: 2000, description: "What the script does; the first line becomes the help synopsis." },
      tags: { type: "array", items: { type: "string" }, maxItems: 20, description: "Short lowercase tags, e.g. [\"ad\", \"users\"]." },
      overwrite: { type: "boolean", description: "Save as the next version of an existing script." },
      origin: { type: "string", enum: SHOWN_SCRIPT_ORIGINS, description: "Who wrote it: user, wingman (default) or learned." },
    }, ["name", "description"]),
  definition("script_list",
    "List saved scripts in the script library, optionally filtered by words or a tag: name, description, tags, version, parameters, "
      + "admin/risk flags and run stats. Check here before writing a new script. Read-only.",
    { query: { type: "string", description: "Words that must all appear in the name, description, tags or parameter names." },
      tag: { type: "string", description: "Only scripts with this tag." } }),
  definition("script_show",
    "Show one saved script: its text, parameters, requirements, recorded risks, version history and run stats. diff: true adds a "
      + "line diff against the previous version. Read-only.",
    { name: NAME, version: { type: "integer", minimum: 1, description: "Version to show (default: current)." },
      diff: { type: "boolean", description: "Include a diff against the previous version." } }, ["name"]),
  definition("script_run",
    "Run a saved script with named parameters, in this chat's PowerShell session (fresh: true for a one-off process). Parameter names "
      + "and types are checked against the script's param() block first; values are passed as data (never pasted into code). The user "
      + "approves the run, seeing the script, version, parameters and its risk findings. Output, exit code and full_output_path are "
      + "returned like run_shell, and the run is recorded in the script's stats.",
    {
      name: NAME,
      parameters: { type: "object", description: "Parameter values by name, e.g. {\"ComputerName\": \"srv01\", \"Days\": 7, \"Force\": true}. Lists for [string[]] parameters; true/false for switches." },
      fresh: { type: "boolean", description: "Run in a new one-off PowerShell process instead of the chat's session." },
      timeout_ms: { type: "integer", minimum: 1000, maximum: 300000, description: "Timeout (default 60000, max 300000)." },
      host: { type: "string", description: "Run on a WinRM inventory host (or tag:<tag> for several) instead of this machine; per-host results like run_remote. Read-only hosts refuse scripts that are not read-only; production hosts always ask." },
    }, ["name"]),
  definition("script_test",
    "Test a saved script without installing anything: runs its Pester tests (tests/<name>.Tests.ps1) when a Pester that runs here is installed (PowerShell 7 needs Pester 4 or later), "
      + "else PSScriptAnalyzer when installed, else a parse-only check, and reports which was used. Pester runs the tests file, which may run the script: the user sees the risks of both.",
    { name: NAME }, ["name"]),
  definition("script_generate_tests",
    "Write a starter Pester tests file for a saved script (parse, help and parameter checks; it does not run the script), "
      + "in the syntax of the installed Pester version. Refuses to replace an existing file unless overwrite is true.",
    { name: NAME, overwrite: { type: "boolean", description: "Replace an existing tests file." } }, ["name"]),
  definition("script_delete",
    `Delete a saved script from the library. An archive copy (all versions, tests and stats) is kept in ${DATA_DIR_LABEL}/scripts/.archive.`,
    { name: NAME }, ["name"]),
  definition("script_export",
    "Copy the current version of a saved script (with its help) to a .ps1 file or into an existing folder, e.g. to share or deploy it.",
    { name: NAME, path: { type: "string", description: "Target .ps1 path or an existing folder." },
      overwrite: { type: "boolean", description: "Replace an existing file." } }, ["name", "path"]),
];

// script_run / script_test: tool.details comes from the preflight below
// (script version, bound parameters, admin needs, local edits). Parameter
// values are shown as JSON literals: exactly the data passed.
function formatScriptApproval(tool, color) {
  const args = tool?.args ?? {};
  const details = tool?.details ?? {};
  const risk = formatRiskLines(tool?.risk, color);
  const version = details.version ? ` v${details.version}` : "";
  const headline = tool?.name === "script_test" ? `Test saved script: ${args.name}${version} (Pester tests may run it)` : `Run saved script: ${args.name}${version}`;
  const targets = formatTargetLines(tool?.targets, color);
  const lines = [...targets, ...risk, ...(risk.length || targets.length ? [""] : []), color.bold(headline)];
  if (tool?.name === "script_run") {
    const parameters = Object.entries(details.parameters ?? args.parameters ?? {});
    if (!parameters.length) lines.push(color.dim("  (no parameters)"));
    for (const [name, value] of parameters) lines.push(color.dim(`  -${name} ${formatArgValue(JSON.stringify(value))}`));
    if (args.host || details.host) lines.push(color.dim(`  host: ${args.host || details.host}`));
    if (args.fresh === true) lines.push(color.dim("  in a fresh one-off PowerShell process"));
  }
  if (tool?.name === "script_test" && details.tests_file) lines.push(color.dim(`  Pester runs tests/${details.tests_file}; its risks are listed with the script's`));
  if (details.admin) lines.push(color.yellow(`Needs administrator rights${details.admin.length ? `: ${details.admin.slice(0, 3).join("; ")}` : ""}`));
  if (details.modified) lines.push(color.yellow(color.bold("⚠ script.ps1 was changed outside Wingman after it was saved")));
  return lines.join("\n");
}

// script_save with a path: the script text is not in the call, so the
// approval says which file is being imported, what it would do, and how it
// starts. tool.details comes from the preflight below; a save with text has
// none and keeps the generic text.
function formatScriptSaveApproval(tool, color) {
  const details = tool?.details;
  if (details?.kind !== "script_import") return formatGenericApproval(tool, color);
  const args = tool?.args ?? {};
  // File content is shown as plain text: control characters never reach a terminal.
  const plain = (value) => String(value ?? "").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, " ");
  const lines = [color.bold(`Import into the script library: ${args.name}`), color.dim(`  from: ${plain(details.path)}`),
    color.dim(`  ${details.lines} line${details.lines === 1 ? "" : "s"}, ${details.bytes} bytes, ${details.encoding}`)];
  for (const key of ["description", "tags", "overwrite", "origin"]) {
    if (args[key] !== undefined) lines.push(color.dim(`  ${key}: ${formatArgValue(args[key])}`));
  }
  for (const risk of details.risks ?? []) lines.push(color.yellow(`⚠ ${risk.label}${risk.reason ? ` — ${risk.reason}` : ""}`));
  if (details.admin) lines.push(color.yellow(`Needs administrator rights${details.admin.length ? `: ${details.admin.slice(0, 3).join("; ")}` : ""}`));
  lines.push("", plain(details.preview));
  if (details.more_lines > 0) lines.push(color.dim(`... (${details.more_lines} more lines)`));
  return lines.join("\n");
}

// Host-only definition fields (src/features/index.js): how an approval reads,
// and the library changes subagents never make.
const HOST_FIELDS = {
  script_save: { formatApproval: formatScriptSaveApproval, subagents: false },
  script_run: { formatApproval: formatScriptApproval },
  script_test: { formatApproval: formatScriptApproval },
  script_generate_tests: { subagents: false },
  script_delete: { subagents: false },
};
for (const entry of definitions) Object.assign(entry, HOST_FIELDS[entry.function.name]);

// ---------------------------------------------------------------------------
// Remote hosts: script_run host runs the saved script on WinRM inventory
// hosts (src/remote.js runRemoteScript), with run_remote's policies applied
// to the script text: read_only hosts refuse a script that is not read-only,
// production hosts always ask, unattended runs only run read-only scripts.

// The inventory hosts a `host` argument names (a name or tag:<tag>), or throws.
function remoteScriptTargets(host, hosts) {
  if (typeof host !== "string" || !host.trim()) throw new Error("host must be an inventory host name or tag:<tag>.");
  const targets = resolveTargets([host], hosts);
  const unsupported = targets.filter((entry) => entry.transport !== "winrm");
  if (unsupported.length) throw new Error(`${unsupported.map((entry) => entry.name).join(", ")} ${unsupported.length === 1 ? "is not a WinRM (Windows) host" : "are not WinRM (Windows) hosts"}; saved scripts run on WinRM hosts only.`);
  return targets;
}

// Approval-time policy for script_run with host (null for local runs). The
// script's own risk findings come from the preflight, so they are not repeated.
async function assessScriptRunHost(args = {}, { headless = false, signal, hosts } = {}) {
  if (args.host === undefined) return null;
  let plan;
  try {
    plan = prepareScriptRun(args);
    remoteScriptTargets(args.host, hosts);
  } catch (error) { return { blocked: { error: `Not executed: ${error.message}`, not_executed: true } }; }
  const assessment = await assessRemoteCommand({ hosts: [args.host], command: plan.text }, { headless, signal, hosts });
  if (assessment.blocked) return { blocked: { ...assessment.blocked, error: String(assessment.blocked.error).replace("this command is", `script ${plan.name} is`) } };
  return { ...assessment, findings: [] };
}

// ---------------------------------------------------------------------------
// Approval

// The sha256 of the script each approved call was checked against. Keyed by
// the args object the dispatcher passes to both preflight and handler.
const approvedScripts = new WeakMap();

const blocked = (message, diagnostic = "script_run_blocked") => ({ blocked: true, message, errors: [], diagnostic });

// The file each approved import was shown as (sha256 of its bytes), keyed
// like approvedScripts.
const approvedImports = new WeakMap();

// script_save with a path: the user has not seen this text in the chat, so
// the approval shows the file (where it is, its size and encoding, how it
// starts) and what the script would do (risks, admin needs). A file that
// cannot be imported or does not parse never reaches the user. The approval
// decision itself is the one a save with text gets. Saves with text have no
// preflight.
const IMPORT_PREVIEW_LINES = 40;
async function preflightScriptSave(args = {}, { signal } = {}) {
  if (typeof args.path !== "string" || !args.path.trim()) return null;
  const refuse = (message) => blocked(`Not saved: ${message}`, "script_save_blocked");
  let file;
  try {
    validateScriptName(args.name);
    ({ file } = scriptSaveSource(args));
  } catch (error) { return refuse(error.message); }
  const report = await checkLibraryScript(file.text, { signal });
  if (!report.available) return refuse(`the script could not be checked (${report.reason}). Scripts are only saved after PowerShell's parser accepts them.`);
  if (report.errors.length) {
    return refuse(`${file.path} has ${report.errors.length} syntax error${report.errors.length === 1 ? "" : "s"} (${formatParseErrors(report.errors).join("; ")}).`);
  }
  approvedImports.set(args, file.sha256);
  const lines = file.text.split(/\r?\n/);
  return {
    details: {
      kind: "script_import", path: file.path, bytes: file.bytes, lines: file.lines, encoding: file.encoding,
      risks: report.risks.slice(0, 30).map(({ category, label, reason }) => ({ category, label, reason })),
      admin: report.admin.required ? report.admin.reasons ?? [] : null,
      preview: lines.slice(0, IMPORT_PREVIEW_LINES).map((line) => line.slice(0, 200)).join("\n"),
      more_lines: Math.max(0, lines.length - IMPORT_PREVIEW_LINES),
    },
  };
}

// Runs before the approval decision: validates the call (so an invalid one
// never reaches the user) and returns the script's risk findings and the
// details the approval text shows.
async function preflightScriptRun(args = {}, { signal } = {}) {
  let plan;
  try {
    plan = prepareScriptRun(args);
    if (args.host !== undefined) remoteScriptTargets(args.host);
  } catch (error) { return blocked(`Not executed: ${error.message}`); }
  const findings = await scriptRiskFindings(plan.text, plan.meta, { signal });
  approvedScripts.set(args, plan.sha256);
  return {
    findings,
    details: {
      kind: "script_run", name: plan.name, version: plan.meta.version, parameters: plan.values, modified: plan.modified,
      admin: plan.meta.requires?.admin?.required ? plan.meta.requires.admin.reasons ?? [] : null,
      ...(args.host ? { host: args.host } : {}), ...(args.fresh === true ? { fresh: true } : {}),
    },
  };
}

// What each approved script_test call was checked against: the hashes of the
// script and of its tests file (null when it has none). Keyed like approvedScripts.
const approvedTests = new WeakMap();

// script_test runs Pester on the tests file, which is code of its own and
// may run the script: the risks of both are shown. The tests file is never
// saved through script_save, so nothing else ever classifies it.
async function preflightScriptTest(args = {}, { signal } = {}) {
  let plan, tests;
  try {
    plan = loadSavedScript(args.name);
    tests = loadScriptTests(plan.name);
  } catch (error) { return blocked(`Not executed: ${error.message}`); }
  const scriptFindings = await scriptRiskFindings(plan.text, plan.meta, { signal });
  const findings = tests ? await scriptRiskFindings(tests.text, { risks: scriptFindings }, { signal }) : scriptFindings;
  approvedTests.set(args, { script: plan.sha256, tests: tests?.sha256 ?? null });
  return { findings, details: { kind: "script_test", name: plan.name, version: plan.meta.version, modified: plan.modified, tests_file: tests?.file ?? null } };
}

// The file that changed since a script_test call was approved, or null.
function changedSinceApproval(args) {
  const approved = approvedTests.get(args);
  if (!approved) return null;
  if (loadSavedScript(args.name).sha256 !== approved.script) return "script.ps1";
  const tests = loadScriptTests(args.name);
  return (tests?.sha256 ?? null) !== approved.tests ? tests?.file ?? "the tests file" : null;
}

// ---------------------------------------------------------------------------
// Handlers

const errorResult = (error, signal) => {
  if (signal?.aborted) throw error;
  return { error: error.message };
};

async function handleSave(args = {}, context = {}) {
  try { return await saveScript(args, { signal: context.signal, sessionId: context.conversationId, expectedFileSha256: approvedImports.get(args) }); }
  catch (error) { return errorResult(error, context.signal); }
}

function handleList(args = {}) {
  try { return listScripts(args); } catch (error) { return { error: error.message }; }
}

function handleShow(args = {}) {
  try { return showScript(args); } catch (error) { return { error: error.message }; }
}

// Runs on inventory hosts; the result is run_remote's per-host table plus
// ok/exit_code for the whole run (exit_code only for a single host).
async function runRemote(plan, args, context) {
  // Defense in depth: the dispatcher already assessed this call.
  const assessment = await checkRemoteCall(args, [args.host], assessScriptRunHost,
    { headless: context.headless?.() === true, signal: context.signal }, { executing: true });
  if (assessment?.blocked) return assessment.blocked;
  if (args.fresh === true) return { error: "Not executed: fresh applies to local runs only; remote runs always use a new PowerShell process on each host.", not_executed: true };
  const started = Date.now();
  const result = await runRemoteScript({ hosts: [args.host], script: plan.text, parameters: plan.values, ...(args.timeout_ms ? { timeoutMs: args.timeout_ms } : {}) },
    { hosts: assessment.hosts, signal: context.signal, state: context.featureStates?.["shell-session"], winrm: context.winrm, writeOutput: writeOutputFile });
  if (result.not_executed) return result;
  const rows = result.results ?? [];
  return { ...result, host: args.host, ...(rows.length === 1 ? { exit_code: rows[0].exit_code } : {}), duration_ms: Date.now() - started,
    remote_ok: rows.length > 0 && rows.every((row) => row.ok) };
}

async function runLocal(plan, args, context) {
  const params = writeParamsFile(plan.values);
  try {
    const shellArgs = { command: buildRunCommand(plan.path, params.path), ...(args.timeout_ms ? { timeout_ms: args.timeout_ms } : {}), ...(args.fresh === true ? { fresh: true } : {}) };
    return await runShellInSession(shellArgs, { ...context, state: context.featureStates?.["shell-session"] });
  } finally { params.cleanup(); }
}

async function handleRun(args = {}, context = {}) {
  let plan;
  try { plan = prepareScriptRun(args); } catch (error) { return { error: `Not executed: ${error.message}`, not_executed: true }; }
  const approved = approvedScripts.get(args);
  if (approved && approved !== plan.sha256) {
    return { error: `Not executed: ${plan.name} changed on disk after it was approved. Ask again to review the new version.`, not_executed: true };
  }
  const result = args.host !== undefined ? await runRemote(plan, args, context) : await runLocal(plan, args, context);
  if (result?.not_executed) return result;
  const { command: _command, remote_ok: remoteOk, ...rest } = result ?? {};
  const ok = args.host !== undefined ? remoteOk === true && !rest.error
    : typeof rest.exit_code === "number" && rest.exit_code === 0 && !rest.error;
  let stats = null;
  try {
    const meta = recordScriptRun(plan.name, { ok, exit: rest.exit_code, version: plan.meta.version, duration_ms: rest.duration_ms, host: args.host });
    stats = { runs: meta.runs, failures: meta.failures ?? 0 };
  } catch { /* the run itself is what matters */ }
  return {
    script: plan.name, version: plan.meta.version, parameters: plan.values, ok, ...rest,
    ...(plan.modified ? { warning: "script.ps1 was changed outside Wingman after it was saved; save it again with script_save to record the change." } : {}),
    ...(stats ? { stats } : {}),
  };
}

async function handleTest(args = {}, context = {}) {
  try {
    const changed = changedSinceApproval(args);
    if (changed) return { error: `Not executed: ${changed} of ${args.name} changed on disk after the test was approved. Ask again to review what would run.`, not_executed: true };
    return await testScript(args, { signal: context.signal });
  } catch (error) { return errorResult(error, context.signal); }
}

async function handleGenerateTests(args = {}, context = {}) {
  try { return await generateTests(args, { signal: context.signal }); } catch (error) { return errorResult(error, context.signal); }
}

function handleDelete(args = {}) {
  try { return deleteScript(args); } catch (error) { return { error: error.message }; }
}

function handleExport(args = {}) {
  try { return exportScript(args); } catch (error) { return { error: error.message }; }
}

export default {
  name: "scripts",
  present: Object.fromEntries(Object.entries({
    script_save: "Saving script", script_list: "Checking script library", script_show: "Reading saved script",
    script_run: "Running saved script", script_test: "Testing saved script", script_generate_tests: "Writing script tests",
    script_delete: "Deleting saved script", script_export: "Exporting script",
  }).map(([tool, label]) => [tool, { label, target: (args) => commonTarget(args) || args.name }])),
  platforms: ["win32"],
  definitions,
  readOnly: ["script_list", "script_show"],
  group: {
    id: "scripts",
    title: "Script library",
    summary: "Load before writing a non-trivial PowerShell script (a saved one may already fit; check_script finds " +
      "syntax and compatibility problems), or to save, run, test or export the user's saved scripts.",
  },
  handlers: {
    script_save: handleSave, script_list: handleList, script_show: handleShow, script_run: handleRun, script_test: handleTest,
    script_generate_tests: handleGenerateTests, script_delete: handleDelete, script_export: handleExport,
  },
  preflight: { script_save: preflightScriptSave, script_run: preflightScriptRun, script_test: preflightScriptTest },
  assess: { script_run: (args, options = {}) => args.host === undefined ? null : checkRemoteCall(args, [args.host], assessScriptRunHost, options) },
  guidance: "Script library: before writing a new PowerShell script, check script_list for an existing one and prefer script_run "
    + "(named parameters) over retyping it. After a script you wrote works for the user, offer to save it with script_save "
    + "(name, description, tags; use a param() block for inputs). A .ps1 file the user already has is saved with script_save path, "
    + "not by reading and retyping it.",
};
