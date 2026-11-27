// The lifecycle of one request (a user turn, /continue, /author-skill,
// /models or /tools test): the operation record, its whole-request
// deadline, telemetry and usage, error reporting, and the final checkpoint.
import { readTunables } from "../config.js";
import { taskOutcome, TaskEvidenceCapacityError } from "../task-evidence.js";
import { reportIncident } from "../incidents.js";

export function installRequests(ctx) {
  const { ui, telemetry, usage, display, isCurrent } = ctx;

  // Only one request runs at a time. Returns true when this one was refused;
  // refused plain text goes back to the input so it is not lost.
  function refuseWhenBusy(raw, isCommand) {
    if (!ctx.operation) return false;
    display("Busy", "A request is active. Use /stop to cancel it or /new to start fresh.");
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

  function startDeadline(controller) {
    const deadlineMs = readTunables().tunables.requestDeadlineMs;
    const deadlineTimer = setTimeout(() => controller.abort(new DOMException(
      `The request exceeded its ${Math.round(deadlineMs / 60_000)}-minute deadline (REQUEST_DEADLINE_MS); inspect any in-flight action before retrying.`, "TimeoutError")), deadlineMs);
    deadlineTimer.unref?.();
    return deadlineTimer;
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
    try { return (turn.taskEvidence?.snapshot?.().actions.length ?? 0) > 0; } catch { return true; }
  }

  // pausedUntil: the task will continue by itself then (quota-pause.js).
  async function reportFailure(current, err, request, pausedUntil = null) {
    const cancelled = current.controller.signal.aborted && current.cancelSource !== null;
    if (!cancelled && !pausedUntil) reportIncident("request_failed", { error: err, phase: request.kind });
    const detail = failureDetail(current, err, cancelled);
    if (ui.viewMode === "splash") {
      await ui.notice(cancelled ? "Cancelled" : "Request error", detail);
    } else {
      ui.message(cancelled ? "CANCELLED" : "ERROR", detail + (request.userMessage && somethingRan(current) ? "\nIncomplete replies are not saved or executed. Earlier completed edits are not undone." : ""));
    }
    if (pausedUntil) ui.message("SYSTEM", ctx.pauseNotice(pausedUntil));
    ui.activity(`Request ${current.id}: ${detail}`, cancelled || pausedUntil ? "info" : "error");
  }

  // request: { kind, state, run(current), taskTurn, checkpointAfter, userMessage }
  //   kind: telemetry/incident label ("turn", "models", "tool_test", "author_skill", "learn").
  //   taskTurn: the outcome comes from the task's evidence.
  //   checkpointAfter: save recovery when the request ends.
  //   userMessage: a plain user message (adds the incomplete-reply note).
  async function startRequest(request) {
    const current = beginOperation();
    const { controller } = current;
    const deadlineTimer = startDeadline(controller);
    ui.beginRun?.();
    let outcome = "Finished";
    let failure;
    telemetry.requestStarted(current.id, ctx.toolMode, request.kind);
    usage.startTurn();
    ui.activity(`Request ${current.id} started · ${ctx.currentModel()} (${ctx.toolMode} tools)`);
    ui.setState(request.state, true);

    try {
      await request.run(current);
      if (isCurrent(current)) {
        if (request.taskTurn) outcome = current.needsVerification ? current.evidenceOutcome : taskOutcome(ctx.activeTaskEvidence);
        ui.activity(`Request ${current.id} finished in ${((Date.now() - current.startedAt) / 1000).toFixed(1)}s`);
      }
    } catch (err) {
      // Out of quota everywhere with a known reset: the task pauses and
      // continues by itself then, instead of needing attention.
      const pausedUntil = !controller.signal.aborted && isCurrent(current) ? ctx.pauseForQuota?.(err, request) ?? null : null;
      outcome = controller.signal.aborted ? "Stopped" : pausedUntil ? "Paused" : err instanceof TaskEvidenceCapacityError && ctx.activeTaskEvidence
        ? taskOutcome(ctx.activeTaskEvidence) : "Needs attention";
      failure = err;
      if (isCurrent(current)) await reportFailure(current, err, request, pausedUntil);
    } finally {
      clearTimeout(deadlineTimer);
      telemetry.requestFinished(outcome, failure);
      if (isCurrent(current)) {
        if (request.checkpointAfter) ctx.checkpoint(current.tunables ?? readTunables().tunables);
        ctx.operation = null;
        ui.setState("Ready");
        ui.endRun?.(outcome);
        ui.focusInput();
      }
      // Background work after the request (the learning loop); never awaited.
      try { ctx.requestFinished?.(request, current, outcome); } catch { /* best effort */ }
    }
  }

  Object.assign(ctx, { refuseWhenBusy, startRequest });
}
