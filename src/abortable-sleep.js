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
