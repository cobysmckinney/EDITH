// Per-tool approval rules in ~/.edith/approvals.json, for example:
//   { "rules": [
//     { "tool": "run_shell", "command": "^git (status|diff|log)( [\\w./=:-]+)*$", "decision": "allow" },
//     { "tool": "edit_file", "path": "~/Work/**", "decision": "allow" },
//     { "tool": "computer", "operation": "click", "decision": "ask" },
//     { "tool": "delete_path", "decision": "deny" } ] }
// The first matching rule wins. deny applies even when CONFIRM_TOOLS=0;
// allow and ask refine CONFIRM_TOOLS=1. Without a matching rule, the
// CONFIRM_TOOLS/CONFIRM_TOOLS_SKIP behavior is unchanged.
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
import { readFileSync, statSync, writeFileSync, renameSync, mkdirSync } from "node:fs";
import { dirname, join, isAbsolute, parse, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { APPROVALS_PATH } from "./constants.js";
import { resolveAbsPath, canonicalPath, wildcardToRegExp } from "./paths.js";
import { workspaceDirectory } from "./workspace.js";
import { classifyCommand, defaultShell } from "./command-safety.js";
import { preflightShellCommand } from "./script-check.js";

const DECISIONS = ["allow", "ask", "deny"];
// Tools whose `command` is a shell command: parsed, classified and shown as one.
const SHELL_COMMAND_TOOLS = new Set(["run_shell", "run_shell_elevated"]);
const PATH_FIELDS = ["path", "filename", "source", "destination", "cwd"];
const RULE_FIELDS = new Set(["tool", "decision", "command", "path", "operation", "note"]);
const MAX_RULES = 500;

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

export function parseRules(value) {
  const warnings = [];
  const list = Array.isArray(value?.rules) ? value.rules : [];
  if (!Array.isArray(value?.rules)) warnings.push("approvals.json must contain {\"rules\": [...]}.");
  const rules = [];
  list.slice(0, MAX_RULES).forEach((rule, index) => {
    const problem = (text) => warnings.push(`approvals.json rule ${index + 1} ignored: ${text}`);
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
    } catch (error) { return problem(error.message); }
    if (rule.operation !== undefined) compiled.operation = String(rule.operation);
    rules.push(compiled);
  });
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

export function ruleMatches(rule, tool) {
  if (rule.tool !== "*" && rule.tool !== tool.name) return false;
  const args = tool.args ?? {};
  if (rule.command && !commandMatches(rule, args.command)) return false;
  if (rule.operation && args.operation !== rule.operation) return false;
  if (rule.path) {
    const paths = toolPaths(args);
    if (!paths.length || !paths.every((path) => rule.path.test(path))) return false;
  }
  return true;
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

// An "always allow" rule written for exactly this command string.
function exactAllowRule(rules, tool) {
  const command = tool.args?.command;
  return rules.some((rule) => (rule.tool === tool.name || rule.tool === "*") && rule.decision === "allow"
    && rule.command && !rule.path && !rule.operation && isExactCommandRule(rule, command));
}

// Returns "allow", "ask" or "deny" with the reason, for one tool call.
// parsedFindings for any other tool come from its feature preflight and make
// the call ask the same way (an exact command rule never applies to them).
// A run_shell command flagged by command-safety.js always asks, whatever
// CONFIRM_TOOLS says and even when a broad allow rule matches; only an exact
// allow rule for that very command skips the prompt. Such decisions carry
// risk: { findings: [{ category, label, reason }] }.
// alwaysConfirm (a tool definition flag, e.g. run_shell_elevated): every call
// asks; no CONFIRM_TOOLS setting, allow rule or exact rule skips it. A deny
// rule still wins.
//
// Feature tools can add findings: parsedFindings from a feature preflight
// (script_run: the saved script's risky operations) and toolFindings from a
// feature assessment (run_remote); both ask like a risky run_shell command.
// policy ({ reasons }) always asks, whatever the rules or CONFIRM_TOOLS say;
// only a deny rule still wins.
// location: where a shell command without cwd starts when that is not the
// workspace (see shellCommandCwd).
export function decideApproval(tool, { readOnly, confirmTools, confirmToolsSkip = new Set(), approval, rules = [], shell, workspace, location, parsedFindings, toolFindings, policy, alwaysConfirm = false }) {
  const rule = rules.find((candidate) => ruleMatches(candidate, tool));
  if (rule?.decision === "deny") return { decision: "deny", source: "rule" };
  // save_skill always shows the workflow for confirmation before saving.
  if (tool.name === "save_skill") return { decision: "ask", source: "builtin" };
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
    if (rule?.decision !== "ask" && tool.name === "run_shell" && exactAllowRule(rules, tool)) return { decision: "allow", source: "rule", risk };
    return { decision: "ask", source: rule?.decision === "ask" ? "rule" : "risk", risk };
  }
  if (approval === "never") return { decision: "allow", source: "builtin" };
  if (rule) return { decision: rule.decision, source: "rule" };
  if (readOnly || !confirmTools || confirmToolsSkip.has(tool.name)) return { decision: "allow", source: "default" };
  return { decision: "ask", source: "default" };
}

// The narrowest useful rule for "always allow": one exact shell command, one
// operation of a tool that has them (computer, browser), one path for deletes
// and moves, else the whole tool.
export function alwaysAllowRule(tool) {
  const args = tool.args ?? {};
  if (["run_shell", "run_remote"].includes(tool.name) && typeof args.command === "string") return { tool: tool.name, command: `^${escapeRegExp(args.command)}$`, decision: "allow" };
  if (typeof args.operation === "string" && args.operation) return { tool: tool.name, operation: args.operation, decision: "allow" };
  if (["delete_path", "move_path"].includes(tool.name)) {
    const paths = toolPaths(args);
    if (paths.length === 1) return { tool: tool.name, path: paths[0].replace(/[*?]/g, "?"), decision: "allow" };
  }
  return { tool: tool.name, decision: "allow" };
}

export function addApprovalRule(rule, path = APPROVALS_PATH) {
  let current = { rules: [] };
  try { current = JSON.parse(readFileSync(path, "utf8")); } catch (error) { if (error.code !== "ENOENT") throw new Error(`approvals.json is not valid JSON; not changed: ${error.message}`); }
  if (!Array.isArray(current.rules)) throw new Error("approvals.json has no rules array; not changed.");
  const rules = [rule, ...current.rules.filter((existing) => JSON.stringify(existing) !== JSON.stringify(rule))];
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
