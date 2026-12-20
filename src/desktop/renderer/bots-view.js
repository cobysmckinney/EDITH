// Pure view logic for the Bots page, kept out of JSX so it can be tested in Node.
import { outcomeTone } from '../../outcomes.js';
import { outcomeTagClass, toneTagClass, RUNNING_TAG, PAUSED_TAG } from './outcome-tags.js';
import { filterByWords } from './search-view.js';
import { diffCounts } from './learning-view.js';
import { NETWORK_WAIT_LABEL, isHealthJob, healthOptionsText } from './schedule-view.js';
import { formatDate, formatTime } from './date-format.js';
import { chatStatusView, chatTitle } from './chat-store.js';
import { ORION_BOT, botRosterHandles } from '../../bot-mentions.js';
import { MAIN_BOT, botExpression } from './bot-appearance.js';
import { BOT_STARTERS, DEFAULT_MISSION } from './bot-editor.js';

// The tone of a run outcome: good, warn, bad or stopped (src/outcomes.js).
export const runTone = outcome => outcomeTone(outcome);

// The row tag for a bot ({ label, className, error? }), or null when idle and healthy.
export function botStatus(bot) {
  if (!bot || typeof bot !== 'object') return null;
  if (bot.runsDisabled) return { label: 'Paused by administrator', className: PAUSED_TAG };
  if (bot.lastStatus === 'running') return { label: 'Running', className: RUNNING_TAG };
  if (!bot.enabled) return { label: 'Paused', className: PAUSED_TAG };
  if (bot.waitingForNetwork) return { label: NETWORK_WAIT_LABEL, className: RUNNING_TAG };
  const tone = bot.lastStatus ? runTone(bot.lastStatus) : 'good';
  if (tone === 'bad') {
    const error = typeof bot.lastError === 'string' && bot.lastError.trim() ? bot.lastError.trim() : '';
    return { label: bot.lastStatus, className: outcomeTagClass(bot.lastStatus), ...(error ? { error } : {}) };
  }
  if (tone !== 'good') return { label: bot.lastStatus, className: outcomeTagClass(bot.lastStatus) };
  if (bot.nextRunAt && !bot.schedule) return { label: 'Queued', className: toneTagClass('good') };
  return null;
}

// "Weekdays at 8:00 AM" or "On demand".
export function botScheduleText(bot, describe = spec => spec) {
  return bot?.schedule ? describe(bot.schedule) : 'On demand';
}

// Build the sidebar, profile tabs and timetable together. A missing
// specialist during a refresh never reassigns its tasks to Orion.
export function botRoster(data, jobs) {
  const mainBot = { ...orion, workspace: data?.workspace, tasks: [] };
  const bots = data && (Array.isArray(data.bots) ? data.bots : []).map(bot => ({ ...bot, tasks: [] }));
  const profiles = [mainBot, ...(bots ?? [])];
  const members = botRosterHandles(bots);
  const byId = new Map(profiles.map((bot, i) => {
    const { handle } = members[i];
    bot.handle = handle;
    if (handle.includes('~')) bot.qualifiedName = `${bot.name} (@${handle})`;
    return [bot.id, bot];
  }));
  const entries = botListEntries(bots, jobs);
  for (const entry of entries) {
    const { item, type } = entry;
    entry.owner = type === 'bot' ? item : byId.get(item.botId ?? MAIN_BOT);
    if (type === 'task') entry.owner?.tasks.push(item);
  }
  mainBot.recentRuns = mainBot.tasks.flatMap(task => (task.recentRuns ?? []).map(run => ({ ...run, taskName: task.name, taskId: task.id })))
    .sort((a, b) => (b.started ?? '').localeCompare(a.started ?? '')).slice(0, 8);
  mainBot.unreadReports = mainBot.tasks.reduce((sum, task) => sum + (task.newResults || 0), 0);
  return { bots, mainBot, entries, profiles };
}

export const taskCount = bot => (bot.tasks?.length ?? 0) + Number(Boolean(bot.schedule));

export function taskCountText(bot, empty = 'No scheduled tasks') {
  const count = taskCount(bot);
  return count === 0 ? empty : count === 1 ? '1 task' : `${count} tasks`;
}

// Derive the welcome brief from the live roster. In particular, a task
// converted to a bot keeps its id but immediately gets a different owner.
const RUN_TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;
export function welcomeSchedule({ entries, profiles }, since, now = Date.now()) {
  let next = null;
  for (const { item, owner } of entries) {
    if (!owner || !item.enabled || !RUN_TIME.test(item.nextRunAt) || (next && item.nextRunAt >= next.at)) continue;
    next = { name: item.name, at: item.nextRunAt, bot: owner.id !== MAIN_BOT, id: owner.id };
  }
  const after = RUN_TIME.test(since) ? since : new Date(now - 86_400_000).toISOString();
  const recentRuns = [];
  // Each profile already holds the eight newest results across its tasks.
  for (const profile of profiles) {
    const bot = profile.id !== MAIN_BOT;
    for (const { started, session, outcome, taskName, taskId } of profile.recentRuns ?? []) {
      if (!RUN_TIME.test(started) || started <= after) continue;
      recentRuns.push({ jobId: bot ? profile.id : taskId, name: taskName ?? profile.name, bot, outcome, started, session });
    }
  }
  recentRuns.sort((a, b) => b.started.localeCompare(a.started));
  return { next, recentRuns: recentRuns.slice(0, 5) };
}

// --- All tasks and Upcoming ---------------------------------------------------
// A bot and a scheduled task stay two things in schedule.json, each with its
// own tools and its own view from main (api.bots.view, api.schedule). The
// directory lists both. Only bots appear in the sidebar.

// The entries of the one list: { type: 'bot' | 'task', id, item }, the bots
// first, then the tasks, each in its store's order. An id listed twice (a
// task made a bot between the two reads) appears once, as the bot.
export function botListEntries(bots, jobs) {
  const seen = new Set();
  const entries = [];
  for (const [type, list] of [['bot', bots], ['task', jobs]]) {
    for (const item of Array.isArray(list) ? list : []) {
      if (!item || typeof item !== 'object' || typeof item.id !== 'string' || seen.has(item.id)) continue;
      seen.add(item.id);
      entries.push({ type, id: item.id, item });
    }
  }
  return entries;
}

// What an entry is, in a word or two: Bot, Scheduled task or Health check.
export function entryKindLabel(entry) {
  if (entry?.type === 'bot') return 'Bot';
  return isHealthJob(entry?.item) ? 'Health check' : 'Scheduled task';
}

export function entryLearningText(entry) {
  if (entry?.type === 'bot' || entry?.item?.botId) return 'learns from each run';
  return isHealthJob(entry?.item) ? '' : 'learns from each run: off';
}

// The full description for tooltips and search, including the learning mode.
export function entryKindText(entry) {
  return [entryKindLabel(entry), entryLearningText(entry)].filter(Boolean).join(' · ');
}

// A leading @ chooses owners. Instructions can mention someone else, so
// only the remaining words search the text of a task or profile.
function searchByOwner(rows, query, fields) {
  const text = typeof query === 'string' ? query.trimStart().normalize('NFKC') : '';
  const token = /^@(\S*)\s*/u.exec(text);
  if (!token) return filterByWords(rows, text, fields);
  const prefix = token[1].toLowerCase();
  const owned = (rows ?? []).filter(row => row.owner?.handle?.toLowerCase().startsWith(prefix));
  return filterByWords(owned, text.slice(token[0].length), fields);
}

// The entries the Bots page's search keeps: by name, what each does, when
// it runs and what it is.
export function filterEntries(entries, query, describe = spec => spec) {
  return searchByOwner(entries, query, ({ type, item, owner }) => [item?.name, owner?.name,
    type === 'bot' ? item?.mission : isHealthJob(item) ? healthOptionsText(item) : item?.prompt,
    type === 'bot' ? botScheduleText(item, describe) : item?.schedule ? describe(item.schedule) : '',
    entryKindText({ type, item })]);
}

const DAY_MS = 86_400_000;
const startOfDay = time => { const day = new Date(time); day.setHours(0, 0, 0, 0); return day.getTime(); };

// The heading of a day in Upcoming: Today, Tomorrow, the weekday within the
// week, else the date (with the year when it is not this year's).
export function upcomingDayLabel(time, now = Date.now()) {
  const today = startOfDay(now);
  const days = Math.round((startOfDay(time) - today) / DAY_MS);
  if (days <= 0) return 'Today';
  if (days === 1) return 'Tomorrow';
  if (days < 7) return formatDate(new Date(time), { weekday: 'long' });
  const sameYear = new Date(time).getFullYear() === new Date(now).getFullYear();
  return formatDate(new Date(time), sameYear ? { day: 'numeric', month: 'long' } : { day: 'numeric', month: 'long', year: 'numeric' });
}

// The Upcoming view: every bot and task that is on and has a next run,
// soonest first, by day: [{ date, day, entries: [{ id, type, name, at, time, kind }] }].
// A run that is due already (queued, or missed and about to run) is Today's.
export function upcomingDays(entries, now = Date.now()) {
  const due = (Array.isArray(entries) ? entries : [])
    .map(entry => ({ entry, at: Date.parse(entry?.item?.nextRunAt ?? '') }))
    .filter(({ entry, at }) => entry?.item?.enabled && Number.isFinite(at))
    .sort((a, b) => a.at - b.at);
  const days = [], today = startOfDay(now);
  for (const { entry, at } of due) {
    // The local date stays the same when "Tomorrow" becomes "Today".
    const date = Math.max(today, startOfDay(at));
    if (days.at(-1)?.date !== date) days.push({ date, day: upcomingDayLabel(date, now), entries: [] });
    days.at(-1).entries.push({ id: entry.id, type: entry.type, name: entry.item.name, at: entry.item.nextRunAt,
      time: formatTime(at), owner: entry.owner, kind: entry.owner?.qualifiedName ?? entry.owner?.name ?? entryKindLabel(entry) });
  }
  return days;
}

const SIDEBAR_TONE = { Running: 'working', Paused: 'paused', Queued: 'idle' };

function runStatusLine(item, status, when, empty) {
  if (status) return { tone: SIDEBAR_TONE[status.label] ?? (status.className.includes('rose') ? 'error' : 'warn'), sub: status.label };
  if (item?.enabled && item.nextRunAt) return { tone: 'idle', sub: `Next ${when(item.nextRunAt)}` };
  if (item?.lastRunAt) return { tone: 'idle', sub: `Last ran ${when(item.lastRunAt)}` };
  return { tone: 'idle', sub: empty };
}

const isBot = (bots, id) => Array.isArray(bots) && bots.some(bot => bot.id === id);

// The bot whose chat opens once the Bots page editor has saved, or null to
// stay on the page. A save that made a bot opens its chat: "Create bot" (a
// new bot) and "Save as a bot" (a task made a bot, as the task's "Make this
// a bot" did); any other save stays. entry: what the editor changed ('new',
// or { type, id }); made: what bots.create (created: the new bot's id) or
// make-bot (bot: its id) answered, or null when the save made no bot.
export function botChatAfterSave(entry, made) {
  if (!made) return null;
  const id = value => (typeof value === 'string' && value ? value : null);
  if (entry === 'new') return id(made.created);
  if (entry?.type !== 'task') return null;
  return id(made.bot) ?? entry.id;
}

// The open chat with a bot, or null. list: ChatSummary[].
export function botChatOf(list, botId) {
  return (Array.isArray(list) ? list : []).find(summary => summary.botId === botId) ?? null;
}

// A bound conversation can arrive before the profile. Never label it
// Orion unless a successful read confirmed the specialist is gone.
export function botForSummary(summary, bots, error) {
  if (!summary?.botId) return null;
  return bots?.find(bot => bot.id === summary.botId) ?? (bots && !error ? null
    : { id: summary.botId, name: 'Bot', profileStatus: error ? 'Profile unavailable' : 'Loading profile…' });
}

// A deleted specialist's messages become general work. Keep them separate
// while the directory is still loading.
export function chatsWithoutBots(list, bots) {
  return (Array.isArray(list) ? list : []).filter(summary => !summary.botId || (bots !== null && bots !== undefined && !isBot(bots, summary.botId)));
}

// Orion is the existing general assistant. Only specialists need a job
// record. Return to the same conversation even when another one finishes.
export const orion = ORION_BOT;

// The library API names the main bot with null. Only its changes affect
// the overview, whether the library is a page or a bot settings tab.
const unchanged = () => {};
export function libraryOwnerProps(id, onChanged = unchanged) {
  return id === MAIN_BOT ? { botId: null, onChanged } : { botId: id, onChanged: unchanged };
}

export function mainConversation(list, bots, selected, previous) {
  const regular = chatsWithoutBots(list, bots);
  const shown = regular.find(chat => chat.id === selected);
  // A completed conversation opened explicitly stays selected. Work
  // that finished automatically while we were away can move out of view.
  const last = regular.find(chat => chat.id === previous?.id && (!chat.settled || previous.settled));
  return shown ?? last ?? regular.filter(chat => !chat.settled)
    .reduce((recent, chat) => !recent || chat.lastActivity > recent.lastActivity ? chat : recent, null);
}

// A bot can still have several live conversations after an upgrade or a
// notification. Offer pending work and drafts without scanning saved data.
export function otherBotWork(list, bots, primary, savedDraft) {
  const items = [];
  for (const chat of chatsWithoutBots(list, bots)) {
    if (chat.id === primary?.id) continue;
    const draft = savedDraft?.(chat.id);
    const unsent = draft?.text?.trim() || (draft?.attachments?.length ? 'Attachment' : '');
    if (chat.settled && !unsent) continue;
    const status = chatStatusView(chat);
    const rank = ['attention', 'error', 'working', 'done'].indexOf(status.tone);
    if (rank < 0 && !unsent && !chat.kept) continue;
    items.push({ id: chat.id, title: chatTitle(chat), label: status.label || (unsent ? 'Draft' : 'Pinned'),
      rank: rank < 0 ? 4 : rank, at: chat.lastActivity || chat.createdAt || 0 });
  }
  return items.sort((a, b) => a.rank - b.rank || b.at - a.at);
}

// There is one stop per bot, independent of how many chats are open.
export function botForShortcut(bots, selected = MAIN_BOT, action, index) {
  const ids = [MAIN_BOT, ...(bots ?? []).map(bot => bot.id)];
  if (action === 'chat-number') return ids[index] ?? null;
  const step = action === 'previous-chat' ? -1 : 1;
  return ids[(Math.max(0, ids.indexOf(selected)) + step + ids.length) % ids.length];
}

// Enter opens the first match. Prefer the bot a person named over
// another bot whose instructions happen to mention that name.
export function findBots(main, bots, query) {
  const profiles = [main, ...(bots ?? [])];
  const text = query.trim().normalize('NFKC').toLowerCase();
  if (!text) return profiles;
  const handles = botRosterHandles(bots);
  const matches = profiles.map((bot, i) => {
    const name = bot.name.normalize('NFKC').toLowerCase();
    const handle = '@' + handles[i].handle.toLowerCase();
    const rank = name === text || handle === text ? 0 : name.startsWith(text) || handle.startsWith(text) ? 1 : name.includes(text) ? 2 : 3;
    return { bot, name, handle, rank, owner: handles[i] };
  });
  return searchByOwner(matches, text, row => [row.name, row.handle, row.bot.mission])
    .sort((a, b) => a.rank - b.rank).map(row => row.bot);
}

// Browser handoffs and live approval prompts take priority over run times.
// Inactive rows can mention a draft without persisting it in preferences.
export function botPresence(bot, chat, when, draft) {
  const main = bot.id === MAIN_BOT;
  const { tone, sub } = botSidebarView(bot, when, chat);
  const state = chat?.browserPaused && tone === 'working' ? 'waiting' : botExpression(tone, chat?.phase);
  const fallback = main ? (chat?.sessionId || chat?.customTitle ? chatTitle(chat) : 'How can I help?') : bot.mission;
  if (tone === 'idle' && (draft?.text?.trim() || draft?.attachments?.length)) {
    return { tone, state, sub: draft.text?.trim().slice(0, 100) || 'Attachment', draft: true };
  }
  return { tone, state, sub: (!sub || sub === 'On demand') && fallback ? fallback : sub };
}

// Name the status as well as the current step. The icon-only sidebar
// exposes the same information, including drafts and pins.
export function botRowLabel(bot, chat, presence, age) {
  const { draft, sub, tone } = presence;
  return [bot.qualifiedName ?? bot.name, bot.id === MAIN_BOT && 'Main bot', age, draft && 'Draft', sub,
    tone === 'working' && sub !== 'Working' && sub !== 'Running' && 'Working', chat?.kept && 'Pinned'].filter(Boolean).join(', ');
}

// Follow the saved instructions so renaming a bot keeps its suggestions,
// and a different job never inherits prompts just because of its name.
export function botChatStarters(bot) {
  const template = BOT_STARTERS.find(item => item.instructions === bot?.mission);
  const starters = template?.starter ? [template.starter] : [];
  if (bot?.runs > 0) starters.push({ icon: 'history', label: 'Last report', text: 'What did you find on your last run?' });
  if (bot?.mission === DEFAULT_MISSION) starters.push({ icon: 'layers', label: 'Plan a task', text: 'Help me plan ' });
  else starters.push({ icon: 'play', label: 'Work with me', text: bot?.teachPrompt || 'Walk me through your work and ask me about any decisions.' });
  starters.push({ icon: 'memory', label: 'Set a preference', text: 'From now on, ' });
  if (bot?.notebook) starters.push({ icon: 'library', label: 'What you learned', text: 'What have you learned from working with me?' });
  return starters;
}

// The newest run with a report, for the intro of a bot's chat, or null.
export function latestReport(bot) {
  return (Array.isArray(bot?.recentRuns) ? bot.recentRuns : []).find(run => run && typeof run.report === 'string' && run.report.trim()) ?? null;
}

// How many run reports wait for the bot's chat (BotView.unreadReports): the
// chat is given them when it opens.
export function waitingReports(bot) {
  return Number.isInteger(bot?.unreadReports) && bot.unreadReports > 0 ? bot.unreadReports : 0;
}

// "New report" or "3 new reports", or '' when none waits.
export function waitingReportsText(bot) {
  const count = waitingReports(bot);
  return count === 0 ? '' : count === 1 ? 'New report' : `${count} new reports`;
}

// A direct request takes priority over the schedule. A running job takes
// priority over an earlier reply. Paused bots can still have new reports.
export function botSidebarView(bot, when = iso => iso, chat = null) {
  const { tone, detail, label } = chatStatusView(chat);
  const main = bot?.id === MAIN_BOT;
  const status = main || bot?.profileStatus ? null : botStatus(bot);
  const running = bot?.tasks?.find(task => task.lastStatus === 'running');
  if (running && tone !== 'working' && tone !== 'attention') return { tone: 'working', sub: running.name };
  if (bot?.folderUnavailable && tone === 'idle' && status?.label !== 'Running') return { tone: 'error', sub: 'Check working folder' };
  if (tone === 'done' && status?.label !== 'Running') return { tone: 'unread', sub: main ? label : 'New reply' };
  if (main || tone === 'working' || tone === 'attention' || (tone === 'error' && status?.label !== 'Running')) return { tone, sub: detail || label };
  if (waitingReports(bot) && (!status || status.label === 'Paused' || status.label === 'Queued')) return { tone: 'unread', sub: waitingReportsText(bot) };
  if (bot?.tasks?.length && (!status || status.label === 'Paused')) {
    const next = [bot, ...bot.tasks].filter(task => task.enabled && task.nextRunAt)
      .sort((a, b) => a.nextRunAt.localeCompare(b.nextRunAt))[0];
    if (next) return runStatusLine(next, null, when, '');
  }
  return runStatusLine(bot, status, when, bot?.schedule ? 'Not run yet' : 'On demand');
}

// --- Notebook history ---------------------------------------------------------

// Who wrote a notebook version, in words. when: formats an ISO time.
export function notebookAuthorText(entry, when = iso => iso) {
  switch (entry?.by) {
    case 'run': return entry.run ? `Unattended run of ${when(entry.run)}` : 'Unattended run';
    case 'chat': return 'The bot, from your messages';
    case 'review': return 'Message review';
    case 'user': return 'You, on this page';
    case 'undo': return 'Undo last change';
    case 'restore': return Number.isSafeInteger(entry.from) ? `Restored version ${entry.from}` : 'Restored an earlier version';
    case 'earlier': return 'Before history was kept';
    default: return 'Unknown';
  }
}

// "+3 −1" for a version's diff, or '' without one.
export function diffCountText(diff) {
  if (typeof diff !== 'string' || !diff) return '';
  const { added, removed } = diffCounts(diff);
  return `+${added} −${removed}`;
}
