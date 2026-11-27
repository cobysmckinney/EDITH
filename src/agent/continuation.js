// Picking an unfinished task up again with a plain message.
//
// When the chat's last task request ended without finishing (stopped, round
// limit or another error, paused on a usage limit, or with open actions:
// Partial, Blocked, Unknown), the host records that task as open. The next
// plain message then continues it, exactly like /continue: same task id,
// plan, loaded workflows, per-task feature state and retry protection, and
// its results stay whole. The host decides from its own recorded outcome,
// never from the message text. A Finished or Verified task, /new and /task
// new close it, so the next message starts a new task.
//
// The UI shows the open task while the chat is idle (ui.setContinuation:
// a chip over the desktop's message box, one line in the terminal), with a
// way to start a new task instead (/task new). The record is saved with the
// session, so a chat reopened after its window closed continues the same way.

export const CONTINUABLE_OUTCOMES = new Set(["Stopped", "Needs attention", "Paused", "Partial", "Blocked", "Unknown"]);
const MAX_OBJECTIVE_CHARS = 200;

// A saved record, kept only for the session's own task.
export function validOpenTask(value, taskId) {
  if (!value || typeof value !== "object" || Array.isArray(value) || typeof taskId !== "string" || value.taskId !== taskId ||
      !CONTINUABLE_OUTCOMES.has(value.outcome)) return null;
  return { taskId: value.taskId, outcome: value.outcome };
}

const objectiveLine = (text) => String(text ?? "").replace(/\s+/g, " ").trim().slice(0, MAX_OBJECTIVE_CHARS);

export function installContinuation(ctx) {
  const { ui } = ctx;
  ctx.openTask = ctx.openTask ?? null;

  function publishContinuation() {
    const open = continuableTaskId() ? ctx.openTask : null;
    ui.setContinuation?.(open ? { objective: objectiveLine(ctx.activeTaskEvidence.objective) || "the earlier task", outcome: open.outcome } : null);
  }

  // The id of the task a plain message continues, or null for a new task.
  function continuableTaskId() {
    const taskId = ctx.activeTaskEvidence?.taskId;
    return taskId && ctx.openTask?.taskId === taskId ? taskId : null;
  }

  // A task request ended with this outcome.
  function noteTaskOutcome(outcome) {
    const taskId = ctx.activeTaskEvidence?.taskId;
    ctx.openTask = taskId && CONTINUABLE_OUTCOMES.has(outcome) ? { taskId, outcome } : null;
    publishContinuation();
  }

  // /task new: the next message starts a new task.
  function closeOpenTask() {
    const had = continuableTaskId() !== null;
    ctx.openTask = null;
    publishContinuation();
    return had;
  }

  function restoreOpenTask(saved = {}) {
    ctx.openTask = validOpenTask(saved.openTask, ctx.activeTaskEvidence?.taskId);
    publishContinuation();
  }

  Object.assign(ctx, { continuableTaskId, noteTaskOutcome, closeOpenTask, restoreOpenTask, publishContinuation });
}
