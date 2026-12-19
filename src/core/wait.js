// A deadline stops waiting, without cancelling the operation. Failures
// before the deadline still reach the caller. Never leave a timer behind.
export async function settlesWithin(promise, ms) {
  let timer;
  const expired = new Promise((resolve) => { timer = setTimeout(() => resolve(false), ms); });
  try { return await Promise.race([promise.then(() => true), expired]); } finally { clearTimeout(timer); }
}

// An interrupted delay rejects with the caller's original reason.
export const pause = (ms, signal) => new Promise((done, fail) => {
  if (signal?.aborted) { fail(signal.reason); return; }
  const timer = setTimeout(() => { signal?.removeEventListener("abort", stop); done(); }, ms);
  const stop = () => { clearTimeout(timer); fail(signal.reason); };
  signal?.addEventListener("abort", stop, { once: true });
});
