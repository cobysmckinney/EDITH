// The times a schedule will run, worked out on this computer's clock before
// it is saved: the task editor's preview. Pure, with no side effects and no
// model: the same rules as the scheduler (nextRunAfter, src/schedule-spec.js),
// so the preview is what the scheduler will do. The renderer bundles it.
import { parseSchedule, nextRunAfter, slotAfterStart } from "./schedule-spec.js";

// How long a due run that needs the model waits for the network before it
// starts anyway and reports what failed (#777). The scheduler's wait
// (NETWORK_WAIT_MS, src/scheduler.js) and the preview's wording use this.
export const NETWORK_WAIT_MINUTES = 15;

// How many upcoming times the editor shows.
export const PREVIEW_RUNS = 3;

const HOUR_MS = 3_600_000;
const offsetAt = (time) => new Date(time).getTimezoneOffset();
const wallClock = (time) => { const date = new Date(time); return date.getHours() * 60 + date.getMinutes(); };

// What a clock change does to the run at `at`, after the run (or now) at
// `previous`, or null when none applies:
// - "skipped": the chosen local time does not exist that day (clocks went
//   forward), so the run is at the first minute after it;
// - "repeated": the local time happens twice (clocks go back) and the run is
//   at its first pass only;
// - "shifted": an interval crosses a clock change; it counts real time, so
//   its local time moves;
// - "changed": the clock changes before this run, which keeps its local time.
export function clockChangeAt(schedule, at, previous) {
  const date = new Date(at);
  if (schedule.kind === "cron" && !schedule.hour.any &&
      (!schedule.hour.values.has(date.getHours()) || !schedule.minute.values.has(date.getMinutes()))) return "skipped";
  const fixedHour = schedule.kind === "once" || (schedule.kind === "cron" && !schedule.hour.any);
  if (fixedHour && wallClock(at + HOUR_MS) === wallClock(at) && offsetAt(at + HOUR_MS) !== offsetAt(at)) return "repeated";
  if (offsetAt(previous) === offsetAt(at)) return null;
  return schedule.kind === "interval" ? "shifted" : "changed";
}

// The next `count` runs of a schedule text after `now`: [{ at, clock }],
// where clock is clockChangeAt's answer. first: the slot the task already
// has (an edit that keeps its schedule keeps its slot). A missed slot is
// still due, but the scheduler catches up only once and counts the next
// time from the actual start (markStarted). Assume it can start now.
// Throws when the text is not a schedule (parseSchedule's message).
export function upcomingRuns(spec, { now = Date.now(), count = PREVIEW_RUNS, first = null, manual = false } = {}) {
  const schedule = typeof spec === "string" ? parseSchedule(spec) : spec;
  const runs = [];
  let previous = now;
  let at = Number.isFinite(first) ? first : nextRunAfter(schedule, now);
  while (Number.isFinite(at) && runs.length < count) {
    const queued = manual && !runs.length;
    runs.push({ at, clock: at < now || queued ? null : clockChangeAt(schedule, at, previous) });
    previous = Math.max(now, at);
    at = slotAfterStart(schedule, previous, queued);
  }
  return runs;
}
