// Pure view logic for scheduled tasks, which the Bots page lists with the
// bots (#757), kept out of JSX so it can be tested in Node.
import { INTERVAL, ONE_TIME, nextRunAfter, sameSchedule } from '../../schedule-spec.js';
import { isFailure } from '../../outcomes.js';
import { toneTagClass } from './outcome-tags.js';
import { formatDate, formatTime } from './date-format.js';
import { readStoredText, writeStoredText } from './stored-flag.js';

// --- A schedule's text and the When fields (the Bots page's editor) -------------

export const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

// Read the same shapes for the row label and the editor. Keep custom cron as typed.
export function describeSchedule(spec) {
  const { kind, every, unit, at, time, day } = whenFromSchedule(spec);
  if (kind === 'interval') {
    const label = { m: 'minute', h: 'hour', d: 'day' }[unit];
    return Number(every) === 1 ? `Every ${label}` : `Every ${Number(every)} ${label}s`;
  }
  if (kind === 'cron' || kind === 'manual') return spec;
  const date = new Date(at || '2000-01-01T' + time);
  if (!Number.isFinite(date.getTime())) return spec;
  if (kind === 'once') return `Once, ${formatDate(date, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}`;
  const label = kind === 'daily' ? 'Every day' : kind === 'weekly' ? `${DAYS[Number(day)]}s` : 'Weekdays';
  return `${label} at ${formatTime(date)}`;
}

// A name or instructions edit keeps the existing slot, even for an interval.
// Paused jobs and completed one-offs may have no next run at all.
export function schedulePreview(spec, item, now = Date.now()) {
  if (!spec) return {};
  try {
    const same = item && sameSchedule(spec, item.schedule);
    const at = same ? Date.parse(item.nextRunAt) : nextRunAfter(spec, now);
    if (!same && !at) return { error: 'Choose a date and time in the future.' };
    if (!Number.isFinite(at) || item?.runsDisabled || (item?.schedule && !item.enabled)) return {};
    return { at, text: formatDate(at, { weekday: 'short', month: 'short', day: 'numeric',
      year: new Date(at).getFullYear() === new Date(now).getFullYear() ? undefined : 'numeric',
      hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }) };
  } catch (error) { return { error: error.message }; }
}

// The schedule text for the When fields; null for "only when I run it".
export function scheduleFrom(form) {
  const [hour, minute] = (form.time || '08:00').split(':').map(Number);
  switch (form.kind) {
    case 'manual': return null;
    case 'weekdays': return `${minute} ${hour} * * 1-5`;
    case 'daily': return `${minute} ${hour} * * *`;
    case 'weekly': return `${minute} ${hour} * * ${form.day}`;
    case 'interval': return `every ${form.every}${form.unit}`;
    case 'once': return form.at ? `at ${form.at.replace('T', ' ')}` : '';
    default: return form.cron.trim();
  }
}

export const DEFAULT_WHEN = { kind: 'weekdays', time: '08:00', day: '1', every: '2', unit: 'h', at: '', cron: '' };

// When-fields form state for an existing schedule text (null: manual).
export function whenFromSchedule(spec) {
  if (!spec) return { ...DEFAULT_WHEN, kind: 'manual' };
  const pad = value => String(value).padStart(2, '0');
  const every = INTERVAL.exec(spec);
  if (every) return { ...DEFAULT_WHEN, kind: 'interval', every: every[1], unit: every[2][0].toLowerCase() };
  const cron = /^(\d{1,2}) (\d{1,2}) \* \* (\*|1-5|[0-6])$/.exec(spec);
  if (cron) {
    const time = `${pad(cron[2])}:${pad(cron[1])}`;
    if (cron[3] === '*') return { ...DEFAULT_WHEN, kind: 'daily', time };
    if (cron[3] === '1-5') return { ...DEFAULT_WHEN, kind: 'weekdays', time };
    return { ...DEFAULT_WHEN, kind: 'weekly', time, day: cron[3] };
  }
  const once = ONE_TIME.exec(spec);
  if (once) return { ...DEFAULT_WHEN, kind: 'once', at: `${once[1]}T${pad(once[2])}:${once[3]}` };
  return { ...DEFAULT_WHEN, kind: 'cron', cron: spec };
}

// --- The scheduler line and the background offer ------------------------------

const OFFER_KEY = 'orion.backgroundOffer';

// The offer is made once: dismissing it (or turning it on) keeps it away.
export function backgroundOfferDismissed(storage = globalThis.localStorage) {
  return readStoredText(OFFER_KEY, null, storage) === 'dismissed';
}
export function dismissBackgroundOffer(storage = globalThis.localStorage) {
  writeStoredText(OFFER_KEY, 'dismissed', storage);
}

function text(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : '';
}

// --- A damaged schedule.json (#778) --------------------------------------------

const FILE_NOTICE_KEY = 'orion.scheduleFileNotice';

// The quiet banner for a schedule.json that could not be read and was set
// aside (main's scheduler.fileNotice: { kept, at, folder }), or '' for none.
// The tasks go on from the last good copy, so nothing needs doing at once.
export function scheduleFileNoticeText(notice) {
  const kept = text(notice?.kept);
  if (!kept) return '';
  const at = Date.parse(notice.at ?? '');
  const when = Number.isNaN(at) ? '' : ` on ${formatDate(new Date(at), { dateStyle: 'medium', timeStyle: 'short' })}`;
  const folder = text(notice.folder);
  return `The scheduled tasks file could not be read${when}, so Orion carried on from its last good copy. ` +
    `The damaged file is kept as ${kept}${folder ? ` in ${folder}` : ''}.`;
}

// Dismissing the banner hides it until another damaged copy is set aside.
export function scheduleFileNoticeDismissed(notice, storage = globalThis.localStorage) {
  return Boolean(notice?.kept) && readStoredText(FILE_NOTICE_KEY, null, storage) === notice.kept;
}
export function dismissScheduleFileNotice(notice, storage = globalThis.localStorage) {
  if (notice?.kept) writeStoredText(FILE_NOTICE_KEY, notice.kept, storage);
}

// Where Orion waits when its window closes ("the notification area", "the
// menu bar"), from the sign-in status (main's `background.tray`), or ''
// where it has no tray (src/desktop/tray-host.js).
function trayPlace(background) {
  return background && typeof background === 'object' ? text(background.tray) : '';
}

// The sign-in switch as Settings, General shows it: { label, description }.
// With a tray it starts Orion there (#776); without one, the background scheduler.
export const TRAY_SWITCH_LABEL = 'Start Orion in the tray at sign-in';
export function backgroundSwitchText(status) {
  const state = status && typeof status === 'object' ? status : {};
  const place = trayPlace(state);
  const label = place ? TRAY_SWITCH_LABEL : 'Run scheduled tasks when Orion is closed';
  if (!status) return { label, description: '' };
  if (!state.supported) return { label, description: text(state.reason) || 'Not available here.' };
  if (state.enabled && state.switchedOffElsewhere) return { label, description: 'Switched off in the system\'s startup apps; turn it on there, or off and on here.' };
  return { label, description: place
    ? `Orion starts in ${place} when you sign in so scheduled tasks can run before you open the window.`
    : 'Start the scheduler when you sign in or close Orion. Otherwise scheduled tasks wait until you open Orion.' };
}

// The offer beside a list of tasks or bots (offerBackground).
export function backgroundOfferText(background) {
  return trayPlace(background)
    ? 'Start Orion in the tray when you sign in? Scheduled tasks then run after a restart too, before you open Orion.'
    : 'Run scheduled tasks when Orion is closed? Orion then starts a background scheduler when you sign in.';
}

// Details stay behind the scheduler status. Only offer controls this host has.
function whileClosed(background) {
  const place = trayPlace(background);
  const closing = place ? `With active schedules, Orion stays in ${place} when you close the window. ` : '';
  if (background?.enabled && background.switchedOffElsewhere) {
    return closing + "Orion is switched off in the system's startup apps. Open Orion after signing in to resume scheduled tasks.";
  }
  if (background?.enabled) return place ? closing + 'It also starts there when you sign in.'
    : 'The background scheduler starts when you sign in and runs tasks after you close Orion.';
  const waiting = place ? 'After you sign in, tasks wait for Orion to open.' : 'Tasks wait until you open Orion.';
  const setting = background?.supported ? ` To start automatically, turn on “${backgroundSwitchText(background).label}”.` : '';
  return `${closing}${waiting} A missed task runs once when Orion opens.${setting}`;
}

// One line about whether scheduled tasks will run, with a tone for styling.
// background: whether they run while Orion is closed (see whileClosed).
export function schedulerNotice(scheduler, background = null) {
  const state = scheduler && typeof scheduler === 'object' ? scheduler : {};
  if (state.runsDisabled) return { tone: 'note', text: 'Scheduling is paused by your administrator. Your saved schedule and reports are still available.' };
  if (state.blocked) {
    const reason = text(state.reason);
    return { tone: 'warning', text: `Scheduled tasks can't run right now${reason ? `: ${reason}` : '.'}` };
  }
  if (!state.enabled) {
    return { tone: 'note', text: 'Scheduled tasks are paused. You can still message your bots.' };
  }
  const host = !state.running ? 'Scheduled tasks run while Orion is open.'
    : state.here ? 'This window runs scheduled tasks.'
    : state.role === 'background' ? 'The background scheduler runs scheduled tasks.'
    : 'Another Orion window or terminal runs scheduled tasks.';
  const warning = background?.enabled && background.switchedOffElsewhere;
  return { tone: warning ? 'warning' : 'note', text: host, details: whileClosed(background) };
}

// Whether to offer turning on "Run when Orion is closed" beside a list of
// tasks or bots: there is something to run, it is off and it can be on.
export function offerBackground(background, count) {
  return Boolean(background && background.supported && !background.enabled && count > 0);
}

// The schedule file problem reported by the main process, if any.
export function scheduleLoadError(view) {
  return view && typeof view === 'object' ? text(view.error) : '';
}

// The reason a job's last run failed or was interrupted, if any.
// The row tag of a run that waits for the provider to be reachable (the
// scheduler's network wait, #777). A Run now never waits.
export const NETWORK_WAIT_LABEL = 'Waiting for the network';

export function jobErrorText(job) {
  if (!job || typeof job.lastStatus !== 'string' || job.lastStatus === 'running' || !isFailure(job.lastStatus)) return '';
  return text(job.lastError);
}

export function isHealthJob(job) {
  return Boolean(job && job.kind === 'health');
}

// "8 ok, 2 warn, 1 fail · 3 changes" for a health job's last run, or ''.
export function healthSummaryText(job) {
  const last = isHealthJob(job) && job.lastHealth && typeof job.lastHealth === 'object' ? job.lastHealth : null;
  if (!last || !last.summary || typeof last.summary !== 'object') return '';
  const counts = ['ok', 'warn', 'fail', 'error', 'skipped']
    .map(status => [status, Number.isSafeInteger(last.summary[status]) ? last.summary[status] : 0])
    .filter(([status, count]) => count > 0 || ['ok', 'warn', 'fail'].includes(status))
    .map(([status, count]) => `${count} ${status}`).join(', ');
  const changes = Number.isSafeInteger(last.changes) ? last.changes : 0;
  return `${counts} · ${changes === 0 ? 'no changes' : changes === 1 ? '1 change' : `${changes} changes`}`;
}

// The worst status in a health job's last run, for the row tag tone.
export function healthTone(job) {
  const summary = isHealthJob(job) ? job.lastHealth?.summary : null;
  if (!summary || typeof summary !== 'object') return '';
  if (summary.fail > 0 || summary.error > 0) return 'fail';
  if (summary.warn > 0) return 'warn';
  return 'ok';
}

// The tag class of a health job's row tag, from healthTone.
const HEALTH_TONES = { ok: 'good', warn: 'warn', fail: 'bad' };
export function healthTagClass(job) {
  return toneTagClass(HEALTH_TONES[healthTone(job)]);
}

export function healthChangeLines(job) {
  const lines = isHealthJob(job) ? job.lastHealth?.change_lines : null;
  return Array.isArray(lines) ? lines.filter(line => typeof line === 'string' && line.trim()).slice(0, 5) : [];
}

export function healthOptionsText(job) {
  if (!isHealthJob(job)) return '';
  const checks = Array.isArray(job.health?.checks) && job.health.checks.length ? job.health.checks.join(', ') : 'all checks';
  const notify = { changes: 'when something changes', always: 'after every run', failures: 'when a check fails' }[job.health?.notify] ?? 'when something changes';
  const hosts = Array.isArray(job.health?.hosts) && job.health.hosts.length ? ` Hosts: ${job.health.hosts.join(', ')}.` : '';
  return `Checks: ${checks}.${hosts} Notifies ${notify}. Runs directly, without a model.`;
}

// "New result" or "3 new results" for runs of a task not looked at yet
// (JobView.newResults), or ''.
export function newResultsText(job) {
  const count = Number.isInteger(job?.newResults) && job.newResults > 0 ? job.newResults : 0;
  return count === 0 ? '' : count === 1 ? 'New result' : `${count} new results`;
}

// Whether a task's editor offers "Learns from each run" (the task's "Make
// this a bot"): a task Orion carries out with a model (not a health
// check), not running now.
export function canBecomeBot(job) {
  return Boolean(job) && !job.kind && !job.botId && job.lastStatus !== 'running';
}
