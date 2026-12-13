// Stale observations (#795). A browser task looks at the same tab again and
// again; only the newest look is current. A tool result that a feature names
// as an observation (`observation` in src/features/index.js) is superseded
// by a later successful one with the same key, and a request then carries
// the older one as a one-line stub: its small fields (tab, url, title, what
// an action did) and a note that a newer look follows.
//
// A stub changes a message the provider may have cached, so when one is
// made matters as much as whether. A provider that caches at breakpoints
// (Claude Code, src/model-runtimes/claude.js) has an entry where each
// earlier request's history ended, before each of the model's replies; a
// change reads back the last entry before it and recomputes the rest. So a
// stub is made where that costs (almost) nothing:
//   - when the newer look came in the round right after the older one (or
//     in the same one): the request falls back to the entry before the
//     older look's round and recomputes that round's call and the stub,
//     a few hundred characters, instead of reading the old look back on
//     every later request;
//   - where Wingman rewrites the history anyway: when the working set's
//     boundary moves (src/context.js, every WORKING_SET_ROUNDS rounds,
//     earlier results are shortened from the first long one on) and when a
//     task ends (its results are shortened to OLD_RESULT_CHARS), from the
//     point the rewrite starts at.
// The profile's observationStubs (src/model-profiles.js) says how far to go:
//   "with-rewrite"     only there. For the sign-in runtimes and providers
//                      with cache markers: any other change would lose
//                      every entry after it.
//   "when-superseded"  also from the request after the newer look, when the
//                      older one is still in the working set. A provider
//                      that reuses any identical prefix (or none) then
//                      recomputes at most the working set once, and every
//                      later request is smaller.
// Both are pure functions of the messages, so every request of a round, and
// every later round, stubs the same results, and a stub never turns back.
import { isRealUserMessage, isToolResultMessage, toolResultCalls, WORKING_RESULT_CHARS, WORKING_SET_ROUNDS } from "./context.js";

export const OBSERVATION_STUB_MODES = Object.freeze(["with-rewrite", "when-superseded"]);
const STUB_FIELD_CHARS = 120;
const STUB_FIELDS_CHARS = 500;
const RESULT_MARKER = "\nResult: ";

// The result a message carries, parsed; null when it is not JSON.
function resultOf(message) {
  const at = message.role === "tool" ? 0 : message.content.indexOf(RESULT_MARKER);
  if (at < 0) return null;
  try {
    const value = JSON.parse(message.role === "tool" ? message.content : message.content.slice(at + RESULT_MARKER.length));
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch { return null; }
}

const parseArguments = (text) => {
  if (typeof text !== "string") return text ?? {};
  try { return JSON.parse(text); } catch { return {}; }
};

// Each message's key, computed once: history messages are the same objects
// round after round.
const keys = new WeakMap();
function observationOf(message, call, key) {
  if (!keys.has(message)) {
    let found = null;
    if (call && typeof message.content === "string") {
      const result = resultOf(message);
      if (result) { try { found = key(call.name, parseArguments(call.rawArgs), result) || null; } catch { found = null; } }
    }
    keys.set(message, found);
  }
  return keys.get(message);
}

// The one-line stub: the small fields of the result, then the note.
export function staleObservationStub(message, key, newerCallId = "") {
  const result = resultOf(message) ?? {};
  const kept = {};
  let used = 0;
  for (const [field, value] of Object.entries(result)) {
    if (field === "notice") continue;
    const size = JSON.stringify(value)?.length ?? 0;
    if (size > STUB_FIELD_CHARS || used + size > STUB_FIELDS_CHARS) continue;
    kept[field] = value;
    used += size;
  }
  const note = `Superseded: a newer look at ${key}${newerCallId ? ` (${newerCallId})` : ""} comes later. Use that one; look again if you need this view.`;
  const line = JSON.stringify({ ...kept, superseded: note });
  if (message.role === "tool") return { ...message, content: line };
  const at = message.content.indexOf(RESULT_MARKER);
  return { ...message, content: `${message.content.slice(0, at + RESULT_MARKER.length)}${line}` };
}

// Where the rewrite of a span starts: its first tool result longer than
// `keep` (the one the shortening changes first), or -1.
function firstLongResult(items, from, to, keep) {
  for (let index = from; index < to; index++) {
    const message = items[index];
    if (isToolResultMessage(message) && typeof message.content === "string" && message.content.length > keep) return index;
  }
  return -1;
}

// The stubs of one task, [start, end) of items. observations: [{ index,
// key }] in order. ended: the task is over (a later one has started).
function taskStubs(items, start, end, observations, { mode, workingKeep, oldKeep, ended }) {
  const newer = new Map();
  const latest = new Map();
  for (let at = observations.length - 1; at >= 0; at--) {
    const { index, key } = observations[at];
    if (latest.has(key)) newer.set(index, latest.get(key));
    latest.set(key, index);
  }
  if (!newer.size) return new Map();
  const rounds = [];
  for (let index = start; index < end; index++) if (items[index]?.role === "assistant") rounds.push(index);
  const step = WORKING_SET_ROUNDS;
  // The boundary in effect for a request whose history held `count` rounds.
  const cutFor = (count) => Math.floor((count - step) / step) * step;
  // Each move of the boundary: where its rewrite starts, and what the
  // history held when it moved (the newer look must be in it).
  const moves = [];
  if (workingKeep) {
    for (let cut = step; cut <= cutFor(rounds.length); cut += step) {
      const from = cut === step ? start : rounds[cut - step];
      moves.push({ rewrite: firstLongResult(items, from, rounds[cut], workingKeep), held: rounds[cut + step] ?? end });
    }
  }
  // A task that ended had its results shortened to OLD_RESULT_CHARS.
  const taskRewrite = ended && oldKeep ? firstLongResult(items, start, end, oldKeep) : -1;
  // The round a message belongs to: how many of the model's replies come
  // before it.
  const roundOf = (index) => rounds.filter((round) => round < index).length;
  const stubs = new Map();
  for (const [index, newerIndex] of newer) {
    let stub = roundOf(newerIndex) - roundOf(index) <= 1 ||
      moves.some((move) => move.rewrite >= 0 && move.rewrite <= index && newerIndex < move.held) ||
      (taskRewrite >= 0 && taskRewrite <= index);
    if (!stub && mode === "when-superseded") {
      // Still in the working set when the newer look came.
      const cut = cutFor(rounds.filter((round) => round < newerIndex).length);
      stub = index >= (cut > 0 ? rounds[cut] : start);
    }
    if (stub) stubs.set(index, newerIndex);
  }
  return stubs;
}

// items with superseded observations stubbed (see the top of this file).
// Returns items itself when nothing is stubbed. options: { key(name, args,
// result) → key | null, mode, oldResultChars }.
export function stubStaleObservations(items, taskStart, { key, mode = "with-rewrite", oldResultChars = 0 } = {}) {
  if (typeof key !== "function" || !OBSERVATION_STUB_MODES.includes(mode)) return items;
  const calls = toolResultCalls(items);
  const observations = [];
  for (const [index, call] of calls) {
    const found = observationOf(items[index], call, key);
    if (found) observations.push({ index, key: found });
  }
  if (observations.length < 2) return items;
  observations.sort((a, b) => a.index - b.index);
  // Tasks: each real user message before the current task starts one.
  const current = Math.max(0, taskStart);
  const starts = [0];
  for (let index = 1; index < current; index++) if (isRealUserMessage(items[index])) starts.push(index);
  if (current > 0) starts.push(current);
  const keepFor = (limit) => (limit ? Math.max(500, limit) : 0);
  const options = { mode, workingKeep: keepFor(oldResultChars && Math.max(oldResultChars, WORKING_RESULT_CHARS)), oldKeep: keepFor(oldResultChars) };
  let result = items;
  starts.forEach((start, at) => {
    const end = starts[at + 1] ?? items.length;
    const inTask = observations.filter(({ index }) => index >= start && index < end);
    if (inTask.length < 2) return;
    const stubs = taskStubs(items, start, end, inTask, { ...options, ended: start < current });
    for (const [index, newerIndex] of stubs) {
      if (result === items) result = items.slice();
      const newer = items[newerIndex];
      result[index] = staleObservationStub(items[index], inTask.find((entry) => entry.index === index).key,
        newer?.role === "tool" ? String(newer.tool_call_id ?? "") : "");
    }
  });
  return result;
}
