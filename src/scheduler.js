// Runs scheduled tasks. One process at a time holds ~/.edith/scheduler.lock
// and runs due jobs: the desktop app, the terminal app, or the headless
// `npm start scheduler` daemon, whichever holds the lock. Each job runs in its
// own child process (`node src/main.js run-job <id>`) in the job's workspace,
// so a failing or hung job cannot take the app down with it.
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync, mkdirSync, readdirSync, rmSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { CONFIG_DIR, SCHEDULE_RUNS_DIR } from "./constants.js";
import { readJobs, updateJobs, nextRunAfter, findJob } from "./schedule.js";
import { readTunables } from "./config.js";
import { recordDiagnostic } from "./diagnostics.js";
import { reportIncident } from "./incidents.js";
import { taskReceiptReport } from "./task-evidence.js";

const LOCK_PATH = join(CONFIG_DIR, "scheduler.lock");
const MAIN_PATH = fileURLToPath(new URL("./main.js", import.meta.url));
const JOB_TIMEOUT_MS = 35 * 60 * 1000;
const RESULT_MARKER = "EDITH_JOB_RESULT ";
const RUNS_KEPT_PER_JOB = 50;
const SESSIONS_KEPT_PER_JOB = 5;
const DEFAULT_OWNER = randomUUID();

function processAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code !== "ESRCH"; }
}

// Returns true when this process holds the lock afterwards.
export function acquireSchedulerLock(path = LOCK_PATH, owner = DEFAULT_OWNER) {
  try {
    const current = JSON.parse(readFileSync(path, "utf8"));
    if (current.pid === process.pid && current.owner === owner) return true;
    // No portable atomic compare-and-delete of a pathname: two stale-owner
    // contenders could otherwise unlink each other's newly acquired lock.
    // Retain even a dead owner's lock until an operator has stopped its child
    // and explicitly cleared it. Never silently replay an uncertain slot.
    return false;
  } catch {}
  try {
    mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
    writeFileSync(path, JSON.stringify({ pid: process.pid, owner, started: new Date().toISOString() }), { mode: 0o600, flag: "wx" });
    return JSON.parse(readFileSync(path, "utf8")).owner === owner;
  } catch { return false; }
}

export function releaseSchedulerLock(path = LOCK_PATH, owner = DEFAULT_OWNER) {
  try { if (JSON.parse(readFileSync(path, "utf8")).pid === process.pid && JSON.parse(readFileSync(path, "utf8")).owner === owner) unlinkSync(path); } catch {}
}

export function schedulerStatus(path = LOCK_PATH) {
  try {
    const current = JSON.parse(readFileSync(path, "utf8"));
    return processAlive(current.pid) ? { running: true, pid: current.pid, self: current.pid === process.pid, since: current.started }
      : { running: false, blocked: true, pid: current.pid };
  } catch { return existsSync(path) ? { running: false, blocked: true } : { running: false }; }
}

// Scheduled subprocesses have an IPC lifetime bound to their owner. A lost
// owner stops new work even when the child survives its parent's SIGKILL.
// This is cooperative; the retained stale lock is the no-replay boundary.
export function installScheduledJobFence() {
  if (!process.connected) throw new Error('Scheduled job owner IPC is unavailable.');
  process.once('disconnect', () => process.exit(1));
}

// Launches one job in a child process and resolves with its result. Under
// Electron, ELECTRON_RUN_AS_NODE makes the same executable behave as Node.
export function spawnJobProcess(job) {
  return new Promise((resolve) => {
    const cwd = job.workspace && existsSync(job.workspace) ? job.workspace : homedir();
    const child = spawn(process.execPath, [MAIN_PATH, "run-job", job.id], {
      cwd, env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", EDITH_SCHEDULED_CHILD: "1" }, stdio: ["ignore", "pipe", "pipe", "ipc"], windowsHide: true,
    });
    let stdout = "";
    child.stdout.on("data", (chunk) => { stdout = (stdout + chunk).slice(-200_000); });
    child.stderr.on("data", () => {});
    const timer = setTimeout(() => child.kill(), JOB_TIMEOUT_MS);
    child.on("error", (error) => { clearTimeout(timer); resolve({ outcome: "Failed to start", error: error.message }); });
    child.on("close", (code) => {
      clearTimeout(timer);
      const line = stdout.split("\n").reverse().find((entry) => entry.startsWith(RESULT_MARKER));
      let result = null;
      try { result = line ? JSON.parse(line.slice(RESULT_MARKER.length)) : null; } catch {}
      resolve(result ?? { outcome: code === null ? "Timed out" : "Crashed", error: `Job process exited with code ${code}.` });
    });
  });
}

function markStarted(job, now) {
  let claimed = false;
  updateJobs((jobs) => jobs.map((entry) => {
    if (entry.id !== job.id) return entry;
    if (!entry.enabled || entry.next_run_at !== job.next_run_at || Date.parse(entry.next_run_at) > now) return entry;
    claimed = true;
    // Next run counts from now, so a job missed while EDITH was closed runs
    // once on catch-up rather than once per missed slot.
    const next = entry.schedule ? nextRunAfter(entry.schedule, now, now) : null;
    return { ...entry, last_run_at: new Date(now).toISOString(), last_status: "running",
      next_run_at: next ? new Date(next).toISOString() : null, enabled: next ? entry.enabled : false };
  }));
  return claimed;
}

function markFinished(job, result) {
  updateJobs((jobs) => jobs.map((entry) => entry.id === job.id
    ? { ...entry, last_status: result.outcome, runs: (entry.runs ?? 0) + 1, last_session: result.sessionId ?? null } : entry));
}

export function dueJobs(now = Date.now()) {
  return readJobs().filter((job) => job.enabled && job.next_run_at && Date.parse(job.next_run_at) <= now);
}

// The in-process loop. onEvent receives { type: "started"|"finished", job, result }.
export function startScheduler({ onEvent = () => {}, intervalMs = 30_000, runJob = spawnJobProcess, keepAlive = false } = {}) {
  let running = false;
  let stopped = false;
  const owner = randomUUID();

  async function runDue(job) {
    if (!markStarted(job, Date.now())) return;
    recordDiagnostic("scheduled_job_started", { job: job.id });
    onEvent({ type: "started", job });
    let result;
    try { result = await runJob(job); }
    catch (error) { result = { outcome: "Failed to start", error: error.message }; }
    markFinished(job, result);
    recordDiagnostic("scheduled_job_finished", { job: job.id, outcome: String(result.outcome).replace(/\s+/g, "_").toLowerCase(), ok: ["Finished", "Verified"].includes(result.outcome) });
    if (!["Finished", "Verified", "Partial"].includes(result.outcome)) {
      reportIncident("scheduled_job_failed", { error: result.error || result.outcome, phase: "scheduler" });
    }
    onEvent({ type: "finished", job, result });
  }

  async function tick() {
    if (running || stopped) return;
    if (!readTunables().tunables.schedulerEnabled || !acquireSchedulerLock(LOCK_PATH, owner)) return;
    running = true;
    try {
      for (const job of dueJobs()) {
        if (stopped) break;
        await runDue(job);
      }
    } finally { running = false; if (stopped) releaseSchedulerLock(LOCK_PATH, owner); }
  }

  const timer = setInterval(() => { tick().catch(() => {}); }, intervalMs);
  const first = setTimeout(() => { tick().catch(() => {}); }, Math.min(5_000, intervalMs));
  if (!keepAlive) { timer.unref?.(); first.unref?.(); }
  return {
    tick,
    stop() {
      stopped = true;
      clearInterval(timer);
      clearTimeout(first);
      if (!running) releaseSchedulerLock(LOCK_PATH, owner);
    },
    get running() { return running; },
  };
}

// ---------------------------------------------------------------------------
// Inside the child process: run one job with a headless agent.
// ---------------------------------------------------------------------------

function runPrompt(job) {
  return `SCHEDULED TASK "${job.name}" (id ${job.id}), started by EDITH's scheduler at ${new Date().toLocaleString()}.\n` +
    "Nobody is watching this run. Do not ask questions or wait for replies; operations that need approval are denied. " +
    "Do the task, then finish with a short report of what you found or did, leading with anything that needs the user's attention.\n\n" +
    job.prompt;
}

function pruneOldRuns(directory) {
  let names;
  try { names = readdirSync(directory).filter((name) => name.endsWith(".md")).sort(); } catch { return; }
  for (const name of names.slice(0, Math.max(0, names.length - RUNS_KEPT_PER_JOB))) rmSync(join(directory, name), { force: true });
}

// Preserve source refs in the private session, not notifications or diagnostics.
function helperCoverage(messages = []) {
  const results = [];
  const calls = new Set(messages.flatMap(message => message.role === 'assistant' ?
    (message.tool_calls ?? []).filter(call => call.function?.name === 'delegate_task').map(call => call.id) : []));
  for (const message of messages) {
    if (typeof message.content !== 'string') continue;
    let text = message.role === 'tool' && calls.has(message.tool_call_id) ? message.content : null;
    if (message.role === 'user' && message.content.startsWith('EDITH HOST RESULT\n') &&
        message.content.includes('Requested operation: delegate_task\n')) text = message.content.split('\nResult: ').at(-1);
    if (!text) continue;
    try { const value = JSON.parse(text); results.push(value?.action === 'delegate_findings' ? value : { status: 'partial', gaps: ['Helper did not return findings.'], artifacts: [] }); }
    catch { results.push({ status: 'partial', gaps: ['Helper result could not be parsed.'], artifacts: [] }); }
  }
  if (!results.length) return null;
  return { partial: results.some(value => value.status !== 'complete'),
    gaps: results.reduce((n, value) => n + (Array.isArray(value.gaps) ? value.gaps.length : 0), 0),
    artifacts: results.reduce((n, value) => n + (Array.isArray(value.artifacts) ? value.artifacts.length : 0), 0) };
}

function writeRunRecord(job, record) {
  const directory = join(SCHEDULE_RUNS_DIR, job.id);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, `${record.started.replace(/[:.]/g, "-")}.md`);
  writeFileSync(path, [
    `# ${job.name}`, "",
    `- Started: ${record.started}`, `- Finished: ${record.finished}`, `- Outcome: ${record.outcome}`,
    `- Session: ${record.sessionId ?? "not saved"}`, `- Workspace: ${process.cwd()}`,
    `- Evidence: ${record.evidence ?? 'unavailable'}`,
    ...(record.coverage ? [`- Helper coverage: ${record.coverage.partial ? 'partial' : 'complete'}; gaps ${record.coverage.gaps}; artifacts ${record.coverage.artifacts} (private session refs; tool results only)`] : []), "",
    "## Report", "", record.reply || "(no reply)",
    ...(record.errors.length ? ["", "## Errors", "", ...record.errors.map((error) => `- ${error}`)] : []), "",
  ].join("\n"), { mode: 0o600 });
  pruneOldRuns(directory);
  return path;
}

async function saveRunSession(agent, job) {
  const { saveSession, listSessions, deleteSession } = await import("./sessions.js");
  const title = `[Scheduled] ${job.name}`;
  const older = listSessions().filter((entry) => !entry.recovery && entry.title === title.slice(0, 60));
  for (const entry of older.slice(SESSIONS_KEPT_PER_JOB - 1)) {
    try { deleteSession(entry.id); } catch {}
  }
  return saveSession({ ...agent.sessionSnapshot(), title }).id;
}

export async function runJobHere(jobId, { createAgent, notify } = {}) {
  const job = findJob(jobId);
  if (!job) return { outcome: "Missing", error: `No scheduled task with id ${jobId}.` };
  const { createHeadlessUI } = await import("./headless-ui.js");
  const started = new Date().toISOString();
  const ui = createHeadlessUI();
  const agent = createAgent(ui, { headless: true, excludeTools: job.allow_computer ? [] : ["computer", "read_clipboard", "write_clipboard"] });
  let sessionId = null;
  let evidence = 'unavailable';
  let coverage = null;
  const errors = [];
  let startedAgent = false;
  try {
    await agent.start();
    startedAgent = true;
    await agent.submit(runPrompt(job));
    const snapshot = agent.sessionSnapshot();
    const task = snapshot.taskEvidence;
    if (task) evidence = taskReceiptReport(task);
    coverage = helperCoverage(snapshot.messages);
    try { sessionId = await saveRunSession(agent, job); }
    catch (error) { errors.push(`Session not saved: ${error.message}`); }
  } catch (error) {
    errors.push(error.message);
  } finally {
    if (startedAgent && !sessionId) {
      try {
        const snapshot = agent.sessionSnapshot();
        coverage ??= helperCoverage(snapshot.messages);
        if (snapshot.taskEvidence) evidence = taskReceiptReport(snapshot.taskEvidence);
        sessionId = await saveRunSession(agent, job);
      } catch { errors.push('Interrupted session could not be saved.'); }
    }
    await agent.quit();
  }
  const statedOutcome = ui.outcome ?? (errors.length ? "Needs attention" : "Finished");
  const outcome = coverage?.partial && ["Finished", "Verified"].includes(statedOutcome) ? "Partial" : statedOutcome;
  const reply = ui.finalReply ?? "";
  errors.push(...ui.errors);
  const runRecord = writeRunRecord(job, { started, finished: new Date().toISOString(), outcome, reply, errors, sessionId, evidence, coverage });
  if (notify) {
    const summary = coverage ? `${outcome} · helper ${coverage.partial ? 'partial' : 'complete'} (${coverage.gaps} gaps); inspect private session` :
      (["Finished", "Verified"].includes(outcome) ? reply.replace(/\s+/g, " ").trim() : `${outcome}; inspect private session`);
    try { await notify({ title: `EDITH · ${job.name}`.slice(0, 200), message: (summary || outcome).slice(0, 480) }); } catch {}
  }
  return { outcome, sessionId, runRecord, reply: reply.slice(0, 2_000), error: errors[0] };
}

// Entry point for `node src/main.js run-job <id>`.
export async function runJobCli(jobId) {
  if (process.env.EDITH_SCHEDULED_CHILD === '1') installScheduledJobFence();
  const [{ createAgent }, { notifyExecute }] = await Promise.all([import("./agent.js"), import("./notify.js")]);
  const result = await runJobHere(jobId, { createAgent, notify: (args) => notifyExecute(args) });
  process.stdout.write(`\n${RESULT_MARKER}${JSON.stringify(result)}\n`);
  return result;
}

export { LOCK_PATH as SCHEDULER_LOCK_PATH };
