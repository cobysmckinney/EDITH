// Pure view logic for the Schedule page, kept out of JSX so it can be tested in Node.
import { isFailure } from '../../outcomes.js';
import { toneTagClass } from './outcome-tags.js';
import { filterByWords } from './search-view.js';
import { formatDate } from './date-format.js';
import { readStoredText, writeStoredText } from './stored-flag.js';

// --- A schedule's text and the When fields (Schedule and Bots editors) ----------

export const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

function clock(hour, minute) {
  return formatDate(new Date(2000, 0, 1, Number(hour), Number(minute)), { hour: 'numeric', minute: '2-digit' });
}

// A schedule in words, for the common shapes; anything else shows as written.
export function describeSchedule(spec) {
  const every = /^every (\d+) ?([mhd])/i.exec(spec);
  if (every) {
    const count = Number(every[1]);
    const unit = { m: 'minute', h: 'hour', d: 'day' }[every[2].toLowerCase()];
    return count === 1 ? `Every ${unit}` : `Every ${count} ${unit}s`;
  }
  const once = /^(?:at|once) (\d{4}-\d{2}-\d{2})[T ](\d{1,2}):(\d{2})$/i.exec(spec);
  if (once) {
    const [year, month, day] = once[1].split('-').map(Number);
    return `Once, ${formatDate(new Date(year, month - 1, day, Number(once[2]), Number(once[3])), { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}`;
  }
  const cron = /^(\d{1,2}) (\d{1,2}) \* \* (\*|1-5|[0-6])$/.exec(spec);
  if (cron) {
    const time = clock(cron[2], cron[1]);
    if (cron[3] === '*') return `Every day at ${time}`;
    if (cron[3] === '1-5') return `Weekdays at ${time}`;
    return `${DAYS[Number(cron[3])]}s at ${time}`;
  }
  return spec;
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
  const every = /^every (\d+) ?([mhd])/i.exec(spec);
  if (every) return { ...DEFAULT_WHEN, kind: 'interval', every: every[1], unit: every[2].toLowerCase() };
  const cron = /^(\d{1,2}) (\d{1,2}) \* \* (\*|1-5|[0-6])$/.exec(spec);
  if (cron) {
    const time = `${pad(cron[2])}:${pad(cron[1])}`;
    if (cron[3] === '*') return { ...DEFAULT_WHEN, kind: 'daily', time };
    if (cron[3] === '1-5') return { ...DEFAULT_WHEN, kind: 'weekdays', time };
    return { ...DEFAULT_WHEN, kind: 'weekly', time, day: cron[3] };
  }
  const once = /^(?:at|once) (\d{4}-\d{2}-\d{2})[T ](\d{1,2}):(\d{2})$/i.exec(spec);
  if (once) return { ...DEFAULT_WHEN, kind: 'once', at: `${once[1]}T${pad(once[2])}:${once[3]}` };
  return { ...DEFAULT_WHEN, kind: 'cron', cron: spec };
}

// --- The Schedule page -------------------------------------------------------

const OFFER_KEY = 'edith.backgroundOffer';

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

const FILE_NOTICE_KEY = 'edith.scheduleFileNotice';

// The quiet banner for a schedule.json that could not be read and was set
// aside (main's scheduler.fileNotice: { kept, at, folder }), or '' for none.
// The tasks go on from the last good copy, so nothing needs doing at once.
export function scheduleFileNoticeText(notice) {
  const kept = text(notice?.kept);
  if (!kept) return '';
  const at = Date.parse(notice.at ?? '');
  const when = Number.isNaN(at) ? '' : ` on ${formatDate(new Date(at), { dateStyle: 'medium', timeStyle: 'short' })}`;
  const folder = text(notice.folder);
  return `The scheduled tasks file could not be read${when}, so Wingman carried on from its last good copy. ` +
    `The damaged file is kept as ${kept}${folder ? ` in ${folder}` : ''}.`;
}

// Dismissing the banner hides it until another damaged copy is set aside.
export function scheduleFileNoticeDismissed(notice, storage = globalThis.localStorage) {
  return Boolean(notice?.kept) && readStoredText(FILE_NOTICE_KEY, null, storage) === notice.kept;
}
export function dismissScheduleFileNotice(notice, storage = globalThis.localStorage) {
  if (notice?.kept) writeStoredText(FILE_NOTICE_KEY, notice.kept, storage);
}

// Where Wingman waits when its window closes ("the notification area", "the
// menu bar"), from the sign-in status (main's `background.tray`), or ''
// where it has no tray (src/desktop/tray-host.js).
function trayPlace(background) {
  return background && typeof background === 'object' ? text(background.tray) : '';
}

// The sign-in switch as Settings, General shows it: { label, description }.
// With a tray it starts Wingman there (#776); without one, the background scheduler.
export const TRAY_SWITCH_LABEL = 'Start Wingman in the tray at sign-in';
export function backgroundSwitchText(status) {
  const state = status && typeof status === 'object' ? status : {};
  const place = trayPlace(state);
  const label = place ? TRAY_SWITCH_LABEL : 'Run scheduled tasks and bots when Wingman is closed';
  if (!status) return { label, description: '' };
  if (!state.supported) return { label, description: text(state.reason) || 'Not available here.' };
  if (state.enabled && state.switchedOffElsewhere) return { label, description: 'Switched off in the system\'s startup apps; turn it on there, or off and on here.' };
  return { label, description: place
    ? `Wingman starts in ${place} with no window when you sign in, and runs your scheduled tasks and bots. Off: they wait until you open Wingman.`
    : 'Starts a background scheduler when you sign in and when you close Wingman. Off: tasks and bots wait until Wingman is open.' };
}

// The offer beside a list of tasks or bots (offerBackground).
export function backgroundOfferText(background) {
  return trayPlace(background)
    ? 'Start Wingman in the tray when you sign in? Scheduled tasks then run after a restart too, before you open Wingman.'
    : 'Run scheduled tasks when Wingman is closed? Wingman then starts a background scheduler when you sign in.';
}

// What happens while Wingman is closed, from the sign-in status (main's
// `background`: { supported, enabled, switchedOffElsewhere, tray }).
function whileClosed(background) {
  const state = background && typeof background === 'object' ? background : {};
  const place = trayPlace(state);
  if (place) {
    const kept = `Closing the window keeps Wingman running in ${place} while one is scheduled.`;
    if (state.enabled && state.switchedOffElsewhere) return `${kept} ${TRAY_SWITCH_LABEL} is on, but its sign-in entry is switched off in the system's startup apps, so after you sign in they wait until Wingman opens.`;
    if (state.enabled) return `${kept} It also starts there when you sign in.`;
    return `${kept} After you sign in they wait until Wingman opens, and a missed one runs once then. To start it there at sign-in, turn on ${TRAY_SWITCH_LABEL} (Settings, General).`;
  }
  if (state.enabled && state.switchedOffElsewhere) return 'Run when Wingman is closed is on, but its sign-in entry is switched off in the system\'s startup apps, so they wait until Wingman opens.';
  if (state.enabled) return 'While Wingman is closed, its background scheduler runs them (it starts when you sign in).';
  return 'While Wingman is closed they wait, and a missed one runs once when it opens. To run them anyway, turn on Run when Wingman is closed (Settings, General).';
}

// One line about whether scheduled tasks will run, with a tone for styling.
// background: whether they run while Wingman is closed (see whileClosed).
export function schedulerNotice(scheduler, background = null) {
  const state = scheduler && typeof scheduler === 'object' ? scheduler : {};
  if (state.blocked) {
    const reason = text(state.reason);
    return { tone: 'warning', text: `Scheduled tasks can't run right now${reason ? `: ${reason}` : '.'}` };
  }
  if (!state.enabled) {
    return { tone: 'note', text: 'Scheduled tasks are turned off (Settings, General, Scheduled tasks).' };
  }
  const closed = whileClosed(background);
  if (state.running) {
    const who = state.here ? 'This window runs scheduled tasks while it is open.'
      : state.role === 'background' ? 'Wingman\'s background scheduler runs scheduled tasks, also while this window is open.'
        : 'Another Wingman window or terminal runs scheduled tasks.';
    return { tone: 'note', text: `${who} ${closed} Each run is saved as a conversation and ends with a notification.` };
  }
  return { tone: 'note', text: `Scheduled tasks run while Wingman is open. ${closed}` };
}

// Whether to offer turning on "Run when Wingman is closed" beside a list of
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

// Whether "Make this a bot" is offered: a task Wingman carries out with a
// model (not a health check), not running now.
export function canBecomeBot(job) {
  return Boolean(job) && !job.kind && job.lastStatus !== 'running';
}

// The tasks the Schedule page's search keeps: by name, what it does and when it runs.
export function filterJobs(jobs, query) {
  return filterByWords(jobs, query, job => [job?.name, isHealthJob(job) ? healthOptionsText(job) : job?.prompt, job?.schedule ? describeSchedule(job.schedule) : '']);
}
