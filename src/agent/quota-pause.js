// Pausing a task on a usage limit instead of failing it. When every provider
// for the model is out of quota and EDITH knows when one resets (the
// provider said so, or it was switched off until then), the request ends as
// "Paused" and the task continues by itself shortly after the reset, as an
// explicitly linked /continue of the same task: its recorded actions and
// unknown effects carry over, and nothing that already ran is replayed.
//
// The pause is cancelled by anything the user does in the chat (a message,
// a command, /stop, /new) and by closing it. Unattended (scheduled) runs never
// pause: nobody would see the result, and their own schedule retries them.
import { untilLabel } from "../usage-limits.js";

// Longer than this, the user decides when to continue.
export const MAX_PAUSE_MS = 12 * 3_600_000;
// Automatic continuations per task, so a limit that keeps coming back cannot
// keep spending.
export const MAX_AUTO_RESUMES = 3;
// After the reset, so a provider's clock running slightly late does not fail
// the first request again.
export const RESUME_GRACE_MS = 60_000;
export const RESUME_TEXT = "The model's usage limit has reset, so EDITH continued this task automatically. " +
  "Continue from where it stopped. Do not repeat actions that already completed; check uncertain ones first.";

export function installQuotaPause(ctx) {
  const { ui } = ctx;
  let pending = null;
  let resuming = false;
  const resumes = new Map();
  const headless = () => ctx.dependencies?.headless === true || ui.headless === true;

  // Returns the time the task will continue, or null when it will not pause.
  function pauseForQuota(error, request, now = Date.now()) {
    const at = error?.resumeAt;
    if (!error?.usageLimit || !(at instanceof Date) || !Number.isFinite(at.getTime()) || !request?.taskTurn || headless()) return null;
    const taskId = ctx.activeTaskEvidence?.taskId;
    if (!taskId) return null;
    const delay = Math.max(1_000, at.getTime() - now + RESUME_GRACE_MS);
    if (delay > MAX_PAUSE_MS || (resumes.get(taskId) ?? 0) >= MAX_AUTO_RESUMES) return null;
    cancelPendingResume();
    const job = { taskId, generation: ctx.generation, at: new Date(now + delay) };
    job.timer = setTimeout(() => resume(job), delay);
    job.timer.unref?.();
    pending = job;
    return job.at;
  }

  function resume(job) {
    if (pending !== job) return;
    pending = null;
    // The conversation moved on, or a request is already running.
    if (ctx.closed || ctx.generation !== job.generation || ctx.activeTaskEvidence?.taskId !== job.taskId || ctx.operation) return;
    resumes.set(job.taskId, (resumes.get(job.taskId) ?? 0) + 1);
    ui.message("SYSTEM", "The usage limit has reset. Continuing the paused task.");
    resuming = true;
    try { ctx.submit(`/continue ${job.taskId} ${RESUME_TEXT}`); }
    finally { resuming = false; }
  }

  // Anything the user does replaces the automatic continuation. Returns
  // true when one was pending.
  function cancelPendingResume() {
    if (!pending || resuming) return false;
    clearTimeout(pending.timer);
    pending = null;
    return true;
  }

  // The notice shown with the error when a task pauses.
  function pauseNotice(at) {
    return `EDITH paused this task and will continue it automatically at ${untilLabel(at.toISOString())}, ` +
      "when the usage limit resets. A message from you continues it now instead; /stop cancels the automatic continuation.";
  }

  Object.assign(ctx, { pauseForQuota, cancelPendingResume, pauseNotice });
  Object.defineProperty(ctx, "pendingResume", {
    get: () => (pending ? { taskId: pending.taskId, at: pending.at } : null), configurable: true,
  });
}
