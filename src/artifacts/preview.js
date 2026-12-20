import { Worker } from "node:worker_threads";
import { workerStop } from "../worker-stop.js";

const PREVIEW_TIME_MS = 20_000;
const OUTLINE_TIME_MS = 10_000;

// A hard deadline also covers synchronous ZIP/markup parsing. A cancelled
// preview is obsolete, so it has no error page or diagnostic.
export function readPreview({ path, kind, title }, { signal, outline = false, timeoutMs = outline ? OUTLINE_TIME_MS : PREVIEW_TIME_MS } = {}) {
  if (signal?.aborted) return Promise.resolve(null);
  return new Promise(resolve => {
    const failed = { problem: "The file preview could not start or stopped unexpectedly. Reload it to try again." };
    let worker;
    try { worker = new Worker(new URL("./preview-worker.js", import.meta.url), { workerData: { path, kind, title, outline } }); }
    catch { resolve(failed); return; }
    const stop = workerStop(worker);
    let settled = false;
    function finish(value) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      resolve(value);
    }
    function cancel() { stop(); finish(null); }
    const timer = setTimeout(() => {
      stop();
      finish({ problem: "The file takes too long to read for a preview." });
    }, timeoutMs);
    signal?.addEventListener("abort", cancel, { once: true });
    worker.once("message", finish);
    worker.once("error", () => finish(failed));
    worker.once("exit", () => finish(failed));
  });
}
