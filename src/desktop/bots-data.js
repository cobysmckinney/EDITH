// Data for the desktop Bots page, kept apart from Electron so it can be
// tested directly. Every write validates its input here; the renderer is
// never trusted.
import { isRecord as record } from '../is-record.js';
import {
  listBots, botRemovalCheck, findBot, createBotAsync, updateBotAsync, changeBotComputer, queueBotRunAsync, deleteBotAsync, writeNotebookAsync, restorePreviousNotebookAsync, restoreNotebookVersionAsync, notebookHistory,
  readNotebook, notebookInfo, recentRuns, botTeachPrompt, unreportedRuns, unreportedRunCount, markRunsReportedAsync, runReportPost,
  MAX_NOTEBOOK_CHARS, MAX_MISSION_CHARS, isBotId,
} from '../bots.js';
import { intactJobs, readJobs } from '../schedule.js';
import { ownerOf } from '../bot-tasks.js';
import { MAX_INVITES, ORION_BOT, botRosterHandles, botMentions } from '../bot-mentions.js';
import { botComputer, checkBotFolder, computerSettings, checkProfileKey } from '../bot-computer.js';
import { hasBotProfile } from './browser-profiles.js';
import { listSessions } from '../sessions.js';
import { desktopTask, schedulerView, shortText, jobModeView, jobTimingView, editorApprovalMode } from './data.js';

export const validBotId = isBotId;
export const computerFor = id => id == null ? null : botComputer(findBot(id));

function defaultFolder(bot) {
  const { folder } = botComputer(bot);
  if (folder) return checkBotFolder(folder);
  // An older bot's workspace was only for unattended runs. Its messages
  // still use the folder the user selected, or Orion's default.
  return bot.computer && bot.workspace !== process.cwd() ? bot.workspace : null;
}

export function botFolder(id) {
  if (id === null) return process.cwd();
  const bot = findBot(id);
  return defaultFolder(bot) ?? bot.workspace;
}

// The saved conversation a bot's chat reopens: the newest session recorded
// from that chat (features/bots.js saves the bot's id with it), or null.
export function botChatSession(id) {
  if (!validBotId(id)) return null;
  try { return listSessions().find(session => session.botChat === id)?.id ?? null; }
  catch { return null; }
}

// Resolve from one current directory snapshot, before accepting the
// message. Only the composer supplies ids. Model text, browser hand-backs,
// slash commands and unattended tasks can never start a board.
export function invitedBots(text, sender, ids) {
  if (!Array.isArray(ids) || !ids.length || ids.length > MAX_INVITES) throw new Error('Check the bots mentioned in your message.');
  const bots = listBots(intactJobs() ?? []);
  const roster = botRosterHandles(bots);
  const lead = roster.find(bot => bot.id === (sender ?? ORION_BOT.id));
  const peers = roster.filter(member => member !== lead);
  const { invited } = botMentions(text, peers);
  if (!lead || invited.length !== ids.length || invited.some(({ id }, index) => id !== ids[index])) {
    throw new Error('The bot list changed. Check your @mentions and try again.');
  }
  const members = invited.map(({ id, name, handle }) => {
    const profile = bots.find(bot => bot.id === id);
    if (!profile) return { id, name, handle };
    let directory;
    try { directory = defaultFolder(profile) ?? profile.workspace; }
    catch { throw new Error('A mentioned bot’s folder is unavailable. Check its Computer in Manage bots.'); }
    return { id, name, handle, directory, mission: profile.prompt, notebook: readNotebook(id) };
  });
  return { lead, members, text: text.trim() };
}

// What the chat manager (chats.js) needs for a bot's chat: the bot's name,
// the conversation its chat last had, and the run reports the chat is owed.
export const botChatDirectory = Object.freeze({
  invitedBots,
  ids() {
    const jobs = intactJobs();
    return jobs && new Set(listBots(jobs).map(bot => bot.id));
  },
  find(id) {
    if (!validBotId(id)) return null;
    try { const bot = findBot(id); return bot ? { id: bot.id, name: bot.name } : null; }
    catch { return null; }
  },
  defaultFolder(id) {
    const bot = findBot(id);
    if (!bot) throw new Error('This bot is unavailable. Check Manage bots.');
    try { return defaultFolder(bot); }
    catch { throw new Error('This bot’s folder is unavailable. Open Manage, then Computer to check it.'); }
  },
  session: botChatSession,
  reports: id => (validBotId(id) && findBot(id) ? unreportedRuns(id) : { runs: [], earlier: 0 }),
  post: runReportPost,
  // The chat remembers delivery in memory and with its saved conversation.
  // A restored chat can retry a failed marker without repeating the report.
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
  try { ids = new Set(readJobs().filter(ownerOf).map(job => job.id)); } catch { return sessions; }
  if (!ids.size) return sessions;
  return sessions.filter(session => !ids.has(session.botChat) && !ids.has(session.scheduled));
}

// How many run reports wait for the bot's chat (0 when that cannot be read).
function waitingReports(id, jobs) {
  try { return unreportedRunCount(id, jobs); } catch { return 0; }
}

function botView(bot, jobs) {
  const notebook = notebookInfo(bot.id);
  let folderUnavailable = false;
  if (bot.computer?.ownFolder) {
    try { defaultFolder(bot); } catch { folderUnavailable = true; }
  }
  return {
    id: bot.id, name: bot.name, mission: bot.prompt, schedule: bot.schedule ?? null, workspace: bot.workspace,
    ...jobTimingView(bot), computer: computerSettings(bot), ...(folderUnavailable ? { folderUnavailable } : {}),
    lastStatus: bot.last_status, lastError: typeof bot.last_error === 'string' ? bot.last_error : null,
    lastSession: bot.last_session ?? null, runs: bot.runs ?? 0, createdAt: bot.created_at ?? null, ...jobModeView(bot),
    ...(hasBotProfile(bot.computer?.key) ? { hasPrivateBrowser: true } : {}),
    notebook: notebook.text, notebookRevision: notebook.revision, notebookUpdated: notebook.updated, notebookHasPrevious: notebook.hasPrevious,
    recentRuns: recentRuns(bot.id, 8, jobs), teachPrompt: botTeachPrompt(),
    // Run reports the bot's chat has not been given yet (it gets them when it opens).
    unreadReports: waitingReports(bot.id, jobs),
  };
}

// A corrupt or locked schedule file yields an empty list plus an `error`.
export function botsView() {
  const limits = { notebook: MAX_NOTEBOOK_CHARS, mission: MAX_MISSION_CHARS };
  // The bots first: reading them sets a damaged schedule file aside, which the scheduler view then reports.
  let bots;
  try {
    const jobs = readJobs();
    bots = { bots: listBots(jobs).map(bot => botView(bot, jobs)) };
  }
  catch (error) { bots = { bots: [], error: error.message }; }
  return { scheduler: schedulerView(), ...bots, limits, workspace: process.cwd() };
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
  const firstTask = fields.firstTask == null ? null : desktopTask(fields.firstTask);
  if (firstTask && (fields.firstTask.botId != null || fields.schedule !== null)) throw new Error('Invalid starter task.');
  const bot = await createBotAsync({ name: fields.name, mission: fields.mission, schedule: fields.schedule, workspace,
    computer: fields.computer, approvalMode: editorApprovalMode(fields.approvalMode), firstTask });
  return { ...botsView(), created: bot.id };
}

// A task can arrive (or be replaced) while a profile is closing. Check
// before each destructive step, including inside the schedule write lock.
// Only the host ever knows which browser profile to clear.
function validRemoval(review) {
  if (review == null) return true;
  if (!record(review) || typeof review.clearBrowser !== 'boolean' || !Number.isSafeInteger(review.tasks)) return false;
  const ids = review.taskIds;
  return ids === undefined || (Array.isArray(ids) && ids.length === review.tasks && ids.every(validBotId));
}

async function removeBot(bot, review, closeBot, clearBotProfile) {
  if (!validRemoval(review)) throw new Error('Invalid bot removal.');
  const profile = review?.clearBrowser ? checkProfileKey(bot.computer?.key) : null;
  if (profile && !clearBotProfile) throw new Error('The bot’s browser is unavailable.');
  const check = botRemovalCheck(bot, review, profile);
  check();
  await closeBot?.(bot.id);
  if (profile) {
    check();
    await clearBotProfile(profile);
  }
  try { await deleteBotAsync(bot.id, check); }
  catch (error) {
    if (!profile) throw error;
    throw new Error('The separate browser was cleared. ' + error.message, { cause: error });
  }
}

// The editor sends the revision it opened. Older callers send just the
// text or version number. The notebook store checks the revision under lock.
function notebookRevision(payload) {
  if (!record(payload)) return null;
  if (!Number.isSafeInteger(payload.revision) || payload.revision < 0) throw new Error('Invalid notebook revision.');
  return payload.revision;
}

export async function botActionFromDesktop(id, action, payload, { checkIdle, computerChanged, closeBot, clearBotProfile } = {}) {
  const bot = validBotId(id) && findBot(id);
  if (!bot) throw new Error('That bot no longer exists.');
  if (action === 'run') await queueBotRunAsync(id);
  else if (action === 'pause') await updateBotAsync(id, { enabled: false });
  else if (action === 'resume') await updateBotAsync(id, { enabled: true });
  else if (action === 'remove') {
    await removeBot(bot, payload, closeBot, clearBotProfile);
  } else if (action === 'computer') {
    const updated = await changeBotComputer(id, payload, checkIdle);
    computerChanged?.(defaultFolder(updated));
  } else if (action === 'timing') {
    if (payload !== null && !shortText(payload, 200)) throw new Error('Invalid schedule.');
    await updateBotAsync(id, { schedule: payload });
  } else if (action === 'profile') {
    checkFields({ ...payload, schedule: null });
    await updateBotAsync(id, { name: payload.name, mission: payload.mission, approvalMode: editorApprovalMode(payload.approvalMode) });
  } else if (action === 'edit') {
    checkFields(payload);
    await updateBotAsync(id, { name: payload.name, mission: payload.mission, schedule: payload.schedule, approvalMode: editorApprovalMode(payload.approvalMode) });
  } else if (action === 'notebook') {
    const text = record(payload) ? payload.text : payload;
    if (!shortText(text, MAX_NOTEBOOK_CHARS + 1_000)) throw new Error('Invalid notebook.');
    await writeNotebookAsync(id, text, { by: 'user' }, notebookRevision(payload));
  } else if (action === 'restore-notebook') {
    if (payload !== null && payload !== undefined && !Number.isSafeInteger(payload)) throw new Error('Invalid notebook version.');
    await restorePreviousNotebookAsync(id, { expect: payload ?? null });
  } else if (action === 'restore-notebook-version') {
    const version = record(payload) ? payload.version : payload;
    if (!Number.isSafeInteger(version) || version < 1) throw new Error('Invalid notebook version.');
    await restoreNotebookVersionAsync(id, version, notebookRevision(payload));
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
