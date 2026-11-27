// Data for the desktop pages (memory, schedule, skills, permissions, usage,
// diagnostics), kept apart from Electron so it can be tested directly. Every
// write validates its input here; the renderer is never trusted.
import { isRecord as record } from '../is-record.js';
import { readdirSync, readFileSync, writeFileSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { listMemories, saveMemory, deleteMemory, MEMORY_TYPES } from '../memory.js';
import { readJobs, addJob, setJobEnabled, queueJobRun, findJob, isBotJob, runReportText, updateJob } from '../schedule.js';
import { recentRuns, botFromScheduledTask } from '../bots.js';
import { schedulerStatus, removeScheduledJob } from '../scheduler.js';
import { readBuiltInSkills, readUserSkills, loadCustomTools, customToolsView } from '../extensions.js';
import { readApprovalRules, addApprovalRule, removeApprovalRule, moveApprovalRule, parseRules, ruleNote } from '../approvals.js';
import { TOOL_DEFINITIONS } from '../tool-definitions.js';
import { PROPOSE_PLAN_NAME } from '../agent/modes.js';
import { usageReport, readUsageLedger, USAGE_PERIODS } from '../usage.js';
import { listDebugPacks } from '../debug.js';
import { eventLogSummary } from '../event-log.js';
import { readTunables } from '../config.js';
import { statsFor } from './learning-data.js';
import { undoLearnedMemory } from '../learning/memory-undo.js';
import { listSessions } from '../sessions.js';
import { recordDiagnostic } from '../diagnostics.js';
import { windowsAdminAvailable } from '../features/windows-admin.js';
import { SCHEDULE_RUNS_DIR, SKILLS_DIR, MEMORY_DIR, DEBUG_DIR, LOG_DIR, ATTACHMENTS_DIR, SUBAGENTS_DIR, SCRIPTS_DIR, TOOLS_DIR, CHANGES_DIR, DOWNLOADS_DIR } from '../constants.js';
import { OUTPUT_DIR } from '../output-files.js';

const shortText = (value, limit) => typeof value === 'string' && value.length <= limit;

export const FOLDERS = { skills: SKILLS_DIR, memory: MEMORY_DIR, debug: DEBUG_DIR, logs: LOG_DIR, attachments: ATTACHMENTS_DIR, runs: SCHEDULE_RUNS_DIR, scripts: SCRIPTS_DIR, subagents: SUBAGENTS_DIR, tools: TOOLS_DIR,
  // Documents web_fetch saved, and full outputs of long commands.
  downloads: DOWNLOADS_DIR, outputs: OUTPUT_DIR,
  // Recorded changes exist only with the Windows admin pack.
  ...(windowsAdminAvailable() ? { changes: CHANGES_DIR } : {}) };

// The conversation a memory was learned in: its newest saved record (the one
// History lists and resumes) and title, or sessionId null when it is no
// longer saved. sessions: listSessions() metadata, newest first.
function learnedFromView(id, sessions) {
  if (!id) return null;
  const session = sessions.find(entry => (entry.conversationId || entry.id) === id);
  return { sessionId: session?.id ?? null, title: session ? String(session.title ?? '').slice(0, 120) : '' };
}

// Each memory with where it came from: who stated it (provenance), where it
// applies (project, application), whether a newer memory replaced it, and the
// conversation it was learned in. sessions: the saved conversations the user
// can open (History's list); main leaves out those that belong to a bot.
export function memoriesView(sessions = listSessions()) {
  return listMemories().map(memory => ({
    name: memory.name, description: memory.description, type: memory.type, updated: memory.updated, content: memory.content,
    provenance: memory.provenance, project: memory.project ?? null, application: memory.application ?? null,
    observedAt: memory.observed_at ?? null, status: memory.status, replaces: memory.replaces ?? null, replacedBy: memory.replaced_by ?? null,
    learnedFrom: learnedFromView(memory.learned_from, sessions),
  })).sort((a, b) => b.updated.localeCompare(a.updated));
}

// Undo on a "EDITH saved a memory" notice: version is the notice's.
export function undoLearnedMemoryFromDesktop(name, version) {
  if (!shortText(name, 64) || !Number.isSafeInteger(version)) throw new Error('Invalid memory.');
  const result = undoLearnedMemory(name, version);
  recordDiagnostic('learning_undo', { action: result.action });
  return result;
}

export function saveMemoryFromDesktop(fields, sessions) {
  if (!record(fields) || !['name', 'description', 'type', 'content'].every(key => shortText(fields[key], 10_000))) {
    throw new Error('Invalid memory.');
  }
  if (!MEMORY_TYPES.includes(fields.type)) throw new Error('Choose a memory type.');
  // What the user types or corrects on the Memory page is their own statement:
  // it may edit a memory they stated, and a later inference cannot overwrite it.
  saveMemory({ name: fields.name.trim(), description: fields.description, type: fields.type, content: fields.content, provenance: 'user-explicit' });
  return memoriesView(sessions);
}

export function deleteMemoryFromDesktop(name, sessions) {
  if (!shortText(name, 64)) throw new Error('Invalid memory name.');
  deleteMemory(name);
  return memoriesView(sessions);
}

// The report section of the newest run record for a job.
function lastReport(id) {
  try {
    const directory = join(SCHEDULE_RUNS_DIR, id);
    const newest = readdirSync(directory).filter(name => name.endsWith('.md')).sort().at(-1);
    if (!newest) return '';
    const text = readFileSync(join(directory, newest), 'utf8');
    return runReportText(text).slice(0, 1_500);
  } catch { return ''; }
}

// --- New results of scheduled tasks ------------------------------------------
// <runs>/<id>/.seen holds the start time of the newest run the user has looked
// at (expanding the task's row); later runs are new. A task never looked at
// has its newest run new, as a bot's chat is owed its newest report.

const RUN_RECORD = /^(\d{4}-\d{2}-\d{2}T\d{2})-(\d{2})-(\d{2})-(\d{3})Z\.md$/;
const runStartedFrom = name => name.replace(RUN_RECORD, '$1:$2:$3.$4Z');
const STARTED = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const seenPath = id => join(SCHEDULE_RUNS_DIR, id, '.seen');

function runRecordNames(id) {
  try { return readdirSync(join(SCHEDULE_RUNS_DIR, id)).filter(name => RUN_RECORD.test(name)).sort(); }
  catch { return []; }
}

function seenThrough(id) {
  try { const value = readFileSync(seenPath(id), 'utf8').trim(); return STARTED.test(value) ? value : null; }
  catch { return null; }
}

// How many runs of the task the user has not looked at yet.
export function newResultCount(id) {
  const names = runRecordNames(id);
  const through = seenThrough(id);
  if (!through) return names.length ? 1 : 0;
  return names.filter(name => runStartedFrom(name) > through).length;
}

// The user looked at the task's runs: every run so far is seen.
function markResultsSeen(id) {
  const newest = runRecordNames(id).at(-1);
  if (!newest) return;
  const path = seenPath(id);
  const temporary = `${path}.${randomUUID()}.tmp`;
  mkdirSync(join(SCHEDULE_RUNS_DIR, id), { recursive: true, mode: 0o700 });
  try { writeFileSync(temporary, `${runStartedFrom(newest)}\n`, { mode: 0o600, flag: 'wx' }); renameSync(temporary, path); }
  finally { rmSync(temporary, { force: true }); }
}

function taskRuns(id) {
  try { return recentRuns(id, 8).map(({ notebookVersion: _none, ...run }) => run); } catch { return []; }
}

function jobView(job) {
  return {
    id: job.id, name: job.name, schedule: job.schedule, prompt: job.prompt, workspace: job.workspace,
    enabled: job.enabled, allowComputer: Boolean(job.allow_computer), nextRunAt: job.next_run_at, lastRunAt: job.last_run_at,
    lastStatus: job.last_status, lastError: typeof job.last_error === 'string' ? job.last_error : null, lastSession: job.last_session ?? null, runs: job.runs ?? 0, lastReport: lastReport(job.id),
    recentRuns: taskRuns(job.id), newResults: newResultCount(job.id), createdAt: job.created_at ?? null,
    ...(job.kind === 'health' ? { kind: 'health', health: healthOptionsView(job.health), lastHealth: job.last_health ?? null } : {}),
  };
}

function healthOptionsView(options) {
  const value = options && typeof options === 'object' ? options : {};
  return { checks: Array.isArray(value.checks) ? value.checks.filter(name => typeof name === 'string') : null,
    notify: ['changes', 'always', 'failures'].includes(value.notify) ? value.notify : 'changes',
    ...(Array.isArray(value.hosts) ? { hosts: value.hosts.filter(name => typeof name === 'string').slice(0, 50) } : {}) };
}

// A corrupt or locked schedule file yields an empty job list plus an `error`
// message for the renderer, rather than a rejected request.
function readJobViews() {
  try { return { jobs: readJobs().filter(job => !isBotJob(job)).map(jobView) }; }
  catch (error) { return { jobs: [], error: error.message }; }
}

export function scheduleView() {
  const status = schedulerStatus();
  return {
    scheduler: { running: status.running, here: Boolean(status.self), enabled: readTunables().tunables.schedulerEnabled,
      blocked: Boolean(status.blocked), reason: status.blocked ? status.reason ?? null : null },
    ...readJobViews(),
  };
}

export function createJobFromDesktop(fields, workspace) {
  if (!record(fields) || !shortText(fields.name, 200) || !shortText(fields.schedule, 200) || !shortText(fields.prompt, 8_000) ||
      typeof fields.allowComputer !== 'boolean') {
    throw new Error('Invalid scheduled task.');
  }
  addJob({ name: fields.name, schedule: fields.schedule, prompt: fields.prompt, allowComputer: fields.allowComputer, workspace });
  return scheduleView();
}

// action: pause | resume | remove | run | seen (the user looked at its runs) |
// edit (payload: { name, schedule, prompt, allowComputer }, checked as on
// creation; a health check takes name and schedule only) | make-bot (the
// task becomes a bot with the same id; the view's `bot` is its id).
export function jobActionFromDesktop(id, action, payload = null) {
  if (!shortText(id, 40) || !findJob(id) || isBotJob(findJob(id))) throw new Error('That scheduled task no longer exists.');
  if (action === 'edit') {
    const health = findJob(id).kind === 'health';
    if (!record(payload) || !shortText(payload.name, 200) || !shortText(payload.schedule, 200) ||
        (!health && (!shortText(payload.prompt, 8_000) || typeof payload.allowComputer !== 'boolean'))) {
      throw new Error('Invalid scheduled task.');
    }
    updateJob(id, health ? { name: payload.name, schedule: payload.schedule }
      : { name: payload.name, schedule: payload.schedule, prompt: payload.prompt, allowComputer: payload.allowComputer });
    return scheduleView();
  }
  if (action === 'make-bot') { botFromScheduledTask(id); return { ...scheduleView(), bot: id }; }
  if (action === 'seen') { markResultsSeen(id); return scheduleView(); }
  if (action === 'pause') setJobEnabled(id, false);
  else if (action === 'resume') setJobEnabled(id, true);
  // A run in progress is stopped with the task.
  else if (action === 'remove') removeScheduledJob(id);
  // A paused task runs once and stays paused.
  else if (action === 'run') queueJobRun(id);
  else throw new Error('Unknown scheduled task action.');
  return scheduleView();
}

export function skillsView() {
  return [...readBuiltInSkills(), ...readUserSkills()].map(skill => ({
    name: skill.name, description: skill.description || '', builtIn: Boolean(skill.builtIn), example: skill.example || '', content: skill.content,
    // Learned (or learning-updated) skills: origin, version and usage counts,
    // and for a /learn skill the document or page it was learned from.
    learned: skill.learned ? { origin: skill.learned.origin, version: skill.learned.version, uses: skill.learned.uses,
      successes: skill.learned.successes, failures: skill.learned.failures, lastUsed: skill.learned.last_used, updated: skill.learned.updated,
      source: skill.learned.source ?? '' } : null,
    stats: skill.learned ? null : statsFor(skill.name),
  }));
}

// The tool names a rule can name today: the built-in and feature tools, and
// a personal tool for each file in ~/.edith/tools (named after its file; the
// module is not loaded here, so a tool that names itself otherwise is missed
// and only draws a warning).
export function knownToolNames() {
  let personal = [];
  try {
    personal = readdirSync(TOOLS_DIR, { withFileTypes: true }).filter(entry => entry.isFile() && /\.m?js$/i.test(entry.name))
      .map(entry => entry.name.replace(/\.m?js$/i, ''));
  } catch {}
  return [...new Set([...TOOL_DEFINITIONS.map(definition => definition.function.name), PROPOSE_PLAN_NAME, ...personal])].sort();
}

export function permissionsView() {
  return { ...readApprovalRules(), tools: knownToolNames() };
}

const RULE_FIELDS = ['tool', 'decision', 'command', 'path', 'operation'];
export function addPermissionFromDesktop(rule) {
  if (!record(rule) || Object.keys(rule).some(key => !RULE_FIELDS.includes(key)) || Object.values(rule).some(value => !shortText(value, 1_000))) {
    throw new Error('Invalid approval rule.');
  }
  const clean = Object.fromEntries(Object.entries(rule).filter(([, value]) => value.trim() !== '').map(([key, value]) => [key, value.trim()]));
  const { warnings } = parseRules({ rules: [clean] });
  if (warnings.length) throw new Error(warnings[0].replace(/^approvals\.json rule 1 ignored: /, ''));
  addApprovalRule({ ...clean, note: ruleNote('Added in Settings') });
  return permissionsView();
}

export function removePermissionFromDesktop(index) {
  removeApprovalRule(index);
  return permissionsView();
}

// index, direction (up or down) and the rule's id as listed; a list that is
// out of date is refused by moveApprovalRule.
export function movePermissionFromDesktop(index, direction, id) {
  if (!Number.isSafeInteger(index) || !['up', 'down'].includes(direction) || typeof id !== 'string' || !/^[0-9a-f]{16}$/.test(id)) {
    throw new Error('Invalid rule move.');
  }
  moveApprovalRule(index, direction, id);
  return permissionsView();
}

function pricesConfigured() {
  const prices = readTunables().tunables.prices;
  return Number.isFinite(prices.input) && Number.isFinite(prices.output);
}

// One conversation's usage beside the totals for every period.
export function usageView(session) {
  const ledger = readUsageLedger();
  return {
    session, priced: pricesConfigured(),
    periods: Object.keys(USAGE_PERIODS).map(id => ({ id, label: USAGE_PERIODS[id].label, total: usageReport(id, { ledger }).totals })),
  };
}

// The Usage page: one period's totals, series and models.
export function usageReportView(period) {
  if (typeof period !== 'string' || !Object.hasOwn(USAGE_PERIODS, period)) throw new Error('Choose 24h, 7d, 30d or 90d.');
  return { ...usageReport(period), priced: pricesConfigured() };
}

// Settings, Custom tools: each file in ~/.edith/tools with its tool's name and
// effect, or why it did not load. Plain fields only; the modules stay here.
export async function customToolsSettingsView() {
  return { tools: customToolsView(await loadCustomTools()), folder: TOOLS_DIR };
}

export function diagnosticsView() {
  return { packs: listDebugPacks().slice(0, 12), logs: eventLogSummary(), folders: { debug: DEBUG_DIR, logs: LOG_DIR } };
}

const RUNS_SINCE_SHOWN = 5;

// The runs of every task and bot that started after `since` (ISO time),
// newest first, at most RUNS_SINCE_SHOWN: { jobId, name, bot, outcome,
// started, session }. Only the record's header is used: no report text.
function runsSince(jobs, since) {
  const runs = [];
  for (const job of jobs) {
    for (const name of runRecordNames(job.id).slice(-RUNS_SINCE_SHOWN)) {
      const started = runStartedFrom(name);
      if (started <= since) continue;
      let text = '';
      try { text = readFileSync(join(SCHEDULE_RUNS_DIR, job.id, name), 'utf8').slice(0, 2_000); } catch { continue; }
      const field = label => new RegExp(`^- ${label}: (.*)$`, 'm').exec(text)?.[1]?.trim() ?? null;
      const session = field('Session');
      runs.push({ jobId: job.id, name: job.name, bot: isBotJob(job), outcome: String(field('Outcome') ?? 'Unknown').slice(0, 40), started,
        session: session && session !== 'not saved' ? session : null });
    }
  }
  return runs.sort((a, b) => b.started.localeCompare(a.started)).slice(0, RUNS_SINCE_SHOWN);
}

// The small facts the welcome screen shows. since: when the user last saw
// it (an ISO time the renderer keeps); the runs after it are listed. Without
// one, the last day's.
export function overviewView(since = null, now = Date.now()) {
  // An unreadable schedule must not break the welcome screen; the schedule
  // page reports the error itself.
  let stored = [];
  try { stored = readJobs(); } catch {}
  const jobs = stored.filter(job => !isBotJob(job) && job.enabled && job.next_run_at).sort((a, b) => a.next_run_at.localeCompare(b.next_run_at));
  // Next up: a task or a bot, whichever runs first.
  const upcoming = stored.filter(job => job.enabled && job.next_run_at).sort((a, b) => a.next_run_at.localeCompare(b.next_run_at));
  const after = typeof since === 'string' && STARTED.test(since) ? since : new Date(now - 86_400_000).toISOString();
  return {
    next: upcoming[0] ? { name: upcoming[0].name, at: upcoming[0].next_run_at, bot: isBotJob(upcoming[0]), id: upcoming[0].id } : null,
    recentRuns: runsSince(stored, after),
    newResults: stored.filter(job => !isBotJob(job)).reduce((count, job) => count + (newResultCount(job.id) > 0 ? 1 : 0), 0),
    bots: stored.filter(isBotJob).length,
    memories: listMemories().length,
    skills: readBuiltInSkills().length + readUserSkills().length,
    // Optional packs this platform has; the renderer shows their pages
    // (Scripts) only when present. The script count comes from
    // scripts-data.js, loaded only with the pack.
    featurePacks: { windowsAdmin: windowsAdminAvailable() },
    nextJob: jobs[0] ? { name: jobs[0].name, at: jobs[0].next_run_at } : null,
    jobs: jobs.length,
  };
}
