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
