// A subagent's brief (#799): what delegate_task hands a subagent, in fields,
// so known facts, paths and limits are not hit or miss:
//   task         the goal: what to do or find out (required)
//   context      what is known: facts, exact paths and URLs, what was
//                already tried or ruled out
//   constraints  limits: scope, what not to touch, sources to prefer
//   report       what the report must answer or contain

export const BRIEF_FIELDS = ["task", "context", "constraints", "report"];
const MAX_FIELD_CHARS = 20_000;

// The brief's fields, trimmed and bounded ("" for one not given).
export function briefFields(args = {}) {
  return Object.fromEntries(BRIEF_FIELDS.map((field) => [field, String(args?.[field] ?? "").trim().slice(0, MAX_FIELD_CHARS)]));
}

// The brief's part of the subagent's first message.
export function briefSections({ task, context, constraints, report }) {
  return [
    "GOAL", task,
    ...(context ? ["", "CONTEXT FROM ORION (known facts, paths, what is ruled out)", context] : []),
    ...(constraints ? ["", "CONSTRAINTS", constraints] : []),
    ...(report ? ["", "EXPECTED REPORT", report] : []),
  ];
}
