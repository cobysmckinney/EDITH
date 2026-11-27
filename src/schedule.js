// Scheduled tasks: the job store (~/.edith/schedule.json), schedule parsing
// and the model-facing tools. Running jobs lives in scheduler.js.
//
// Schedules, all in local time:
//   "0 8 * * 1-5"          cron: minute hour day-of-month month day-of-week
//   "every 30m" / "every 2h" / "every 1d"
//   "at 2026-09-26 09:00"  once
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { workspaceDirectory } from "./workspace.js";
import { SCHEDULE_PATH } from "./constants.js";
import { replaceStoreFile } from "./store-file.js";

const MAX_JOBS = 100;
const MIN_INTERVAL_MINUTES = 5;
const MAX_PROMPT_CHARS = 8_000;
const FIELD_RANGES = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];
const DAY_NAMES = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };
const MONTH_NAMES = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };

function parseValue(text, index) {
  if (text === "") throw new Error("Empty value in cron field.");
  const names = index === 4 ? DAY_NAMES : index === 3 ? MONTH_NAMES : null;
  const lower = text.toLowerCase();
  const value = names && Object.hasOwn(names, lower) ? names[lower] : Number(text);
  const [min, max] = FIELD_RANGES[index];
  if (!Number.isInteger(value) || value < min || value > max) throw new Error(`"${text}" is out of range ${min}-${max}.`);
  return value;
}

function parseField(text, index) {
  const [min, max] = FIELD_RANGES[index];
  const values = new Set();
  for (const part of text.split(",")) {
    if (!part) throw new Error(`Empty list item in "${text}".`);
    const [range, stepText] = part.split("/");
    const step = stepText === undefined ? 1 : Number(stepText);
    if (!Number.isInteger(step) || step < 1) throw new Error(`Invalid step in "${part}".`);
    let [start, end] = range === "*" ? [min, max] : range.includes("-")
      ? range.split("-").map((value) => parseValue(value, index)) : [parseValue(range, index), undefined];
    if (end === undefined) end = stepText === undefined ? start : max;
    if (start > end) throw new Error(`Invalid range "${range}".`);
    for (let value = start; value <= end; value += step) values.add(index === 4 && value === 7 ? 0 : value);
  }
  return { values, any: text === "*" };
}

export function parseSchedule(text) {
  const spec = String(text ?? "").trim().replace(/\s+/g, " ");
  const every = /^every (\d+) ?(m|min|minutes?|h|hours?|d|days?)$/i.exec(spec);
  if (every) {
    const unit = every[2][0].toLowerCase();
    const minutes = Number(every[1]) * (unit === "m" ? 1 : unit === "h" ? 60 : 1440);
    if (minutes < MIN_INTERVAL_MINUTES) throw new Error(`Intervals must be at least ${MIN_INTERVAL_MINUTES} minutes.`);
    return { kind: "interval", minutes, spec };
  }
  const once = /^(?:at|once) (\d{4}-\d{2}-\d{2})[T ](\d{1,2}):(\d{2})$/i.exec(spec);
  if (once) {
    const [year, month, day] = once[1].split("-").map(Number);
    const date = new Date(year, month - 1, day, Number(once[2]), Number(once[3]));
    // Date rolls out-of-range parts over (25:00 becomes 01:00 the next day);
    // a one-off run must happen at the time that was written.
    if (Number.isNaN(date.getTime()) || date.getMonth() !== month - 1 || date.getDate() !== day || Number(once[2]) > 23 || Number(once[3]) > 59) throw new Error("Invalid date.");
    return { kind: "once", at: date.getTime(), spec };
  }
  const fields = spec.split(" ");
  if (fields.length !== 5) {
    throw new Error('Use a cron expression like "0 8 * * 1-5", "every 2h", or "at 2026-09-26 09:00".');
  }
  const [minute, hour, dayOfMonth, month, dayOfWeek] = fields.map(parseField);
  return { kind: "cron", minute, hour, dayOfMonth, month, dayOfWeek, spec };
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
  const date = new Date(after);
  date.setSeconds(0, 0);
  date.setMinutes(date.getMinutes() + 1);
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
    if (skippedSlotBefore(schedule, date)) return laterThan(date.getTime());
    if (!schedule.hour.values.has(date.getHours())) {
      date.setHours(date.getHours() + 1, 0, 0, 0); continue;
    }
    if (!schedule.minute.values.has(date.getMinutes())) {
      date.setMinutes(date.getMinutes() + 1, 0, 0); continue;
    }
    return laterThan(date.getTime());
  }
  return null;
}

// A missing file means no jobs. Any other failure (corrupt JSON, a file held
// by antivirus) throws, so a read-modify-write never replaces the stored jobs
// with an empty list.
export function readJobs(path = SCHEDULE_PATH) {
  let text;
  try { text = readFileSync(path, "utf8"); }
  catch (error) {
    if (error.code === "ENOENT") return [];
    throw new Error(`Could not read scheduled tasks (${error.code ?? "read failed"}); they were left unchanged.`, { cause: error });
  }
  let data;
  try { data = JSON.parse(text); }
  catch (error) { throw new Error(`Scheduled tasks file ${path} is not valid JSON; fix or remove it. It was left unchanged.`, { cause: error }); }
  if (!data || !Array.isArray(data.jobs)) throw new Error(`Scheduled tasks file ${path} has an unexpected format; fix or remove it. It was left unchanged.`);
  return data.jobs.filter((job) => job && typeof job.id === "string");
}

export function writeJobs(jobs, path = SCHEDULE_PATH) {
  replaceStoreFile(path, `${JSON.stringify({ jobs }, null, 2)}\n`);
}

// Read-modify-write in one step; `change` returns the new job list.
export function updateJobs(change, path = SCHEDULE_PATH) {
  const jobs = change(readJobs(path));
  writeJobs(jobs, path);
  return jobs;
}

// kind "bot" jobs are persistent task bots (src/bots.js): `prompt` is the
// bot's mission, and their schedule is optional (null: runs on demand).
// Any other kind is a direct job kind a feature declares (jobKinds in
// src/features/index.js): the scheduler runs it with no model. Its options,
// validated by that feature, are passed and stored under the kind's own name
// (fields[kind]), and `prompt` describes them.
export function createJob(fields, now = Date.now()) {
  const { name, schedule, prompt, allowComputer = false, workspace = workspaceDirectory(), kind } = fields;
  const title = typeof name === "string" ? name.replace(/\s+/g, " ").trim().slice(0, 80) : "";
  if (!title) throw new Error("name is required.");
  if (typeof prompt !== "string" || !prompt.trim() || prompt.length > MAX_PROMPT_CHARS) throw new Error(`prompt must be 1-${MAX_PROMPT_CHARS} characters.`);
  if (kind !== undefined && (typeof kind !== "string" || !JOB_KIND.test(kind) || JOB_FIELDS.has(kind))) throw new Error(`Unknown job kind ${kind}.`);
  const options = isDirectKind(kind) ? fields[kind] : undefined;
  if (isDirectKind(kind) && (!options || typeof options !== "object" || Array.isArray(options))) throw new Error(`Jobs of kind ${kind} need their options.`);
  const parsed = kind === "bot" && isOnDemand(schedule) ? null : parseSchedule(schedule);
  const next = parsed ? nextRunAfter(parsed, now) : null;
  if (parsed && !next) throw new Error("That schedule never runs in the future.");
  return {
    id: randomUUID().slice(0, 8), name: title, ...(kind ? { kind } : {}), ...(options ? { [kind]: options } : {}),
    schedule: parsed ? parsed.spec : null, prompt: prompt.trim(), workspace,
    allow_computer: allowComputer === true, enabled: true, created_at: new Date(now).toISOString(),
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

export const isBotJob = (job) => job?.kind === "bot";

export function addJob(fields, path = SCHEDULE_PATH) {
  const job = createJob(fields);
  updateJobs((jobs) => {
    if (jobs.length >= MAX_JOBS) throw new Error(`At most ${MAX_JOBS} scheduled tasks.`);
    return [...jobs, job];
  }, path);
  return job;
}

export function findJob(id, path = SCHEDULE_PATH) {
  return readJobs(path).find((job) => job.id === id) ?? null;
}

export function removeJob(id, path = SCHEDULE_PATH) {
  let removed = null;
  updateJobs((jobs) => jobs.filter((job) => (job.id === id ? (removed = job, false) : true)), path);
  if (!removed) throw new Error(`No scheduled task with id ${id}.`);
  return removed;
}

// Changes a scheduled task in place: its id, run count and run history stay.
// changes: { name?, schedule?, prompt?, allowComputer? }, checked as on
// creation. A direct job kind takes only name and schedule (what it runs
// is its options). Only a real schedule change moves the next run, so renaming a
// task does not push it out and a queued Run now survives. Bots are changed
// through updateBot (src/bots.js).
export function updateJob(id, changes = {}, path = SCHEDULE_PATH, now = Date.now()) {
  let updated = null;
  updateJobs((jobs) => jobs.map((job) => {
    if (job.id !== id) return job;
    if (isBotJob(job)) throw new Error(`${id} is a bot; change it with bot_update.`);
    const next = { ...job };
    if (changes.name !== undefined) {
      const title = typeof changes.name === "string" ? changes.name.replace(/\s+/g, " ").trim().slice(0, 80) : "";
      if (!title) throw new Error("name is required.");
      next.name = title;
    }
    if (changes.prompt !== undefined && !isDirectKind(job.kind)) {
      if (typeof changes.prompt !== "string" || !changes.prompt.trim() || changes.prompt.length > MAX_PROMPT_CHARS) throw new Error(`prompt must be 1-${MAX_PROMPT_CHARS} characters.`);
      next.prompt = changes.prompt.trim();
    }
    if (changes.allowComputer !== undefined && !isDirectKind(job.kind)) next.allow_computer = changes.allowComputer === true;
    if (changes.schedule !== undefined) {
      const parsed = parseSchedule(changes.schedule);
      if (parsed.spec !== job.schedule) {
        const slot = nextRunAfter(parsed, now);
        if (!slot) throw new Error("That schedule never runs in the future.");
        next.schedule = parsed.spec;
        // A queued run (Run now) is kept; otherwise the next run follows the
        // new schedule. A paused task stays paused.
        const queued = job.next_run_at && Date.parse(job.next_run_at) <= now && job.last_status !== "running";
        if (!queued) next.next_run_at = job.enabled ? new Date(slot).toISOString() : null;
      }
    }
    updated = next;
    return next;
  }), path);
  if (!updated) throw new Error(`No scheduled task with id ${id}.`);
  return updated;
}

// Turns a scheduled task into a bot (src/bots.js): the same job record with
// kind "bot", so its id, run count, run records and saved runs carry over.
// Direct jobs run without a model and cannot become bots. maxBots: the bot
// limit (bots.js owns it).
export function convertJobToBot(id, { maxBots = Infinity } = {}, path = SCHEDULE_PATH) {
  let converted = null;
  updateJobs((jobs) => {
    if (jobs.filter(isBotJob).length >= maxBots) throw new Error(`At most ${maxBots} bots.`);
    return jobs.map((job) => {
      if (job.id !== id) return job;
      if (isBotJob(job)) throw new Error(`${job.name} is already a bot.`);
      if (job.kind !== undefined) throw new Error("Only a task EDITH carries out with a model can become a bot; this one runs checks directly.");
      if (job.last_status === "running") throw new Error(`${job.name} is running; make it a bot once the run has finished.`);
      converted = { ...job, kind: "bot" };
      return converted;
    });
  }, path);
  if (!converted) throw new Error(`No scheduled task with id ${id}.`);
  return converted;
}

export function setJobEnabled(id, enabled, path = SCHEDULE_PATH, now = Date.now()) {
  let found = null;
  updateJobs((jobs) => jobs.map((job) => {
    if (job.id !== id) return job;
    const next = enabled && job.schedule ? nextRunAfter(job.schedule, now, job.last_run_at ? Date.parse(job.last_run_at) : null) : null;
    const { pause_after_run: _queuedRun, ...rest } = job;
    found = { ...rest, enabled, next_run_at: next ? new Date(next).toISOString() : null };
    return found;
  }), path);
  if (!found) throw new Error(`No scheduled task with id ${id}.`);
  return found;
}

const REPORT_HEADING = "\n## Report\n";
const ERRORS_HEADING = "\n## Errors\n";

// The header line of a run record that says how long the reply is. The reply
// may end with an "## Errors" list of its own, which looks exactly like the
// one scheduler.js adds after it; the length tells them apart.
export const reportLengthLine = (reply) => `- Report length: ${String(reply).length}`;

// Run now: queues one run, which the scheduler starts on its next check. The
// scheduler only starts enabled jobs, so a paused job is enabled for this one
// run and marked to pause again as it starts (markStarted in scheduler.js);
// it does not go back on its schedule.
export function queueJobRun(id, path = SCHEDULE_PATH, now = Date.now()) {
  let queued = null;
  updateJobs((jobs) => jobs.map((job) => {
    if (job.id !== id) return job;
    queued = { ...job, enabled: true, next_run_at: new Date(now).toISOString(), ...(job.enabled ? {} : { pause_after_run: true }) };
    return queued;
  }), path);
  if (!queued) throw new Error(`No scheduled task with id ${id}.`);
  return queued;
}

// The reply, cut out by the length its record states; null when the record
// states none (records written before the line existed) or does not fit it.
function reportOfStatedLength(header, body) {
  const stated = /^- Report length: (\d+)$/m.exec(header)?.[1];
  if (stated === undefined || !body.startsWith("\n")) return null;
  const end = 1 + Number(stated);
  const rest = body.slice(end);
  if (body.length < end || !(rest === "" || rest === "\n" || rest.startsWith(`\n${ERRORS_HEADING}`))) return null;
  return body.slice(1, end);
}

// The reply part of a run record (scheduler.js writes "## Report", the reply,
// then an optional "## Errors" list). The reply may contain those headings
// itself, so only the record's own first and last sections count. A record
// without a stated length is read as before: a last "## Errors" section made
// only of bullets is taken to be the host's.
export function runReportText(text) {
  const record = String(text ?? "");
  const start = record.indexOf(REPORT_HEADING);
  if (start < 0) return "";
  let body = record.slice(start + REPORT_HEADING.length);
  const exact = reportOfStatedLength(record.slice(0, start), body);
  if (exact !== null) return exact.trim();
  const errors = body.lastIndexOf(ERRORS_HEADING);
  const hostList = errors >= 0 && body.slice(errors + ERRORS_HEADING.length).split("\n").every((line) => !line.trim() || line.startsWith("- "));
  if (hostList) body = body.slice(0, errors);
  return body.trim();
}

export function describeJob(job) {
  const next = job.enabled && job.next_run_at ? new Date(job.next_run_at).toLocaleString() : job.enabled ? "not scheduled" : "paused";
  const last = job.last_run_at ? `${new Date(job.last_run_at).toLocaleString()} (${job.last_status})` : "never";
  return `${job.id}  ${job.name}${isBotJob(job) ? " (bot)" : ""}\n  ${job.schedule ?? "on demand"} · next: ${next} · last: ${last}${job.allow_computer ? " · computer allowed" : ""}\n  ${job.workspace}`;
}

export function scheduleTaskTool(args = {}) {
  try {
    const job = addJob({ name: args.name, schedule: args.schedule, prompt: args.prompt, allowComputer: args.allow_computer });
    return { action: "task_scheduled", id: job.id, name: job.name, schedule: job.schedule, next_run_at: job.next_run_at,
      note: "Runs while EDITH is open, or while it is closed when Settings, Scheduled tasks has \"Run when EDITH is closed\" on. Results are saved as sessions and announced with a notification." };
  } catch (error) { return { error: error.message }; }
}

export function updateScheduledTaskTool(args = {}) {
  try {
    const job = findJob(args.id);
    if (!job) return { error: `No scheduled task with id ${args.id}. Use list_scheduled_tasks.` };
    if (isBotJob(job)) return { error: `${args.id} is a bot; change it with bot_update.` };
    const updated = updateJob(args.id, { name: args.name, schedule: args.schedule, prompt: args.prompt, allowComputer: args.allow_computer });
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

export function listScheduledTasksTool() {
  let stored;
  try { stored = readJobs(); } catch (error) { return { error: error.message }; }
  const jobs = stored.filter((job) => !isBotJob(job)).map((job) => {
    const { id, name, schedule, prompt, enabled, next_run_at, last_run_at, last_status, workspace, allow_computer, kind } = job;
    return { id, name, ...(kind ? { kind } : {}), schedule, prompt: String(prompt ?? "").slice(0, 300), enabled, next_run_at, last_run_at, last_status, workspace, allow_computer,
      ...listedFieldsOf(job) };
  });
  return { count: jobs.length, jobs };
}

// remove: how the job is removed. The tool is registered with the
// scheduler's removal, which also stops a run in progress (features/bots.js);
// this module only knows the store.
export function cancelScheduledTaskTool(args = {}, remove = removeJob) {
  try {
    if (isBotJob(findJob(args.id))) return { error: `${args.id} is a bot; delete it with bot_delete.` };
    const job = remove(args.id);
    return { action: "task_cancelled", id: job.id, name: job.name };
  }
  catch (error) { return { error: error.message }; }
}

// Subagents never add or delete scheduled tasks (subagents: false,
// src/features/index.js).
export const SCHEDULE_TOOL_DEFINITIONS = [
  {
    type: "function",
    function: {
      name: "schedule_task",
      description: "Schedule a task for EDITH to run later on its own, once or repeatedly, such as a weekday morning inbox summary or a price check every few hours. The prompt runs as a new conversation in the current workspace with no one watching, so write it as a complete, self-contained instruction that says what to report. Confirm the schedule with the user first.",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string", description: "Short name shown in notifications and lists." },
          schedule: { type: "string", description: "Local time. Cron \"minute hour day month weekday\" (\"0 8 * * 1-5\" = weekdays 8:00), \"every 30m\"/\"every 2h\"/\"every 1d\", or \"at 2026-09-26 09:00\" for once." },
          prompt: { type: "string", description: "Complete instruction for the scheduled run." },
          allow_computer: { type: "boolean", description: "Allow graphical computer and clipboard use during the run. Default false; only when the task needs a logged-in app or site." },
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
          allow_computer: { type: "boolean" },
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
      description: "List scheduled tasks with their schedules, next and last runs.",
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
  if (["schedule_task", "cancel_scheduled_task"].includes(definition.function.name)) definition.subagents = false;
}
