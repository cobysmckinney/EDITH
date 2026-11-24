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
  saveScript, listScripts, showScript, prepareScriptRun, loadSavedScript, scriptRiskFindings, recordScriptRun, testScript,
  generateTests, deleteScript, exportScript, writeParamsFile, buildRunCommand, buildInlineRunCommand, SCRIPT_ORIGINS,
} from "../scripts.js";
import { runShellInSession } from "./shell-session.js";

function definition(name, description, properties = {}, required = []) {
  return { type: "function", function: { name, description, parameters: { type: "object", properties, required, additionalProperties: false } } };
}

const NAME = { type: "string", description: "Script name, e.g. Get-DiskReport (letters, digits, - and _)." };

const definitions = [
  definition("script_save",
    "Save a PowerShell script to the script library (~/.edith/scripts) as a reusable, versioned tool. It is parsed first: scripts with "
      + "syntax errors are refused. Parameters come from its param() block (types, Mandatory, ValidateSet, help), and risky operations, "
      + "admin needs and PowerShell 5.1 compatibility are recorded. If it has no comment-based help, help is generated from the "
      + "description and parameters and added at the top (the code itself is not changed). Saving over an existing name needs "
      + "overwrite: true and keeps every earlier version.",
    {
      name: NAME,
      text: { type: "string", description: "The full script text. Use a param() block for inputs instead of hard-coded values." },
      description: { type: "string", maxLength: 2000, description: "What the script does; the first line becomes the help synopsis." },
      tags: { type: "array", items: { type: "string" }, maxItems: 20, description: "Short lowercase tags, e.g. [\"ad\", \"users\"]." },
      overwrite: { type: "boolean", description: "Save as the next version of an existing script." },
      origin: { type: "string", enum: SCRIPT_ORIGINS, description: "Who wrote it: user, edith (default) or learned." },
    }, ["name", "text", "description"]),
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
      host: { type: "string", description: "Run on a remote host (only when remote hosts are configured)." },
    }, ["name"]),
  definition("script_test",
    "Test a saved script without installing anything: runs its Pester tests (tests/<name>.Tests.ps1) when Pester is installed, "
      + "else PSScriptAnalyzer when installed, else a parse-only check, and reports which was used. Pester tests may run the script.",
    { name: NAME }, ["name"]),
  definition("script_generate_tests",
    "Write a starter Pester tests file for a saved script (parse, help and parameter checks; it does not run the script), "
      + "in the syntax of the installed Pester version. Refuses to replace an existing file unless overwrite is true.",
    { name: NAME, overwrite: { type: "boolean", description: "Replace an existing tests file." } }, ["name"]),
  definition("script_delete",
    "Delete a saved script from the library. An archive copy (all versions, tests and stats) is kept in ~/.edith/scripts/.archive.",
    { name: NAME }, ["name"]),
  definition("script_export",
    "Copy the current version of a saved script (with its help) to a .ps1 file or into an existing folder, e.g. to share or deploy it.",
    { name: NAME, path: { type: "string", description: "Target .ps1 path or an existing folder." },
      overwrite: { type: "boolean", description: "Replace an existing file." } }, ["name", "path"]),
];

// ---------------------------------------------------------------------------
// Remote hosts (another module, optional at runtime)

export async function remoteRunner() {
  try {
    const module = await import("../remote-hosts.js");
    return typeof module.runRemote === "function" ? module.runRemote : null;
  } catch { return null; }
}
const REMOTE_UNAVAILABLE = "Not executed: remote hosts not available yet. Run the script locally (leave out host).";

// ---------------------------------------------------------------------------
// Approval

// The sha256 of the script each approved call was checked against. Keyed by
// the args object the dispatcher passes to both preflight and handler.
const approvedScripts = new WeakMap();

const blocked = (message) => ({ blocked: true, message, errors: [], diagnostic: "script_run_blocked" });

// Runs before the approval decision: validates the call (so an invalid one
// never reaches the user) and returns the script's risk findings and the
// details the approval text shows.
async function preflightScriptRun(args = {}, { signal } = {}) {
  let plan;
  try { plan = prepareScriptRun(args); } catch (error) { return blocked(`Not executed: ${error.message}`); }
  if (args.host !== undefined && !(await remoteRunner())) return blocked(REMOTE_UNAVAILABLE);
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

// script_test runs Pester, which may run the script: show its risks too.
async function preflightScriptTest(args = {}, { signal } = {}) {
  let plan;
  try { plan = loadSavedScript(args.name); } catch (error) { return blocked(`Not executed: ${error.message}`); }
  const findings = await scriptRiskFindings(plan.text, plan.meta, { signal });
  return { findings, details: { kind: "script_test", name: plan.name, version: plan.meta.version, modified: plan.modified } };
}

// ---------------------------------------------------------------------------
// Handlers

const errorResult = (error, signal) => {
  if (signal?.aborted) throw error;
  return { error: error.message };
};

async function handleSave(args = {}, context = {}) {
  try { return await saveScript(args, { signal: context.signal, sessionId: context.conversationId }); }
  catch (error) { return errorResult(error, context.signal); }
}

function handleList(args = {}) {
  try { return listScripts(args); } catch (error) { return { error: error.message }; }
}

function handleShow(args = {}) {
  try { return showScript(args); } catch (error) { return { error: error.message }; }
}

async function runRemote(plan, args, context) {
  const runner = await remoteRunner();
  if (!runner) return { error: REMOTE_UNAVAILABLE, not_executed: true };
  return runner({ host: args.host, command: buildInlineRunCommand(plan.text, plan.values), ...(args.timeout_ms ? { timeout_ms: args.timeout_ms } : {}) }, context);
}

async function runLocal(plan, args, context) {
  const params = writeParamsFile(plan.values);
  try {
    const shellArgs = { command: buildRunCommand(plan.path, params.path), ...(args.timeout_ms ? { timeout_ms: args.timeout_ms } : {}), ...(args.fresh === true ? { fresh: true } : {}) };
    return await runShellInSession(shellArgs, { ...context, state: context.featureStates?.["shell-session"] });
  } finally { params.cleanup(); }
}

export async function handleRun(args = {}, context = {}) {
  let plan;
  try { plan = prepareScriptRun(args); } catch (error) { return { error: `Not executed: ${error.message}`, not_executed: true }; }
  const approved = approvedScripts.get(args);
  if (approved && approved !== plan.sha256) {
    return { error: `Not executed: ${plan.name} changed on disk after it was approved. Ask again to review the new version.`, not_executed: true };
  }
  const result = args.host !== undefined ? await runRemote(plan, args, context) : await runLocal(plan, args, context);
  if (result?.not_executed) return result;
  const { command: _command, ...rest } = result ?? {};
  const ok = typeof rest.exit_code === "number" && rest.exit_code === 0 && !rest.error;
  let stats = null;
  try {
    const meta = recordScriptRun(plan.name, { ok, exit: rest.exit_code, version: plan.meta.version, duration_ms: rest.duration_ms, host: args.host });
    stats = { runs: meta.runs, failures: meta.failures ?? 0 };
  } catch { /* the run itself is what matters */ }
  return {
    script: plan.name, version: plan.meta.version, parameters: plan.values, ok, ...rest,
    ...(plan.modified ? { warning: "script.ps1 was changed outside EDITH after it was saved; save it again with script_save to record the change." } : {}),
    ...(stats ? { stats } : {}),
  };
}

async function handleTest(args = {}, context = {}) {
  try { return await testScript(args, { signal: context.signal }); } catch (error) { return errorResult(error, context.signal); }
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
  definitions,
  readOnly: ["script_list", "script_show"],
  group: {
    id: "scripts",
    title: "Script library",
    summary: "Load before writing a non-trivial PowerShell script (a saved one may already fit; check_script finds " +
      "syntax and 5.1 problems), or to save, run, test or export the user's saved scripts.",
  },
  handlers: {
    script_save: handleSave, script_list: handleList, script_show: handleShow, script_run: handleRun, script_test: handleTest,
    script_generate_tests: handleGenerateTests, script_delete: handleDelete, script_export: handleExport,
  },
  preflight: { script_run: preflightScriptRun, script_test: preflightScriptTest },
  guidance: "Script library: before writing a new PowerShell script, check script_list for an existing one and prefer script_run "
    + "(named parameters) over retyping it. After a script you wrote works for the user, offer to save it with script_save "
    + "(name, description, tags; use a param() block for inputs).",
};
