// The pieces of the Bots page that bots and scheduled tasks share: the
// schedule controls, the scheduler line and a run in a run list.
import React, { useEffect, useState } from 'react';
import { Markdown } from './Markdown.jsx';
import { ConfirmButton, Field, useMinute, whenLabel, LineDiff } from './ui.jsx';
import { Icon } from './Icons.jsx';
import { schedulerNotice, offerBackground, backgroundOfferText, backgroundOfferDismissed, dismissBackgroundOffer, DAYS,
  scheduleFileNoticeText, scheduleFileNoticeDismissed, dismissScheduleFileNotice } from './schedule-view.js';
import { outcomeTagClass } from './outcome-tags.js';
import { refusedStepsLine } from '../../approval-wording.js';

const api = window.wingman;

// The schedule controls of the Bots page's editor, for bots and tasks alike.
export function WhenFields({ form, change, allowManual = false }) {
  return <>
    <Field label="When to run">
      <select value={form.kind} onChange={event => change('kind', event.target.value)}>
        {allowManual && <option value="manual">On demand</option>}
        <option value="weekdays">Weekday mornings</option>
        <option value="daily">Every day</option>
        <option value="weekly">Once a week</option>
        <option value="interval">Every few minutes or hours</option>
        <option value="once">Once</option>
        <option value="cron">Custom (cron)</option>
      </select>
    </Field>
    {['weekdays', 'daily', 'weekly'].includes(form.kind) && <Field label="Time">
      <input type="time" value={form.time} onChange={event => change('time', event.target.value)} required />
    </Field>}
    {form.kind === 'weekly' && <Field label="Day">
      <select value={form.day} onChange={event => change('day', event.target.value)}>{DAYS.map((day, index) => <option key={day} value={index}>{day}</option>)}</select>
    </Field>}
    {form.kind === 'interval' && <Field label="Every">
      <div className="model-row">
        <input type="number" min="1" max="999" required value={form.every} onChange={event => change('every', event.target.value)} />
        <select aria-label="Interval unit" value={form.unit} onChange={event => change('unit', event.target.value)}><option value="m">minutes</option><option value="h">hours</option><option value="d">days</option></select>
      </div>
    </Field>}
    {form.kind === 'once' && <Field label="Date and time">
      <input type="datetime-local" value={form.at} onChange={event => change('at', event.target.value)} required />
    </Field>}
    {form.kind === 'cron' && <Field label="Cron expression" hint="minute hour day month weekday, in local time">
      <input value={form.cron} onChange={event => change('cron', event.target.value)} placeholder="0 8 * * 1-5" required />
    </Field>}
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
  return <div className="store-notice" role="status">
    <span>{message}</span>
    <button type="button" className="outline-button small-button" onClick={close}>Dismiss</button>
  </div>;
}

// The scheduler line under the Bots page's list (rename: botsPageNotice).
export function SchedulerLine({ scheduler, background, count = 0, rename = text => text }) {
  const notice = schedulerNotice(scheduler, background);
  // Only the dismissal is state: the first task or bot may be created while
  // this line is shown.
  const [dismissed, setDismissed] = useState(() => backgroundOfferDismissed());
  const [error, setError] = useState('');
  const close = () => { dismissBackgroundOffer(); setDismissed(true); };
  const turnOn = () => api.autostart.set(true).then(close, problem => setError(problem.message));
  return <>
    {notice.tone === 'warning' ? <p className="page-warning" role="status">{rename(notice.text)}</p> : <p className="page-note">{rename(notice.text)}</p>}
    {!scheduler?.runsDisabled && !dismissed && offerBackground(background, count) && <div className="background-offer" role="status">
      <span>{rename(backgroundOfferText(background))}</span>
      <button type="button" className="primary-button small-button" onClick={turnOn}>Turn on</button>
      <button type="button" className="outline-button small-button" onClick={close}>Not now</button>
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

// What one run changed in the notebook: the diff of the version it wrote.
function RunNotebookChange({ bot, version }) {
  const [entry, setEntry] = useState(undefined);
  useEffect(() => {
    api.bots.notebookHistory(bot.id).then(versions => setEntry(versions.find(item => item.version === version) ?? null), () => setEntry(null));
  }, [bot.id, version]);
  if (entry === undefined) return <p className="page-note">Loading…</p>;
  if (entry === null) return <p className="page-note">That version of the notebook is no longer kept.</p>;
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
    {(item.schedule || !enabled) && <button type="button" className="text-button" disabled={runsDisabled && !enabled}
      onClick={() => onAction(id, enabled ? 'pause' : 'resume')} title={enabled ? 'Pause schedule' : 'Resume schedule'}>
      <Icon name={enabled ? 'pause' : 'play'} size={14} /> {enabled ? 'Pause' : 'Resume'}
    </button>}
    {!runsDisabled && <button type="button" className="outline-button small-button" onClick={() => onAction(id, 'run')}
      disabled={item.lastStatus === 'running'} title="Run once in the background">
      <Icon name="play" size={14} /> Run now</button>}
    {onEdit && <button type="button" className="outline-button small-button" onClick={onEdit}><Icon name="pencil" size={14} /> Edit</button>}
  </>;
}

export function ScheduleReports({ bot, job, onOpenSession }) {
  const item = bot ?? job;
  const { recentRuns } = item;
  const hasRuns = Array.isArray(recentRuns) && recentRuns.length > 0;
  return <>
    <dl className="row-facts">
      {job && <>
        <dt>Last run</dt><dd>{job.lastRunAt ? `${whenLabel(job.lastRunAt)}, ${job.lastStatus}` : 'Not run yet'}</dd>
        <dt>Runs</dt><dd>{job.runs}</dd>
      </>}
      <dt>Workspace</dt><dd>{item.workspace}</dd>
    </dl>
    {bot || hasRuns ? <section className="bot-section">
      <h3>Recent runs</h3>
      {hasRuns
        ? <ul className="bot-runs">{recentRuns.map((run, index) => <RunItem key={run.started ?? index} run={run} bot={bot} onOpenSession={onOpenSession} />)}</ul>
        : <p className="row-text">No runs yet.</p>}
    </section> : job.lastReport && <div className="report"><Markdown text={job.lastReport} /></div>}
  </>;
}

export function ScheduleFooter({ bot, job, onAction, onOpenSession, onChat, onTeach, onDuplicate }) {
  const { id } = bot ?? job;
  return <>
    <ScheduleReports bot={bot} job={job} onOpenSession={onOpenSession} />
    <div className="row-actions">
      {bot && <>
        <button type="button" className="primary-button small-button" onClick={() => onChat(id)}
          title="Ask this bot about a report or give it a task"><Icon name="chat" size={14} /> Message</button>
        <button type="button" className="outline-button small-button" onClick={() => onTeach(bot)}
          title="Guide this bot through its task"><Icon name="bot" size={14} /> Teach bot</button>
        <button type="button" className="outline-button small-button" onClick={onDuplicate}><Icon name="copy" size={14} /> Duplicate</button>
        {!bot.schedule && bot.enabled && <button type="button" className="text-button" onClick={() => onAction(id, 'pause')}>Pause</button>}
      </>}
      {job?.lastSession && <button type="button" className="outline-button small-button" onClick={() => onOpenSession(job.lastSession)}>Open last run</button>}
      <ConfirmButton confirmLabel="Confirm delete" onConfirm={() => onAction(id, 'remove')}>Delete</ConfirmButton>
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
    <button type="button" className="bot-run-head" aria-expanded={open} onClick={() => setOpen(value => !value)} disabled={!run.report && !run.session && !changed && !errors.length && !refused}>
      <span className={outcomeTagClass(run.outcome)}>{run.outcome}</span>
      <span>{latest && 'Last report · '}{run.started ? whenLabel(run.started) : 'Unknown time'}</span>
      {changed && <span className="tag tag-sage">Notebook changed</span>}
    </button>
    {open && <div className="bot-run-body">
      {run.report && <div className="report"><Markdown text={run.report} /></div>}
      {refused && <p className="row-text">{refused}</p>}
      {errors.length > 0 && <div className="bot-run-errors"><h4>Errors</h4><ul>{errors.map((error, index) => <li key={index}>{error}</li>)}</ul></div>}
      {changed && (changes
        ? <RunNotebookChange bot={bot} version={run.notebookVersion} />
        : <button type="button" className="outline-button small-button" onClick={() => setChanges(true)}>View notebook changes</button>)}
      {run.session && <button type="button" className="outline-button small-button" onClick={() => onOpenSession(run.session)}
        title="Review each step and its result">Open run details</button>}
    </div>}
  </li>;
}

