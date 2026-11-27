// Pure view logic for the Schedule page, kept out of JSX so it can be tested in Node.

const ERROR_STATUSES = new Set(['Failed', 'Interrupted']);

function text(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : '';
}

// One line about whether scheduled tasks will run, with a tone for styling.
export function schedulerNotice(scheduler) {
  const state = scheduler && typeof scheduler === 'object' ? scheduler : {};
  if (state.blocked) {
    const reason = text(state.reason);
    return { tone: 'warning', text: `Scheduled tasks can't run right now${reason ? `: ${reason}` : '.'}` };
  }
  if (!state.enabled) {
    return { tone: 'note', text: 'Scheduled tasks are off in this app (Settings, Scheduling). They still run from npm start scheduler.' };
  }
  if (state.running) {
    const who = state.here ? 'This window runs scheduled tasks while it is open.' : 'Another EDITH process is running scheduled tasks.';
    return { tone: 'note', text: `${who} Each run is saved as a conversation and ends with a notification.` };
  }
  return { tone: 'note', text: 'Scheduled tasks run while EDITH is open. To run them when it is closed, keep npm start scheduler running.' };
}

// The schedule file problem reported by the main process, if any.
export function scheduleLoadError(view) {
  return view && typeof view === 'object' ? text(view.error) : '';
}

// The reason a job's last run failed or was interrupted, if any.
export function jobErrorText(job) {
  if (!job || !ERROR_STATUSES.has(job.lastStatus)) return '';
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
