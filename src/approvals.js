// Per-tool approval rules in ~/.edith/approvals.json, for example:
//   { "rules": [
//     { "tool": "run_shell", "command": "^git (status|diff|log)( [\\w./=:-]+)*$", "decision": "allow" },
//     { "tool": "edit_file", "path": "~/Work/**", "decision": "allow" },
//     { "tool": "computer", "operation": "click", "decision": "ask" },
//     { "tool": "delete_path", "decision": "deny" } ] }
// A deny rule that matches blocks the call wherever it stands in the list,
// also with CONFIRM_TOOLS=0. Among allow and ask rules the first match wins;
// they refine CONFIRM_TOOLS=1. Without a matching rule, the
// CONFIRM_TOOLS/CONFIRM_TOOLS_SKIP behavior is unchanged.
// Every deny and ask rule is read. Allow rules are read up to MAX_ALLOW_RULES;
// later ones are ignored with a warning, and no rule is added past that.
// A command allow rule never auto-allows a command that chains, pipes,
// substitutes or redirects (; | & ` $( ( < > or a line break): a pattern
// written for "git status" must not also approve "git status; Remove-Item x".
// Such commands fall through to the next rule or the default (ask), unless the
// rule is an exact "always allow" for that very command.
// Tools defined with alwaysConfirm (run_shell_elevated) ask for every call;
// only a deny rule changes that.
// Commands that command-safety.js flags as risky (recursive deletes, registry
// edits, download-and-run, desktop takeover...) always ask, even with
// CONFIRM_TOOLS=0 or a matching pattern allow rule; only an exact allow rule
// for that command skips the prompt, and a deny rule still wins.
//
// "Always allow" on a shell command saves such an exact rule tied to where and
// what was approved:
//   { "tool": "run_shell", "command": "^\\.\\\\build\\.ps1$", "decision": "allow",
//     "cwd": "c:/users/me/project",
//     "scripts": { "c:/users/me/project/build.ps1": "<sha256>" } }
// cwd: the rule covers the command only when it runs in exactly that folder
// (compared as canonical paths, like path rules). scripts: only while the
// script files the command runs (src/command-scripts.js) are these files with
// this content. An exact allow rule without scripts covers a command only when
// it runs no script file, and one without cwd never skips a risk prompt: it
// cannot be shown where it was approved. Whatever cannot be established (the
// folder, the files) means the rule does not cover the call, and it asks.
import { readFileSync, statSync, writeFileSync, renameSync, mkdirSync } from "node:fs";
import { dirname, join, isAbsolute, parse, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { APPROVALS_PATH } from "./constants.js";
import { resolveAbsPath, canonicalPath, wildcardToRegExp } from "./paths.js";
import { workspaceDirectory } from "./workspace.js";
import { classifyCommand, defaultShell } from "./command-safety.js";
import { preflightShellCommand } from "./script-check.js";
import { commandScripts, sameScripts, MISSING_SCRIPT, MAX_PINNED_SCRIPTS } from "./command-scripts.js";

const DECISIONS = ["allow", "ask", "deny"];
// Tools whose `command` is a shell command: parsed, classified and shown as one.
const SHELL_COMMAND_TOOLS = new Set(["run_shell", "run_shell_elevated"]);
const PATH_FIELDS = ["path", "filename", "source", "destination", "cwd"];
const RULE_FIELDS = new Set(["tool", "decision", "command", "path", "operation", "cwd", "scripts", "note"]);
// Allow rules read from the file. Deny and ask rules are not limited: leaving
// one out could only let more through.
export const MAX_ALLOW_RULES = 500;
// Rule problems listed one by one; the rest are counted.
const MAX_RULE_WARNINGS = 20;

let cache = { mtimeMs: -1, rules: [], warnings: [] };

function expandHome(pattern) {
  return pattern === "~" || pattern.startsWith("~/") ? join(homedir(), pattern.slice(1)) : pattern;
}

const toSlashes = (path) => path.replace(/\\/g, "/");

// The literal directory prefix of an absolute rule is canonicalized like the
// tool paths it is compared with (symlinks, 8.3 short names, case).
function canonicalRulePrefix(glob) {
  const source = toSlashes(glob);
  const wildcard = source.search(/[*?]/);
  const literalEnd = wildcard < 0 ? source.length : source.lastIndexOf("/", wildcard);
  const prefix = source.slice(0, literalEnd);
  if (!prefix || !isAbsolute(prefix)) return source;
  return toSlashes(canonicalPath(prefix)) + source.slice(literalEnd);
}

// Glob to regex: ** crosses directories, * and ? stay within one segment.
export function globToRegExp(glob) {
  return wildcardToRegExp(toSlashes(expandHome(glob)), { braces: false, ignoreCase: process.platform === "win32" });
}

const SHELL_CHAINING = /[;|&`<>(\r\n]|\$\(/;
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Compares the pattern as written: RegExp.source escapes "/" as "\/", so it
// never equals the escaped text of a command containing a slash.
function isExactCommandRule(rule, command) {
  return typeof command === "string" && (rule.commandText ?? rule.command.source) === `^${escapeRegExp(command)}$` && !rule.command.flags;
}

function commandMatches(rule, command) {
  if (typeof command !== "string" || !rule.command.test(command)) return false;
  if (rule.decision !== "allow" || !SHELL_CHAINING.test(command)) return true;
  return isExactCommandRule(rule, command);
}

const shellRuleTool = (name) => name === "*" || SHELL_COMMAND_TOOLS.has(name);

// The folder of a rule's cwd, canonical like the folder a command runs in.
function compileRuleFolder(rule) {
  if (!shellRuleTool(rule.tool)) throw new Error("cwd applies only to run_shell rules.");
  const folder = expandHome(String(rule.cwd));
  if (!isAbsolute(folder)) throw new Error("cwd must be an absolute folder path.");
  return toSlashes(canonicalPath(folder));
}

function compileRuleScripts(rule) {
  const { scripts } = rule;
  if (rule.decision !== "allow" || !shellRuleTool(rule.tool)) throw new Error("scripts applies only to run_shell allow rules.");
  if (!scripts || typeof scripts !== "object" || Array.isArray(scripts)) throw new Error("scripts must be an object of file path to SHA-256.");
  const entries = Object.entries(scripts);
  if (entries.length > MAX_PINNED_SCRIPTS) throw new Error(`scripts lists more than ${MAX_PINNED_SCRIPTS} files.`);
  return Object.fromEntries(entries.map(([path, hash]) => {
    if (!isAbsolute(path)) throw new Error("scripts paths must be absolute.");
    if (hash !== MISSING_SCRIPT && !/^[0-9a-f]{64}$/.test(String(hash))) throw new Error(`scripts values must be a SHA-256 in lower-case hex or "${MISSING_SCRIPT}".`);
    return [toSlashes(canonicalPath(path)), hash];
  }));
}

export function parseRules(value) {
  const warnings = [];
  const problems = [];
  const list = Array.isArray(value?.rules) ? value.rules : [];
  if (!Array.isArray(value?.rules)) warnings.push("approvals.json must contain {\"rules\": [...]}.");
  const rules = [];
  let allowRules = 0;
  list.forEach((rule, index) => {
    const problem = (text) => problems.push(`approvals.json rule ${index + 1} ignored: ${text}`);
    if (!rule || typeof rule !== "object" || Array.isArray(rule)) return problem("not an object.");
    const unknown = Object.keys(rule).filter((key) => !RULE_FIELDS.has(key));
    if (unknown.length) return problem(`unknown field ${unknown.join(", ")}.`);
    if (typeof rule.tool !== "string" || !rule.tool) return problem("tool is required (a tool name or *).");
    if (!DECISIONS.includes(rule.decision)) return problem("decision must be allow, ask or deny.");
    const compiled = { tool: rule.tool, decision: rule.decision };
    try {
      if (rule.command !== undefined) {
        compiled.command = new RegExp(String(rule.command));
        compiled.commandText = String(rule.command);
      }
      if (rule.path !== undefined) compiled.path = globToRegExp(canonicalRulePrefix(expandHome(String(rule.path))));
      if (rule.cwd !== undefined) compiled.cwd = compileRuleFolder(rule);
      if (rule.scripts !== undefined) compiled.scripts = compileRuleScripts(rule);
    } catch (error) { return problem(error.message); }
    if (rule.operation !== undefined) compiled.operation = String(rule.operation);
    if (rule.decision === "allow" && ++allowRules > MAX_ALLOW_RULES) return;
    rules.push(compiled);
  });
  warnings.push(...problems.slice(0, MAX_RULE_WARNINGS));
  if (problems.length > MAX_RULE_WARNINGS) warnings.push(`approvals.json: ${problems.length - MAX_RULE_WARNINGS} more rules ignored for problems like these.`);
  if (allowRules > MAX_ALLOW_RULES) {
    warnings.push(`approvals.json has ${allowRules} allow rules; only the first ${MAX_ALLOW_RULES} are read, so the last ${allowRules - MAX_ALLOW_RULES} are ignored `
      + "and what they allowed asks again. Block and ask rules are all read. Remove allow rules you no longer need in Settings, Permissions.");
  }
  return { rules, warnings };
}

export function loadApprovalRules(path = APPROVALS_PATH) {
  let mtimeMs;
  try { mtimeMs = statSync(path).mtimeMs; } catch { return { rules: [], warnings: [] }; }
  if (cache.path === path && cache.mtimeMs === mtimeMs) return cache;
  let parsed;
  try { parsed = parseRules(JSON.parse(readFileSync(path, "utf8"))); }
  catch (error) { parsed = { rules: [], warnings: [`approvals.json could not be read: ${error.message}`] }; }
  cache = { path, mtimeMs, ...parsed };
  return cache;
}

function toolPaths(args = {}) {
  return PATH_FIELDS.filter((field) => typeof args[field] === "string" && args[field])
    .map((field) => toSlashes(canonicalPath(resolveAbsPath(args[field]))));
}

// Where a call runs and which script files it runs, for the rules tied to
// them: worked out once per decision, however many rules ask.
// location is where a shell command without a cwd argument starts when the
// tool keeps a current directory of its own (see shellCommandCwd); null means
// that directory is not known, and then no folder is known either.
function callScope(tool, { workspace = workspaceDirectory(), location } = {}) {
  const args = tool?.args ?? {};
  const shell = SHELL_COMMAND_TOOLS.has(tool?.name) && typeof args.command === "string";
  const unknown = location === null && !(typeof args.cwd === "string" && args.cwd.trim());
  let folder;
  let scripts;
  const scope = {
    // The canonical folder a shell command runs in; null for any other call
    // and when the folder is not known.
    folder: () => (folder ??= { value: shell && !unknown ? toSlashes(canonicalPath(shellCommandCwd(args, workspace, location))) : null }).value,
    scripts: () => (scripts ??= { value: scope.folder() ? commandScripts(args.command, scope.folder()) : null }).value,
  };
  return scope;
}

// The parts of a rule that tie it to one folder and to the content of the
// script files a command runs. An exact allow rule is always tied to those
// files, with or without a scripts field: it stands for one approved command,
// and a command that runs a file it never recorded is not that command.
function scopeMatches(rule, tool, scope) {
  const pinned = rule.decision === "allow" && SHELL_COMMAND_TOOLS.has(tool.name)
    && (rule.scripts !== undefined || (rule.command !== undefined && isExactCommandRule(rule, tool.args?.command)));
  if (rule.cwd === undefined && rule.scripts === undefined && !pinned) return true;
  const folder = scope.folder();
  if (!folder || (rule.cwd !== undefined && rule.cwd !== folder)) return false;
  if (!pinned) return true;
  const scripts = scope.scripts();
  return scripts !== null && sameScripts(scripts, rule.scripts ?? {});
}

export function ruleMatches(rule, tool, scope = callScope(tool)) {
  if (rule.tool !== "*" && rule.tool !== tool.name) return false;
  const args = tool.args ?? {};
  if (rule.command && !commandMatches(rule, args.command)) return false;
  if (rule.operation && args.operation !== rule.operation) return false;
  if (rule.path) {
    const paths = toolPaths(args);
    if (!paths.length || !paths.every((path) => rule.path.test(path))) return false;
  }
  return scopeMatches(rule, tool, scope);
}

// True when a deny rule blocks this call wherever it runs, so nothing about
// the call needs working out first. A deny rule tied to a folder is left to
// decideApproval, which knows where the call runs.
export function deniedEverywhere(rules, tool) {
  return rules.some((rule) => rule.decision === "deny" && rule.cwd === undefined && ruleMatches(rule, tool));
}

// The command-safety findings for a run_shell call, or null when the call is
// not a shell command or nothing risky was found. Relative and ~ cwd values
// are resolved the way run_shell resolves them; location is where a call
// without cwd starts (see shellCommandCwd).
// parsedFindings are extra findings from the PowerShell parser (see
// preflightShell); they are unioned with the text classifier's, never used
// instead of them.
export function shellCommandRisk(tool, { shell = defaultShell(), workspace = workspaceDirectory(), location, parsedFindings = [] } = {}) {
  const args = tool?.args ?? {};
  if (!SHELL_COMMAND_TOOLS.has(tool?.name) || typeof args.command !== "string") return null;
  const cwd = shellCommandCwd(args, workspace, location);
  const { findings } = classifyCommand(args.command, { shell, cwd, workspace });
  const seen = new Set(findings.map((finding) => `${finding.category}\0${finding.label}`));
  for (const finding of parsedFindings ?? []) {
    const key = `${finding.category}\0${finding.label}`;
    if (!seen.has(key)) { seen.add(key); findings.push(finding); }
  }
  return findings.length ? { findings } : null;
}

// The run_shell working directory, resolved the way run_shell resolves it.
// Without a cwd argument the command starts in `location` when the tool keeps
// a current directory of its own: on Windows run_shell shares one PowerShell
// session per chat, and Set-Location in an earlier call carries over. null
// means that directory is not known; relative paths are then resolved from
// the root of the drive, so none of them counts as inside the workspace.
function shellCommandCwd(args, workspace, location) {
  const given = typeof args.cwd === "string" && args.cwd.trim() ? args.cwd.trim() : "";
  if (!given && location === null) return parse(resolve(workspace)).root;
  if (!given && typeof location === "string" && location) return location;
  let cwd = given || workspace;
  if (cwd === "~" || cwd.startsWith("~/") || cwd.startsWith("~\\")) cwd = join(homedir(), cwd.slice(1));
  else if (!isAbsolute(cwd)) cwd = resolve(workspace, cwd);
  return cwd;
}

// Parses a PowerShell run_shell command with PowerShell's own parser before
// the approval decision. Returns null when that does not apply or the parser
// is unavailable or slow (the text classifier alone then decides: fail safe,
// never an automatic allow), { blocked: true, message, errors } for syntax
// errors (nothing should run), or { findings } to pass to decideApproval as
// parsedFindings.
export async function preflightShell(tool, { shell = defaultShell(), workspace = workspaceDirectory(), location, signal } = {}) {
  const args = tool?.args ?? {};
  if (!SHELL_COMMAND_TOOLS.has(tool?.name) || shell !== "powershell" || typeof args.command !== "string" || !args.command.trim()) return null;
  let result;
  try {
    result = await preflightShellCommand(args.command, { cwd: shellCommandCwd(args, workspace, location), workspace, signal });
  } catch (error) {
    if (signal?.aborted) throw error;
    return null;
  }
  if (!result.available) return null;
  if (result.blocked) return { blocked: true, message: result.message, errors: result.errors };
  return { findings: result.findings };
}

// An "always allow" rule for exactly this command string, in the folder it
// runs in and with the script files it runs unchanged (ruleMatches). A rule
// without cwd, as saved before rules recorded the folder, does not count.
function exactAllowRule(rules, tool, scope) {
  const command = tool.args?.command;
  return rules.some((rule) => rule.decision === "allow" && rule.command && rule.cwd !== undefined && !rule.path && !rule.operation
    && isExactCommandRule(rule, command) && ruleMatches(rule, tool, scope));
}

// Returns "allow", "ask" or "deny" with the reason, for one tool call.
// parsedFindings for any other tool come from its feature preflight and make
// the call ask the same way (an exact command rule never applies to them).
// A run_shell command flagged by command-safety.js always asks, whatever
// CONFIRM_TOOLS says and even when a broad allow rule matches; only an exact
// allow rule for that very command, folder and script content skips the
// prompt. Such decisions carry risk: { findings: [{ category, label, reason }] }.
// A deny decision made although an earlier allow or ask rule matches carries
// overrides: true. An ask decision for a shell command carries folder: the
// canonical folder it runs in (null when unknown), for alwaysAllowRule.
// location: where a shell command without cwd starts when that is not the
// workspace (see callScope).
// alwaysConfirm (a tool definition flag, e.g. run_shell_elevated): every call
// asks; no CONFIRM_TOOLS setting, allow rule or exact rule skips it. A deny
// rule still wins.
//
// Feature tools can add findings: parsedFindings from a feature preflight
// (script_run: the saved script's risky operations) and toolFindings from a
// feature assessment (run_remote); both ask like a risky run_shell command.
// policy ({ reasons }) always asks, whatever the rules or CONFIRM_TOOLS say;
// only a deny rule still wins.
export function decideApproval(tool, { readOnly, confirmTools, confirmToolsSkip = new Set(), approval, rules = [], shell, workspace, location, parsedFindings, toolFindings, policy, alwaysConfirm = false, learning = false }) {
  const scope = callScope(tool, { workspace, location });
  const rule = rules.find((candidate) => ruleMatches(candidate, tool, scope));
  const deny = rule?.decision === "deny" ? rule : rules.find((candidate) => candidate.decision === "deny" && ruleMatches(candidate, tool, scope));
  if (deny) return { decision: "deny", source: "rule", ...(deny === rule ? {} : { overrides: true }) };
  const asks = (source, details = {}) => ({ decision: "ask", source, ...details, ...(SHELL_COMMAND_TOOLS.has(tool.name) ? { folder: scope.folder() } : {}) });
  // save_skill always shows the workflow for confirmation before saving.
  // learning: a /learn task is running. The user asked for skills to be
  // saved, so its saves follow the chat's approval mode like any other
  // change (every earlier version of a skill stays in its history).
  if (tool.name === "save_skill" && !learning) return { decision: "ask", source: "builtin" };
  // A definition with approval: "always" (change_apply, change_rollback) asks
  // every time, even with CONFIRM_TOOLS=0 or an allow rule; only deny wins.
  if (approval === "always") return { decision: "ask", source: "builtin" };
  let risk = shellCommandRisk(tool, { shell, workspace, location, parsedFindings });
  if (!risk && !SHELL_COMMAND_TOOLS.has(tool.name)) {
    const findings = [...(parsedFindings ?? []), ...(toolFindings ?? [])];
    if (findings.length) risk = { findings };
  }
  if (alwaysConfirm) return { decision: "ask", source: "always", ...(risk ? { risk } : {}) };
  if (policy) return { decision: "ask", source: "policy", policy, ...(risk ? { risk } : {}) };
  if (risk) {
    if (rule?.decision !== "ask" && tool.name === "run_shell" && exactAllowRule(rules, tool, scope)) return { decision: "allow", source: "rule", risk };
    return asks(rule?.decision === "ask" ? "rule" : "risk", { risk });
  }
  if (approval === "never") return { decision: "allow", source: "builtin" };
  if (rule) return rule.decision === "ask" ? asks("rule") : { decision: rule.decision, source: "rule" };
  if (readOnly || !confirmTools || confirmToolsSkip.has(tool.name)) return { decision: "allow", source: "default" };
  return asks("default");
}

// The rule for one exact shell command: its text, the folder it runs in and
// the content of the script files it runs. Throws, with a sentence for the
// user, when one of those cannot be established: such a rule would cover
// calls nobody approved.
function shellAlwaysAllowRule(tool, folder) {
  if (!folder) throw new Error("the folder this command runs in is not known.");
  const scripts = commandScripts(tool.args.command, folder);
  if (!scripts) {
    throw new Error("the command runs a file whose content cannot be recorded (named through a variable or wildcard, "
      + "relative after changing folder, unreadable, or too many or too large files).");
  }
  return { tool: tool.name, command: `^${escapeRegExp(tool.args.command)}$`, cwd: folder, scripts, decision: "allow" };
}

// The narrowest useful rule for "always allow": one exact shell command in
// one folder, one operation of a tool that has them (computer, browser), one
// path for deletes and moves, else the whole tool.
// folder: where a shell command runs, as decideApproval reported it; when
// left out it is worked out from the cwd argument and the workspace.
export function alwaysAllowRule(tool, { folder } = {}) {
  const args = tool.args ?? {};
  if (tool.name === "run_shell" && typeof args.command === "string") return shellAlwaysAllowRule(tool, folder === undefined ? callScope(tool).folder() : folder);
  if (tool.name === "run_remote" && typeof args.command === "string") return { tool: tool.name, command: `^${escapeRegExp(args.command)}$`, decision: "allow" };
  if (typeof args.operation === "string" && args.operation) return { tool: tool.name, operation: args.operation, decision: "allow" };
  if (["delete_path", "move_path"].includes(tool.name)) {
    const paths = toolPaths(args);
    if (paths.length === 1) return { tool: tool.name, path: paths[0].replace(/[*?]/g, "?"), decision: "allow" };
  }
  return { tool: tool.name, decision: "allow" };
}

// An existing rule the new one takes the place of: the same rule, or the rule
// saved earlier for the same command in the same folder (its script files
// have changed since, so it covers nothing any more).
function replacedBy(existing, rule) {
  if (JSON.stringify(existing) === JSON.stringify(rule)) return true;
  return rule.cwd !== undefined && rule.command !== undefined && Boolean(existing) && typeof existing === "object"
    && ["tool", "decision", "command", "cwd", "path", "operation"].every((field) => existing[field] === rule[field]);
}

export function addApprovalRule(rule, path = APPROVALS_PATH) {
  let current = { rules: [] };
  try { current = JSON.parse(readFileSync(path, "utf8")); } catch (error) { if (error.code !== "ENOENT") throw new Error(`approvals.json is not valid JSON; not changed: ${error.message}`); }
  if (!Array.isArray(current.rules)) throw new Error("approvals.json has no rules array; not changed.");
  const kept = current.rules.filter((existing) => !replacedBy(existing, rule));
  // The new rule goes first; one allow rule more than are read would push the
  // last one out of effect.
  if (rule.decision === "allow" && kept.filter((existing) => existing?.decision === "allow").length >= MAX_ALLOW_RULES) {
    throw new Error(`approvals.json already has ${MAX_ALLOW_RULES} allow rules, the most that are read. Remove ones you no longer need in Settings, Permissions.`);
  }
  const rules = [rule, ...kept];
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temporary, `${JSON.stringify({ ...current, rules }, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  renameSync(temporary, path);
  return rule;
}

export function describeRule(rule) {
  const parts = [`${rule.decision} ${rule.tool}`];
  if (rule.command) parts.push(`command ${rule.command}`);
  if (rule.operation) parts.push(`operation ${rule.operation}`);
  if (rule.path) parts.push(`path ${rule.path}`);
  if (rule.cwd) parts.push(`in ${rule.cwd}`);
  const scripts = Object.keys(rule.scripts ?? {}).length;
  if (scripts) parts.push(`${scripts} script file${scripts === 1 ? "" : "s"} unchanged`);
  return parts.join(", ");
}

// The rules as written in approvals.json, for display and editing.
export function readApprovalRules(path = APPROVALS_PATH) {
  try {
    const data = JSON.parse(readFileSync(path, "utf8"));
    return { rules: Array.isArray(data.rules) ? data.rules : [], warnings: parseRules(data).warnings };
  } catch (error) {
    return { rules: [], warnings: error.code === "ENOENT" ? [] : [`approvals.json could not be read: ${error.message}`] };
  }
}

export function removeApprovalRule(index, path = APPROVALS_PATH) {
  const current = JSON.parse(readFileSync(path, "utf8"));
  if (!Array.isArray(current.rules) || !Number.isInteger(index) || index < 0 || index >= current.rules.length) {
    throw new Error("That approval rule no longer exists.");
  }
  const rules = current.rules.filter((_, position) => position !== index);
  const temporary = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temporary, `${JSON.stringify({ ...current, rules }, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  renameSync(temporary, path);
  return rules;
}
