// Concurrent desktop chats. Each chat owns one agent (its own conversation,
// recovery record, cancellation, usage and approvals) and one UI bridge whose
// events reach the renderer tagged with the chat's id and a per-chat sequence
// number. Independent of Electron so it can be tested with mock agents.
// The IPC protocol built on this is described in PROTOCOL.md.
import { randomBytes } from "node:crypto";
import { createDesktopUI } from "./ui.js";
import { loadSession as loadSavedSession, sessionTitle, savedSessionInfo, updateSavedConversation, sessionExists, deleteSession as deleteSavedSession } from "../sessions.js";
import { sameFile } from "../paths.js";
import { clearFileChanges } from "../file-undo.js";
import { recordDiagnostic } from "../diagnostics.js";
import { parseSetting } from "../settings-registry.js";
import { CHAT_ID_PATTERN, SESSION_ID_PATTERN, BOT_ID_PATTERN } from "./ids.js";
import { createReplayBuffer, REPLAY_LIMITS } from "./chats/replay-buffer.js";
import { createChatListStore, validSelection, MAX_OPEN_CHATS, MAX_SAVED_CHATS, MAX_TITLE_CHARS, NEW_CHAT_TITLE } from "./chats/chat-list-store.js";
import { createBotReports } from "./chats/bot-reports.js";
import { createBackgroundHandoff, BACKGROUND_NOTES } from "./chats/background-handoff.js";
import { createModelDone } from "./chats/model-done.js";
import { bounded } from "./chats/shared.js";
import { isFailure } from "../outcomes.js";
import { discardStagedAttachments, MAX_ATTACHMENTS, stageAttachmentsFromPaths } from "../attachments.js";
import { acceptsAttachments, MAX_TASK_TEXT_CHARS, parseInput, parseResume, TASK_BUSY } from "../message-input.js";
import { combineFollowUps } from "./task-update.js";

// The pieces that live in ./chats/ are exported from here too.
export { CHAT_ID_PATTERN, createReplayBuffer, createChatListStore, validSelection };
const BOT_CHAT_SETTLE = "This conversation stays with its bot. Switch bots to return to it later.";
const BOT_CHAT_DELETE = "This conversation stays with its bot. Open the bot settings to remove it.";
const DAY_MS = 24 * 60 * 60 * 1000;
export const BACKGROUND_PHASE = "Finishing in the background";
const STARTING = "This bot is still starting.";
const BACKGROUND_BUSY = "The bot is finishing its task in the background. Wait for it to finish or choose Stop.";
// The most hand-back notes an idle chat keeps for the user's next message,
// and the longest one (MAX_HAND_BACK_NOTE_CHARS of src/desktop/browser-view.js,
// which this module does not import: it stays independent of Electron).
const MAX_HELD_NOTES = 5;
export const MAX_HELD_NOTE_CHARS = 500;

// MAX_WORKING_CHATS as the settings registry reads it: the default when
// missing or invalid, at most HARD_MAX_WORKING.
export function normalizeMaxWorking(value) {
  return parseSetting("MAX_WORKING_CHATS", value);
}

function newChatId() {
  return `chat-${randomBytes(6).toString("hex")}`;
}

function cleanTitle(value) {
  if (typeof value !== "string") throw new Error("Enter a title.");
  const title = value.replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim();
  if (!title || title.length > MAX_TITLE_CHARS) throw new Error(`Enter a title of 1 to ${MAX_TITLE_CHARS} characters.`);
  return title;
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
//   onExitRequest()                /exit in any chat: close the app, or ask first;
//                                  the chat stays as it is until quitAll or drain
//   onStatus(summary)              after every chats:status event
//   onRun(event)                   a chat's task started or ended (src/desktop/attention.js):
//                                  { type: "start", chatId } or { type: "finished", chatId,
//                                  title, outcome, background, reason }; titles and
//                                  outcomes only, never conversation text
//   background                     src/desktop/background.js registry: chats
//                                  that keep working after the window closes
//   backgroundPollMs               how often background records are read
//   bots                           the user's bots (src/bots.js, src/desktop/bots-data.js):
//                                  ids() -> Set of bot ids, null while the schedule cannot be read
//                                  find(id) -> { id, name } | null
//                                  defaultFolder(id) -> the bot's working folder | null
//                                  session(id) -> the session id of the bot chat's last conversation | null
//                                  reports(id) -> { runs, earlier }: run reports the bot's chat is owed
//                                  post(run) -> { note, text }: a report as it is placed in the chat
//                                  reported(id, started): the chat was given that run's report
//   onChatEnd(chatId, { closed })  a chat was made Done (settled) or closed: what it
//                                  kept open for itself (its browser tabs) closes
//   resetBrowser(chatId)           a bot changed browser settings or its download folder
//   modelDone()                    whether Orion may mark finished chats Done
//                                  (Settings, Behavior; ./chats/model-done.js)
//   onScreen()                     whether the window is in front of the user
//   browserWaiting()               ids of the chats whose browser waits on the user
//                                  (a hand-off, a page dialog, a certificate, or
//                                  a tab the user has taken over)
//   loadSession(id)                reads a saved session (src/sessions.js loadSession)
//   conversations                  saved conversations, grouped as History groups them
//                                  ({ id, ids }): history() those History lists
//
// Only the shown chat starts at launch. Every other chat shows its saved
// title and starts (agent.start(), then /resume of its conversation) when it
// is first shown, sent to, opened as a bot's chat or handed a task another
// process finished. Until then its summary says ready: false.
export function createChatManager(options) {
  const {
    createAgent, send, createUI = createDesktopUI, store = null, agentDependencies = {},
    onExitRequest = () => {},
    onStatus = () => {}, onRun = () => {}, replayLimits = REPLAY_LIMITS, now = Date.now, defaultSelection = () => null,
    background = null, backgroundPollMs = 1500, bots = null, loadSession = loadSavedSession, conversations = { history: () => [] },
    onChatEnd = () => {}, resetBrowser = () => {}, modelDone = () => true, onScreen = () => true, browserWaiting = () => [],
  } = options;
  const chats = new Map();
  let activeChatId = null, configured = false, quitting = false, restored = false, lastStatusKey = "";
  // The chat the window showed at the last status: when another is shown,
  // the user has left it (Done by Orion, ./chats/model-done.js).
  let shownChatId = null;
  // Restoring a saved session takes time. A later selection, even of the
  // current bot, should win while that work finishes in the background.
  let openingToShow = null;
  // Whether the window shows the chat rather than a page over it (setInView).
  let chatInView = true;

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
  // A chat ended: its listeners must not break the settle or close.
  const endChat = (chat, closed) => { try { onChatEnd(chat.id, { closed }); } catch { /* best effort */ } };

  function get(chatId) {
    if (typeof chatId !== "string" || !CHAT_ID_PATTERN.test(chatId)) throw new Error("Invalid chat.");
    const chat = chats.get(chatId);
    if (!chat || chat.closing) throw new Error("That conversation is closed.");
    return chat;
  }

  function statusOf(chat) {
    if (chat.background) return "working";
    if (chat.ui.prompting) return "awaiting_approval";
    if (isWorking(chat) || chat.starting) return "working";
    if (chat.startError) return "error";
    // Any outcome that failed or did not end properly (src/outcomes.js).
    if (chat.unseen) return chat.lastOutcome && isFailure(chat.lastOutcome) ? "error" : "done";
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
      ...(chat.ui.prompting && { promptSince: chat.promptSince }),
      // A chat not opened yet (only the shown chat starts at launch) is not
      // ready; it names the session it will reopen, and starts when shown.
      sessionId: chat.agent?.conversation.length ? chat.agent.recoveryId : chat.restoreSessionId ?? null, ready: Boolean(chat.agent?.ready),
      // Also matches a manual save when the current recovery record was never written.
      conversationId: chat.agent?.conversation.length ? chat.agent.conversationId : null,
      // Pin; a chat not opened yet says what its saved conversation says.
      kept: chat.agent?.conversation.length ? Boolean(chat.agent.kept)
        : Boolean(chat.restoreSessionId && savedSessionInfo(chat.restoreSessionId)?.kept === true),
      // settled is Done; settledAuto: it became Done by itself (autoDone);
      // settledByModel: Orion marked it Done (./chats/model-done.js).
      admin: chat.admin === true, settled: chat.settled, settledAt: chat.settledAt, settledAuto: chat.settledAuto === true,
      settledByModel: chat.settledByModel === true,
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
    noteShownChat();
    const view = list();
    const key = JSON.stringify(view.chats.map(({ lastActivity, ...rest }) => rest)) + view.activeChatId + view.maxWorking;
    if (!force && key === lastStatusKey) return view;
    lastStatusKey = key;
    send({ type: "chats:status", ...view });
    onStatus(view);
    return view;
  }

  // A reopened bot may be listed before /resume has loaded its folder.
  // A choice from the open list wins, including an explicit clear (null).
  function directoryOf(chat) {
    if (chat.savedDirectory !== undefined) return chat.savedDirectory;
    if (chat.restoreSessionId && !chat.agent?.conversation.length) return savedSessionInfo(chat.restoreSessionId)?.directory ?? null;
    return chat.agent?.directory ?? null;
  }

  // The saved session a chat reopens from after a restart: the one its agent
  // names (its most recent successful save or checkpoint), or for a
  // chat not opened yet the one it is still to restore. A chat whose first
  // task has just started already has its recovery record's name.
  function reopenSessionOf(chat) {
    if (!chat.agent?.conversation.length && !chat.agent?.busy) return chat.restoreSessionId ?? null;
    return chat.agent.reopenSessionId ?? chat.agent.recoveryId;
  }

  // Nothing is written until the saved list has been read (restoreList, on
  // the renderer's first `ready`): a window closed before that knows no
  // chats, and saving would replace the user's list with an empty one.
  function persistList() {
    if (!store || quitting || !restored) return false;
    try {
      const entries = [...chats.values()].filter((chat) => !chat.closing).map((chat) => ({
        id: chat.id, title: titleOf(chat), customTitle: chat.customTitle,
        sessionId: reopenSessionOf(chat),
        settled: chat.settled, settledAt: chat.settledAt, ...(chat.settledAuto ? { settledAuto: true } : {}),
        // Fields 6.4 ignores (#826): it lists the chat as Done (Settled).
        ...(chat.settledByModel ? { settledByModel: true } : {}),
        // The sidebar orders chats by the first and shows the age of the second.
        createdAt: chat.createdAt, lastActivity: chat.lastActivity,
        selection: chat.agent?.selection ?? chat.pendingSelection ?? null,
        ...(chat.botId ? { botId: chat.botId } : {}),
        directory: directoryOf(chat) ?? undefined,
      }));
      store.save({ activeChatId, chats: entries });
      for (const entry of entries) {
        if (!entry.botId) continue;
        const chat = chats.get(entry.id);
        chat.listedSessionId = entry.sessionId;
        if (entry.sessionId) reports.confirmReports(chat);
      }
      return true;
    } catch { return false; } // Chats keep working; handoffs retry before acknowledging.
  }

  // Tracks what the sidebar shows from the chat's own event stream.
  function observe(chat, event) {
    switch (event.type) {
      case "state": chat.phase = event.phase; break;
      case "prompt":
        chat.promptKind = event.kind;
        chat.promptSince = now();
        modelDoneRule.cancel(chat);
        // Nobody can answer once the window is gone.
        if (handoffs.drainingChat(chat.id)) queueMicrotask(() => handoffs.stopInBackground(chat, "needs_answer"));
        break;
      case "dismiss-prompt": if (!chat.ui.prompting) chat.promptKind = null; break;
      case "admin-session": chat.admin = event.active === true; break;
      // A new or resumed conversation: the view drops a queued note, so it is not sent either.
      case "reset": chat.heldNotes = []; return;
      // Saved now, so a chat whose first task is cut short (Orion killed,
      // a power cut) still opens again with what the task did (#774).
      case "run-start": chat.unseen = false; chat.lastOutcome = null; chat.lastActivity = now(); modelDoneRule.cancel(chat); persistList(); reportRun({ type: "start", chatId: chat.id }); break;
      case "finished":
        chat.lastOutcome = event.outcome;
        chat.unseen = chat.id !== activeChatId;
        // A chat finishing without a window cannot be seen: no Done by Orion.
        modelDoneRule.finished(chat, event.done === true && !handoffs.drainingChat(chat.id));
        chat.lastActivity = now();
        persistList();
        // A task finishing without a window is reported once it is saved (finishInBackground).
        if (!handoffs.drainingChat(chat.id)) {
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

  // A Done chat that may be closed to make room: idle, not shown, and not
  // finishing elsewhere. Its conversation stays in History.
  const closable = (chat) => chat.settled && !chat.closing && !chat.opening && !chat.background && chat.id !== activeChatId &&
    !isWorking(chat) && !chat.ui.prompting && !chat.starting;

  // Every specialist has its own slot. Only new general work counts
  // toward the old limit or needs to close the oldest finished item.
  function makeRoom(botId, restoring) {
    const open = [...chats.values()].filter(chat => !chat.closing);
    if (open.length < MAX_SAVED_CHATS && (restoring || botId || open.filter(chat => !chat.botId).length < MAX_OPEN_CHATS)) return;
    const oldest = [...chats.values()].filter(closable).sort((a, b) => (a.settledAt ?? 0) - (b.settledAt ?? 0))[0];
    if (!oldest) throw new Error(`Orion has reached its limit of ${MAX_OPEN_CHATS} open items. Mark one Done first. You can ask Orion to recall it later.`);
    close(oldest.id).catch(() => { /* its conversation is in History already */ });
  }

  function createChat({ id = newChatId(), restoring = false, title = NEW_CHAT_TITLE, customTitle = false, restoreSessionId = null, settled = false, settledAt = null, settledAuto = false, settledByModel = false, selection = null,
    backgroundOwner = null, botId = null, directory, createdAt = null, lastActivity = null } = {}) {
    makeRoom(botId, restoring);
    if (!CHAT_ID_PATTERN.test(id) || chats.has(id)) throw new Error("Invalid chat.");
    const chat = {
      id, title, customTitle, restoreSessionId, settled, settledAt: settled ? settledAt ?? now() : null, settledAuto: settled && settledAuto === true,
      settledByModel: settled && settledByModel === true, doneSignal: null,
      pendingSelection: selection, seq: 0, phase: "Starting", promptKind: null,
      lastOutcome: null, unseen: false, submitting: false, starting: false, startError: null, startPromise: null, admin: false,
      // A chat restored from the open-chat list keeps its times; a list saved
      // before they were kept gives none.
      closing: null, opening: null, createdAt: createdAt ?? now(), lastActivity: lastActivity ?? now(), replay: createReplayBuffer(replayLimits),
      staged: new Map(), agent: null, background: backgroundOwner ? { pid: backgroundOwner } : null, backgroundNote: null, botId: null,
      // A bot's chat: runs that ended without a run record and are still to
      // be reported here, and the runs already reported in this chat.
      unrecordedRuns: [], reportedRuns: new Set(),
      // Notes the user handed back with a browser tab while the chat was
      // idle, sent with their next message (handBackNote). In memory only.
      heldNotes: [], postingNote: false,
      // From the open-chat list (a path or null); undefined once applied.
      savedDirectory: directory,
    };
    // /exit asks the app to close. The chat goes on until that is decided:
    // the close may be cancelled (another chat is working), and the agents
    // quit in quitAll or the drain once it is not.
    const requestExit = () => { if (!chat.closing && !quitting) onExitRequest(); };
    chat.ui = createUI((event) => forward(chat, event), requestExit);
    chat.agent = createAgent(chat.ui, {
      ...agentDependencies, processHooks: false, requestExit,
      // The chat's own id: what the agent keeps per chat (its browser tabs)
      // follows the chat, through /new and /resume.
      chatId: id,
      onReopenSessionChanged: persistList,
      otherWorkActive: () => othersWorking(chat), onSettingsChanged: () => syncSettings(chat),
      // mark_done (src/agent/mark-done.js): never in a bot's chat, nor with
      // the setting off.
      chatDone: { offered: () => !chat.botId && modelDoneOn() },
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
    let found = Boolean(id);
    if (id) {
      try { loadSession(id); }
      catch { found = false; chat.ui.message("SYSTEM", "Orion couldn’t restore the previous messages. You can still send this bot a message."); }
    }
    if (found) {
      await chat.agent.submit(`/resume ${id}`);
    }
    // Another chat can save the open list while /resume is pending. Keep
    // the id until the conversation is available, including on refusal.
    if (!found || chat.agent.conversation.length) chat.restoreSessionId = null;
    if (chat.backgroundNote) { chat.ui.message("SYSTEM", BACKGROUND_NOTES[chat.backgroundNote]); chat.backgroundNote = null; }
    applySavedDirectory(chat);
  }

  // The open-chat list is saved on every change, so its folder is the chat's
  // latest choice: it wins over the one its last checkpoint recorded.
  function applySavedDirectory(chat) {
    const saved = chat.savedDirectory === undefined ? (chat.agent.directory || chat.botFolder) : (chat.savedDirectory ?? chat.botFolder ?? null);
    chat.savedDirectory = undefined;
    if (saved === undefined || saved === (chat.agent.directory ?? null)) return;
    try { chat.agent.setDirectory?.(saved); }
    catch (error) { chat.ui.message("SYSTEM", `The working folder is unavailable (${error.message}). Orion is using the default workspace.`); }
  }

  // Starts a chat's agent once. The first start may run first-time setup
  // (its prompts are this chat's prompts); others wait for configuration.
  function ensureStarted(chat) {
    if (chat.startPromise) return chat.startPromise;
    chat.starting = true; chat.startError = null;
    chat.ui.initialize();
    emitStatus();
    chat.startPromise = (async () => {
      if (chat.botId && bots?.defaultFolder) {
        chat.botFolder = bots.defaultFolder(chat.botId) ?? undefined;
        if (chat.botFolder) chat.agent.setDirectory(chat.botFolder);
      }
      await chat.agent.start();
      if (!chat.agent.ready) throw new Error("Setup incomplete.");
      configured = true;
      const restoring = chat.restoreSessionId && !chat.background;
      await restoreConversation(chat);
      applySelection(chat);
      nameConversation(chat);
      if (restoring && chat.agent.conversation.length) persistList();
      recordChat("start");
    })().catch((error) => {
      chat.startPromise = null;
      chat.startError = error.message;
      throw error;
    }).finally(() => { chat.starting = false; reports.deliverRunReports(chat); emitStatus(); });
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
      catch (error) { if (selection === saved) chat.ui.activity(`The saved model is unavailable (${error.message}). Using the default.`, "warning"); }
    }
  }

  // This chat's provider and model; other chats keep theirs and may keep
  // working.
  function setModel(chatId, selection) {
    const chat = get(chatId);
    const valid = validSelection(selection);
    if (!valid) throw new Error("Choose a provider and model.");
    if (chat.background) throw new Error(BACKGROUND_BUSY);
    if (isWorking(chat) || chat.ui.prompting) throw new Error(TASK_BUSY);
    if (!chat.agent.ready) { chat.pendingSelection = valid; persistList(); emitStatus(true); return summary(chat); }
    chat.agent.useChatModel(valid);
    persistList();
    emitStatus(true);
    return summary(chat);
  }

  // A chat that has not started (or failed to) starts now, once Orion is
  // configured: the first chat's start runs first-time setup.
  function startWhenNeeded(chat) {
    if (chat.startPromise) return chat.startPromise.catch(() => {});
    if (!configured || chat.closing) return Promise.resolve();
    return ensureStarted(chat).catch(() => {});
  }

  // A schedule being repaired is not evidence that a specialist went
  // away. Keep its binding and sign-ins separate until we can tell.
  function knownBots() {
    const ids = bots?.ids?.();
    return id => ids === null || (ids?.has(id) ?? Boolean(bots?.find(id)));
  }

  function restoreList() {
    if (restored) return;
    restored = true;
    const saved = store?.load();
    const exists = knownBots();
    // Chats a closed window's process finished, or is still finishing.
    const records = background?.others() ?? [];
    const finishing = new Map(records.flatMap((record) => record.chats.map((entry) => [entry.id, { ...entry, pid: record.pid, alive: record.alive }])));
    for (const entry of saved?.chats ?? []) {
      const handoff = finishing.get(entry.id);
      const ended = handoff && !(handoff.alive && !handoff.done);
      if (handoff?.alive) handoffs.consume(handoff.pid);
      try {
        // The saved list's id is the chat's recovery record, which a task
        // keeps; the record's id covers a chat saved without one, and a task
        // that ended names the session it was saved as (handoffSession).
        const chat = createChat({ id: entry.id, restoring: true, title: entry.title, customTitle: entry.customTitle,
          restoreSessionId: ended ? handoffs.handoffSession(handoff, entry.sessionId) : entry.sessionId ?? handoff?.sessionId ?? null,
          settled: entry.settled, settledAt: entry.settledAt, settledAuto: entry.settledAuto, settledByModel: entry.settledByModel, selection: entry.selection, backgroundOwner: handoff?.alive && !handoff.done ? handoff.pid : null,
          directory: entry.directory, createdAt: entry.createdAt, lastActivity: entry.lastActivity,
          // A bot deleted since leaves an ordinary chat with its conversation.
          botId: entry.botId && exists(entry.botId) ? entry.botId : null });
        if (chat.botId) chat.listedSessionId = entry.sessionId;
        // What the task left arrives in the chat now, as it does in a window
        // that was open when the task ended (checkBackground).
        if (handoff && !chat.background) { handoffs.noteHandoff(chat, handoff); chat.lastActivity = now(); }
      } catch { /* Skip an entry that cannot be restored. */ }
    }
    activeChatId = chats.has(saved?.activeChatId) ? saved.activeChatId : chats.keys().next().value ?? null;
    // A missing bot folder is local to that bot. Start Orion normally
    // without mistaking it for a failed provider setup or changing the bot.
    const active = chats.get(activeChatId);
    if (active?.botId) {
      try { bots.defaultFolder?.(active.botId); }
      catch (error) {
        active.startError = error.message;
        activeChatId = [...chats.values()].find(chat => !chat.botId && !chat.settled)?.id ?? null;
      }
    }
    if (!activeChatId) activeChatId = createChat().id;
    // The handoffs above were noted before the active chat was known. The
    // window opens on that chat, so what it finished is not unseen.
    chats.get(activeChatId).unseen = false;
    handoffs.commitHandoffs(records);
    handoffs.watchBackground();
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
    if (activate) showChat(chat);
    else startWhenNeeded(chat);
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
    showChat(chat);
    persistList();
    emitStatus();
    return snapshot(chat.id);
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
    return summary(chat);
  }

  // Keep: History's budget never removes the chat's conversation. The chat
  // must have started and hold a conversation. Returns the summary.
  function keep(chatId, kept) {
    const chat = get(chatId);
    if (typeof kept !== "boolean") throw new Error("Invalid keep request.");
    if (chat.background) throw new Error(BACKGROUND_BUSY);
    if (!chat.agent.ready || !chat.agent.conversation.length) throw new Error("There’s no conversation to keep yet.");
    chat.agent.updateConversation({ kept });
    persistList();
    emitStatus(true);
    return summary(chat);
  }

  function assertCanSubmit(chat) {
    if (chat.background) throw new Error(BACKGROUND_BUSY);
    if (!configured || !chat.agent.ready) throw new Error(chat.startError && configured ? `The bot could not start. ${chat.startError}` : "Finish setup before sending a message.");
    if (chat.starting) throw new Error("The bot is still opening this conversation.");
    if (chat.botId && bots?.defaultFolder && bots.defaultFolder(chat.botId) !== (chat.botFolder ?? null)) {
      throw new Error("This bot’s computer changed. Restart Orion before sending a message.");
    }
    if (isWorking(chat) || chat.ui.prompting) throw new Error(TASK_BUSY);
    const limit = readMaxWorking();
    if (workingCount() >= limit) {
      recordChat("limit_reached");
      throw new Error(`${limit === 1 ? "One task is" : `${limit} tasks are`} already running. Finish or stop a task, or change Concurrent tasks in Settings, Behavior.`);
    }
  }

  // Resolves once a chat that is still starting has started and restored its
  // conversation (or failed), so a message typed into a brand-new chat is not
  // refused. The agent is ready before its conversation is restored, so a
  // chat still starting is waited for too. A chat not opened since launch
  // starts here.
  function whenStarted(chatId) {
    const chat = get(chatId);
    return configured && (!chat.agent.ready || chat.starting) ? startWhenNeeded(chat) : Promise.resolve();
  }

  // A native picker can outlive the chat that opened it. Only copy the
  // selection if that chat can still own it, and only if every file fits.
  async function pickAttachments(chatId, choose) {
    const chat = get(chatId);
    if (quitting) return [];
    const { canceled, filePaths } = await choose();
    if (canceled || quitting || chat.closing || chats.get(chatId) !== chat) return [];
    return stageAttachmentsFromPaths(chat.staged, filePaths);
  }

  // A command can reject its arguments after looking up a workflow. Keep
  // the staged files until a turn accepts them, without waiting for a reply.
  async function submitDraft(chatId, text, attachmentIds = [], invitees) {
    await whenStarted(chatId);
    const chat = get(chatId);
    if (typeof text !== "string" || text.length > 100_000) throw new Error("Enter a message under 100,000 characters.");
    if (!Array.isArray(attachmentIds) || attachmentIds.length > MAX_ATTACHMENTS ||
        new Set(attachmentIds).size !== attachmentIds.length || attachmentIds.some(id => !chat.staged.has(id))) {
      throw new Error("An attachment is no longer available. Attach it again.");
    }
    const board = invitees?.length ? bots.invitedBots(text, chat.botId, invitees) : null;
    if (!attachmentIds.length) {
      if (!text.trim()) throw new Error("Enter a message.");
      const { command, argument } = parseInput(text.trim());
      if (command === "/resume") {
        const { sessionId, here } = parseResume(argument);
        // Preserve the current bot, work and draft exactly as History does.
        if (chat.agent.conversation.length || chat.staged.size || chat.heldNotes.length || chat.customTitle) {
          await openSession(sessionId, { here });
        } else await resumeInto(chatId, sessionId, { here });
        return;
      }
      submit(chatId, text, [], null, board);
      return;
    }
    if (!acceptsAttachments(text)) throw new Error("This command does not use attachments. The files are still in your draft.");
    const files = attachmentIds.map(id => chat.staged.get(id));
    const taken = Promise.withResolvers();
    const { done } = submit(chatId, text, files, () => {
      for (const id of attachmentIds) chat.staged.delete(id);
      taken.resolve(true);
    }, board);
    done.then(() => taken.resolve(false), taken.reject);
    if (!await taken.promise) throw new Error("The request did not start. The files are still attached.");
  }

  // Runs input in a chat. Validation errors throw at once; the returned
  // promise (done) settles when the request ends.
  function submit(chatId, text, attachments = [], onAttachmentsTaken, board = null) {
    const chat = get(chatId);
    assertCanSubmit(chat);
    const { message, notes } = withHeldNotes(chat, text);
    const includedNotes = chat.heldNotes.length;
    const onMessageAccepted = () => {
      if (notes) {
        chat.heldNotes.splice(0, includedNotes);
        chat.ui.followUp({ status: "applied", text: notes, next: true });
        if (chat.heldNotes.length) showHeldNotes(chat);
      }
      onAttachmentsTaken?.();
    };
    // Writing in a settled chat picks its work back up; a new message
    // cancels a Done Orion marked and that is still to happen.
    if (chat.settled) { chat.settled = false; chat.settledAt = null; chat.settledAuto = false; chat.settledByModel = false; }
    modelDoneRule.cancel(chat);
    return { done: run(chat, () => chat.agent.submit(message, { attachments, onMessageAccepted, plainText: Boolean(notes), ...(board && { board }) })) };
  }

  // --- Hand-back notes (#848) ------------------------------------------------
  // A note the user handed back with one of this chat's browser tabs while
  // no operation of Orion's waited there for it (src/desktop/browser-view.js
  // onHandBackNote) is the user's own message in this chat. A running task
  // reads it before its next step, as a follow-up. An idle chat shows it
  // queued and sends it with the user's next message: it does not start a
  // turn by itself. Its text is never logged. Returns where it went:
  // "follow-up" or "next-message".
  async function handBackNote(chatId, note) {
    const chat = get(chatId);
    const text = typeof note === "string" ? note.trim() : "";
    if (!text || text.length > MAX_HELD_NOTE_CHARS) throw new Error("Invalid note.");
    if (chat.postingNote) throw new Error("Another browser note is still being delivered.");
    if (chat.heldNotes.length >= MAX_HELD_NOTES) {
      throw Object.assign(new Error("The browser note queue is full. Send the queued notes in chat first, or hand back without a note."),
        { code: "NOTE_QUEUE_FULL" });
    }
    // The note is the user's message: like a new one, it cancels a Done
    // Orion marked and that is still to happen.
    modelDoneRule.cancel(chat);
    chat.lastActivity = now();
    persistList();
    emitStatus(true);
    if (!chat.background && chat.agent?.busy) {
      chat.postingNote = true;
      try {
        if (await followUpToTask(chat, text)) return "follow-up";
        get(chatId); // The chat may have closed during delivery.
      } finally { chat.postingNote = false; }
    }
    chat.heldNotes.push(text);
    showHeldNotes(chat);
    return "next-message";
  }

  function showHeldNotes(chat) {
    chat.ui.followUp({ status: "queued", text: chat.heldNotes.join("\n\n"), next: true });
  }

  // The note (with any held before it) as a follow-up to the chat's running
  // task, as the composer sends one (chats:task-update). False when no task
  // runs or it was not taken.
  async function followUpToTask(chat, text) {
    const { taskEvidence, taskUpdate } = chat.agent.sessionSnapshot();
    const taskId = taskEvidence?.taskId;
    if (typeof taskId !== "string" || !taskId) return false;
    let correction;
    try { correction = combineFollowUps(taskUpdate, taskId, [...chat.heldNotes, text].join("\n\n")); } catch { return false; }
    await chat.agent.submit(`/update ${taskId} ${correction}`);
    const update = chat.agent.sessionSnapshot().taskUpdate;
    if (update?.taskId !== taskId || update.text?.trim() !== correction.trim() || !["received", "applied"].includes(update.status)) return false;
    chat.heldNotes = [];
    return true;
  }

  // The user's message with the notes held for it in front, each a paragraph
  // of its own. A slash command leaves them held for the next message.
  function withHeldNotes(chat, text) {
    if (typeof text !== "string" || text.trimStart().startsWith("/")) return { message: text };
    const notes = chat.heldNotes.join("\n\n");
    const message = !notes ? text : text.trim() ? `${notes}\n\n${text}` : notes;
    if (message.trim().length > MAX_TASK_TEXT_CHARS) {
      throw new Error("A message, including any queued browser notes, can be at most 50,000 characters. Shorten it and try again.");
    }
    return { message, notes };
  }

  // The chat to show when the active one is closed: the most recently used
  // chat in Chats (not a Done one), or null.
  function nextActiveChat(leaving) {
    const others = [...chats.values()].filter((chat) => chat !== leaving && !chat.closing);
    const recent = (list) => list.sort((a, b) => b.lastActivity - a.lastActivity)[0]?.id ?? null;
    const open = others.filter((chat) => !chat.settled);
    // An ordinary chat before a bot's chat: bots are opened from their own rows.
    return recent(open.filter((chat) => !chat.botId)) ?? recent(open);
  }

  // Every selection sees the result and starts the agent if needed, including
  // the automatic selection when the previous item is done or closed.
  function showChat(chat) {
    openingToShow = null;
    activeChatId = chat.id;
    chat.unseen = false;
    startWhenNeeded(chat);
  }

  // After Done the window shows a new chat: an empty one already in Chats,
  // else a new one. (Done is called settle in code and stored data.)
  function showNewChat(leaving) {
    const empty = [...chats.values()].find((chat) => chat !== leaving && !chat.closing && !chat.opening && !chat.settled && !chat.botId &&
      !chat.restoreSessionId && !chat.agent.conversation.length && !isWorking(chat) && !chat.background);
    if (empty) { showChat(empty); return; }
    try { create(); }
    catch { showChat(chats.get(nextActiveChat(leaving) ?? leaving.id)); }
  }

  // Done (settle) marks a chat's work complete: its conversation is saved
  // to History, the chat leaves Chats for History, and when it was the
  // shown chat Orion shows a new chat. Undoing it (settled false) or
  // sending a message in it brings it back to Chats.
  // automatic: made Done by autoDone, which History says. byModel: made
  // Done by Orion (./chats/model-done.js), which History says too.
  function settle(chatId, settled = true, { automatic = false, byModel = false } = {}) {
    if (typeof settled !== "boolean") throw new Error("Invalid settle request.");
    const chat = get(chatId);
    if (chat.settled === settled) return { settled, activeChatId };
    if (settled) {
      if (chat.botId) throw new Error(BOT_CHAT_SETTLE);
      if (chat.background) throw new Error(BACKGROUND_BUSY);
      if (isWorking(chat) || chat.ui.prompting || chat.starting) throw new Error("Finish or stop the task before marking it Done.");
      // A chat not opened since launch has its conversation saved already.
      const unopened = !chat.agent.ready && Boolean(chat.restoreSessionId);
      if (!chat.agent?.conversation.length && !unopened) throw new Error("There’s no conversation to mark Done yet.");
      try { chat.agent.persistConversation?.(); } catch { /* History is a convenience; settling still applies. */ }
    }
    chat.settled = settled;
    chat.settledAt = settled ? now() : null;
    chat.settledAuto = settled && automatic === true;
    chat.settledByModel = settled && !chat.settledAuto && byModel === true;
    chat.doneSignal = null;
    chat.unseen = false;
    // Done: the tabs it opened close, and are not opened again if it is reopened.
    if (settled) endChat(chat, false);
    if (settled && activeChatId === chat.id) showNewChat(chat);
    recordChat(settled ? (chat.settledAuto ? "auto_done" : chat.settledByModel ? "model_done" : "settle") : "unsettle");
    persistList();
    emitStatus();
    return { settled, activeChatId };
  }

  // Whether a chat may become Done by itself: idle since before cutoff, with
  // a conversation, and none of: at work, waiting on the user (in the chat or
  // in its browser: browserWaits), a result not yet seen, pinned, a bot's,
  // shown, or finishing in another process.
  function idleEnough(chat, cutoff, browserWaits) {
    if (chat.closing || chat.opening || chat.settled || chat.botId || chat.background || chat.id === activeChatId) return false;
    if (browserWaits.has(chat.id) || chat.heldNotes.length || chat.postingNote) return false;
    if (isWorking(chat) || chat.ui.prompting || chat.starting || chat.unseen) return false;
    if (!(chat.lastActivity < cutoff)) return false;
    if (chat.agent.conversation.length) return !chat.agent.kept;
    // A chat not opened since launch: its saved conversation says whether it is pinned.
    if (chat.agent.ready || !chat.restoreSessionId) return false;
    return savedSessionInfo(chat.restoreSessionId)?.kept !== true;
  }

  // Done by Orion (./chats/model-done.js): what keeps a chat whose work
  // the model marked finished in Chats when the user leaves it.
  const modelDoneOn = () => { try { return modelDone() === true; } catch { return false; } };
  function modelDoneBlocked(chat) {
    if (chat.closing || chat.opening || chat.settled || chat.botId || chat.background) return "gone";
    if (isWorking(chat) || chat.starting || chat.ui.prompting) return "busy";
    if (chat.unseen) return "unread";
    // A hand-back note queued for the next message is the user's own words, not read yet.
    if (chat.heldNotes.length || chat.postingNote) return "queued";
    if (!chat.agent?.ready || !chat.agent.conversation.length || chat.agent.kept) return "pinned";
    return "";
  }
  const modelDoneRule = createModelDone({
    enabled: modelDoneOn, onScreen: () => chatInView && onScreen(), browserWaiting, activeChatId: () => activeChatId, blocked: modelDoneBlocked,
    settle: (chat) => {
      settle(chat.id, true, { byModel: true });
      // The window offers Undo, as for a Done the user chose.
      // A global event: `id`, not chatId (PROTOCOL.md, done-by-orion).
      send({ type: "done-by-orion", id: chat.id, title: titleOf(chat) });
    },
  });

  // The chat shown changed since the last status: the user left the one
  // before (it may move to Done) and sees the new one.
  function noteShownChat() {
    if (shownChatId === activeChatId) return;
    const previous = shownChatId === null ? null : chats.get(shownChatId);
    shownChatId = activeChatId;
    if (previous) modelDoneRule.left(previous);
    const shown = activeChatId === null ? null : chats.get(activeChatId);
    if (shown) modelDoneRule.shown(shown);
  }

  // The window came to the front: the shown chat is seen.
  function windowShown() {
    noteShownChat();
    const shown = activeChatId === null ? null : chats.get(activeChatId);
    if (shown) modelDoneRule.shown(shown);
  }

  // The renderer shows the chat (true) or a page over it, such as Settings
  // or History (false): opening a page leaves the chat.
  function setInView(showing) {
    if (typeof showing !== "boolean") throw new Error("Invalid view state.");
    if (showing === chatInView) return showing;
    chatInView = showing;
    const shown = activeChatId === null ? null : chats.get(activeChatId);
    if (shown) showing ? modelDoneRule.shown(shown) : modelDoneRule.left(shown);
    return showing;
  }

  // The window closed (or went to the tray): the user left the shown chat.
  // Called before the chats quit, so a move is still saved.
  function windowLeft() {
    if (quitting) return false;
    const shown = activeChatId === null ? null : chats.get(activeChatId);
    return shown ? modelDoneRule.left(shown) : false;
  }

  // Makes chats left idle `days` days Done (Settings, Behavior; 0: never).
  // browserWaiting: ids of the chats whose browser waits on the user (a
  // hand-off, a page dialog, a certificate; browser-view.js waitingChats).
  // Returns the ids of the chats it made Done.
  function autoDone(days, { browserWaiting = [] } = {}) {
    if (!Number.isFinite(days) || days <= 0 || !restored) return [];
    const cutoff = now() - days * DAY_MS;
    const browserWaits = new Set(browserWaiting);
    const done = [];
    for (const chat of [...chats.values()].filter((item) => idleEnough(item, cutoff, browserWaits))) {
      try { settle(chat.id, true, { automatic: true }); done.push(chat.id); } catch { /* left in Chats; tried again later */ }
    }
    return done;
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
      // A bot deleted in this run (bot_delete) leaves its open chat an ordinary one.
      if (bots) try { forgetMissingBots(); } catch { /* the Bots page tries again */ }
      // Run reports that arrived while the chat worked.
      reports.deliverRunReports(chat);
      nameConversation(chat);
      persistList();
      emitStatus();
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
    if (isWorking(chat) || chat.ui.prompting) throw new Error(TASK_BUSY);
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
    if (!configured || !chat.agent.ready || chat.starting) throw new Error(STARTING);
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
      chat.ui.activity("Asked the background task to stop. The conversation will open when it stops.");
      return true;
    }
    chat.ui.cancelModal();
    chat.agent.cancel(false, source);
    return true;
  }

  // The folder the chat works in: an existing folder's full path, or null for
  // the default workspace (src/agent/directory.js). The chat must be idle.
  // Returns the folder now in use, or null.
  function setDirectory(chatId, directory) {
    const chat = get(chatId);
    if (directory !== null && typeof directory !== "string") throw new Error("Invalid folder.");
    if (chat.background) throw new Error(BACKGROUND_BUSY);
    if (!configured || !chat.agent.ready || chat.starting) throw new Error(STARTING);
    if (isWorking(chat) || chat.ui.prompting) throw new Error(TASK_BUSY);
    const applied = chat.agent.setDirectory(directory ?? chat.botFolder ?? null);
    chat.savedDirectory = undefined;
    recordChat(applied ? "set_directory" : "clear_directory");
    persistList();
    return applied;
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
  // discard: the conversation is about to be deleted (deleteChat), so it is
  // not saved first.
  function close(chatId, { timeoutMs = 5000, discard = false } = {}) {
    const chat = get(chatId);
    if (chat.background) throw new Error(BACKGROUND_BUSY);
    // Marked before any work: agent.quit() closes the UI synchronously, and
    // that must not read as /exit.
    chat.closing = true;
    // The next chat is chosen now: stopping a working chat can take seconds,
    // and until then the window would fall back to the oldest chat.
    if (activeChatId === chat.id) {
      const next = nextActiveChat(chat);
      if (next) showChat(chats.get(next));
    }
    chat.closing = (async () => {
      await null;
      if (isWorking(chat) || chat.ui.prompting) {
        chat.ui.cancelModal();
        chat.agent.cancel(false, "Conversation closed");
        await waitUntil(() => !chat.agent.busy, timeoutMs);
      }
      // A chat not started since launch holds its conversation in the
      // session it was to reopen; nothing needs saving.
      const sessionId = discard ? null : chat.agent.ready && !chat.agent.busy ? chat.agent.persistConversation?.() ?? null
        : !chat.startPromise ? chat.restoreSessionId ?? null : null;
      await bounded(chat.agent.quit(), timeoutMs);
      discardStagedAttachments(chat.staged);
      chats.delete(chat.id);
      endChat(chat, true);
      recordChat("close");
      if (activeChatId === chat.id) {
        // A chat opened while this one was closing.
        const next = nextActiveChat(chat);
        if (next) showChat(chats.get(next));
        else create();
      }
      // Once the close is saved, opening the bot selects its latest session.
      const listed = persistList();
      if (listed && chat.botId && sessionId) reports.confirmReports(chat);
      emitStatus();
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
      // A chat openSession is still starting holds nothing yet; it matches
      // by the session it was created for.
      if (chat.opening) return chat.opening.sessionId === sessionId || Boolean(saved?.conversationId && chat.opening.conversationId === saved.conversationId);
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

  function checkSessionRequest(sessionId, here) {
    if (typeof sessionId !== "string" || !SESSION_ID_PATTERN.test(sessionId)) throw new Error("Invalid session ID.");
    if (typeof here !== "boolean") throw new Error("Invalid resume option.");
  }

  // Where a saved session opens, for History's Open (openSession) and a
  // chat's Resume (resumeInto) alike: { open } the chat already showing it
  // (other than `current`, the chat resuming); else, without `here`, a
  // session from another workspace is refused; else { bot } the bot whose
  // chat a conversation with that bot continues in, or null.
  function resumeRoute(sessionId, saved, { here, current = null }) {
    const open = chatWithSession(sessionId, saved);
    if (open && open !== current) return { open };
    const foreign = !saved.workspace || !sameFile(saved.workspace, process.cwd());
    if (!here && foreign) {
      throw new Error("This session belongs to a different workspace. Choose Resume here to continue it in the current workspace.");
    }
    return { open: null, bot: foreign ? null : sessionBot(saved) };
  }

  // Opens a saved conversation in a new chat, or focuses the chat that
  // already has it open.
  async function openSession(sessionId, { here = false } = {}) {
    checkSessionRequest(sessionId, here);
    if (!configured) throw new Error("Finish setup first.");
    const saved = loadSession(sessionId);
    const route = resumeRoute(sessionId, saved, { here });
    // Asked again while it is still opening: the same chat, or the same failure.
    if (route.open?.opening) {
      openingToShow = route.open.id;
      return route.open.opening.done;
    }
    if (route.open) { activate(route.open.id); return summary(route.open); }
    // A conversation with a bot opens in that bot's chat.
    if (route.bot) return openBot(saved.botChat, { sessionId });
    const chat = createChat();
    // Recorded before anything is awaited: until /resume has filled the
    // chat's conversation nothing else says which session it is for, and a
    // second request would open the conversation in a second chat.
    openingToShow = chat.id;
    chat.opening = { sessionId, conversationId: saved.conversationId ?? null, done: resumeInNewChat(chat, sessionId, here) };
    return chat.opening.done;
  }

  // Starts the chat openSession created and resumes the session in it. The
  // chat is closed again when that fails.
  async function resumeInNewChat(chat, sessionId, here) {
    try {
      await ensureStarted(chat);
      await run(chat, () => chat.agent.submit(`/resume ${sessionId}${here ? " --here" : ""}`));
      if (!chat.agent.conversation.length) throw new Error("The session was not resumed.");
    } catch (error) {
      if (openingToShow === chat.id) openingToShow = null;
      await close(chat.id).catch(() => {});
      throw error;
    } finally { chat.opening = null; }
    if (openingToShow === chat.id && !chat.closing) showChat(chat);
    persistList();
    emitStatus();
    return summary(chat);
  }

  // Resumes a saved session into a chat, replacing its conversation; a
  // session open in another chat activates that chat instead. Resolves
  // { chatId }: the chat that shows it.
  async function resumeInto(chatId, sessionId, { here = false } = {}) {
    const chat = get(chatId);
    // A specialist always keeps its own role, messages and working folder.
    if (chat.botId) return { chatId: (await openSession(sessionId, { here })).id };
    checkSessionRequest(sessionId, here);
    const saved = loadSession(sessionId);
    const route = resumeRoute(sessionId, saved, { here, current: chat });
    if (route.open) { activate(route.open.id); return { chatId: route.open.id }; }
    // A conversation with a bot continues in that bot's chat, not this one.
    if (route.bot) { const botChat = await openSession(sessionId); return { chatId: botChat.id }; }
    openingToShow = null;
    const previousConversation = chat.agent.conversation;
    await command(chatId, `/resume ${sessionId}${here ? " --here" : ""}`);
    if (chat.agent.conversation === previousConversation) throw new Error("The session was not resumed. See the conversation for details.");
    return { chatId };
  }

  // Deleting a conversation removes every record of it: the manual save and
  // the recovery record that continued it. Runs as a command in the (idle) chat.
  async function deleteConversation(chatId, sessionId) {
    checkSessionRequest(sessionId, false);
    const ids = conversations.history().find((item) => item.ids.includes(sessionId))?.ids ?? [sessionId];
    await command(chatId, `/sessions delete ${ids.join(" ")}`, { housekeeping: true });
    if (conversations.history().some((item) => item.ids.some((existing) => ids.includes(existing)))) {
      throw new Error("The conversation was not deleted. See the conversation for details.");
    }
    return true;
  }

  // History's entry for a chat's conversation: the one listing its session,
  // else the one of the same conversation. With recovery off the session a
  // chat names may never have been written while a /save of it was.
  function historyEntryOf(sessionId, conversationId) {
    const history = conversations.history();
    return history.find((item) => item.ids.includes(sessionId)) ?? (conversationId
      ? history.find((item) => (item.conversationId ?? savedSessionInfo(item.id)?.conversationId) === conversationId) ?? null : null);
  }

  // Delete in the chat's menu: closes the chat without saving it and deletes
  // every saved record of its conversation, as History's Delete does. The
  // renderer asks first. Not for a bot's chat (it stays with the bot) or
  // while the chat works.
  async function deleteChat(chatId) {
    const chat = get(chatId);
    if (chat.botId) throw new Error(BOT_CHAT_DELETE);
    if (chat.background) throw new Error(BACKGROUND_BUSY);
    if (isWorking(chat) || chat.ui.prompting || chat.starting || chat.opening) throw new Error("Finish or stop the task before deleting this conversation.");
    const sessionId = reopenSessionOf(chat);
    const conversationId = chat.agent?.conversationId;
    if (activeChatId === chat.id) showNewChat(chat);
    const listed = sessionId ? historyEntryOf(sessionId, chat.agent?.conversation.length ? chat.agent.conversationId : null) : null;
    const ids = sessionId ? [...new Set([...(listed?.ids ?? []), sessionId])] : [];
    const closed = await close(chatId, { discard: true });
    // The chat quit, which let go of its recovery record.
    const failed = [];
    for (const id of ids) {
      try { if (sessionExists(id)) deleteSavedSession(id); } catch { failed.push(id); }
    }
    // An unsaved conversation has no session deletion to drop its backups.
    if (!listed && conversationId) await clearFileChanges({ botId: null, conversationId });
    recordChat("delete");
    if (failed.length) throw new Error("The conversation closed but could not be deleted. Try again after any other Orion windows using it have closed.");
    return { deleted: true, activeChatId: closed.activeChatId };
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
    chat.title = String(bot.name).slice(0, MAX_TITLE_CHARS);
    showChat(chat);
    reports.deliverRunReports(chat);
    persistList();
    emitStatus();
    return summary(chat);
  }

  // A computer change leaves the conversation, unsent draft and notebook
  // in place. End the old tabs before the next request can use a new profile.
  function computerChange(botId) {
    return {
      checkIdle() {
        const chat = botChat(botId);
        if (chat && busy(chat.id)) throw new Error("Finish or stop this bot's current work first.");
      },
      computerChanged(folder) {
        const chat = botChat(botId);
        if (!chat) return;
        resetBrowser(chat.id);
        if (folder !== (chat.botFolder ?? null)) {
          chat.botFolder = folder ?? undefined;
          if (chat.agent.ready) setDirectory(chat.id, folder);
          else { chat.savedDirectory = folder; persistList(); }
        }
        if (chat.startError && chat.id === activeChatId) startWhenNeeded(chat);
        emitStatus(true);
      },
    };
  }

  // Closes a bot's chat, if it is open (the bot is being deleted).
  function closeBot(botId) {
    const chat = botChat(botId);
    return chat ? close(chat.id) : Promise.resolve(null);
  }

  // Chats whose bot was deleted become ordinary chats with their conversation.
  function forgetMissingBots() {
    const bound = [...chats.values()].filter(chat => chat.botId && !chat.closing);
    if (!bound.length) return 0;
    const exists = knownBots();
    const orphaned = bound.filter(chat => !exists(chat.botId));
    for (const chat of orphaned) {
      endChat(chat, true);
      chat.botFolder = undefined;
      bindBot(chat, null);
    }
    if (orphaned.length) { persistList(); emitStatus(true); }
    return orphaned.length;
  }

  // Whether a chat has a task running, is waiting for the user or is still
  // finishing in another process: what it has open is in use (its browser
  // tabs are not unloaded). False for a chat that is not open.
  function busy(chatId) {
    const chat = typeof chatId === "string" ? chats.get(chatId) : null;
    return Boolean(chat && (chat.background || chat.starting || isWorking(chat) || chat.ui.prompting));
  }

  function anyWorking() {
    return [...chats.values()].some((chat) => isWorking(chat) || chat.ui.prompting);
  }

  // A task that goes on without its window: a request in flight, or input
  // just sent that has not started one yet. A chat that only waits on a
  // prompt (a /settings or /model picker, first-run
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
    if (anyWorking()) throw new Error("Finish or stop all active tasks first.");
  }

  // The providers that working chats' requests use: the ones they chose
  // (ids; a chat finishing in another process counts) and whether any uses
  // the process-wide default (no provider of its own). except: a chat id
  // left out.
  function providersInUse({ except = null } = {}) {
    const ids = new Set();
    let usesDefault = false;
    for (const chat of chats.values()) {
      if (chat.id === except) continue;
      const working = isWorking(chat) || chat.ui.prompting;
      if (!working && !chat.background) continue;
      const providerId = (chat.agent?.selection ?? chat.pendingSelection)?.providerId;
      if (providerId) ids.add(providerId);
      else if (working) usesDefault = true;
    }
    return { ids, usesDefault };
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

  // Quits every chat within the time limit.
  async function quitAll({ timeoutMs = 15_000 } = {}) {
    keepIdleConversations();
    persistList();
    quitting = true;
    // Files attached to a message never sent: staging lives only in this process.
    for (const chat of chats.values()) discardStagedAttachments(chat.staged);
    return bounded(Promise.all([...chats.values()].map((chat) => chat.agent.quit())).then(() => true), timeoutMs);
  }

  function debugState() {
    return { max_working: maxWorking(), chats: [...chats.values()].map((chat) => ({ status: statusOf(chat), ...chat.agent.debugState?.() })) };
  }

  const reports = createBotReports({
    chats, bots, botChat, isWorking, isQuitting: () => quitting, activeChatId: () => activeChatId, now, emitStatus,
    // A report saved in the already listed conversation is reachable even
    // if saving the new title or activity time fails.
    persistList: (chat) => !store || persistList() ||
      Boolean(chat.listedSessionId && chat.listedSessionId === reopenSessionOf(chat)),
  });
  const handoffs = createBackgroundHandoff({
    chats, background, pollMs: backgroundPollMs, now, loadSession, isWorking, hasTask, titleOf, reportRun, recordChat,
    persistList, emitStatus, keepIdleConversations, ensureStarted, run, restoreConversation,
    isConfigured: () => configured, activeChatId: () => activeChatId, markQuitting: () => { quitting = true; },
  });

  return {
    get activeChatId() { return activeChatId; },
    get configured() { return configured; },
    get(chatId) { return get(chatId); },
    pickAttachments, submitDraft,
    list, busy, start, create, snapshot, whenStarted, activate, rename, keep, submit, handBackNote, settle, autoDone, windowShown, windowLeft, setInView, deleteChat, setModel, command, updateTask, sideQuestion, dismissSide, cancel, answer, answerCredential, close, closeAdmin, setDirectory,
    openSession, resumeInto, deleteConversation, chatWithSession, openBot, closeBot, computerChange, forgetMissingBots,
    botRunFinished: reports.botRunFinished, deliverBotReports: reports.deliverBotReports, anyWorking, anyTaskRunning, assertNoneWorking, providersInUse, settingsChat, afterSettingsChange, quitAll, debugState,
    drain: handoffs.drain, runningTasks,
    get draining() { return handoffs.draining; },
  };
}
