import React, { useContext, useEffect, useRef, useState, memo } from 'react';
import { Icon } from './Icons.jsx';
import { Markdown } from './Markdown.jsx';
import { ConfirmButton, Empty, ExpandableRow, NavigationContext, SearchField, useMinute, whenLabel } from './ui.jsx';
import { BotAvatar, useBotProfiles } from './BotAvatar.jsx';
import { AvatarEditor } from './AvatarPicker.jsx';
import { BotEditor, Computer, EditorDialog, TaskEditor } from './BotEditor.jsx';
import { RunControls, ScheduleReports, SchedulerLine, NotebookDiff, ScheduleFileNotice } from './ScheduleParts.jsx';
import { ScheduleRow } from './ScheduleRow.jsx';
import { scheduleLoadError, describeSchedule, isHealthJob } from './schedule-view.js';
import { notebookAuthorText, diffCountText, botListEntries, filterEntries, wingman, botChatOf, botPresence,
  upcomingDays, botsPageNotice, botChatAfterSave, taskCountText, withTasks } from './bots-view.js';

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
function Upcoming({ entries, ownerOf, onShow }) {
  const days = upcomingDays(entries, useMinute());
  const owners = new Map(entries.map(row => [row.id, ownerOf(row)]));
  if (!days.length) return <Empty title="Nothing coming up">Bots and scheduled tasks that run on a schedule are listed here by their next run. Paused ones wait until you resume them.</Empty>;
  return <div className="upcoming">{days.map(({ date, day, entries: due }) => <section key={date} className="upcoming-group" aria-label={day}>
    <h2 className="upcoming-day">{day}</h2>
    <ul className="upcoming-list">{due.map(entry => <li key={entry.id}>
      <button type="button" data-entry-id={entry.id} onClick={() => onShow(entry.id)} title={`Show ${entry.name}`}>
        <time dateTime={entry.at}>{entry.time}</time><span>{entry.name}</span><small>{owners.get(entry.id)?.name ?? entry.kind}</small>
        </button>
    </li>)}</ul>
  </section>)}</div>;
}

const VIEWS = [['all', 'Bots'], ['tasks', 'Tasks'], ['upcoming', 'Upcoming']];

function ProfileRow({ bot, chat, focused, onChat, onEdit, onTeach, onAction }) {
  const primary = bot.id === wingman.id;
  const presence = botPresence(bot, chat, whenLabel);
  const count = bot.tasks.length;
  const results = bot.unreadReports || bot.tasks.reduce((n, task) => n + (task.newResults || 0), 0);
  return <ExpandableRow icon={<BotAvatar id={bot.id} size={44} state={presence.state} />} data-bot-id={bot.id}
    focused={focused} onSelect={() => onChat(bot.id)} detailsLabel={`More about ${bot.name}`}
    title={<><span>{bot.name}</span>{primary && <span className="main-label">Main</span>}
      {results > 0 && <span className="tag tag-sage">{results} new</span>}</>}
    sub={<div className="row-sub">{primary ? 'Your everyday assistant' : bot.mission}</div>}
    controls={<div className="row-controls">
      <button type="button" className="text-button" onClick={() => onEdit(bot.id, 'tasks')} aria-label={`${taskCountText(bot, 'Tasks')} for ${bot.name}`}>
        <Icon name="clock" size={14} />{taskCountText(bot, 'Tasks')}</button>
      <button type="button" className="outline-button small-button" onClick={() => onEdit(bot.id, 'profile')}>
        <Icon name="pencil" size={14} /> Edit</button>
    </div>}>
    {!primary && <>
      <p className="row-text">{bot.mission}</p>
      {bot.notebook && <section className="bot-section"><h3>Notebook</h3><div className="report"><Markdown text={bot.notebook} /></div></section>}
      <div className="row-actions">
        <button type="button" className="outline-button small-button" onClick={() => onTeach(bot)}><Icon name="bot" size={14} /> Teach bot</button>
        <button type="button" className="outline-button small-button" onClick={() => onEdit(bot.id, 'duplicate')}><Icon name="copy" size={14} /> Duplicate</button>
        <button type="button" className="text-button" onClick={() => onEdit(bot.id, 'runs')}>Run history</button>
        <ConfirmButton confirmLabel={count ? `Delete bot and ${count} ${count === 1 ? 'task' : 'tasks'}` : 'Confirm delete'}
          onConfirm={() => onAction(bot.id, 'remove')}>Delete bot</ConfirmButton>
      </div>
    </>}
  </ExpandableRow>;
}

function BotDetails({ bot, section, profile, notebook, onComputer, onAction, onOpenSession, onEditTask, children }) {
  const [tab, setTab] = useState(section);
  const primary = bot.id === wingman.id;
  const sections = primary ? ['Profile', 'Tasks', 'Computer'] : ['Profile', 'Tasks', 'Notebook', 'Runs', 'Computer'];
  return <>
    <div className="bot-section-head profile-header">
      <h2><BotAvatar id={bot.id} size={40} />{bot.name}</h2>
      {tab === 'tasks'
        ? <button type="button" id="new-task" className="primary-button" onClick={() => onEditTask(null, bot)}><Icon name="plus" size={16} /> New task</button>
        : !primary && tab === 'profile' && <div className="row-controls"><RunControls item={bot} onAction={onAction} /></div>}
    </div>
    <div className="segmented bot-sections" role="group" aria-label="Manage bot">
      {sections.map(label => <button key={label} type="button" aria-pressed={tab === label.toLowerCase()}
        onClick={() => setTab(label.toLowerCase())}>{label}</button>)}
    </div>
    <div hidden={tab !== 'profile'}>{profile}</div>
    <div hidden={tab !== 'notebook'}>{notebook}</div>
    {tab === 'computer' && <Computer bot={bot} onSave={onComputer} />}
    {tab === 'runs' && <ScheduleReports bot={bot} onOpenSession={onOpenSession} />}
    {tab === 'tasks' && <>
      {children}
      {!primary && !bot.schedule && <button type="button" className="text-button schedule-instructions"
        onClick={() => onEditTask({ type: 'bot', id: bot.id, item: bot }, bot)}>
        <Icon name="clock" size={15} /> Schedule the bot’s own instructions</button>}
    </>}
  </>;
}

// The directory and the sidebar share their data. A save updates both at once.
export const BotsPage = memo(function BotsPage({ bots, tasks, list, focus, view = 'all', onView, onEdit, onNew,
  onCancel, onError, onMain, onChat, onTeach, onOpenSession }) {
  const navigate = useContext(NavigationContext);
  const { saveLook, lookFor } = useBotProfiles();
  const [query, setQuery] = useState('');
  const { target, section, nonce } = focus ?? {};
  const [draft, setDraft] = useState(null);
  const editorNumber = useRef(0);
  const [jump, setJump] = useState(null);
  const closeTask = () => setDraft(null);
  const editTask = (entry, owner, chooseOwner = false) => {
    if (!owner) { onError(new Error('This bot is no longer available.')); return; }
    setDraft({ entry, owner, chooseOwner, number: ++editorNumber.current });
  };
  useEffect(() => { bots.reload(); tasks.reload(); }, []);
  const current = useRef(null);
  useEffect(() => {
    current.current = focus;
    if (target && !section) setQuery('');
    return () => { current.current = null; };
  }, [focus]);
  const data = bots.data ?? tasks.data;
  const error = bots.error || tasks.error || scheduleLoadError(bots.data) || scheduleLoadError(tasks.data);
  const jobs = tasks.data?.jobs ?? [];
  const profiles = [{ ...wingman, workspace: bots.data?.workspace }, ...(bots.data?.bots ?? [])].map(bot => withTasks(bot, jobs));
  const entries = botListEntries(profiles.slice(1), jobs);
  const entry = entries.find(item => item.id === target);
  const profile = profiles.find(bot => bot.id === target);
  useEffect(() => {
    if (!section && entry?.type === 'task') onView('tasks');
  }, [target, section, entry?.type]);
  const ownerOf = row => profiles.find(bot => bot.id === (row.type === 'bot' ? row.id : row.item.botId ?? wingman.id));
  const save = async ({ name, instructions, approvalMode, look, computer }) => {
    const fields = { name, mission: instructions, approvalMode };
    const creating = target === 'new' || section === 'duplicate';
    const next = creating ? await api.bots.create({ ...fields, schedule: null, computer }) : await api.bots.action(target, 'profile', fields);
    bots.setData(next);
    const id = creating ? botChatAfterSave('new', next) : null;
    if (id || !creating) saveLook(id || target, look);
    if (current.current === focus) {
      if (id) onChat(id);
      else onCancel();
    }
  };
  const saveTask = async (fields, convert) => {
    const { entry: edited, owner } = draft;
    if (!edited) {
      tasks.setData(await api.createScheduledTask({ ...fields, botId: owner.id === wingman.id ? null : owner.id }));
    } else if (edited.type === 'bot') {
      bots.setData(await api.bots.action(edited.id, 'timing', fields.schedule));
    } else {
      tasks.setData(await api.scheduleAction(edited.id, 'edit', isHealthJob(edited.item) ? { name: fields.name, schedule: fields.schedule } : fields));
      if (convert) {
        const next = await api.scheduleAction(edited.id, 'make-bot');
        tasks.setData(next);
        await bots.reload();
        if (current.current === focus) onChat(botChatAfterSave(edited, next));
      }
    }
    setDraft(active => active?.number === draft.number ? null : active);
  };
  const act = async (id, action, payload) => {
    try {
      bots.setData(await api.bots.action(id, action, payload));
      if (action === 'remove') saveLook(id, null);
      if (action === 'remove' || action === 'computer') await tasks.reload();
    } catch (problem) { onError(problem); throw problem; }
  };
  const quietAct = (id, action, payload) => act(id, action, payload).catch(() => {});
  const taskAct = async (id, action) => {
    try {
      tasks.setData(await api.scheduleAction(id, action));
      if (action === 'remove') bots.reload();
    } catch (problem) { onError(problem); }
  };
  const limits = bots.data?.limits;
  const taskList = owner => {
    const scheduled = entries.filter(row => (row.type === 'task' || row.item.schedule) && (!owner || ownerOf(row)?.id === owner.id));
    const rows = owner ? scheduled : filterEntries(scheduled, query, describeSchedule);
    if (!rows.length) return <Empty title={owner || !query ? 'No scheduled tasks' : 'Nothing matches'}>
      {owner || !query ? 'Add a one-time or repeating task. Choose how much the bot may do on its own.' : 'Try other words.'}
    </Empty>;
    return <div className="rows">{rows.map(row => <ScheduleRow key={row.id} entry={row} owner={!owner && ownerOf(row)}
      focused={target === row.id && !section ? nonce : jump?.id === row.id ? jump.at : 0} onEdit={() => editTask(row, ownerOf(row))}
      onAction={row.type === 'bot' ? quietAct : taskAct} onOpenSession={onOpenSession} />)}</div>;
  };
  const editor = () => {
    if (!profile && target !== 'new') return <Empty title={bots.data ? 'This bot is no longer available.' : 'Loading…'} />;
    const main = target === wingman.id;
    const form = main || section === 'appearance'
      ? <AvatarEditor initial={lookFor(target)} name={profile.name} onSave={look => { saveLook(target, look); onCancel(); }} onCancel={onCancel}>
        {main && section !== 'appearance' && <div className="row-actions">
          <button type="button" className="outline-button small-button" onClick={() => navigate('memory')}><Icon name="memory" size={16} />Memory</button>
          <button type="button" className="outline-button small-button" onClick={() => navigate('settings')}><Icon name="settings" size={16} />Settings</button>
        </div>}
      </AvatarEditor>
      : <BotEditor entry={entry} duplicate={section === 'duplicate'} limits={limits} onSave={save} onCancel={onCancel}
          onDuplicate={() => onEdit(target, 'duplicate')} />;
    if (target === 'new' || ['duplicate', 'appearance'].includes(section)) return form;
    return <BotDetails bot={profile} section={section} profile={form} onComputer={act} onEditTask={editTask} onAction={quietAct}
      onOpenSession={onOpenSession} notebook={!main && <Notebook bot={profile} limits={limits} onAction={act} />}>
      {taskList(profile)}
    </BotDetails>;
  };
  const shown = filterEntries(profiles.map(item => ({ type: 'bot', item })), query, describeSchedule);
  const form = target === 'new' || section;
  return <main className="page bots-page" aria-label="Bots" key={form ? nonce : 'list'}>
    {error && <p className="load-error" role="alert">{error}</p>}
    {data && <ScheduleFileNotice notice={data.scheduler?.fileNotice} />}
    {form ? editor() : <>
      <div className="page-toolbar">
        <div className="segmented" role="group" aria-label="Show">
          {VIEWS.map(([id, label]) => <button key={id} type="button" id={`bots-view-${id}`} aria-pressed={view === id} onClick={() => onView(id)}>{label}</button>)}
        </div>
        {view !== 'upcoming' && <SearchField value={query} onChange={setQuery} placeholder={view === 'tasks' ? 'Search tasks' : 'Search bots'} label="Search bots and scheduled tasks" />}
        <div className="page-actions">
          {view === 'tasks'
            ? <button type="button" className="primary-button" onClick={() => editTask(null, wingman, true)}><Icon name="plus" size={16} /> New task</button>
            : <button type="button" className="primary-button" onClick={onNew}><Icon name="plus" size={16} /> New bot</button>}
        </div>
      </div>
      {view === 'upcoming' ? data && <Upcoming entries={entries} ownerOf={ownerOf} onShow={id => { setQuery(''); setJump({ id, at: Date.now() }); onView('tasks'); }} />
        : view === 'tasks' ? taskList()
        : shown.length ? <div className="rows">
          {shown.map(({ item }) => <ProfileRow key={item.id} bot={item} focused={target === item.id ? nonce : 0}
            chat={botChatOf(list, item.id)} onChat={item.id === wingman.id ? onMain : onChat} onEdit={onEdit}
            onTeach={onTeach} onAction={quietAct} />)}
        </div> : <Empty title="Nothing matches">Try other words.</Empty>}
      {data && <SchedulerLine scheduler={data.scheduler} background={data.background} count={entries.length} rename={botsPageNotice} />}
    </>}
    {draft && <EditorDialog key={draft.number} className="task-dialog" label={draft.entry ? 'Edit task' : 'New task'} onCancel={closeTask}>
      <TaskEditor {...draft} onSave={saveTask} onCancel={closeTask} choices={draft.chooseOwner && profiles} onOwner={owner => setDraft({ ...draft, owner })} />
    </EditorDialog>}
  </main>;
});
