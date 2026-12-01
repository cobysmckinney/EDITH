// The validator behind each operation-based tool (the browser tool in
// src/browser/operations.js, the computer tool in src/computer/operations.js).
// A module gives its table of operations, its argument kinds and its
// cross-field rules; every call is checked against them before anything is
// dispatched. Messages start with the operation's name so a refusal says
// which call it was about.
import { lstatSync } from "node:fs";
import { isAbsolute } from "node:path";
import { isRecord } from "./is-record.js";
import { isWingmanPrivateFile } from "./shareable-files.js";

// One entry of a table: its accepted fields (name -> argument kind), which
// of them must be present, and tags a module reads its own way.
export const operation = (fields, required = [], tags = {}) => ({ fields, required, tags });

// A JSON object as parsed from a tool call, not an instance of some class.
export const isPlainRecord = (value) => isRecord(value) && Object.getPrototypeOf(value) === Object.prototype;

// Argument kinds both tools take, and the same scroll bounds.
export const COMMON_KINDS = Object.freeze({
  uint: (value) => Number.isSafeInteger(value) && value >= 0,
  boolean: (value) => typeof value === "boolean",
  button: (value) => ["left", "right", "middle"].includes(value),
  // Local files given to a page (an upload); checkLocalFiles checks them on disk.
  files: (value) => Array.isArray(value) && value.length >= 1 && value.length <= 32
    && value.every((path) => typeof path === "string" && path.length > 0 && path.length <= 4_096),
});
// The largest scroll one call makes, in CSS pixels along either axis.
export const MAX_SCROLL_DELTA = 20_000;
// Whether a scroll moves at all: delta_x or delta_y is given and not zero.
export const scrollsSomewhere = (args) => (args.delta_x ?? 0) !== 0 || (args.delta_y ?? 0) !== 0;

// "a, b or c"
function listChoices(choices) {
  return choices.length < 2 ? choices.join("") : `${choices.slice(0, -1).join(", ")} or ${choices.at(-1)}`;
}

// operations: the table (name -> operation(...)). kinds: kind -> test of a
// value. observing: the operations that only look. rules(name, args): the
// checks that span fields or bound a range; it throws to refuse.
// clipArgumentNames: how much of an unknown argument's name a message repeats.
export function createOperationCatalog({ operations, kinds, observing, rules = () => {}, clipArgumentNames = Infinity }) {
  for (const [name, { fields, required }] of Object.entries(operations)) {
    for (const kind of Object.values(fields)) if (!Object.hasOwn(kinds, kind)) throw new Error(`${name}: unknown argument kind ${kind}.`);
    for (const field of required) if (!Object.hasOwn(fields, field)) throw new Error(`${name}: required ${field} is not a field.`);
  }
  const names = Object.freeze(Object.keys(operations));
  const has = (name) => typeof name === "string" && Object.hasOwn(operations, name);

  // args: a plain object (the caller checks that, with its own message).
  function check(name, args) {
    const { fields, required } = operations[name];
    for (const [field, value] of Object.entries(args)) {
      // Own fields only: "constructor" or "__proto__" is an unknown argument.
      const kind = Object.hasOwn(fields, field) ? fields[field] : undefined;
      if (!kind) throw new Error(`${name}: unknown argument ${field.slice(0, clipArgumentNames)}.`);
      if (!kinds[kind](value)) throw new Error(`${name}: invalid ${field}.`);
    }
    for (const field of required) {
      if (!Object.hasOwn(args, field)) throw new Error(`${name}: missing ${field}.`);
    }
    rules(name, args);
    return args;
  }

  // One line per operation for the tool description: name(field, field?).
  // An optional field is marked ?, and its kind follows (field:kind) when
  // showKind(kind) says so. fold: { fields, mark, applies(name, fields) }
  // leaves out a group of fields some operations share and marks those
  // operations instead.
  function guide({ showKind = () => false, fold = null } = {}) {
    return Object.entries(operations).map(([name, { fields, required }]) => {
      const folded = Boolean(fold?.applies(name, fields));
      const shown = Object.entries(fields).filter(([field]) => !folded || !Object.hasOwn(fold.fields, field));
      const described = shown.map(([field, kind]) => `${field}${required.includes(field) ? "" : "?"}${showKind(kind) ? `:${kind}` : ""}`);
      return `${name}(${described.join(", ")})${folded ? fold.mark : ""}`;
    }).join("; ");
  }

  return {
    names,
    has,
    effect: (name) => (observing.has(name) ? "read-only" : "mutating"),
    // The names of the operations whose tags pass test(tags).
    select: (test) => Object.freeze(new Set(names.filter((name) => test(operations[name].tags)))),
    // Every field some operation takes.
    fieldNames: () => Object.freeze([...new Set(Object.values(operations).flatMap(({ fields }) => Object.keys(fields)))]),
    check,
    guide,
  };
}

// Files a page is given (an upload). Local paths stay out of messages: a file
// is named by its position only. A link is refused, not followed.
export function checkLocalFiles(files, label) {
  if (new Set(files).size !== files.length) throw new Error(`${label}: files must not repeat.`);
  files.forEach((path, index) => {
    if (!isAbsolute(path)) throw new Error(`${label}: file ${index + 1} must be an absolute path.`);
    let stats;
    try { stats = lstatSync(path); } catch { throw new Error(`${label}: file ${index + 1} does not exist or cannot be read.`); }
    if (!stats.isFile()) throw new Error(`${label}: file ${index + 1} must be a regular file, not a folder or link.`);
    if (isWingmanPrivateFile(path)) throw new Error(`${label}: file ${index + 1} is one of Wingman's own configuration or session files, which are never uploaded.`);
  });
}

// A wait names exactly one condition: one of `values` (present), or one of
// `flags` set to true.
export function checkWaitCondition(args, { label, values, flags }) {
  const count = [...values, ...flags].filter((field) => args[field] !== undefined).length;
  if (count !== 1 || flags.some((flag) => args[flag] === false)) {
    throw new Error(`${label} needs exactly one condition: ${listChoices([...values, ...flags.map((flag) => `${flag}:true`)])}.`);
  }
}

export function checkWaitTimeout(args, { label, maxMs }) {
  if (args.timeout_ms !== undefined && (args.timeout_ms < 1 || args.timeout_ms > maxMs)) {
    throw new Error(`${label} timeout_ms must be 1-${maxMs}.`);
  }
}
