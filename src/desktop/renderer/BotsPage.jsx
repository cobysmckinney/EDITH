import React, { useContext, useEffect, useRef, useState, memo } from 'react';
import { Icon } from './Icons.jsx';
import { Markdown } from './Markdown.jsx';
import { Empty, ExpandableRow, NavigationContext, SearchField, useMinute, whenLabel } from './ui.jsx';
import { BotAvatar, useBotProfiles } from './BotAvatar.jsx';
import { AvatarEditor } from './AvatarPicker.jsx';
import { BotEditor } from './BotEditor.jsx';
import { SchedulerLine, NotebookDiff, ScheduleFileNotice } from './ScheduleParts.jsx';
import { ScheduleRow } from './ScheduleRow.jsx';
import { scheduleLoadError, describeSchedule, isHealthJob } from './schedule-view.js';
import { notebookAuthorText, diffCountText, botListEntries, filterEntries, wingman, botChatOf,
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
        <textarea aria-label="Notebook" className="bot-notebook-editor" rows={12} value={draft} maxLength={limits?.notebook ?? 8000} onChange={event => setDraft(event.target.value)} />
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
          : <p className="row-text">The bot adds notes after its first run. You can also teach it by sending a message.</p>}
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

// What /schedule opens (board M9): the bots and tasks that will run, by day,
// soonest first. Picking one shows its row in the list.
function Upcoming({ entries, onShow }) {
  const days = upcomingDays(entries, useMinute());
  if (!days.length) return <Empty title="Nothing coming up">Bots and scheduled tasks that run on a schedule are listed here by their next run. Paused ones wait until you resume them.</Empty>;
  return <div className="upcoming">{days.map(({ date, day, entries: due }) => <section key={date} className="upcoming-group" aria-label={day}>
    <h2 className="upcoming-day">{day}</h2>
    <ul className="upcoming-list">{due.map(entry => <li key={entry.id}>
      <button type="button" data-entry-id={entry.id} onClick={() => onShow(entry.id)} title={`Show ${entry.name}`}>
        <time dateTime={entry.at}>{entry.time}</time><span>{entry.name}</span><small>{entry.kind}</small>
      </button>
    </li>)}</ul>
  </section>)}</div>;
}

const VIEWS = [['all', 'All'], ['upcoming', 'Upcoming']];

// The general assistant has a look and a conversation, but no job to run,
// pause or delete. Its memory and preferences have their own pages.
function MainProfile({ onChat, onEdit }) {
  return <ExpandableRow icon={<BotAvatar size={44} id={wingman.id} state="idle" />} onSelect={onChat}
    title={<><span>{wingman.name}</span><span className="main-label">Main</span></>}
    sub={<div className="row-sub">Your everyday assistant</div>}
    controls={<div className="row-controls"><button type="button" className="outline-button small-button" onClick={() => onEdit(wingman.id, 'profile')}>
      <Icon name="pencil" size={14} /> Edit</button></div>} />;
}

// The directory and the sidebar share their data. A save updates both at once.
export const BotsPage = memo(function BotsPage({ bots, tasks, list, focus, view = 'all', onView, onEdit, onNew,
  onCancel, onError, onMain, onChat, onTeach, onOpenSession }) {
  const navigate = useContext(NavigationContext);
  const { saveLook, lookFor } = useBotProfiles();
  const [query, setQuery] = useState('');
  const { target, section, nonce } = focus ?? {};
  // Catch changes made by another window while this page was closed.
  useEffect(() => { bots.reload(); tasks.reload(); }, []);
  const current = useRef(null);
  useEffect(() => {
    current.current = focus;
    if (target && !section) setQuery('');
    return () => { current.current = null; };
  }, [focus]);
  const data = bots.data ?? tasks.data;
  const error = bots.error || tasks.error || scheduleLoadError(bots.data) || scheduleLoadError(tasks.data);
  const entries = botListEntries(bots.data?.bots, tasks.data?.jobs);
  const shown = filterEntries(entries, query, describeSchedule);
  const main = target === wingman.id;
  const showMain = 'wingman main bot'.includes(query.trim().toLowerCase());
  const entry = entries.find(item => item.id === target);
  const editing = target === 'new' || section === 'duplicate' ? 'new' : entry;
  const save = async ({ learns, name, instructions, schedule, approvalMode, look }) => {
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
    const id = botChatAfterSave(editing, made);
    if (id) saveLook(id, look);
    else if (editing.type === 'bot') saveLook(editing.id, look);
    if (current.current === focus) {
      if (id) onChat(id);
      else onCancel();
    }
  };
  const act = async (id, action, payload) => {
    try {
      bots.setData(await api.bots.action(id, action, payload));
      if (action === 'remove') saveLook(id, null);
    } catch (problem) { onError(problem); throw problem; }
  };
  const quietAct = (id, action) => act(id, action).catch(() => {});
  const taskAct = (id, action) => api.scheduleAction(id, action).then(tasks.setData).catch(onError);
  const limits = bots.data?.limits;
  const notebook = bot => <Notebook bot={bot} limits={limits} onAction={act} />;
  const row = item => {
    const bot = item.type === 'bot' ? item.item : null;
    return <ScheduleRow key={item.id} entry={item} focused={target === item.id ? nonce : 0}
      chat={bot && botChatOf(list, item.id)} onEdit={onEdit} onAction={bot ? quietAct : taskAct}
      onChat={onChat} onTeach={onTeach} onOpenSession={onOpenSession}>
      {bot && notebook(bot)}
    </ScheduleRow>;
  };
  const editor = () => {
    if (!main && target !== 'new' && !entry) {
      return <Empty title={bots.data && tasks.data ? 'This item is no longer available.' : 'Loading…'} />;
    }
    if (main || section === 'appearance') {
      return <AvatarEditor initial={lookFor(target)} name={main ? wingman.name : entry.item.name}
        onSave={look => { saveLook(target, look); onCancel(); }} onCancel={onCancel}>
        {main && section === 'profile' && <div className="row-actions">
          <button type="button" className="outline-button small-button" onClick={() => navigate('memory')}><Icon name="memory" size={16} />Memory</button>
          <button type="button" className="outline-button small-button" onClick={() => navigate('settings')}><Icon name="settings" size={16} />Settings</button>
        </div>}
      </AvatarEditor>;
    }
    return <BotEditor entry={entry} section={section} limits={limits} onSave={save} onCancel={onCancel}
      onDuplicate={() => onEdit(target, 'duplicate')} onAction={quietAct} onOpenSession={onOpenSession}>
      {entry?.type === 'bot' && notebook(entry.item)}
    </BotEditor>;
  };
  const form = target === 'new' || section;
  return <main className="page bots-page" aria-label="Bots" key={form ? nonce : 'list'}>
    {error && <p className="load-error" role="alert">{error}</p>}
    {data && <ScheduleFileNotice notice={data.scheduler?.fileNotice} />}
    {form ? editor() : <>
      <div className="page-toolbar">
        <div className="segmented" role="group" aria-label="Show">
          {VIEWS.map(([id, label]) => <button key={id} type="button" id={`bots-view-${id}`} aria-pressed={view === id} onClick={() => onView(id)}>{label}</button>)}
        </div>
        {view === 'all' && <SearchField value={query} onChange={setQuery} placeholder="Search bots and tasks" label="Search bots and scheduled tasks" />}
        <div className="page-actions"><button type="button" className="primary-button" onClick={onNew}><Icon name="plus" size={16} /> New bot</button></div>
      </div>
      {view === 'upcoming' ? data && <Upcoming entries={entries} onShow={id => onEdit(id)} />
        : showMain || shown.length ? <div className="rows">
          {showMain && <MainProfile onChat={onMain} onEdit={onEdit} />}
          {shown.map(row)}
        </div> : <Empty title="Nothing matches">Try other words.</Empty>}
      {data && <SchedulerLine scheduler={data.scheduler} background={data.background} count={entries.length} rename={botsPageNotice} />}
    </>}
  </main>;
});
