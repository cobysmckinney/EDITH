// View data for the Activity drawer: pure functions (no DOM, no React), so
// they are unit-tested in Node.
import { activityLevel } from '../activity-event.js';
import { formatDate } from './date-format.js';

// A log line built from an `activity` event: its text, its level and when it
// happened. `now` stands in for events that carry no time of their own.
export function activityEntry(id, event, now) {
  return { id, role: 'ACTIVITY', text: String(event?.text ?? ''), level: activityLevel(event?.level),
    at: Number.isFinite(event?.at) ? event.at : now };
}

export const isProblem = entry => entry.level === 'warning' || entry.level === 'error';

// The log as the drawer shows it, newest first. `lines` is the list (only
// problems when filter is 'problems'), `details` the lines folded away, and
// `problems` how many warnings and errors there are.
export function logView(entries, filter = 'all') {
  const newest = entries.slice().reverse();
  const shown = newest.filter(entry => entry.level !== 'detail');
  const problems = shown.filter(isProblem);
  return { lines: filter === 'problems' ? problems : shown, details: newest.filter(entry => entry.level === 'detail'), problems: problems.length };
}

// A log line's first line is its title; the rest is shown smaller below it.
export function entryParts(text) {
  const [title, ...rest] = String(text ?? '').split('\n');
  return { title, detail: rest.join('\n') };
}

// "2:31 PM" for today, "Nov 24, 2:31 PM" for another day.
export function clockLabel(at, now = Date.now()) {
  if (!Number.isFinite(at)) return '';
  const time = new Date(at);
  const clock = formatDate(time, { hour: 'numeric', minute: '2-digit' });
  if (time.toDateString() === new Date(now).toDateString()) return clock;
  return `${formatDate(time, { month: 'short', day: 'numeric' })}, ${clock}`;
}

// The context meter's segments: each part's share of the request budget, so
// their widths add up to the percentage used.
export function contextSegments(request) {
  const parts = Array.isArray(request?.parts) ? request.parts : [];
  const total = parts.reduce((sum, part) => sum + (part.chars > 0 ? part.chars : 0), 0);
  const percent = Math.min(100, Math.max(0, Number(request?.percent) || 0));
  return parts.map(part => ({ id: part.id, label: part.label, tokens: part.tokens,
    width: total > 0 ? (Math.max(0, part.chars) / total) * percent : 0 }));
}

export function formatCost(cost) {
  if (!Number.isFinite(cost) || cost <= 0) return '$0.00';
  return `$${cost < 0.01 ? cost.toFixed(4) : cost.toFixed(2)}`;
}

// Share of the input tokens that came from the provider's cache, or null
// when nothing was sent yet.
export function cachedPercent(total) {
  return total?.input > 0 ? Math.round((total.cached / total.input) * 100) : null;
}
