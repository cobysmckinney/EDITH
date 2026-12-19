// Scheduled tasks: the job store (~/.edith/schedule.json), schedule parsing
// and the model-facing tools. Running jobs lives in scheduler.js.
//
// Schedules, all in local time:
//   "0 8 * * 1-5"          cron: minute hour day-of-month month day-of-week
//   "every 30m" / "every 2h" / "every 1d"
//   "at 2026-09-26 09:00"  once
import { randomUUID } from "node:crypto";
import { workspaceDirectory } from "./workspace.js";
import { withComputer } from "./bot-computer.js";
import { SCHEDULE_PATH } from "./constants.js";
import { machinePolicy, SCHEDULE_BLOCKED } from "./machine-policy.js";
import { defineStore, formatJson } from "./core/store.js";
import { isBotJob, isBotId, scheduledEntries, storedProfiles } from "./bot-tasks.js";
export { isBotJob } from "./bot-tasks.js";
import { oneLine } from "./plain-text.js";
import { JOB_APPROVAL_MODES, UNATTENDED_MODE_NOTES, modeName } from "./approval-wording.js";

const MAX_JOBS = 100;
const MAX_BOTS = 40;
const MIN_INTERVAL_MINUTES = 5;
const MAX_INTERVAL_DAYS = 366;
const MAX_PROMPT_CHARS = 8_000;
const MAX_NAME_CHARS = 80;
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

export function parseSchedule(text) {
  const spec = String(text ?? "").trim().replace(/\s+/g, " ");
  const every = /^every (\d+) ?(m|min|minutes?|h|hours?|d|days?)$/i.exec(spec);
  if (every) {
    const unit = every[2][0].toLowerCase();
    const minutes = Number(every[1]) * (unit === "m" ? 1 : unit === "h" ? 60 : 1440);
    if (minutes < MIN_INTERVAL_MINUTES) throw new Error(`Intervals must be at least ${MIN_INTERVAL_MINUTES} minutes.`);
    if (minutes > MAX_INTERVAL_DAYS * 1440) throw new Error(`Intervals must be at most ${MAX_INTERVAL_DAYS} days.`);
    return { kind: "interval", minutes, spec };
  }
  const once = /^(?:at|once) (\d{4}-\d{2}-\d{2})[T ](\d{1,2}):(\d{2})$/i.exec(spec);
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

// The first run strictly after `after` (a timestamp), or null if none.
export function nextRunAfter(scheduleText, after = Date.now(), lastRun = null) {
  const schedule = typeof scheduleText === "string" ? parseSchedule(scheduleText) : scheduleText;
  if (schedule.kind === "once") return schedule.at > after && !lastRun ? schedule.at : null;
  if (schedule.kind === "interval") {
    const base = lastRun ?? after;
    return Math.max(base + schedule.minutes * 60_000, after + 60_000);
  }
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
  const laterThan = (found) => (found > after ? found : nextRunAfter(schedule, after + 60_000, lastRun));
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

// The job store, on the store layer (src/core/store.js): a damaged
// schedule.json is set aside as schedule.json.unreadable-<time> and the jobs
// run from its last good copy, schedule.json.bak, so scheduling never stops
// until the user fixes JSON by hand. Without a good copy the damaged file is
// still kept and the list starts empty. Top-level fields this release does
// not know are kept; the file stays { jobs: [...] }, as 6.4 reads it.
function parseScheduleFile(text) {
  const data = JSON.parse(text);
  if (!data || typeof data !== "object" || Array.isArray(data) || !Array.isArray(data.jobs)) throw new Error("Not a scheduled tasks file.");
  return { ...data, jobs: scheduledEntries(data.jobs) };
}

const formatSchedule = data => formatJson({ ...data, jobs: storedProfiles(data.jobs) });

const identifiedJob = (job) => job && typeof job.id === "string";

const scheduleStores = new Map();
function scheduleStore(path) {
  let store = scheduleStores.get(path);
  if (!store) {
    store = defineStore({ name: "schedule", path, parse: parseScheduleFile, format: formatSchedule, empty: () => ({ jobs: [] }) });
    scheduleStores.set(path, store);
  }
  return store;
}

// Reads the store's value. A missing file means no jobs; a damaged one is
// dealt with by the store layer. A file that cannot be read at all (held by
// antivirus) throws, so a read-modify-write never replaces the stored jobs
// with an empty list.
export function readJobs(path = SCHEDULE_PATH) {
  try { return scheduleStore(path).read().jobs.filter(identifiedJob); }
  catch (error) { throw new Error(`Could not read scheduled tasks (${error.code ?? "read failed"}); they were left unchanged.`, { cause: error }); }
}

// Before discarding a saved run or detaching a bot, require positive
// evidence that its job is gone. A fallback or partial list cannot give it.
export function intactJobs(path = SCHEDULE_PATH) {
  try {
    const { value, intact } = scheduleStore(path).check();
    if (intact && value.jobs.every(identifiedJob)) return value.jobs;
  } catch { /* keep the binding until the schedule can be read */ }
  return null;
}

export function jobIdsForPruning(path = SCHEDULE_PATH) {
  const jobs = intactJobs(path);
  return jobs && new Set(jobs.map(job => job.id));
}

// Read-modify-write in one step; `change` returns the new job list. The
// scheduler, the desktop and terminal sessions all change the store, so the
// step holds the store's lock: a change made meanwhile by another process is
// never written over. `change` must be synchronous and not update jobs itself.
// A change that keeps every job as it was writes nothing.
export function updateJobs(change, path = SCHEDULE_PATH) {
  const result = {};
  try { scheduleStore(path).update(jobsChange(change, result)); }
  catch (error) { throw scheduleWriteError(error); }
  return result.jobs;
}

// updateJobs for the desktop's main process: waiting for the lock a run or
// the scheduler holds never holds up the window (#915).
export async function updateJobsAsync(change, path = SCHEDULE_PATH) {
  const result = {};
  try { await scheduleStore(path).updateAsync(jobsChange(change, result)); }
  catch (error) { throw scheduleWriteError(error); }
  return result.jobs;
}

// The store change for updateJobs; result.jobs gets the new list.
function jobsChange(change, result) {
  return (stored) => {
    const jobs = stored.jobs.filter(identifiedJob);
    result.jobs = change(jobs);
    return sameJobs(jobs, result.jobs) ? undefined : { ...stored, jobs: result.jobs };
  };
}

// A damaged file that could not be set aside is never written over.
function scheduleWriteError(error) {
  return error.code === "ESTORE" ? new Error("The scheduled tasks file could not be read or set aside; it was left unchanged.", { cause: error }) : error;
}

// The writers below come in two forms: the plain one for the scheduler, the
// terminal and tools, and *Async for the desktop's main process (#915). Each
// builds a plan, { change, result }: change is updateJobs's, and result()
// gives what the writer returns once the change ran, or throws when the job
// was not there.
function writeJobs(plan, path) {
  updateJobs(plan.change, path);
  return plan.result();
}

async function writeJobsAsync(plan, path) {
  await updateJobsAsync(plan.change, path);
  return plan.result();
}

// result() for a change that sets `found.job`: the job, or "No scheduled task".
const foundJob = (found, id) => () => {
  if (!found.job) throw new Error(`No scheduled task with id ${id}.`);
  return found.job;
};

// What the Schedule and Bots pages say about a damaged schedule.json: the
// newest damaged copy that was set aside, { kept, at }, or null when there
// is none. The jobs then run from the last good copy (or start empty).
export function scheduleFileNotice(path = SCHEDULE_PATH) {
  const newest = scheduleStore(path).keptCopies().at(-1);
  return newest ? { kept: newest.name, at: newest.at } : null;
}

const sameJobs = (before, after) => before.length === after.length && before.every((job, index) => job === after[index]);

// A job's name as stored: one line of at most MAX_NAME_CHARS. Throws
// emptyMessage when nothing is left. Scheduled tasks and bots (updateBot,
// src/bots.js) both name their jobs through this.
export function checkJobName(value, emptyMessage = "name is required.") {
  const name = typeof value === "string" ? oneLine(value, MAX_NAME_CHARS) : "";
  if (!name) throw new Error(emptyMessage);
  return name;
}

// A job's instruction as stored, trimmed: 1 to max characters before
// trimming. field names it in the error ("prompt", or a bot's "mission").
export function checkJobPrompt(value, { field = "prompt", max = MAX_PROMPT_CHARS } = {}) {
  if (typeof value !== "string" || !value.trim() || value.length > max) throw new Error(`${field} must be 1-${max} characters.`);
  return value.trim();
}

// A job Wingman carries out with a model (a scheduled task or a bot) may
// carry approval_mode, the mode its unattended runs work in: "auto" (Works on
// its own) or "ask" (Asks first: what would ask is refused, nobody being
// there). A job without it, one saved before the field existed, works on its
// own (jobRunMode), as such jobs ran under the default settings; nothing is
// written to it. 6.4 keeps fields of a job it does not know (each of its
// writers copies the job), so a job it edits keeps its mode. Direct jobs run
// no model and never carry one.
export function checkJobApprovalMode(value) {
  if (!JOB_APPROVAL_MODES.includes(value)) throw new Error(`approval mode must be ${JOB_APPROVAL_MODES.join(" or ")}.`);
  return value;
}

// The job's own mode, or null when it has none (saved before 27.1).
export const jobApprovalMode = (job) => (!isDirectKind(job?.kind) && JOB_APPROVAL_MODES.includes(job?.approval_mode) ? job.approval_mode : null);

// The mode the job's unattended runs work in: its own, else Works on its own
// (owner decision, #825 round 5: older jobs keep it, whatever CONFIRM_TOOLS
// says). null for a direct job, which runs no model.
export const jobRunMode = (job) => (isDirectKind(job?.kind) ? null : jobApprovalMode(job) ?? "auto");

// The mode a job created from a chat gets: the chat's own. Plans first, or
// a mode that cannot be told, is Asks first: a job never works more freely
// than the chat that made it.
export const jobModeFromChat = (chatMode) => (chatMode === "auto" ? "auto" : "ask");

// What the approval for a new job from a chat (schedule_task, bot_create)
// shows: its name, when it runs, the mode its runs will work in (the chat's,
// jobModeFromChat) and its instruction. The user's view only; the model
// never reads it. A definition's approvalDetail (src/agent/tool-dispatch.js).
export function newJobApproval({ name, schedule, instruction }, context = {}) {
  const mode = jobModeFromChat(context.approvalMode?.());
  const when = typeof schedule === "string" && schedule.trim() ? oneLine(schedule, 120) : "only when it is run";
  return { approval_text: [`Name: ${oneLine(String(name ?? ""), MAX_NAME_CHARS)}`, `When: ${when}`,
    `Unattended runs: ${modeName(mode)}. ${UNATTENDED_MODE_NOTES[mode]}`, "", String(instruction ?? "").slice(0, MAX_PROMPT_CHARS)].join("\n") };
}

// kind "bot" jobs are persistent task bots (src/bots.js): `prompt` is the
// bot's mission, and their schedule is optional (null: runs on demand).
// Any other kind is a direct job kind a feature declares (jobKinds in
// src/features/index.js): the scheduler runs it with no model. Its options,
// validated by that feature, are passed and stored under the kind's own name
// (fields[kind]), and `prompt` describes them.
function createJob(fields, now = Date.now()) {
  const { name, schedule, prompt, workspace = workspaceDirectory(), kind, approvalMode } = fields;
  const title = checkJobName(name);
  const instruction = checkJobPrompt(prompt);
  if (kind !== undefined && (typeof kind !== "string" || !JOB_KIND.test(kind) || JOB_FIELDS.has(kind))) throw new Error(`Unknown job kind ${kind}.`);
  const options = isDirectKind(kind) ? fields[kind] : undefined;
  if (isDirectKind(kind) && (!options || typeof options !== "object" || Array.isArray(options))) throw new Error(`Jobs of kind ${kind} need their options.`);
  if (isDirectKind(kind) && approvalMode !== undefined) throw new Error(`Jobs of kind ${kind} run without a model and have no approval mode.`);
  const mode = approvalMode === undefined ? undefined : checkJobApprovalMode(approvalMode);
  const parsed = kind === "bot" && isOnDemand(schedule) ? null : parseSchedule(schedule);
  const next = parsed ? nextRunAfter(parsed, now) : null;
  if (parsed && !next) throw new Error("That schedule never runs in the future.");
  return {
    id: randomUUID().slice(0, 8), name: title, ...(kind ? { kind } : {}), ...(options ? { [kind]: options } : {}),
    schedule: parsed ? parsed.spec : null, prompt: instruction, workspace, ...(mode ? { approval_mode: mode } : {}),
    // Desktop control is gone (27.1); the field stays false so 6.4 reads the job as it wrote them.
    allow_computer: false, enabled: true, created_at: new Date(now).toISOString(),
    next_run_at: next ? new Date(next).toISOString() : null, last_run_at: null, last_status: null, runs: 0,
  };
}

// A job kind: "bot", or the id of a feature's direct job kind. Its options
// are stored under its name, so it is never one of a job's own fields.
const JOB_KIND = /^[a-z][a-z0-9-]{0,31}$/;
const JOB_FIELDS = new Set(["id", "name", "kind", "schedule", "prompt", "workspace", "enabled", "runs"]);
const isDirectKind = (kind) => kind !== undefined && kind !== "bot";

// No schedule: a bot that runs only when asked.
export function isOnDemand(schedule) {
  if (schedule === undefined || schedule === null) return true;
  return typeof schedule === "string" && ["", "manual", "on demand", "on-demand"].includes(schedule.trim().toLowerCase());
}

// Creating a profile and promoting a task must check the same limit under
// the schedule lock, including when two windows save at once.
function checkBotLimit(jobs, max = MAX_BOTS) {
  if (jobs.filter(isBotJob).length >= max) throw new Error(`At most ${max} bots.`);
}

function addJobPlan(fields) {
  const job = createJob(fields);
  return {
    change: (jobs) => {
      if (jobs.length >= MAX_JOBS) throw new Error(`At most ${MAX_JOBS} scheduled tasks.`);
      if (jobs.some(item => item.id === job.id)) throw new Error("Could not assign a unique task id. Try again.");
      if (isBotJob(job)) {
        checkBotLimit(jobs);
        if (fields.computer !== undefined) Object.assign(job, withComputer(job, fields.computer));
      }
      if (fields.botId != null) {
        const owner = jobs.find(item => isBotJob(item) && item.id === fields.botId);
        if (!owner || !isBotId(owner.id) || job.kind !== undefined) throw new Error("Choose an existing bot for this task.");
        job.ownerBotId = owner.id;
        job.workspace = owner.workspace;
      }
      return [...jobs, job];
    },
    result: () => job,
  };
}

export function addJob(fields, path = SCHEDULE_PATH) {
  return writeJobs(addJobPlan(fields), path);
}

export async function addJobAsync(fields, path = SCHEDULE_PATH) {
  return writeJobsAsync(addJobPlan(fields), path);
}

export function findJob(id, path = SCHEDULE_PATH) {
  return readJobs(path).find((job) => job.id === id) ?? null;
}

function removeJobPlan(id) {
  const found = { job: null };
  // Remove the profile and its tasks atomically. The scheduler then stops
  // their processes and clears their run records, just as for one task.
  const change = jobs => {
    const removed = jobs.find(job => job.id === id);
    if (!removed) return jobs;
    const tasks = isBotJob(removed) ? jobs.filter(job => job.ownerBotId === id) : [];
    found.job = tasks.length ? { ...removed, removedTasks: tasks } : removed;
    return jobs.filter(job => job !== removed && !tasks.includes(job));
  };
  return { change, result: foundJob(found, id) };
}

export function removeJob(id, path = SCHEDULE_PATH) {
  return writeJobs(removeJobPlan(id), path);
}

export async function removeJobAsync(id, path = SCHEDULE_PATH) {
  return writeJobsAsync(removeJobPlan(id), path);
}

// Whether the job is off because its one-off run is behind it: the scheduler
// turned it off as that run started (markStarted in src/scheduler.js). A task
// the user paused may have an earlier Run now or a run of a previous schedule.
function oneOffRan(job, now) {
  if (job.enabled || !job.last_run_at) return false;
  try {
    const schedule = parseSchedule(job.schedule);
    // The local time zone may have changed since the last run.
    return schedule.kind === "once" && schedule.at <= now;
  } catch { return false; }
}

// Changes a scheduled task in place: its id, run count and run history stay.
// changes: { name?, schedule?, prompt?, approvalMode? }, checked as on
// creation; approvalMode comes from the Bots page only, never from a tool. A
// direct job kind takes only name and schedule (what it runs is its
// options). Only a real schedule change moves the next run, so renaming a
// task does not push it out and a queued Run now survives; the same schedule
// spelled another way is not a change, and stays as it was written
// (sameSchedule). Bots are changed through updateBot (src/bots.js).
export function updateJob(id, changes = {}, path = SCHEDULE_PATH, now = Date.now()) {
  return writeJobs(updateJobPlan(id, changes, now), path);
}

export async function updateJobAsync(id, changes = {}, path = SCHEDULE_PATH, now = Date.now()) {
  return writeJobsAsync(updateJobPlan(id, changes, now), path);
}

function updateJobPlan(id, changes, now) {
  const found = { job: null };
  const change = (jobs) => jobs.map((job) => {
    if (job.id !== id) return job;
    if (isBotJob(job)) throw new Error(`${id} is a bot; change it with bot_update.`);
    const next = { ...job };
    if (changes.name !== undefined) next.name = checkJobName(changes.name);
    if (changes.prompt !== undefined && !isDirectKind(job.kind)) next.prompt = checkJobPrompt(changes.prompt);
    if (changes.approvalMode !== undefined && !isDirectKind(job.kind)) next.approval_mode = checkJobApprovalMode(changes.approvalMode);
    if (changes.schedule !== undefined) {
      const parsed = parseSchedule(changes.schedule);
      if (!sameSchedule(parsed.spec, job.schedule)) {
        const slot = nextRunAfter(parsed, now);
        if (!slot) throw new Error("That schedule never runs in the future.");
        next.schedule = parsed.spec;
        // A one-off that has had its run was turned off by the scheduler, not
        // paused by the user: a new schedule puts it back on (#675).
        if (oneOffRan(job, now)) next.enabled = true;
        // A queued run (Run now) is kept; otherwise the next run follows the
        // new schedule. A paused task stays paused.
        if (!isRunNow(job)) next.next_run_at = next.enabled ? new Date(slot).toISOString() : null;
      }
    }
    found.job = next;
    return next;
  });
  return { change, result: foundJob(found, id) };
}

// Turns a scheduled task into a bot (src/bots.js): the same job record with
// kind "bot", so its id, run count, run records and saved runs carry over.
// Direct jobs run without a model and cannot become bots.
export function convertJobToBot(id, { maxBots = MAX_BOTS } = {}, path = SCHEDULE_PATH) {
  return writeJobs(convertJobPlan(id, maxBots), path);
}

export async function convertJobToBotAsync(id, { maxBots = MAX_BOTS } = {}, path = SCHEDULE_PATH) {
  return writeJobsAsync(convertJobPlan(id, maxBots), path);
}

function convertJobPlan(id, maxBots) {
  const found = { job: null };
  const change = (jobs) => {
    checkBotLimit(jobs, maxBots);
    return jobs.map((job) => {
      if (job.id !== id) return job;
      if (isBotJob(job)) throw new Error(`${job.name} is already a bot.`);
      if (job.ownerBotId) throw new Error("This task already belongs to a bot.");
      if (job.kind !== undefined) throw new Error("Only a task Wingman carries out with a model can become a bot; this one runs checks directly.");
      if (job.last_status === "running") throw new Error(`${job.name} is running; make it a bot once the run has finished.`);
      found.job = { ...job, kind: "bot" };
      return found.job;
    });
  };
  return { change, result: foundJob(found, id) };
}

// The slot a job waits for when it is turned on at `now`, or null for an
// on-demand bot. An interval keeps counting from the last run. A one-off
// whose time is still ahead runs at it whatever ran before: that run was an
// earlier schedule's (the job was given this time since) or a Run now.
export function resumeSlot(job, now = Date.now()) {
  if (!job.schedule) return null;
  const schedule = parseSchedule(job.schedule);
  if (schedule.kind === "once" && schedule.at <= now) {
    throw new Error("That time has passed. Choose a new time or use Run now.");
  }
  const lastRun = schedule.kind !== "once" && job.last_run_at ? Date.parse(job.last_run_at) : null;
  return nextRunAfter(schedule, now, lastRun);
}

export function setJobEnabled(id, enabled, path = SCHEDULE_PATH, now = Date.now()) {
  return writeJobs(enabledPlan(id, enabled, now), path);
}

export async function setJobEnabledAsync(id, enabled, path = SCHEDULE_PATH, now = Date.now()) {
  return writeJobsAsync(enabledPlan(id, enabled, now), path);
}

function enabledPlan(id, enabled, now) {
  const found = { job: null };
  const change = (jobs) => jobs.map((job) => {
    if (job.id !== id) return job;
    const { pause_after_run: _queuedRun, ...rest } = job;
    // A second Resume must not postpone a due slot or cancel Run now.
    // If this was a single run of a paused task, leave it on afterwards.
    if (enabled && job.enabled && job.next_run_at) {
      found.job = job.pause_after_run ? rest : job;
      return found.job;
    }
    const next = enabled ? resumeSlot(job, now) : null;
    found.job = { ...rest, enabled, next_run_at: next ? new Date(next).toISOString() : null };
    return found.job;
  });
  return { change, result: foundJob(found, id) };
}

// Run now: queues one run, which the scheduler starts on its next check. The
// scheduler only starts enabled jobs, so a paused job is enabled for this one
// run and marked to pause again as it starts (markStarted in scheduler.js);
// it does not go back on its schedule. run_now_at names the slot the user
// asked for: the user is watching, so that run does not wait for the network
// (#777) and fails at once with the usual error instead. It counts only for
// that slot, so a copy an earlier release kept on the job means nothing.
export function queueJobRun(id, path = SCHEDULE_PATH, now = Date.now()) {
  return writeJobs(queueRunPlan(id, now), path);
}

export async function queueJobRunAsync(id, path = SCHEDULE_PATH, now = Date.now()) {
  return writeJobsAsync(queueRunPlan(id, now), path);
}

function queueRunPlan(id, now) {
  if (machinePolicy().disableScheduledRuns) throw new Error(SCHEDULE_BLOCKED);
  const found = { job: null };
  const change = (jobs) => jobs.map((job) => {
    if (job.id !== id) return job;
    // Check under the schedule lock. The task may have started since the
    // desktop showed its Run now button, or in another process.
    if (job.last_status === "running") throw new Error(`${job.name} is already running.`);
    const slot = new Date(now).toISOString();
    found.job = { ...job, enabled: true, next_run_at: slot, run_now_at: slot, ...(job.enabled ? {} : { pause_after_run: true }) };
    return found.job;
  });
  return { change, result: foundJob(found, id) };
}

// Whether the job's due slot is one the user queued with Run now.
export function isRunNow(job) {
  return Boolean(job?.next_run_at) && job.run_now_at === job.next_run_at;
}

// Whether the job's due slot is waiting for the network (the scheduler marks
// it, markWaitingForNetwork in scheduler.js), for the Bots and Schedule pages.
export function isWaitingForNetwork(job) {
  return Boolean(job?.next_run_at) && job.waiting_for_network === job.next_run_at && job.last_status !== "running";
}

export function describeJob(job) {
  const next = job.enabled && isWaitingForNetwork(job) ? "waiting for the network"
    : job.enabled && job.next_run_at ? new Date(job.next_run_at).toLocaleString() : job.enabled ? "not scheduled" : "paused";
  const last = job.last_run_at ? `${new Date(job.last_run_at).toLocaleString()} (${job.last_status})` : "never";
  return `${job.id}  ${job.name}${isBotJob(job) ? " (bot)" : job.ownerBotId ? ` (bot ${job.ownerBotId})` : ""}\n  ${job.schedule ?? "on demand"} · next: ${next} · last: ${last}\n  ${job.workspace}`;
}

// context.approvalMode(): the creating chat's mode (the dispatch context);
// the task runs in it (jobModeFromChat), never in a freer one.
export function scheduleTaskTool(args = {}, context = {}) {
  try {
    const job = addJob({ name: args.name, schedule: args.schedule, prompt: args.prompt, botId: context.state?.botId,
      approvalMode: jobModeFromChat(context.approvalMode?.()) });
    return { action: "task_scheduled", id: job.id, name: job.name, schedule: job.schedule, next_run_at: job.next_run_at,
      ...(job.ownerBotId ? { bot_id: job.ownerBotId } : {}),
      note: "Runs while Wingman is open, or while it is closed when Settings, General has \"Run scheduled tasks and bots when Wingman is closed\" on. Results are saved as sessions and announced with a notification." };
  } catch (error) { return { error: error.message }; }
}

export function updateScheduledTaskTool(args = {}, owner = null) {
  try {
    const job = findJob(args.id);
    if (!job || (owner && job.ownerBotId !== owner)) return { error: `No scheduled task with id ${args.id}. Use list_scheduled_tasks.` };
    if (isBotJob(job)) return { error: `${args.id} is a bot; change it with bot_update.` };
    const updated = updateJob(args.id, { name: args.name, schedule: args.schedule, prompt: args.prompt });
    return { action: "task_updated", id: updated.id, name: updated.name, schedule: updated.schedule, next_run_at: updated.enabled ? updated.next_run_at : null, enabled: updated.enabled };
  } catch (error) { return { error: error.message }; }
}

// What list_scheduled_tasks adds for a direct job kind (its listed hook,
// src/features/index.js), declared by src/features/index.js.
const listedFields = new Map();
export function declareJobKinds(kinds = {}) {
  for (const [kind, definition] of Object.entries(kinds ?? {})) {
    if (typeof definition?.listed === "function") listedFields.set(kind, definition.listed);
  }
}

function listedFieldsOf(job) {
  try {
    const fields = listedFields.get(job.kind)?.(job);
    return fields && typeof fields === "object" ? fields : {};
  } catch { return {}; }
}

export function listScheduledTasksTool(_args, { state } = {}) {
  let stored;
  try { stored = readJobs(); } catch (error) { return { error: error.message }; }
  const jobs = stored.filter(job => !isBotJob(job) && (!state?.botId || job.ownerBotId === state.botId)).map((job) => {
    const { id, name, schedule, prompt, enabled, next_run_at, last_run_at, last_status, workspace, kind } = job;
    return { id, name, ...(job.ownerBotId ? { bot_id: job.ownerBotId } : {}), ...(kind ? { kind } : {}), schedule, prompt: String(prompt ?? "").slice(0, 300), enabled, next_run_at, last_run_at, last_status, workspace,
      ...listedFieldsOf(job) };
  });
  return { count: jobs.length, jobs };
}

// remove: how the job is removed. The tool is registered with the
// scheduler's removal, which also stops a run in progress (features/bots.js);
// this module only knows the store.
export function cancelScheduledTaskTool(args = {}, remove = removeJob, owner = null) {
  try {
    const target = findJob(args.id);
    if (owner && target?.ownerBotId !== owner) return { error: `No scheduled task with id ${args.id}. Use list_scheduled_tasks.` };
    if (isBotJob(target)) return { error: `${args.id} is a bot; delete it with bot_delete.` };
    const job = remove(args.id);
    return { action: "task_cancelled", id: job.id, name: job.name };
  }
  catch (error) { return { error: error.message }; }
}

// Subagents never add, change or delete scheduled tasks (subagents: false,
// src/features/index.js).
export const SCHEDULE_TOOL_DEFINITIONS = [
  {
    type: "function",
    function: {
      name: "schedule_task",
      description: "Give the current bot an independent task to run once or repeatedly. Each bot can own several tasks. Confirm the schedule first. The bot runs without anyone watching, so give it complete instructions including what to report.",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string", description: "Short name shown in notifications and lists." },
          schedule: { type: "string", description: "Local time. Cron \"minute hour day month weekday\" (\"0 8 * * 1-5\" = weekdays 8:00), \"every 30m\"/\"every 2h\"/\"every 1d\", or \"at 2026-09-26 09:00\" for once." },
          prompt: { type: "string", description: "Complete instruction for the scheduled run." },
        },
        required: ["name", "schedule", "prompt"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "update_scheduled_task",
      description: "Change a scheduled task in place (id from list_scheduled_tasks): only the fields given. Keeps its history; confirm with the user first.",
      parameters: {
        type: "object",
        properties: {
          id: { type: "string", description: "Task id." },
          name: { type: "string" },
          schedule: { type: "string", description: "As in schedule_task." },
          prompt: { type: "string", description: "Replaces the whole instruction." },
        },
        required: ["id"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list_scheduled_tasks",
      description: "List this bot’s scheduled tasks with their schedules, next and last runs. Wingman can see all tasks.",
      parameters: { type: "object", properties: {}, additionalProperties: false },
    },
  },
  {
    type: "function",
    function: {
      name: "cancel_scheduled_task",
      description: "Delete a scheduled task by id (from list_scheduled_tasks).",
      parameters: {
        type: "object",
        properties: { id: { type: "string", description: "Task id." } },
        required: ["id"],
        additionalProperties: false,
      },
    },
  },
];

for (const definition of SCHEDULE_TOOL_DEFINITIONS) {
  if (definition.function.name === "schedule_task") definition.approvalDetail = (args = {}, context) => newJobApproval({ name: args.name, schedule: args.schedule, instruction: args.prompt }, context);
  if (["schedule_task", "update_scheduled_task", "cancel_scheduled_task"].includes(definition.function.name)) definition.subagents = false;
}
