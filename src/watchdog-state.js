// What the watchdog (src/watchdog.js) knows, kept apart so the tool
// dispatcher and debug packs can reach it without importing the watchdog:
// the names of the tools running now, and this process's recent stalls.
// Names and numbers only: never a tool's arguments or results.

const inFlight = new Map();
let nextCall = 0;

// Marks a tool call as running; returns the function that ends the mark.
export function toolStarted(name) {
  const call = ++nextCall;
  inFlight.set(call, typeof name === "string" ? name : "");
  return () => { inFlight.delete(call); };
}

// The newest tool still running (its name only) and how many run.
export function toolsInFlight() {
  return { tool: [...inFlight.values()].at(-1) ?? null, count: inFlight.size };
}

const DAY_MS = 24 * 3_600_000;
const MAX_KEPT_STALLS = 500;
const stalls = [];
let stallsSinceStart = 0;
let watched = false;

// The watchdog runs in this process (the terminal interface has none).
export function setWatched(value) { watched = Boolean(value); }

export function noteStall(durationMs, at = Date.now()) {
  stallsSinceStart++;
  stalls.push({ at, duration_ms: durationMs });
  if (stalls.length > MAX_KEPT_STALLS) stalls.shift();
}

// For debug packs: stalls of this process in the last 24 hours (at most the
// newest MAX_KEPT_STALLS), the longest of them, and all since it started.
export function stallSummary(now = Date.now()) {
  while (stalls.length && now - stalls[0].at > DAY_MS) stalls.shift();
  return {
    watched,
    last_24h: stalls.length,
    longest_ms: stalls.reduce((longest, stall) => Math.max(longest, stall.duration_ms), 0),
    since_start: stallsSinceStart,
  };
}
