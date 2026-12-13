// Data for the desktop Bots page, kept apart from Electron so it can be
// tested directly. Every write validates its input here; the renderer is
// never trusted.
import { isRecord as record } from '../is-record.js';
import {
  listBots, findBot, createBotAsync, updateBotAsync, queueBotRunAsync, deleteBotAsync, writeNotebookAsync, restorePreviousNotebookAsync, restoreNotebookVersionAsync, notebookHistory,
  notebookInfo, recentRuns, botTeachPrompt, unreportedRuns, unreportedRunCount, markRunsReportedAsync, runReportPost,
  MAX_NOTEBOOK_CHARS, MAX_MISSION_CHARS, isBotId,
} from '../bots.js';
import { isWaitingForNetwork } from '../schedule.js';
import { listSessions } from '../sessions.js';
import { schedulerView, shortText, jobModeView, editorApprovalMode } from './data.js';

export const validBotId = isBotId;

// The saved conversation a bot's chat reopens: the newest session recorded
// from that chat (features/bots.js saves the bot's id with it), or null.
export function botChatSession(id) {
  if (!validBotId(id)) return null;
  try { return listSessions().find(session => session.botChat === id)?.id ?? null; }
  catch { return null; }
}

// What the chat manager (chats.js) needs for a bot's chat: the bot's name,
// the conversation its chat last had, and the run reports the chat is owed.
export const botChatDirectory = Object.freeze({
  find(id) {
    if (!validBotId(id)) return null;
    try { const bot = findBot(id); return bot ? { id: bot.id, name: bot.name } : null; }
    catch { return null; }
  },
  session: botChatSession,
  reports: id => (validBotId(id) && findBot(id) ? unreportedRuns(id) : { runs: [], earlier: 0 }),
  post: runReportPost,
  // Resolves once the marker is saved, or could not be: the chat remembers
  // what it was given either way (chat.reportedRuns), so a failed save only
  // costs a repeated report after a restart.
  async reported(id, started) {
    if (!validBotId(id) || !findBot(id)) return false;
    try { await markRunsReportedAsync(id, started); return true; } catch { return false; }
  },
});

// History without what belongs to a bot: the conversation of its chat and the
// sessions of its unattended runs are reached from the bot (its chat, its run
// history), for as long as the bot exists. sessions: listSessions() metadata.
export function withoutBotSessions(sessions) {
  let ids;
  try { ids = new Set(listBots().map(bot => bot.id)); } catch { return sessions; }
  if (!ids.size) return sessions;
  return sessions.filter(session => !ids.has(session.botChat) && !ids.has(session.scheduled));
}

// How many run reports wait for the bot's chat (0 when that cannot be read).
function waitingReports(id) {
  try { return unreportedRunCount(id); } catch { return 0; }
}

function botView(bot) {
  const notebook = notebookInfo(bot.id);
  return {
    id: bot.id, name: bot.name, mission: bot.prompt, schedule: bot.schedule ?? null, workspace: bot.workspace,
    enabled: bot.enabled, nextRunAt: bot.next_run_at, lastRunAt: bot.last_run_at, waitingForNetwork: isWaitingForNetwork(bot),
    lastStatus: bot.last_status, lastError: typeof bot.last_error === 'string' ? bot.last_error : null,
    lastSession: bot.last_session ?? null, runs: bot.runs ?? 0, createdAt: bot.created_at ?? null, ...jobModeView(bot),
    notebook: notebook.text, notebookUpdated: notebook.updated, notebookHasPrevious: notebook.hasPrevious,
    recentRuns: recentRuns(bot.id, 8), teachPrompt: botTeachPrompt(),
    // Run reports the bot's chat has not been given yet (it gets them when it opens).
    unreadReports: waitingReports(bot.id),
  };
}

// A corrupt or locked schedule file yields an empty list plus an `error`.
export function botsView() {
  const limits = { notebook: MAX_NOTEBOOK_CHARS, mission: MAX_MISSION_CHARS };
  // The bots first: reading them sets a damaged schedule file aside, which the scheduler view then reports.
  let bots;
  try { bots = { bots: listBots().map(botView) }; }
  catch (error) { bots = { bots: [], error: error.message }; }
  return { scheduler: schedulerView(), ...bots, limits };
}

function checkFields(fields) {
  if (!record(fields) || !shortText(fields.name, 200) || !shortText(fields.mission, MAX_MISSION_CHARS) ||
      !(fields.schedule === null || shortText(fields.schedule, 200))) {
    throw new Error('Invalid bot.');
  }
}

// The schedule file is changed with the *Async writers: waiting for its
// lock (a run, the scheduler) never holds up the window (#915).
export async function createBotFromDesktop(fields, workspace) {
  checkFields(fields);
  const bot = await createBotAsync({ name: fields.name, mission: fields.mission, schedule: fields.schedule, workspace, approvalMode: editorApprovalMode(fields.approvalMode) });
  return { ...botsView(), created: bot.id };
}

// action: run | pause | resume | remove | edit (payload: fields) |
// notebook (payload: text) | restore-notebook (payload: null, or the version
// of the notebook a chat notice was about, when its Undo asks) |
// restore-notebook-version (payload: a version number from the history)
export async function botActionFromDesktop(id, action, payload) {
  if (!validBotId(id) || !findBot(id)) throw new Error('That bot no longer exists.');
  if (action === 'run') await queueBotRunAsync(id);
  else if (action === 'pause') await updateBotAsync(id, { enabled: false });
  else if (action === 'resume') await updateBotAsync(id, { enabled: true });
  else if (action === 'remove') await deleteBotAsync(id);
  else if (action === 'edit') {
    checkFields(payload);
    await updateBotAsync(id, { name: payload.name, mission: payload.mission, schedule: payload.schedule, approvalMode: editorApprovalMode(payload.approvalMode) });
  } else if (action === 'notebook') {
    if (!shortText(payload, MAX_NOTEBOOK_CHARS + 1_000)) throw new Error('Invalid notebook.');
    await writeNotebookAsync(id, payload, { by: 'user' });
  } else if (action === 'restore-notebook') {
    if (payload !== null && payload !== undefined && !Number.isSafeInteger(payload)) throw new Error('Invalid notebook version.');
    await restorePreviousNotebookAsync(id, { expect: payload ?? null });
  } else if (action === 'restore-notebook-version') {
    if (!Number.isSafeInteger(payload) || payload < 1) throw new Error('Invalid notebook version.');
    await restoreNotebookVersionAsync(id, payload);
  } else throw new Error('Unknown bot action.');
  return botsView();
}

// The notebook history of one bot, newest first (notebookHistory in
// src/bots.js): who wrote each version and when, its text, and the line diff
// from the version before it.
export function notebookHistoryView(id) {
  if (!validBotId(id) || !findBot(id)) throw new Error('That bot no longer exists.');
  return notebookHistory(id).map(({ version, at, by, run, from, chars, diff, text }) =>
    ({ version, at, by, run: run ?? null, from: from ?? null, chars, diff, text }));
}
