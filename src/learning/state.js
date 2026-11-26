// Learning settings (from ~/.edith/config) and the small learning state in
// ~/.edith/learning: the daily reflection count and the review queue used in
// "suggest" mode.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { readSavedConfig } from "../config.js";
import { LEARNING_DIR, atomicWrite } from "./skill-store.js";

export const LEARNING_MODES = ["auto", "suggest", "off"];
const STATE_PATH = join(LEARNING_DIR, "state.json");
const QUEUE_PATH = join(LEARNING_DIR, "suggestions.json");
export const MAX_SUGGESTIONS = 50;

function integer(value, fallback, min, max) {
  const number = Number(String(value ?? "").trim());
  return value !== undefined && value !== "" && Number.isInteger(number) && number >= min && number <= max ? number : fallback;
}
const flag = (value, fallback) => (value === undefined || value === "" ? fallback : /^(?:1|true|yes|on)$/i.test(String(value).trim()));

// LEARNING=auto|suggest|off, LEARNING_DAILY_LIMIT (reflections per day),
// LEARNING_SCHEDULED (also reflect on scheduled runs), LEARNING_MIN_TOOL_CALLS,
// LEARNING_NUDGE_EVERY (turns between memory nudges, 0 = never),
// LEARNING_CURATE_WEEKLY (run the curator weekly in the background).
export function readLearningConfig(config = readSavedConfig()) {
  const mode = String(config.LEARNING ?? "").trim().toLowerCase();
  return {
    mode: LEARNING_MODES.includes(mode) ? mode : "auto",
    dailyLimit: integer(config.LEARNING_DAILY_LIMIT, 20, 0, 500),
    scheduled: flag(config.LEARNING_SCHEDULED, false),
    minToolCalls: integer(config.LEARNING_MIN_TOOL_CALLS, 5, 1, 100),
    nudgeEvery: integer(config.LEARNING_NUDGE_EVERY, 8, 0, 1000),
    curateWeekly: flag(config.LEARNING_CURATE_WEEKLY, false),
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

export function listSuggestions() {
  const queue = readJson(QUEUE_PATH, []);
  return Array.isArray(queue) ? queue.filter((item) => item && typeof item.id === "string") : [];
}

export function queueSuggestion(suggestion) {
  const entry = { id: `s-${randomUUID().slice(0, 12)}`, createdAt: new Date().toISOString(), ...suggestion };
  const queue = [...listSuggestions(), entry].slice(-MAX_SUGGESTIONS);
  atomicWrite(QUEUE_PATH, JSON.stringify(queue));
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
  const found = findSuggestion(id);
  atomicWrite(QUEUE_PATH, JSON.stringify(listSuggestions().filter((item) => item.id !== id)));
  return found;
}
