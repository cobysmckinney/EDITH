import React, { useState } from 'react';
import { Icon } from './Icons.jsx';
import { Markdown } from './Markdown.jsx';
import { PageHeader, Field, Toggle, Empty, ConfirmButton, useLoader, whenLabel } from './ui.jsx';
import { schedulerNotice, scheduleLoadError, jobErrorText, isHealthJob, healthSummaryText, healthTone, healthChangeLines, healthOptionsText, newResultsText, canBecomeBot,
  offerBackground, backgroundOfferDismissed, dismissBackgroundOffer } from './schedule-view.js';
import { RunItem } from './BotsPage.jsx';
import { outcomeTagClass, runTone } from './bots-view.js';

const api = window.edith;
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

function clock(hour, minute) {
  return new Date(2000, 0, 1, Number(hour), Number(minute)).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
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
    return `Once, ${new Date(year, month - 1, day, Number(once[2]), Number(once[3])).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}`;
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
  if (!job.enabled) return <span className="tag">Paused</span>;
  if (job.lastStatus === 'running') return <span className="tag tag-brass">Running</span>;
  if (job.lastStatus && runTone(job.lastStatus) !== 'good') return <span className={outcomeTagClass(job.lastStatus)}>{job.lastStatus}</span>;
  return null;
}

const HEALTH_TAG = { ok: 'tag tag-sage', warn: 'tag tag-brass', fail: 'tag tag-rose' };

function TaskRow({ job, onAction, onOpenSession, onEdit, onMakeBot }) {
  const [open, setOpen] = useState(false);
  const fresh = newResultsText(job);
  // Expanding the row is looking at its runs: they are no longer new.
  const toggle = () => setOpen(value => {
    if (!value && job.newResults > 0) onAction(job.id, 'seen');
    return !value;
  });
  const failure = jobErrorText(job);
  const health = isHealthJob(job);
  const healthSummary = healthSummaryText(job);
  const changes = healthChangeLines(job);
  return <div className="row">
    <button type="button" className="row-head" aria-expanded={open} onClick={toggle}>
      <div className="row-main">
        <div className="row-title"><span>{job.name}</span>{statusTag(job)}{fresh && <span className="tag tag-sage">{fresh}</span>}{health && <span className={HEALTH_TAG[healthTone(job)] ?? 'tag'}>Health check</span>}{job.allowComputer && <span className="tag tag-brass">Computer</span>}</div>
        <div className="row-sub">{describeSchedule(job.schedule)}{healthSummary && ` · Last: ${healthSummary}`}</div>
        {failure && <div className="row-error">{failure}</div>}
      </div>
      <div className="row-meta">{job.enabled && job.nextRunAt ? `Next ${whenLabel(job.nextRunAt)}` : job.lastRunAt ? `Last ${whenLabel(job.lastRunAt)}` : ''}</div>
    </button>
    {open && <div className="row-body">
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
    </div>}
  </div>;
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
      <span>{rename('Run scheduled tasks when EDITH is closed? EDITH then starts a background scheduler when you sign in.')}</span>
      <button type="button" className="primary-button small-button" onClick={turnOn}>Turn on</button>
      <button type="button" className="outline-button small-button" onClick={close}>Not now</button>
      {error && <span className="form-error" role="alert">{error}</span>}
    </div>}
  </>;
}

export function SchedulePage({ refresh, onError, onChanged, onOpenSession, onOpenBot }) {
  const { data, error, setData } = useLoader(api.schedule, refresh);
  const [editing, setEditing] = useState(null); // null | 'new' | job
  const save = fields => (editing === 'new' ? api.createScheduledTask(fields) : api.scheduleAction(editing.id, 'edit', fields))
    .then(next => { setData(next); setEditing(null); onChanged(); });
  const loadError = scheduleLoadError(data);
  const jobs = Array.isArray(data?.jobs) ? data.jobs : [];
  const act = (id, action) => api.scheduleAction(id, action).then(next => { setData(next); onChanged(); }).catch(onError);
  // The task is a bot now: its chat opens, with its past runs on the Bots page.
  const makeBot = id => api.scheduleAction(id, 'make-bot').then(next => { setData(next); onChanged(); onOpenBot?.(next.bot ?? id); }).catch(onError);
  return <main className="page" aria-label="Schedule">
    <PageHeader title="Schedule" description="Tasks EDITH runs on its own, once or on repeat, and reports back on.">
      <button className="primary-button" onClick={() => setEditing('new')}><Icon name="plus" size={16} /> New task</button>
    </PageHeader>
    {editing && <TaskEditor key={editing === 'new' ? 'new' : editing.id} job={editing === 'new' ? null : editing} onSave={save} onCancel={() => setEditing(null)} />}
    {error && <p className="load-error">{error}</p>}
    {loadError && <p className="load-error" role="alert">{loadError}</p>}
    {data && (jobs.length
      ? <div className="rows">{jobs.map(job => <TaskRow key={job.id} job={job} onAction={act} onOpenSession={onOpenSession} onEdit={setEditing} onMakeBot={makeBot} />)}</div>
      : !loadError && <Empty title="Nothing scheduled">Add a task here, or ask in a conversation: "every weekday at 8, summarize my unread email."</Empty>)}
    {data && <SchedulerLine scheduler={data.scheduler} background={data.background} count={jobs.length} />}
  </main>;
}
