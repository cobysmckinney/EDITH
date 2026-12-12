// What History shows of saved conversations: their groups (pinned ones first,
// then by period), each row's details and date, and the rows a search finds
// (title matches at once, words inside conversations from the main process).
// No React here, so it can be tested on its own.

import { formatDate } from './date-format.js';

// Pinned is "kept" in code and stored data.
const KEPT_GROUP = 'Pinned';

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

// [{ name, items }]: pinned conversations first, then each period in the
// order the (newest-first) items reach it. Empty groups are left out.
export function groupHistory(items, now = new Date()) {
  const groups = new Map();
  const add = (name, item) => { if (!groups.has(name)) groups.set(name, []); groups.get(name).push(item); };
  const kept = items.filter(item => item.kept);
  if (kept.length) groups.set(KEPT_GROUP, kept);
  for (const item of items) if (!item.kept) add(periodOf(item.savedAt, now), item);
  return [...groups].map(([name, entries]) => ({ name, items: entries }));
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

// Where a conversation is, beside its row: 'In Chats' while a chat in the
// sidebar has it, 'Done automatically after idle days' when it went to
// History by itself, 'Done by Wingman' when Wingman marked it Done (#748),
// '' otherwise. chat: { done, auto, byWingman } or undefined.
export function rowPlace(chat) {
  if (!chat) return '';
  if (!chat.done) return 'In Chats';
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
// '' when there are none. unreadable: main's { count, folder }.
export function unreadableSessionsText(unreadable) {
  const count = Number.isSafeInteger(unreadable?.count) && unreadable.count > 0 ? unreadable.count : 0;
  if (!count) return '';
  const folder = typeof unreadable.folder === 'string' && unreadable.folder ? unreadable.folder : 'sessions/unreadable';
  return `${count} ${count === 1 ? 'conversation' : 'conversations'} could not be read (kept in ${folder})`;
}
