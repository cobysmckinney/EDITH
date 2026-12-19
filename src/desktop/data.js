// Data for the desktop pages (memory, schedule, skills, permissions, usage,
// diagnostics), kept apart from Electron so it can be tested directly. Every
// write validates its input here; the renderer is never trusted.
import { isRecord as record } from '../is-record.js';
import { readdirSync, readFileSync } from 'node:fs';
import { writeWholeFile } from '../core/store.js';
import { join } from 'node:path';
import { listMemories, memoryRevision, saveMemoryAsync, deleteMemoryAsync, MEMORY_TYPES } from '../memory.js';
import { ownerOf, isBotId } from '../bot-tasks.js';
import { botKnowledge, withBotKnowledge } from '../bot-knowledge.js';
import { recallFilter } from '../learning/recall.js';
import { readJobs, addJobAsync, setJobEnabledAsync, queueJobRunAsync, findJob, isBotJob, updateJobAsync, isWaitingForNetwork, scheduleFileNotice, jobApprovalMode, jobRunMode } from '../schedule.js';
import { JOB_APPROVAL_MODES } from '../approval-wording.js';
import { listRunStems, listRuns, runStartedOf } from '../run-records.js';
import { readRunSummary, botFromScheduledTaskAsync } from '../bots.js';
import { schedulerStatus, removeScheduledJobAsync } from '../scheduler.js';
import { readBuiltInSkills, readUserSkills, loadCustomTools, customToolsView, customToolDefinitions } from '../extensions.js';
import { skillDisplay } from '../skill-display.js';
import { readApprovalRules, addApprovalRuleAsync, removeApprovalRuleAsync, moveApprovalRuleAsync, parseRules, ruleNote } from '../approvals.js';
import { TOOL_DEFINITIONS } from '../tool-definitions.js';
import { PROPOSE_PLAN_NAME } from '../agent/modes.js';
import { usageReport, readUsageLedger, USAGE_PERIODS } from '../usage.js';
import { listDebugPacks } from '../debug.js';
import { eventLogSummary } from '../event-log.js';
import { readTunables } from '../config.js';
import { statsFor } from './learning-data.js';
import { undoLearnedMemoryAsync } from '../learning/memory-undo.js';
import { listSessions } from '../sessions.js';
import { recordDiagnostic } from '../diagnostics.js';
import { windowsAdminAvailable } from '../features/windows-admin.js';
import { machinePolicy, SCHEDULE_BLOCKED } from '../machine-policy.js';
import { featureJobKind } from '../features/index.js';
import { SCHEDULE_RUNS_DIR, DEBUG_DIR, LOG_DIR, ATTACHMENTS_DIR, SUBAGENTS_DIR, TOOLS_DIR, DOWNLOADS_DIR } from '../constants.js';
import { DATA_DIR_LABEL } from '../data-dir.js';
import { OUTPUT_DIR } from '../output-files.js';

// A string no longer than limit: the check of every text field a page sends.
export const shortText = (value, limit) => typeof value === 'string' && value.length <= limit;

export const FOLDERS = { debug: DEBUG_DIR, logs: LOG_DIR, attachments: ATTACHMENTS_DIR, runs: SCHEDULE_RUNS_DIR, subagents: SUBAGENTS_DIR, tools: TOOLS_DIR,
  // Documents web_fetch saved, and full outputs of long commands.
  downloads: DOWNLOADS_DIR, outputs: OUTPUT_DIR,
};

// Never choose the library from the active chat. The user can change
// chats, or another window can remove the bot, while an editor is open.
export function forBot(action) {
  return (botId, ...args) => {
    if (botId !== null && (!isBotId(botId) || !isBotJob(findJob(botId)))) throw new Error('That bot is unavailable.');
    return withBotKnowledge(botId, () => action(...args));
  };
}

export function desktopFolder(name, botId = null) {
  if (name === 'skills' || name === 'memory') return forBot(() => botKnowledge()[name])(botId);
  if (botId !== null || !Object.hasOwn(FOLDERS, name)) throw new Error('Unknown folder.');
  return FOLDERS[name];
}

// The newest saved record of each conversation owned by this bot.
function memorySources(sessions) {
  const allowed = recallFilter();
  const sources = new Map();
  for (const entry of sessions) {
    const id = entry.conversationId || entry.id;
    if (!sources.has(id) && allowed(entry)) sources.set(id, entry);
  }
  return sources;
}

function learnedFromView(id, sessions) {
  if (!id) return null;
  const session = sessions.get(id);
  return { sessionId: session?.id ?? null, title: session ? String(session.title ?? '').slice(0, 120) : '' };
}

// Each memory with where it came from: who stated it (provenance), where it
// applies (project, application), whether a newer memory replaced it, and the
// conversation it was learned in. Skip scanning sessions when there is
// no learned memory to attribute.
export function memoriesView(sessions) {
  const records = listMemories();
  const sources = records.some(memory => memory.learned_from) ? memorySources(sessions ?? listSessions()) : null;
  return records.map(memory => ({
    name: memory.name, description: memory.description, type: memory.type, updated: memory.updated, content: memory.content,
    provenance: memory.provenance, project: memory.project ?? null, application: memory.application ?? null,
    observedAt: memory.observed_at ?? null, status: memory.status, replaces: memory.replaces ?? null, replacedBy: memory.replaced_by ?? null,
    learnedFrom: learnedFromView(memory.learned_from, sources), revision: memoryRevision(memory),
  })).sort((a, b) => b.updated.localeCompare(a.updated));
}

// Undo on a "Orion saved a memory" notice: version is the notice's.
export async function undoLearnedMemoryFromDesktop(name, version) {
  if (!shortText(name, 64) || !Number.isSafeInteger(version)) throw new Error('Invalid memory.');
  const result = await undoLearnedMemoryAsync(name, version);
  recordDiagnostic('learning_undo', { action: result.action });
  return result;
}

// fields.create: the page's Add form, whose name is made from what was typed.
// A name that is taken is refused here, since the page's list can be stale;
// without it the save is an edit of that memory.
// The writes below wait for another process's lock on their file without
// holding up the window (the store layer's updateAsync, #915).
export async function saveMemoryFromDesktop(fields, sessions) {
  if (!record(fields) || !['name', 'description', 'type', 'content'].every(key => shortText(fields[key], 10_000)) ||
      !['undefined', 'boolean'].includes(typeof fields.create) ||
      (fields.revision !== undefined && (typeof fields.revision !== 'string' || !/^[0-9a-f]{64}$/.test(fields.revision)))) {
    throw new Error('Invalid memory.');
  }
  if (!MEMORY_TYPES.includes(fields.type)) throw new Error('Choose a memory type.');
  const name = fields.name.trim();
  if (fields.create && listMemories().some(memory => memory.name === name)) {
    throw new Error(`A memory named ${name} already exists. Edit it, or choose another short name.`);
  }
  // What the user types or corrects on the Memory page is their own statement:
  // it may edit a memory they stated, and a later inference cannot overwrite it.
  await saveMemoryAsync({ name, description: fields.description, type: fields.type, content: fields.content, provenance: 'user-explicit' },
    { expectedRevision: fields.create ? null : fields.revision });
  return memoriesView(sessions);
}

export async function deleteMemoryFromDesktop(name, sessions, revision) {
  if (!shortText(name, 64)) throw new Error('Invalid memory name.');
  await deleteMemoryAsync(name, revision);
  return memoriesView(sessions);
}

// --- New results of scheduled tasks ------------------------------------------
// <runs>/<id>/.seen holds the start time of the newest run the user has looked
// at (expanding the task's row); later runs are new. A task never looked at
// has its newest run new, as a bot's chat is owed its newest report.

const STARTED = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const seenPath = id => join(SCHEDULE_RUNS_DIR, id, '.seen');

function seenThrough(id) {
  try { const value = readFileSync(seenPath(id), 'utf8').trim(); return STARTED.test(value) ? value : null; }
  catch { return null; }
}

// How many runs of the task the user has not looked at yet.
export function newResultCount(id, names = listRunStems(id)) {
  const starts = names.map(runStartedOf).filter(Boolean);
  const through = seenThrough(id);
  if (!through) return starts.length ? 1 : 0;
  return starts.filter(started => started > through).length;
}

// The user looked at the task's runs: every run so far is seen.
function markResultsSeen(id) {
  const newest = listRunStems(id).map(runStartedOf).find(Boolean);
  if (!newest) return;
  const path = seenPath(id);
  writeWholeFile(path, `${newest}\n`);
}

// The approval mode a job's unattended runs work in, for the Bots page
// editor: approvalMode is the job's own, or Works on its own for a job saved
// before it had one (approvalModeOwn false; jobRunMode). Direct jobs run no
// model and have none.
export function jobModeView(job) {
  if (job.kind && !isBotJob(job)) return {};
  const own = jobApprovalMode(job);
  return { approvalMode: jobRunMode(job), approvalModeOwn: Boolean(own) };
}

// A mode the editor sent: undefined (the field was not sent) or one of
// JOB_APPROVAL_MODES. Anything else is refused.
export function editorApprovalMode(value) {
  if (value === undefined) return undefined;
  if (!JOB_APPROVAL_MODES.includes(value)) throw new Error('Invalid approval mode.');
  return value;
}

// The schedule remains editable. While a machine policy pauses all runs,
// neither a queued slot nor a stale network wait is a promise to run.
export function jobTimingView(job, policy = machinePolicy()) {
  const paused = Boolean(policy.disableScheduledRuns);
  return { enabled: job.enabled, nextRunAt: paused ? null : job.next_run_at, lastRunAt: job.last_run_at,
    waitingForNetwork: !paused && isWaitingForNetwork(job), ...(paused ? { runsDisabled: true } : {}) };
}

function jobView(job) {
  // One listing per task covers its latest report, history and unread count.
  const names = listRunStems(job.id);
  const runs = names.slice(0, 8).map(stem => readRunSummary(job.id, stem));
  return {
    id: job.id, name: job.name, schedule: job.schedule, prompt: job.prompt, workspace: job.workspace,
    ...(job.ownerBotId ? { botId: job.ownerBotId } : {}),
    ...jobTimingView(job),
    lastStatus: job.last_status, lastError: typeof job.last_error === 'string' ? job.last_error : null, lastSession: job.last_session ?? null, runs: job.runs ?? 0,
    lastReport: (runs[0]?.report ?? '').slice(0, 1_500), recentRuns: runs.filter(Boolean),
    newResults: job.ownerBotId ? 0 : newResultCount(job.id, names), createdAt: job.created_at ?? null,
    ...jobModeView(job), ...(job.kind ? directJobView(job) : {}),
  };
}

// A direct (model-free) job: its kind and what that kind's feature shows of
// it (jobKinds[kind].view, src/features/index.js).
function directJobView(job) {
  let extra = {};
  try { extra = featureJobKind(job.kind)?.view?.(job) ?? {}; } catch { /* the job still lists */ }
  return { ...(extra && typeof extra === 'object' ? extra : {}), kind: job.kind };
}

// A corrupt or locked schedule file yields an empty job list plus an `error`
// message for the renderer, rather than a rejected request.
function readJobViews() {
  try { return { jobs: readJobs().filter(job => !isBotJob(job)).map(jobView) }; }
  catch (error) { return { jobs: [], error: error.message }; }
}

// A damaged schedule.json that was set aside (#778): { kept, at, folder },
// the copy's file name, when it was set aside and the data folder's name,
// or null. The Schedule and Bots pages show a quiet banner for it.
function scheduleFileView() {
  try {
    const notice = scheduleFileNotice();
    return notice ? { kept: notice.kept, at: notice.at, folder: DATA_DIR_LABEL } : null;
  } catch { return null; }
}

// Whether the scheduler runs, and where. The Bots view needs only this part.
export function schedulerView(policy = machinePolicy()) {
  if (policy.disableScheduledRuns) {
    return { running: false, here: false, enabled: false, blocked: true, runsDisabled: true,
      reason: SCHEDULE_BLOCKED, fileNotice: scheduleFileView() };
  }
  const status = schedulerStatus();
  return { running: status.running, here: Boolean(status.self), enabled: readTunables().tunables.schedulerEnabled,
    blocked: Boolean(status.blocked), reason: status.blocked ? status.reason ?? null : null, fileNotice: scheduleFileView() };
}

export function scheduleView() {
  // The jobs first: reading them sets a damaged file aside, which the scheduler view then reports.
  const jobs = readJobViews();
  return { scheduler: schedulerView(), ...jobs };
}

export function desktopTask(fields) {
  if (!record(fields) || !shortText(fields.name, 200) || !shortText(fields.schedule, 200) || !shortText(fields.prompt, 8_000)) {
    throw new Error('Invalid scheduled task.');
  }
  const { name, schedule, prompt } = fields;
  return { name, schedule, prompt, approvalMode: editorApprovalMode(fields.approvalMode) };
}

export async function createJobFromDesktop(fields, workspace) {
  const task = desktopTask(fields);
  if (fields.botId != null && !isBotId(fields.botId)) throw new Error('Invalid bot for this task.');
  await addJobAsync({ ...task, botId: fields.botId, workspace });
  return scheduleView();
}

// action: pause | resume | remove | run | seen (the user looked at its runs) |
// edit (payload: { name, schedule, prompt, approvalMode? }, checked as on
// creation; a direct job, which runs without a model, takes name and
// schedule only) | make-bot (the
// task becomes a bot with the same id; the view's `bot` is its id).
export async function jobActionFromDesktop(id, action, payload = null) {
  const job = shortText(id, 40) && findJob(id);
  if (!job || isBotJob(job)) throw new Error('That scheduled task no longer exists.');
  if (action === 'edit') {
    const direct = Boolean(job.kind);
    if (!record(payload) || !shortText(payload.name, 200) || !shortText(payload.schedule, 200) ||
        (!direct && !shortText(payload.prompt, 8_000))) {
      throw new Error('Invalid scheduled task.');
    }
    await updateJobAsync(id, direct ? { name: payload.name, schedule: payload.schedule }
      : { name: payload.name, schedule: payload.schedule, prompt: payload.prompt, approvalMode: editorApprovalMode(payload.approvalMode) });
    return scheduleView();
  }
  if (action === 'make-bot') { await botFromScheduledTaskAsync(id); return { ...scheduleView(), bot: id }; }
  if (action === 'seen') { markResultsSeen(id); return scheduleView(); }
  if (action === 'pause') await setJobEnabledAsync(id, false);
  else if (action === 'resume') await setJobEnabledAsync(id, true);
  // A run in progress is stopped with the task.
  else if (action === 'remove') await removeScheduledJobAsync(id, (_, current) => {
    // A task may have been promoted to a bot while waiting for the lock.
    if (isBotJob(current)) throw new Error('That scheduled task is now a bot. Open Manage bots to review it.');
  });
  // A paused task runs once and stays paused.
  else if (action === 'run') await queueJobRunAsync(id);
  else throw new Error('Unknown scheduled task action.');
  return scheduleView();
}

// title and summary are for people (#753, src/skill-display.js); the model
// reads the name, description and content.
export function skillsView() {
  return [...readBuiltInSkills(), ...readUserSkills()].map(skill => ({
    name: skill.name, description: skill.description || '', ...skillDisplay(skill),
    builtIn: Boolean(skill.builtIn), example: skill.example || '', content: skill.content,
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
  // The request is checked at once; the save waits for another process's
  // lock without holding up the window, and resolves the new view.
  return addApprovalRuleAsync({ ...clean, note: ruleNote('Added in Settings') }).then(() => permissionsView());
}

// index and the rule's id as listed; a list that is out of date is refused
// by removeApprovalRule. Resolves the new view.
export function removePermissionFromDesktop(index, id) {
  if (!Number.isSafeInteger(index) || typeof id !== 'string' || !/^[0-9a-f]{16}$/.test(id)) throw new Error('Invalid rule removal.');
  return removeApprovalRuleAsync(index, id).then(() => permissionsView());
}

// index, direction (up or down) and the rule's id as listed; a list that is
// out of date is refused by moveApprovalRule. Resolves the new view.
export function movePermissionFromDesktop(index, direction, id) {
  if (!Number.isSafeInteger(index) || !['up', 'down'].includes(direction) || typeof id !== 'string' || !/^[0-9a-f]{16}$/.test(id)) {
    throw new Error('Invalid rule move.');
  }
  return moveApprovalRuleAsync(index, direction, id).then(() => permissionsView());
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

// The loaded custom tools' definitions, for what Settings, Subagents says
// about a personal subagent that lists one (src/desktop/subagents-data.js).
export async function loadedCustomToolDefinitions() {
  return customToolDefinitions(await loadCustomTools());
}

export function diagnosticsView() {
  return { packs: listDebugPacks().slice(0, 12), logs: eventLogSummary(), folders: { debug: DEBUG_DIR, logs: LOG_DIR }, dataFolder: DATA_DIR_LABEL };
}

const RUNS_SINCE_SHOWN = 5;

// The runs of every task and bot that started after `since` (ISO time),
// newest first, at most RUNS_SINCE_SHOWN: { jobId, name, bot, outcome,
// started, session }. No report text.
function runsSince(jobs, since) {
  const runs = [];
  for (const job of jobs) {
    for (const run of listRuns(job.id, RUNS_SINCE_SHOWN)) {
      if (!run.started || !STARTED.test(run.started) || run.started <= since) continue;
      runs.push({ jobId: ownerOf(job) ?? job.id, name: job.name, bot: Boolean(ownerOf(job)), outcome: run.outcome, started: run.started, session: run.session });
    }
  }
  return runs.sort((a, b) => b.started.localeCompare(a.started)).slice(0, RUNS_SINCE_SHOWN);
}

// The small facts the welcome screen shows. since: when the user last saw
// it (an ISO time the renderer keeps); the runs after it are listed. Without
// one, the last day's.
export function overviewView(since = null, now = Date.now(), policy = machinePolicy()) {
  // An unreadable schedule must not break the welcome screen; the schedule
  // page reports the error itself.
  let stored = [];
  try { stored = readJobs(); } catch {}
  // Next up: a task or a bot, whichever runs first.
  const upcoming = policy.disableScheduledRuns ? [] : stored.filter(job => job.enabled && job.next_run_at).sort((a, b) => a.next_run_at.localeCompare(b.next_run_at));
  const after = typeof since === 'string' && STARTED.test(since) ? since : new Date(now - 86_400_000).toISOString();
  return {
    next: upcoming[0] ? { name: upcoming[0].name, at: upcoming[0].next_run_at, bot: Boolean(ownerOf(upcoming[0])), id: ownerOf(upcoming[0]) ?? upcoming[0].id } : null,
    recentRuns: runsSince(stored, after),
    newResults: stored.filter(job => !ownerOf(job)).reduce((count, job) => count + (newResultCount(job.id) > 0 ? 1 : 0), 0),
    memories: listMemories().length,
    // The user's own skills, which the welcome brief counts (#753).
    personalSkills: readUserSkills().length,
    // Optional packs this platform has; the renderer shows their pages
    // (Scripts, Changes) only when present.
    featurePacks: { windowsAdmin: windowsAdminAvailable() },
    ...(policy.managed ? { policy } : {}),
  };
}
