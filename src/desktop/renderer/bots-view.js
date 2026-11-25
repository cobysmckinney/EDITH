// Pure view logic for the Bots page, kept out of JSX so it can be tested in Node.

const GOOD = new Set(['Finished', 'Verified']);
const WARN = new Set(['Partial', 'Needs verification', 'Needs attention']);
const ERROR_STATUSES = new Set(['Failed', 'Interrupted', 'Timed out', 'Crashed', 'Failed to start']);

// The tone of a run outcome: good, warn or bad.
export function runTone(outcome) {
  if (GOOD.has(outcome)) return 'good';
  if (WARN.has(outcome)) return 'warn';
  return 'bad';
}

// The row tag for a bot ({ label, className, error? }), or null when idle and healthy.
export function botStatus(bot) {
  if (!bot || typeof bot !== 'object') return null;
  if (bot.lastStatus === 'running') return { label: 'Running', className: 'tag tag-brass' };
  if (!bot.enabled) return { label: 'Paused', className: 'tag' };
  if (bot.lastStatus && ERROR_STATUSES.has(bot.lastStatus)) {
    const error = typeof bot.lastError === 'string' && bot.lastError.trim() ? bot.lastError.trim() : '';
    return { label: bot.lastStatus, className: 'tag tag-rose', ...(error ? { error } : {}) };
  }
  if (bot.lastStatus && WARN.has(bot.lastStatus)) return { label: bot.lastStatus, className: 'tag tag-brass' };
  if (bot.nextRunAt && !bot.schedule) return { label: 'Queued', className: 'tag tag-sage' };
  return null;
}

// "Weekdays at 8:00 AM" or "On demand".
export function botScheduleText(bot, describe = spec => spec) {
  return bot?.schedule ? describe(bot.schedule) : 'On demand';
}
