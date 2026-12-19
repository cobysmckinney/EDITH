// What History shows of saved conversations: their groups (pinned ones first,
// then by period), each row's details and date, and the rows a search finds
// (title matches at once, words inside conversations from the main process).
// No React here, so it can be tested on its own.

import { formatDate } from './date-format.js';

import { chatsWithoutBots } from './bots-view.js';
import { chatStatusView } from './chat-store.js';

// Group live Wingman work with its existing History entry. A running
// request or unsent draft may have no saved session yet. Such entries
// only open their live work, never a file action on a made-up session id.
export function historyRows(sessions, list, bots, savedDraft) {
  const work = chatsWithoutBots(list, bots);
  const bySession = new Map(work.filter(item => item.sessionId).map(item => [item.sessionId, item]));
  // A manual save can share no record id with the live recovery slot.
  const byConversation = new Map(work.filter(item => item.conversationId).map(item => [item.conversationId, item]));
  const seen = new Set();
  const decorate = (item, chat) => {
    if (!chat) return item;
    seen.add(chat.id);
    const draft = savedDraft?.(chat.id);
    const preview = draft?.text?.trim() || (draft?.attachments?.length ? 'Unsent attachment' : '');
    const live = !chat.settled || Boolean(preview);
    const status = chatStatusView(chat);
    const label = live ? status.detail || status.label || (preview && 'Draft') : '';
    const group = !live ? '' : status.tone === 'attention' || status.tone === 'error' ? 'Needs you'
      : status.tone === 'working' ? 'In progress' : status.tone === 'done' ? 'New results' : preview ? 'Drafts' : '';
    // Unsaved idle messages in the foreground are already reachable on Wingman.
    if (!item && !group && !(live && !chat.active && (chat.sessionId || chat.customTitle))) return null;
    return { ...item, id: item?.id ?? chat.id, temporary: !item, workId: live ? chat.id : null, group, label,
      problem: status.tone === 'error',
      title: item?.title || ((chat.customTitle || chat.sessionId) && chat.title) || preview.slice(0, 90) || 'Wingman',
      savedAt: item?.savedAt ?? chat.lastActivity, kept: item?.kept ?? chat.kept,
      place: rowPlace({ done: !live, auto: chat.settledAuto, byWingman: chat.settledByModel }) };
  };
  const rows = sessions.map(item => decorate(item, byConversation.get(item.conversationId || item.id) ??
    bySession.get(item.ids?.find(id => bySession.has(id)) ?? item.id)));
  for (const chat of work) {
    if (seen.has(chat.id)) continue;
    const extra = decorate(null, chat);
    if (extra) rows.push(extra);
  }
  return rows;
}

const startOfDay = date => new Date(date.getFullYear(), date.getMonth(), date.getDate());
// Weeks start on Monday.
const startOfWeek = date => { const day = startOfDay(date); day.setDate(day.getDate() - ((day.getDay() + 6) % 7)); return day; };

// Today, Yesterday, This week, This month, then the month and year.
function periodOf(savedAt, now = new Date()) {
  const value = new Date(savedAt);
  if (Number.isNaN(value.getTime())) return 'Earlier';
  const today = startOfDay(now);
  const yesterday = new Date(today); yesterday.setDate(today.getDate() - 1);
  if (value >= today) return 'Today';
  if (value >= yesterday) return 'Yesterday';
  if (value >= startOfWeek(now)) return 'This week';
  if (value.getFullYear() === now.getFullYear() && value.getMonth() === now.getMonth()) return 'This month';
  return formatDate(value, { month: 'long', year: 'numeric' });
}

// Requests that need attention come first, then pinned and dated work.
export function groupHistory(items, now = new Date()) {
  const groups = new Map(['Needs you', 'In progress', 'New results', 'Drafts', 'Pinned'].map(name => [name, []]));
  for (const item of items) {
    const name = item.group || (item.kept ? 'Pinned' : periodOf(item.savedAt, now));
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push(item);
  }
  // Keep approvals and browser requests ahead of failures in the same group.
  groups.get('Needs you').sort((a, b) => Number(a.problem) - Number(b.problem));
  return [...groups].filter(([, rows]) => rows.length).map(([name, items]) => ({ name, items }));
}

// Month and day; the year too when it is not this year's.
export function rowDate(savedAt, now = new Date()) {
  const value = new Date(savedAt);
  if (Number.isNaN(value.getTime())) return '';
  return formatDate(value, { month: 'short', day: 'numeric', ...(value.getFullYear() !== now.getFullYear() ? { year: 'numeric' } : {}) });
}

const lastPart = path => String(path ?? '').replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? '';

// The folder it worked in (the chosen folder, else the workspace), its
// model and its length, as short texts. Missing ones are left out.
export function rowDetails(item) {
  const details = [];
  const folder = lastPart(item.directory || item.workspace);
  if (folder) details.push(folder);
  if (item.model) details.push(item.model);
  if (Number.isInteger(item.messageCount)) details.push(`${item.messageCount} ${item.messageCount === 1 ? 'message' : 'messages'}`);
  return details;
}

// Completed work keeps its reason. An unfinished item can be resumed.
export function rowPlace(chat) {
  if (!chat) return '';
  if (!chat.done) return 'Open';
  if (chat.auto) return 'Done automatically after idle days';
  return chat.byWingman ? 'Done by Wingman' : '';
}

// The line under the search field about the search inside conversations for
// this query: still indexing, or failed (the rows are then title matches only).
export function contentSearchNote(query, content) {
  if (!query.trim() || content?.query !== query) return '';
  if (content.failed) return 'Could not search inside conversations; showing title matches only.';
  return content.pending > 0 ? `Older conversations are still being indexed (${content.pending} left); results will fill in.` : '';
}

// The rows a search shows: titles that contain the query (at once), then
// conversations whose words match (content: the main process's results for
// this query), each with its snippet. Rows keep History's order.
export function searchRows(items, query, content = null) {
  const needle = query.trim().toLowerCase();
  if (!needle) return items;
  const snippets = new Map((content?.query === query ? content.results : []).map(result => [result.id, result.snippet]));
  return items.filter(item => (item.title || '').toLowerCase().includes(needle) || snippets.has(item.id))
    .map(item => (snippets.get(item.id) ? { ...item, snippet: snippets.get(item.id) } : item));
}

// The one History row for conversations that could not be read (#778), or
// '' when there are none: the same words the terminal's /sessions uses.
export { unreadableSessionsText } from '../../unreadable-sessions.js';
