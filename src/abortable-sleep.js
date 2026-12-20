// Waits ms milliseconds, or less when signal aborts. By default the wait
// then rejects with the signal's reason; settle: "resolve" ends it early
// instead, for a poll whose caller checks the signal itself.
export function abortableSleep(ms, signal, { settle = "reject" } = {}) {
  return new Promise((resolve, reject) => {
    const stop = () => (settle === "resolve" ? resolve() : reject(signal.reason ?? new Error("Cancelled.")));
    if (signal?.aborted) { stop(); return; }
    const onAbort = () => { clearTimeout(timer); stop(); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

// Stop waiting for a promise without stopping the underlying work. Observe
// its outcome even if cancellation wins, so a late error is handled.
export function waitOrAbort(promise, signal) {
  if (!signal) return promise;
  const { promise: waiting, resolve, reject } = Promise.withResolvers();
  const stop = () => reject(signal.reason);
  if (signal.aborted) stop();
  else signal.addEventListener("abort", stop, { once: true });
  promise.then(resolve, reject);
  return waiting.finally(() => signal.removeEventListener("abort", stop));
}
