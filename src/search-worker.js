import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { searchFilesTool } from "./file-tools.js";
import { DEFAULT_SEARCH_TIMEOUT_MS } from "./constants.js";

if (!isMainThread) {
  parentPort.postMessage(searchFilesTool(workerData));
}

// A regular expression can consume unbounded CPU inside RegExp.test. Run the
// whole search outside the agent event loop so a deadline can terminate it.
export function boundedSearchFilesTool(args = {}, context = {}) {
  if (context.signal?.aborted) return Promise.resolve({ error: "Search cancelled.", complete: false });
  return new Promise(resolve => {
    const worker = new Worker(new URL(import.meta.url), { workerData: args });
    let finished = false;
    const finish = result => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      context.signal?.removeEventListener("abort", onAbort);
      resolve(result);
    };
    const onAbort = () => { void worker.terminate(); finish({ error: "Search cancelled.", complete: false }); };
    const timer = setTimeout(() => {
      void worker.terminate();
      finish({ error: "Search exceeded its 30 second time budget.", complete: false });
    }, DEFAULT_SEARCH_TIMEOUT_MS);
    context.signal?.addEventListener("abort", onAbort, { once: true });
    worker.once("message", finish);
    worker.once("error", error => finish({ error: error.message, complete: false }));
    worker.once("exit", code => {
      if (code !== 0) finish({ error: `Search worker exited with code ${code}.`, complete: false });
    });
  });
}
