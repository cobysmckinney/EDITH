// Learning settings (from ~/.edith/config) and the small learning state in
// ~/.edith/learning: the daily reflection count and the review queue used in
// "suggest" mode.
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { readSavedConfig } from "../config.js";
import { LEARNING_MODES, readSetting } from "../settings-registry.js";
import { botKnowledge, withBotKnowledge } from "../bot-knowledge.js";
import { libraryStore } from "./library-store.js";
import { jsonObjectParser } from "../core/store.js";

export { LEARNING_MODES };
export const MAX_SUGGESTIONS = 50;

// LEARNING=auto|suggest|off, LEARNING_DAILY_LIMIT (reflections per day),
// LEARNING_SCHEDULED (also reflect on scheduled runs), LEARNING_MIN_TOOL_CALLS,
// LEARNING_NUDGE_EVERY (turns between memory nudges, 0 = never),
// LEARNING_CURATE_WEEKLY (run the curator weekly in the background).
// Defaults and ranges are in src/settings-registry.js.
export function readLearningConfig(config = readSavedConfig()) {
  return {
    mode: readSetting("LEARNING", config),
    dailyLimit: readSetting("LEARNING_DAILY_LIMIT", config),
    scheduled: readSetting("LEARNING_SCHEDULED", config),
    minToolCalls: readSetting("LEARNING_MIN_TOOL_CALLS", config),
    nudgeEvery: readSetting("LEARNING_NUDGE_EVERY", config),
    curateWeekly: readSetting("LEARNING_CURATE_WEEKLY", config),
  };
}

// Both files on the store layer (src/core/store.js), written as 6.4 reads
// them (compact JSON, same names). Desktop chats, terminal sessions and
// scheduled runs all change them, so every change is a read-change-write
// under the file's lock. A damaged file is set aside as
// <file>.unreadable-<time> and reported, never written over:
//   state.json        a record (today's count, the last curation): read as
//                     empty, so at worst a reflection or a curation runs again;
//   suggestions.json  the review queue, config-class: its last good copy
//                     (suggestions.json.bak) is put back.
const parseObject = jsonObjectParser("Not the learning state.");
function parseQueue(text) {
  const queue = JSON.parse(text);
  if (!Array.isArray(queue)) throw new Error("Not a suggestion queue.");
  return queue;
}
const compact = (value) => JSON.stringify(value);
function stateStore() {
  return libraryStore({ name: "learning-state", path: join(botKnowledge().learning, "state.json"),
    kind: "record", parse: parseObject, format: compact, empty: () => ({}) });
}
const queueStore = () => libraryStore({ name: "learning-suggestions", path: join(botKnowledge().learning, "suggestions.json"),
  parse: parseQueue, format: compact, empty: () => [] });

const today = () => new Date().toISOString().slice(0, 10);

// Counts one reflection against today's limit. Returns false (and counts
// nothing) when the limit is reached.
export function takeReflectionSlot(limit) {
  let taken = false;
  // Curation and pending suggestions belong to the bot. Retain one daily
  // model-call limit for the app, including its unattended work.
  withBotKnowledge(null, () => stateStore().update((state) => {
    const count = state.day === today() ? Number(state.reflections) || 0 : 0;
    if (count >= limit) return undefined;
    taken = true;
    return { ...state, day: today(), reflections: count + 1 };
  }));
  return taken;
}

// A state file that cannot be read now counts as no curation yet.
function readState() {
  try { return stateStore().read(); } catch { return {}; }
}

export function lastCurated() {
  const value = Date.parse(readState().lastCurate ?? "");
  return Number.isFinite(value) ? value : 0;
}

export function markCurated() {
  stateStore().update((state) => ({ ...state, lastCurate: new Date().toISOString() }));
}

// The next group to compare belongs to this bot, just like lastCurate.
export function curatorOffset() {
  const offset = readState().curatorOffset;
  return Number.isSafeInteger(offset) && offset >= 0 ? offset : 0;
}

export function setCuratorOffset(offset) {
  stateStore().update(state => ({ ...state, curatorOffset: offset }));
}

// The review queue. A missing file is an empty queue. One that cannot be
// read at all (held by another program) throws, so changing the queue never
// replaces the pending suggestions with an empty list.
export function listSuggestions() {
  let queue;
  try { queue = queueStore().read(); }
  catch (error) { throw new Error(`Could not read the learning suggestions (${error.code ?? "read failed"}); they were left unchanged.`, { cause: error }); }
  return queue.filter((item) => item && typeof item.id === "string");
}

function changeSuggestions(change) {
  let queue;
  try {
    queueStore().update((stored) => {
      queue = change(stored.filter((item) => item && typeof item.id === "string"));
      return queue;
    });
  } catch (error) {
    if (error.code !== "ESTORE") throw error;
    throw new Error("The learning suggestions file could not be read or set aside; it was left unchanged.", { cause: error });
  }
  return queue;
}

export function queueSuggestion(suggestion, { ifRoom = false } = {}) {
  const entry = { id: `s-${randomUUID().slice(0, 12)}`, createdAt: new Date().toISOString(), ...suggestion };
  const saved = changeSuggestions((queue) => {
    // A library-wide review can find more unused skills than fit. Do not
    // displace pending decisions or queue the same archive on every pass.
    if (ifRoom && (queue.length >= MAX_SUGGESTIONS || (entry.kind === "archive" && queue.some(item =>
      item.kind === "archive" && item.name === entry.name && item.expected?.revision === entry.expected?.revision &&
      item.lastUsed === entry.lastUsed)))) return undefined;
    return [...queue, entry].slice(-MAX_SUGGESTIONS);
  });
  return saved ? entry : null;
}

// A pending suggestion, left in the queue.
export function findSuggestion(id) {
  const found = listSuggestions().find((item) => item.id === id);
  if (!found) throw new Error("That suggestion is no longer pending.");
  return found;
}

// Removes a pending suggestion from the queue and returns it.
export function takeSuggestion(id) {
  let found = null;
  changeSuggestions((queue) => {
    found = queue.find((item) => item.id === id);
    if (!found) throw new Error("That suggestion is no longer pending.");
    return queue.filter((item) => item.id !== id);
  });
  return found;
}
