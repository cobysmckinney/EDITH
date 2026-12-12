// Pure view logic for the Bots page, kept out of JSX so it can be tested in Node.
import { outcomeTone } from '../../outcomes.js';
import { outcomeTagClass, toneTagClass, RUNNING_TAG, PAUSED_TAG } from './outcome-tags.js';
import { filterByWords } from './search-view.js';
import { diffCounts } from './learning-view.js';
import { NETWORK_WAIT_LABEL } from './schedule-view.js';

// The tone of a run outcome: good, warn, bad or stopped (src/outcomes.js).
export const runTone = outcome => outcomeTone(outcome);

// The row tag for a bot ({ label, className, error? }), or null when idle and healthy.
export function botStatus(bot) {
  if (!bot || typeof bot !== 'object') return null;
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

// The bots the Bots page's search keeps: by name, mission and when they run.
export function filterBots(bots, query, describe = spec => spec) {
  return filterByWords(bots, query, bot => [bot?.name, bot?.mission, botScheduleText(bot, describe)]);
}

// --- A bot's chat ------------------------------------------------------------
// Each bot has one chat (ChatSummary.botId). It opens from the bot's row, so
// it is left out of the chat sections.

const isBot = (bots, id) => Array.isArray(bots) && bots.some(bot => bot.id === id);

// The open chat with a bot, or null. list: ChatSummary[].
export function botChatOf(list, botId) {
  return (Array.isArray(list) ? list : []).find(summary => summary.botId === botId) ?? null;
}

// The chats the sidebar's chat sections show. A chat whose bot was deleted
// stays, as an ordinary chat. bots: null while they are still loading.
export function chatsWithoutBots(list, bots) {
  return (Array.isArray(list) ? list : []).filter(summary => !summary.botId || (bots !== null && bots !== undefined && !isBot(bots, summary.botId)));
}

// What the bot's chat adds to its sidebar row, or null when it adds nothing.
function botChatView(chat) {
  if (!chat) return null;
  if (chat.status === 'awaiting_approval') return { tone: 'attention', sub: chat.promptKind && chat.promptKind !== 'confirm' ? 'Needs your answer' : 'Needs approval' };
  if (chat.status === 'working') return { tone: 'working', sub: 'Working in chat' };
  if (chat.status === 'error') return { tone: 'error', sub: 'Needs attention' };
  if (chat.status === 'done') return { tone: 'unread', sub: 'New in chat' };
  return null;
}

// How many bots have a chat that waits on the user: an approval or question,
// a problem, or a result not looked at yet. These chats show only on their
// bot's row, so the Bots heading carries the count while the rows are folded away.
export function botChatsWaiting(bots, list) {
  return (Array.isArray(bots) ? bots : []).filter(bot => ['attention', 'error', 'unread'].includes(botChatView(botChatOf(list, bot.id))?.tone)).length;
}

// Starters for an empty chat with a bot: { label, text }. They fill the
// composer; nothing is sent until the user sends it.
export function botChatStarters(bot) {
  const starters = [];
  if (bot?.runs > 0) starters.push({ label: 'What did you find last run?', text: 'What did you find on your last run?' });
  starters.push({ label: 'Do your task now', text: typeof bot?.teachPrompt === 'string' ? bot.teachPrompt : 'Carry out your mission now with me watching.' });
  starters.push({ label: 'Change how you work', text: 'From now on, ' });
  if (bot?.notebook) starters.push({ label: 'What have you learned?', text: 'What have you learned about this task so far?' });
  return starters;
}

// The newest run with a report, for the intro of a bot's chat, or null.
export function latestReport(bot) {
  return (Array.isArray(bot?.recentRuns) ? bot.recentRuns : []).find(run => run && typeof run.report === 'string' && run.report.trim()) ?? null;
}

const SIDEBAR_TONE = { Running: 'working', Paused: 'paused', Queued: 'idle' };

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

// A bot's row in the sidebar: { tone, sub }. The tone is attention, working,
// paused, error, warn, unread or idle; `when` formats an ISO time ("in 2
// hours"). chat: the bot's open chat (ChatSummary), when it has one; a chat
// that waits on the user or works comes before the bot's own run status. A
// report waiting for the chat comes before everything but a run in progress
// and a run that went wrong (whose label says more).
export function botSidebarView(bot, when = iso => iso, chat = null) {
  const fromChat = botChatView(chat);
  if (fromChat && fromChat.tone !== 'unread' && fromChat.tone !== 'error') return fromChat;
  const status = botStatus(bot);
  if (fromChat && status?.label !== 'Running') return fromChat;
  if (waitingReports(bot) && (!status || status.label === 'Paused' || status.label === 'Queued')) return { tone: 'unread', sub: waitingReportsText(bot) };
  if (status) {
    const tone = SIDEBAR_TONE[status.label] ?? (status.className.includes('rose') ? 'error' : 'warn');
    return { tone, sub: status.label };
  }
  if (bot?.enabled && bot.nextRunAt) return { tone: 'idle', sub: `Next ${when(bot.nextRunAt)}` };
  if (bot?.lastRunAt) return { tone: 'idle', sub: `Last ran ${when(bot.lastRunAt)}` };
  return { tone: 'idle', sub: bot?.schedule ? 'Not run yet' : 'On demand' };
}

// --- Notebook history ---------------------------------------------------------

// Who wrote a notebook version, in words. when: formats an ISO time.
export function notebookAuthorText(entry, when = iso => iso) {
  switch (entry?.by) {
    case 'run': return entry.run ? `Unattended run of ${when(entry.run)}` : 'Unattended run';
    case 'chat': return 'The bot, in its chat';
    case 'review': return 'Review of the chat';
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
