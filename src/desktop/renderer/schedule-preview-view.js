// What the task editor shows before a schedule is saved: its next times on
// this computer's clock and what each run will be like (where it works, which
// browser and account, approvals, missed times, clock changes). Pure view
// logic, kept out of JSX so it can be tested in Node. Nothing here runs a
// task, calls a model or writes anything: the times come from
// src/schedule-preview.js and the rest from views the page already has.
import { upcomingRuns, NETWORK_WAIT_MINUTES } from '../../schedule-preview.js';
import { nextRunAfter, parseSchedule, sameSchedule } from '../../schedule-spec.js';
import { UNATTENDED_MODE_NOTES } from '../../approval-wording.js';
import { formatDate } from './date-format.js';
import { MAIN_BOT } from './bot-appearance.js';

// What a clock change does to a run (clockChangeAt, src/schedule-preview.js).
export const CLOCK_NOTES = Object.freeze({
  skipped: 'The clocks go forward that day and skip the chosen time, so it runs at this time instead.',
  repeated: 'The clocks go back that night and this time happens twice. It runs the first time only.',
  shifted: 'The clocks change before this run. Intervals count real time, so its local time moves with the change.',
  changed: 'The clocks change before this run. It still runs at the chosen local time.',
});

export const CLOCK_RULES = 'Times follow this computer’s clock and time zone. When daylight saving time starts, a skipped time runs at the first minute after it; when it ends, a repeated time runs once. Intervals count real time.';

const text = value => (typeof value === 'string' && value.trim() ? value.trim() : '');

// "Mon, Dec 21, 8:00 AM EST", with the year only when it is not this one.
export function runTimeText(at, now = Date.now()) {
  return formatDate(at, { weekday: 'short', month: 'short', day: 'numeric',
    year: new Date(at).getFullYear() === new Date(now).getFullYear() ? undefined : 'numeric',
    hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });
}

// The next times as the editor lists them: [{ at, iso, text, note }], or
// { error } for a schedule that cannot run. An edit that keeps its schedule
// keeps the task's slot. item: the task being edited (its view), or null.
export function previewTimes(spec, item = null, now = Date.now()) {
  if (!spec) return { runs: [] };
  try {
    const same = item && sameSchedule(spec, item.schedule);
    let kept = same ? Date.parse(item.nextRunAt ?? '') : NaN;
    // Pausing clears the slot. Match resumeSlot's interval rule even if an
    // older schedule still has a next_run_at for a disabled task.
    if (same && item.enabled === false) {
      const schedule = parseSchedule(spec);
      const last = Date.parse(item.lastRunAt ?? '');
      kept = nextRunAfter(schedule, now, schedule.kind === 'interval' && Number.isFinite(last) ? last : null);
    }
    const runs = upcomingRuns(spec, { now, first: Number.isFinite(kept) ? kept : null });
    if (!runs.length) return { error: 'Choose a date and time in the future.' };
    return { runs: runs.map(({ at, clock }) => {
      const iso = new Date(at).toISOString();
      const text = runTimeText(at, now);
      if (at < now) return { at, iso, text: `Due since ${text}`,
        note: 'Runs once when ready.' + (runs.length > 1 ? ' Later times assume it starts now.' : '') };
      return { at, iso, text, note: clock ? CLOCK_NOTES[clock] : '' };
    }) };
  } catch (error) { return { error: error.message }; }
}

// Why the listed times may not happen as shown, or ''.
export function previewStateText({ item, scheduler } = {}) {
  if (item?.runsDisabled || scheduler?.runsDisabled) return 'Your administrator has paused scheduled runs. These are the times it would run.';
  if (item?.schedule && item.enabled === false) return 'This schedule is paused. These are the times it would run once you resume it.';
  if (scheduler && scheduler.enabled === false) return 'Scheduled tasks are turned off in Settings. These are the times it would run.';
  return '';
}

// The account line: always the user's own account on this computer, and the
// Microsoft 365 account a run could use, when one is signed in. microsoft:
// connections.status().microsoft, or null while unknown.
export function accountText(microsoft, direct = false) {
  const local = 'Your user account on this computer, with its permissions.';
  if (direct || !microsoft) return local;
  const name = text(microsoft.account?.username) || text(microsoft.account?.name);
  if (microsoft.signedIn && name) return `${local} Microsoft 365: ${name}, if the task uses it.`;
  return `${local} No Microsoft 365 account is signed in.`;
}

function browserName(owner) {
  if (!owner || owner.id === MAIN_BOT) return 'Orion’s browser';
  return owner.computer?.ownBrowser ? `${text(owner.name) || 'This bot'}’s own browser profile` : 'Orion’s browser, with its sign-ins';
}

// Whether the process running tasks now has no window, so no browser: the
// terminal or the background scheduler (src/browser/run-channel.js).
function headlessHost(scheduler) {
  return Boolean(scheduler?.running && !scheduler.here && ['terminal', 'background'].includes(scheduler.role));
}

function browserFact(owner, scheduler, direct) {
  if (direct) return { text: 'Runs directly, without a model, browser or desktop apps.' };
  const apps = 'Orion does not control desktop apps; a step that needs one is reported as not done.';
  if (headlessHost(scheduler)) {
    const host = scheduler.role === 'terminal' ? 'Orion in a terminal' : 'the background scheduler';
    return { tone: 'warning', text: `Websites open in ${browserName(owner)}, which only the Orion app provides. Right now ${host} runs scheduled tasks, so website steps would be reported as not done. ${apps}` };
  }
  return { text: `Websites open in ${browserName(owner)} while the Orion app is running. ${apps}` };
}

function approvalFact(mode, direct) {
  if (direct) return 'Nothing to approve: it runs without a model.';
  const note = UNATTENDED_MODE_NOTES[mode === 'ask' ? 'ask' : 'auto'];
  return `Nobody is there to approve during a scheduled run or Run now. ${note}`;
}

// background: the sign-in status from main (`background`). The scheduler
// runs a time it missed once, not once per missed time (markStarted).
function missedFact(scheduler, background, direct) {
  const once = 'A time missed while the computer was off or asleep runs once when it can, not once for each missed time.';
  const host = background?.enabled && !background.switchedOffElsewhere
    ? 'Runs while Orion is closed, too: the background scheduler starts when you sign in.'
    : 'Runs only while Orion is open. A time missed while it was closed runs once when Orion opens.';
  const network = direct ? '' : ` If the model provider can’t be reached, a run waits up to ${NETWORK_WAIT_MINUTES} minutes for the network, then runs and reports what failed.`;
  const tone = scheduler?.blocked && !scheduler.runsDisabled ? 'warning' : undefined;
  return { tone, text: `${host} ${once}${network}` };
}

// The facts under the times: [{ id, label, text, tone? }]. owner: the bot
// the task belongs to (its view); item: the task being edited, or null;
// approvalMode: the editor's; microsoft: as accountText takes it.
export function previewFacts({ owner = null, item = null, approvalMode = 'auto', scheduler = null, background = null, microsoft = null, direct = false } = {}) {
  const folder = text(item?.workspace) || text(owner?.workspace);
  const browser = browserFact(owner, scheduler, direct);
  const missed = missedFact(scheduler, background, direct);
  return [
    { id: 'account', label: 'Account', text: accountText(microsoft, direct) },
    { id: 'folder', label: 'Working folder', text: folder || 'Orion’s workspace' },
    { id: 'browser', label: 'Browser and apps', text: browser.text, ...(browser.tone ? { tone: browser.tone } : {}) },
    { id: 'approvals', label: 'Approvals', text: approvalFact(approvalMode, direct) },
    { id: 'missed', label: 'Missed times', text: missed.text, ...(missed.tone ? { tone: missed.tone } : {}) },
    { id: 'clock', label: 'Clock changes', text: CLOCK_RULES },
  ];
}
