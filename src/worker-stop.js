// Interrupting Electron's Node bootstrap can leave a locked debug.log in
// the working folder. Settle the caller immediately, but give a starting
// worker a chance to finish bootstrap before terminating its thread.
export function workerStop(worker) {
  let online = false;
  let stopped = false;
  let fallback;

  function done() {
    stopped = true;
    clearTimeout(fallback);
  }

  function terminate() {
    if (stopped) return;
    done();
    void worker.terminate().catch(() => {});
  }

  worker.once("exit", done);
  worker.once("online", () => {
    online = true;
    if (fallback) terminate();
  });
  return () => {
    if (stopped || fallback) return;
    if (online) return terminate();
    // A broken bootstrap must not keep the process alive indefinitely.
    fallback = setTimeout(terminate, 1_000);
    fallback.unref?.();
  };
}
