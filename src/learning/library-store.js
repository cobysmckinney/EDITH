// A suspended review or an editor waiting on another process must not
// recreate a deleted bot's library. Writers and deletion share a short
// lock beside the directory. A writer checks the owner *under* that lock.
import { defineStore } from "../core/store.js";
import { withStoreLock, withStoreLockAsync } from "../store-file.js";
import { intactJobs } from "../schedule.js";
import { isBotJob } from "../bot-tasks.js";
import { botKnowledge, knowledgeFile, knowledgeFolders } from "../bot-knowledge.js";

// A replacement can touch two records (retiring a memory, converting a
// text skill). The nested write is synchronous and holds its own file lock.
const changing = new Set();

function changeLibrary(id, change) {
  if (!intactJobs()?.some(job => job.id === id && isBotJob(job))) throw new Error("That bot is unavailable.");
  knowledgeFolders(id);
  changing.add(id);
  try { return change(); }
  finally { changing.delete(id); }
}

export function libraryStore(options) {
  const { id, root } = botKnowledge();
  if (id === null) return defineStore(options);
  const store = defineStore({ ...options, path: () => knowledgeFile(options.path, { backup: true }) });
  const write = change => changing.has(id) ? change() : withStoreLock(root, () => changeLibrary(id, change));
  return {
    read: store.read,
    remove: () => write(store.remove),
    update: (change, settings) => write(() => store.update(change, settings)),
    // Wait for other bot writes off the main thread. Never wait on the
    // inner lock or hold the outer one across an await.
    updateAsync: (change, settings) => withStoreLockAsync(root, () => changeLibrary(id,
      () => store.update(change, { ...settings, waitMs: 0 })), settings),
  };
}
