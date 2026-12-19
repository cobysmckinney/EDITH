// What an approval will do, in plain words: the `effect` an approval carries
// (src/approval-wording.js describes its fields and shows it). Built here by
// Wingman's code from the tool's arguments and the risk analyser's findings,
// never from text the model wrote to persuade: content, message bodies,
// typed text, notes and reasons are never read. The only words taken from
// the call are the names it acts on (a file, a folder, a page's address),
// quoted and cleaned by effectView, because they are what is approved.
//
// Built-in tools have a builder below. A feature tool gives its effect with
// its approval detail (approvalDetail(args) → { effect }), built the same
// way; a tool without either has no effect and keeps its usual description.
import { basename, dirname, parse, posix, resolve, win32 } from "node:path";
import { homedir } from "node:os";
import { hostLine } from "./host-requests.js";
import { readdirSync } from "node:fs";
import { resolveAbsPath, shellFolder, wildcardToRegExp } from "./paths.js";
import { workspaceDirectory } from "./workspace.js";
import { commandsRun, defaultShell } from "./command-safety.js";
import { effectView, plainLine } from "./approval-wording.js";

const NAME_LIMIT = 120;
const quoted = (name) => `"${plainLine(String(name ?? ""), NAME_LIMIT)}"`;
const plural = (count, word, words = `${word}s`) => `${count.toLocaleString("en-US")} ${count === 1 ? word : words}`;
const nameOf = (path) => basename(path) || path;

const UNDO = Object.freeze({
  deleted: { undo: "Cannot be undone: deleted files skip the Recycle Bin", undoable: "no" },
  deleteCreated: (what) => ({ undo: `Can be undone: delete the ${what}`, undoable: "yes" }),
  moveBack: { undo: "Can be undone: move it back", undoable: "yes" },
  editBack: { undo: "Can be undone: change the text back", undoable: "yes" },
  replaced: { undo: "Not by Wingman: the file's previous content is replaced", undoable: "no" },
  command: { undo: "Not known: check the exact command", undoable: "unknown" },
});

// ---- file tools ----------------------------------------------------------

function editFileEffect(args) {
  if (typeof args.path !== "string" || !args.path.trim()) return null;
  const path = resolveAbsPath(args.path);
  const where = dirname(path);
  if (args.old_str === "" && args.overwrite === true) return { kind: "replace_file", what: `Replace everything in ${quoted(nameOf(path))}`, where, ...UNDO.replaced };
  if (args.old_str === "") return { kind: "create_file", what: `Create the file ${quoted(nameOf(path))}`, where, ...UNDO.deleteCreated("file") };
  const what = args.replace_all === true ? `Change every match in ${quoted(nameOf(path))}` : `Change text in ${quoted(nameOf(path))}`;
  return { kind: "change_file", what, where, ...UNDO.editBack };
}

function makeDirectoryEffect(args) {
  if (typeof args.path !== "string" || !args.path.trim()) return null;
  const path = resolveAbsPath(args.path);
  return { kind: "create_folder", what: `Create the folder ${quoted(nameOf(path))}`, where: dirname(path), ...UNDO.deleteCreated("folder") };
}

function deletePathEffect(args) {
  if (typeof args.path !== "string" || !args.path.trim()) return null;
  const path = resolveAbsPath(args.path);
  const what = args.recursive === true ? `Delete ${quoted(nameOf(path))} and everything in it` : `Delete ${quoted(nameOf(path))}`;
  return { kind: "delete", what, where: dirname(path), count: 1, ...UNDO.deleted };
}

function movePathEffect(args) {
  if (typeof args.source !== "string" || typeof args.destination !== "string" || !args.source.trim() || !args.destination.trim()) return null;
  const source = resolveAbsPath(args.source);
  const destination = resolveAbsPath(args.destination);
  const rename = dirname(source) === dirname(destination);
  const what = rename ? `Rename ${quoted(nameOf(source))} to ${quoted(nameOf(destination))}`
    : `Move ${quoted(nameOf(source))} to ${dirname(destination)}`;
  return { kind: "move", what, where: dirname(source), count: 1, ...UNDO.moveBack };
}

function copyPathEffect(args) {
  if (typeof args.source !== "string" || typeof args.destination !== "string" || !args.source.trim() || !args.destination.trim()) return null;
  const source = resolveAbsPath(args.source);
  const destination = resolveAbsPath(args.destination);
  return { kind: "copy", what: `Copy ${quoted(nameOf(source))} as ${quoted(nameOf(destination))}`, where: dirname(destination),
    count: 1, ...UNDO.deleteCreated("copy") };
}

const FILE_TOOL_EFFECTS = {
  edit_file: editFileEffect, make_directory: makeDirectoryEffect, delete_path: deletePathEffect,
  move_path: movePathEffect, copy_path: copyPathEffect,
};

// ---- shell commands ------------------------------------------------------

const DELETE_COMMANDS = new Set(["remove-item", "ri", "rm", "del", "erase", "rd", "rmdir"]);
const MOVE_COMMANDS = new Set(["move-item", "mi", "mv", "move", "rename-item", "ren", "rni"]);
// PowerShell parameters whose value names what the command acts on, and
// those whose value is anything else (a filter, an error preference).
const PATH_PARAMS = /^-(?:path|literalpath|lp|pspath)$/i;
const VALUE_PARAMS = /^-(?:filter|include|exclude|erroraction|ea|warningaction|wa|informationaction|credential|stream|destination|newname|itemtype|type|value)$/i;
// What a risky command does, by its first finding's category.
const CATEGORY_PHRASES = {
  destructive: "deletes or overwrites files", system_config: "changes system settings", process_power: "stops programs or restarts the computer",
  privilege: "runs with more privileges", remote_code: "runs code that is downloaded or built as it runs", credentials: "reads or changes passwords or keys",
  accounts: "changes user accounts", git_data_loss: "can lose Git history or changes", network_exposure: "opens this computer to the network",
  desktop_takeover: "takes control of the screen or keyboard",
};

// The words a delete or move names as its targets, as written; null when a
// target is not written in the command (a variable, a computed value). A
// move's destination is left out: its last word, unless a parameter named it.
function commandTargets(list, shell, move) {
  const targets = [];
  let destinationNamed = false;
  for (let index = 1; index < list.length; index++) {
    const { value } = list[index];
    if (shell === "powershell" && PATH_PARAMS.test(value)) continue;
    if (shell === "powershell" && VALUE_PARAMS.test(value)) {
      destinationNamed ||= /^-(?:destination|newname)$/i.test(value);
      index++;
      continue;
    }
    if (/^-/.test(value) || (shell === "cmd" && /^\/[a-z?]{1,2}$/i.test(value))) continue;
    if (/^[$%]|\(\.\.\.\)/.test(value)) return null;
    for (const part of shell === "powershell" ? value.split(",") : [value]) if (part.trim()) targets.push(part.trim());
  }
  return move && !destinationNamed ? targets.slice(0, -1) : targets;
}

// The deletes and moves a command line runs, with the paths each names
// resolved from the folder the command runs in. null when what runs could
// not be read to its end.
function fileCommands(command, shell, cwd) {
  const commands = commandsRun(command, { shell, cwd });
  if (!commands) return null;
  // PowerShell takes the computer's own paths: Windows paths on Windows,
  // and on Linux or macOS the same paths sharedFolder and wildcardMatches read.
  const pathApi = shell === "bash" || process.platform !== "win32" ? posix : win32;
  const found = { deletes: [], moves: [], unknownTargets: false };
  for (const { list, name } of commands) {
    const kind = DELETE_COMMANDS.has(name) ? "deletes" : MOVE_COMMANDS.has(name) ? "moves" : null;
    if (!kind) continue;
    const targets = commandTargets(list, shell, kind === "moves");
    if (!targets?.length) { found.unknownTargets = true; continue; }
    found[kind].push(...targets.map((target) => pathApi.resolve(cwd, target.replace(/^~(?=$|[\\/])/, homedir()))));
  }
  return found;
}

// The folder every path is in, or "" when they are in different ones.
function sharedFolder(paths) {
  const folders = new Set(paths.map((path) => dirname(path)));
  return folders.size === 1 ? [...folders][0] : "";
}

// How many entries a name with * or ? in its last part matches now, or null
// when that cannot be read (a wildcard in a folder above it, no such folder).
// Counted for the approval only: the command finds its own matches.
const MAX_MATCHES_READ = 10_000;
function wildcardMatches(path) {
  if (/[*?]/.test(dirname(path))) return null;
  try {
    const pattern = wildcardToRegExp(nameOf(path), { braces: false, ignoreCase: process.platform === "win32" });
    const entries = readdirSync(dirname(path));
    return entries.length > MAX_MATCHES_READ ? null : entries.filter((entry) => pattern.test(entry)).length;
  } catch { return null; }
}

// What a delete or move names, and how many items that is when it is known.
function filesNamed(paths, verb, recursive) {
  const inside = recursive ? " and everything in them" : "";
  if (paths.length === 1 && /[*?]/.test(nameOf(paths[0]))) {
    const found = wildcardMatches(paths[0]);
    return { what: `${verb} every item matching ${quoted(nameOf(paths[0]))}${inside}${found === null ? "" : ` (${found.toLocaleString("en-US")} found)`}`,
      ...(found === null ? {} : { count: found }) };
  }
  if (paths.length === 1) return { what: `${verb} ${quoted(nameOf(paths[0]))}${recursive ? " and everything in it" : ""}`, count: 1 };
  return { what: `${verb} ${plural(paths.length, "item")}${inside}`, count: paths.length };
}

// A shell command's effect: its deletes, else its moves, else what its risk
// findings say it does, else "Run a command". Where is the folder its
// targets are in, or the folder it runs in.
function shellEffect(tool, { risk, shell = defaultShell(), workspace = workspaceDirectory(), location } = {}) {
  const args = tool.args ?? {};
  if (typeof args.command !== "string" || !args.command.trim()) return null;
  const given = typeof args.cwd === "string" && args.cwd.trim() ? args.cwd.trim() : "";
  const cwd = given ? shellFolder(given, workspace) : typeof location === "string" && location ? location
    : location === null ? parse(resolve(workspace)).root : workspace;
  const findings = Array.isArray(risk?.findings) ? risk.findings : [];
  const recursive = findings.some((finding) => /recursive/i.test(finding?.label ?? ""));
  const files = fileCommands(args.command, shell, cwd);
  if (files?.deletes.length && !files.unknownTargets) {
    return { kind: "delete", ...filesNamed(files.deletes, "Delete", recursive), where: sharedFolder(files.deletes) || cwd, ...UNDO.deleted };
  }
  if (files?.deletes.length || (files?.unknownTargets && !files.moves.length)) {
    return { kind: "delete", what: "Delete files the command finds as it runs", where: cwd, ...UNDO.deleted };
  }
  if (files?.moves.length && !files.unknownTargets) {
    return { kind: "move", ...filesNamed(files.moves, "Move", false), where: sharedFolder(files.moves) || cwd, ...UNDO.moveBack };
  }
  const phrase = CATEGORY_PHRASES[findings[0]?.category];
  return { kind: "run_command", what: phrase ? `Run a command that ${phrase}` : "Run a command", where: cwd, ...UNDO.command };
}

// ---- the effect ----------------------------------------------------------

// The effect of one call as effectView shows it, or null for a tool with no
// builder and no effect of its own.
// detail: the tool's approval detail; its `effect` (a feature's) is used,
// and a built-in tool's detail may add a `count` it measured.
// shellTool(name): whether the tool runs a local shell command.
// risk, shell, workspace, location: as for the approval decision.
export function buildApprovalEffect(tool, { detail = null, shellTool = (name) => name === "run_shell", risk, shell, workspace, location } = {}) {
  if (!tool || typeof tool.name !== "string") return null;
  const own = detail?.effect && typeof detail.effect === "object" ? detail.effect : null;
  let effect = null;
  try {
    if (own?.kind) effect = own;
    else if (FILE_TOOL_EFFECTS[tool.name]) effect = FILE_TOOL_EFFECTS[tool.name](tool.args ?? {});
    else if (shellTool(tool.name)) effect = shellEffect(tool, { risk, shell, workspace, location });
  } catch { effect = null; }
  // A count the tool measured (a folder's entries) replaces the builder's.
  if (effect && own && !own.kind && Number.isSafeInteger(own.count) && own.count > 0) {
    effect = { ...effect, what: `${effect.what} (${plural(own.count, "item")})`, count: own.count };
  }
  return effectView(effect);
}

const CALL_LINE = hostLine(/\s*[\w.-]+\s*\(/);

// The model's explanation for a round of calls: the prose of its reply,
// without the lines that are calls (wingman: NAME({...}) in the text
// protocol, or edith: and tool:, which the parser also reads), as one
// line. It travels as the approval's `reason`, apart from the effect.
export function modelReason(text) {
  if (typeof text !== "string" || !text.trim()) return "";
  const prose = text.split(/\r?\n/).filter((line) => !CALL_LINE.test(line.trimStart())).join("\n").trim();
  const paragraphs = prose.split(/\n\s*\n/).map((paragraph) => paragraph.trim()).filter(Boolean);
  return plainLine(paragraphs.at(-1) ?? "", 400);
}
