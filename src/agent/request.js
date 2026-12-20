// The lifecycle of one request (a user turn, /continue, /author-skill,
// /models or /tools test): the operation record, its whole-request
// deadline, telemetry and usage, error reporting, and the final checkpoint.
import { readTunables } from "../config.js";
import { taskOutcome } from "../task-evidence.js";
import { reportIncident } from "../incidents.js";
import { partialOutcome, isSuccess } from "../outcomes.js";

// How long a step may still run once the deadline has passed before the
// request is aborted (a tool or model call that never returns).
export const DEADLINE_GRACE_MS = 5 * 60_000;

// A request's time budget (REQUEST_DEADLINE_MS), counted only while Orion
// works. work() marks a unit of work in flight (a frame's model round, a
// tool call; src/agent/turn-loop.js, src/agent/tool-dispatch.js) and hold()
// a prompt waiting on the user (an approval, a plan, ask_user); each returns
// its release. The clock stops only while every unit in flight is waiting on
// a prompt: a subagent still working beside an open prompt keeps it running
// (#392). When the budget is used up, `expired` turns true and the engine
// wraps up at its next round boundary (frame policy, src/agent/turn-loop.js).
// Only if the request is still running graceMs of working time later is it
// aborted.
export function createRequestDeadline(controller, deadlineMs, { graceMs = Math.min(DEADLINE_GRACE_MS, deadlineMs), now = Date.now } = {}) {
  const minutes = Math.max(1, Math.round(deadlineMs / 60_000));
  let used = 0, since = now(), holds = 0, working = 0, paused = false, timer = null, expired = false, done = false;
  const elapsed = () => used + (paused ? 0 : now() - since);
  function schedule() {
    clearTimeout(timer);
    timer = null;
    if (done || paused) return;
    timer = setTimeout(fire, Math.max(0, (expired ? deadlineMs + graceMs : deadlineMs) - elapsed()));
    timer.unref?.();
  }
  function fire() {
    if (!expired) { expired = true; schedule(); return; }
    done = true;
    controller.abort(new DOMException(`The request passed its ${minutes}-minute deadline (REQUEST_DEADLINE_MS) and a step ` +
      "still had not finished; inspect any in-flight action before retrying.", "TimeoutError"));
  }
  // Stops or restarts the clock after a count changed.
  function update() {
    const waiting = holds > 0 && holds >= working;
    if (waiting === paused) return;
    if (waiting) { used += now() - since; clearTimeout(timer); timer = null; } else since = now();
    paused = waiting;
    schedule();
  }
  // Counts one more of a kind until its release (called at most once).
  function track(change) {
    if (done) return () => {};
    change(1);
    update();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      change(-1);
      if (!done) update();
    };
  }
  schedule();
  return {
    minutes,
    get expired() { return expired; },
    hold: () => track((step) => { holds += step; }),
    work: () => track((step) => { working += step; }),
    clear() { done = true; clearTimeout(timer); timer = null; },
  };
}

// Whether the deadline, not a person, aborted the request (fire, above): a
// step never returned. Nobody stopped that run, so it does not end "Stopped".
const endedByDeadline = (signal) => signal.reason?.name === "TimeoutError";

// How a task turn ended, from its evidence. A subagent that did not report
// complete leaves part of the task undone (src/agent/root-frame.js). This is
// the one outcome the terminal, the desktop chat and a scheduled run's
// report all show. A request the round limit or the time budget wrapped up
// (cutShort) stopped because a limit was reached, not because the work was
// done: it is Partial at best, unless the wrap-up reply itself marked the
// request finished (mark_done, #911).
function taskTurnOutcome(current, evidence) {
  const outcome = current.needsVerification ? current.evidenceOutcome : taskOutcome(evidence);
  const cutShort = Boolean(current.cutShort) && current.doneSignal !== true;
  return current.helpersPartial || cutShort ? partialOutcome(outcome) : outcome;
}

export function installRequests(ctx) {
  const { ui, telemetry, usage, display, isCurrent } = ctx;

  // Only one request runs at a time. Returns true when this one was refused;
  // refused plain text goes back to the input so it is not lost.
  function refuseWhenBusy(raw, isCommand) {
    if (!ctx.operation) return false;
    display("Busy", "A request is active. Use /stop to cancel it and keep earlier messages. Use /new to clear the active message history.");
    if (!isCommand) ui.restoreInput(raw);
    return true;
  }

  function beginOperation() {
    const controller = new AbortController();
    const current = {
      controller,
      generation: ctx.generation,
      id: ++ctx.requestNumber,
      cancelSource: null,
      startedAt: Date.now(),
    };
    ctx.operation = current;
    return current;
  }

  function failureDetail(current, err, cancelled) {
    if (cancelled) return `Request cancelled via ${current.cancelSource}.`;
    // The deadline and the model's idle timeout each say what ran out.
    if (err.name === "TimeoutError") return err.message || "The request exceeded its timeout.";
    if (err.name === "AbortError") return "The connection was interrupted.";
    return err.message;
  }

  // Whether the failed turn had run a tool, or continues a task that did:
  // only then can there be earlier completed edits to speak of.
  function somethingRan(current) {
    const turn = current.turn;
    if (!turn) return false;
    if (turn.ranTools) return true;
    try { return (turn.taskEvidence?.records?.() ?? []).some((record) => record.snapshot().actions.length > 0); } catch { return true; }
  }

  // pausedUntil: the task will continue by itself then (quota-pause.js).
  async function reportFailure(current, err, request, pausedUntil = null) {
    const cancelled = current.controller.signal.aborted && current.cancelSource !== null;
    if (!cancelled && !pausedUntil) reportIncident("request_failed", { error: err, phase: request.kind });
    const detail = failureDetail(current, err, cancelled);
    if (ui.viewMode === "splash") {
      await ui.notice(cancelled ? "Cancelled" : "Request error", detail);
    } else {
      // A chat turn that failed (not one that was stopped, or that pauses
      // until its quota resets) can be tried again: /continue picks the task
      // up through the ordinary request path, with its own retries.
      const retry = !cancelled && !pausedUntil && request.kind === "turn";
      ui.message(cancelled ? "CANCELLED" : "ERROR", detail + (request.userMessage && somethingRan(current) ? "\nIncomplete replies are not saved or executed. Earlier completed edits are not undone." : ""),
        ...(retry ? [{ retry: true }] : []));
    }
    if (pausedUntil) ui.message("SYSTEM", ctx.pauseNotice(pausedUntil));
    ui.activity(`Request ${current.id}: ${detail}`, cancelled || pausedUntil ? "info" : "error");
  }

  // A checkpoint failure must never prevent the operation from ending.
  function checkpointAfter(current) {
    try { ctx.checkpoint(); }
    catch (err) { ui.activity(`Request ${current.id}: recovery checkpoint not saved: ${err.message}`, "warning"); }
  }

  // request: { kind, state, run(current), taskTurn, checkpointAfter, userMessage, linkedTaskId }
  //   kind: telemetry/incident label ("turn", "models", "tool_test", "author_skill", "learn").
  //   taskTurn: the outcome comes from the task's evidence.
  //   checkpointAfter: save recovery when the request ends.
  //   userMessage: a plain user message (adds the incomplete-reply note).
  async function startRequest(request) {
    // Only a continuation will read the paused task's follow-up. A new
    // task or a maintenance request also ends with a desktop "finished"
    // event, which would otherwise return that text after unrelated work.
    const returned = !request.linkedTaskId && ctx.openTask?.outcome === "Paused" &&
      typeof ui.followUp === "function" && ctx.cancelUnreadFollowUp();
    const current = beginOperation();
    const { controller } = current;
    ui.beginRun?.();
    let outcome = "Finished";
    let failure;
    telemetry.requestStarted(current.id, ctx.toolMode, request.kind);
    usage.startTurn();
    ui.activity(`Request ${current.id} started · ${ctx.currentModel()} (${ctx.toolMode} tools)`);
    ui.setState(request.state, true);

    try {
      // Inside the try: a config that cannot be read fails this request and
      // the finally still ends the operation, so the chat does not stay busy.
      current.deadline = createRequestDeadline(controller, readTunables().tunables.requestDeadlineMs);
      await request.run(current);
      if (isCurrent(current)) {
        if (request.taskTurn) outcome = taskTurnOutcome(current, ctx.activeTaskEvidence);
        ui.activity(`Request ${current.id} finished in ${((Date.now() - current.startedAt) / 1000).toFixed(1)}s`);
      }
    } catch (err) {
      // Out of quota everywhere with a known reset: the task pauses and
      // continues by itself then, instead of needing attention.
      const pausedUntil = !controller.signal.aborted && isCurrent(current) ? ctx.pauseForQuota(err, request) ?? null : null;
      outcome = controller.signal.aborted && !endedByDeadline(controller.signal) ? "Stopped" : pausedUntil ? "Paused" : "Needs attention";
      failure = err;
      if (isCurrent(current)) await reportFailure(current, err, request, pausedUntil);
    } finally {
      current.deadline?.clear();
      telemetry.requestFinished(outcome, failure);
      if (isCurrent(current)) {
        // Whether the chat's next plain message continues this task.
        if (request.taskTurn || current.turn) ctx.noteTaskOutcome(outcome);
        // A host with a follow-up composer hands unread text back when the
        // run ends. Other hosts keep it for /continue, as after a crash.
        if (outcome !== "Paused" && typeof ui.followUp === "function") ctx.cancelUnreadFollowUp(request.linkedTaskId);
        if (request.checkpointAfter || returned) checkpointAfter(current);
        ctx.operation = null;
        ui.setState("Ready");
        // done: the model marked the work finished and the request ended as a
        // success (src/agent/mark-done.js); the desktop decides the rest.
        const evidence = (request.taskTurn || current.turn) && ctx.activeTaskEvidence;
        const hasActions = evidence && evidence.records().some(record => record.actions.length || record.archived.length);
        ui.endRun?.(outcome, {
          ...(current.doneSignal === true && isSuccess(outcome) && { done: true }),
          ...(hasActions && { hasActions: true }),
        });
        ui.focusInput();
      }
      // Background work after the request (the learning loop); never awaited.
      try { ctx.requestFinished(request, current, outcome); } catch { /* best effort */ }
    }
  }

  return { refuseWhenBusy, startRequest };
}
