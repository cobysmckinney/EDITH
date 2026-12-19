import React, { useContext, useEffect, useRef, useState, memo } from 'react';
import { Markdown } from './Markdown.jsx';
import { Button, FormError, Empty, ExpandableRow, NavigationContext, SearchField, useMinute, whenLabel } from './ui.jsx';
import { BotAvatar, BotBadge, BotOwner, useBotProfiles } from './BotAvatar.jsx';
import { AvatarEditor } from './AvatarPicker.jsx';
import { BotEditor, Computer, DeleteBotDialog, TaskEditor } from './BotEditor.jsx';
import { EditorDialog, useSubmission } from './EditorForm.jsx';
import { RunControls, ScheduleReports, SchedulerLine, NotebookDiff, useNotebookVersions, ScheduleFileNotice } from './ScheduleParts.jsx';
import { ScheduleRow } from './ScheduleRow.jsx';
import { describeSchedule, isHealthJob } from './schedule-view.js';
import { notebookAuthorText, diffCountText, filterEntries, orion, botChatOf, botPresence,
  upcomingDays, botChatAfterSave, taskCountText } from './bots-view.js';

const api = window.orion;

// The notebook's kept versions, newest first, each with what changed and Restore.
function NotebookHistory({ bot, onRestore, saving, onClose }) {
  const [shown, setShown] = useState(null);
  const { data: versions, error } = useNotebookVersions(bot);
  return <div className="bot-notebook-history">
    <div className="bot-section-head"><h4>History</h4>
      <Button small disabled={saving} onClick={onClose}>Close history</Button></div>
    <FormError>{error}</FormError>
    {versions && !versions.length && <p className="row-text">No versions yet. Each change to the notebook from now on is kept here.</p>}
    {versions && versions.length > 0 && <ul className="bot-runs">{versions.map((entry, index) => <li key={entry.version} className="bot-run">
      <button type="button" className="bot-run-head hstack subtext" aria-expanded={shown === entry.version} onClick={() => setShown(value => (value === entry.version ? null : entry.version))}>
        <span className="tag">v{entry.version}</span>
        <span>{entry.at ? whenLabel(entry.at) : 'Unknown time'} · {notebookAuthorText(entry, whenLabel)}{diffCountText(entry.diff) && ` · ${diffCountText(entry.diff)}`}{index === 0 ? ' · current' : ''}</span>
      </button>
      {shown === entry.version && <div className="bot-run-body">
        <NotebookDiff diff={entry.diff} label={`Changes in version ${entry.version}`} />
        {index > 0 && <Button small icon="back" disabled={saving} onClick={() => onRestore(entry.version)}> Restore this version</Button>}
      </div>}
    </li>)}</ul>}
  </div>;
}

function Notebook({ bot, limits, onAction }) {
  const [draft, setDraft] = useState(null);
  const [history, setHistory] = useState(false);
  const revision = bot.notebookRevision;
  const changed = draft && draft.revision !== revision;
  const edit = text => { setDraft({ text, revision }); setError(''); };
  const { run, saving, error, setError } = useSubmission(async (action, payload) => {
    await onAction(bot.id, action, payload);
    setDraft(null);
  });
  return <section className="bot-section" aria-busy={saving}>
    <div className="bot-section-head">
      <h3>Notebook</h3>
      <span className="row-sub">{bot.notebookUpdated ? `Updated ${whenLabel(bot.notebookUpdated)}` : 'Nothing learned yet'}</span>
    </div>
    {draft
      ? <>
        {changed && <div className="notebook-review">
          <p role="status">The notebook changed while you were editing. Review the latest notes below. Your draft is still in the editor.</p>
          <div className="report">{bot.notebook ? <Markdown text={bot.notebook} /> : 'The notebook is now empty.'}</div>
          <Button small onClick={() => edit(draft.text)}>Keep editing my draft</Button>
        </div>}
        <textarea aria-label="Notebook" className="bot-notebook-editor" rows={12} value={draft.text} maxLength={limits?.notebook ?? 8000}
          disabled={saving} onChange={event => setDraft({ ...draft, text: event.target.value })} />
        <p className="page-note">{draft.text.length} of {limits?.notebook ?? 8000} characters. Saving replaces the current notes. The bot reads them at the start of every run.</p>
        <div className="row-actions">
          <Button small disabled={saving} onClick={() => { setDraft(null); setError(''); }}>Cancel</Button>
          <Button variant="primary" small disabled={saving || changed} onClick={() => run('notebook', draft)}>{saving ? 'Saving…' : 'Save notebook'}</Button>
        </div>
      </>
      : <>
        {bot.notebook
          ? <div className="report"><Markdown text={bot.notebook} /></div>
          : <p className="row-text">The bot adds notes after its first run. You can also teach it by sending a message.</p>}
        <div className="row-actions">
          <Button small icon="pencil" disabled={saving} onClick={() => edit(bot.notebook)}> Edit notebook</Button>
          {bot.notebookHasPrevious && <Button small icon="back" disabled={saving}
            onClick={() => run('restore-notebook', revision)}> Undo last change</Button>}
          {!history && <Button small onClick={() => setHistory(true)}>History</Button>}
        </div>
        {history && <NotebookHistory bot={bot} saving={saving} onClose={() => setHistory(false)}
          onRestore={version => run('restore-notebook-version', { version, revision })} />}
      </>}
    {!changed && <FormError>{error}</FormError>}
  </section>;
}

// Upcoming shows tasks across all bots, grouped by day.
function Upcoming({ entries, onShow }) {
  const days = upcomingDays(entries, useMinute());
  if (!days.length) return <Empty title="Nothing coming up">Add a task or resume a paused one to see its next run here.</Empty>;
  return <div className="upcoming">{days.map(({ date, day, entries: due }) => <section key={date} className="upcoming-group" aria-label={day}>
    <h2 className="upcoming-day caption">{day}</h2>
    <ul className="upcoming-list">{due.map(entry => <li key={entry.id}>
      <button type="button" data-entry-id={entry.id} onClick={() => onShow(entry.id)} title={`${entry.name} · ${entry.kind}`}>
        <time dateTime={entry.at}>{entry.time}</time>
        <span>{entry.type === 'bot' ? 'Run bot instructions' : entry.name}</span>
        <small>{entry.owner ? <><BotAvatar id={entry.owner.id} size={22} /><BotOwner bot={entry.owner} /></> : <span>{entry.kind}</span>}</small>
      </button>
    </li>)}</ul>
  </section>)}</div>;
}

const VIEWS = [['all', 'Bots'], ['tasks', 'Tasks'], ['upcoming', 'Upcoming']];

function ProfileRow({ bot, chat, focused, onChat, onEdit, onTeach, onRemove }) {
  const primary = bot.id === orion.id;
  const presence = botPresence(bot, chat, whenLabel);
  const results = bot.unreadReports;
  const name = bot.qualifiedName ?? bot.name;
  return <ExpandableRow icon={<BotAvatar id={bot.id} size={44} state={presence.state} />} data-bot-id={bot.id}
    focused={focused} onSelect={() => onChat(bot.id)} detailsLabel={`More about ${name}`}
    title={<><span>{bot.name}</span><BotBadge bot={bot} />
      {results > 0 && <span className="tag tag-sage">{results} new</span>}</>}
    sub={<div className="row-sub">{primary ? 'Your everyday assistant' : bot.mission}</div>}
    controls={<div className="row-controls">
      <Button variant="text" icon="clock" onClick={() => onEdit(bot.id, 'tasks')} aria-label={`${taskCountText(bot, 'Tasks')} for ${name}`}>{taskCountText(bot, 'Tasks')}</Button>
      <Button small icon="pencil" aria-label={`Edit ${name}`} onClick={() => onEdit(bot.id, 'profile')}> Edit</Button>
    </div>}>
    {!primary && <>
      <p className="row-text">{bot.mission}</p>
      {bot.notebook && <section className="bot-section"><h3>Notebook</h3><div className="report"><Markdown text={bot.notebook} /></div></section>}
      <div className="row-actions">
        <Button small icon="bot" onClick={() => onTeach(bot)}> Teach bot</Button>
        <Button small icon="copy" onClick={() => onEdit(bot.id, 'duplicate')}> Duplicate</Button>
        <Button variant="text" onClick={() => onEdit(bot.id, 'runs')}>Run history</Button>
        <Button small variant="danger" onClick={() => onRemove(bot.id)}>Delete bot</Button>
      </div>
    </>}
  </ExpandableRow>;
}

function BotDetails({ bot, section, profile, notebook, onComputer, onAction, onOpenSession, onEditTask, children }) {
  const [tab, setTab] = useState(section);
  const primary = bot.id === orion.id;
  const sections = ['Profile', 'Tasks', ...(primary ? [] : ['Notebook']), 'Runs', 'Computer'];
  return <>
    <div className="bot-section-head profile-header">
      <h2><BotAvatar id={bot.id} size={40} />{bot.name}<BotBadge bot={bot} /></h2>
      {tab === 'tasks'
        ? <Button id="new-task" variant="primary" icon="plus" iconSize={16} onClick={() => onEditTask(null, bot)}> New task</Button>
        : !primary && tab === 'profile' && <div className="row-controls"><RunControls item={bot} onAction={onAction} /></div>}
    </div>
    <div className="segmented bot-sections" role="group" aria-label="Manage bot">
      {sections.map(label => <button key={label} type="button" aria-pressed={tab === label.toLowerCase()}
        onClick={() => setTab(label.toLowerCase())}>{label}</button>)}
    </div>
    {/* Keep each editor and any pending save with this bot across tabs. */}
    <div hidden={tab !== 'profile'}>{profile}</div>
    <div hidden={tab !== 'notebook'}>{notebook}</div>
    <div hidden={tab !== 'computer'}><Computer bot={bot} onSave={onComputer} /></div>
    {tab === 'runs' && <ScheduleReports bot={bot} onOpenSession={onOpenSession} />}
    {tab === 'tasks' && <>
      {children}
      {!primary && !bot.schedule && <Button variant="text" className="schedule-instructions" icon="clock" iconSize={15}
        onClick={() => onEditTask({ type: 'bot', id: bot.id, item: bot }, bot)}> Schedule the bot’s own instructions</Button>}
    </>}
  </>;
}

// The directory and the sidebar share their data. A save updates both at once.
export const BotsPage = memo(function BotsPage({ activeBot, bots, tasks, list, focus, onShow, onEdit, onNew,
  onCancel, onError, mainChat, onChat, onTeach, onOpenSession }) {
  const navigate = useContext(NavigationContext);
  const { saveLook, lookFor } = useBotProfiles();
  const [query, setQuery] = useState('');
  const { target, section, nonce, view = 'all' } = focus ?? {};
  const [draft, setDraft] = useState(null);
  const [removing, setRemoving] = useState(null);
  const editorNumber = useRef(0);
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
  const unavailable = (bots.error && !bots.data) || (tasks.error && !tasks.data);
  const { entries, profiles } = bots;
  const entry = entries.find(item => item.id === target);
  const profile = profiles.find(bot => bot.id === target);
  const review = removing && profiles.find(bot => bot.id === removing);
  const save = async ({ name, instructions, approvalMode, look, computer, firstTask }) => {
    const fields = { name, mission: instructions, approvalMode };
    const creating = target === 'new' || section === 'duplicate';
    const next = creating ? await api.bots.create({ ...fields, schedule: null, computer, firstTask }) : await api.bots.action(target, 'profile', fields);
    bots.setData(next);
    const id = creating ? botChatAfterSave('new', next) : null;
    if (id || !creating) saveLook(id || target, look);
    if (id && firstTask) tasks.reload();
    if (current.current === focus) {
      if (id) onChat(id);
      else onCancel();
    }
  };
  const saveTask = async (fields, convert) => {
    const { entry: edited, owner } = draft;
    if (!edited) {
      tasks.setData(await api.createScheduledTask({ ...fields, botId: owner.id === orion.id ? null : owner.id }));
      if (current.current === focus) setQuery('');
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
      if (action === 'computer') await tasks.reload();
    } catch (problem) {
      if (action.includes('notebook')) bots.reload();
      else onError(problem);
      throw problem;
    }
  };
  const removeBot = async options => {
    try { bots.setData(await api.bots.action(removing, 'remove', options)); }
    catch (error) {
      await Promise.all([bots.reload(), tasks.reload()]);
      throw error;
    }
    saveLook(removing, null);
    tasks.reload();
    setRemoving(null);
    if (section && current.current === focus) onShow(null, 'all');
  };
  const quietAct = (id, action, payload) => act(id, action, payload).catch(() => {});
  const taskAct = async (id, action) => {
    try {
      tasks.setData(await api.scheduleAction(id, action));
      if (action === 'remove') bots.reload();
    } catch (problem) { onError(problem); }
  };
  const limits = bots.data?.limits;
  const scheduled = entries.filter(row => row.type === 'task' || row.item.schedule);
  const scheduleStatus = owner => data && <SchedulerLine scheduler={data.scheduler} background={data.background}
    count={scheduled.filter(row => (!owner || owner === row.owner) && row.item.enabled).length} />;
  const taskList = owner => {
    const rows = owner ? scheduled.filter(row => row.owner === owner) : filterEntries(scheduled, query, describeSchedule);
    if (!rows.length && unavailable) return null;
    if (!rows.length) return <Empty title={owner || !query ? 'No scheduled tasks' : 'Nothing matches'}>
      {owner || !query ? 'Add a one-time or repeating task. Choose how much the bot may do on its own.' : 'Try other words.'}
    </Empty>;
    return <div className="rows">{rows.map(row => <ScheduleRow key={row.id} entry={row} owner={!owner && row.owner}
      focused={target === row.id && !section ? nonce : 0} onEdit={() => editTask(row, row.owner)}
      onAction={row.type === 'bot' ? quietAct : taskAct} onOpenSession={onOpenSession} />)}</div>;
  };
  const editor = () => {
    if (!profile && target !== 'new') return bots.error ? null : <Empty title={bots.data ? 'This bot is no longer available.' : 'Loading…'} />;
    const main = target === orion.id;
    const form = main || section === 'appearance'
      ? <AvatarEditor initial={lookFor(target)} name={profile.name} onSave={look => { saveLook(target, look); onCancel(); }} onCancel={onCancel}>
        {main && section !== 'appearance' && <div className="row-actions">
          <Button small icon="memory" iconSize={16} onClick={() => navigate('memory')}>Memory</Button>
          <Button small icon="settings" iconSize={16} onClick={() => navigate('settings')}>Settings</Button>
        </div>}
      </AvatarEditor>
      : <BotEditor entry={entry} draft={focus.draft} profiles={profiles} duplicate={section === 'duplicate'} limits={limits} onSave={save} onCancel={onCancel}
          onDuplicate={() => onEdit(target, 'duplicate')} onRemove={() => setRemoving(target)} />;
    if (target === 'new' || ['duplicate', 'appearance'].includes(section)) return form;
    return <BotDetails bot={profile} section={section} profile={form} onComputer={act} onEditTask={editTask} onAction={quietAct}
      onOpenSession={onOpenSession} notebook={!main && <Notebook bot={profile} limits={limits} onAction={act} />}>
      {taskList(profile)}
      {scheduleStatus(profile)}
    </BotDetails>;
  };
  const shown = filterEntries(profiles.map(item => ({ type: 'bot', item, owner: item })), query, describeSchedule);
  const form = target === 'new' || section;
  return <main className="page bots-page" aria-label="Bots" key={form ? nonce : 'list'}>
    {data && <ScheduleFileNotice notice={data.scheduler?.fileNotice} />}
    {form ? editor() : <>
      <div className="page-toolbar">
        <div className="segmented" role="group" aria-label="Show">
          {VIEWS.map(([id, label]) => <button key={id} type="button" id={`bots-view-${id}`} aria-pressed={view === id} onClick={() => onShow(null, id)}>{label}</button>)}
        </div>
        {view !== 'upcoming' && <SearchField value={query} onChange={setQuery} placeholder={view === 'tasks' ? 'Search tasks' : 'Search bots'} label="Search bots and scheduled tasks" />}
        <div className="page-actions">
          {view === 'all'
            ? <Button variant="primary" icon="plus" iconSize={16} onClick={onNew}> New bot</Button>
            : <Button id="new-task" variant="primary" icon="plus" iconSize={16} onClick={() => editTask(null, activeBot ?? bots.mainBot, true)}> New task</Button>}
        </div>
      </div>
      {view === 'upcoming' ? data && !unavailable && <Upcoming entries={entries} onShow={id => {
        const row = entries.find(item => item.id === id);
        if (row?.type === 'bot' && !row.item.schedule) { onEdit(id, 'runs'); return; }
        onShow(id, 'tasks');
      }} />
        : view === 'tasks' ? taskList()
        : shown.length ? <div className="rows">
          {shown.map(({ item }) => <ProfileRow key={item.id} bot={item} focused={target === item.id ? nonce : 0}
            chat={item.id === orion.id ? mainChat : botChatOf(list, item.id)} onChat={onChat} onEdit={onEdit}
            onTeach={onTeach} onRemove={setRemoving} />)}
        </div> : <Empty title="Nothing matches">Try other words.</Empty>}
      {view !== 'all' && scheduleStatus()}
    </>}
    {review && <DeleteBotDialog bot={review} onDelete={removeBot} onCancel={() => setRemoving(null)} />}
    {draft && <EditorDialog key={draft.number} className="task-dialog" label={draft.entry ? 'Edit task' : 'New task'} onCancel={closeTask}>
      <TaskEditor {...draft} onSave={saveTask} onCancel={closeTask} choices={draft.chooseOwner && profiles} onOwner={owner => setDraft({ ...draft, owner })} />
    </EditorDialog>}
  </main>;
});
