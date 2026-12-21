// The same local-time rules drive unattended runs and the task editor preview.
export const MIN_INTERVAL_MINUTES = 5;
export const MAX_INTERVAL_DAYS = 366;
export const MINUTES_PER_UNIT = Object.freeze({ m: 1, h: 60, d: 1440 });
export const MAX_PROMPT_CHARS = 8_000;
export const MAX_NAME_CHARS = 80;
const FIELD_RANGES = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];
const DAY_NAMES = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };
const MONTH_NAMES = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };

function parseValue(text, index) {
  if (text === "") throw new Error("Empty value in cron field.");
  const names = index === 4 ? DAY_NAMES : index === 3 ? MONTH_NAMES : null;
  const lower = text.toLowerCase();
  const value = names && Object.hasOwn(names, lower) ? names[lower] : /^\d+$/.test(text) ? Number(text) : NaN;
  const [min, max] = FIELD_RANGES[index];
  if (!Number.isInteger(value) || value < min || value > max) throw new Error(`"${text}" is out of range ${min}-${max}.`);
  return value;
}

function parseField(text, index) {
  const [min, max] = FIELD_RANGES[index];
  const values = new Set();
  for (const part of text.split(",")) {
    if (!part) throw new Error(`Empty list item in "${text}".`);
    const [range, stepText, extraStep] = part.split("/");
    if (extraStep !== undefined || (stepText !== undefined && !/^\d+$/.test(stepText))) throw new Error(`Invalid step in "${part}".`);
    const step = stepText === undefined ? 1 : Number(stepText);
    if (!Number.isInteger(step) || step < 1) throw new Error(`Invalid step in "${part}".`);
    if (range.indexOf("-") !== range.lastIndexOf("-")) throw new Error(`Invalid range "${range}".`);
    let [start, end] = range === "*" ? [min, max] : range.includes("-")
      ? range.split("-").map((value) => parseValue(value, index)) : [parseValue(range, index), undefined];
    if (end === undefined) end = stepText === undefined ? start : max;
    if (start > end) throw new Error(`Invalid range "${range}".`);
    for (let value = start; value <= end; value += step) values.add(index === 4 && value === 7 ? 0 : value);
  }
  return { values, any: text === "*" };
}

// The shortest time between two runs of a cron schedule, in minutes, as its
// minute and hour fields give it: between the closest two minutes it lists,
// and from its last minute to its first across the hour when it runs in two
// hours that follow each other (23 and 0 do, from one day to the next).
function cronShortestGap(minute, hour) {
  const minutes = [...minute.values].sort((a, b) => a - b);
  const gaps = minutes.slice(1).map((value, index) => value - minutes[index]);
  if ([...hour.values].some((value) => hour.values.has((value + 1) % 24))) gaps.push(60 - minutes.at(-1) + minutes[0]);
  return Math.min(...gaps);
}

export const INTERVAL = /^every (\d+) ?(m|min|minutes?|h|hours?|d|days?)$/i;
export const ONE_TIME = /^(?:at|once) (\d{4}-\d{2}-\d{2})[T ](\d{1,2}):(\d{2})$/i;

export function parseSchedule(text) {
  const spec = String(text ?? "").trim().replace(/\s+/g, " ");
  const every = INTERVAL.exec(spec);
  if (every) {
    const unit = every[2][0].toLowerCase();
    const minutes = Number(every[1]) * MINUTES_PER_UNIT[unit];
    if (minutes < MIN_INTERVAL_MINUTES) throw new Error(`Intervals must be at least ${MIN_INTERVAL_MINUTES} minutes.`);
    if (minutes > MAX_INTERVAL_DAYS * MINUTES_PER_UNIT.d) throw new Error(`Intervals must be at most ${MAX_INTERVAL_DAYS} days.`);
    return { kind: "interval", minutes, spec };
  }
  const once = ONE_TIME.exec(spec);
  if (once) {
    const [year, month, day] = once[1].split("-").map(Number);
    const hour = Number(once[2]), minute = Number(once[3]);
    const date = new Date(year, month - 1, day, hour, minute);
    // Date normalizes invalid dates and times skipped by a clock change.
    if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day ||
        date.getHours() !== hour || date.getMinutes() !== minute) throw new Error("Invalid date. Choose a date and time that exist on your local clock.");
    return { kind: "once", at: date.getTime(), spec };
  }
  const fields = spec.split(" ");
  if (fields.length !== 5) {
    throw new Error('Use a cron expression like "0 8 * * 1-5", "every 2h", or "at 2026-09-26 09:00".');
  }
  const [minute, hour, dayOfMonth, month, dayOfWeek] = fields.map(parseField);
  // The same floor as an interval's: each run is a whole unattended conversation.
  if (cronShortestGap(minute, hour) < MIN_INTERVAL_MINUTES) throw new Error(`A cron schedule must leave at least ${MIN_INTERVAL_MINUTES} minutes between runs.`);
  return { kind: "cron", minute, hour, dayOfMonth, month, dayOfWeek, spec };
}

// What a parsed schedule comes to, whatever its spelling. A cron field is
// the values it lists; for the fields where a wildcard means more than its
// values (the hour, and the two day fields, of which either may match once
// both are listed) the wildcard is part of it.
const CRON_FIELDS = ["minute", "hour", "dayOfMonth", "month", "dayOfWeek"];
const WILDCARD_COUNTS = new Set(["hour", "dayOfMonth", "dayOfWeek"]);

function scheduleMeaning(schedule) {
  if (schedule.kind === "interval") return `every ${schedule.minutes}`;
  if (schedule.kind === "once") return `at ${schedule.at}`;
  return CRON_FIELDS.map((field) => `${WILDCARD_COUNTS.has(field) && schedule[field].any ? "*" : ""}${[...schedule[field].values].sort((a, b) => a - b).join(",")}`).join(" ");
}

// Whether two schedule texts mean the same runs: "every 2 hours" and
// "every 2h", "00 08 * * 1-5" and "0 8 * * 1-5", "at ...T09:00" and
// "at ... 09:00". The editors send a schedule back in their own spelling,
// and that is not a change of schedule (#671). null: no schedule (a bot run
// on demand). A text that cannot be read only equals itself.
export function sameSchedule(spec, other) {
  if (spec === other) return true;
  try { return scheduleMeaning(parseSchedule(spec)) === scheduleMeaning(parseSchedule(other)); } catch { return false; }
}

function cronDayMatches(schedule, date) {
  const dom = schedule.dayOfMonth.values.has(date.getDate());
  const dow = schedule.dayOfWeek.values.has(date.getDay());
  // Standard cron: when both day fields are restricted, either may match.
  if (!schedule.dayOfMonth.any && !schedule.dayOfWeek.any) return dom || dow;
  return (schedule.dayOfMonth.any || dom) && (schedule.dayOfWeek.any || dow);
}

const wallMinutes = (date) => date.getHours() * 60 + date.getMinutes();

// True when a scheduled minute fell into a DST gap (a nonexistent local time)
// immediately before `date`. Such a slot fires at the first valid minute after.
function skippedSlotBefore(schedule, date) {
  const previous = new Date(date.getTime() - 60_000);
  const first = previous.getDate() === date.getDate() ? wallMinutes(previous) + 1 : 0;
  for (let minute = first; minute < wallMinutes(date); minute++) {
    if (schedule.hour.values.has(Math.floor(minute / 60)) && schedule.minute.values.has(minute % 60)) return true;
  }
  return false;
}

// On resume, intervals count from the previous start. Editing an active
// interval starts a new period. A cron keeps its minimum gap in both cases.
export function scheduleSlot(spec, now, lastRunAt, resuming = false) {
  const schedule = typeof spec === "string" ? parseSchedule(spec) : spec;
  const last = Date.parse(lastRunAt ?? "");
  const useLast = schedule.kind === "cron" || (resuming && schedule.kind === "interval");
  return nextRunAfter(schedule, now, useLast && Number.isFinite(last) ? last : null);
}

// Run now can start immediately and does not consume a future one-off.
// The automatic slot after it still observes the minimum spacing.
export function slotAfterStart(spec, started, manual = false) {
  const schedule = typeof spec === "string" ? parseSchedule(spec) : spec;
  return nextRunAfter(schedule, started, manual && schedule.kind === "once" ? null : started);
}

// The first run strictly after `after` (a timestamp), or null if none.
export function nextRunAfter(scheduleText, after = Date.now(), lastRun = null) {
  const schedule = typeof scheduleText === "string" ? parseSchedule(scheduleText) : scheduleText;
  if (schedule.kind === "once") return schedule.at > after && !lastRun ? schedule.at : null;
  if (schedule.kind === "interval") {
    const base = lastRun ?? after;
    return Math.max(base + schedule.minutes * 60_000, after + 60_000);
  }
  // A delayed catch-up or a skipped hour can bring nominally distant
  // slots together. Skip earlier minutes, but keep a qualifying minute
  // when the last poll was a few seconds late (e.g. 12:00:15 → 12:05:15).
  const earliest = Number.isFinite(lastRun) ? lastRun + MIN_INTERVAL_MINUTES * 60_000 : after;
  const searchFrom = Math.max(after, Math.floor(earliest / 60_000) * 60_000 - 1);
  const slot = nextCron(schedule, searchFrom);
  return slot === null ? null : Math.max(slot, earliest);
}

function nextCron(schedule, after) {
  // A wildcard hour runs in both passes of the hour a clock change repeats
  // (fall back), so its minutes are counted on the clock, 60 seconds apart.
  // Setting local fields there would land on the first pass only and lose
  // the second. Other schedules run once at their local time.
  const everyHour = schedule.hour.any;
  const date = everyHour ? new Date(Math.floor(after / 60_000) * 60_000 + 60_000) : new Date(after);
  if (!everyHour) { date.setSeconds(0, 0); date.setMinutes(date.getMinutes() + 1); }
  const limit = after + 4 * 366 * 86_400_000;
  // Setting local fields during the hour a clock change repeats picks its
  // first pass, which can lie before `after`. A slot is never in the past.
  const laterThan = (found) => (found > after ? found : nextCron(schedule, after + 60_000));
  while (date.getTime() < limit) {
    if (!schedule.month.values.has(date.getMonth() + 1)) {
      date.setMonth(date.getMonth() + 1, 1); date.setHours(0, 0, 0, 0); continue;
    }
    if (!cronDayMatches(schedule, date)) {
      date.setDate(date.getDate() + 1); date.setHours(0, 0, 0, 0); continue;
    }
    // A wildcard hour counts real minutes, so a gap holds no slot of its own.
    if (!everyHour && skippedSlotBefore(schedule, date)) return laterThan(date.getTime());
    if (!schedule.hour.values.has(date.getHours())) {
      date.setHours(date.getHours() + 1, 0, 0, 0); continue;
    }
    if (!schedule.minute.values.has(date.getMinutes())) {
      if (everyHour) date.setTime(date.getTime() + 60_000);
      else date.setMinutes(date.getMinutes() + 1, 0, 0);
      continue;
    }
    return laterThan(date.getTime());
  }
  return null;
}
