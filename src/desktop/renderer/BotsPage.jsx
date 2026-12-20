import React, { useEffect, useRef, useState, memo } from 'react';
import { Markdown } from './Markdown.jsx';
import { BRIEF_REQUEST } from './briefing.js';
import { Button, FormError, Empty, whenLabel } from './ui.jsx';
import { BotAvatar, BotBadge, useBotProfiles } from './BotAvatar.jsx';
import { AvatarEditor } from './AvatarPicker.jsx';
import { BotEditor, Computer, DeleteBotDialog, TaskEditor } from './BotEditor.jsx';
import { MemoryPage } from './MemoryPage.jsx';
import { SkillsPage } from './SkillsPage.jsx';
import { EditorDialog, useSubmission } from './EditorForm.jsx';
import { SchedulerLine, NotebookDiff, useNotebookVersions, ScheduleFileNotice } from './ScheduleParts.jsx';
import { ScheduleRow } from './ScheduleRow.jsx';
import { OutlookWatch } from './OutlookWatch.jsx';
import { isHealthJob } from './schedule-view.js';
import { notebookAuthorText, diffCountText, orion, botChatAfterSave, libraryOwnerProps } from './bots-view.js';

const api = window.orion;

// The notebook's kept versions, newest first, each with what changed and Restore.
function NotebookHistory({ bot, onRestore, saving, onClose }) {
  const [shown, setShown] = useState(null);
  const { data: versions, error } = useNotebookVersions(bot);
  return <div className="bot-notebook-history">
    <div className="bot-section-head"><h4>Notebook versions</h4>
      <Button small disabled={saving} onClick={onClose}>Close versions</Button></div>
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
          {!history && <Button small onClick={() => setHistory(true)}>Versions</Button>}
        </div>
        {history && <NotebookHistory bot={bot} saving={saving} onClose={() => setHistory(false)}
          onRestore={version => run('restore-notebook-version', { version, revision })} />}
      </>}
    {!changed && <FormError>{error}</FormError>}
  </section>;
}

function BotDetails({ bot, section, profile, notebook, skills, memory, onComputer, onEditTask, children }) {
  const [tab, setTab] = useState(section);
  const [visited, setVisited] = useState([section]);
  const primary = bot.id === orion.id;
  const sections = ['Profile', 'Tasks', ...(primary ? [] : ['Notebook']), 'Skills', 'Memory', 'Computer'];
  function select(next) {
    setTab(next);
    if (!visited.includes(next)) setVisited([...visited, next]);
  }
  return <>
    <div className="bot-section-head profile-header">
      <h2><BotAvatar id={bot.id} size={40} />{bot.name}<BotBadge bot={bot} /></h2>
      {tab === 'tasks'
        ? <Button id="new-task" variant="primary" icon="plus" iconSize={16} onClick={() => onEditTask(null, bot)}> New task</Button>
        : null}
    </div>
    <div className="segmented bot-sections" role="group" aria-label="Manage bot">
      {sections.map(label => <button key={label} type="button" aria-pressed={tab === label.toLowerCase()}
        onClick={() => select(label.toLowerCase())}>{label}</button>)}
    </div>
    {/* Keep each editor and any pending save with this bot across tabs. */}
    <div hidden={tab !== 'profile'}>{profile}</div>
    <div hidden={tab !== 'notebook'}>{notebook}</div>
    {/* Fetch each library only on its first visit, then keep its drafts and pending saves. */}
    {visited.includes('skills') && <div hidden={tab !== 'skills'}>{skills}</div>}
    {visited.includes('memory') && <div hidden={tab !== 'memory'}>{memory}</div>}
    <div hidden={tab !== 'computer'}><Computer bot={bot} onSave={onComputer} /></div>
    {tab === 'tasks' && <>
      {children}
      {!primary && !bot.schedule && <Button variant="text" className="schedule-instructions" icon="clock" iconSize={15}
        onClick={() => onEditTask({ type: 'bot', id: bot.id, item: bot }, bot)}> Schedule the bot’s own instructions</Button>}
    </>}
  </>;
}

// The directory and the sidebar share their data. A save updates both at once.
export const BotsPage = memo(function BotsPage({ bots, tasks, focus, onEdit,
  onCancel, onError, onChat, onOpenSession, refresh, onLibraryChanged, onCompose }) {
  const { saveLook, lookFor } = useBotProfiles();
  const { section, nonce, taskId } = focus ?? {};
  const { entries, profiles } = bots;
  const target = taskId ? entries.find(row => row.id === taskId)?.owner?.id : focus?.target;
  const [draft, setDraft] = useState(() => focus?.taskDraft ? { number: 0, initial: focus.taskDraft, watch: focus.taskDraft.watch } : null);
  const [removing, setRemoving] = useState(null);
  const editorNumber = useRef(0);
  const closeTask = () => setDraft(null);
  const editTask = (entry, owner) => {
    if (!owner) { onError(new Error('This bot is no longer available.')); return; }
    setDraft({ entry, owner, number: ++editorNumber.current });
  };
  useEffect(() => { bots.reload(); tasks.reload(); }, []);
  const current = useRef(null);
  useEffect(() => {
    current.current = focus;
    return () => { current.current = null; };
  }, [focus]);
  const data = bots.data ?? tasks.data;
  const unavailable = (bots.error && !bots.data) || (tasks.error && !tasks.data);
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
    const { entry: edited, owner = profile } = draft;
    if (!edited) {
      tasks.setData(await api.createScheduledTask({ ...fields, botId: owner.id === orion.id ? null : owner.id }));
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
    if (current.current === focus) onChat(orion.id);
  };
  const quietAct = (id, action, payload) => act(id, action, payload).catch(() => {});
  const taskAct = async (id, action) => {
    try {
      tasks.setData(await api.scheduleAction(id, action));
      if (action === 'remove') bots.reload();
    } catch (problem) { onError(problem); }
  };
  const limits = bots.data?.limits;
  const scheduled = entries.filter(row => row.owner === profile && (row.type === 'task' || row.item.schedule));
  const taskList = () => {
    if (!scheduled.length && unavailable) return null;
    if (!scheduled.length) return <Empty title="No scheduled tasks">Add a one-time or repeating task for this bot.</Empty>;
    return <div className="rows">{scheduled.map(row => <ScheduleRow key={row.id} entry={row}
      focused={taskId === row.id ? nonce : 0} onEdit={() => editTask(row, row.owner)}
      onAction={row.type === 'bot' ? quietAct : taskAct} onOpenSession={onOpenSession} />)}</div>;
  };
  const editor = () => {
    if (!profile && target !== 'new') return bots.error ? null : <Empty title={bots.data ? 'This bot is no longer available.' : 'Loading…'} />;
    const main = target === orion.id;
    const form = main || section === 'appearance'
      ? <AvatarEditor initial={lookFor(target)} name={profile.name} onSave={look => { saveLook(target, look); onCancel(); }} onCancel={onCancel} />
      : <BotEditor entry={entry} draft={focus.draft} profiles={profiles} duplicate={section === 'duplicate'} limits={limits} onSave={save} onCancel={onCancel}
          onDuplicate={() => onEdit(target, 'duplicate')} onRemove={() => setRemoving(target)} />;
    if (target === 'new' || ['duplicate', 'appearance'].includes(section)) return form;
    const library = libraryOwnerProps(profile.id, onLibraryChanged);
    return <BotDetails key={profile.id} bot={profile} section={section} profile={form} onComputer={act} onEditTask={editTask}
      skills={<SkillsPage embedded {...library} refresh={refresh} onError={onError} onCompose={onCompose} />}
      memory={<MemoryPage embedded {...library} refresh={refresh} onError={onError} onOpenSession={onOpenSession} />}
      notebook={!main && <Notebook bot={profile} limits={limits} onAction={act} />}>
      {!profile.runsDisabled && <div className="task-shortcuts">
        <Button small icon="clock" onClick={() => setDraft({ watch: true })}>Watch for a reply</Button>
        <Button small onClick={() => setDraft({ initial: { brief: true, name: 'Daily brief', instructions: BRIEF_REQUEST } })}>Set up a daily brief</Button>
      </div>}
      {taskList()}
      {data && <SchedulerLine scheduler={data.scheduler} background={data.background}
        count={scheduled.filter(row => row.item.enabled).length} />}
    </BotDetails>;
  };
  return <main className="page bots-page" aria-label="Bot settings">
    {data && <ScheduleFileNotice notice={data.scheduler?.fileNotice} />}
    {editor()}
    {review && <DeleteBotDialog bot={review} onDelete={removeBot} onCancel={() => setRemoving(null)} />}
    {draft?.watch && profile && <OutlookWatch owner={profile} scheduler={data?.scheduler} context={draft.initial?.context} onCancel={closeTask}
      onSave={view => { tasks.setData(view); closeTask(); }} />}
    {draft && !draft.watch && profile && <EditorDialog key={draft.number} className="task-dialog" label={draft.entry ? 'Edit task' : 'New task'} onCancel={closeTask}>
      <TaskEditor owner={profile} {...draft} host={data} onSave={saveTask} onCancel={closeTask} />
    </EditorDialog>}
  </main>;
});
