// Per-tool approval rules in ~/.edith/approvals.json, for example:
//   { "rules": [
//     { "tool": "run_shell", "command": "^git (status|diff|log)( [\\w./=:-]+)*$", "decision": "allow" },
//     { "tool": "edit_file", "path": "~/Work/**", "decision": "allow" },
//     { "tool": "browser", "operation": "click", "decision": "ask" },
//     { "tool": "delete_path", "decision": "deny" } ] }
// A matching deny blocks the call wherever it stands. Among allow and ask
// rules the first match wins. Routine actions otherwise run automatically.
// Every deny and ask rule is read. Allow rules are read up to MAX_ALLOW_RULES;
// later ones are ignored with a warning, and no rule is added past that.
// A command allow rule never auto-allows a command that chains, pipes,
// substitutes or redirects (; | & ` $( ( < > or a line break): a pattern
// written for "git status" must not also approve "git status; Remove-Item x".
// Such commands fall through to the next rule or the default (ask), unless the
// rule is an exact "always allow" for that very command.
// Tools defined with alwaysConfirm (running as Administrator) ask for every call;
// only a deny rule changes that.
// Commands that command-safety.js flags as risky (recursive deletes, registry
// edits, download-and-run, desktop takeover...) always ask, even with
// a matching pattern allow rule; only an exact allow rule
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
//
// "Always allow" on a file change (edit_file, make_directory, delete_path,
// move_path, copy_path) inside the chat's folder saves a rule for that folder
// and everything below it: { "tool": "edit_file", "path": "c:/users/me/project/**" }.
// Outside it, or when the folder is a drive root or the home folder, the rule
// covers that one path. Every rule "Always allow" saves carries a note with
// its origin and date; the approval states the rule's scope before the click
// (alwaysAllowOffer).
import { lstatSync, statSync } from "node:fs";
import { dirname, isAbsolute, parse, resolve } from "node:path";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { APPROVALS_PATH } from "./constants.js";
import { defineStore } from "./core/store.js";
import { isRecord } from "./is-record.js";
import { resolveAbsPath, canonicalPath, wildcardToRegExp, expandHome, shellFolder } from "./paths.js";
import { workspaceDirectory } from "./workspace.js";
import { classifyCommand, defaultShell, mergeFindings } from "./command-safety.js";
import { preflightShellCommand } from "./script-check.js";
import { commandScripts, sameScripts, MISSING_SCRIPT, MAX_PINNED_SCRIPTS } from "./command-scripts.js";
import { buildApprovalEffect, modelReason } from "./approval-effect.js";

const DECISIONS = ["allow", "ask", "deny"];
// Tools whose `command` is a shell command run on this computer: parsed,
// classified and shown as one. Tools whose `command` runs on other hosts:
// "Always allow" saves that exact command. Feature tools join them with
// shellCommand: "local" | "remote" on their definition, declared by
// src/features/index.js.
const SHELL_COMMAND_TOOLS = new Set(["run_shell"]);
const REMOTE_COMMAND_TOOLS = new Set();

export function declareCommandTools(definitions = []) {
  for (const definition of definitions) {
    const name = definition?.function?.name;
    if (typeof name !== "string") continue;
    if (definition.shellCommand === "local") SHELL_COMMAND_TOOLS.add(name);
    else if (definition.shellCommand === "remote") REMOTE_COMMAND_TOOLS.add(name);
  }
}

// What a call that asks will do, in plain words (src/approval-effect.js):
// { kind, title, what, where, undo, undoable, count? }, or null for a tool
// Orion cannot describe, which keeps its usual approval text. detail: the
// tool's approval detail; risk, workspace, location: as for decideApproval.
export function approvalEffect(tool, { detail, risk, shell, workspace, location } = {}) {
  return buildApprovalEffect(tool, { detail, risk, shell, workspace, location, shellTool: (name) => SHELL_COMMAND_TOOLS.has(name) });
}
export { modelReason };

const PATH_FIELDS = ["path", "filename", "source", "destination", "cwd"];
const RULE_FIELDS = new Set(["tool", "decision", "command", "path", "operation", "cwd", "scripts", "note"]);
// Allow rules read from the file. Deny and ask rules are not limited: leaving
// one out could only let more through.
export const MAX_ALLOW_RULES = 500;
// Rule problems listed one by one; the rest are counted.
const MAX_RULE_WARNINGS = 20;

let cache = { stamp: "", rules: [], warnings: [] };

// approvals.json: { "rules": [...] }, and whatever else the file holds, which
// every write keeps. A file that is not an object, or whose rules are not a
// list, is damaged (src/core/store.js): set aside and restored from its copy.
function parseApprovals(text) {
  const value = JSON.parse(text);
  if (!isRecord(value) || !Array.isArray(value.rules)) throw new Error("approvals.json is not a rule list.");
  return value;
}

// A missing file means the user has no rules. A damaged one may have held
// blocks. If there is no backup, persist a normal rule that older clients
// also honor and that the user can review and remove in Settings.
const RECOVERY_NOTE = "Approval rules could not be restored. Recreate your rules, then remove this block.";
const blockAll = () => ({ tool: "*", decision: "deny" });
const approvalsStore = (path) => defineStore({
  name: "approvals", path, parse: parseApprovals, empty: () => ({ rules: [] }),
  onDamage: () => ({ rules: [{ ...blockAll(), note: RECOVERY_NOTE }] }),
});
const storedRules = (data) => (Array.isArray(data.rules) ? data.rules : []);

function readStoredApprovals(path) {
  const { value: data, intact, incident, problem } = approvalsStore(path).check();
  const { rules, warnings, invalid } = parseRules(data);
  const recovering = data.rules.some((rule) => rule?.note === RECOVERY_NOTE && rule.tool === "*" && rule.decision === "deny");
  if (incident) {
    const using = recovering ? "The recovery block applies." : "The last good copy is in use.";
    const kept = incident.kept ? ` The file is kept as ${incident.kept}.` : "";
    warnings.unshift(`approvals.json could not be read (${problem ?? "damaged"}). ${using}${kept}`);
  }
  if (recovering) warnings.push("Tools are blocked. Review the recovery rule in Settings, Rules.");
  if (invalid) {
    // Keep every original entry editable, including the broken one. A valid
    // allow must never win simply because a block could not be compiled.
    warnings.push("Tools are blocked until you fix or remove the invalid rules in Settings, Rules.");
    return { data, intact, warnings, rules: [blockAll()] };
  }
  return { data, intact, warnings, rules };
}

function unavailableRules(error) {
  return { rules: [blockAll()], warnings: [`Tools are blocked until approvals.json can be read. ${error.message}`] };
}

function entryStats(path) {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  return entry?.isSymbolicLink() ? statSync(path) : entry;
}

const fileStamp = (path) => {
  const stats = entryStats(path);
  if (!stats) {
    // Windows reports a missing file even when its parent is a file.
    const parent = entryStats(dirname(path));
    if (parent && !parent.isDirectory()) throw new Error("The approvals folder is not a directory.");
    return null;
  }
  if (!stats.isFile()) throw new Error("The approvals path does not point to a file.");
  return `${stats.mtimeMs}:${stats.size}:${stats.ino}`;
};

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
      + "and what they allowed asks again. Block and ask rules are all read. Remove allow rules you no longer need in Settings, Rules.");
  }
  return { rules, warnings, invalid: problems.length > 0 };
}

// Size and file id change with a reorder (each write is a new file renamed
// into place) even when two writes share a modification time.
export function loadApprovalRules(path = APPROVALS_PATH) {
  try {
    const stamp = fileStamp(path);
    if (!stamp) return { rules: [], warnings: [] };
    if (cache.path === path && cache.stamp === stamp) return cache;
    const { rules, warnings, intact } = readStoredApprovals(path);
    // A repair may have had to wait for a lock. Retry when it is available.
    if (!intact) return { rules, warnings };
    // Keep the stamp from before the read. A concurrent edit or repair must
    // cause a fresh read next time, never cache old rules under a new stamp.
    cache = { path, stamp, rules, warnings };
    return cache;
  } catch (error) {
    // Access failures can be transient. Retry on the next call.
    cache = {};
    return unavailableRules(error);
  }
}

// Local files a call reads under another name: what the graph tool uploads
// or attaches, what the browser tool puts in a file input. A deny or ask rule
// guards its folder against these too.
const GUARDED_FILE_FIELDS = ["body_file", "attachment_file", "files"];

// The canonical paths a call names. guarded: also the files it only reads.
function toolPaths(args = {}, guarded = false) {
  return (guarded ? [...PATH_FIELDS, ...GUARDED_FILE_FIELDS] : PATH_FIELDS)
    .flatMap((field) => (guarded && Array.isArray(args[field]) ? args[field] : [args[field]]))
    .filter((value) => typeof value === "string" && value)
    .map((value) => toSlashes(canonicalPath(resolveAbsPath(value))));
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

// An allow rule covers a call only when every path it names is inside the
// rule's path: a copy with one end elsewhere is not what was allowed. A deny
// or ask rule guards its path, so one path inside is enough: a move or copy
// out of a blocked folder, or into it, is blocked like a read of it.
function pathRuleMatches(rule, args) {
  const guards = rule.decision !== "allow";
  const paths = toolPaths(args, guards);
  const inside = (path) => rule.path.test(path);
  return paths.length > 0 && (guards ? paths.some(inside) : paths.every(inside));
}

export function ruleMatches(rule, tool, scope = callScope(tool)) {
  if (rule.tool !== "*" && rule.tool !== tool.name) return false;
  const args = tool.args ?? {};
  if (rule.command && !commandMatches(rule, args.command)) return false;
  if (rule.operation && args.operation !== rule.operation) return false;
  if (rule.path && !pathRuleMatches(rule, args)) return false;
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
  mergeFindings(findings, parsedFindings);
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
  return shellFolder(given || workspace, workspace);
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
// A risky run_shell command asks even under a broad allow rule. Only an exact
// allow rule for that very command, folder and script content skips the
// prompt. Such decisions carry risk: { findings: [{ category, label, reason }] }.
// A deny decision made although an earlier allow or ask rule matches carries
// overrides: true. An ask decision for a shell command carries folder: the
// canonical folder it runs in (null when unknown), for alwaysAllowRule.
// location: where a shell command without cwd starts when that is not the
// workspace (see callScope).
// alwaysConfirm (a tool definition flag: running as Administrator): every call
// asks, even with a matching allow rule. A deny
// rule still wins.
//
// Feature tools can add findings: parsedFindings from a feature preflight
// and toolFindings from a feature
// assessment (a command for other hosts); both ask like a risky run_shell
// command.
// policy ({ reasons }) always asks, regardless of allow rules;
// only a deny rule still wins.
export function decideApproval(tool, { readOnly, confirmTools, approval, rules = [], shell, workspace, location, parsedFindings, toolFindings, policy, alwaysConfirm = false, learning = false }) {
  const scope = callScope(tool, { workspace, location });
  const rule = rules.find((candidate) => ruleMatches(candidate, tool, scope));
  const deny = rule?.decision === "deny" ? rule : rules.find((candidate) => candidate.decision === "deny" && ruleMatches(candidate, tool, scope));
  if (deny) return { decision: "deny", source: "rule", ...(deny === rule ? {} : { overrides: true }) };
  const asks = (source, details = {}) => ({ decision: "ask", source, ...details, ...(SHELL_COMMAND_TOOLS.has(tool.name) ? { folder: scope.folder() } : {}) });
  // save_skill always shows the workflow for confirmation before saving.
  // learning: a /learn task is running. The user asked for skills to be
  // saved, so its saves follow the approval rules like any other
  // change (every earlier version of a skill stays in its history).
  if (tool.name === "save_skill" && !learning) return { decision: "ask", source: "builtin" };
  // A definition that always requires review takes priority over an allow rule.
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
  if (readOnly || !confirmTools) return { decision: "allow", source: "default" };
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

// File tools whose "always allow" is tied to a folder or a path, and how the
// scope of such a rule is said on the approval.
const PATH_RULE_SCOPES = {
  edit_file: { folder: (where) => `edits to any file in ${where} and its subfolders`, path: (where) => `edits to ${where} only` },
  make_directory: { folder: (where) => `new folders anywhere in ${where}`, path: (where) => `creating the folder ${where}` },
  delete_path: { folder: (where) => `deletes of anything in ${where} and its subfolders`, path: (where) => `deleting ${where} only` },
  move_path: { folder: (where) => `moves within ${where} and its subfolders`, path: (where) => `moves of ${where} only` },
  copy_path: { folder: (where) => `copies within ${where} and its subfolders`, path: (where) => `copies of ${where} only` },
};

const samePath = (a, b) => (process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);

// True when path (canonical, slashes) is below folder.
function insideFolder(path, folder) {
  const prefix = folder.endsWith("/") ? folder : `${folder}/`;
  return process.platform === "win32" ? path.toLowerCase().startsWith(prefix.toLowerCase()) : path.startsWith(prefix);
}

// A folder too broad to stand for "the chat's folder": a drive or share
// root, the home folder, or a folder above it.
function broadFolder(folder) {
  if (parse(folder).root === folder || /^\/\/[^/]+\/[^/]+\/?$/.test(folder)) return true;
  const home = toSlashes(canonicalPath(homedir()));
  return samePath(folder, home) || insideFolder(home, folder);
}

// A path as a rule glob that matches only itself (or, rarely, a name that
// differs only where the path has * or ?).
const literalGlob = (path) => path.replace(/[*?]/g, "?");

// The chat's folder and everything below it when every path the call names
// is there; else the one path it names. workspace: the chat's folder.
function pathAlwaysAllowRule(tool, workspace) {
  const paths = toolPaths(tool.args ?? {});
  if (!paths.length) throw new Error("the call names no path.");
  const folder = toSlashes(canonicalPath(workspace));
  if (!broadFolder(folder) && paths.every((path) => insideFolder(path, folder))) {
    return { tool: tool.name, path: `${literalGlob(folder)}/**`, decision: "allow" };
  }
  if (paths.length === 1) return { tool: tool.name, path: literalGlob(paths[0]), decision: "allow" };
  throw new Error("it reaches outside the working folder, and one rule cannot name both paths. A rule for more can be added in Settings, Rules.");
}

// The narrowest useful rule for "always allow": one exact shell command in
// one folder, one operation of a tool that has them (browser), the
// chat's folder (or one path) for file changes, else the whole tool.
// folder: where a shell command runs, as decideApproval reported it; when
// left out it is worked out from the cwd argument and the workspace.
// workspace: the chat's folder.
export function alwaysAllowRule(tool, { folder, workspace = workspaceDirectory() } = {}) {
  const args = tool.args ?? {};
  if (tool.name === "run_shell" && typeof args.command === "string") return shellAlwaysAllowRule(tool, folder === undefined ? callScope(tool, { workspace }).folder() : folder);
  if (REMOTE_COMMAND_TOOLS.has(tool.name) && typeof args.command === "string") return { tool: tool.name, command: `^${escapeRegExp(args.command)}$`, decision: "allow" };
  if (typeof args.operation === "string" && args.operation) return { tool: tool.name, operation: args.operation, decision: "allow" };
  if (Object.hasOwn(PATH_RULE_SCOPES, tool.name)) return pathAlwaysAllowRule(tool, workspace);
  return { tool: tool.name, decision: "allow" };
}

// The date a rule was added, in the user's local day.
export function ruleNote(origin, now = new Date()) {
  const day = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map((part, index) => String(part).padStart(index ? 2 : 4, "0")).join("-");
  return `${origin}, ${day}`;
}

// In words, what a rule from alwaysAllowRule lets run without asking: it
// completes "skips this prompt from now on for ...". Paths are shown as the
// call names them, not in the rule's canonical (lower-case) form.
function alwaysAllowScope(tool, rule, { location, workspace }) {
  const args = tool.args ?? {};
  if (rule.command !== undefined && rule.cwd !== undefined) {
    const files = Object.values(rule.scripts ?? {}).filter((hash) => hash !== MISSING_SCRIPT).length;
    const unchanged = files === 1 ? " and the script file it runs is unchanged" : files ? ` and the ${files} script files it runs are unchanged` : "";
    return `this exact command when it runs in ${shellCommandCwd(args, workspace, location)}${unchanged}`;
  }
  if (rule.command !== undefined) return "this exact command, on any host";
  if (rule.operation !== undefined) return `every ${tool.name} ${rule.operation} action, whatever its target`;
  if (rule.path !== undefined) {
    const words = PATH_RULE_SCOPES[tool.name];
    if (rule.path.endsWith("/**")) return words.folder(resolve(workspace));
    const field = PATH_FIELDS.find((name) => typeof args[name] === "string" && args[name]);
    return words.path(resolveAbsPath(args[field]));
  }
  return `every ${tool.name} call, whatever its arguments`;
}

// What "Always allow" on this approval would save, worked out before asking
// so the prompt can state it: { rule, scope } with the rule exactly as it
// will be saved (dated note included), or { unavailable } with why no rule
// can be saved for this call. folder and location: as decideApproval was given
// and reported them for a shell command.
export function alwaysAllowOffer(tool, { folder, location, workspace = workspaceDirectory(), now = new Date() } = {}) {
  let rule;
  try { rule = alwaysAllowRule(tool, { folder, workspace }); } catch (error) { return { unavailable: error.message }; }
  return { rule: { ...rule, note: ruleNote("From an approval", now) }, scope: alwaysAllowScope(tool, rule, { location, workspace }) };
}

const withoutNote = (rule) => {
  if (!rule || typeof rule !== "object") return rule;
  const { note, ...rest } = rule;
  return rest;
};

// An existing rule the new one takes the place of: the same rule (whatever
// its note says), or the rule saved earlier for the same command in the same
// folder (its script files have changed since, so it covers nothing any more).
function replacedBy(existing, rule) {
  if (JSON.stringify(withoutNote(existing)) === JSON.stringify(withoutNote(rule))) return true;
  return rule.cwd !== undefined && rule.command !== undefined && Boolean(existing) && typeof existing === "object"
    && ["tool", "decision", "command", "cwd", "path", "operation"].every((field) => existing[field] === rule[field]);
}

// Changes the rules under the store's lock, so the desktop, a terminal
// session and a scheduled run cannot undo each other's change; the file is
// replaced in one step. change(rules) returns the new list. Returns it.
function changeRules(path, change) {
  return approvalsStore(path).update((current) => ({ ...current, rules: change(storedRules(current)) })).rules;
}

// The same for the desktop's main process and a chat's agent there: waiting
// for another process's lock never holds up the window (updateAsync).
async function changeRulesAsync(path, change, stillValid = () => true) {
  const saved = await approvalsStore(path).updateAsync((current) => {
    if (!stillValid()) return undefined;
    return { ...current, rules: change(storedRules(current)) };
  });
  return saved?.rules;
}

function addingRule(rule) {
  return (rules) => {
    const kept = rules.filter((existing) => !replacedBy(existing, rule));
    // The new rule goes first; one allow rule more than are read would push the
    // last one out of effect.
    if (rule.decision === "allow" && kept.filter((existing) => existing?.decision === "allow").length >= MAX_ALLOW_RULES) {
      throw new Error(`approvals.json already has ${MAX_ALLOW_RULES} allow rules, the most that are read. Remove ones you no longer need in Settings, Rules.`);
    }
    return [rule, ...kept];
  };
}

export function addApprovalRule(rule, path = APPROVALS_PATH) {
  changeRules(path, addingRule(rule));
  return rule;
}

export async function addApprovalRuleAsync(rule, path = APPROVALS_PATH, stillValid) {
  const saved = await changeRulesAsync(path, addingRule(rule), stillValid);
  return saved ? rule : null;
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

// The command an exact rule ("^" + escaped text + "$", as "Always allow"
// saves it) stands for, or null for any other pattern.
export function exactCommandText(pattern) {
  if (typeof pattern !== "string" || pattern.length < 2 || !pattern.startsWith("^") || !pattern.endsWith("$")) return null;
  const text = pattern.slice(1, -1).replace(/\\([.*+?^${}()|[\]\\])/g, "$1");
  return `^${escapeRegExp(text)}$` === pattern ? text : null;
}

// Identifies one rule's content, so a change made from a list that is out of
// date (the file changed since) is refused rather than applied to another rule.
export function ruleId(rule) {
  return createHash("sha256").update(JSON.stringify(rule) ?? "null").digest("hex").slice(0, 16);
}

// The rules as written in approvals.json, for display and editing, with each
// rule's id and, for an exact command rule, the command itself.
export function readApprovalRules(path = APPROVALS_PATH) {
  try {
    if (!fileStamp(path)) return { rules: [], details: [], warnings: [] };
    const { data, warnings } = readStoredApprovals(path);
    const rules = storedRules(data);
    return { rules, warnings,
      details: rules.map((rule) => ({ id: ruleId(rule), exactCommand: exactCommandText(rule?.command) })) };
  } catch (error) {
    return { rules: [], details: [], warnings: unavailableRules(error).warnings };
  }
}

// id: the rule's ruleId as listed. A list that is out of date ("Always allow"
// added a rule at the top since) is refused rather than removing another rule.
function removingRule(index, id) {
  return (rules) => {
    if (!Number.isInteger(index) || index < 0 || index >= rules.length || ruleId(rules[index]) !== id) {
      throw new Error("That approval rule changed or no longer exists. Look at the list again.");
    }
    return rules.filter((_, position) => position !== index);
  };
}

export function removeApprovalRule(index, id, path = APPROVALS_PATH) {
  return changeRules(path, removingRule(index, id));
}

export function removeApprovalRuleAsync(index, id, path = APPROVALS_PATH) {
  return changeRulesAsync(path, removingRule(index, id));
}

// Allow and ask rules are checked in order; a block rule applies wherever it is.
const ORDERED_DECISIONS = new Set(["allow", "ask"]);

// Moves an allow or ask rule one place up or down among the allow and ask
// rules, past any block rules between them (those stay where they are: their
// place changes nothing). id: the rule's ruleId as listed.
export function moveApprovalRule(index, direction, id, path = APPROVALS_PATH) {
  return changeRules(path, movingRule(index, direction, id));
}

export function moveApprovalRuleAsync(index, direction, id, path = APPROVALS_PATH) {
  return changeRulesAsync(path, movingRule(index, direction, id));
}

function movingRule(index, direction, id) {
  return (stored) => {
    const rules = [...stored];
    if (!Number.isInteger(index) || index < 0 || index >= rules.length || ruleId(rules[index]) !== id) {
      throw new Error("That approval rule changed or no longer exists. Look at the list again.");
    }
    const step = { up: -1, down: 1 }[direction];
    if (!step) throw new Error("A rule moves up or down.");
    if (!ORDERED_DECISIONS.has(rules[index]?.decision)) throw new Error("A block rule applies wherever it is in the list; its place changes nothing.");
    let other = index + step;
    while (other >= 0 && other < rules.length && !ORDERED_DECISIONS.has(rules[other]?.decision)) other += step;
    if (other < 0 || other >= rules.length) throw new Error(`That rule is already the ${step < 0 ? "first" : "last"} allow or ask rule.`);
    [rules[index], rules[other]] = [rules[other], rules[index]];
    return rules;
  };
}
