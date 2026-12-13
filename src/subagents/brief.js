// A subagent's brief (#799): what delegate_task hands a subagent, in fields,
// so known facts, paths and limits are not hit or miss:
//   task         the goal: what to do or find out (required)
//   context      what is known: facts, exact paths and URLs, what was
//                already tried or ruled out
//   constraints  limits: scope, what not to touch, sources to prefer
//   report       what the report must answer or contain
// and whether the project's AGENTS.md goes with it: to a subagent that can
// make changes always, to a read-only one only when the brief names a file
// in the workspace (a researcher reading the web needs none of it).
import { existsSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { workspaceDirectory } from "../workspace.js";

export const BRIEF_FIELDS = ["task", "context", "constraints", "report"];
const MAX_FIELD_CHARS = 20_000;
// The most path-like words of a brief checked against the workspace.
const MAX_CANDIDATES = 60;

// The brief's fields, trimmed and bounded ("" for one not given).
export function briefFields(args = {}) {
  return Object.fromEntries(BRIEF_FIELDS.map((field) => [field, String(args?.[field] ?? "").trim().slice(0, MAX_FIELD_CHARS)]));
}

// The brief's part of the subagent's first message.
export function briefSections({ task, context, constraints, report }) {
  return [
    "GOAL", task,
    ...(context ? ["", "CONTEXT FROM WINGMAN (known facts, paths, what is ruled out)", context] : []),
    ...(constraints ? ["", "CONSTRAINTS", constraints] : []),
    ...(report ? ["", "EXPECTED REPORT", report] : []),
  ];
}

// Words of the brief that look like a file path: with a separator or a file
// extension, never an address (scheme://).
function pathCandidates(text) {
  return [...new Set(text.split(/[\s"'`<>()[\]{},;]+/)
    .map((word) => word.replace(/[.:!?]+$/, ""))
    .filter((word) => word && word.length <= 1024 && !/^[a-z][a-z0-9+.-]*:\/\//i.test(word) &&
      (/[\\/]/.test(word) || /\.[a-z0-9]{1,8}$/i.test(word))))].slice(0, MAX_CANDIDATES);
}

// Whether the brief names a file or folder that exists in the workspace.
export function namesWorkspaceFiles(fields, workspace = workspaceDirectory()) {
  const text = BRIEF_FIELDS.map((field) => fields[field] ?? "").join("\n");
  return pathCandidates(text).some((word) => {
    const target = isAbsolute(word) ? word : resolve(workspace, word);
    const inside = relative(workspace, target);
    if (inside.startsWith("..") || isAbsolute(inside)) return false;
    try { return existsSync(target); } catch { return false; }
  });
}

// Whether the subagent's requests carry the project guidance.
export function sendsGuidance(profile, fields, workspace) {
  return !profile.readOnly || namesWorkspaceFiles(fields, workspace);
}
