// The pieces of the Bots page that bots and scheduled tasks share: the
// schedule controls, the scheduler line and a run in a run list.
import React, { useMemo, useState } from 'react';
import { Markdown } from './Markdown.jsx';
import { Button, ConfirmButton, Field, Toggle, useLoader, useMinute, whenLabel, LineDiff, SettingsLink } from './ui.jsx';
import { useSubmission } from './EditorForm.jsx';
import { IconButton } from './Icons.jsx';
import { MAX_INTERVAL_DAYS, MIN_INTERVAL_MINUTES, MINUTES_PER_UNIT } from '../../schedule-spec.js';
import { schedulerNotice, schedulePreview, describeSchedule, offerBackground, backgroundOfferText, backgroundOfferDismissed, dismissBackgroundOffer, DAYS,
  scheduleFileNoticeText, scheduleFileNoticeDismissed, dismissScheduleFileNotice } from './schedule-view.js';
import { outcomeTagClass } from './outcome-tags.js';
import { refusedStepsLine } from '../../approval-wording.js';

const api = window.orion;

// The schedule controls of the Bots page's editor, for bots and tasks alike.
export function WhenFields({ form, input, allowManual, schedule, item }) {
  const { kind, unit } = form;
  const now = useMinute();
  const needsTime = ['weekdays', 'daily', 'weekly'].includes(kind);
  const preview = useMemo(() => schedulePreview(schedule, item, now), [schedule, item, now]);
  return <>
    <div className="when-fields">
      <Field label="When to run">
        <select {...input('kind')}>
          {allowManual && <option value="manual">On demand</option>}
          <option value="weekdays">Weekdays</option>
          <option value="daily">Every day</option>
          <option value="weekly">Once a week</option>
          <option value="interval">Repeat at an interval</option>
          <option value="once">Once</option>
          <option value="cron">Custom (cron)</option>
        </select>
      </Field>
      {needsTime && <Field label="Time">
        <input type="time" {...input('time')} required />
      </Field>}
      {kind === 'weekly' && <Field label="Day">
        <select {...input('day')}>{DAYS.map((day, index) => <option key={day} value={index}>{day}</option>)}</select>
      </Field>}
      {kind === 'interval' && <Field label="Every">
        <div className="model-row">
          <input type="number" min={unit === 'm' ? MIN_INTERVAL_MINUTES : 1}
            max={MAX_INTERVAL_DAYS * MINUTES_PER_UNIT.d / MINUTES_PER_UNIT[unit]} required {...input('every')} />
          <select aria-label="Interval unit" {...input('unit')}><option value="m">minutes</option><option value="h">hours</option><option value="d">days</option></select>
        </div>
      </Field>}
      {kind === 'once' && <Field label="Date and time">
        <input type="datetime-local" {...input('at')} required />
      </Field>}
      {kind === 'cron' && <Field label="Cron expression" hint="minute hour day month weekday, in local time">
        <input {...input('cron')} maxLength={200} placeholder="0 8 * * 1-5" required />
      </Field>}
    </div>
    {schedule && (!needsTime || form.time) && <p className={preview.error ? 'page-warning' : 'page-note'} role="status">
      {preview.error || (preview.text ? <>Next scheduled time · <time dateTime={new Date(preview.at).toISOString()}>{preview.text}</time></> : describeSchedule(schedule))}
    </p>}
  </>;
}

// The quiet banner at the top of the Bots page when
// schedule.json could not be read and was set aside (#778). notice:
// scheduler.fileNotice from main.
export function ScheduleFileNotice({ notice }) {
  const [dismissed, setDismissed] = useState(null);
  const message = scheduleFileNoticeText(notice);
  if (!message || dismissed === notice.kept || scheduleFileNoticeDismissed(notice)) return null;
  const close = () => { dismissScheduleFileNotice(notice); setDismissed(notice.kept); };
  return <div className="store-notice wrap-row subtext" role="status">
    <span>{message}</span>
    <Button small onClick={close}>Dismiss</Button>
  </div>;
}

// Only schedules need a background host. A message-only bot does not.
export function SchedulerLine({ scheduler, background, count = 0 }) {
  const notice = schedulerNotice(scheduler, background);
  const [dismissed, setDismissed] = useState(() => backgroundOfferDismissed());
  const close = () => { dismissBackgroundOffer(); setDismissed(true); };
  const { submit: turnOn, saving, error } = useSubmission(async () => { await api.autostart.set(true); close(); });
  if (!scheduler) return null;
  if (scheduler.blocked || scheduler.runsDisabled) return <p className="page-warning" role="status">{notice.text}</p>;
  if (!scheduler.enabled) return <p className="page-note">{notice.text} <SettingsLink tab="bots" anchor="scheduling" /></p>;
  if (!count) return null;
  return <>
    <details className="scheduler-note page-note" open={notice.tone === 'warning'}>
      <summary>{notice.text}</summary>
      <p>{notice.details} Each run saves a report and sends a notification. {background?.supported && <SettingsLink tab="general" anchor="window" />}</p>
    </details>
    {!dismissed && offerBackground(background, count) && <div className="background-offer wrap-row" role="status">
      <span>{backgroundOfferText(background)}</span>
      <Button variant="primary" small disabled={saving} onClick={turnOn}>Turn on</Button>
      <Button small disabled={saving} onClick={close}>Not now</Button>
      {error && <span className="form-error" role="alert">{error}</span>}
    </div>}
  </>;
}

// What changed in a version of the notebook (written by the model, so
// LineDiff shows it as text only).
export function NotebookDiff({ diff, label }) {
  if (!diff) return <p className="page-note">No earlier version to compare with.</p>;
  return <LineDiff diff={diff} label={label} />;
}

export function useNotebookVersions(bot) {
  return useLoader(() => api.bots.notebookHistory(bot.id), null, `${bot.id}:${bot.notebookRevision}`);
}

// What one run changed in the notebook: the diff of the version it wrote.
function RunNotebookChange({ bot, version }) {
  const { data, error } = useNotebookVersions(bot);
  if (error) return <p className="load-error">{error}</p>;
  if (!data) return <p className="page-note">Loading…</p>;
  const entry = data.find(item => item.version === version);
  if (!entry) return <p className="page-note">That version of the notebook is no longer kept.</p>;
  return <NotebookDiff diff={entry.diff} label={`What this run changed in the notebook (version ${version})`} />;
}

export function useRunTime(item, empty = '') {
  const now = useMinute();
  if (item.enabled && item.nextRunAt) return `Next ${whenLabel(item.nextRunAt, now)}`;
  return item.lastRunAt ? `Last ${whenLabel(item.lastRunAt, now)}` : empty;
}

// The directory and editor offer the same actions, subject to the same
// machine policy. A paused item can still run once without being resumed.
export function RunControls({ item, onAction, onEdit }) {
  const { id, enabled, runsDisabled } = item;
  return <>
    {(item.schedule || !enabled) && <Toggle hideLabel label={`Schedule for ${item.name}`} checked={enabled} disabled={runsDisabled && !enabled}
      title={enabled ? 'Pause schedule' : 'Resume schedule'} onChange={on => onAction(id, on ? 'resume' : 'pause')} />}
    {!runsDisabled && <Button variant="text" small icon="play" onClick={() => onAction(id, 'run')} disabled={item.lastStatus === 'running'}
      title="Run once in the background" aria-label={`Run now · ${item.name}`}> Run now</Button>}
    {onEdit && <IconButton icon="pencil" label={`Edit ${item.name}`} onClick={onEdit} />}
  </>;
}

export function ScheduleReports({ bot, job, onOpenSession }) {
  const item = bot ?? job;
  const { recentRuns } = item;
  const hasRuns = Array.isArray(recentRuns) && recentRuns.length > 0;
  return <>
    {job && <dl className="row-facts">
      <dt>Last run</dt><dd>{job.lastRunAt ? `${whenLabel(job.lastRunAt)}, ${job.lastStatus}` : 'Not run yet'}</dd>
      <dt>Runs</dt><dd>{job.runs}</dd>
      <dt>Workspace</dt><dd>{job.workspace}</dd>
    </dl>}
    {bot || hasRuns ? <section className="bot-section">
      <h3>Recent runs</h3>
      {hasRuns
        ? <ul className="bot-runs">{recentRuns.map((run, index) => <RunItem key={`${run.taskId ?? item.id}-${run.started ?? index}`} run={run} bot={bot} onOpenSession={onOpenSession} />)}</ul>
        : <p className="row-text">No runs yet.</p>}
    </section> : job.lastReport && <div className="report"><Markdown text={job.lastReport} /></div>}
  </>;
}

export function ScheduleFooter({ bot, job, onAction, onOpenSession }) {
  // A mission row is only the profile's original schedule. Removing it
  // keeps the bot and all its other tasks.
  const mission = bot && { ...bot, recentRuns: bot.recentRuns?.filter(run => !run.taskId) };
  return <>
    <ScheduleReports bot={mission} job={job} onOpenSession={onOpenSession} />
    <div className="row-actions">
      {job?.lastSession && <Button small onClick={() => onOpenSession(job.lastSession)}>Open last run</Button>}
      {bot ? <ConfirmButton confirmLabel="Confirm removal" onConfirm={() => onAction(bot.id, 'timing', null)}>Remove schedule</ConfirmButton>
        : <ConfirmButton confirmLabel="Confirm delete" onConfirm={() => onAction(job.id, 'remove')}>Delete task</ConfirmButton>}
    </div>
  </>;
}

// bot: the bot whose run this is, for the notebook change it made (a
// scheduled task's runs have none).
export function RunItem({ run, bot = null, onOpenSession, latest = false }) {
  const [open, setOpen] = useState(false);
  const [changes, setChanges] = useState(false);
  const changed = Boolean(bot) && Number.isSafeInteger(run.notebookVersion);
  const errors = Array.isArray(run.errors) ? run.errors.filter(error => typeof error === 'string' && error) : [];
  // Steps refused for want of an approval, with the mode the run worked in.
  const refused = refusedStepsLine(run.approval);
  return <li className="bot-run">
    <button type="button" className="bot-run-head hstack subtext" aria-expanded={open} onClick={() => setOpen(value => !value)} disabled={!run.report && !run.session && !changed && !errors.length && !refused}>
      <span className={outcomeTagClass(run.outcome)}>{run.outcome}</span>
      <span>{run.taskName && `${run.taskName} · `}{latest && 'Last report · '}{run.started ? whenLabel(run.started) : 'Unknown time'}</span>
      {changed && <span className="tag tag-sage">Notebook changed</span>}
    </button>
    {open && <div className="bot-run-body">
      {run.report && <div className="report"><Markdown text={run.report} /></div>}
      {refused && <p className="row-text">{refused}</p>}
      {errors.length > 0 && <div className="bot-run-errors"><h4>Errors</h4><ul>{errors.map((error, index) => <li key={index}>{error}</li>)}</ul></div>}
      {changed && (changes
        ? <RunNotebookChange bot={bot} version={run.notebookVersion} />
        : <Button small onClick={() => setChanges(true)}>View notebook changes</Button>)}
      {run.session && <Button small onClick={() => onOpenSession(run.session)} title="Review each step and its result">Open run details</Button>}
    </div>}
  </li>;
}

