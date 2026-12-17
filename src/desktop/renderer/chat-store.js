// The renderer's chat store: pure functions that turn protocol events (see
// src/desktop/PROTOCOL.md) into per-chat view state. No DOM, no React, so it
// is unit-tested in Node. Every function returns a new object for whatever
// changed and keeps the old object for whatever did not, so memoized views
// (a finished turn, the sidebar) skip re-rendering while one turn streams.
import { TURN_ROLES, groupByTurn, settleRunningSteps, appendCapped, splitTurn, formatElapsed, replyFlow } from './turns.js';
import { appendTail, LIVE_TAIL_CHARS } from '../step-progress.js';
import { activityEntry } from './activity-view.js';
import { artifactOf } from './artifact-view.js';
import { isFailure } from '../../outcomes.js';
import { effectLines, effectView, MAX_APPROVAL_LABEL } from '../../approval-wording.js';
import { outcomeBadgeTone } from './outcome-tags.js';
import { formatDate } from './date-format.js';
import { boundedText } from './text-format.js';
import { mergeAttachments } from './composer-input.js';

const ACTIVITY_LIMIT = 200;
// Live events that arrive for a chat before its snapshot do: kept, bounded.
const QUEUE_LIMIT = 20_000;
const MAX_TITLE = 80;

// ---------------------------------------------------------------- chats --

export function createChat(id) {
  return {
    id, seq: 0, hydrated: false, queue: [],
    entries: [], groups: [], turns: {}, currentTurn: null,
    // Messages outside the runs that arrived while a step of the running
    // reply was still running: they join `entries` when it ends (addOutsideRun).
    held: [],
    phase: 'Starting', phaseSince: 0, busy: false,
    prompt: null, plan: [], sessionUsage: '', commands: [], meta: null, model: '', unknownWindow: null,
    activity: [], reasoning: false,
    // A follow-up sent while the task runs, until Wingman reads it: { text }.
    followUp: null,
    // The unfinished task the next message continues: { objective, outcome }.
    continuation: null,
    // The side question (/btw) and its answer, shown in a panel over the
    // message box: { id, question, text, status, error }. Not conversation.
    side: null,
    // The documents this conversation created or showed, oldest first:
    // { id, kind, title, name, bytes, version, updatedAt }.
    artifacts: [],
    // Counts the conversations this chat has held (/new, /resume). Artifact
    // ids restart at a1 in each, so an id means something only with this.
    conversation: 0,
    // One-off hints for the view: { nonce, ... } changes when they repeat.
    restoreInput: null, focusRequest: 0, followRequest: 0,
    // Wingman asks to bring an artifact into view: { id, nonce }.
    artifactRequest: null,
  };
}

export function createStore() {
  return {
    chats: {},            // chatId -> chat state
    list: [],             // ChatSummary[] from chats:status, in order
    selectedChatId: null, // the chat this window shows
    serverActiveId: null, // the main process's activeChatId, last seen
    sessions: [], setupRequired: false, scheduleVersion: 0, runsFinished: 0, updateStatus: null,
    globalActivity: [], drawerOpen: false, activitySerial: 0,
    showChatRequest: 0,   // counts 'show-chat' events: the window shows the chat page
    doneByWingman: null,  // { chatId, title, serial }: Wingman marked that chat Done (offer Undo)
  };
}

const withGroups = (chat, entries) => ({ ...chat, entries, groups: groupByTurn(entries, chat.groups) });

// Index of the entry with this id, searching from the end (streams append to
// the latest entries).
function entryIndex(entries, id) {
  for (let index = entries.length - 1; index >= 0; index--) if (entries[index].id === id) return index;
  return -1;
}

function replaceEntry(chat, index, entry) {
  const entries = chat.entries.slice();
  entries[index] = entry;
  return withGroups(chat, entries);
}

function addActivity(chat, entry) {
  return { ...chat, activity: appendCapped(chat.activity, entry, ACTIVITY_LIMIT) };
}

const stepRunning = (chat) => Boolean(chat.currentTurn) &&
  chat.entries.some((entry) => entry.role === 'STEP' && entry.status === 'running' && entry.turnId === chat.currentTurn);

// A message outside the runs (a notice, an error, the user's own). One that
// arrives between the steps of a run splits its reply in two there. While a
// step is still running it waits instead (chat.held) and follows that step:
// placed at once it would fold the running step away as finished work and
// leave the steps a subagent takes next without the row they nest under.
function addOutsideRun(chat, entry) {
  if (stepRunning(chat)) return { ...chat, held: [...chat.held, entry] };
  return withGroups(chat, [...chat.entries, entry]);
}

// The messages that waited for the running steps, once none is running.
function releaseHeld(chat) {
  if (!chat.held.length || stepRunning(chat)) return chat;
  return withGroups({ ...chat, held: [] }, [...chat.entries, ...chat.held]);
}

function appendToHeld(chat, id, text) {
  const index = entryIndex(chat.held, id);
  if (index === -1) return chat;
  const held = chat.held.slice();
  held[index] = { ...held[index], text: held[index].text + text };
  return { ...chat, held };
}

function appendText(chat, id, text) {
  let next = appendToHeld(chat, id, text);
  const index = entryIndex(chat.entries, id);
  if (index !== -1) next = replaceEntry(chat, index, { ...chat.entries[index], text: chat.entries[index].text + text });
  const activityIndex = entryIndex(chat.activity, id);
  if (activityIndex !== -1) {
    const activity = next.activity.slice();
    activity[activityIndex] = { ...activity[activityIndex], text: activity[activityIndex].text + text };
    next = { ...next, activity };
  }
  return next;
}

function addMessage(chat, event, now) {
  const source = event.entry && typeof event.entry === 'object' ? event.entry : {};
  const entry = { id: source.id, role: String(source.role ?? 'SYSTEM'), text: String(source.text ?? ''), at: now,
    // A problem "Try again" can repeat (a failed chat turn; src/agent/request.js).
    ...(source.retry === true && /ERROR/.test(String(source.role)) ? { retry: true } : {}) };
  if (chat.currentTurn && TURN_ROLES.has(entry.role)) return withGroups(chat, [...chat.entries, { ...entry, turnId: chat.currentTurn }]);
  if (/THINKING|TOOL/.test(entry.role)) return addActivity(chat, entry);
  return addOutsideRun(chat, entry);
}

// A notice from the learning loop ("Wingman learned a new skill: X"), shown as
// its own row with View and Undo. Fields are copied as plain, bounded values.
function learnedEntry(notice, now) {
  const source = notice && typeof notice === 'object' ? notice : {};
  return { id: `learned-${Number.isSafeInteger(source.id) ? source.id : now}`, role: 'LEARNED', at: now,
    text: boundedText(source.text, 300) || 'Wingman learned something from this task.',
    learned: { kind: boundedText(source.kind, 20), status: source.status === 'queued' ? 'queued' : 'applied',
      name: boundedText(source.name, 64), version: Number.isSafeInteger(source.version) ? source.version : null,
      // A learned skill, a bot's notebook update (name: the bot's id) and a
      // memory the learning loop created (not one it rewrote) can be undone.
      undoable: source.status !== 'queued' && Boolean(source.name) && (['skill', 'notebook'].includes(source.kind) ||
        (source.kind === 'memory' && source.action === 'created' && Number.isSafeInteger(source.version))), undone: false } };
}

function addLearned(chat, event, now) {
  const entry = learnedEntry(event.notice, now);
  if (entryIndex(chat.entries, entry.id) !== -1 || entryIndex(chat.held, entry.id) !== -1) return chat;
  return addOutsideRun(chat, entry);
}

// A document Wingman created or showed. It joins the chat's artifacts (a new
// version replaces the one listed), gets a card in the reply being written,
// and, when it just happened, asks the view to show it.
function addArtifact(chat, event, now, replay) {
  const artifact = artifactOf(event.artifact);
  if (!artifact) return chat;
  const listed = chat.artifacts.some((item) => item.id === artifact.id);
  let next = { ...chat, artifacts: listed ? chat.artifacts.map((item) => (item.id === artifact.id ? artifact : item)) : [...chat.artifacts, artifact] };
  const entryId = `artifact-${artifact.id}-v${artifact.version}`;
  if (event.card !== false && chat.currentTurn && entryIndex(chat.entries, entryId) === -1) {
    next = withGroups(next, [...next.entries, { id: entryId, role: 'ARTIFACT', text: '', at: now, turnId: chat.currentTurn, artifact }]);
  }
  if (event.show === true && !replay) next = { ...next, artifactRequest: { id: artifact.id, nonce: event.seq ?? now } };
  return next;
}

// The user undid a learned change from its notice: the row says so.
export function markLearnedUndone(store, chatId, entryId) {
  const chat = store.chats[chatId];
  if (!chat) return store;
  const index = entryIndex(chat.entries, entryId);
  if (index === -1 || chat.entries[index].role !== 'LEARNED') return store;
  const entry = chat.entries[index];
  return { ...store, chats: { ...store.chats, [chatId]: replaceEntry(chat, index, { ...entry, learned: { ...entry.learned, undone: true, undoable: false } }) } };
}

// { providerId, provider, model, assumedTokens } from a context-window event, or null.
function unknownWindowOf(value) {
  if (!value || typeof value.providerId !== 'string' || typeof value.model !== 'string') return null;
  return { providerId: value.providerId, provider: String(value.provider ?? ''), model: value.model,
    assumedTokens: Number.isSafeInteger(value.assumedTokens) ? value.assumedTokens : null };
}

// The models whose context window the open chats found unknown, once each,
// for Settings, AI model (#742).
export function unknownWindows(chats) {
  const found = new Map();
  for (const chat of Object.values(chats ?? {})) {
    const value = chat?.unknownWindow;
    if (value) found.set(`${value.providerId}\n${value.model}`, value);
  }
  return [...found.values()];
}

// A subagent's step names its parent step (the delegate_task call) and the
// subagent; it renders nested under that step.
function startStep(chat, event, now) {
  const step = { id: `step-${event.id}`, role: 'STEP', label: String(event.label ?? 'Tool'), status: 'running', at: now, turnId: chat.currentTurn,
    ...(Number.isSafeInteger(event.parent) ? { parent: `step-${event.parent}` } : {}),
    // The whole path or address, when the row shows only its file name (#742).
    ...(typeof event.target === 'string' && event.target ? { target: event.target.slice(0, 2000) } : {}),
    ...(typeof event.agent === 'string' ? { agent: event.agent.slice(0, 40) } : {}) };
  return withGroups(chat, [...chat.entries, step]);
}

// Output of a running step so far: a bounded plain-text tail, shown while it
// runs. Ignored for unknown or finished steps.
function progressStep(chat, event) {
  if (!Number.isSafeInteger(event.id) || typeof event.text !== 'string' || !event.text) return chat;
  const index = entryIndex(chat.entries, `step-${event.id}`);
  const step = index === -1 ? null : chat.entries[index];
  if (!step || step.role !== 'STEP' || step.status !== 'running') return chat;
  const live = appendTail(step.live ?? '', event.text.slice(-LIVE_TAIL_CHARS * 2));
  return live === step.live ? chat : replaceEntry(chat, index, { ...step, live });
}

// The final result replaces the live output.
function finishStep(chat, event, now) {
  const id = `step-${event.id}`;
  const done = { live: undefined, status: event.ok ? 'done' : 'failed', summary: String(event.summary ?? ''), detail: String(event.detail ?? ''),
    duration_ms: Number.isFinite(event.duration_ms) ? event.duration_ms : undefined };
  const index = entryIndex(chat.entries, id);
  if (index !== -1) return releaseHeld(replaceEntry(chat, index, { ...chat.entries[index], ...done }));
  return withGroups(chat, [...chat.entries, { id, role: 'STEP', label: String(event.label ?? 'Tool'), at: now, turnId: chat.currentTurn, ...done }]);
}

function startTurn(chat, event, now, replay) {
  const id = `turn-${event.seq ?? chat.seq}`;
  return { ...chat, currentTurn: id, turns: { ...chat.turns, [id]: { id, startedAt: now, replayed: Boolean(replay) } } };
}

function finishTurn(chat, event, now) {
  const id = chat.currentTurn;
  let next = { ...chat, currentTurn: null, busy: false };
  if (!id) return next;
  next.turns = { ...chat.turns, [id]: { ...chat.turns[id], finishedAt: now, outcome: event.outcome ? String(event.outcome) : 'Finished' } };
  // Steps whose result never arrived (a stop) must not keep spinning.
  const settled = settleRunningSteps(chat.entries, id);
  return releaseHeld(settled === chat.entries ? next : withGroups(next, settled));
}

// A queued follow-up that will not be read (the task stopped or ended first)
// goes back to the message box, unless something else was typed there since.
// Not when rebuilding from a snapshot: that stop happened earlier.
// A hand-back note held for the user's next message (next) is not a step
// of the task: it stays.
function releaseFollowUp(chat, nonce, replay) {
  if (!chat.followUp || chat.followUp.next) return chat;
  const next = { ...chat, followUp: null };
  return replay ? next : { ...next, restoreInput: { text: chat.followUp.text, nonce, ifEmpty: true } };
}

// 'queued': waiting for Wingman to read it. 'applied': it was read and follows
// as the user's own message. 'cancelled': the task stopped first.
function applyFollowUp(chat, event, now, replay) {
  if (event.status === 'queued') return { ...chat, followUp: { text: String(event.text ?? ''), ...(event.next === true ? { next: true } : {}) } };
  if (event.status === 'applied') return chat.followUp ? { ...chat, followUp: null } : chat;
  if (event.status === 'cancelled') return releaseFollowUp(chat, event.seq ?? now, replay);
  return chat;
}

const SIDE_ANSWER_LIMIT = 100_000;

// A side question's answer as it streams: start, delta, done or error.
// Events for a question other than the one shown are ignored.
function applySide(chat, event) {
  if (!Number.isSafeInteger(event.id)) return chat;
  if (event.phase === 'start') return { ...chat, side: { id: event.id, question: String(event.question ?? ''), text: '', status: 'answering', error: '' } };
  const side = chat.side;
  if (!side || side.id !== event.id || side.status !== 'answering') return chat;
  if (event.phase === 'delta') return { ...chat, side: { ...side, text: (side.text + String(event.text ?? '')).slice(0, SIDE_ANSWER_LIMIT) } };
  if (event.phase === 'done') return { ...chat, side: { ...side, status: 'done' } };
  if (event.phase === 'error') return { ...chat, side: { ...side, status: 'error', error: String(event.text ?? '') } };
  return chat;
}

// The files a run wrote ('turn-files', just before it finishes): plain,
// bounded display data. The ids name them for "Show in folder"; the paths
// stay in the main process.
const FILE_KINDS = new Set(['created', 'changed', 'moved', 'copied', 'saved']);
export function turnFilesView(event) {
  const files = (Array.isArray(event?.files) ? event.files : []).slice(0, 20)
    .filter(file => file && Number.isSafeInteger(file.id) && file.id > 0 && typeof file.name === 'string' && file.name)
    .map(file => ({ id: file.id, name: file.name.slice(0, 255), folder: typeof file.folder === 'string' ? file.folder.slice(0, 1024) : '',
      kind: FILE_KINDS.has(file.kind) ? file.kind : 'changed' }));
  return { files, more: Number.isSafeInteger(event?.more) && event.more > 0 ? event.more : 0 };
}

function setTurnFiles(chat, event) {
  const id = chat.currentTurn;
  if (!id) return chat;
  const view = turnFilesView(event);
  if (!view.files.length) return chat;
  return { ...chat, turns: { ...chat.turns, [id]: { ...chat.turns[id], files: view } } };
}

function setTurnUsage(chat, text) {
  const id = chat.currentTurn;
  if (!id || !text) return chat;
  return { ...chat, turns: { ...chat.turns, [id]: { ...chat.turns[id], usage: String(text) } } };
}

// A conversation was replaced (/new, /resume): keep what describes the
// agent (commands, model), drop what described the conversation (a queued
// follow-up and a side answer with it).
function resetChat(chat) {
  return { ...createChat(chat.id), seq: chat.seq, hydrated: chat.hydrated, queue: chat.queue,
    commands: chat.commands, meta: chat.meta, model: chat.model, phase: chat.phase, phaseSince: chat.phaseSince,
    focusRequest: chat.focusRequest, followRequest: chat.followRequest + 1, conversation: chat.conversation + 1 };
}

// Applies one event of this chat (already known to be in order).
// `now` is the arrival time; `replay` marks events rebuilt from a snapshot,
// whose arrival time says nothing about when they happened.
export function applyChatEvent(chat, event, now = Date.now(), replay = false) {
  switch (event.type) {
    case 'initialize': return { ...chat, commands: Array.isArray(event.commands) ? event.commands : [] };
    case 'meta': return { ...chat, meta: event.meta ?? null, model: event.model || chat.model };
    // The chat's model does not report its context window (null: it does).
    case 'context-window': return { ...chat, unknownWindow: unknownWindowOf(event.unknown) };
    case 'state': {
      const phase = String(event.phase ?? '');
      return { ...chat, phase, busy: Boolean(event.busy), phaseSince: phase === chat.phase ? chat.phaseSince : now };
    }
    case 'run-start': return startTurn(chat, event, now, replay);
    // A paused task (usage limit) continues by itself and still reads a queued follow-up.
    case 'finished': return event.outcome === 'Paused' ? finishTurn(chat, event, now) : releaseFollowUp(finishTurn(chat, event, now), event.seq ?? now, replay);
    case 'follow-up': return applyFollowUp(chat, event, now, replay);
    case 'side': return applySide(chat, event);
    case 'message': return addMessage(chat, event, now);
    case 'append': return appendText(chat, event.id, String(event.text ?? ''));
    case 'step-start': return startStep(chat, event, now);
    case 'step-progress': return progressStep(chat, event);
    case 'step-finish': return finishStep(chat, event, now);
    case 'plan': return { ...chat, plan: Array.isArray(event.plan) ? event.plan : [] };
    case 'continuation': return { ...chat, continuation: typeof event.continuation?.objective === 'string'
      ? { objective: event.continuation.objective, outcome: String(event.continuation.outcome ?? '') } : null };
    case 'usage': return { ...setTurnUsage(chat, event.text), sessionUsage: String(event.sessionText ?? '') };
    case 'turn-files': return setTurnFiles(chat, event);
    case 'activity': return addActivity(chat, activityEntry(`activity-${chat.id}-${event.seq ?? now}`, event, now));
    case 'reasoning-visible': return { ...chat, reasoning: Boolean(event.visible) };
    case 'prompt': return { ...chat, prompt: event };
    case 'dismiss-prompt': return chat.prompt?.id === event.id ? { ...chat, prompt: null } : chat;
    case 'reset': return resetChat(chat);
    case 'learned': return addLearned(chat, event, now);
    case 'artifact': return addArtifact(chat, event, now, replay);
    case 'restore-input': return { ...chat, restoreInput: { text: String(event.text ?? ''), nonce: event.seq ?? now } };
    case 'focus': return { ...chat, focusRequest: chat.focusRequest + 1 };
    case 'follow': return { ...chat, followRequest: chat.followRequest + 1 };
    default: return chat;
  }
}

// Applies a live event: in order, once. Events at or below the chat's seq
// were already applied (or are part of its snapshot) and are dropped.
export function receiveChatEvent(chat, event, now = Date.now()) {
  if (!chat.hydrated) {
    if (chat.queue.length >= QUEUE_LIMIT) return chat;
    return { ...chat, queue: [...chat.queue, event] };
  }
  if (Number.isFinite(event.seq) && event.seq <= chat.seq) return chat;
  const next = applyChatEvent(chat, event, now);
  return { ...next, seq: Number.isFinite(event.seq) ? event.seq : chat.seq };
}

// Whether a trimmed snapshot begins inside a run: its steps or its end come
// before any run-start, because the run's own start was among what was dropped.
function beginsInsideRun(events) {
  for (const event of events) {
    const type = String(event?.type);
    if (type === 'run-start') return false;
    if (type === 'finished' || type.startsWith('step-')) return true;
  }
  return false;
}

// Rebuilds a chat from its snapshot, then applies the live events that
// arrived while the snapshot was on its way and are newer than it.
export function hydrateChat(chat, snapshot, now = Date.now()) {
  let next = { ...createChat(chat.id), reasoning: chat.reasoning, conversation: chat.conversation };
  const events = Array.isArray(snapshot?.events) ? snapshot.events : [];
  if (snapshot?.truncated) {
    next = withGroups(next, [{ id: 'truncated', role: 'SYSTEM', text: 'Earlier messages of this chat are not shown.', at: now }]);
    // What is left of that run is still one turn: its steps belong to it
    // and its end settles them.
    if (beginsInsideRun(events)) next = startTurn(next, { seq: 'trimmed' }, now, true);
  }
  for (const event of events) {
    next = applyChatEvent(next, event, now, true);
  }
  const seq = Number.isFinite(snapshot?.seq) ? snapshot.seq : 0;
  next = { ...next, seq, hydrated: true, queue: [] };
  for (const event of chat.queue) next = receiveChatEvent(next, event, now);
  // Text handed back to the message box before the snapshot came (the
  // draft a restart brings back, #736) is the window's, not the snapshot's.
  if (chat.restoreInput && !next.restoreInput) next = { ...next, restoreInput: chat.restoreInput };
  return next;
}

// ---------------------------------------------------------------- store --

function cleanSummary(item) {
  return item && typeof item === 'object' && typeof item.id === 'string' ? item : null;
}

function applyStatus(store, view) {
  const list = (Array.isArray(view.chats) ? view.chats : []).map(cleanSummary).filter(Boolean);
  const ids = new Set(list.map((item) => item.id));
  const chats = {};
  for (const item of list) chats[item.id] = store.chats[item.id] ?? createChat(item.id);
  const serverActiveId = typeof view.activeChatId === 'string' ? view.activeChatId : store.serverActiveId;
  // The main process moved the active chat (a resume, a close): follow it.
  // Otherwise keep the chat the window picked, while it is still open.
  let selectedChatId = store.selectedChatId;
  if (serverActiveId !== store.serverActiveId || !ids.has(selectedChatId)) selectedChatId = ids.has(serverActiveId) ? serverActiveId : list[0]?.id ?? null;
  return { ...store, chats, list, serverActiveId, selectedChatId };
}

// event: an `activity` event's { text, level, at }.
function addGlobalActivity(store, event, now) {
  const serial = store.activitySerial + 1;
  return { ...store, activitySerial: serial,
    globalActivity: appendCapped(store.globalActivity, activityEntry(`global-${serial}`, event, now), ACTIVITY_LIMIT) };
}

function updateChat(store, chatId, update) {
  const chat = store.chats[chatId] ?? createChat(chatId);
  const next = update(chat);
  return next === chat ? store : { ...store, chats: { ...store.chats, [chatId]: next } };
}

// Routes one event from window.wingman.chats.onEvent.
export function receiveEvent(store, event, now = Date.now()) {
  if (!event || typeof event !== 'object') return store;
  if (typeof event.chatId === 'string') {
    // An event for a chat the list does not hold creates none: the chat was
    // closed (its run still counts as finished), or its status has not come
    // yet and its snapshot will hold what it needs.
    if (!store.chats[event.chatId]) return event.type === 'finished' ? { ...store, runsFinished: store.runsFinished + 1 } : store;
    let next = updateChat(store, event.chatId, (chat) => receiveChatEvent(chat, event, now));
    if (event.type === 'finished' && next !== store) next = { ...next, runsFinished: store.runsFinished + 1 };
    // The drawer is shared: only the shown chat may open or close it.
    if (event.type === 'activity-visible' && event.chatId === store.selectedChatId) {
      next = { ...next, drawerOpen: !store.drawerOpen };
    }
    return next;
  }
  switch (event.type) {
    case 'chats:status': return applyStatus(store, event);
    case 'sessions': return Array.isArray(event.sessions) ? { ...store, sessions: event.sessions } : store;
    case 'setup-required': return { ...store, setupRequired: true };
    case 'schedule-changed': return { ...store, scheduleVersion: store.scheduleVersion + 1 };
    case 'update-status': return event.view && typeof event.view === 'object' ? { ...store, updateStatus: event.view } : store;
    case 'activity': return addGlobalActivity(store, event, now);
    // A notification about this chat was clicked.
    case 'show-chat': return store.chats[event.id] ? { ...store, selectedChatId: event.id, showChatRequest: store.showChatRequest + 1 } : store;
    // Wingman marked a chat Done once it had been seen and left (#748).
    case 'done-by-wingman': return typeof event.id === 'string'
      ? { ...store, doneByWingman: { chatId: event.id, title: String(event.title ?? ''), serial: (store.doneByWingman?.serial ?? 0) + 1 } } : store;
    default: return store;
  }
}

export function receiveEvents(store, events, now = Date.now()) {
  return events.reduce((current, event) => receiveEvent(current, event, now), store);
}

export function hydrate(store, chatId, snapshot, now = Date.now()) {
  if (!store.chats[chatId]) return store;
  return updateChat(store, chatId, (chat) => hydrateChat(chat, snapshot, now));
}

export function selectChat(store, chatId) {
  if (!store.chats[chatId] || store.selectedChatId === chatId) return store;
  return { ...store, selectedChatId: chatId };
}

// Whether a run of this chat is writing its reply now.
export function runInProgress(chat) {
  return Boolean(chat?.currentTurn);
}

// A message from the renderer itself (a refused request), shown in a chat.
// While a run is writing its reply it goes to the chat's Activity log
// instead (the window also shows it as a toast): an entry outside the run
// would split the reply in two and fold its still-running steps as finished.
export function localError(store, chatId, text, now = Date.now()) {
  if (!chatId || !store.chats[chatId]) return addGlobalActivity(store, { text, level: 'error' }, now);
  const serial = store.activitySerial + 1;
  const id = `local-error-${serial}`;
  return updateChat({ ...store, activitySerial: serial }, chatId, (chat) => (runInProgress(chat)
    ? addActivity(chat, activityEntry(id, { text: String(text), level: 'error' }, now))
    : withGroups(chat, [...chat.entries, { id, role: 'ERROR', text: String(text), at: now }])));
}

// Whether a problem reported for a chat is also raised as a toast: when its
// conversation is not on screen (another page or chat is shown, or the side
// pane has the whole place: solo), or a run is writing its reply there
// (localError keeps it out of the conversation then).
export function errorNeedsToast(store, chatId, { page, solo = false }) {
  return solo || page !== 'chat' || chatId !== store.selectedChatId || runInProgress(store.chats[chatId]);
}

// The side panel was closed. id: only when it still shows that question.
export function dismissSide(store, chatId, id) {
  if (!store.chats[chatId]) return store;
  return updateChat(store, chatId, (chat) => (chat.side && (id === undefined || chat.side.id === id) ? { ...chat, side: null } : chat));
}

// A hint to refill the message box that the box has not been offered yet,
// or null. One left here arrived while its chat was not on screen (a queued
// follow-up handed back when its task ended): the box takes it when the chat
// is shown again, and only if nothing is typed there.
export function pendingRestore(chat) {
  return chat?.restoreInput ? { ...chat.restoreInput, ifEmpty: true } : null;
}

// A message the window could not send, handed back to its chat's message
// box after that box went away (the user switched chats). Like a released
// follow-up it only fills an empty box: what was typed there since stays.
export function unsentInput(store, chatId, text, nonce, attachments = []) {
  if (!store.chats[chatId] || (!text && !attachments.length)) return store;
  return updateChat(store, chatId, chat => {
    const pending = chat.restoreInput;
    const files = mergeAttachments(pending?.attachments ?? [], attachments);
    return { ...chat, restoreInput: { text: String(text || pending?.text || ''), nonce, ifEmpty: true,
      ...(files.length ? { attachments: files } : {}) } };
  });
}

// The message box was offered this hint: it is not offered again.
export function inputRestored(store, chatId, nonce) {
  if (!store.chats[chatId]) return store;
  return updateChat(store, chatId, (chat) => (chat.restoreInput?.nonce === nonce ? { ...chat, restoreInput: null } : chat));
}

export function setReasoning(store, chatId, visible) {
  return updateChat(store, chatId, (chat) => (chat.reasoning === visible ? chat : { ...chat, reasoning: visible }));
}

export function chatsNeedingSnapshot(store) {
  return Object.values(store.chats).filter((chat) => !chat.hydrated).map((chat) => chat.id);
}

// Which snapshot to fetch now: `shown`, the selected chat, at once; else
// `next`, another one while the page is idle. A chat in `failed` (its last
// request just failed) waits, so it does not hold up the others.
export function snapshotTargets(waiting, selectedChatId, failed) {
  const ready = waiting.filter((id) => !failed.has(id));
  const shown = ready.includes(selectedChatId) ? selectedChatId : null;
  return { shown, next: shown ? null : ready[0] ?? null };
}

// ------------------------------------------------------------ view data --

const STATUS_VIEW = {
  working: { label: 'Working', tone: 'working' },
  awaiting_approval: { label: 'Needs approval', tone: 'attention' },
  // A result not read yet. "Finished", not "Done": Done is what the user
  // marks a chat when its work is complete (#748).
  done: { label: 'Finished', tone: 'done' },
  error: { label: 'Needs attention', tone: 'error' },
  idle: { label: '', tone: 'idle' },
};

// What the sidebar shows for one chat: a label, a tone for its icon, and
// whether it waits on the user.
// A chat whose browser waits on the user (withBrowserWaits) says for what.
const BROWSER_WAIT_LABEL = {
  handoff: 'Needs you in its browser',
  certificate: 'Choose a certificate in its browser',
  dialog: 'A page in its browser asks you',
};

export function chatStatusView(summary) {
  if (BROWSER_WAIT_LABEL[summary?.browserWait] && summary.status !== 'awaiting_approval') {
    return { status: 'awaiting_approval', tone: 'attention', label: BROWSER_WAIT_LABEL[summary.browserWait] };
  }
  const status = STATUS_VIEW[summary?.status] ? summary.status : 'idle';
  const view = { status, ...STATUS_VIEW[status] };
  if (status === 'awaiting_approval' && summary.promptKind && summary.promptKind !== 'confirm') view.label = 'Needs your answer';
  if (status === 'working' && summary.browserPaused === true) view.detail = BROWSER_PAUSED;
  else if (status === 'working' && summary.phase && !['Ready', 'Starting', 'Streaming'].includes(summary.phase)) view.detail = String(summary.phase).slice(0, 80);
  return view;
}

// A sidebar row's second line: what it is doing (or Pinned), then its age;
// 'Idle' when it has neither. view: chatStatusView.
export function chatRowLine(summary, view, time = '') {
  const doing = view.detail || view.label || (summary?.kept === true ? 'Pinned' : '');
  return doing || time ? { doing, time } : { doing: 'Idle', time: '' };
}

// A sidebar row's accessible name (#759): its title and line in the order
// they show ("Inbox digest, needs your answer, 5m"), then what only its icon
// says (its status beside a step it is on, or that it is pinned), so the
// status is not only a mark that a screen reader skips.
export function chatRowName(summary, view, time = '') {
  const lower = text => (text ? text.charAt(0).toLowerCase() + text.slice(1) : '');
  const line = chatRowLine(summary, view, time);
  const parts = [chatTitle(summary), view.detail ? line.doing : lower(line.doing), line.time];
  if (view.detail) parts.push(lower(view.label));
  if (summary?.kept === true && line.doing !== 'Pinned') parts.push('pinned');
  return parts.filter(Boolean).join(', ');
}

// What a working chat says while the user has one of its browser tabs
// (Take over, #848), in its status line and its sidebar row; the Browser
// panel says the same in its own words under the page.
export const BROWSER_PAUSED = 'Paused: you have the browser';

// The phase a chat's live status line shows: Paused while the user has one
// of its browser tabs and it works (summary.browserPaused), else its own.
export function livePhase(phase, summary, busy) {
  return busy && summary?.browserPaused === true ? BROWSER_PAUSED : phase;
}

// Whether Undo on a "… is Done" notice shows the chat it brings back: after
// the user's own Done, yes (they were in that chat); after Wingman marked it
// Done, no: the user has moved on and stays where they are (#825 round 5).
export const undoShowsChat = notice => !notice?.byWingman;

export function chatTitle(summary) {
  const title = typeof summary?.title === 'string' ? summary.title.trim() : '';
  return (title || 'New chat').slice(0, MAX_TITLE);
}

// "now", "5m", "3h", "Yesterday", or a short date.
export function relativeTime(time, now = Date.now()) {
  if (!Number.isFinite(time)) return '';
  const minutes = Math.floor((now - time) / 60_000);
  if (minutes < 1) return 'now';
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const day = new Date(time), today = new Date(now);
  const yesterday = new Date(today); yesterday.setDate(today.getDate() - 1);
  if (day.toDateString() === yesterday.toDateString()) return 'Yesterday';
  return formatDate(day, { month: 'short', day: 'numeric' });
}

// How long a finished turn took. A turn rebuilt from a snapshot has no real
// timestamps, so its steps' own durations stand in.
export function turnDuration(turn, entries) {
  if (turn.replayed) {
    const total = entries.reduce((sum, entry) => sum + (entry.role === 'STEP' && Number.isFinite(entry.duration_ms) ? entry.duration_ms : 0), 0);
    return total > 0 ? total : null;
  }
  return Number.isFinite(turn.finishedAt) ? turn.finishedAt - turn.startedAt : null;
}

// The badge beside a reply; plain Finished has none.
export function outcomeView(outcome) {
  if (!outcome || outcome === 'Finished') return null;
  return { label: String(outcome), tone: outcomeBadgeTone(outcome) };
}

// The one line a finished turn folds into: "6 steps · 41s · 1 failed".
// showUsage: its tokens and cost too (Settings, General; off for new installs).
export function foldSummary(entries, turn, { showUsage = true } = {}) {
  const { work } = splitTurn(replyFlow(entries));
  // A subagent's steps are counted in its own row, not the turn's.
  const steps = work.filter((entry) => entry.role === 'STEP' && !entry.parent);
  const failed = steps.filter((step) => step.status === 'failed').length;
  const stopped = steps.filter((step) => step.status === 'stopped').length;
  const parts = [];
  if (steps.length) parts.push(`${steps.length} ${steps.length === 1 ? 'step' : 'steps'}`);
  else if (work.some((entry) => entry.role === 'THINKING')) parts.push('Thought');
  else parts.push('Worked');
  const duration = turnDuration(turn, entries);
  if (duration !== null) parts.push(formatElapsed(duration));
  if (failed) parts.push(`${failed} failed`);
  if (stopped) parts.push(`${stopped} stopped`);
  if (turn.usage && showUsage) parts.push(turn.usage);
  // A failed step, or an outcome that failed or did not end properly.
  const attention = failed > 0 || (Boolean(turn.outcome) && isFailure(turn.outcome));
  return { text: parts.join(' · '), steps: steps.length, failed, stopped, attention };
}

// The live status line of a running turn: what Wingman is doing right now.
export function liveLabel(entries, phase) {
  const value = String(phase ?? '').trim();
  if (value === 'Ready') return null;
  if (value === BROWSER_PAUSED) return value;
  if (value === 'Streaming') return entries.at(-1)?.role === 'THINKING' ? 'Thinking' : 'Writing';
  const running = entries.filter((entry) => entry.role === 'STEP' && entry.status === 'running' && !entry.parent);
  const agents = running.filter((entry) => String(entry.label ?? '').startsWith('Subagent ')).length;
  if (agents > 1 && agents === running.length) return `${agents} subagents working`;
  if (running.length > 1) return `Running ${running.length} steps`;
  return value || 'Working';
}

// Splits a step label from describeTool ("Reading · notes.md") into what it
// does and what it acts on.
export function stepParts(label) {
  const text = String(label ?? '');
  const split = text.indexOf(' · ');
  return split === -1 ? { action: text, target: '' } : { action: text.slice(0, split), target: text.slice(split + 3) };
}

// Long output is shown collapsed to its first lines.
const OUTPUT_PREVIEW_LINES = 12;
export function outputPreview(text, lines = OUTPUT_PREVIEW_LINES) {
  const all = String(text ?? '').replace(/\s+$/, '').split('\n');
  return { text: all.slice(0, lines).join('\n'), total: all.length, truncated: all.length > lines };
}

// ------------------------------------------------------------- approvals --

export const RISK_CATEGORIES = {
  destructive: 'Destructive', system_config: 'System configuration', process_power: 'Processes and power',
  privilege: 'Elevated privileges', remote_code: 'Remote code', credentials: 'Credentials', accounts: 'Accounts',
  git_data_loss: 'Git data loss', network_exposure: 'Network exposure', desktop_takeover: 'Desktop takeover',
};
const RISK_LINE = /^⚠ Risky command: /;
const text = boundedText;

const TARGET_LINE = /^(Targets \(\d+ hosts?\): |Always asks: )/;

// run_remote target hosts for the approval card: { count, hosts, reasons,
// production } or null.
function targetsView(targets) {
  if (!targets || typeof targets !== 'object' || !Array.isArray(targets.hosts)) return null;
  const hosts = targets.hosts.slice(0, 100).filter((host) => host && typeof host.name === 'string')
    .map((host) => ({ name: text(host.name, 80), production: host.production === true, readOnly: host.read_only === true,
      ...(host.destination ? { destination: text(host.destination, 350) } : {}) }));
  const count = Number.isSafeInteger(targets.count) && targets.count >= hosts.length ? targets.count : hosts.length;
  const reasons = (Array.isArray(targets.reasons) ? targets.reasons : []).slice(0, 5).map((reason) => text(reason, 300)).filter(Boolean);
  return { count, hosts, reasons, production: hosts.filter((host) => host.production).length };
}

// The request itself, from an approval's label. Main leads the label with
// the lines the card shows from the prompt's data instead (the subagent that
// asked, the target hosts, the findings), then a blank line. Only that
// leading block is dropped. A later line that reads like one of them is part
// of the command or text being approved, written by the model, and stays in
// sight (#626).
function approvalDetails(label, { agent, risky, targets }) {
  const lines = label.split('\n');
  let start = agent && lines[0] === `Requested by the ${agent} subagent` ? 1 : 0;
  while (start < lines.length && ((targets && TARGET_LINE.test(lines[start])) || (risky && RISK_LINE.test(lines[start])))) start++;
  if (start === 0) return label;
  while (lines[start] === '') start++;
  return lines.slice(start).join('\n');
}

// What an approval card shows: the tool, a description, the details without
// the leading warning lines (shown as findings instead), and the findings.
export function approvalView(prompt) {
  const findings = (Array.isArray(prompt?.risk?.findings) ? prompt.risk.findings : []).slice(0, 20)
    .filter((finding) => finding && typeof finding === 'object')
    .map((finding) => ({ category: text(finding.category, 40), categoryLabel: RISK_CATEGORIES[finding.category] ?? '',
      label: text(finding.label, 200), reason: text(finding.reason, 500) }))
    .filter((finding) => finding.label || finding.reason);
  const risky = findings.length > 0;
  // A command that runs as Administrator (run_shell_elevated): never
  // "Always allow", and Deny is the default like for risky actions.
  const elevated = prompt?.elevated === true;
  const targets = targetsView(prompt?.targets);
  // The card shows the requesting subagent as a badge.
  const agent = text(prompt?.agent, 40);
  const details = approvalDetails(text(prompt?.label, MAX_APPROVAL_LABEL), { agent, risky, targets });
  const required = prompt?.reviewRequired === true;
  const careful = risky || required || Boolean(targets?.reasons.length);
  const allowAlways = prompt?.allowAlways === true && !elevated && !required;
  // What, Where, Undo and Why (src/approval-wording.js): the same lines the
  // terminal shows; none when the call could not be described.
  const effect = effectView(prompt?.effect);
  return {
    effect, lines: effect ? effectLines(effect, prompt?.reason) : [],
    tool: text(prompt?.tool, 120), description: text(prompt?.description, 300), details, risky, findings, elevated, targets,
    agent,
    allowAlways, defaultAction: careful || elevated ? 'deny' : 'approve',
    // What "Always allow" saves, or why it is not offered.
    alwaysScope: allowAlways ? text(prompt?.alwaysScope, 2_000) : '',
    alwaysUnavailable: prompt?.allowAlways === true || elevated ? '' : text(prompt?.alwaysUnavailable, 500),
    title: effect ? effect.title
      : risky ? (elevated ? 'Risky action as Administrator: approve?' : 'Risky action: approve?')
        : text(prompt?.title, 200) || (elevated ? 'Run as Administrator?' : 'Allow this action?'),
  };
}

// Chats that wait on the user, most urgent first: an approval or question,
// then a problem, then a finished result not looked at yet.
// What waits on the user: an approval or answer, then a problem. A result
// not yet read (done) is not waiting: it shows its check in Chats.
// A chat whose browser waits on the user (a hand-off, a page's dialog, a
// certificate to choose: withBrowserWaits) waits like an approval.
const ATTENTION_ORDER = { awaiting_approval: 0, error: 1 };
const needsAttention = (summary) => Object.hasOwn(ATTENTION_ORDER, summary.status) || Boolean(summary.browserWait);
const urgency = (summary) => (summary.browserWait ? 0 : ATTENTION_ORDER[summary.status]);
// Newest first.
const byNewest = (a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0);
const byUrgency = (a, b) => (urgency(a) - urgency(b)) || byNewest(a, b);

// The chats' summaries with what each one's browser waits on the user for
// (browserWait), from the browser's state (browser-panel-view.js:
// [{ chat, kind }]), and whether the user has taken over one of its tabs
// (browserPaused; paused: [chatId], #848). The list itself when neither.
export function withBrowserWaits(list, waiting, paused = []) {
  const hasWaits = Array.isArray(waiting) && waiting.length > 0, hasPaused = Array.isArray(paused) && paused.length > 0;
  if (!hasWaits && !hasPaused) return list;
  const kinds = new Map(hasWaits ? waiting.map(item => [item.chat, item.kind]) : []);
  const pausedIds = new Set(hasPaused ? paused : []);
  return list.map(summary => {
    if (!kinds.has(summary.id) && !pausedIds.has(summary.id)) return summary;
    return { ...summary, ...(kinds.has(summary.id) ? { browserWait: kinds.get(summary.id) } : {}), ...(pausedIds.has(summary.id) ? { browserPaused: true } : {}) };
  });
}

// How many open chats wait on the user (the sidebar's Needs you, and bots'
// chats that wait), for the "Show sidebar" buttons.
export const waitingOnUser = (list) => list.filter((summary) => !summary.settled && needsAttention(summary)).length;

// The sidebar's chat bands (boards M1, M2): Needs you (waiting on the user,
// most urgent first) and Chats (every other chat, pinned first, then newest;
// a working chat shows its spinner and an unread result its check there).
// A Done chat is in neither: it is in History (#748).
const byPinnedThenNewest = (a, b) => (Number(b.kept === true) - Number(a.kept === true)) || byNewest(a, b);
export function sidebarSections(list) {
  const inChats = list.filter(summary => !summary.settled);
  const attention = inChats.filter(needsAttention).sort(byUrgency);
  const chats = inChats.filter(summary => !needsAttention(summary)).sort(byPinnedThenNewest);
  return { attention, chats };
}

// A chat that waits for the user's approval or answer, said in one line for
// a place where the chats are out of sight (the browser has the whole pane):
// { chatId, text }, or null when none waits. The shown chat comes first, then
// the newest. bots: the user's bots, whose chats go by the bot's name.
export function awaitingUserNotice(list, selectedChatId, bots = null) {
  const waiting = list.filter(summary => summary.status === 'awaiting_approval').sort(byNewest);
  const summary = waiting.find(item => item.id === selectedChatId) ?? waiting[0];
  if (!summary) return null;
  const wants = summary.promptKind && summary.promptKind !== 'confirm' ? 'your answer' : 'your approval';
  if (summary.id === selectedChatId) return { chatId: summary.id, text: `This chat is waiting for ${wants}.` };
  const bot = summary.botId && Array.isArray(bots) ? bots.find(item => item.id === summary.botId) : null;
  return { chatId: summary.id, text: `Another chat is waiting for ${wants}: ${bot?.name || chatTitle(summary)}` };
}

// A chat can be marked Done once it has a conversation and is not working
// (Done is "settle" in code and stored data).
export function canSettle(summary) {
  return Boolean(summary?.sessionId) && summary.settled !== true && !['working', 'awaiting_approval'].includes(summary.status);
}
