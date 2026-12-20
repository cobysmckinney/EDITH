// Pure helpers for showing one run ("turn") of Orion's work in the desktop
// conversation: which entries belong to the run, which of them are work
// (reasoning, tool steps and the interim text between them) and which are
// the answer, and the labels for the rows. The folded summary line and the
// live status line are in chat-store.js (foldSummary, liveLabel).

import { REPLY_ROLES } from '../../ui-roles.js';

// Roles that belong to the run they arrive in. Everything else (the user's
// message, errors, system notices) stays a standalone conversation message.
export const TURN_ROLES = new Set([...REPLY_ROLES, 'THINKING', 'STEP']);
const WORK_ROLES = new Set(['THINKING', 'STEP']);

// Consecutive entries of the same run render as one turn. Groups from the
// previous call whose entries are unchanged are reused as-is, so memoized
// turns that did not change keep identical props while another one streams.
export function groupByTurn(entries, previous = []) {
  const groups = [];
  for (const entry of entries) {
    const last = groups.at(-1);
    if (entry.turnId && last?.turnId === entry.turnId) last.entries.push(entry);
    else if (entry.turnId) groups.push({ turnId: entry.turnId, entries: [entry] });
    else groups.push({ entry });
  }
  return groups.map((group, index) => sameGroup(previous[index], group) ? previous[index] : group);
}

// Restored conversations can have several pieces of prose separated by
// tool activity. Offer Repeat on the last piece of the same exchange only.
export function restoredRequest(groups, index) {
  const reply = at => REPLY_ROLES.includes(groups[at]?.entry?.role);
  if (!reply(index) || reply(index + 1)) return null;
  let at = index - 1;
  while (reply(at)) at--;
  const request = groups[at]?.entry;
  return request?.role === 'HISTORY' ? request : null;
}

function sameGroup(old, group) {
  if (!old) return false;
  if (!group.turnId) return old.entry === group.entry;
  return old.turnId === group.turnId && old.entries.length === group.entries.length &&
    old.entries.every((entry, index) => entry === group.entries[index]);
}

// When a run ends, steps of that run still marked running were interrupted
// (stopped, or their result never arrived). Returns the same array when
// nothing changes.
export function settleRunningSteps(entries, turnId) {
  if (!entries.some((entry) => entry.role === 'STEP' && entry.status === 'running' && entry.turnId === turnId)) return entries;
  return entries.map((entry) => entry.role === 'STEP' && entry.status === 'running' && entry.turnId === turnId
    ? { ...entry, status: 'stopped', summary: entry.summary || 'stopped',
      // Output seen before the stop stays readable in the row's details.
      ...(entry.live ? { detail: entry.detail || entry.live } : {}), live: undefined } : entry);
}

// A subagent's steps by their parent step's id (the delegate_task row they
// nest under). Returns the same empty map when no step has a parent.
const NO_CHILDREN = new Map();
export function childSteps(entries) {
  if (!entries.some((entry) => entry.parent)) return NO_CHILDREN;
  const children = new Map();
  for (const entry of entries) {
    if (entry.role !== 'STEP' || !entry.parent) continue;
    if (!children.has(entry.parent)) children.set(entry.parent, []);
    children.get(entry.parent).push(entry);
  }
  return children;
}

// Keeps at most `limit` entries, dropping the oldest.
export function appendCapped(entries, entry, limit = 200) {
  return [...entries.slice(-(limit - 1)), entry];
}

// A reply's entries without its artifact cards, which are shown on their own
// under the answer. Returns the same array when there are none.
export function replyFlow(entries) {
  return entries.some((entry) => entry.role === 'ARTIFACT') ? entries.filter((entry) => entry.role !== 'ARTIFACT') : entries;
}

// Everything up to the last reasoning block or step is work; what follows it
// is the answer. Interim text such as "Let me check the files" is work.
export function splitTurn(entries) {
  let lastWork = -1;
  entries.forEach((entry, index) => { if (WORK_ROLES.has(entry.role)) lastWork = index; });
  return { work: entries.slice(0, lastWork + 1), answer: entries.slice(lastWork + 1) };
}

export function formatElapsed(ms) {
  const seconds = Math.max(1, Math.round(ms / 1000));
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

// A step's time, from one second up (#742): a quicker step shows none.
export function formatStepDuration(ms) {
  return Number.isFinite(ms) && ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : '';
}

// A reasoning block lasts until the next entry of its run arrives, or until
// `endAt` (the run's end, or now while it is still the latest entry).
export function thinkingDuration(entries, index, endAt) {
  const next = entries[index + 1];
  return (next ? next.at : endAt) - entries[index].at;
}
