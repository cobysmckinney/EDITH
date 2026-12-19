// The website demo's stand-in for the desktop main process: a window.orion
// that the real renderer (src/desktop/renderer) talks to, speaking the same
// protocol (src/desktop/PROTOCOL.md). Chat turns replay events recorded from
// the real app by site/demo/record.js; pages show the data recorded with
// them. Anything the demo cannot do rejects with a short explanation, which
// the renderer shows like any other refused request.
import { matchScenario, SCENARIOS } from './scenarios.js';

const ISO_DATE = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/;
// Pauses between recorded events are stretched so a run can be followed, and
// capped so nothing stalls.
const PACE = 1.7;
const MAX_GAP_MS = 1400;
const READ_ONLY = 'This is a demo with recorded data, so it cannot change that. Install Orion to use it for real.';
// What a side question (/btw) is answered with: the real panel, a fixed text.
export const SIDE_ANSWER = 'In Orion, a side question is answered here from the conversation so far, while the task keeps running, ' +
  'and the answer never joins the conversation.\n\nThis demo replays recorded tasks, so it has no model to ask. ' +
  'Install Orion and connect your own model to try it.';

// The Help page's topics in the demo: a short stand-in for the manual the
// app reads from its own docs folder. Searched like the app's (title, headings, text).
export const DEMO_HELP = [
  { id: 'commands', title: 'Commands', markdown: [
    '### /help', 'Opens this Help page on the commands.', '',
    '### /docs [topic]', 'Opens Help on a topic, or searches it.', '',
    '### /btw <question>', 'Ask a side question while Orion works.', '',
    '### /schedule', 'Opens Tasks for the selected bot. In the desktop app, each bot can run several scheduled tasks.'].join('\n') },
  { id: 'about-the-demo', title: 'About this demo', markdown: [
    'This page replays tasks recorded from the real app. In Orion, Help holds the whole manual: ' +
    'the desktop, bots, scheduled tasks, Microsoft 365, approvals and every setting.', '',
    '### Scheduled tasks', 'Open Tasks beside a bot to see its schedule. Upcoming shows the next runs for all bots.'].join('\n') },
];
const helpHeadings = markdown => [...markdown.matchAll(/^### (.+)$/gm)].map(match => match[1]);
export function demoHelpTopics(query = '') {
  const needle = String(query).trim().toLowerCase();
  return DEMO_HELP.filter(topic => !needle || `${topic.title} ${topic.markdown}`.toLowerCase().includes(needle))
    .map(topic => ({ id: topic.id, title: topic.title, headings: helpHeadings(topic.markdown).filter(heading => !needle || heading.toLowerCase().includes(needle)
      || topic.markdown.split(/^### /m).find(part => part.startsWith(heading))?.toLowerCase().includes(needle)) }));
}
export function demoHelpTopic(id) {
  const topic = DEMO_HELP.find(item => item.id === id);
  if (!topic) throw new Error('Unknown help topic.');
  return { ...topic };
}

// Every timestamp in the recording, moved so the recording ends now.
export function shiftDates(value, delta) {
  if (typeof value === 'string') return ISO_DATE.test(value) ? new Date(Date.parse(value) + delta).toISOString() : value;
  if (Array.isArray(value)) return value.map(item => shiftDates(item, delta));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, shiftDates(item, delta)]));
  return value;
}

// Recorded ids are per process; each replay in a chat gets fresh ones.
export function offsetIds(event, base) {
  const next = { ...event };
  if (Number.isSafeInteger(next.id)) next.id += base;
  if (Number.isSafeInteger(next.parent)) next.parent += base;
  if (next.entry && Number.isSafeInteger(next.entry.id)) next.entry = { ...next.entry, id: next.entry.id + base };
  return next;
}

function maxId(events) {
  return events.reduce((max, { event }) => Math.max(max, Number.isSafeInteger(event.id) ? event.id : 0,
    Number.isSafeInteger(event.entry?.id) ? event.entry.id : 0), 0);
}

// "Compare the three CRM vendors on our shortlist: price per..." like the app.
export function titleFor(text) {
  const line = String(text).split('\n').find(part => part.trim())?.trim().replace(/\s+/g, ' ') ?? 'Orion';
  return line.length > 60 ? `${line.slice(0, 57).trimEnd()}...` : line;
}

// The reply for a request no recording matches: the turn the app would show,
// streamed in small pieces.
export function genericTurn(text) {
  const reply = 'This demo replays a few recorded tasks, so it can\'t answer that one. Try one of these:\n\n' +
    SCENARIOS.map(item => `- ${item.request}`).join('\n') +
    '\n\nInstall Orion and connect your own model to ask anything.';
  const events = [
    { at: 0, event: { type: 'run-start' } },
    { at: 0, event: { type: 'state', phase: 'Thinking', busy: true } },
    { at: 2, event: { type: 'message', entry: { id: 1, role: 'YOU', text } } },
    { at: 4, event: { type: 'state', phase: 'Waiting for response', busy: true } },
    { at: 420, event: { type: 'state', phase: 'Streaming', busy: true } },
    { at: 422, event: { type: 'message', entry: { id: 2, role: 'ORION', text: '' } } },
  ];
  let at = 422;
  for (const piece of reply.match(/[\s\S]{1,14}/g)) events.push({ at: at += 18, event: { type: 'append', id: 2, text: piece } });
  events.push({ at: at + 10, event: { type: 'state', phase: 'Ready', busy: false } }, { at: at + 12, event: { type: 'finished', outcome: 'Finished' } });
  return events;
}

export function createDemoBackend(recording, { now = Date.now, schedule = (fn, ms) => setTimeout(fn, ms), cancel = clearTimeout, openLink } = {}) {
  const data = shiftDates(recording.data, now() - Date.parse(recording.recordedAt));
  const scenarios = recording.scenarios.map(item => ({ ...item, effects: shiftDates(item.effects ?? {}, now() - Date.parse(recording.recordedAt)) }));
  const startup = scenarios[0]?.startup ?? [];
  const version = data.tour?.version ?? '';
  const listeners = new Set();
  const chats = new Map();
  let activeChatId = null;
  let serial = 0;
  let model = data.providers?.model ?? recording.model;
  const preferences = { autoDoneDays: 7, showUsage: true, modelDone: true, theme: 'system' };

  const deliver = event => { for (const listener of [...listeners]) { try { listener(event); } catch { /* a view's error stays there */ } } };
  const summary = chat => ({
    id: chat.id, title: chat.title, customTitle: chat.customTitle, status: chat.status, phase: chat.phase, promptKind: chat.promptKind,
    outcome: chat.outcome, unseen: chat.unseen, active: chat.id === activeChatId, createdAt: chat.createdAt, lastActivity: chat.lastActivity,
    sessionId: chat.events.some(event => event.type === 'message') ? `demo-${chat.id}` : null, ready: true, admin: false,
    settled: chat.settled, settledAt: chat.settledAt, settledAuto: false, kept: false, selection: chat.selection, botId: chat.botId,
  });
  const view = () => {
    const list = [...chats.values()].sort((a, b) => b.createdAt - a.createdAt).map(summary);
    const working = list.filter(item => item.status === 'working' || item.status === 'awaiting_approval').length;
    return { chats: list, activeChatId, maxWorking: 4, working, awaitingApproval: list.filter(item => item.status === 'awaiting_approval').length };
  };
  const emitStatus = () => deliver({ type: 'chats:status', ...view() });
  // A replayed Activity line happens now, not when it was recorded.
  const emit = (chat, event) => {
    const sent = { ...event, ...(event.type === 'activity' ? { at: now() } : {}), chatId: chat.id, seq: ++chat.seq };
    if (event.type === 'reset') chat.events = [];
    chat.events.push(sent);
    chat.lastActivity = now();
    deliver(sent);
  };
  const find = chatId => {
    const chat = chats.get(chatId);
    if (!chat) throw new Error('This session has ended.');
    return chat;
  };
  const guarded = work => (...args) => { try { return Promise.resolve(work(...args)); } catch (error) { return Promise.reject(error); } };

  // botId: the chat with one of the bots (opened from the bot's row).
  function createChat({ activate = true, title = null, botId = null } = {}) {
    const id = `chat-${(0x100000000000 + (++serial) * 7919 + Math.floor(Math.random() * 0xfffff)).toString(16).slice(-12)}`;
    const chat = { id, title, customTitle: null, status: 'idle', phase: 'Ready', promptKind: null, outcome: null, unseen: false,
      createdAt: now() + serial, lastActivity: now(), settled: false, settledAt: null, selection: null, botId,
      events: [], seq: 0, idBase: 0, play: null };
    chats.set(id, chat);
    for (const event of startup) emit(chat, event);
    if (activate || !activeChatId) activeChatId = id;
    emitStatus();
    return chat;
  }

  // Applies what a finished scenario changed: new memories and tasks.
  function applyEffects(effects) {
    for (const memory of effects.memories ?? []) {
      if (!data.memories.some(item => item.name === memory.name)) data.memories = [memory, ...data.memories];
    }
    for (const job of effects.jobs ?? []) {
      if (!data.schedule.jobs.some(item => item.name === job.name)) data.schedule = { ...data.schedule, jobs: [...data.schedule.jobs, job] };
    }
    if ((effects.memories ?? []).length || (effects.jobs ?? []).length) deliver({ type: 'schedule-changed' });
  }

  function overview() {
    const upcoming = data.schedule.jobs.filter(job => job.enabled && job.nextRunAt && !job.kind)
      .sort((a, b) => Date.parse(a.nextRunAt) - Date.parse(b.nextRunAt))[0];
    const next = upcoming ? { name: upcoming.name, at: upcoming.nextRunAt, bot: false, id: upcoming.id ?? null } : null;
    // The Scripts page (Windows admin pack) has no recorded data: keep it hidden.
    return { ...data.overview, featurePacks: {}, memories: data.memories.length, personalSkills: (data.skills ?? []).filter(skill => !skill.builtIn).length, next, recentRuns: [], newResults: 0 };
  }

  // The demo runs nothing while it is closed: there is no sign-in entry to make.
  const background = { supported: false, enabled: false, running: false, reason: 'Not available in the demo.' };

  // Plays recorded events from `index`, keeping their rhythm. Stops at a
  // prompt until it is answered.
  function play(chat, run, index) {
    const { events } = run;
    if (index >= events.length) { finishPlay(chat, run); return; }
    const { at, event } = events[index];
    const previous = index ? events[index - 1].at : at;
    const gap = Math.min((at - previous) * PACE, MAX_GAP_MS);
    run.timer = schedule(() => {
      run.timer = null;
      let sent = offsetIds(event, run.base);
      if (sent.type === 'message' && sent.entry?.role === 'YOU') sent = { ...sent, entry: { ...sent.entry, text: run.text } };
      emit(chat, sent);
      if (sent.type === 'run-start') { chat.status = 'working'; emitStatus(); }
      if (sent.type === 'state' && sent.busy) { chat.phase = sent.phase; }
      if (sent.type === 'prompt') {
        chat.status = 'awaiting_approval'; chat.promptKind = sent.kind; emitStatus();
        run.waiting = { id: sent.id, index };
        return;
      }
      if (sent.type === 'dismiss-prompt') { chat.status = 'working'; chat.promptKind = null; emitStatus(); }
      if (sent.type === 'finished') {
        chat.outcome = sent.outcome;
        chat.status = chat.id === activeChatId ? 'idle' : 'done';
        chat.unseen = chat.id !== activeChatId;
        chat.phase = 'Ready';
        emitStatus();
      }
      play(chat, run, index + 1);
    }, gap);
  }

  function finishPlay(chat, run) {
    chat.play = null;
    chat.idBase = run.base + run.span + 1;
    applyEffects(run.effects ?? {});
  }

  function startRun(chat, text, recordingRun) {
    const events = recordingRun ? recordingRun.events : genericTurn(text);
    const run = { text, events, base: chat.idBase, span: maxId(events), effects: recordingRun?.effects, scenario: recordingRun?.id, timer: null, waiting: null };
    chat.play = run;
    if (!chat.title) chat.title = titleFor(text);
    if (chat.settled) { chat.settled = false; chat.settledAt = null; }
    play(chat, run, 0);
  }

  function recordingFor(text, branch = null) {
    const scenario = matchScenario(text);
    if (!scenario) return null;
    return scenarios.find(item => item.id === scenario.id && (item.branch === branch || (!branch && (item.branch ?? 'approve') === 'approve'))) ?? null;
  }

  function submit(chatId, text) {
    const chat = find(chatId);
    if (chat.play) throw new Error('This bot is working. Wait for it to finish or stop it first.');
    if (typeof text !== 'string' || !text.trim()) throw new Error('Type a request first.');
    const request = text.trim();
    if (/^\/schedule$/i.test(request)) return deliver({ type: 'open-schedule', chatId });
    const help = /^\/(?:help|docs)(?:\s+(.+))?$/i.exec(request);
    if (help) {
      const query = help[1] ?? '';
      const topic = query ? DEMO_HELP.find(item => item.id === query.toLowerCase())?.id : 'commands';
      return deliver({ type: 'open-help', chatId, topic: topic ?? null, query: topic ? '' : query });
    }
    if (request.startsWith('/')) throw new Error('This command is unavailable in the demo. Type a request instead.');
    startRun(chat, request, recordingFor(text));
  }

  // A side question streams the fixed answer into the chat's side panel. Like
  // the app, its events are not kept for replay and leave the chat's run alone.
  function sideQuestion(chatId, text) {
    const chat = find(chatId);
    if (typeof text !== 'string' || !text.trim()) throw new Error('Type a question after /btw.');
    const id = chat.sideId = (chat.sideId ?? 0) + 1;
    const send = event => { if (chats.has(chatId) && chat.sideId === id) deliver({ type: 'side', id, ...event, chatId, seq: ++chat.seq }); };
    send({ phase: 'start', question: text.trim().slice(0, 4000) });
    const pieces = SIDE_ANSWER.match(/[\s\S]{1,14}/g);
    pieces.forEach((piece, index) => schedule(() => send({ phase: 'delta', text: piece }), 380 + index * 22));
    schedule(() => send({ phase: 'done' }), 400 + pieces.length * 22);
    return true;
  }

  // A recorded approval continues down the branch the user picked.
  function answer(chatId, requestId, value) {
    const chat = find(chatId);
    const run = chat.play;
    if (!run?.waiting || run.waiting.id !== requestId) return false;
    const approve = value === 'approve' || value === 'always';
    const branch = run.scenario ? scenarios.find(item => item.id === run.scenario && item.branch === (approve ? 'approve' : 'deny')) : null;
    if (branch) {
      run.events = branch.events;
      run.effects = branch.effects;
      run.span = Math.max(run.span, maxId(branch.events));
    }
    const resume = run.events.findIndex(item => item.event.type === 'prompt');
    run.waiting = null;
    play(chat, run, resume + 1);
    return true;
  }

  function stop(chatId) {
    const chat = find(chatId);
    const run = chat.play;
    if (!run) return true;
    if (run.timer) cancel(run.timer);
    if (run.waiting) emit(chat, { type: 'dismiss-prompt', id: run.waiting.id });
    emit(chat, { type: 'message', entry: { id: run.base + run.span + 1, role: 'SYSTEM', text: 'Stopped: cancelled via Stop button.' } });
    emit(chat, { type: 'state', phase: 'Ready', busy: false });
    emit(chat, { type: 'finished', outcome: 'Stopped' });
    chat.status = 'idle'; chat.promptKind = null; chat.outcome = 'Stopped'; chat.phase = 'Ready';
    chat.play = null;
    chat.idBase = run.base + run.span + 2;
    emitStatus();
    return true;
  }

  function close(chatId) {
    const chat = find(chatId);
    if (chat.play) stop(chatId);
    chats.delete(chatId);
    if (activeChatId === chatId) activeChatId = [...chats.values()].sort((a, b) => b.lastActivity - a.lastActivity)[0]?.id ?? null;
    if (!activeChatId) createChat();
    emitStatus();
    return { closed: true, sessionId: null, activeChatId };
  }

  function activate(chatId) {
    const chat = find(chatId);
    activeChatId = chatId;
    if (chat.status === 'done' || chat.status === 'error') chat.status = 'idle';
    chat.unseen = false;
    emitStatus();
    return snapshot(chatId);
  }

  function snapshot(chatId) {
    const chat = find(chatId);
    return { chatId, seq: chat.seq, events: chat.events.slice(), truncated: false };
  }

  function useModel(providerId, chosen, chatId) {
    if (chatId) {
      const chat = find(chatId);
      if (chat.play) throw new Error('Finish or stop the current task first.');
      chat.selection = { providerId, model: chosen };
      emit(chat, { type: 'meta', meta: { ...chat.events.findLast(event => event.type === 'meta')?.meta, model: chosen }, model: chosen });
      emitStatus();
    }
    model = chosen;
    const providers = { ...data.providers, model, providers: data.providers.providers.map(item => (item.id === providerId && !item.models.includes(chosen)
      ? { ...item, models: [chosen, ...item.models] } : item)) };
    data.providers = providers;
    return providers;
  }

  // The chat with a bot: the one already open, else a new one.
  function openBotChat(botId) {
    const bot = (data.bots?.bots ?? []).find(item => item.id === botId);
    if (!bot) throw new Error('That bot no longer exists.');
    const open = [...chats.values()].find(chat => chat.botId === botId);
    if (open) { activate(open.id); return summary(open); }
    return summary(createChat({ title: bot.name, botId }));
  }

  const refuse = () => Promise.reject(new Error(READ_ONLY));
  const value = getter => () => Promise.resolve(getter());

  const api = {
    ready: guarded(() => { if (!activeChatId) createChat(); return { activeChatId }; }),
    chats: {
      list: value(view),
      create: guarded((options = {}) => {
        const chat = createChat(options);
        if (chat.id === activeChatId) deliver({ type: 'show-chat', id: chat.id });
        return summary(chat);
      }),
      close: guarded(close),
      rename: guarded((chatId, title) => { const chat = find(chatId); chat.customTitle = String(title).slice(0, 80); chat.title = chat.customTitle; emitStatus(); return summary(chat); }),
      // Whether the chat view is showing (Done by Orion): nothing to do here.
      inView: guarded(() => true),
      // Done leaves Orion ready for another request.
      settle: guarded((chatId, settled = true) => {
        const chat = find(chatId);
        if (chat.play) throw new Error('Wait for the task to finish first.');
        chat.settled = settled; chat.settledAt = settled ? now() : null;
        if (settled && activeChatId === chatId) createChat();
        emitStatus();
        return { settled, activeChatId };
      }),
      delete: guarded(chatId => {
        const chat = find(chatId);
        if (chat.play) throw new Error('Wait for the task to finish first.');
        if (activeChatId === chatId) createChat();
        close(chatId);
        return { deleted: true, activeChatId };
      }),
      activate: guarded(activate),
      snapshot: guarded(snapshot),
      openSession: refuse,
      submit: guarded(submit),
      cancel: guarded(stop),
      closeAdmin: value(() => false),
      setReasoning: guarded((chatId, visible) => { emit(find(chatId), { type: 'reasoning-visible', visible }); return visible; }),
      setMode: guarded((chatId, mode) => {
        const chat = find(chatId);
        const meta = chat.events.findLast(event => event.type === 'meta')?.meta ?? {};
        emit(chat, { type: 'meta', meta: { ...meta, approvalMode: mode }, model });
        return mode;
      }),
      answer: guarded(answer),
      answerCredential: value(() => false),
      taskState: guarded(chatId => { const chat = find(chatId); return { taskId: chat.play ? `demo-${chat.id}` : null, status: chat.play ? 'running' : 'idle' }; }),
      updateTask: refuse,
      sideQuestion: guarded(sideQuestion),
      // Closing the panel stops the answer still streaming into it.
      dismissSide: guarded((chatId, id) => { const chat = find(chatId); if (chat.sideId !== id) return false; chat.sideId = id + 1; return true; }),
      attachDialog: refuse, attachFiles: refuse, attachData: refuse,
      // The demo has no folders to pick: its chats work in the recorded workspace.
      pickDirectory: refuse, clearDirectory: refuse,
      removeAttachment: value(() => true),
      resume: refuse, deleteSession: refuse,
      usage: value(() => data.chatUsage),
      context: value(() => data.context),
      routing: value(() => ({ ...data.routing, model })),
      onEvent: callback => { listeners.add(callback); return () => listeners.delete(callback); },
    },
    sessions: value(() => []),
    // History is empty in the demo: nothing to search, nothing stored.
    searchSessions: value(() => ({ results: [], pending: 0 })),
    // The same shape as the app's (src/sessions.js historyStorage): no
    // conversation of the demo is damaged, so History has no unreadable row.
    historyStorage: value(() => ({ unreadable: { count: 0, folder: 'sessions/unreadable' }, conversations: 0, kept: 0, bytes: 0,
      limits: { conversations: 1000, bytes: 1_000_000_000 } })),
    // The demo shows usage figures, as an install that had them keeps them.
    preferences: value(() => ({ ...preferences })),
    setPreferences: guarded(changes => Object.assign(preferences, changes) && { ...preferences }),
    overview: value(overview),
    providers: value(() => data.providers),
    providerModels: value(() => data.providerModels),
    checkProvider: refuse,
    useModel: guarded(useModel),
    memories: value(() => data.memories),
    schedule: value(() => ({ ...data.schedule, background })),
    autostart: { status: value(() => background), set: refuse },
    bots: { view: value(() => ({ ...data.bots, background })), create: refuse, openFolder: refuse, action: refuse, chat: guarded(openBotChat), notebookHistory: value(() => []) },
    skills: value(() => data.skills),
    learning: { view: value(() => data.learning), history: value(() => []) },
    usageReport: guarded(period => data[`usage-${period}`] ?? data['usage-7d']),
    tour: { status: value(() => ({ version, seenVersion: version, notes: '' })), markSeen: value(() => ({ version, seenVersion: version, notes: '' })) },
    updates: {
      status: value(() => ({ ...data.updates, blocker: null, available: false, phase: 'idle', checkedAt: new Date(now()).toISOString() })),
      check: value(() => ({ ...data.updates, blocker: null, available: false, phase: 'idle', checkedAt: new Date(now()).toISOString() })),
    },
    // Settings, Accounts: the demo is not signed in anywhere, and signing in is refused like any other change.
    connections: { status: value(() => ({ microsoft: { signedIn: false, account: null, problem: '', saved: true, phase: 'idle', method: null, code: null,
      error: '', refreshedAt: null, refreshHours: 4, refreshError: '', clouds: ['Global', 'USGov', 'USGovDoD'], cloud: 'Global' } })),
      // No GitHub CLI runs in a web page.
      github: { status: value(() => ({ installed: false, accounts: [], problem: 'GitHub CLI is part of the desktop app.', phase: 'idle', code: null, url: null, error: '' })) } },
    getSettings: value(() => data.settings),
    permissions: value(() => data.permissions),
    // The demo saves no debug packs or event log, so there is none to read or copy.
    diagnostics: value(() => ({ packs: [], logs: { bytes: 0, files: 0 } })),
    // An error in the demo's window is not saved anywhere.
    reportRendererError: value(() => false),
    debugPack: refuse,
    // The demo never closed unexpectedly.
    uncleanExit: { notice: value(() => null), dismiss: value(() => true) },
    // No custom tools in the demo's recorded runs.
    customTools: value(() => ({ tools: [], folder: '~/.orion/tools' })),
    // The demo has no data folder to export or import into.
    dataExport: refuse, dataImportPreview: refuse,
    subagents: { view: value(() => data.subagents) },
    // Orion's browser is part of the desktop app: the demo's panel stays empty.
    browser: { state: value(() => ({ tabs: [], activeTabId: null, downloads: [] })), bookmarks: value(() => []), setBounds: value(() => true),
      history: value(() => []), timeline: value(() => []), clearHistory: value(() => true) },
    // Artifacts are shown in a page of the desktop app: the demo has none.
    artifacts: { setBounds: value(() => true), clear: value(() => true) },
    openExternal: guarded(url => { openLink?.(url); return true; }),
    help: { topics: guarded(query => demoHelpTopics(query)), topic: guarded(demoHelpTopic) },
    // Text size works in the demo's page only by the browser's own zoom.
    zoom: value(() => ({ level: 0, percent: 100, size: 'default' })),
    textSize: value(() => ({ level: 0, percent: 100, size: 'default' })),
    setTextSize: refuse,
    // Dictation runs a speech model on the user's computer: not in a web page.
    dictation: { status: value(() => ({ supported: false })) },
    forceQuit: value(() => true),
  };
  for (const path of DEMO_REFUSES) {
    const keys = path.split('.');
    const name = keys.pop();
    const group = keys.reduce((object, key) => (object[key] ??= {}), api);
    group[name] ??= refuse;
  }
  return { api: readOnlyFallback(api), isWorking: () => [...chats.values()].some(chat => chat.play) };
}

// Bridge methods the demo refuses with READ_ONLY: changes it cannot make,
// and what needs the desktop app (its browser, artifacts, folders and dictation).
// Every window.orion method is answered above or listed here.
// test/desktop-ipc-parity.test.js fails on
// one that is neither (#772).
export const DEMO_REFUSES = Object.freeze([
  'chats.openDirectory', 'chats.revealFile', 'chats.keep', 'renameSession', 'keepSession',
  ...['open', 'navigate', 'back', 'forward', 'reload', 'stop', 'close', 'activate', 'reloadFresh', 'zoom', 'historyMenu', 'tabMenu',
    'reopen', 'find', 'stopFind', 'answerDialog', 'chooseCertificate', 'handoff', 'takeOver', 'handBack', 'clearData', 'showDownload',
    'cancelDownload', 'addBookmark', 'updateBookmark', 'importBookmarks', 'removeBookmark', 'openBookmark'].map(name => `browser.${name}`),
  ...['show', 'reload', 'saveAs', 'open', 'reveal'].map(name => `artifacts.${name}`),
  'saveSettings', 'saveProvider', 'deleteProvider', 'enableProvider', 'setModelWindow', 'setBalancing', 'refreshProviderCatalogs',
  'addPermission', 'removePermission', 'movePermission', 'subagents.save', 'subagents.create', 'subagents.remove',
  'saveMemory', 'deleteMemory', 'undoMemory',
  ...['undo', 'restore', 'archive', 'unarchive', 'decide', 'source', 'edit'].map(name => `learning.${name}`),
  'createScheduledTask', 'scheduleAction', 'debug', 'openFolder',
  ...['setChannel', 'install', 'turnOnAutomatic', 'restart', 'retry', 'dismissFallback'].map(name => `updates.${name}`),
  ...['signIn', 'cancelSignIn', 'signOut', 'refresh'].map(name => `connections.${name}`),
  ...['signIn', 'cancelSignIn', 'switchAccount', 'signOut'].map(name => `connections.github.${name}`),
  ...['download', 'cancel', 'remove', 'prepare', 'transcribe'].map(name => `dictation.${name}`),
]);

// A method the demo neither answers nor lists in DEMO_REFUSES (a renderer
// newer than this backend) rejects with READ_ONLY instead of being undefined.
// Every read gives the same value, as the real bridge's functions do: the
// renderer may key effects on a method (useLoader once did), and a new
// function on each read re-rendered the page endlessly.
const refuseReadOnly = () => Promise.reject(new Error(READ_ONLY));
const fallbacks = new WeakMap();
export function readOnlyFallback(target) {
  if (fallbacks.has(target)) return fallbacks.get(target);
  const proxy = new Proxy(target, {
    get(object, key) {
      if (typeof key === 'symbol' || key === 'then' || key === 'toJSON') return object[key];
      const found = object[key];
      if (found && typeof found === 'object' && !Array.isArray(found)) return readOnlyFallback(found);
      if (found !== undefined) return found;
      return refuseReadOnly;
    },
  });
  fallbacks.set(target, proxy);
  return proxy;
}
