// Session state snapshots and crash-recovery checkpoints. A checkpoint saves
// the conversation and task state atomically at tool and turn boundaries so a
// crash never presents a possibly-run operation as not executed.
import { saveRecovery, releaseRecovery } from "../sessions.js";
import { toolResultMessage } from "../protocol.js";
import { reportIncident } from "../incidents.js";
import { createTaskEvidence } from "../task-evidence.js";

export function installRecovery(ctx) {
  const { ui, dependencies, recoveryOwner, activeSkills } = ctx;

  function releaseCheckpoint() {
    try { releaseRecovery(ctx.recoveryId, recoveryOwner); }
    catch (err) { ui.activity(`Recovery release failed: ${err.message}`); }
  }

  function sessionState(messages = ctx.conversation) {
    return { messages, model: process.env.MODEL || "", toolMode: ctx.toolMode, conversationId: ctx.conversationId, plan: ctx.plan, activeSkills: [...activeSkills],
      taskEvidence: ctx.activeTaskEvidence?.snapshot() ?? null, taskUpdate: ctx.latestTaskUpdate, taskWorkspace: ctx.taskWorkspace, taskBatch: ctx.taskBatch };
  }

  function restoreTaskState(saved = {}) {
    ctx.activeTaskEvidence = saved.taskEvidence ? createTaskEvidence(saved.taskEvidence.taskId, saved.taskEvidence) : null;
    ctx.taskBatch = saved.taskBatch?.taskId === ctx.activeTaskEvidence?.taskId ? saved.taskBatch : null;
    ctx.taskWorkspace = saved.taskWorkspace?.taskId === ctx.activeTaskEvidence?.taskId ? saved.taskWorkspace : null;
    ctx.plan = ctx.taskWorkspace?.plan ?? (ctx.activeTaskEvidence ? [] : (Array.isArray(saved.plan) ? saved.plan : []));
    activeSkills.clear();
    for (const name of ctx.taskWorkspace?.methods.map(method => method.name) ?? (ctx.activeTaskEvidence ? [] : (saved.activeSkills ?? []))) activeSkills.add(name);
    ctx.queuedImages = [];
    ctx.latestTaskUpdate = saved.taskUpdate ?? null;
    ui.setPlan?.(ctx.plan);
  }

  function checkpoint(tunables, messages = ctx.conversation) {
    if (!tunables.recoveryEnabled) return true;
    try {
      (dependencies.saveRecovery ?? saveRecovery)(sessionState(messages), ctx.recoveryId, recoveryOwner);
      return true;
    } catch (err) {
      ui.message("RECOVERY ERROR", `${err.message}\nRecovery was not saved. Mutating operations require a successful pre-dispatch checkpoint while recovery is enabled.`);
      ui.activity(`Recovery checkpoint failed: ${err.message}`);
      reportIncident("recovery_checkpoint_failed", { error: err, phase: "checkpoint" });
      return false;
    }
  }

  // Snapshot-only uncertainty: pending operations are never presented as known
  // not-executed after a crash that might have happened during their dispatch.
  function checkpointTools(tunables, history, tools, resultStart, nextIndex, mode) {
    const snapshot = history.slice();
    for (let index = nextIndex; index < tools.length; index++) {
      snapshot[resultStart + index] = toolResultMessage(tools[index], {
        error: "Recovery boundary: execution outcome unconfirmed. This operation may or may not have run. Inspect state before retrying; do not replay saved requests.",
        outcome_unknown: true,
      }, mode);
    }
    return checkpoint(tunables, snapshot);
  }

  Object.assign(ctx, { releaseCheckpoint, sessionState, restoreTaskState, checkpoint, checkpointTools });
}
