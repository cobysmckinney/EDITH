// The words a task, a scheduled run or a bot's run ends with, and what each
// one means. Pure: the renderer imports it too, so every page colours an
// outcome the same way. Add a new outcome here, nowhere else.
//
// tone: good (it went as planned), warn (it ended, but something is left
// or unchecked), bad (it failed or did not end properly) or stopped (the
// user stopped it). completed: the task ran to its end, even if only part
// of it was done (the learning loop counts these as finished work).

const OUTCOMES = Object.freeze({
  Finished: { tone: "good", completed: true },
  Verified: { tone: "good", completed: true },
  Partial: { tone: "warn", completed: true },
  // Written by earlier versions; no run ends with it now.
  "Needs verification": { tone: "warn", completed: false },
  Paused: { tone: "warn", completed: false },
  Stopped: { tone: "stopped", completed: false },
  "Needs attention": { tone: "bad", completed: false },
  Blocked: { tone: "bad", completed: false },
  Unknown: { tone: "bad", completed: false },
  Failed: { tone: "bad", completed: false },
  Interrupted: { tone: "bad", completed: false },
  "Timed out": { tone: "bad", completed: false },
  Crashed: { tone: "bad", completed: false },
  "Failed to start": { tone: "bad", completed: false },
  Missing: { tone: "bad", completed: false },
  Removed: { tone: "bad", completed: false },
});

export const OUTCOME_NAMES = Object.freeze(Object.keys(OUTCOMES));

const entry = (outcome) => (typeof outcome === "string" && Object.hasOwn(OUTCOMES, outcome) ? OUTCOMES[outcome] : null);

// good, warn, bad or stopped. A word this table does not know is bad: it
// cannot be shown as a success.
export function outcomeTone(outcome) {
  return entry(outcome)?.tone ?? "bad";
}

// The run went as planned (Finished or Verified).
export function isSuccess(outcome) {
  return outcomeTone(outcome) === "good";
}

// The outcome of a run that went as planned but left part of the task
// undone (a helper's report was not complete, the task's record was full):
// Partial. Any other outcome is kept.
export function partialOutcome(outcome) {
  return isSuccess(outcome) ? "Partial" : outcome;
}

// The run failed or did not end properly.
export function isFailure(outcome) {
  return outcomeTone(outcome) === "bad";
}

// The task ran to its end, even if only part of it was done.
export function isCompleted(outcome) {
  return entry(outcome)?.completed === true;
}
