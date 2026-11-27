// Pure view logic for the Schedule page, kept out of JSX so it can be tested in Node.
import { isFailure } from '../../outcomes.js';

const OFFER_KEY = 'edith.backgroundOffer';

// The offer is made once: dismissing it (or turning it on) keeps it away.
export function backgroundOfferDismissed(storage = globalThis.localStorage) {
  try { return storage?.getItem(OFFER_KEY) === 'dismissed'; } catch { return false; }
}
export function dismissBackgroundOffer(storage = globalThis.localStorage) {
  try { storage?.setItem(OFFER_KEY, 'dismissed'); } catch { /* storage unavailable */ }
}

function text(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : '';
}

// What happens while EDITH is closed, from the "Run when EDITH is closed"
// status (main's `background`: { supported, enabled, switchedOffElsewhere }).
function whileClosed(background) {
  const state = background && typeof background === 'object' ? background : {};
  if (state.enabled && state.switchedOffElsewhere) return 'Run when EDITH is closed is on, but its sign-in entry is switched off in the system\'s startup apps, so they wait until EDITH opens.';
  if (state.enabled) return 'While EDITH is closed, its background scheduler runs them (it starts when you sign in).';
  return 'While EDITH is closed they wait, and a missed one runs once when it opens. To run them anyway, turn on Run when EDITH is closed (Settings, General).';
}

// One line about whether scheduled tasks will run, with a tone for styling.
// background: whether they run while EDITH is closed (see whileClosed).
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
      : state.role === 'background' ? 'EDITH\'s background scheduler runs scheduled tasks, also while this window is open.'
        : 'Another EDITH window or terminal runs scheduled tasks.';
    return { tone: 'note', text: `${who} ${closed} Each run is saved as a conversation and ends with a notification.` };
  }
  return { tone: 'note', text: `Scheduled tasks run while EDITH is open. ${closed}` };
}

// Whether to offer turning on "Run when EDITH is closed" beside a list of
// tasks or bots: there is something to run, it is off and it can be on.
export function offerBackground(background, count) {
  return Boolean(background && background.supported && !background.enabled && count > 0);
}

// The schedule file problem reported by the main process, if any.
export function scheduleLoadError(view) {
  return view && typeof view === 'object' ? text(view.error) : '';
}

// The reason a job's last run failed or was interrupted, if any.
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

// Whether "Make this a bot" is offered: a task EDITH carries out with a
// model (not a health check), not running now.
export function canBecomeBot(job) {
  return Boolean(job) && !job.kind && job.lastStatus !== 'running';
}
