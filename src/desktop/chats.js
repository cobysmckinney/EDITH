// Concurrent desktop chats. Each chat owns one agent (its own conversation,
// recovery record, cancellation, usage and approvals) and one UI bridge whose
// events reach the renderer tagged with the chat's id and a per-chat sequence
// number. Independent of Electron so it can be tested with mock agents.
// The IPC protocol built on this is described in PROTOCOL.md.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createDesktopUI } from "./ui.js";
import { writeJsonAtomic } from "./json-file.js";
import { appendTail } from "./step-progress.js";
import { loadSession, sessionTitle, savedSessionInfo, updateSavedConversation } from "../sessions.js";
import { sameFile } from "../paths.js";
import { recordDiagnostic } from "../diagnostics.js";
import { HEARTBEAT_MS } from "./background.js";
import { normalizeDirectory } from "../workspace.js";

export const CHAT_ID_PATTERN = /^chat-[0-9a-f]{12}$/;
export const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/;
export const BOT_ID_PATTERN = /^[a-f0-9]{8}$/;
export const DEFAULT_MAX_WORKING = 4;
export const HARD_MAX_WORKING = 16;
export const MAX_OPEN_CHATS = 24;
export const MAX_TITLE_CHARS = 80;
export const STATUSES = Object.freeze(["idle", "working", "awaiting_approval", "error", "done"]);
const NEEDS_ATTENTION = "Needs attention";
const NEW_CHAT_TITLE = "New chat";
const RUN_REPORT_ROLE = "RUN REPORT";
const MAX_UNRECORDED_RUNS = 3;
const GOOD_RUN_OUTCOMES = new Set(["Finished", "Verified"]);
const BOT_CHAT_SETTLE = "A bot's chat stays with its bot. Close it instead; the bot keeps the conversation.";
export const BACKGROUND_PHASE = "Finishing in the background";
const BACKGROUND_BUSY = "This chat is finishing its task in the background. It opens here when the task ends; Stop ends it now.";
const BACKGROUND_NOTES = {
  needs_answer: "The task stopped because it needed your answer after EDITH's window closed. Your next message continues it.",
  stopped: "The task was stopped. Your next message continues it.",
  exited: "The background task ended without finishing (EDITH exited). The conversation is restored up to its last step; your next message continues it.",
};
// Replay buffer per chat: enough to rebuild the view after a switch or a
// renderer reload, bounded so a long-running chat cannot grow without limit.
export const REPLAY_LIMITS = Object.freeze({ events: 5000, chars: 3_000_000 });
// One-off view nudges that must not repeat when a chat is shown again. A side
// answer (/btw) is not part of the conversation, so it is not replayed either.
const TRANSIENT_EVENTS = new Set(["restore-input", "focus", "follow", "activity-visible", "side", "open-help"]);

export function normalizeMaxWorking(value) {
  const number = typeof value === "string" ? Number(value.trim()) : value;
  if (value === undefined || value === null || value === "" || !Number.isInteger(number) || number < 1) return DEFAULT_MAX_WORKING;
  return Math.min(number, HARD_MAX_WORKING);
}

export function newChatId() {
  return `chat-${randomBytes(6).toString("hex")}`;
}

// A chat's own provider and model, as saved in the open-chat list.
const PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;
export function validSelection(value) {
  if (!value || typeof value !== "object" || !PROVIDER_ID_PATTERN.test(value.providerId ?? "")) return null;
  const model = typeof value.model === "string" ? value.model.trim() : "";
  return model && model.length <= 200 && !/[\s\x00-\x1f\x7f]/.test(model) ? { providerId: value.providerId, model } : null;
}

function cleanTitle(value) {
  if (typeof value !== "string") throw new Error("Enter a chat name.");
  const title = value.replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim();
  if (!title || title.length > MAX_TITLE_CHARS) throw new Error(`Enter a chat name of 1 to ${MAX_TITLE_CHARS} characters.`);
  return title;
}

// Rough size of an event for the replay budget.
function eventSize(event) {
  if (event.type === "append") return event.text.length;
  if (event.type === "message") return event.entry.text.length + 64;
  if (event.type === "step-finish") return String(event.detail ?? "").length + String(event.summary ?? "").length + 64;
  return 128;
}

// What the events trimmed from a replay buffer left in effect, so a trimmed
// snapshot still starts from the chat's real state: the latest of each state
// event (the command list and meta are sent once, at start), the start of a
// run whose end was not trimmed, its steps still running, a prompt still
// open and a follow-up still queued. Bounded: one event per kind and at most
// MAX_CARRIED_STEPS running steps.
const STATE_EVENTS = new Set(["initialize", "meta", "state", "plan", "usage", "reasoning-visible", "continuation"]);
const MAX_CARRIED_STEPS = 64;
function createCarriedState() {
  const kept = new Map();
  const stepKeys = () => [...kept.keys()].filter((key) => key.startsWith("step:"));
  const forget = (keys) => { for (const key of keys) kept.delete(key); };
  return {
    // An event left the buffer: it may replace or end what is kept.
    trimmed(event) {
      switch (event.type) {
        case "run-start": case "prompt": kept.set(event.type, event); break;
        case "dismiss-prompt": if (kept.get("prompt")?.id === event.id) kept.delete("prompt"); break;
        case "follow-up": if (event.status === "queued") kept.set(event.type, event); else kept.delete(event.type); break;
        case "step-start":
          kept.set(`step:${event.id}`, event);
          forget(stepKeys().slice(0, -MAX_CARRIED_STEPS));
          break;
        case "step-finish": kept.delete(`step:${event.id}`); break;
        case "finished":
          // The run is over: its start and steps are history. A paused task
          // continues by itself and still reads its queued follow-up.
          forget(["run-start", ...stepKeys(), ...(event.outcome === "Paused" ? [] : ["follow-up"])]);
          break;
        default: if (STATE_EVENTS.has(event.type)) kept.set(event.type, event);
      }
    },
    // The conversation was replaced: only the command list still applies.
    reset() { forget([...kept.keys()].filter((key) => key !== "initialize")); },
    // Oldest first; every one is older than the events still in the buffer.
    events: () => [...kept.values()].sort((a, b) => a.seq - b.seq),
  };
}

// A running step's live output is kept apart from the event list, as one
// bounded tail per step, so a chatty command cannot push the conversation
// out of the replay budget. It is dropped when the step finishes.
export function createReplayBuffer(limits = REPLAY_LIMITS) {
  let events = [], chars = 0, truncated = false;
  const live = new Map();
  const carried = createCarriedState();
  const dropOldest = () => {
    const event = events.shift();
    chars -= eventSize(event);
    carried.trimmed(event);
    truncated = true;
  };
  return {
    push(event) {
      if (TRANSIENT_EVENTS.has(event.type)) return;
      if (event.type === "step-progress") {
        live.set(event.id, { ...event, text: appendTail(live.get(event.id)?.text ?? "", event.text) });
        return;
      }
      if (event.type === "step-finish") live.delete(event.id);
      if (event.type === "finished") live.clear();
      if (event.type === "reset") {
        // The command list is sent once, when the chat starts. A /resume
        // right after must not lose it for a view that hydrates later.
        events = events.filter((earlier) => earlier.type === "initialize").slice(-1);
        carried.reset();
        chars = events.reduce((sum, earlier) => sum + eventSize(earlier), 0);
        truncated = false;
        live.clear();
      }
      const last = events.at(-1);
      // Consecutive streamed text for one entry is stored as one event.
      if (event.type === "append" && last?.type === "append" && last.id === event.id) {
        events[events.length - 1] = { ...last, text: last.text + event.text, seq: event.seq };
      } else events.push(event);
      chars += eventSize(event);
      while (events.length > 1 && (events.length > limits.events || chars > limits.chars)) dropOldest();
    },
    view: () => ({ events: [...carried.events(), ...events, ...live.values()], truncated }),
  };
}

// Persists the open-chat list (ids, titles, session ids, working folders) so a restarted
// EDITH shows the same chats. Conversation content stays in the sessions.
export function createChatListStore(path) {
  return {
    load() {
      let data;
      try { data = JSON.parse(readFileSync(path, "utf8")); }
      catch (err) { if (err.code === "ENOENT") return null; return null; }
      if (!data || data.version !== 1 || !Array.isArray(data.chats)) return null;
      const chats = data.chats.slice(0, MAX_OPEN_CHATS).filter((entry) => entry && CHAT_ID_PATTERN.test(entry.id))
        .map((entry) => ({
          id: entry.id,
          title: typeof entry.title === "string" ? entry.title.slice(0, MAX_TITLE_CHARS) : NEW_CHAT_TITLE,
          customTitle: entry.customTitle === true,
          sessionId: typeof entry.sessionId === "string" && SESSION_ID_PATTERN.test(entry.sessionId) ? entry.sessionId : null,
          settled: entry.settled === true,
          selection: validSelection(entry.selection),
          botId: typeof entry.botId === "string" && BOT_ID_PATTERN.test(entry.botId) ? entry.botId : null,
          settledAt: entry.settled === true && Number.isFinite(entry.settledAt) ? entry.settledAt : null,
          // The folder the chat works in, or null (the default workspace).
          directory: normalizeDirectory(entry.directory),
        }));
      const activeChatId = chats.some((entry) => entry.id === data.activeChatId) ? data.activeChatId : chats[0]?.id ?? null;
      return { activeChatId, chats };
    },
    save(data) {
      writeJsonAtomic(path, { version: 1, ...data });
    },
  };
}

function bounded(promise, ms) {
  let timer;
  const timeout = new Promise((resolve) => { timer = setTimeout(resolve, ms); timer.unref?.(); });
  return Promise.race([Promise.resolve(promise).catch(() => {}), timeout]).finally(() => clearTimeout(timer));
}

async function waitUntil(condition, ms, interval = 25) {
  const deadline = Date.now() + ms;
  while (!condition() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, interval));
  return condition();
}

// options:
//   createAgent(ui, dependencies)  required (src/agent.js createAgent)
//   send(event)                    delivers an event to the renderer
//   createUI(send, onClose)        defaults to createDesktopUI
//   store                          { load(), save(data) } for the open-chat list
//   maxWorking                     number, or a function read at each submit
//                                  and after a settings change
//   agentDependencies              merged into every agent's dependencies
//   resetComputer / shutdownComputer   the process-wide Cua session
//   setForeground(allowed)         allows or forbids foreground Cua control
//   onExitRequest()                /exit in any chat (closes the app)
//   onSessionsChanged()            saved sessions may have changed
//   onStatus(summary)              after every chats:status event
//   onRun(event)                   a chat's task started or ended (src/desktop/attention.js):
//                                  { type: "start", chatId } or { type: "finished", chatId,
//                                  title, outcome, background, reason }; titles and
//                                  outcomes only, never conversation text
//   background                     src/desktop/background.js registry: chats
//                                  that keep working after the window closes
//   backgroundPollMs               how often background records are read
//   bots                           the user's bots (src/bots.js, src/desktop/bots-data.js):
//                                  find(id) -> { id, name } | null
//                                  session(id) -> the session id of the bot chat's last conversation | null
//                                  reports(id) -> { runs, earlier }: run reports the bot's chat is owed
//                                  post(run) -> { note, text }: a report as it is placed in the chat
//                                  reported(id, started): the chat was given that run's report
//
// Only the shown chat starts at launch. Every other chat shows its saved
// title and starts (agent.start(), then /resume of its conversation) when it
// is first shown, sent to, opened as a bot's chat or handed a task another
// process finished. Until then its summary says ready: false.
export function createChatManager(options) {
  const {
    createAgent, send, createUI = createDesktopUI, store = null, agentDependencies = {},
    resetComputer = async () => {}, shutdownComputer = async () => {}, setForeground: applyForeground = () => false, onExitRequest = () => {},
    onSessionsChanged = () => {}, onStatus = () => {}, onRun = () => {}, replayLimits = REPLAY_LIMITS, now = Date.now, defaultSelection = () => null,
    background = null, backgroundPollMs = 1500, bots = null,
  } = options;
  const chats = new Map();
  let activeChatId = null, configured = false, quitting = false, restored = false, lastStatusKey = "";
  // draining: this process finishes chats after its window closed.
  // watching: this window waits for chats another process finishes.
  // consumed: processes whose results this window took; their records are
  // removed once they exit, so a later start does not apply them again.
  let draining = null, watchTimer = null;
  const consumed = new Set();

  // The limit is read (from ~/.edith/config, in the desktop) when a message is
  // sent and after a settings change; status events reuse that value instead
  // of reading the file for every one.
  let knownMaxWorking = null;
  const readMaxWorking = () => (knownMaxWorking = normalizeMaxWorking(typeof options.maxWorking === "function" ? options.maxWorking() : options.maxWorking));
  const maxWorking = () => knownMaxWorking ?? readMaxWorking();
  const isWorking = (chat) => Boolean(chat.agent?.busy || chat.submitting);
  const workingCount = () => [...chats.values()].filter(isWorking).length;
  // The chat's own listeners must not break the chat.
  const reportRun = (event) => { try { onRun(event); } catch { /* a notice is best effort */ } };
  // Content-free: an action name and counts of open and working chats.
  const recordChat = (action) => recordDiagnostic("desktop_chat", { action, count: chats.size, items: workingCount() });
  const othersWorking = (chat) => [...chats.values()].some((other) => other !== chat && isWorking(other));

  function get(chatId) {
    if (typeof chatId !== "string" || !CHAT_ID_PATTERN.test(chatId)) throw new Error("Invalid chat.");
    const chat = chats.get(chatId);
    if (!chat || chat.closing) throw new Error("That chat is closed.");
    return chat;
  }

  function statusOf(chat) {
    if (chat.background) return "working";
    if (chat.ui.prompting) return "awaiting_approval";
    if (isWorking(chat) || chat.starting) return "working";
    if (chat.startError) return "error";
    if (chat.unseen) return chat.lastOutcome === NEEDS_ATTENTION ? "error" : "done";
    return "idle";
  }

  function titleOf(chat) {
    if (chat.customTitle) return chat.title;
    // A conversation the user named (in History, or in another chat) keeps that name.
    if (chat.agent?.conversation.length && chat.agent.conversationTitle) return (chat.title = chat.agent.conversationTitle);
    const derived = chat.agent ? sessionTitle(chat.agent.conversation) : "";
    if (derived && derived !== "(no user message yet)") chat.title = derived;
    return chat.title;
  }

  function summary(chat) {
    return {
      id: chat.id, title: titleOf(chat), customTitle: chat.customTitle, status: statusOf(chat),
      phase: chat.background ? BACKGROUND_PHASE : chat.phase, background: Boolean(chat.background), promptKind: chat.promptKind, outcome: chat.lastOutcome, unseen: chat.unseen,
      active: chat.id === activeChatId, createdAt: chat.createdAt, lastActivity: chat.lastActivity,
      // A chat not opened yet (only the shown chat starts at launch) is not
      // ready; it names the session it will reopen, and starts when shown.
      sessionId: chat.agent?.conversation.length ? chat.agent.recoveryId : chat.restoreSessionId ?? null, ready: Boolean(chat.agent?.ready),
      kept: Boolean(chat.agent?.conversation.length && chat.agent.kept),
      admin: chat.admin === true, settled: chat.settled, settledAt: chat.settledAt,
      selection: chat.agent?.selection ?? chat.pendingSelection ?? null,
      botId: chat.botId,
    };
  }

  function list() {
    const items = [...chats.values()].filter((chat) => !chat.closing).map(summary);
    return {
      chats: items, activeChatId, maxWorking: maxWorking(),
      working: items.filter((item) => item.status === "working" || item.status === "awaiting_approval").length,
      awaitingApproval: items.filter((item) => item.status === "awaiting_approval").length,
    };
  }

  function emitStatus(force = false) {
    const view = list();
    const key = JSON.stringify(view.chats.map(({ lastActivity, ...rest }) => rest)) + view.activeChatId + view.maxWorking;
    if (!force && key === lastStatusKey) return view;
    lastStatusKey = key;
    send({ type: "chats:status", ...view });
    onStatus(view);
    return view;
  }

  // The chat's working folder: the one saved with the open-chat list until
  // the chat has started, then its agent's.
  const directoryOf = (chat) => (chat.savedDirectory !== undefined ? chat.savedDirectory : chat.agent?.directory ?? null);

  // The saved session a chat reopens from after a restart: the one its agent
  // names (its recovery record, or with recovery off its last save), or for a
  // chat not opened yet the one it is still to restore.
  function reopenSessionOf(chat) {
    if (!chat.agent?.conversation.length) return chat.restoreSessionId ?? null;
    return chat.agent.reopenSessionId ?? chat.agent.recoveryId;
  }

  // Nothing is written until the saved list has been read (restoreList, on
  // the renderer's first `ready`): a window closed before that knows no
  // chats, and saving would replace the user's list with an empty one.
  function persistList() {
    if (!store || quitting || !restored) return;
    try {
      store.save({ activeChatId, chats: [...chats.values()].filter((chat) => !chat.closing).map((chat) => ({
        id: chat.id, title: titleOf(chat), customTitle: chat.customTitle,
        sessionId: reopenSessionOf(chat),
        settled: chat.settled, settledAt: chat.settledAt,
        selection: chat.agent?.selection ?? chat.pendingSelection ?? null,
        ...(chat.botId ? { botId: chat.botId } : {}),
        ...(directoryOf(chat) ? { directory: directoryOf(chat) } : {}),
      })) });
    } catch { /* The list is a convenience; chats keep working without it. */ }
  }

  // Tracks what the sidebar shows from the chat's own event stream.
  function observe(chat, event) {
    switch (event.type) {
      case "state": chat.phase = event.phase; break;
      case "prompt":
        chat.promptKind = event.kind;
        // Nobody can answer once the window is gone.
        if (draining?.entries.has(chat.id)) queueMicrotask(() => stopInBackground(chat, "needs_answer"));
        break;
      case "dismiss-prompt": if (!chat.ui.prompting) chat.promptKind = null; break;
      case "admin-session": chat.admin = event.active === true; break;
      case "run-start": chat.unseen = false; chat.lastOutcome = null; chat.lastActivity = now(); reportRun({ type: "start", chatId: chat.id }); break;
      case "finished":
        chat.lastOutcome = event.outcome;
        chat.unseen = chat.id !== activeChatId;
        chat.lastActivity = now();
        persistList();
        // A task finishing without a window is reported once it is saved (finishInBackground).
        if (!draining?.entries.has(chat.id)) {
          reportRun({ type: "finished", chatId: chat.id, title: titleOf(chat), outcome: event.outcome, background: false, reason: null });
        }
        break;
      default: return;
    }
    emitStatus();
  }

  function forward(chat, event) {
    const tagged = { ...event, chatId: chat.id, seq: ++chat.seq };
    chat.replay.push(tagged);
    send(tagged);
    observe(chat, event);
  }

  // /new or /resume in one chat must not pull the Cua session out from under
  // another chat's running task: the reset is skipped while others work.
  function computerSessionFor(chat) {
    return {
      reset() {
        if (othersWorking(chat)) {
          chat.ui.activity("Computer session kept: another chat is using it.");
          return Promise.resolve();
        }
        return resetComputer();
      },
      // Shut down once, when the app quits (quitAll), never per chat.
      shutdown: () => Promise.resolve(),
    };
  }

  function syncSettings(source) {
    for (const chat of chats.values()) if (chat !== source && chat.agent?.ready) chat.agent.syncSettings?.();
  }

  // The open chat bound to a bot, if any (one chat per bot).
  function botChat(botId) {
    return [...chats.values()].find((chat) => chat.botId === botId && !chat.closing) ?? null;
  }

  // Binds a chat's agent to a bot, or unbinds it (null): see features/bots.js.
  function bindBot(chat, botId) {
    chat.botId = botId;
    try { chat.agent.featureAction?.("bindBotChat", botId); } catch { /* an agent without the bots feature */ }
  }

  function createChat({ id = newChatId(), title = NEW_CHAT_TITLE, customTitle = false, restoreSessionId = null, settled = false, settledAt = null, selection = null,
    backgroundOwner = null, botId = null, directory } = {}) {
    if (chats.size >= MAX_OPEN_CHATS) throw new Error(`At most ${MAX_OPEN_CHATS} chats can be open. Close one or clear settled chats first.`);
    if (!CHAT_ID_PATTERN.test(id) || chats.has(id)) throw new Error("Invalid chat.");
    const chat = {
      id, title, customTitle, restoreSessionId, settled, settledAt: settled ? settledAt ?? now() : null, pendingSelection: selection, seq: 0, phase: "Starting", promptKind: null,
      lastOutcome: null, unseen: false, submitting: false, starting: false, startError: null, startPromise: null, admin: false,
      closing: null, createdAt: now(), lastActivity: now(), replay: createReplayBuffer(replayLimits),
      staged: new Map(), agent: null, background: backgroundOwner ? { pid: backgroundOwner } : null, backgroundNote: null, botId: null,
      // A bot's chat: runs that ended without a run record and are still to
      // be reported here, and the runs already reported in this chat.
      unrecordedRuns: [], reportedRuns: new Set(),
      // From the open-chat list (a path or null); undefined once applied.
      savedDirectory: directory,
    };
    chat.ui = createUI((event) => forward(chat, event), () => { if (!chat.closing && !quitting) onExitRequest(); });
    chat.agent = createAgent(chat.ui, {
      ...agentDependencies, processHooks: false, computerSession: computerSessionFor(chat),
      otherWorkActive: () => othersWorking(chat), onSettingsChanged: () => syncSettings(chat),
    });
    if (botId && !botChat(botId)) bindBot(chat, botId);
    chats.set(id, chat);
    recordChat("create");
    return chat;
  }

  // A chat finishing in another process is opened once that process is done.
  async function restoreConversation(chat) {
    if (chat.background) { chat.ui.message("SYSTEM", BACKGROUND_BUSY); return; }
    const id = chat.restoreSessionId;
    chat.restoreSessionId = null;
    let found = Boolean(id);
    if (id) {
      try { loadSession(id); }
      catch { found = false; chat.ui.message("SYSTEM", "The saved conversation for this chat could not be found. It starts empty."); }
    }
    if (found) {
      await chat.agent.submit(`/resume ${id}`);
      // A refused resume (EDITH started from another folder, the session is
      // open elsewhere) must not make the chat forget its conversation.
      if (!chat.agent.conversation.length) chat.restoreSessionId = id;
    }
    if (chat.backgroundNote) { chat.ui.message("SYSTEM", BACKGROUND_NOTES[chat.backgroundNote]); chat.backgroundNote = null; }
    applySavedDirectory(chat);
  }

  // The open-chat list is saved on every change, so its folder is the chat's
  // latest choice: it wins over the one its last checkpoint recorded.
  function applySavedDirectory(chat) {
    const saved = chat.savedDirectory;
    chat.savedDirectory = undefined;
    if (saved === undefined || saved === (chat.agent.directory ?? null)) return;
    try { chat.agent.setDirectory?.(saved); }
    catch (error) { chat.ui.message("SYSTEM", `This chat's folder is not available (${error.message}). It works in the default workspace.`); }
  }

  // Starts a chat's agent once. The first start may run first-time setup
  // (its prompts are this chat's prompts); others wait for configuration.
  function ensureStarted(chat) {
    if (chat.startPromise) return chat.startPromise;
    chat.starting = true; chat.startError = null;
    chat.ui.initialize();
    emitStatus();
    chat.startPromise = (async () => {
      await chat.agent.start();
      if (!chat.agent.ready) throw new Error("Setup incomplete.");
      configured = true;
      await restoreConversation(chat);
      applySelection(chat);
      nameConversation(chat);
      recordChat("start");
    })().catch((error) => {
      chat.startPromise = null;
      chat.startError = error.message;
      throw error;
    }).finally(() => { chat.starting = false; deliverRunReports(chat); emitStatus(); });
    return chat.startPromise;
  }

  // A chat's name is its conversation's name: History lists the conversation
  // under it once the chat closes, and after a restart. Renaming the chat
  // names the conversation (rename); this fills in a conversation that has no
  // name yet: one begun after the chat was named, or saved by a version that
  // did not save names. A conversation resumed with a name of its own keeps
  // it. A bot's chat is named after the bot and is not in History.
  function nameConversation(chat, { rename = false } = {}) {
    if (!chat.customTitle || chat.botId || !chat.agent?.ready || !chat.agent.conversation.length) return;
    if (rename ? chat.agent.conversationTitle === chat.title : chat.agent.conversationTitle || isWorking(chat)) return;
    // A running task saves the name with its next checkpoint.
    try { chat.agent.updateConversation?.({ title: chat.title }); } catch { /* History shows its first message */ }
  }

  // Gives a started chat its provider and model: the one it had, else the
  // current default. A provider deleted since falls back to the default.
  function applySelection(chat) {
    const saved = chat.pendingSelection;
    chat.pendingSelection = null;
    for (const selection of [saved, defaultSelection()]) {
      if (!selection) continue;
      try { chat.agent.useChatModel?.(selection); return; }
      catch (error) { if (selection === saved) chat.ui.activity(`The saved model for this chat is unavailable (${error.message}); using the default.`, "warning"); }
    }
  }

  // This chat's provider and model; other chats keep theirs and may keep
  // working.
  function setModel(chatId, selection) {
    const chat = get(chatId);
    const valid = validSelection(selection);
    if (!valid) throw new Error("Choose a provider and model.");
    if (chat.background) throw new Error(BACKGROUND_BUSY);
    if (isWorking(chat) || chat.ui.prompting) throw new Error("Finish or stop the current task in this chat first.");
    if (!chat.agent.ready) { chat.pendingSelection = valid; persistList(); emitStatus(true); return summary(chat); }
    chat.agent.useChatModel(valid);
    persistList();
    emitStatus(true);
    return summary(chat);
  }

  // A chat that has not started (or failed to) starts now, once EDITH is
  // configured: the first chat's start runs first-time setup.
  function startWhenNeeded(chat) {
    if (chat.startPromise) return chat.startPromise.catch(() => {});
    if (!configured || chat.closing) return Promise.resolve();
    return ensureStarted(chat).catch(() => {});
  }

  function restoreList() {
    if (restored) return;
    restored = true;
    const saved = store?.load();
    // Chats a closed window's process finished, or is still finishing.
    const records = background?.others() ?? [];
    const finishing = new Map(records.flatMap((record) => record.chats.map((entry) => [entry.id, { ...entry, pid: record.pid, alive: record.alive }])));
    for (const entry of saved?.chats ?? []) {
      const handoff = finishing.get(entry.id);
      if (handoff?.alive) consumed.add(handoff.pid);
      const ended = handoff && !(handoff.alive && !handoff.done);
      try {
        // The saved list's id is the chat's recovery record, which a task
        // keeps; the record's id covers a chat saved without one, and a task
        // that ended names the session it was saved as (handoffSession).
        const chat = createChat({ id: entry.id, title: entry.title, customTitle: entry.customTitle,
          restoreSessionId: ended ? handoffSession(handoff, entry.sessionId) : entry.sessionId ?? handoff?.sessionId ?? null,
          settled: entry.settled, settledAt: entry.settledAt, selection: entry.selection, backgroundOwner: handoff?.alive && !handoff.done ? handoff.pid : null,
          directory: entry.directory,
          // A bot deleted since leaves an ordinary chat with its conversation.
          botId: entry.botId && bots?.find(entry.botId) ? entry.botId : null });
        if (handoff && !chat.background) noteHandoff(chat, handoff);
      } catch { /* Skip an entry that cannot be restored. */ }
    }
    for (const record of records) if (!record.alive) background.remove(record.pid);
    watchBackground();
    activeChatId = chats.has(saved?.activeChatId) ? saved.activeChatId : chats.keys().next().value ?? null;
    if (!activeChatId) activeChatId = createChat().id;
    // The handoffs above were noted before the active chat was known. The
    // window opens on that chat, so what it finished is not unseen.
    chats.get(activeChatId).unseen = false;
  }

  // Renderer start (and restart after a reload or finished setup). Returns
  // the active chat id at once and starts that chat only: the others start
  // when they are needed (startWhenNeeded). onSetupRequired runs when setup
  // fails; onReady once the active chat is ready.
  function start({ onSetupRequired = () => {}, onReady = () => {} } = {}) {
    restoreList();
    const active = chats.get(activeChatId);
    ensureStarted(active).then(() => { onReady(); }, (error) => {
      if (!quitting) onSetupRequired(error);
    });
    emitStatus(true);
    return activeChatId;
  }

  function create({ title, activate = true } = {}) {
    const chat = createChat(title === undefined ? {} : { title: cleanTitle(title), customTitle: true });
    if (activate) activeChatId = chat.id;
    if (configured) ensureStarted(chat).catch(() => {});
    persistList();
    emitStatus();
    return summary(chat);
  }

  function snapshot(chatId) {
    const chat = get(chatId);
    return { chatId: chat.id, seq: chat.seq, ...chat.replay.view() };
  }

  function activate(chatId) {
    const chat = get(chatId);
    activeChatId = chat.id;
    chat.unseen = false;
    // Shown for the first time since launch (or after it failed to start).
    startWhenNeeded(chat);
    persistList();
    emitStatus();
    return snapshot(chat.id);
  }

  function markSeen(chatId) {
    const chat = get(chatId);
    chat.unseen = false;
    emitStatus();
    return true;
  }

  // The chat's name is also its conversation's: a started chat saves it with
  // the conversation (nameConversation); a chat not opened yet renames the
  // saved session it will reopen, so History shows the name at once.
  function rename(chatId, title) {
    const chat = get(chatId);
    chat.title = cleanTitle(title);
    chat.customTitle = true;
    if (chat.agent.ready) nameConversation(chat, { rename: true });
    else if (chat.restoreSessionId && !chat.botId && !chat.background) {
      try { updateSavedConversation([chat.restoreSessionId], { title: chat.title }); } catch { /* applied when the chat starts */ }
    }
    persistList();
    emitStatus();
    onSessionsChanged();
    return summary(chat);
  }

  // Keep: History's budget never removes the chat's conversation. The chat
  // must have started and hold a conversation. Returns the summary.
  function keep(chatId, kept) {
    const chat = get(chatId);
    if (typeof kept !== "boolean") throw new Error("Invalid keep request.");
    if (chat.background) throw new Error(BACKGROUND_BUSY);
    if (!chat.agent.ready || !chat.agent.conversation.length) throw new Error("This chat has no conversation to keep yet.");
    chat.agent.updateConversation({ kept });
    emitStatus(true);
    onSessionsChanged();
    return summary(chat);
  }

  function assertCanSubmit(chat) {
    if (chat.background) throw new Error(BACKGROUND_BUSY);
    if (!configured || !chat.agent.ready) throw new Error(chat.startError && configured ? `This chat could not start: ${chat.startError}` : "Finish setup before sending a message.");
    if (chat.starting) throw new Error("This chat is still opening its conversation.");
    if (isWorking(chat) || chat.ui.prompting) throw new Error("Finish or stop the current task in this chat first.");
    const limit = readMaxWorking();
    if (workingCount() >= limit) {
      recordChat("limit_reached");
      throw new Error(`${limit} chats are already working, the most allowed at once. Wait for one to finish or stop one, then send again. Settings, General changes the limit.`);
    }
  }

  // Resolves once a chat that is still starting has started (or failed), so
  // a message typed into a brand-new chat is not refused. A chat not opened
  // since launch starts here.
  function whenStarted(chatId) {
    const chat = get(chatId);
    return configured && !chat.agent.ready ? startWhenNeeded(chat) : Promise.resolve();
  }

  // Runs input in a chat. Validation errors throw at once; the returned
  // promise (done) settles when the request ends.
  function submit(chatId, text, attachments = []) {
    const chat = get(chatId);
    assertCanSubmit(chat);
    // Writing in a settled chat picks its work back up.
    if (chat.settled) { chat.settled = false; chat.settledAt = null; }
    return { done: run(chat, () => chat.agent.submit(text, { attachments })) };
  }

  // The chat to show when the active one is settled or closed: the most
  // recently used open chat, else (closing) the most recent settled one.
  // No chat is created for it: new chats come from the New chat button.
  function nextActiveChat(leaving, { includeSettled = false } = {}) {
    const others = [...chats.values()].filter((chat) => chat !== leaving && !chat.closing);
    const recent = (list) => list.sort((a, b) => b.lastActivity - a.lastActivity)[0]?.id ?? null;
    const open = others.filter((chat) => !chat.settled);
    // An ordinary chat before a bot's chat: bots are opened from their own rows.
    return recent(open.filter((chat) => !chat.botId)) ?? recent(open) ?? (includeSettled ? recent(others) : null);
  }

  // Settling marks a chat's work complete: its conversation is saved to
  // History, it moves to the Settled group, and when it was the active chat
  // EDITH shows the most recent open chat (or keeps showing this one).
  // Unsettling (or sending) reopens it.
  function settle(chatId, settled = true) {
    if (typeof settled !== "boolean") throw new Error("Invalid settle request.");
    const chat = get(chatId);
    if (chat.settled === settled) return { settled, activeChatId };
    if (settled) {
      if (chat.botId) throw new Error(BOT_CHAT_SETTLE);
      if (chat.background) throw new Error(BACKGROUND_BUSY);
      if (isWorking(chat) || chat.ui.prompting || chat.starting) throw new Error("Finish or stop this chat's task before settling it.");
      // A chat not opened since launch has its conversation saved already.
      const unopened = !chat.agent.ready && Boolean(chat.restoreSessionId);
      if (!chat.agent?.conversation.length && !unopened) throw new Error("This chat has no conversation to settle yet.");
      try { chat.agent.persistConversation?.(); } catch { /* History is a convenience; settling still applies. */ }
    }
    chat.settled = settled;
    chat.settledAt = settled ? now() : null;
    chat.unseen = false;
    if (settled && activeChatId === chat.id) { activeChatId = nextActiveChat(chat) ?? chat.id; startWhenNeeded(chats.get(activeChatId)); }
    recordChat(settled ? "settle" : "unsettle");
    persistList();
    emitStatus();
    onSessionsChanged();
    return { settled, activeChatId };
  }

  // Closes every settled chat that is not working; their conversations stay
  // in History. Returns how many were closed.
  async function clearSettled() {
    const settled = [...chats.values()].filter((chat) => chat.settled && !chat.closing && !chat.background && !isWorking(chat) && !chat.ui.prompting);
    for (const chat of settled) await close(chat.id).catch(() => {});
    return settled.length;
  }

  async function run(chat, work) {
    chat.submitting = true;
    chat.lastActivity = now();
    emitStatus();
    try { return await work(); }
    catch (error) { chat.ui.message("ERROR", error.message); return undefined; }
    finally {
      chat.submitting = false;
      chat.lastActivity = now();
      // Run reports that arrived while the chat worked.
      deliverRunReports(chat);
      nameConversation(chat);
      persistList();
      emitStatus();
      onSessionsChanged();
    }
  }

  // Runs a slash command for the main process (save, resume, delete, model).
  // housekeeping: a button that does not act on the chat's task (Save,
  // deleting a conversation in History), so a task paused on a usage limit
  // still continues by itself.
  async function command(chatId, text, { housekeeping = false } = {}) {
    await whenStarted(chatId);
    const chat = get(chatId);
    if (chat.background) throw new Error(BACKGROUND_BUSY);
    if (!configured || !chat.agent.ready) throw new Error("Finish setup first.");
    if (isWorking(chat) || chat.ui.prompting) throw new Error("Finish or stop the current task in this chat first.");
    return run(chat, () => chat.agent.submit(text, housekeeping ? { housekeeping: true } : {}));
  }

  // A follow-up for the chat's running task (/update), alongside the run.
  // The agent decides whether a task is running: one that continued by
  // itself after a usage-limit pause (src/agent/quota-pause.js) was not
  // started through run(), so `submitting` is false while it works.
  function updateTask(chatId, taskId, text) {
    const chat = get(chatId);
    if (!chat.agent.busy) throw new Error("No in-flight task update is available.");
    return chat.agent.submit(`/update ${taskId} ${text}`);
  }

  // A side question (/btw): answered beside the conversation, whether or not
  // the chat is working. It changes neither the chat's status nor its task.
  function sideQuestion(chatId, question) {
    const chat = get(chatId);
    if (chat.background) throw new Error(BACKGROUND_BUSY);
    if (!configured || !chat.agent.ready || chat.starting) throw new Error("This chat is still starting.");
    chat.agent.submit(`/btw ${question}`).catch((error) => chat.ui.message("ERROR", error.message));
    return true;
  }

  // The side answer's panel was closed: stop that question if it still runs.
  function dismissSide(chatId, id) {
    const chat = get(chatId);
    if (!Number.isSafeInteger(id)) throw new Error("Invalid side question.");
    return chat.agent.cancelSideQuestion?.(id) === true;
  }

  function cancel(chatId, source = "Stop button") {
    const chat = get(chatId);
    if (chat.background) {
      background.requestStop(chat.background.pid, chat.id);
      chat.ui.activity("Asked the background task to stop; this chat opens once it has.");
      return true;
    }
    chat.ui.cancelModal();
    chat.agent.cancel(false, source);
    return true;
  }

  // The chat's approval mode: ask, auto or plan (src/agent/modes.js). Allowed
  // while the chat works, so a running task can switch to auto.
  function setMode(chatId, mode) {
    const chat = get(chatId);
    if (!["ask", "auto", "plan"].includes(mode)) throw new Error("Invalid mode.");
    const problem = chat.agent.setApprovalMode(mode);
    if (problem) throw new Error(problem);
    return chat.agent.approvalMode;
  }

  // The folder the chat works in: an existing folder's full path, or null for
  // the default workspace (src/agent/directory.js). The chat must be idle.
  // Returns the folder now in use, or null.
  function setDirectory(chatId, directory) {
    const chat = get(chatId);
    if (directory !== null && typeof directory !== "string") throw new Error("Invalid folder.");
    if (chat.background) throw new Error(BACKGROUND_BUSY);
    if (!configured || !chat.agent.ready || chat.starting) throw new Error("This chat is still starting.");
    if (isWorking(chat) || chat.ui.prompting) throw new Error("Finish or stop the current task in this chat first.");
    const applied = chat.agent.setDirectory(directory);
    chat.savedDirectory = undefined;
    recordChat(applied ? "set_directory" : "clear_directory");
    persistList();
    return applied;
  }

  // Foreground Cua control for the whole app (every chat's meta follows).
  function setForeground(allowed) {
    if (typeof allowed !== "boolean") throw new Error("Invalid foreground setting.");
    return applyForeground(allowed);
  }

  // Ends the chat's elevated (Administrator) session, if it has one.
  async function closeAdmin(chatId) {
    const chat = get(chatId);
    const result = await chat.agent.closeAdminSession?.();
    return result?.closed === true;
  }

  function answer(chatId, requestId, value) {
    const chat = get(chatId);
    if (!Number.isSafeInteger(requestId) || (value !== null && (typeof value !== "string" || value.length > 100_000))) return false;
    const answered = chat.ui.answer(requestId, value);
    emitStatus();
    return answered;
  }

  // The secure credential prompt's answer. Only this chat's pending
  // 'credential' prompt accepts it; the value stays in the main process.
  function answerCredential(chatId, requestId, value) {
    const chat = get(chatId);
    if (!Number.isSafeInteger(requestId)) return false;
    const answered = chat.ui.answerCredential?.(requestId, value) ?? false;
    emitStatus();
    return answered;
  }

  // Stops the chat's work (bounded), keeps its conversation findable in the
  // saved sessions, and closes it. The window always shows a chat, so only
  // closing the very last one opens a new, empty chat.
  function close(chatId, { timeoutMs = 5000 } = {}) {
    const chat = get(chatId);
    if (chat.background) throw new Error(BACKGROUND_BUSY);
    // Marked before any work: agent.quit() closes the UI synchronously, and
    // that must not read as /exit.
    chat.closing = true;
    // The next chat is chosen now: stopping a working chat can take seconds,
    // and until then the window would fall back to the oldest chat.
    if (activeChatId === chat.id) {
      const next = nextActiveChat(chat, { includeSettled: true });
      if (next) { activeChatId = next; chats.get(next).unseen = false; startWhenNeeded(chats.get(next)); }
    }
    chat.closing = (async () => {
      await null;
      if (isWorking(chat) || chat.ui.prompting) {
        chat.ui.cancelModal();
        chat.agent.cancel(false, "Chat closed");
        await waitUntil(() => !chat.agent.busy, timeoutMs);
      }
      // A chat not started since launch holds its conversation in the
      // session it was to reopen; nothing needs saving.
      const sessionId = chat.agent.ready && !chat.agent.busy ? chat.agent.persistConversation?.() ?? null
        : !chat.startPromise ? chat.restoreSessionId ?? null : null;
      await bounded(chat.agent.quit(), timeoutMs);
      chats.delete(chat.id);
      recordChat("close");
      if (activeChatId === chat.id) {
        activeChatId = nextActiveChat(chat, { includeSettled: true });
        if (!activeChatId) activeChatId = create({ activate: true }).id;
        else startWhenNeeded(chats.get(activeChatId));
      }
      persistList();
      emitStatus();
      onSessionsChanged();
      return { closed: true, sessionId, activeChatId };
    })();
    emitStatus();
    return chat.closing;
  }

  // The open chat already showing a saved session (its recovery record or
  // the same conversation), if any. saved: the loaded session.
  // A chat not opened yet matches by the session it will reopen.
  function chatWithSession(sessionId, saved) {
    return [...chats.values()].find((chat) => {
      if (chat.closing) return false;
      if (!chat.agent.conversation.length) {
        return Boolean(chat.restoreSessionId) && (chat.restoreSessionId === sessionId ||
          (Boolean(saved?.conversationId) && restoringConversationId(chat) === saved.conversationId));
      }
      return chat.agent.recoveryId === sessionId || (saved?.conversationId && chat.agent.conversationId === saved.conversationId);
    }) ?? null;
  }

  // The conversation id of the session a chat will reopen, from the session
  // listing (src/sessions.js savedSessionInfo); remembered per session id.
  function restoringConversationId(chat) {
    if (chat.restoringConversation?.id !== chat.restoreSessionId) {
      chat.restoringConversation = { id: chat.restoreSessionId, conversationId: savedSessionInfo(chat.restoreSessionId)?.conversationId ?? null };
    }
    return chat.restoringConversation.conversationId;
  }

  // Opens a saved conversation in a new chat, or focuses the chat that
  // already has it open.
  async function openSession(sessionId, { here = false } = {}) {
    if (typeof sessionId !== "string" || !SESSION_ID_PATTERN.test(sessionId)) throw new Error("Invalid session ID.");
    if (typeof here !== "boolean") throw new Error("Invalid resume option.");
    if (!configured) throw new Error("Finish setup first.");
    const saved = loadSession(sessionId);
    const open = chatWithSession(sessionId, saved);
    if (open) { activate(open.id); return summary(open); }
    const foreign = !saved.workspace || !sameFile(saved.workspace, process.cwd());
    if (!here && foreign) {
      throw new Error("This session belongs to a different workspace. Choose Resume here to continue it in the current workspace.");
    }
    // A conversation with a bot opens in that bot's chat.
    if (!foreign && sessionBot(saved)) return openBot(saved.botChat, { sessionId });
    const chat = createChat();
    try {
      await ensureStarted(chat);
      await run(chat, () => chat.agent.submit(`/resume ${sessionId}${here ? " --here" : ""}`));
      if (!chat.agent.conversation.length) throw new Error("The session was not resumed.");
    } catch (error) {
      await close(chat.id).catch(() => {});
      throw error;
    }
    activeChatId = chat.id;
    persistList();
    emitStatus();
    return summary(chat);
  }

  // --- Bot chats --------------------------------------------------------------
  // Each bot has one chat: the conversation the user has with that bot. Its
  // agent is bound to the bot, and closing it keeps the conversation for the
  // next time the bot is opened.

  // The existing bot a saved session was a conversation with, or null.
  function sessionBot(saved) {
    return typeof saved?.botChat === "string" && BOT_ID_PATTERN.test(saved.botChat) ? bots?.find(saved.botChat) ?? null : null;
  }

  // Shows the chat with a bot: the open one, else a new chat bound to the bot
  // that restores its last conversation (or sessionId, when given).
  function openBot(botId, { sessionId = null } = {}) {
    if (typeof botId !== "string" || !BOT_ID_PATTERN.test(botId)) throw new Error("Invalid bot.");
    if (!configured) throw new Error("Finish setup first.");
    const bot = bots?.find(botId);
    if (!bot) throw new Error("That bot no longer exists.");
    let chat = botChat(botId);
    if (!chat) chat = createChat({ botId, customTitle: true, restoreSessionId: sessionId ?? bots.session?.(botId) ?? null });
    // A bot's chat restored at launch starts when it is opened; its owed run
    // reports are placed once it has (ensureStarted).
    startWhenNeeded(chat);
    chat.title = String(bot.name).slice(0, MAX_TITLE_CHARS);
    activeChatId = chat.id;
    chat.unseen = false;
    deliverRunReports(chat);
    persistList();
    emitStatus();
    return summary(chat);
  }

  // Closes a bot's chat, if it is open (the bot is being deleted).
  function closeBot(botId) {
    const chat = botChat(botId);
    return chat ? close(chat.id) : Promise.resolve(null);
  }

  // Chats whose bot was deleted become ordinary chats with their conversation.
  function forgetMissingBots() {
    const orphaned = [...chats.values()].filter((chat) => chat.botId && !chat.closing && !bots?.find(chat.botId));
    for (const chat of orphaned) bindBot(chat, null);
    if (orphaned.length) { persistList(); emitStatus(true); }
    return orphaned.length;
  }

  // --- Run reports ------------------------------------------------------------
  // The report of every unattended run of a bot is placed in the chat with
  // that bot, as part of its conversation (agent.postMessage), so it is still
  // there after the chat closes or EDITH restarts. src/bots.js records which
  // runs the chat was given; a run that ends while the chat is closed is
  // reported when the chat next opens.

  const idleBotChat = (chat) => Boolean(chat?.botId) && !quitting && !chat.closing && !chat.background && !chat.starting &&
    // A conversation that could not be restored yet is not replaced by a report.
    !chat.restoreSessionId && Boolean(chat.agent?.ready) && !isWorking(chat) && !chat.ui.prompting;

  function postRunReport(chat, run) {
    try { return chat.agent.postMessage?.({ label: RUN_REPORT_ROLE, ...bots.post(run) }) === true; }
    catch { return false; }
  }

  // Places the reports the bot's chat is owed, oldest first: the runs it was
  // not given yet, then runs that ended without a run record. Does nothing
  // while the chat is busy or starting; every later call tries again.
  // Returns how many reports were placed.
  function deliverRunReports(chat) {
    if (!idleBotChat(chat) || typeof bots?.post !== "function") return 0;
    let owed = null;
    try { owed = bots.reports?.(chat.botId) ?? null; } catch { /* the next call tries again */ }
    const recorded = (owed?.runs ?? []).filter((run) => !chat.reportedRuns.has(run.started));
    const runs = [...recorded, ...chat.unrecordedRuns];
    if (!runs.length) return 0;
    if (recorded.length && owed.earlier > 0) {
      chat.ui.message("SYSTEM", `${owed.earlier} earlier ${owed.earlier === 1 ? "run is" : "runs are"} not shown here. Their reports are under Notebook and settings.`);
    }
    let placed = 0, outcome = null;
    for (const run of runs) {
      if (!postRunReport(chat, run)) break;
      placed++;
      outcome = String(run.outcome ?? "");
      if (!run.started) { chat.unrecordedRuns.shift(); continue; }
      // Remembered here as well: a failed write must not repeat the report.
      chat.reportedRuns.add(run.started);
      try { bots.reported?.(chat.botId, run.started); } catch { /* reportedRuns covers this chat */ }
    }
    if (!placed) return 0;
    chat.lastOutcome = GOOD_RUN_OUTCOMES.has(outcome) ? null : NEEDS_ATTENTION;
    chat.unseen = chat.id !== activeChatId;
    chat.lastActivity = now();
    persistList();
    emitStatus();
    return placed;
  }

  // Every open bot chat that is idle is given the reports it is owed (a run
  // another EDITH process finished raises no event here).
  function deliverBotReports() {
    let placed = 0;
    for (const chat of [...chats.values()]) placed += deliverRunReports(chat);
    return placed;
  }

  // An unattended run of a bot ended. recorded: it left a run record; a run
  // that crashed or timed out leaves none, so its outcome is kept for the
  // open chat. Returns whether the bot's chat is open: its report is placed
  // there now, or as soon as the chat is idle. With the chat closed, the
  // report waits for the chat to open.
  function botRunFinished(botId, { outcome, report, recorded = true } = {}) {
    const chat = botChat(botId);
    if (!chat) return false;
    if (!recorded) chat.unrecordedRuns = [...chat.unrecordedRuns, { outcome, report }].slice(-MAX_UNRECORDED_RUNS);
    deliverRunReports(chat);
    return true;
  }

  function anyWorking() {
    return [...chats.values()].some((chat) => isWorking(chat) || chat.ui.prompting);
  }

  // A task that goes on without its window: a request in flight, or input
  // just sent that has not started one yet. A chat that only waits on a
  // prompt (a /settings or /model picker, the AGENTS.md editor, first-run
  // setup) has none: nobody could answer it, and it has nothing to finish.
  const hasTask = (chat) => Boolean(chat.agent?.busy || (chat.submitting && !chat.ui.prompting));

  // Whether closing the window now leaves work to finish in the background.
  function anyTaskRunning() {
    return [...chats.values()].some((chat) => !chat.background && !chat.closing && hasTask(chat));
  }

  // The chats anyTaskRunning counts, for the question asked on close:
  // [{ id, title, waiting }], waiting when the task waits on the user.
  function runningTasks() {
    return [...chats.values()].filter((chat) => !chat.background && !chat.closing && hasTask(chat))
      .map((chat) => ({ id: chat.id, title: titleOf(chat), waiting: Boolean(chat.ui.prompting) }));
  }

  // Global settings (model, provider, endpoint, tool mode) change only while
  // no chat is working; they then apply to every chat.
  function assertNoneWorking() {
    if (anyWorking()) throw new Error("Finish or stop the tasks in every chat first.");
  }

  // The chat that applies a global settings change: the active chat when it
  // has started, else any started chat, else the active chat (first-run
  // setup), else null before the renderer is ready.
  function settingsChat() {
    const active = chats.get(activeChatId);
    if (active?.agent.ready) return active;
    return [...chats.values()].find((chat) => chat.agent.ready) ?? active ?? null;
  }

  function afterSettingsChange() {
    syncSettings(null);
    readMaxWorking();
    emitStatus(true);
  }

  // Before agents quit: with recovery off nothing was written while a chat
  // worked, so each idle conversation is saved now and the list written next
  // names a session that exists. With recovery on, its record is current.
  function keepIdleConversations() {
    for (const chat of chats.values()) {
      if (chat.closing || chat.background || !chat.agent?.ready) continue;
      try { chat.agent.persistConversation?.({ unsavedOnly: true }); } catch { /* quitting goes on */ }
    }
  }

  // Quits every chat within the time limit, then shuts the Cua session down.
  async function quitAll({ timeoutMs = 15_000 } = {}) {
    keepIdleConversations();
    persistList();
    quitting = true;
    const deadline = Date.now() + timeoutMs;
    await bounded(Promise.all([...chats.values()].map((chat) => chat.agent.quit())), timeoutMs);
    await bounded(shutdownComputer(), Math.max(0, deadline - Date.now()));
  }

  // --- Background work ------------------------------------------------------
  // After the window closes (or EDITH restarts into an update), chats that
  // have a task (hasTask) keep going in this process; the others quit at
  // once. Each finished chat is saved, released (its recovery record can then
  // be resumed elsewhere) and reported to the registry; a newer window opens it.

  const working = (chat) => isWorking(chat) || chat.ui.prompting;

  // Ends a background task that cannot go on: it needs an answer, or a
  // window asked to stop it.
  function stopInBackground(chat, reason) {
    const entry = draining?.entries.get(chat.id);
    if (!entry || entry.done) return;
    // A reason is what the next window tells the user about a task that was
    // cut short. A command that only asked something (no request in flight)
    // ends with its prompt and leaves nothing to tell.
    if (chat.agent.busy) entry.reason ??= reason;
    chat.ui.cancelModal();
    chat.agent.cancel(false, reason === "needs_answer" ? "EDITH closed (needs an answer)" : "another window");
  }

  async function finishInBackground(chat) {
    const entry = draining.entries.get(chat.id);
    if (entry.finishing) return;
    entry.finishing = true;
    // A chat without a conversation has no session: the recovery id recorded
    // when the window closed was never written.
    if (!chat.agent.conversation.length) entry.sessionId = null;
    else {
      try { entry.sessionId = chat.agent.persistConversation?.() ?? entry.sessionId; } catch { /* the last checkpoint stands */ }
    }
    await bounded(chat.agent.quit(), 5000);
    entry.done = true;
    publishDrain();
    reportRun({ type: "finished", chatId: chat.id, title: titleOf(chat), outcome: chat.lastOutcome, background: true, reason: entry.reason });
  }

  // Also the heartbeat: every write gives the record a new `beat`, which is
  // how a window tells this process from another one that got its PID.
  function publishDrain() {
    draining.publishedAt = now();
    try { background?.publish([...draining.entries.values()].map(({ id, sessionId, done, reason }) => ({ id, sessionId, done, reason }))); }
    catch { /* the next window then restores the last saved list */ }
  }

  async function checkDrain() {
    for (const id of background?.stopRequests() ?? []) {
      const chat = chats.get(id);
      if (chat) stopInBackground(chat, "stopped");
    }
    for (const entry of draining.entries.values()) {
      const chat = chats.get(entry.id);
      if (!entry.done && !entry.finishing && chat && !working(chat)) finishInBackground(chat).catch(() => {});
    }
    if (!draining.finished && now() - draining.publishedAt >= draining.heartbeatMs) publishDrain();
    if (draining.finished || [...draining.entries.values()].some((entry) => !entry.done)) return;
    draining.finished = true;
    clearInterval(draining.timer);
    recordChat("background_done");
    await bounded(shutdownComputer(), 5000);
    draining.onDone();
  }

  // Keeps chats with a task running without a window. onDone runs once every
  // one has finished (at once when there is none). Returns how many continue.
  function drain({ onDone = () => {}, pollMs = 1000, heartbeatMs = HEARTBEAT_MS } = {}) {
    if (draining) return draining.entries.size;
    keepIdleConversations();
    persistList();
    quitting = true;
    clearInterval(watchTimer);
    draining = { entries: new Map(), onDone, timer: null, finished: false, heartbeatMs, publishedAt: 0 };
    for (const chat of chats.values()) {
      if (!chat.background && !chat.closing && hasTask(chat)) {
        draining.entries.set(chat.id, { id: chat.id, sessionId: chat.agent.recoveryId ?? null, done: false, reason: null, finishing: false });
      } else bounded(chat.agent.quit(), 5000);
    }
    recordChat("background_start");
    publishDrain();
    for (const chat of chats.values()) if (draining.entries.has(chat.id) && chat.ui.prompting) stopInBackground(chat, "needs_answer");
    draining.timer = setInterval(() => { checkDrain().catch(() => {}); }, pollMs);
    checkDrain().catch(() => {});
    return draining.entries.size;
  }

  function sessionLoads(id) {
    try { loadSession(id); return true; } catch { return false; }
  }

  // The session a chat reopens from once its task ended in another process:
  // the one that process saved last when it can be read, else the open-chat
  // list's. They differ with recovery off: the list was written when the
  // window closed, the conversation was saved when the task ended.
  function handoffSession(handoff, listed) {
    if (handoff?.sessionId && handoff.sessionId !== listed && sessionLoads(handoff.sessionId)) return handoff.sessionId;
    return listed ?? handoff?.sessionId ?? null;
  }

  // What a finished (or ended) background task leaves for the next start.
  function noteHandoff(chat, handoff) {
    chat.backgroundNote = handoff.reason && BACKGROUND_NOTES[handoff.reason] ? handoff.reason : !handoff.done ? "exited" : null;
    chat.unseen = chat.id !== activeChatId;
    chat.lastOutcome = chat.backgroundNote && chat.backgroundNote !== "stopped" ? NEEDS_ATTENTION : null;
  }

  // This window: open each chat another process finished.
  function checkBackground() {
    const records = background.others();
    for (const chat of chats.values()) {
      if (!chat.background || chat.closing) continue;
      const record = records.find((item) => item.pid === chat.background.pid);
      const entry = record?.chats.find((item) => item.id === chat.id);
      if (record?.alive && entry && !entry.done) continue;
      chat.background = null;
      if (record?.alive) consumed.add(record.pid);
      chat.restoreSessionId = handoffSession(entry, chat.restoreSessionId);
      noteHandoff(chat, entry ? { ...entry, done: entry.done } : { done: false });
      chat.lastActivity = now();
      if (chat.agent.ready) run(chat, () => restoreConversation(chat));
      else if (configured) ensureStarted(chat).catch(() => {});
      persistList();
    }
    for (const pid of consumed) {
      const record = records.find((item) => item.pid === pid);
      const waiting = [...chats.values()].some((chat) => chat.background?.pid === pid);
      if (!record || (!record.alive && !waiting)) { if (record) background.remove(pid); consumed.delete(pid); }
    }
    for (const record of records) {
      const waiting = [...chats.values()].some((chat) => chat.background?.pid === record.pid);
      if (!record.alive && !waiting) background.remove(record.pid);
    }
    emitStatus();
    if (!watching()) { clearInterval(watchTimer); watchTimer = null; }
  }

  const watching = () => consumed.size > 0 || [...chats.values()].some((chat) => chat.background);

  function watchBackground() {
    if (watchTimer || !background || !watching()) return;
    watchTimer = setInterval(() => { try { checkBackground(); } catch { /* next poll */ } }, backgroundPollMs);
    watchTimer.unref?.();
  }

  function debugState() {
    return { max_working: maxWorking(), chats: [...chats.values()].map((chat) => ({ status: statusOf(chat), ...chat.agent.debugState?.() })) };
  }

  return {
    get activeChatId() { return activeChatId; },
    get configured() { return configured; },
    get(chatId) { return get(chatId); },
    list, start, create, snapshot, whenStarted, activate, markSeen, rename, keep, submit, settle, clearSettled, setModel, command, updateTask, sideQuestion, dismissSide, cancel, answer, answerCredential, close, closeAdmin, setMode, setDirectory, setForeground,
    openSession, chatWithSession, openBot, closeBot, forgetMissingBots, botRunFinished, deliverBotReports, sessionBot, anyWorking, anyTaskRunning, assertNoneWorking, settingsChat, afterSettingsChange, quitAll, debugState, emitStatus,
    workingCount, drain, runningTasks,
    get draining() { return Boolean(draining); },
  };
}
