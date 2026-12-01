import React, { useState, memo } from 'react';
import { Icon } from './Icons.jsx';
import { Markdown } from './Markdown.jsx';
import { PageHeader, Field, Toggle, Empty, ConfirmButton, ExpandableRow, SearchField, useLoader, whenLabel } from './ui.jsx';
import { schedulerNotice, scheduleLoadError, jobErrorText, isHealthJob, healthSummaryText, healthTagClass, healthChangeLines, healthOptionsText, newResultsText, canBecomeBot,
  offerBackground, backgroundOfferDismissed, dismissBackgroundOffer, DAYS, describeSchedule, scheduleFrom, DEFAULT_WHEN, whenFromSchedule, filterJobs } from './schedule-view.js';
import { RunItem } from './BotsPage.jsx';
import { runTone } from './bots-view.js';
import { outcomeTagClass, RUNNING_TAG, PAUSED_TAG } from './outcome-tags.js';

const api = window.edith;

// The scheduler line under the Schedule and Bots lists (Bots renames it).
export { SchedulerLine };

// The schedule controls shared by the Schedule and Bots editors.
export function WhenFields({ form, change, allowManual = false }) {
  return <>
    <Field label="When">
      <select value={form.kind} onChange={event => change('kind', event.target.value)}>
        {allowManual && <option value="manual">Only when I run it</option>}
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
        <input type="number" min="1" max="999" value={form.every} onChange={event => change('every', event.target.value)} />
        <select value={form.unit} onChange={event => change('unit', event.target.value)}><option value="m">minutes</option><option value="h">hours</option><option value="d">days</option></select>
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

// job: the task to change, or null for a new one. A health check offers
// only its name and timing.
function TaskEditor({ job = null, onSave, onCancel }) {
  const [form, setForm] = useState(() => (job
    ? { name: job.name, ...whenFromSchedule(job.schedule), prompt: job.prompt ?? '', allowComputer: Boolean(job.allowComputer) }
    : { name: '', ...DEFAULT_WHEN, prompt: '', allowComputer: false }));
  const [error, setError] = useState('');
  const health = isHealthJob(job);
  const change = (key, value) => setForm(previous => ({ ...previous, [key]: value }));
  const schedule = scheduleFrom(form);
  const submit = event => {
    event.preventDefault();
    onSave(health ? { name: form.name, schedule } : { name: form.name, schedule, prompt: form.prompt, allowComputer: form.allowComputer })
      .catch(problem => setError(problem.message));
  };
  return <form className="editor" onSubmit={submit}>
    <h2>{job ? `Edit ${job.name}` : 'New scheduled task'}</h2>
    <div className="editor-grid">
      <Field label="Name" hint="Shown in notifications and in your conversations list.">
        <input value={form.name} onChange={event => change('name', event.target.value)} maxLength={80} required autoFocus placeholder="Morning inbox summary" />
      </Field>
      <WhenFields form={form} change={change} />
      {!health && <><div className="wide"><Field label="Instructions" hint="Runs as a new conversation with nobody watching, so say exactly what to do and what to report.">
        <textarea rows={4} value={form.prompt} onChange={event => change('prompt', event.target.value)} maxLength={8000} required
          placeholder="Check my unread email and list anything that needs a reply today, with who it's from." />
      </Field></div>
      <div className="wide"><Toggle label="Allow computer use" checked={form.allowComputer} onChange={value => change('allowComputer', value)}
        description="Lets the run use apps and signed-in websites on this computer. Leave off for web research and files." /></div></>}
    </div>
    {schedule && <p className="page-note">{describeSchedule(schedule)}{job ? '.' : ', in this workspace.'}</p>}
    {error && <p className="form-error" role="alert">{error}</p>}
    <div className="editor-actions">
      <button type="button" className="outline-button" onClick={onCancel}>Cancel</button>
      <button type="submit" className="primary-button">{job ? 'Save task' : 'Schedule task'}</button>
    </div>
  </form>;
}

function statusTag(job) {
  if (!job.enabled) return <span className={PAUSED_TAG}>Paused</span>;
  if (job.lastStatus === 'running') return <span className={RUNNING_TAG}>Running</span>;
  if (job.lastStatus && runTone(job.lastStatus) !== 'good') return <span className={outcomeTagClass(job.lastStatus)}>{job.lastStatus}</span>;
  return null;
}

function TaskRow({ job, onAction, onOpenSession, onEdit, onMakeBot }) {
  const fresh = newResultsText(job);
  // Expanding the row is looking at its runs: they are no longer new.
  const opened = () => { if (job.newResults > 0) onAction(job.id, 'seen'); };
  const failure = jobErrorText(job);
  const health = isHealthJob(job);
  const healthSummary = healthSummaryText(job);
  const changes = healthChangeLines(job);
  return <ExpandableRow onOpen={opened}
    title={<><span>{job.name}</span>{statusTag(job)}{fresh && <span className="tag tag-sage">{fresh}</span>}{health && <span className={healthTagClass(job)}>Health check</span>}{job.allowComputer && <span className="tag tag-brass">Computer</span>}</>}
    sub={<>
      <div className="row-sub">{describeSchedule(job.schedule)}{healthSummary && ` · Last: ${healthSummary}`}</div>
      {failure && <div className="row-error">{failure}</div>}
    </>}
    meta={job.enabled && job.nextRunAt ? `Next ${whenLabel(job.nextRunAt)}` : job.lastRunAt ? `Last ${whenLabel(job.lastRunAt)}` : ''}>
    <p className="row-text">{health ? healthOptionsText(job) : job.prompt}</p>
    {changes.length > 0 && <ul className="row-text">{changes.map((line, index) => <li key={index}>{line}</li>)}</ul>}
    <dl className="row-facts">
      <dt>Last run</dt><dd>{job.lastRunAt ? `${whenLabel(job.lastRunAt)}, ${job.lastStatus}` : 'Not run yet'}</dd>
      <dt>Runs</dt><dd>{job.runs}</dd>
      <dt>Workspace</dt><dd>{job.workspace}</dd>
    </dl>
    {Array.isArray(job.recentRuns) && job.recentRuns.length > 0
      ? <section className="bot-section"><h3>Recent runs</h3>
        <ul className="bot-runs">{job.recentRuns.map((run, index) => <RunItem key={run.started ?? index} run={run} onOpenSession={onOpenSession} />)}</ul></section>
      : job.lastReport && <div className="report"><Markdown text={job.lastReport} /></div>}
    <div className="row-actions">
      <button type="button" className="outline-button small-button" onClick={() => onAction(job.id, 'run')}><Icon name="play" size={14} /> Run now</button>
      <button type="button" className="outline-button small-button" onClick={() => onAction(job.id, job.enabled ? 'pause' : 'resume')}>
        <Icon name={job.enabled ? 'pause' : 'play'} size={14} /> {job.enabled ? 'Pause' : 'Resume'}
      </button>
      <button type="button" className="outline-button small-button" onClick={() => onEdit(job)}><Icon name="pencil" size={14} /> Edit</button>
      {job.lastSession && <button type="button" className="outline-button small-button" onClick={() => onOpenSession(job.lastSession)}>Open last run</button>}
      {canBecomeBot(job) && <ConfirmButton confirmLabel="Confirm: make it a bot" onConfirm={() => onMakeBot(job.id)}
        className="outline-button small-button">Make this a bot</ConfirmButton>}
      <ConfirmButton confirmLabel="Confirm delete" onConfirm={() => onAction(job.id, 'remove')}>Delete</ConfirmButton>
    </div>
  </ExpandableRow>;
}

function SchedulerLine({ scheduler, background, count = 0, rename = text => text }) {
  const notice = schedulerNotice(scheduler, background);
  const [offered, setOffered] = useState(() => offerBackground(background, count) && !backgroundOfferDismissed());
  const [error, setError] = useState('');
  const close = () => { dismissBackgroundOffer(); setOffered(false); };
  const turnOn = () => api.autostart.set(true).then(close, problem => setError(problem.message));
  return <>
    {notice.tone === 'warning' ? <p className="page-warning" role="status">{rename(notice.text)}</p> : <p className="page-note">{rename(notice.text)}</p>}
    {offered && offerBackground(background, count) && <div className="background-offer" role="status">
      <span>{rename('Run scheduled tasks when Wingman is closed? Wingman then starts a background scheduler when you sign in.')}</span>
      <button type="button" className="primary-button small-button" onClick={turnOn}>Turn on</button>
      <button type="button" className="outline-button small-button" onClick={close}>Not now</button>
      {error && <span className="form-error" role="alert">{error}</span>}
    </div>}
  </>;
}

export const SchedulePage = memo(function SchedulePage({ refresh, onError, onChanged, onOpenSession, onOpenBot }) {
  const { data, error, setData } = useLoader(api.schedule, refresh);
  const [editing, setEditing] = useState(null); // null | 'new' | job
  const [query, setQuery] = useState('');
  const save = fields => (editing === 'new' ? api.createScheduledTask(fields) : api.scheduleAction(editing.id, 'edit', fields))
    .then(next => { setData(next); setEditing(null); onChanged(); });
  const loadError = scheduleLoadError(data);
  const jobs = Array.isArray(data?.jobs) ? data.jobs : [];
  const shown = filterJobs(jobs, query);
  const act = (id, action) => api.scheduleAction(id, action).then(next => { setData(next); onChanged(); }).catch(onError);
  // The task is a bot now: its chat opens, with its past runs on the Bots page.
  const makeBot = id => api.scheduleAction(id, 'make-bot').then(next => { setData(next); onChanged(); onOpenBot?.(next.bot ?? id); }).catch(onError);
  return <main className="page" aria-label="Schedule">
    <PageHeader title="Schedule" description="Tasks Wingman runs on its own, once or on repeat, and reports back on.">
      <button className="primary-button" onClick={() => setEditing('new')}><Icon name="plus" size={16} /> New task</button>
    </PageHeader>
    {editing && <TaskEditor key={editing === 'new' ? 'new' : editing.id} job={editing === 'new' ? null : editing} onSave={save} onCancel={() => setEditing(null)} />}
    {error && <p className="load-error">{error}</p>}
    {loadError && <p className="load-error" role="alert">{loadError}</p>}
    {jobs.length > 0 && <div className="page-toolbar">
      <SearchField value={query} onChange={setQuery} placeholder="Search tasks" label="Search scheduled tasks" />
    </div>}
    {data && (jobs.length
      ? (shown.length
        ? <div className="rows">{shown.map(job => <TaskRow key={job.id} job={job} onAction={act} onOpenSession={onOpenSession} onEdit={setEditing} onMakeBot={makeBot} />)}</div>
        : <Empty title="Nothing matches">Try other words.</Empty>)
      : !loadError && <Empty title="Nothing scheduled">Add a task here, or ask in a conversation: "every weekday at 8, summarize my unread email."</Empty>)}
    {data && <SchedulerLine scheduler={data.scheduler} background={data.background} count={jobs.length} />}
  </main>;
});
