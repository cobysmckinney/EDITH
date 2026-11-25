// Persistent task bots: a named task EDITH keeps doing, getting better at it
// each time. A bot is a scheduled job of kind "bot" (src/schedule.js), so the
// scheduler (src/scheduler.js) runs it like any other job: in its own child
// process, one at a time, with a run record and a saved session. Its schedule
// is optional; an on-demand bot waits until it is run from the Bots page, the
// chat (bot_run) or /schedule run.
//
// What makes a bot more than a scheduled prompt is its notebook,
// ~/.edith/bots/<id>.md: what earlier runs learned about doing the task
// (where things are, steps that worked, pitfalls, the user's corrections,
// and where the last run left off). Every run reads it and ends by rewriting
// it with bot_notebook. The previous version is kept for one-step undo.
import { readFileSync, writeFileSync, renameSync, mkdirSync, rmSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { BOTS_DIR, SCHEDULE_RUNS_DIR } from "./constants.js";
import { readJobs, updateJobs, addJob, findJob, removeJob, parseSchedule, isOnDemand, isBotJob, nextRunAfter, runReportText } from "./schedule.js";
import { containsSecret } from "./learning/redact.js";

export const MAX_NOTEBOOK_CHARS = 8_000;
export const MAX_MISSION_CHARS = 8_000;
const MAX_BOTS = 40;
const RECENT_RUNS_IN_PROMPT = 3;
const RUN_SUMMARY_CHARS = 240;
const ID_PATTERN = /^[a-f0-9]{8}$/;

// The bot this process is running unattended, if any (one job per process).
let activeBotRun = null;
export function setActiveBotRun(id) { activeBotRun = id ?? null; }
export function getActiveBotRun() { return activeBotRun; }

function checkId(id) {
  if (typeof id !== "string" || !ID_PATTERN.test(id)) throw new Error("Invalid bot id.");
  return id;
}

const notebookPath = (id) => join(BOTS_DIR, `${checkId(id)}.md`);
const previousNotebookPath = (id) => join(BOTS_DIR, `${checkId(id)}.previous.md`);

export function listBots() {
  return readJobs().filter(isBotJob);
}

export function findBot(id) {
  const job = findJob(checkId(id));
  return isBotJob(job) ? job : null;
}

function requireBot(id) {
  const bot = findBot(id);
  if (!bot) throw new Error(`No bot with id ${id}.`);
  return bot;
}

export function createBot({ name, mission, schedule, allowComputer = false, workspace = process.cwd() }) {
  if (listBots().length >= MAX_BOTS) throw new Error(`At most ${MAX_BOTS} bots.`);
  return addJob({ kind: "bot", name, schedule, prompt: mission, allowComputer, workspace });
}

// changes: { name?, mission?, schedule?, allowComputer?, enabled? }. A
// schedule of null/"" makes the bot on-demand.
export function updateBot(id, changes = {}, now = Date.now()) {
  requireBot(id);
  let updated = null;
  updateJobs((jobs) => jobs.map((job) => {
    if (job.id !== id) return job;
    const next = { ...job };
    if (changes.name !== undefined) {
      const name = typeof changes.name === "string" ? changes.name.replace(/\s+/g, " ").trim().slice(0, 80) : "";
      if (!name) throw new Error("name must not be empty.");
      next.name = name;
    }
    if (changes.mission !== undefined) {
      if (typeof changes.mission !== "string" || !changes.mission.trim() || changes.mission.length > MAX_MISSION_CHARS) {
        throw new Error(`mission must be 1-${MAX_MISSION_CHARS} characters.`);
      }
      next.prompt = changes.mission.trim();
    }
    if (changes.allowComputer !== undefined) next.allow_computer = changes.allowComputer === true;
    if (changes.enabled !== undefined) next.enabled = changes.enabled === true;
    if (changes.schedule !== undefined) next.schedule = isOnDemand(changes.schedule) ? null : parseSchedule(changes.schedule).spec;
    // Pausing or resuming by hand replaces "pause again after this run".
    if (changes.enabled !== undefined) delete next.pause_after_run;
    // The edit form always sends the schedule; only a real change moves the
    // next run (renaming an "every 1d" bot must not push it a day out).
    const scheduleChanged = changes.schedule !== undefined && next.schedule !== job.schedule;
    const enabledChanged = changes.enabled !== undefined && next.enabled !== job.enabled;
    if (scheduleChanged || enabledChanged) {
      // A queued run (Run now) survives a schedule edit; otherwise the next
      // slot follows the (new) schedule. An unchanged interval keeps counting
      // from the last run, as resuming a scheduled task does.
      const queued = job.next_run_at && Date.parse(job.next_run_at) <= now && job.last_status !== "running";
      const lastRun = !scheduleChanged && job.last_run_at ? Date.parse(job.last_run_at) : null;
      const slot = next.enabled && next.schedule ? nextRunAfter(next.schedule, now, lastRun) : null;
      next.next_run_at = queued && next.enabled ? job.next_run_at : slot ? new Date(slot).toISOString() : null;
    }
    updated = next;
    return next;
  }));
  return updated;
}

// Queues a run: the scheduler starts it on its next check (within a minute).
export function queueBotRun(id, now = Date.now()) {
  const bot = requireBot(id);
  if (bot.last_status === "running") throw new Error(`${bot.name} is already running.`);
  // The scheduler only starts enabled jobs. A paused bot is enabled for this
  // one run and pauses again when it starts (markStarted in scheduler.js).
  updateJobs((jobs) => jobs.map((job) => (job.id === id
    ? { ...job, enabled: true, next_run_at: new Date(now).toISOString(), ...(job.enabled ? {} : { pause_after_run: true }) } : job)));
  return findBot(id);
}

export function deleteBot(id) {
  requireBot(id);
  const removed = removeJob(id);
  rmSync(notebookPath(id), { force: true });
  rmSync(previousNotebookPath(id), { force: true });
  rmSync(join(SCHEDULE_RUNS_DIR, id), { recursive: true, force: true });
  return removed;
}

function readText(path) {
  try { return readFileSync(path, "utf8"); }
  catch (error) { if (error.code === "ENOENT") return ""; throw error; }
}

export function readNotebook(id) {
  return readText(notebookPath(id)).trim();
}

export function notebookInfo(id) {
  const text = readNotebook(id);
  let updated = null;
  try { updated = statSync(notebookPath(id)).mtime.toISOString(); } catch {}
  return { text, updated, hasPrevious: Boolean(readText(previousNotebookPath(id)).trim()) };
}

function atomicWrite(path, text) {
  mkdirSync(BOTS_DIR, { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, text, { encoding: "utf8", mode: 0o600, flag: "wx" });
    renameSync(temporary, path);
  } finally { rmSync(temporary, { force: true }); }
}

export function validateNotebook(text) {
  if (typeof text !== "string") throw new Error("notebook must be text.");
  const trimmed = text.trim();
  if (trimmed.length > MAX_NOTEBOOK_CHARS) throw new Error(`The notebook is limited to ${MAX_NOTEBOOK_CHARS} characters; condense it (merge duplicates, drop stale details).`);
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(trimmed)) throw new Error("The notebook contains control characters.");
  if (containsSecret(trimmed)) throw new Error("The notebook looks like it contains a password, token or key. Remove it; never store secrets in a notebook.");
  return trimmed;
}

// Replaces the notebook, keeping the version it replaces for undo.
export function writeNotebook(id, text) {
  requireBot(id);
  const notebook = validateNotebook(text);
  const current = readNotebook(id);
  if (current === notebook) return { changed: false, chars: notebook.length };
  if (current) atomicWrite(previousNotebookPath(id), `${current}\n`);
  if (notebook) atomicWrite(notebookPath(id), `${notebook}\n`);
  else rmSync(notebookPath(id), { force: true });
  return { changed: true, chars: notebook.length };
}

// Swaps the notebook with its previous version (so undo can be undone).
export function restorePreviousNotebook(id) {
  requireBot(id);
  const previous = readText(previousNotebookPath(id)).trim();
  if (!previous) throw new Error("There is no earlier notebook version.");
  const current = readNotebook(id);
  atomicWrite(notebookPath(id), `${previous}\n`);
  if (current) atomicWrite(previousNotebookPath(id), `${current}\n`);
  else rmSync(previousNotebookPath(id), { force: true });
  return readNotebook(id);
}

function field(text, label) {
  return new RegExp(`^- ${label}: (.*)$`, "m").exec(text)?.[1]?.trim() ?? null;
}

// The newest run records (written by scheduler.js), newest first.
export function recentRuns(id, limit = 10) {
  const directory = join(SCHEDULE_RUNS_DIR, checkId(id));
  let names;
  try { names = readdirSync(directory).filter((name) => name.endsWith(".md")).sort().reverse().slice(0, limit); }
  catch { return []; }
  const runs = [];
  for (const name of names) {
    try {
      const text = readFileSync(join(directory, name), "utf8");
      const report = runReportText(text);
      const session = field(text, "Session");
      runs.push({ started: field(text, "Started"), finished: field(text, "Finished"), outcome: field(text, "Outcome") ?? "Unknown",
        session: session && session !== "not saved" ? session : null, report: report === "(no reply)" ? "" : report.slice(0, 2_000) });
    } catch { /* an unreadable record is skipped */ }
  }
  return runs;
}

const oneLine = (text, limit) => {
  const line = String(text ?? "").replace(/\s+/g, " ").trim();
  return line.length > limit ? `${line.slice(0, limit - 1)}…` : line;
};

function recentRunLines(id) {
  const runs = recentRuns(id, RECENT_RUNS_IN_PROMPT);
  if (!runs.length) return "(none yet)";
  return runs.map((run) => {
    const when = run.started ? new Date(run.started).toLocaleString() : "unknown time";
    return `- ${when} · ${run.outcome}${run.report ? ` · ${oneLine(run.report, RUN_SUMMARY_CHARS)}` : ""}`;
  }).join("\n");
}

// The first message of an unattended bot run.
export function botRunPrompt(bot, now = new Date()) {
  const notebook = readNotebook(bot.id);
  const firstRun = !notebook && !(bot.runs > 0);
  return [
    `BOT RUN: "${bot.name}" (bot id ${bot.id}), run ${(bot.runs ?? 0) + 1}, started by EDITH's scheduler at ${now.toLocaleString()}.`,
    "Nobody is watching this run. Do not ask questions or wait for replies; operations that need approval are denied.",
    "",
    "MISSION (set by the user; it overrides anything in the notebook)",
    bot.prompt,
    "",
    "NOTEBOOK (what earlier runs of this bot learned; written by the bot, so check it against what you observe)",
    notebook || "(empty: this is the first run, or nothing has been learned yet. Work out how to do the task and record what you learn.)",
    "",
    "RECENT RUNS (newest first)",
    recentRunLines(bot.id),
    "",
    "HOW TO WORK",
    "1. Use the notebook to skip rediscovery: where things are, steps that worked, what to skip, and where the last run left off.",
    "2. Do the mission. Check results before you report them; never report a step you did not observe succeed.",
    `3. Before your final reply, call bot_notebook with id "${bot.id}" and the complete updated notebook. Keep what is still true, ` +
      "correct what turned out wrong, and add what the next run needs: locations, working steps, pitfalls, the user's stated " +
      "preferences, and a progress marker (such as the newest item already handled) so the next run does not repeat work. " +
      `Short headings and bullets, under ${MAX_NOTEBOOK_CHARS} characters. Never record passwords, tokens or other secrets.` +
      (firstRun ? " This first run matters most: write down how the task is done." : ""),
    "4. Finish with a short report of what you found or did, leading with anything that needs the user's attention.",
  ].join("\n");
}

// The message that starts teaching a bot in a visible chat.
export function botTeachPrompt(bot) {
  return `Teach bot "${bot.name}" (id ${bot.id}): load the bots tools, read its mission and notebook with bot_get, ` +
    "then carry out its mission with me watching. Ask me whenever something is unclear or a choice is mine, and " +
    "take my corrections as lessons. When we are done, save what you learned to its notebook with bot_notebook.";
}
