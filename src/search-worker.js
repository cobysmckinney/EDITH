import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { workerStop } from "./worker-stop.js";
import { searchFilesTool, findFilesTool } from "./file-tools.js";
import { DEFAULT_SEARCH_TIMEOUT_MS } from "./constants.js";
import { workspaceDirectory, hasChosenDirectory, runInWorkspace, workspaceConversation } from "./workspace.js";
import { botKnowledge, withBotKnowledge } from "./bot-knowledge.js";

const WORKER_TOOLS = { search: searchFilesTool, find: findFilesTool };

if (!isMainThread) {
  // The chat's folder travels with the caller's async context, which a new
  // thread does not have. Without it a missing or relative path would mean
  // the directory Orion was started from, unlike in every other file tool.
  const search = () => withBotKnowledge(workerData.botId, () => WORKER_TOOLS[workerData.tool](workerData.args));
  // So is the conversation, whose saved tool results alone it may read.
  parentPort.postMessage(runInWorkspace({ directory: workerData.directory, conversationId: workerData.conversationId }, search));
}

// A regular expression can consume unbounded CPU inside RegExp.test, and a
// large directory walk is synchronous. Run both outside the agent event loop
// (the Electron main process) so a hard deadline can terminate them. The tools
// stop themselves earlier (SEARCH_WORK_BUDGET_MS) to return partial results;
// this kill timer only fires when they cannot.
function runInWorker(tool, args, context, label) {
  if (context.signal?.aborted) return Promise.resolve({ error: `${label} cancelled.`, complete: false });
  return new Promise(resolve => {
    const directory = hasChosenDirectory() ? workspaceDirectory() : null;
    const worker = new Worker(new URL(import.meta.url), {
      workerData: { tool, args, directory, conversationId: workspaceConversation(), botId: botKnowledge().id },
    });
    const stop = workerStop(worker);
    let finished = false;
    const finish = result => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      context.signal?.removeEventListener("abort", onAbort);
      resolve(result);
    };
    const onAbort = () => { stop(); finish({ error: `${label} cancelled.`, complete: false }); };
    const timer = setTimeout(() => {
      stop();
      finish({ error: `${label} exceeded its ${DEFAULT_SEARCH_TIMEOUT_MS / 1000} second time budget.`, complete: false });
    }, DEFAULT_SEARCH_TIMEOUT_MS);
    context.signal?.addEventListener("abort", onAbort, { once: true });
    worker.once("message", finish);
    worker.once("error", error => finish({ error: error.message, complete: false }));
    worker.once("exit", code => {
      if (code !== 0) finish({ error: `${label} worker exited with code ${code}.`, complete: false });
    });
  });
}

export function boundedSearchFilesTool(args = {}, context = {}) {
  return runInWorker("search", args, context, "Search");
}

export function boundedFindFilesTool(args = {}, context = {}) {
  return runInWorker("find", args, context, "File search");
}
