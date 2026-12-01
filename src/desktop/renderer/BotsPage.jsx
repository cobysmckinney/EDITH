import React, { useEffect, useState, memo } from 'react';
import { Icon } from './Icons.jsx';
import { Markdown } from './Markdown.jsx';
import { PageHeader, Field, Toggle, Empty, ConfirmButton, ExpandableRow, SearchField, useLoader, whenLabel } from './ui.jsx';
import { WhenFields, SchedulerLine } from './SchedulePage.jsx';
import { scheduleLoadError, DEFAULT_WHEN, scheduleFrom, whenFromSchedule, describeSchedule } from './schedule-view.js';
import { botStatus, botScheduleText, filterBots, waitingReportsText, notebookAuthorText, diffCountText } from './bots-view.js';
import { outcomeTagClass } from './outcome-tags.js';
import { diffLines } from './learning-view.js';

const api = window.edith;

// A line diff of notebook text. The notebook is written by the model, so every
// line is a text node: nothing in it is treated as markup.
function NotebookDiff({ diff, label }) {
  if (!diff) return <p className="page-note">No earlier version to compare with.</p>;
  return <pre className="skill-diff" aria-label={label}>
    {diffLines(diff).map((line, index) => <span key={index} className={`diff-line diff-${line.kind}`}>{line.text}{'\n'}</span>)}
  </pre>;
}

// The notebook's kept versions, newest first, each with what changed and Restore.
function NotebookHistory({ bot, onAction, onClose }) {
  const [versions, setVersions] = useState(null);
  const [error, setError] = useState('');
  const [shown, setShown] = useState(null);
  const load = () => api.bots.notebookHistory(bot.id).then(setVersions, problem => setError(problem.message));
  useEffect(() => { load(); }, [bot.id, bot.notebookUpdated]);
  const restore = version => onAction(bot.id, 'restore-notebook-version', version).then(load).catch(problem => setError(problem.message));
  return <div className="bot-notebook-history">
    <div className="bot-section-head"><h4>History</h4>
      <button type="button" className="outline-button small-button" onClick={onClose}>Close history</button></div>
    {error && <p className="form-error" role="alert">{error}</p>}
    {versions && !versions.length && <p className="row-text">No versions yet. Each change to the notebook from now on is kept here.</p>}
    {versions && versions.length > 0 && <ul className="bot-runs">{versions.map((entry, index) => <li key={entry.version} className="bot-run">
      <button type="button" className="bot-run-head" aria-expanded={shown === entry.version} onClick={() => setShown(value => (value === entry.version ? null : entry.version))}>
        <span className="tag">v{entry.version}</span>
        <span>{entry.at ? whenLabel(entry.at) : 'Unknown time'} · {notebookAuthorText(entry, whenLabel)}{diffCountText(entry.diff) && ` · ${diffCountText(entry.diff)}`}{index === 0 ? ' · current' : ''}</span>
      </button>
      {shown === entry.version && <div className="bot-run-body">
        <NotebookDiff diff={entry.diff} label={`Changes in version ${entry.version}`} />
        {index > 0 && <button type="button" className="outline-button small-button" onClick={() => restore(entry.version)}>
          <Icon name="back" size={14} /> Restore this version</button>}
      </div>}
    </li>)}</ul>}
  </div>;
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

function BotEditor({ bot, limits, onSave, onCancel }) {
  const [form, setForm] = useState(() => ({
    name: bot?.name ?? '', mission: bot?.mission ?? '', allowComputer: Boolean(bot?.allowComputer),
    ...(bot ? whenFromSchedule(bot.schedule) : { ...DEFAULT_WHEN, kind: 'manual' }),
  }));
  const [error, setError] = useState('');
  const change = (key, value) => setForm(previous => ({ ...previous, [key]: value }));
  const schedule = scheduleFrom(form);
  const submit = event => {
    event.preventDefault();
    onSave({ name: form.name, mission: form.mission, schedule, allowComputer: form.allowComputer }).catch(problem => setError(problem.message));
  };
  return <form className="editor" onSubmit={submit}>
    <h2>{bot ? `Edit ${bot.name}` : 'New bot'}</h2>
    <div className="editor-grid">
      <Field label="Name" hint="Shown in notifications, the sidebar and run history.">
        <input value={form.name} onChange={event => change('name', event.target.value)} maxLength={80} required autoFocus placeholder="Inbox triage" />
      </Field>
      <WhenFields form={form} change={change} allowManual />
      <div className="wide"><Field label="Mission" hint="What the bot does each run, where, what to skip, and what to report. Runs happen with nobody watching.">
        <textarea rows={5} value={form.mission} onChange={event => change('mission', event.target.value)} maxLength={limits?.mission ?? 8000} required
          placeholder="Go through my unread email. Archive newsletters and receipts, flag anything from clients, and list what needs a reply today with who it's from." />
      </Field></div>
      <div className="wide"><Toggle label="Allow computer use" checked={form.allowComputer} onChange={value => change('allowComputer', value)}
        description="Lets runs use apps and signed-in websites on this computer. Leave off for web research and files." /></div>
    </div>
    <p className="page-note">{schedule ? `${describeSchedule(schedule)}, in this workspace.` : 'Runs only when you start it, from here or from a chat.'}</p>
    {error && <p className="form-error" role="alert">{error}</p>}
    <div className="editor-actions">
      <button type="button" className="outline-button" onClick={onCancel}>Cancel</button>
      <button type="submit" className="primary-button">{bot ? 'Save bot' : 'Create bot'}</button>
    </div>
  </form>;
}

function Notebook({ bot, limits, onAction }) {
  const [editing, setEditing] = useState(false);
  const [history, setHistory] = useState(false);
  const [draft, setDraft] = useState('');
  const [error, setError] = useState('');
  const start = () => { setDraft(bot.notebook); setError(''); setEditing(true); };
  const save = () => onAction(bot.id, 'notebook', draft).then(() => setEditing(false)).catch(problem => setError(problem.message));
  return <section className="bot-section">
    <div className="bot-section-head">
      <h3>Notebook</h3>
      <span className="row-sub">{bot.notebookUpdated ? `Updated ${whenLabel(bot.notebookUpdated)}` : 'Nothing learned yet'}</span>
    </div>
    {editing
      ? <>
        <textarea className="bot-notebook-editor" rows={12} value={draft} maxLength={limits?.notebook ?? 8000} onChange={event => setDraft(event.target.value)} />
        <p className="page-note">{draft.length} of {limits?.notebook ?? 8000} characters. The bot reads this at the start of every run.</p>
        {error && <p className="form-error" role="alert">{error}</p>}
        <div className="row-actions">
          <button type="button" className="outline-button small-button" onClick={() => setEditing(false)}>Cancel</button>
          <button type="button" className="primary-button small-button" onClick={save}>Save notebook</button>
        </div>
      </>
      : <>
        {bot.notebook
          ? <div className="report"><Markdown text={bot.notebook} /></div>
          : <p className="row-text">Empty. The bot writes down how it did the task after its first run, or teach it in its chat.</p>}
        <div className="row-actions">
          <button type="button" className="outline-button small-button" onClick={start}><Icon name="pencil" size={14} /> Edit notebook</button>
          {bot.notebookHasPrevious && <button type="button" className="outline-button small-button" onClick={() => onAction(bot.id, 'restore-notebook')}>
            <Icon name="back" size={14} /> Undo last change</button>}
          {!history && <button type="button" className="outline-button small-button" onClick={() => setHistory(true)}>History</button>}
        </div>
        {history && <NotebookHistory bot={bot} onAction={onAction} onClose={() => setHistory(false)} />}
      </>}
  </section>;
}

// bot: the bot whose run this is, for the notebook change it made (a
// scheduled task's runs have none).
export function RunItem({ run, bot = null, onOpenSession }) {
  const [open, setOpen] = useState(false);
  const [changes, setChanges] = useState(false);
  const changed = Boolean(bot) && Number.isSafeInteger(run.notebookVersion);
  const errors = Array.isArray(run.errors) ? run.errors.filter(error => typeof error === 'string' && error) : [];
  return <li className="bot-run">
    <button type="button" className="bot-run-head" aria-expanded={open} onClick={() => setOpen(value => !value)} disabled={!run.report && !run.session && !changed && !errors.length}>
      <span className={outcomeTagClass(run.outcome)}>{run.outcome}</span>
      <span>{run.started ? whenLabel(run.started) : 'Unknown time'}</span>
      {changed && <span className="tag tag-sage">Notebook changed</span>}
    </button>
    {open && <div className="bot-run-body">
      {run.report && <div className="report"><Markdown text={run.report} /></div>}
      {errors.length > 0 && <div className="bot-run-errors"><h4>Errors</h4><ul>{errors.map((error, index) => <li key={index}>{error}</li>)}</ul></div>}
      {changed && (changes
        ? <RunNotebookChange bot={bot} version={run.notebookVersion} />
        : <button type="button" className="outline-button small-button" onClick={() => setChanges(true)}>View notebook changes</button>)}
      {run.session && <button type="button" className="outline-button small-button" onClick={() => onOpenSession(run.session)}
        title="Opens everything this run did, step by step, as a chat of its own">Open the run's conversation</button>}
    </div>}
  </li>;
}

function BotRow({ bot, limits, focused, onAction, onNotebookAction, onEdit, onChat, onTeach, onOpenSession }) {
  const status = botStatus(bot);
  // focused: opened from the sidebar, so the row expands and comes into view.
  return <ExpandableRow focused={focused} data-bot-id={bot.id}
    title={<><span>{bot.name}</span>{status && <span className={status.className}>{status.label}</span>}
      {waitingReportsText(bot) && <span className="tag tag-sage" title="Open the chat with this bot to read it">{waitingReportsText(bot)}</span>}
      {bot.allowComputer && <span className="tag tag-brass">Computer</span>}</>}
    sub={<>
      <div className="row-sub">{botScheduleText(bot, describeSchedule)} · {bot.runs === 1 ? '1 run' : `${bot.runs} runs`}{bot.notebook ? ' · has notebook' : ''}</div>
      {status?.error && <div className="row-error">{status.error}</div>}
    </>}
    meta={bot.enabled && bot.nextRunAt ? `Next ${whenLabel(bot.nextRunAt)}` : bot.lastRunAt ? `Last ${whenLabel(bot.lastRunAt)}` : 'Not run yet'}>
    <section className="bot-section">
      <h3>Mission</h3>
      <p className="row-text">{bot.mission}</p>
    </section>
    <Notebook bot={bot} limits={limits} onAction={onNotebookAction} />
    <section className="bot-section">
      <h3>Recent runs</h3>
      {bot.recentRuns.length
        ? <ul className="bot-runs">{bot.recentRuns.map((run, index) => <RunItem key={run.started ?? index} run={run} bot={bot} onOpenSession={onOpenSession} />)}</ul>
        : <p className="row-text">No runs yet.</p>}
    </section>
    <dl className="row-facts"><dt>Workspace</dt><dd>{bot.workspace}</dd></dl>
    <div className="row-actions">
      <button type="button" className="primary-button small-button" onClick={() => onChat(bot.id)}
        title="Talk to this bot: ask what it found, correct it, or have it do the task while you watch"><Icon name="chat" size={14} /> Chat</button>
      <button type="button" className="outline-button small-button" onClick={() => onAction(bot.id, 'run')} disabled={bot.lastStatus === 'running'}>
        <Icon name="play" size={14} /> Run now</button>
      <button type="button" className="outline-button small-button" onClick={() => onTeach(bot)}
        title="Opens the chat with this bot, ready to do its task with you watching"><Icon name="bot" size={14} /> Teach in chat</button>
      <button type="button" className="outline-button small-button" onClick={() => onEdit(bot)}><Icon name="pencil" size={14} /> Edit</button>
      <button type="button" className="outline-button small-button" onClick={() => onAction(bot.id, bot.enabled ? 'pause' : 'resume')}>
        <Icon name={bot.enabled ? 'pause' : 'play'} size={14} /> {bot.enabled ? 'Pause' : 'Resume'}
      </button>
      <ConfirmButton confirmLabel="Confirm delete" onConfirm={() => onAction(bot.id, 'remove')}>Delete</ConfirmButton>
    </div>
  </ExpandableRow>;
}

export const BotsPage = memo(function BotsPage({ refresh, focus, onChanged, onError, onChat, onTeach, onOpenSession }) {
  const { data, error, setData } = useLoader(api.bots.view, refresh);
  const [editing, setEditing] = useState(null); // null | 'new' | bot
  const [query, setQuery] = useState('');
  // "New bot" in the sidebar opens the editor; a bot opened from it is shown even if a search would hide it.
  useEffect(() => { if (focus?.target === 'new') setEditing('new'); else if (focus?.target) setQuery(''); }, [focus?.nonce]);
  const loadError = scheduleLoadError(data);
  const bots = Array.isArray(data?.bots) ? data.bots : [];
  const shown = filterBots(bots, query, describeSchedule);
  const save = fields => (editing === 'new' ? api.bots.create(fields) : api.bots.action(editing.id, 'edit', fields))
    .then(next => { setData(next); setEditing(null); onChanged?.(); });
  const act = (id, action, payload) => api.bots.action(id, action, payload).then(next => { setData(next); onChanged?.(); }, problem => { onError(problem); throw problem; });
  const quietAct = (id, action, payload) => act(id, action, payload).catch(() => {});
  return <main className="page" aria-label="Bots">
    <PageHeader title="Bots" description="Give Wingman a job to keep doing. Each bot learns the task in its notebook, gets better every run, and waits for the next one. Chat with a bot to ask what it found or tell it what to change.">
      <button className="primary-button" onClick={() => setEditing('new')}><Icon name="plus" size={16} /> New bot</button>
    </PageHeader>
    {editing && <BotEditor key={editing === 'new' ? 'new' : editing.id} bot={editing === 'new' ? null : editing} limits={data?.limits} onSave={save} onCancel={() => setEditing(null)} />}
    {error && <p className="load-error">{error}</p>}
    {loadError && <p className="load-error" role="alert">{loadError}</p>}
    {bots.length > 0 && <div className="page-toolbar">
      <SearchField value={query} onChange={setQuery} placeholder="Search bots" label="Search bots" />
    </div>}
    {data && (bots.length
      ? (shown.length
        ? <div className="rows">{shown.map(bot => <BotRow key={bot.id} bot={bot} limits={data.limits} onAction={quietAct} onNotebookAction={act}
            focused={focus?.target === bot.id ? focus.nonce : 0} onEdit={setEditing} onChat={onChat} onTeach={onTeach} onOpenSession={onOpenSession} />)}</div>
        : <Empty title="Nothing matches">Try other words.</Empty>)
      : !loadError && <Empty title="No bots yet">Create one here, or ask in a chat: "make a bot that checks my inbox every weekday at 8 and tells me what needs a reply."</Empty>)}
    {data && <SchedulerLine scheduler={data.scheduler} background={data.background} count={bots.length}
      rename={text => text.replace(/Scheduled tasks/g, 'Bots and scheduled tasks')} />}
  </main>;
});
