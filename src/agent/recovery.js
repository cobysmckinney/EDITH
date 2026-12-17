// Session state snapshots and crash-recovery checkpoints. A checkpoint saves
// the conversation and task state atomically at tool and turn boundaries so a
// crash never presents a possibly-run operation as not executed.
import { saveRecovery, saveRecoveryAsync, releaseRecovery, saveSession, sessionExists } from "../sessions.js";
import { readTunables } from "../config.js";
import { toolResultMessage } from "../protocol.js";
import { reportIncident } from "../incidents.js";
import { createTaskEvidence } from "../task-evidence.js";
import { featureSessionFields, pickFeatureSessionFields, restoreFeatureSessionFields } from "../features/index.js";
import { normalizeTaskNotes } from "../task-notes.js";
import { RECOVERY_BOUNDARY } from "../context.js";

export function installRecovery(ctx) {
  const { ui, dependencies, recoveryOwner, activeSkills } = ctx;

  function releaseCheckpoint() {
    try { releaseRecovery(ctx.recoveryId, recoveryOwner); }
    catch (err) { ui.activity(`Recovery release failed: ${err.message}`, "warning"); }
  }

  // The conversation's own fields in a session record, from the live chat.
  // The one list of them: savedSessionState copies the same keys from a
  // saved session, so a field added here reaches both.
  function conversationFields() {
    return { toolMode: ctx.toolMode, conversationId: ctx.conversationId, lastPostId: ctx.lastPostId, plan: ctx.plan, activeSkills: [...activeSkills],
      taskEvidence: ctx.activeTaskEvidence?.snapshot() ?? null, taskUpdate: ctx.latestTaskUpdate, taskWorkspace: ctx.taskWorkspace, openTask: ctx.openTask,
      toolGroups: ctx.getActiveToolGroups(), approvalMode: ctx.approvalMode, taskNotes: ctx.taskNotes, directory: ctx.workspace.directory };
  }

  function sessionState(messages = ctx.conversation) {
    return { messages, model: ctx.currentModel(), ...conversationFields(), ...featureSessionFields(ctx.featureStates),
      ...conversationDetails(ctx.conversationTitle, ctx.conversationKept) };
  }

  // The record /resume checkpoints for a saved session before it switches to
  // it: the saved conversation's fields with these messages and the current
  // model.
  function savedSessionState(saved, messages) {
    const fields = Object.fromEntries(Object.keys(conversationFields()).map((key) => [key, saved[key]]));
    return { messages, model: ctx.currentModel(), ...fields, ...pickFeatureSessionFields(saved),
      ...conversationDetails(saved.customTitle === true ? saved.title : null, saved.kept) };
  }

  // What the user decided about the conversation: the name they gave it
  // (null: named after its first message) and whether History keeps it
  // (Keep). Both belong to the conversation: /resume restores them, /new
  // clears them.
  function conversationDetails(title, kept) {
    return { kept: kept === true, ...(title ? { title, customTitle: true } : {}) };
  }

  function restoreTaskState(session) {
    const saved = session ?? {};
    ctx.activeTaskEvidence = saved.taskEvidence ? createTaskEvidence(saved.taskEvidence.taskId, saved.taskEvidence) : null;
    // Per-task feature state (the batch ledger) is kept only for its task.
    restoreFeatureSessionFields(ctx.featureStates, saved, ctx.activeTaskEvidence?.taskId);
    ctx.taskWorkspace = saved.taskWorkspace?.taskId === ctx.activeTaskEvidence?.taskId ? saved.taskWorkspace : null;
    ctx.plan = ctx.taskWorkspace?.plan ?? (ctx.activeTaskEvidence ? [] : (Array.isArray(saved.plan) ? saved.plan : []));
    activeSkills.clear();
    for (const name of ctx.taskWorkspace?.methods.map(method => method.name) ?? (ctx.activeTaskEvidence ? [] : (saved.activeSkills ?? []))) activeSkills.add(name);
    ctx.queuedImages = [];
    ctx.taskNotes = normalizeTaskNotes(saved.taskNotes);
    ctx.latestTaskUpdate = saved.taskUpdate ?? null;
    ctx.lastPostId = saved.lastPostId ?? null;
    // Loaded tool groups belong to the conversation: kept on resume, cleared on /new.
    ctx.setToolGroups(saved.toolGroups ?? []);
    // Sessions using the configured default omit approvalMode. Only /new
    // (no session) keeps the previous chat's explicit choice.
    if (session) ctx.approvalMode = ["ask", "auto", "plan"].includes(saved.approvalMode) ? saved.approvalMode : null;
    // A note about a changed working folder belonged to the old conversation.
    ctx.directoryNote = "";
    ctx.conversationTitle = saved.customTitle === true && typeof saved.title === "string" ? saved.title : null;
    ctx.conversationKept = saved.kept === true;
    ui.setPlan?.(ctx.plan);
    // Whether the next plain message continues the saved task (none after /new).
    ctx.restoreOpenTask(saved);
  }

  function checkpointFailed(err) {
    ui.message("RECOVERY ERROR", `${err.message}\nRecovery was not saved. Mutating operations require a successful pre-dispatch checkpoint while recovery is enabled.`);
    ui.activity(`Recovery checkpoint failed: ${err.message}`, "warning");
    reportIncident("recovery_checkpoint_failed", { error: err, phase: "checkpoint" });
    return false;
  }

  // A scheduled or bot run's checkpoint names its job, like the session the
  // run saves (src/scheduler.js): History leaves a bot's runs out, and the
  // job's own pruning removes one a killed run left behind.
  function recoveryState(messages) {
    const state = sessionState(messages);
    return dependencies.scheduledJob ? { ...state, scheduled: dependencies.scheduledJob } : state;
  }

  // Only a successful, complete checkpoint can stand in for a save at quit.
  // The file can still exist after recovery was switched off or a write failed.
  let recorded = null;
  // The setting can change without a save. Remember which copy actually
  // advanced, even if the next checkpoint is disabled or fails.
  let latestId = null;
  function noteCheckpoint(id) {
    if (id !== ctx.recoveryId) return;
    const switched = latestId && latestId !== id;
    latestId = id;
    // A running turn may be cut short before its normal end-of-turn save.
    if (switched) {
      try { dependencies.onReopenSessionChanged?.(); } catch { /* the checkpoint itself succeeded */ }
    }
  }

  function checkpoint(tunables, messages = ctx.conversation) {
    recorded = null;
    if (!tunables.recoveryEnabled) return true;
    try {
      (dependencies.saveRecovery ?? saveRecovery)(recoveryState(messages), ctx.recoveryId, recoveryOwner);
      recorded = saveMark(ctx.recoveryId, messages);
      noteCheckpoint(ctx.recoveryId);
      return true;
    } catch (err) { return checkpointFailed(err); }
  }

  // The same checkpoint for the tool rounds of a running task, where it
  // happens most: the state is taken now, and the write does not hold the
  // thread (src/sessions.js saveRecoveryAsync). Resolves true once the record
  // is on disk, false when it could not be saved. A saveRecovery supplied by
  // the host (dependencies) is used as it is.
  async function checkpointAsync(tunables, messages = ctx.conversation) {
    // A tool-round snapshot can include pending results. The end of the
    // request records the full conversation synchronously.
    recorded = null;
    if (!tunables.recoveryEnabled) return true;
    try {
      const state = recoveryState(messages), id = ctx.recoveryId;
      const saved = dependencies.saveRecovery ? dependencies.saveRecovery(state, id, recoveryOwner)
        : await saveRecoveryAsync(state, id, recoveryOwner);
      if (!saved?.superseded) noteCheckpoint(id);
      return true;
    } catch (err) { return checkpointFailed(err); }
  }

  // Snapshot-only uncertainty: pending operations are never presented as known
  // not-executed after a crash that might have happened during their dispatch.
  function pendingSnapshot(history, tools, resultStart, nextIndex, mode) {
    const snapshot = history.slice();
    for (let index = nextIndex; index < tools.length; index++) {
      snapshot[resultStart + index] = toolResultMessage(tools[index], {
        error: `${RECOVERY_BOUNDARY} execution outcome unconfirmed. This operation may or may not have run. Inspect state before retrying; do not replay saved requests.`,
        outcome_unknown: true,
      }, mode);
    }
    return snapshot;
  }

  // Resolves whether the checkpoint was saved; awaited before any dispatch.
  function checkpointTools(tunables, history, tools, resultStart, nextIndex, mode) {
    return checkpointAsync(tunables, pendingSnapshot(history, tools, resultStart, nextIndex, mode));
  }

  // With recovery off nothing is written while a chat works, so the manual
  // save below is the conversation's only copy. The session it was last saved
  // as (or resumed from) is remembered with what the conversation looked like
  // then: an unchanged conversation is not saved a second time, and a host
  // knows which session reopens it (reopenSessionId).
  let kept = null;
  // These can change between turns, without adding a message: in particular
  // /task new closes a task and /scope-drop changes its open actions.
  const detailsKey = () => JSON.stringify({ ...conversationDetails(ctx.conversationTitle, ctx.conversationKept),
    directory: ctx.workspace.directory, toolMode: ctx.toolMode, openTask: ctx.openTask,
    unresolved: ctx.activeTaskEvidence?.unresolved().map(action => action.id),
    approvalMode: ctx.approvalMode, updateStatus: ctx.latestTaskUpdate?.status });
  function saveMark(id, messages) {
    return { id, conversationId: ctx.conversationId, count: messages.length, last: messages.at(-1), details: detailsKey() };
  }
  function noteConversationSaved(id, { checkpointed = false } = {}) {
    kept = id ? saveMark(id, ctx.conversation) : null;
    latestId = checkpointed ? ctx.recoveryId : id;
  }
  const keptSave = () => (kept?.conversationId === ctx.conversationId && sessionExists(kept.id) ? kept : null);
  const unchangedSince = (save, messages) => save.count === messages.length && save.last === messages.at(-1) && save.details === detailsKey();

  // Keeps an idle conversation findable after its chat closes: a fresh
  // recovery checkpoint when recovery is enabled, otherwise a manual save.
  // Returns the session id, or null when there was nothing (or no way) to save.
  // unsavedOnly: the agent is about to quit, which leaves its recovery record
  // as it stands; only a conversation recovery does not hold is saved (one
  // held while recovery was off has no record yet, so it is written now).
  function persistConversation({ unsavedOnly = false } = {}) {
    return persistIdle(ctx.conversation, unsavedOnly);
  }

  // A host post passes the proposed messages so the chat is saved before
  // the report is shown or marked delivered, including with recovery off.
  function persistIdle(messages, unsavedOnly = false) {
    if (!messages.length || ctx.operation) return null;
    const tunables = readTunables().tunables;
    if (tunables.recoveryEnabled) {
      if (unsavedOnly && recorded?.id === ctx.recoveryId && recorded?.conversationId === ctx.conversationId &&
          unchangedSince(recorded, messages) && sessionExists(ctx.recoveryId)) return ctx.recoveryId;
      return checkpoint(tunables, messages) ? ctx.recoveryId : null;
    }
    const save = keptSave();
    if (save && unchangedSince(save, messages)) return save.id;
    try {
      // An automatic save: a later one of the same conversation replaces it
      // (src/sessions.js removeRedundantCopies), a save the user made stays.
      const { id } = saveSession(sessionState(messages), { automatic: true });
      kept = saveMark(id, messages);
      latestId = id;
      return id;
    } catch (err) { ui.activity(`Conversation not saved: ${err.message}`, "warning"); return null; }
  }

  // Names the conversation (title: a name, or null for its first message) or
  // keeps it in History (kept: boolean), and saves it at once when it is idle
  // so History shows the change; a running task's next checkpoint carries it.
  // Returns the session it was saved as, or null.
  function updateConversation({ title, kept: keep } = {}) {
    if (title !== undefined) ctx.conversationTitle = title;
    if (keep !== undefined) ctx.conversationKept = keep === true;
    return persistConversation();
  }

  // Before the first save the recovery id still names the expected file.
  function reopenSessionId() {
    if (!ctx.conversation.length) return null;
    const save = keptSave();
    return save && (latestId === save.id || !sessionExists(ctx.recoveryId)) ? save.id : ctx.recoveryId;
  }

  return { persistConversation, persistIdle, updateConversation, noteConversationSaved, reopenSessionId, releaseCheckpoint, sessionState, savedSessionState, restoreTaskState, checkpoint, checkpointAsync, checkpointTools };
}
