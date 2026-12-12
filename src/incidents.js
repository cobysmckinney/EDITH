// Automatic debug packs. Whenever something breaks (a failed request, a
// crashed tool, an uncaught exception), Wingman quietly saves a debug pack in
// ~/.edith/debug for later, instead of asking the user to produce one.
import { buildDebugPack, saveDebugPack } from "./debug.js";
import { recordDiagnostic } from "./diagnostics.js";
import { eventLogEnabled } from "./event-log.js";

const THROTTLE_MS = 60_000;
// At most this many packs a day (UTC, like the event log's files) from one
// process: a desktop that runs for days keeps saving them.
const MAX_PER_DAY = 25;
const lastSaved = new Map();
let saved = 0;
let savedDay = null;
let listener = () => {};

function underDailyCap() {
  const day = new Date().toISOString().slice(0, 10);
  if (day !== savedDay) { savedDay = day; saved = 0; }
  return saved < MAX_PER_DAY;
}

// The UI hears about saved packs through one optional, quiet callback.
export function onIncidentSaved(callback) {
  listener = typeof callback === "function" ? callback : () => {};
}

// Kinds are short identifiers ("request_failed", "tool_exception", ...).
// previousRun: what the launch record kept of a run that ended without a
// clean quit (previous_run_unclean; src/debug.js keeps only its facts).
// Returns the saved path, or null when throttled, disabled or failed.
// Never throws: reporting a failure must not cause another one.
export function reportIncident(kind, { error, phase, previousRun } = {}) {
  const safeKind = /^[a-z0-9_]{1,40}$/.test(kind) ? kind : "other";
  recordDiagnostic("incident", { kind: safeKind, phase, error });
  if (!eventLogEnabled() || !underDailyCap()) return null;
  const now = Date.now();
  if (now - (lastSaved.get(safeKind) ?? 0) < THROTTLE_MS) return null;
  lastSaved.set(safeKind, now);
  try {
    const path = saveDebugPack(buildDebugPack({ incident: { kind: safeKind, phase, error, previousRun } }));
    saved++;
    try { listener(path, safeKind); } catch {}
    return path;
  } catch (failure) {
    recordDiagnostic("incident_save_failed", { kind: safeKind, error: failure });
    return null;
  }
}

// Watches for crashes without changing how the process handles them: the
// monitor event runs before Node's default crash behavior.
let installed = false;
export function installCrashReporting(target = process) {
  if (installed) return;
  installed = true;
  target.on("uncaughtExceptionMonitor", (error, origin) => {
    reportIncident(origin === "unhandledRejection" ? "unhandled_rejection" : "uncaught_exception", { error, phase: "process" });
  });
  target.on("warning", (warning) => {
    if (warning?.name === "MaxListenersExceededWarning") recordDiagnostic("process_warning", { kind: "max_listeners", error: warning });
  });
}
