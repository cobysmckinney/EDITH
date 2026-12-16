import React, { useEffect, useState, memo } from 'react';
import { Icon } from './Icons.jsx';
import { Markdown } from './Markdown.jsx';
import { PageHeader, Field, Empty, ConfirmButton, ExpandableRow, SearchField, Toggle, useLoader, whenLabel } from './ui.jsx';
import { RunItem, WhenFields, SchedulerLine, NotebookDiff, ScheduleFileNotice } from './ScheduleParts.jsx';
import { TaskRow } from './TaskRow.jsx';
import { MODE_NAMES, JOB_APPROVAL_MODES, UNATTENDED_MODE_NOTES } from '../../approval-wording.js';
import { scheduleLoadError, DEFAULT_WHEN, scheduleFrom, whenFromSchedule, describeSchedule, isHealthJob, canBecomeBot } from './schedule-view.js';
import { botStatus, botScheduleText, waitingReportsText, notebookAuthorText, diffCountText, botListEntries, entryKindText, filterEntries,
  upcomingDays, botsPageNotice, botChatAfterSave } from './bots-view.js';

const api = window.wingman;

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

// The one editor for bots and scheduled tasks (board M9). entry: the bot or
// task to change ({ type, id, item }), or null for a new one. "Learns from
// each run" is what makes it a bot: on for a new one, and for a task off,
// where turning it on makes the task a bot when it is saved (the task's
// "Make this a bot"). A bot stays a bot. A health check, which runs without
// a model, offers only its name and timing. The approval mode is the one
// its unattended runs work in: a new one starts in Works on its own, since
// nobody is there to approve; one saved without a mode shows what the
// Settings default makes it now, and saving gives it that mode for good.
// onSave({ learns, name, instructions, schedule, approvalMode }) resolves
// once saved (approvalMode undefined for a health check).
function ItemEditor({ entry, limits, onSave, onCancel }) {
  const item = entry?.item ?? null;
  const health = entry?.type === 'task' && isHealthJob(item);
  const canLearn = !entry || (entry.type === 'task' && canBecomeBot(item));
  const [form, setForm] = useState(() => ({
    name: item?.name ?? '',
    instructions: (entry?.type === 'bot' ? item?.mission : item?.prompt) ?? '',
    learns: entry ? entry.type === 'bot' : true,
    approvalMode: JOB_APPROVAL_MODES.includes(item?.approvalMode) ? item.approvalMode : 'auto',
    ...(item ? whenFromSchedule(item.schedule) : { ...DEFAULT_WHEN, kind: 'manual' }),
  }));
  const [error, setError] = useState('');
  const change = (key, value) => setForm(previous => ({ ...previous, [key]: value }));
  // A scheduled task needs a schedule: "Only when I run it" is a bot's.
  const setLearns = learns => setForm(previous => ({ ...previous, learns, ...(!learns && previous.kind === 'manual' ? { kind: DEFAULT_WHEN.kind } : {}) }));
  const schedule = scheduleFrom(form);
  const submit = event => {
    event.preventDefault();
    onSave({ learns: form.learns, name: form.name, instructions: form.instructions, schedule, approvalMode: health ? undefined : form.approvalMode })
      .catch(problem => setError(problem.message));
  };
  const becomesBot = entry?.type === 'task' && form.learns;
  return <form className="editor" onSubmit={submit}>
    <h2>{entry ? `Edit ${item.name}` : 'New bot'}</h2>
    <div className="editor-grid">
      <Field label="Name" hint="Shown in notifications, the sidebar and run history.">
        <input value={form.name} onChange={event => change('name', event.target.value)} maxLength={80} required autoFocus placeholder="Inbox triage" />
      </Field>
      <WhenFields form={form} change={change} allowManual={form.learns} />
      {!health && <div className="wide"><Field label={form.learns ? 'Mission' : 'Instructions'}
        hint="What it does each run, where, what to skip, and what to report. Runs happen with nobody watching.">
        <textarea rows={5} value={form.instructions} onChange={event => change('instructions', event.target.value)} maxLength={limits?.mission ?? 8000} required
          placeholder="Go through my unread email. Archive newsletters and receipts, flag anything from clients, and list what needs a reply today with who it's from." />
      </Field></div>}
      {!health && <Field label="Approval mode"
        hint={UNATTENDED_MODE_NOTES[form.approvalMode]}>
        <select id="bot-approval-mode" value={form.approvalMode} onChange={event => change('approvalMode', event.target.value)}>
          {JOB_APPROVAL_MODES.map(id => <option key={id} value={id}>{MODE_NAMES[id].label}</option>)}
        </select>
      </Field>}
      {canLearn && <div className="wide editor-toggle"><Toggle id="bot-learns" label="Learns from each run" checked={form.learns} onChange={setLearns}
        description={becomesBot
          ? 'Saving makes it a bot: it keeps its runs, gets a notebook and a chat of its own, and cannot be made a scheduled task again.'
          : 'Off: it runs the same instructions each time. On: it keeps a notebook and gets better at the job, and you can chat with it (a bot).'} /></div>}
    </div>
    <p className="page-note">{schedule ? `${describeSchedule(schedule)}${entry ? '.' : ', in this workspace.'}` : 'Runs only when you start it, from here or from a chat.'}</p>
    {error && <p className="form-error" role="alert">{error}</p>}
    <div className="editor-actions">
      <button type="button" className="outline-button" onClick={onCancel}>Cancel</button>
      <button type="submit" className="primary-button">{entry ? (becomesBot ? 'Save as a bot' : 'Save') : form.learns ? 'Create bot' : 'Schedule task'}</button>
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
          {bot.notebookHasPrevious && <button type="button" className="outline-button small-button" onClick={() => onAction(bot.id, 'restore-notebook').catch(() => { /* the action reported it */ })}>
            <Icon name="back" size={14} /> Undo last change</button>}
          {!history && <button type="button" className="outline-button small-button" onClick={() => setHistory(true)}>History</button>}
        </div>
        {history && <NotebookHistory bot={bot} onAction={onAction} onClose={() => setHistory(false)} />}
      </>}
  </section>;
}

function BotRow({ bot, limits, focused, onAction, onNotebookAction, onEdit, onChat, onTeach, onOpenSession }) {
  const status = botStatus(bot);
  // focused: opened from the sidebar or Upcoming, so the row expands and comes into view.
  return <ExpandableRow focused={focused} data-bot-id={bot.id}
    icon={<span className="bot-icon row-kind-icon" aria-hidden="true"><Icon name="bot" size={16} /></span>}
    title={<><span>{bot.name}</span>{status && <span className={status.className}>{status.label}</span>}
      {waitingReportsText(bot) && <span className="tag tag-sage" title="Open the chat with this bot to read it">{waitingReportsText(bot)}</span>}</>}
    sub={<>
      <div className="row-sub">{entryKindText({ type: 'bot', item: bot })} · {botScheduleText(bot, describeSchedule)} · {bot.runs === 1 ? '1 run' : `${bot.runs} runs`}{bot.notebook ? ' · has notebook' : ''}</div>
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
      {!bot.runsDisabled && <button type="button" className="outline-button small-button" onClick={() => onAction(bot.id, 'run')} disabled={bot.lastStatus === 'running'}>
        <Icon name="play" size={14} /> Run now</button>}
      <button type="button" className="outline-button small-button" onClick={() => onTeach(bot)}
        title="Opens the chat with this bot, ready to do its task with you watching"><Icon name="bot" size={14} /> Teach in chat</button>
      <button type="button" className="outline-button small-button" onClick={() => onEdit(bot)}><Icon name="pencil" size={14} /> Edit</button>
      <button type="button" className="outline-button small-button" disabled={bot.runsDisabled && !bot.enabled} onClick={() => onAction(bot.id, bot.enabled ? 'pause' : 'resume')}>
        <Icon name={bot.enabled ? 'pause' : 'play'} size={14} /> {bot.enabled ? 'Pause' : 'Resume'}
      </button>
      <ConfirmButton confirmLabel="Confirm delete" onConfirm={() => onAction(bot.id, 'remove')}>Delete</ConfirmButton>
    </div>
  </ExpandableRow>;
}

// What /schedule opens (board M9): the bots and tasks that will run, by day,
// soonest first. Picking one shows its row in the list.
function Upcoming({ entries, onShow }) {
  const days = upcomingDays(entries);
  if (!days.length) return <Empty title="Nothing coming up">Bots and scheduled tasks that run on a schedule are listed here by their next run. Paused ones wait until you resume them.</Empty>;
  return <div className="upcoming">{days.map(({ day, entries: due }) => <section key={day} className="upcoming-group" aria-label={day}>
    <h2 className="upcoming-day">{day}</h2>
    <ul className="upcoming-list">{due.map(entry => <li key={entry.id}>
      <button type="button" data-entry-id={entry.id} onClick={() => onShow(entry.id)} title={`Show ${entry.name}`}>
        <time dateTime={entry.at}>{entry.time}</time><span>{entry.name}</span><small>{entry.kind}</small>
      </button>
    </li>)}</ul>
  </section>)}</div>;
}

const VIEWS = [['all', 'All'], ['upcoming', 'Upcoming']];

// The Bots page: bots and scheduled tasks in one list (#757), each kept by
// its own store and changed through its own actions. focus: { target (an
// id, or 'new' for the editor), nonce }. view: 'all' or 'upcoming' (what
// /schedule opens), which onView changes.
export const BotsPage = memo(function BotsPage({ refresh, focus, view = 'all', onView, onChanged, onError, onChat, onTeach, onOpenSession }) {
  const bots = useLoader(api.bots.view, refresh);
  const tasks = useLoader(api.schedule, refresh);
  const [editing, setEditing] = useState(null); // null | 'new' | { type, id, item }
  const [query, setQuery] = useState('');
  const [rowFocus, setRowFocus] = useState(null); // { target, nonce }: the row to open
  // An entry picked here or in the sidebar is shown even if a search would hide it.
  const setView = next => onView?.(next);
  const show = (target, nonce = Date.now()) => { setView('all'); setQuery(''); setRowFocus({ target, nonce }); };
  useEffect(() => {
    if (focus?.target === 'new') setEditing('new'); else if (focus?.target) show(focus.target, focus.nonce);
  }, [focus?.nonce]);
  const data = bots.data ?? tasks.data;
  const loadError = scheduleLoadError(bots.data) || scheduleLoadError(tasks.data);
  const error = bots.error || tasks.error;
  const entries = botListEntries(bots.data?.bots, tasks.data?.jobs);
  const shown = filterEntries(entries, query, describeSchedule);
  const changed = () => onChanged?.();
  const save = async ({ learns, name, instructions, schedule, approvalMode }) => {
    let made = null;
    if (editing === 'new') {
      if (learns) { made = await api.bots.create({ name, mission: instructions, schedule, approvalMode }); bots.setData(made); }
      else tasks.setData(await api.createScheduledTask({ name, schedule, prompt: instructions, approvalMode }));
    } else if (editing.type === 'bot') {
      bots.setData(await api.bots.action(editing.id, 'edit', { name, mission: instructions, schedule, approvalMode }));
    } else {
      const health = isHealthJob(editing.item);
      tasks.setData(await api.scheduleAction(editing.id, 'edit', health ? { name, schedule } : { name, schedule, prompt: instructions, approvalMode }));
      // "Learns from each run" turned on: the task becomes a bot with the same id, runs and mode.
      if (learns && !health) {
        made = await api.scheduleAction(editing.id, 'make-bot');
        tasks.setData(made);
        await bots.reload();
      }
    }
    setEditing(null);
    changed();
    // "Create bot" and "Save as a bot" open the new bot's chat; other saves stay on the page.
    const botChat = botChatAfterSave(editing, made);
    if (botChat) onChat(botChat);
  };
  const act = (id, action, payload) => api.bots.action(id, action, payload).then(next => { bots.setData(next); changed(); }, problem => { onError(problem); throw problem; });
  const quietAct = (id, action, payload) => act(id, action, payload).catch(() => {});
  const taskAct = (id, action) => api.scheduleAction(id, action).then(next => { tasks.setData(next); changed(); }).catch(onError);
  const focusedOn = id => (rowFocus?.target === id ? rowFocus.nonce : 0);
  return <main className="page" aria-label="Bots">
    <PageHeader title="Bots" description="Jobs Wingman does on a schedule or when you ask. A bot learns from each run and reports back in its own chat; a scheduled task runs the same instructions each time.">
      <button className="primary-button" onClick={() => { setView('all'); setEditing('new'); }}><Icon name="plus" size={16} /> New bot</button>
    </PageHeader>
    {editing && <ItemEditor key={editing === 'new' ? 'new' : editing.id} entry={editing === 'new' ? null : editing} limits={bots.data?.limits} onSave={save} onCancel={() => setEditing(null)} />}
    {error && <p className="load-error">{error}</p>}
    {loadError && <p className="load-error" role="alert">{loadError}</p>}
    {data && <ScheduleFileNotice notice={data.scheduler?.fileNotice} />}
    {data && <div className="page-toolbar">
      <div className="segmented" role="group" aria-label="Show">
        {VIEWS.map(([id, label]) => <button key={id} type="button" id={`bots-view-${id}`} aria-pressed={view === id} onClick={() => setView(id)}>{label}</button>)}
      </div>
      {view === 'all' && entries.length > 0 && <SearchField value={query} onChange={setQuery} placeholder="Search bots and tasks" label="Search bots and scheduled tasks" />}
    </div>}
    {data && (!entries.length
      ? !loadError && <Empty title="No bots yet">Create one here, or ask in a chat: "make a bot that checks my inbox every weekday at 8 and tells me what needs a reply."</Empty>
      : view === 'upcoming'
        ? <Upcoming entries={entries} onShow={show} />
        : shown.length
          ? <div className="rows">{shown.map(({ type, id, item }) => (type === 'bot'
            ? <BotRow key={id} bot={item} limits={bots.data?.limits} onAction={quietAct} onNotebookAction={act} focused={focusedOn(id)}
              onEdit={bot => setEditing({ type: 'bot', id: bot.id, item: bot })} onChat={onChat} onTeach={onTeach} onOpenSession={onOpenSession} />
            : <TaskRow key={id} job={item} focused={focusedOn(id)} onAction={taskAct} onOpenSession={onOpenSession}
              onEdit={job => setEditing({ type: 'task', id: job.id, item: job })} />))}</div>
          : <Empty title="Nothing matches">Try other words.</Empty>)}
    {data && <SchedulerLine scheduler={data.scheduler} background={data.background} count={entries.length} rename={botsPageNotice} />}
  </main>;
});
