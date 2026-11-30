// Learning settings (from ~/.edith/config) and the small learning state in
// ~/.edith/learning: the daily reflection count and the review queue used in
// "suggest" mode.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { readSavedConfig } from "../config.js";
import { LEARNING_MODES, readSetting } from "../settings-registry.js";
import { LEARNING_DIR, atomicWrite } from "./skill-store.js";
import { withStoreLock } from "../store-file.js";

export { LEARNING_MODES };
const STATE_PATH = join(LEARNING_DIR, "state.json");
const QUEUE_PATH = join(LEARNING_DIR, "suggestions.json");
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

function readJson(path, fallback) {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return fallback; }
}

function readState() {
  const state = readJson(STATE_PATH, {});
  return state && typeof state === "object" && !Array.isArray(state) ? state : {};
}

const today = () => new Date().toISOString().slice(0, 10);

// Counts one reflection against today's limit. Returns false (and counts
// nothing) when the limit is reached.
export function takeReflectionSlot(limit) {
  const state = readState();
  const count = state.day === today() ? Number(state.reflections) || 0 : 0;
  if (count >= limit) return false;
  atomicWrite(STATE_PATH, JSON.stringify({ ...state, day: today(), reflections: count + 1 }));
  return true;
}

export function lastCurated() {
  const value = Date.parse(readState().lastCurate ?? "");
  return Number.isFinite(value) ? value : 0;
}

export function markCurated() {
  atomicWrite(STATE_PATH, JSON.stringify({ ...readState(), lastCurate: new Date().toISOString() }));
}

// The review queue. A missing file is an empty queue; one that cannot be
// read or parsed throws, so changing the queue never replaces the pending
// suggestions with an empty list.
export function listSuggestions() {
  let text;
  try { text = readFileSync(QUEUE_PATH, "utf8"); }
  catch (error) {
    if (error.code === "ENOENT") return [];
    throw new Error(`Could not read the learning suggestions (${error.code ?? "read failed"}); they were left unchanged.`, { cause: error });
  }
  let queue;
  try { queue = JSON.parse(text); }
  catch (error) { throw new Error(`The learning suggestions file ${QUEUE_PATH} is not valid JSON; it was left unchanged.`, { cause: error }); }
  if (!Array.isArray(queue)) throw new Error(`The learning suggestions file ${QUEUE_PATH} has an unexpected format; it was left unchanged.`);
  return queue.filter((item) => item && typeof item.id === "string");
}

// Desktop chats, terminal sessions and scheduled runs all queue suggestions,
// so every change to the queue is a read-change-write under its lock.
function changeSuggestions(change) {
  return withStoreLock(QUEUE_PATH, () => {
    const queue = change(listSuggestions());
    atomicWrite(QUEUE_PATH, JSON.stringify(queue));
    return queue;
  });
}

export function queueSuggestion(suggestion) {
  const entry = { id: `s-${randomUUID().slice(0, 12)}`, createdAt: new Date().toISOString(), ...suggestion };
  changeSuggestions((queue) => [...queue, entry].slice(-MAX_SUGGESTIONS));
  return entry;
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
