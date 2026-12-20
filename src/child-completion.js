// "exit" ends the command's execution budget. "close" waits for the pipes,
// which a background descendant can keep open even after the command exited.
const PIPE_GRACE_MS = 1_000;

// Watch a spawned process with piped output. Returns a stop function for
// callers that also enforce an output limit while the pipes are draining.
export function watchChild(child, { timeoutMs, signal, terminate, stopGraceMs = 5_000, onFinish }) {
  let exited = false;
  let settled = false;
  let stopped = "";
  let graceTimer;
  const deadline = setTimeout(() => stop("timed_out"), timeoutMs);
  const onAbort = () => stop("cancelled");

  function clearDeadline() {
    clearTimeout(deadline);
    signal?.removeEventListener("abort", onAbort);
  }

  function finish(code, signalName, error) {
    if (settled) return;
    settled = true;
    clearDeadline();
    clearTimeout(graceTimer);
    child.stdout?.destroy?.();
    child.stderr?.destroy?.();
    onFinish({ code, signalName, stopped, error });
  }

  function stop(reason) {
    if (settled || stopped) return;
    stopped = reason;
    if (exited) return;
    clearDeadline();
    // A failed termination request might never produce an exit event.
    graceTimer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch {}
      child.unref?.();
      finish(null, "SIGKILL");
    }, stopGraceMs);
    try { terminate(child); } catch { /* the forced stop is still armed */ }
  }

  child.on("error", (error) => {
    // A kill error is not a failure to start. Keep the original stop reason.
    if (!stopped && !exited) finish(null, null, error);
  });
  child.on("exit", (code, signalName) => {
    if (settled || exited) return;
    exited = true;
    clearDeadline();
    clearTimeout(graceTimer);
    graceTimer = setTimeout(() => finish(code, signalName), PIPE_GRACE_MS);
  });
  child.on("close", (code, signalName) => finish(code, signalName));
  signal?.addEventListener("abort", onAbort, { once: true });
  if (signal?.aborted) onAbort();
  return stop;
}
