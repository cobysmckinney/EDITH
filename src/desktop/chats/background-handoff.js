// --- Background work ------------------------------------------------------
// After the window closes (or Wingman restarts into an update), chats that
// have a task (hasTask) keep going in this process; the others quit at
// once. Each finished chat is saved, released (its recovery record can then
// be resumed elsewhere) and reported to the registry; a newer window opens it.
// A window watches the chats another process finishes (checkBackground).
//
// Part of the chat manager (src/desktop/chats.js), which hands it:
//   chats, background (src/desktop/background.js registry), pollMs, now, loadSession
//   isWorking(chat), hasTask(chat), titleOf(chat)
//   reportRun(event), recordChat(action), persistList(), emitStatus(),
//   keepIdleConversations()
//   ensureStarted(chat), run(chat, work), restoreConversation(chat)
//   isConfigured(), activeChatId(), markQuitting()
import { HEARTBEAT_MS } from "../background.js";
import { NEEDS_ATTENTION, bounded } from "./shared.js";

// What the next window tells the user about a task cut short without one.
export const BACKGROUND_NOTES = {
  needs_answer: "The task stopped because it needed your answer after Wingman's window closed. Your next message continues it.",
  stopped: "The task was stopped. Your next message continues it.",
  exited: "The background task ended without finishing (Wingman exited). The conversation is restored up to its last step; your next message continues it.",
};

export function createBackgroundHandoff({
  chats, background, pollMs: backgroundPollMs, now, loadSession, isWorking, hasTask, titleOf, reportRun, recordChat,
  persistList, emitStatus, keepIdleConversations, ensureStarted, run, restoreConversation,
  isConfigured, activeChatId, markQuitting,
}) {
  // draining: this process finishes chats after its window closed.
  // watching: this window waits for chats another process finishes.
  // consumed: processes whose results this window took; their records are
  // removed once they exit. Each result taken is also marked in the owner's
  // <pid>.taken file (markTaken), so a later window does not apply it again
  // while that process still runs or once this window has closed (#498).
  let draining = null, watchTimer = null;
  const consumed = new Set();
  const pending = new Map();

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
    chat.agent.cancel(false, reason === "needs_answer" ? "Wingman closed (needs an answer)" : "another window");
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

  // Finished chats a window has opened are no longer published.
  function dropTaken() {
    let dropped = false;
    for (const id of background?.takenChats?.() ?? []) {
      if (draining.entries.get(id)?.done) { draining.entries.delete(id); dropped = true; }
    }
    if (dropped) publishDrain();
  }

  async function checkDrain() {
    dropTaken();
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
    draining.onDone();
  }

  // Keeps chats with a task running without a window. onDone runs once every
  // one has finished (at once when there is none). Returns how many continue.
  function drain({ onDone = () => {}, pollMs = 1000, heartbeatMs = HEARTBEAT_MS } = {}) {
    if (draining) return draining.entries.size;
    keepIdleConversations();
    persistList();
    markQuitting();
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
    pending.set(chat.id, handoff.pid);
    chat.backgroundNote = handoff.reason && BACKGROUND_NOTES[handoff.reason] ? handoff.reason : !handoff.done ? "exited" : null;
    chat.unseen = chat.id !== activeChatId();
    chat.lastOutcome = chat.backgroundNote && chat.backgroundNote !== "stopped" ? NEEDS_ATTENTION : null;
  }

  // This window: open each chat another process finished.
  function checkBackground() {
    const records = background.others();
    const ready = [];
    for (const chat of chats.values()) {
      if (!chat.background || chat.closing) continue;
      const record = records.find((item) => item.pid === chat.background.pid);
      const entry = record?.chats.find((item) => item.id === chat.id);
      if (record?.alive && entry && !entry.done) continue;
      chat.background = null;
      chat.restoreSessionId = handoffSession(entry, chat.restoreSessionId);
      noteHandoff(chat, entry ? { ...entry, pid: record.pid } : { done: false });
      chat.lastActivity = now();
      ready.push(chat);
    }
    commitHandoffs(records);
    for (const chat of ready) {
      if (chat.agent.ready) run(chat, () => restoreConversation(chat));
      else if (isConfigured()) ensureStarted(chat).catch(() => {});
    }
    emitStatus();
    if (!watching()) { clearInterval(watchTimer); watchTimer = null; }
  }

  // The owner's record may be the only link to a completed task, especially
  // with recovery off. Save all its results in the open list first. Leave
  // failed writes for another poll, even if the owner has already exited.
  function commitHandoffs(records) {
    if (pending.size && !persistList()) return;
    const live = new Set(records.filter(record => record.alive).map(record => record.pid));
    for (const [chatId, pid] of pending) {
      if (live.has(pid)) {
        consumed.add(pid);
        try { background.markTaken(pid, chatId); } catch { continue; }
      }
      pending.delete(chatId);
    }
    for (const pid of consumed) if (!live.has(pid)) consumed.delete(pid);
    for (const record of records) {
      if (record.alive || [...chats.values()].some(chat => chat.background?.pid === record.pid)) continue;
      try { background.remove(record.pid); } catch { consumed.add(record.pid); } // Retry a busy file.
    }
  }

  const watching = () => pending.size > 0 || consumed.size > 0 || [...chats.values()].some((chat) => chat.background);

  function watchBackground() {
    if (watchTimer || !background || !watching()) return;
    watchTimer = setInterval(() => { try { checkBackground(); } catch { /* next poll */ } }, backgroundPollMs);
    watchTimer.unref?.();
  }

  return {
    drain, stopInBackground, handoffSession, noteHandoff, watchBackground,
    // This window took the results of a process still running (restoreList).
    consume: (pid) => { consumed.add(pid); },
    commitHandoffs,
    // Whether this process finishes chats without a window, and that chat.
    get draining() { return Boolean(draining); },
    drainingChat: (chatId) => Boolean(draining?.entries.has(chatId)),
  };
}
