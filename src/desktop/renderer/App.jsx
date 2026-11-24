import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Icon } from './Icons.jsx';
import { Rail, PAGES } from './Rail.jsx';
import { SettingsPanel } from './SettingsPanel.jsx';
import { MemoryPage } from './MemoryPage.jsx';
import { SchedulePage } from './SchedulePage.jsx';
import { SkillsPage } from './SkillsPage.jsx';
import { ActivityDrawer } from './ActivityDrawer.jsx';
import { Composer } from './Composer.jsx';
import { Prompt, WorkspacePrompt } from './Dialogs.jsx';
import { Welcome } from './Welcome.jsx';
import { ModelPicker } from './ModelPicker.jsx';
import { Message } from './Message.jsx';
import { Turn } from './Turn.jsx';
import { TURN_ROLES, appendCapped, groupByTurn, settleRunningSteps } from './turns.js';
import { useLoader } from './ui.jsx';

const api = window.edith;
const PLAN_MARKS = { pending: '○', in_progress: '◐', done: '✓', blocked: '!' };
const ACTIVITY_LIMIT = 200;
// After Stop, how long to wait before offering to force quit.
const STUCK_STOP_MS = 10_000;

// Shown when a stop has not finished: the agent may be stuck in a tool or
// request that ignores cancellation.
function StuckStop({ phase, busy, onForceQuit }) {
  const [stuck, setStuck] = useState(false);
  const stopping = busy && phase === 'Stopping';
  useEffect(() => {
    setStuck(false);
    if (!stopping) return undefined;
    const timer = setTimeout(() => setStuck(true), STUCK_STOP_MS);
    return () => clearTimeout(timer);
  }, [stopping]);
  if (!stuck) return null;
  return <div className="force-quit" role="alert">
    <span>Stopping is taking longer than expected.</span>
    <button type="button" className="danger-button small-button" onClick={onForceQuit}>Force quit EDITH</button>
  </div>;
}

// The model's checklist for a multi-step task, kept above the composer so
// progress stays visible while the conversation scrolls.
function PlanPanel({ plan }) {
  const [open, setOpen] = useState(true);
  if (!plan.length) return null;
  const done = plan.filter(item => item.status === 'done').length;
  return <section id="plan" aria-label="Plan">
    <button type="button" className="plan-head" aria-expanded={open} onClick={() => setOpen(value => !value)}>
      <Icon name="chevron" size={14} /> Plan <span>{done} of {plan.length} done</span>
    </button>
    {open && <ol className="plan-items">
      {plan.map((item, index) => <li key={index} className={`plan-item plan-${item.status}`}>
        <span className="plan-mark" aria-label={item.status.replace('_', ' ')}>{PLAN_MARKS[item.status]}</span>{item.text}
      </li>)}
    </ol>}
  </section>;
}

function TopBar({ page, title, busy, usage, activityOpen, onOpenRail, onSave, onToggleActivity }) {
  return <div className="topbar">
    <button className="icon-button open-rail" onClick={onOpenRail} aria-label="Open menu"><Icon name="panel" /></button>
    <span className="topbar-title">{page === 'chat' ? title : PAGES.find(item => item.id === page)?.label}</span>
    <span className="topbar-spacer" />
    {usage && <button className="text-button usage-button" onClick={onToggleActivity} title="Tokens used in this conversation">
      <span>{usage}</span>
    </button>}
    {page === 'chat' && <button id="save-conversation" className="text-button" onClick={onSave} disabled={busy}><Icon name="save" size={15} /> Save</button>}
    <button id="activity-toggle" className="text-button" onClick={onToggleActivity} aria-expanded={activityOpen} aria-controls="activity">
      <Icon name="pulse" size={15} /> Activity
    </button>
  </div>;
}

// A stable stand-in for a turn with no recorded details, so memoized turns
// are not re-rendered by a fresh object each time.
const fallbackTurns = new WeakMap();
function fallbackTurn(group) {
  const key = group.entries[0];
  if (!fallbackTurns.has(key)) fallbackTurns.set(key, { startedAt: key.at });
  return fallbackTurns.get(key);
}

export function App() {
  const [messages, setMessages] = useState([]);
  const [activity, setActivity] = useState([]);
  const [sessions, setSessions] = useState([]);
  // Open chats run concurrently; this view shows one of them at a time.
  const [openChats, setOpenChats] = useState([]);
  const [commands, setCommands] = useState([]);
  const [prompt, setPrompt] = useState(null);
  const [busy, setBusy] = useState(false);
  const [phase, setPhase] = useState('Starting');
  const [phaseSince, setPhaseSince] = useState(Date.now);
  const [turns, setTurns] = useState({});
  const [activityOpen, setActivityOpen] = useState(false);
  const [reasoning, setReasoning] = useState(false);
  const [page, setPage] = useState('chat');
  const [settings, setSettings] = useState(null);
  const [settingsError, setSettingsError] = useState('');
  const [savingSettings, setSavingSettings] = useState(false);
  const [selectedId, setSelectedId] = useState(null);
  const [workspacePromptId, setWorkspacePromptId] = useState(null);
  const [railOpen, setRailOpen] = useState(false);
  const [setupRequired, setSetupRequired] = useState(false);
  const [model, setModel] = useState('');
  const [providers, setProviders] = useState(null);
  const [plan, setPlan] = useState([]);
  const [sessionUsage, setSessionUsage] = useState('');
  // Bumped whenever something may have changed memory, schedules or usage.
  const [refresh, setRefresh] = useState(0);
  const [draft, setDraft] = useState(null);
  const [attachRequest, setAttachRequest] = useState(0);
  const conversation = useRef(null);
  const following = useRef(true);
  const pendingResume = useRef(null);
  const currentTurn = useRef(null);
  const errorSerial = useRef(0);
  const previousGroups = useRef([]);
  const report = error => {
    const id = `error-${++errorSerial.current}`;
    setMessages(previous => [...previous, { id, role: 'ERROR', text: error.message || String(error) }]);
  };
  const bump = () => setRefresh(value => value + 1);
  const loadProviders = () => api.providers().then(setProviders).catch(report);
  const { data: overview } = useLoader(api.overview, refresh);

  useEffect(() => {
    // Streamed text is batched to at most one React update per frame. Any
    // other event flushes it first, so events still apply in order.
    let pendingText = new Map();
    let frame = 0;
    // Each flush hands React its own batch: updaters may run later, after
    // pendingText has been replaced.
    const appendBatch = batch => previous => previous.some(entry => batch.has(entry.id))
      ? previous.map(entry => batch.has(entry.id) ? { ...entry, text: entry.text + batch.get(entry.id) } : entry)
      : previous;
    const flushText = () => {
      cancelAnimationFrame(frame);
      frame = 0;
      if (!pendingText.size) return;
      const apply = appendBatch(pendingText);
      pendingText = new Map();
      setMessages(apply); setActivity(apply);
    };
    const unsubscribe = api.onEvent(event => {
      if (event.type === 'append') {
        pendingText.set(event.id, (pendingText.get(event.id) ?? '') + event.text);
        if (!frame) frame = requestAnimationFrame(flushText);
        return;
      }
      flushText();
      switch (event.type) {
        case 'initialize': setCommands(event.commands || []); break;
        case 'setup-required': setSetupRequired(true); setBusy(false); setPhase('Setup is incomplete. Open Settings to finish it.'); break;
        case 'state':
          setPhase(current => { if (current !== event.phase) setPhaseSince(Date.now()); return event.phase; });
          setBusy(event.busy);
          break;
        case 'meta': if (event.model) setModel(event.model); loadProviders(); break;
        case 'plan': setPlan(Array.isArray(event.plan) ? event.plan : []); break;
        case 'usage': {
          setSessionUsage(event.sessionText);
          const turnId = currentTurn.current;
          if (turnId) setTurns(previous => ({ ...previous, [turnId]: { ...previous[turnId], usage: event.text } }));
          break;
        }
        case 'schedule-changed': bump(); break;
        case 'chats:status': setOpenChats(Array.isArray(event.chats) ? event.chats : []); break;
        case 'run-start': {
          const id = `turn-${Date.now()}-${Math.random().toString(36).slice(2)}`;
          currentTurn.current = id;
          setTurns(previous => ({ ...previous, [id]: { startedAt: Date.now() } }));
          break;
        }
        case 'message': {
          // Reasoning and replies during a run become part of that run's turn.
          const turnId = currentTurn.current;
          const entry = { ...event.entry, at: Date.now() };
          if (turnId && TURN_ROLES.has(entry.role)) setMessages(previous => [...previous, { ...entry, turnId }]);
          else if (/THINKING|TOOL/.test(entry.role)) setActivity(previous => appendCapped(previous, entry, ACTIVITY_LIMIT));
          else setMessages(previous => [...previous, entry]);
          break;
        }
        case 'step-start':
          setMessages(previous => [...previous, { id: `step-${event.id}`, role: 'STEP', label: event.label,
            status: 'running', at: Date.now(), turnId: currentTurn.current }]);
          break;
        case 'step-finish': {
          const id = `step-${event.id}`;
          const done = { status: event.ok ? 'done' : 'failed', summary: event.summary, detail: event.detail, duration_ms: event.duration_ms };
          setMessages(previous => previous.some(entry => entry.id === id)
            ? previous.map(entry => entry.id === id ? { ...entry, ...done } : entry)
            : [...previous, { id, role: 'STEP', label: event.label ?? 'Tool', at: Date.now(), turnId: currentTurn.current, ...done }]);
          break;
        }
        case 'activity': setActivity(previous => appendCapped(previous, { id: `activity-${Date.now()}-${Math.random()}`, role: 'ACTIVITY', text: event.text }, ACTIVITY_LIMIT)); break;
        case 'clear-activity': setActivity([]); break;
        case 'activity-visible': setActivityOpen(value => event.visible ?? !value); break;
        case 'reasoning-visible': setReasoning(event.visible); break;
        case 'prompt': setPrompt(event); break;
        case 'dismiss-prompt': setPrompt(current => current?.id === event.id ? null : current); break;
        case 'reset':
          setPrompt(null);
          setMessages([]); setActivity([]); setTurns({}); setPlan([]); setSessionUsage(''); currentTurn.current = null;
          setBusy(false); setReasoning(false); setPage('chat');
          setSelectedId(pendingResume.current); pendingResume.current = null; following.current = true;
          break;
        case 'restore-input': setDraft({ text: event.text, nonce: Date.now() }); break;
        case 'focus': document.getElementById('input')?.focus(); break;
        case 'follow': following.current = true; break;
        case 'sessions': setSessions(event.sessions); break;
        case 'finished': {
          const id = currentTurn.current;
          currentTurn.current = null;
          if (id) {
            setTurns(previous => ({ ...previous, [id]: { ...previous[id], finishedAt: Date.now(), outcome: event.outcome } }));
            // Steps whose result never arrived (a stop) must not keep spinning.
            setMessages(previous => settleRunningSteps(previous, id));
          }
          setBusy(false);
          bump();
          break;
        }
      }
    });
    api.sessions().then(items => setSessions([...items])).catch(report);
    loadProviders();
    api.ready().catch(report);
    return () => { cancelAnimationFrame(frame); unsubscribe(); };
  }, []);
  useLayoutEffect(() => { if (following.current && conversation.current) conversation.current.scrollTop = conversation.current.scrollHeight; }, [messages, page]);

  const refreshSessions = async () => setSessions([...(await api.sessions())]);
  const submit = (text, attachmentIds = []) => { following.current = true; return api.submit(text, attachmentIds); };
  const updateTask = async text => {
    const state = await api.taskState();
    if (!state.taskId || !(await api.updateTask(state.taskId, text))) throw new Error('Task update was not accepted; keep the correction and retry or stop.');
  };
  const compose = text => { setPage('chat'); setDraft({ text, nonce: Date.now() }); };
  const showChat = async id => {
    setPage('chat');
    if (id !== api.chats.shown()) { pendingResume.current = null; setSelectedId(null); await api.chats.show(id); }
  };
  // A new chat runs alongside the others; the current one keeps working.
  const newChat = async () => {
    // The shown chat is still empty: use it rather than open another.
    if (!messages.length && !busy) { setPage('chat'); return; }
    try { const chat = await api.chats.create(); await showChat(chat.id); } catch (error) { report(error); }
  };
  const closeChat = async id => {
    try {
      const { activeChatId } = await api.chats.close(id);
      if (id === api.chats.shown() || !api.chats.shown()) await showChat(activeChatId);
    } catch (error) { report(error); }
  };
  const resume = async (id, here = false) => {
    pendingResume.current = id;
    try {
      await api.resumeSession(id, here);
      setWorkspacePromptId(null);
      await refreshSessions();
    } catch (error) {
      pendingResume.current = null;
      // A session from another workspace asks before resuming here.
      if (!here && error.message.includes('different workspace')) setWorkspacePromptId(id);
      else report(error);
    }
  };
  const inSession = (item, id) => (item.ids ?? [item.id]).includes(id);
  const deleteSaved = async id => {
    const deleted = sessions.find(item => item.id === id);
    try { await api.deleteSession(id); if (deleted && inSession(deleted, selectedId)) setSelectedId(null); await refreshSessions(); } catch (error) { report(error); }
  };
  const saveConversation = async () => { try { const id = await api.saveSession(); setSelectedId(id); await refreshSessions(); } catch (error) { report(error); } };
  const navigate = async target => {
    setPage(target);
    if (target !== 'settings') return;
    setSettingsError('');
    try { setSettings(await api.getSettings()); } catch (error) { setSettingsError(error.message); }
  };
  const saveSettings = async values => {
    setSavingSettings(true); setSettingsError('');
    try {
      const saved = await api.saveSettings(values);
      setSettings(saved); setModel(saved.model);
      if (setupRequired) { setSetupRequired(false); setPage('chat'); await api.ready(); }
      return true;
    } catch (error) { setSettingsError(error.message); return false; }
    finally { setSavingSettings(false); }
  };
  // Switches provider and model together. During first-run setup, choosing
  // the first provider also starts the agent.
  const switchModel = async (providerId, modelId) => {
    try {
      const view = await api.useModel(providerId, modelId);
      setProviders(view); setModel(view.model);
      if (setupRequired) { setSetupRequired(false); setPage('chat'); await api.ready(); }
    } catch (error) { report(error); }
  };
  const answer = value => { if (prompt) api.answer(prompt.id, value).catch(report); };
  const title = sessions.find(item => inSession(item, selectedId))?.title || messages.find(item => /YOU|HISTORY/.test(item.role))?.text?.split('\n')[0]?.slice(0, 64) || 'New conversation';
  const visibleActivity = activity.filter(entry => reasoning || entry.role !== 'THINKING');
  const groups = useMemo(() => (previousGroups.current = groupByTurn(messages, previousGroups.current)), [messages]);
  // Keep scrolling with new output only while the reader is near the bottom.
  const followIfNearBottom = event => {
    const node = event.currentTarget;
    following.current = node.scrollHeight - node.scrollTop - node.clientHeight < 90;
  };
  const counts = overview ? { memories: overview.memories, jobs: overview.jobs, skills: overview.skills } : null;

  const chat = <div className="chat">
    <main id="conversation" ref={conversation} onScroll={followIfNearBottom} tabIndex={0} aria-label="Conversation">
      {messages.length === 0 && <Welcome overview={overview} onStart={compose} onNavigate={navigate} onAttach={() => setAttachRequest(Date.now())} />}
      <div id="messages" role="log" aria-label="Messages">
        {groups.map(group => {
          if (!group.turnId) return <Message key={group.entry.id} entry={group.entry} />;
          const turn = turns[group.turnId] ?? fallbackTurn(group);
          const active = !turn.finishedAt;
          return <Turn key={`${group.turnId}-${group.entries[0].id}`} entries={group.entries} turn={turn}
            phase={active ? phase : null} phaseSince={active ? phaseSince : 0} showReasoning={reasoning} />;
        })}
      </div>
    </main>
    <footer className="chat-footer">
      <PlanPanel plan={plan} />
      <div className="footer-row">
        <div id="status" role="status" aria-live="polite">{phase === 'Ready' ? '' : phase}</div>
        <ModelPicker view={providers} busy={busy} onUse={switchModel} onError={report} onManage={() => navigate('settings')} />
      </div>
      <StuckStop phase={phase} busy={busy} onForceQuit={() => api.forceQuit().catch(report)} />
      <Composer busy={busy} prompt={prompt} commands={commands} onSubmit={submit} onUpdate={updateTask} onStop={() => api.stop().catch(report)} onError={report}
        draft={draft} attachRequest={attachRequest} />
    </footer>
  </div>;

  return <div className="app-shell">
    <Rail page={page} onNavigate={navigate} counts={counts} sessions={sessions} selectedId={selectedId} onNew={newChat} onResume={resume}
      chats={openChats} shownChatId={api.chats.shown()} onShowChat={id => showChat(id).catch(report)} onCloseChat={closeChat}
      onDelete={deleteSaved} busy={busy} open={railOpen} onClose={() => setRailOpen(false)} model={model} />
    <div className="main-column">
      <TopBar page={page} title={title} busy={busy} usage={sessionUsage} activityOpen={activityOpen} onOpenRail={() => setRailOpen(true)}
        onSave={saveConversation} onToggleActivity={() => setActivityOpen(value => !value)} />
      {page === 'chat' && chat}
      {page === 'memory' && <MemoryPage refresh={refresh} onError={report} onChanged={bump} />}
      {page === 'schedule' && <SchedulePage refresh={refresh} onError={report} onChanged={bump} onOpenSession={id => { setPage('chat'); resume(id); }} />}
      {page === 'skills' && <SkillsPage refresh={refresh} onError={report} onCompose={compose} />}
      {page === 'settings' && <SettingsPanel initial={settings} onSave={saveSettings} onError={report}
        onEditGuidance={() => { setPage('chat'); submit('/agents edit').catch(report); }} providers={providers} onProvidersChanged={setProviders} onUseModel={switchModel} saving={savingSettings} error={settingsError} />}
    </div>
    <ActivityDrawer open={activityOpen} onClose={() => setActivityOpen(false)} entries={visibleActivity} reasoning={reasoning}
      onReasoningChange={setReasoning} refresh={refresh} onError={report} />
    {railOpen && <button className="rail-scrim" onClick={() => setRailOpen(false)} aria-label="Close menu" />}
    {prompt && <Prompt key={prompt.id} prompt={prompt} onAnswer={answer} />}
    {workspacePromptId && <WorkspacePrompt onCancel={() => setWorkspacePromptId(null)} onResumeHere={() => resume(workspacePromptId, true)} />}
  </div>;
}
