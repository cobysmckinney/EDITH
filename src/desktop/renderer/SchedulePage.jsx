import React, { useState } from 'react';
import { Icon } from './Icons.jsx';
import { Markdown } from './Markdown.jsx';
import { PageHeader, Field, Toggle, Empty, ConfirmButton, useLoader, whenLabel } from './ui.jsx';
import { schedulerNotice, scheduleLoadError, jobErrorText, isHealthJob, healthSummaryText, healthTone, healthChangeLines, healthOptionsText } from './schedule-view.js';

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

function TaskEditor({ onCreate, onCancel }) {
  const [form, setForm] = useState({ name: '', ...DEFAULT_WHEN, prompt: '', allowComputer: false });
  const [error, setError] = useState('');
  const change = (key, value) => setForm(previous => ({ ...previous, [key]: value }));
  const schedule = scheduleFrom(form);
  const submit = event => {
    event.preventDefault();
    onCreate({ name: form.name, schedule, prompt: form.prompt, allowComputer: form.allowComputer }).catch(problem => setError(problem.message));
  };
  return <form className="editor" onSubmit={submit}>
    <h2>New scheduled task</h2>
    <div className="editor-grid">
      <Field label="Name" hint="Shown in notifications and in your conversations list.">
        <input value={form.name} onChange={event => change('name', event.target.value)} maxLength={80} required autoFocus placeholder="Morning inbox summary" />
      </Field>
      <WhenFields form={form} change={change} />
      <div className="wide"><Field label="Instructions" hint="Runs as a new conversation with nobody watching, so say exactly what to do and what to report.">
        <textarea rows={4} value={form.prompt} onChange={event => change('prompt', event.target.value)} maxLength={8000} required
          placeholder="Check my unread email and list anything that needs a reply today, with who it's from." />
      </Field></div>
      <div className="wide"><Toggle label="Allow computer use" checked={form.allowComputer} onChange={value => change('allowComputer', value)}
        description="Lets the run use apps and signed-in websites on this computer. Leave off for web research and files." /></div>
    </div>
    {schedule && <p className="page-note">{describeSchedule(schedule)}, in this workspace.</p>}
    {error && <p className="form-error" role="alert">{error}</p>}
    <div className="editor-actions">
      <button type="button" className="outline-button" onClick={onCancel}>Cancel</button>
      <button type="submit" className="primary-button">Schedule task</button>
    </div>
  </form>;
}

function statusTag(job) {
  if (!job.enabled) return <span className="tag">Paused</span>;
  if (job.lastStatus === 'running') return <span className="tag tag-brass">Running</span>;
  if (job.lastStatus && !['Finished', 'Needs verification'].includes(job.lastStatus)) return <span className="tag tag-rose">{job.lastStatus}</span>;
  return null;
}

const HEALTH_TAG = { ok: 'tag tag-sage', warn: 'tag tag-brass', fail: 'tag tag-rose' };

function TaskRow({ job, onAction, onOpenSession }) {
  const [open, setOpen] = useState(false);
  const failure = jobErrorText(job);
  const health = isHealthJob(job);
  const healthSummary = healthSummaryText(job);
  const changes = healthChangeLines(job);
  return <div className="row">
    <button type="button" className="row-head" aria-expanded={open} onClick={() => setOpen(value => !value)}>
      <div className="row-main">
        <div className="row-title"><span>{job.name}</span>{statusTag(job)}{health && <span className={HEALTH_TAG[healthTone(job)] ?? 'tag'}>Health check</span>}{job.allowComputer && <span className="tag tag-brass">Computer</span>}</div>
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
      {job.lastReport && <div className="report"><Markdown text={job.lastReport} /></div>}
      <div className="row-actions">
        <button type="button" className="outline-button small-button" onClick={() => onAction(job.id, 'run')}><Icon name="play" size={14} /> Run now</button>
        <button type="button" className="outline-button small-button" onClick={() => onAction(job.id, job.enabled ? 'pause' : 'resume')}>
          <Icon name={job.enabled ? 'pause' : 'play'} size={14} /> {job.enabled ? 'Pause' : 'Resume'}
        </button>
        {job.lastSession && <button type="button" className="outline-button small-button" onClick={() => onOpenSession(job.lastSession)}>Open last run</button>}
        <ConfirmButton confirmLabel="Confirm delete" onConfirm={() => onAction(job.id, 'remove')}>Delete</ConfirmButton>
      </div>
    </div>}
  </div>;
}

function SchedulerLine({ scheduler }) {
  const notice = schedulerNotice(scheduler);
  if (notice.tone === 'warning') return <p className="page-warning" role="status">{notice.text}</p>;
  return <p className="page-note">{notice.text}</p>;
}

export function SchedulePage({ refresh, onError, onChanged, onOpenSession }) {
  const { data, error, setData } = useLoader(api.schedule, refresh);
  const [creating, setCreating] = useState(false);
  const create = fields => api.createScheduledTask(fields).then(next => { setData(next); setCreating(false); onChanged(); });
  const loadError = scheduleLoadError(data);
  const jobs = Array.isArray(data?.jobs) ? data.jobs : [];
  const act = (id, action) => api.scheduleAction(id, action).then(next => { setData(next); onChanged(); }).catch(onError);
  return <main className="page" aria-label="Schedule">
    <PageHeader title="Schedule" description="Tasks EDITH runs on its own, once or on repeat, and reports back on.">
      <button className="primary-button" onClick={() => setCreating(true)}><Icon name="plus" size={16} /> New task</button>
    </PageHeader>
    {creating && <TaskEditor onCreate={create} onCancel={() => setCreating(false)} />}
    {error && <p className="load-error">{error}</p>}
    {loadError && <p className="load-error" role="alert">{loadError}</p>}
    {data && (jobs.length
      ? <div className="rows">{jobs.map(job => <TaskRow key={job.id} job={job} onAction={act} onOpenSession={onOpenSession} />)}</div>
      : !loadError && <Empty title="Nothing scheduled">Add a task here, or ask in a conversation: "every weekday at 8, summarize my unread email."</Empty>)}
    {data && <SchedulerLine scheduler={data.scheduler} />}
  </main>;
}
