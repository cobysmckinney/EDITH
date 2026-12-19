// The main Orion bot owns the original library. Other bots start empty,
// under a folder older releases do not scan. Bind the owner to the async
// work, including tools and background learning, never to the focused tab.
import { AsyncLocalStorage } from "node:async_hooks";
import { lstatSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { BOTS_DIR, CONFIG_DIR, MEMORY_DIR, SKILLS_DIR } from "./constants.js";
import { isBotId } from "./bot-tasks.js";
import { DATA_DIR_LABEL } from "./data-dir.js";

const scope = new AsyncLocalStorage();
const main = Object.freeze({ id: null, memory: MEMORY_DIR, skills: SKILLS_DIR, learning: join(CONFIG_DIR, "learning") });

// A bot controls neither its data path nor any link inside it. In
// particular, refuse a junction to another bot's library.
function regularDirectory(path) {
  const stats = lstatSync(path, { throwIfNoEntry: false });
  if (stats && (!stats.isDirectory() || stats.isSymbolicLink())) throw new Error("The bot needs a regular library folder.");
  return Boolean(stats);
}

// Deletion also uses this check. It unlinks a substituted root itself.
export function knowledgeRoot(id) {
  if (!isBotId(id)) throw new Error("Invalid bot id.");
  regularDirectory(BOTS_DIR);
  return join(BOTS_DIR, id);
}

export function knowledgeFolders(id) {
  if (id === null) return main;
  const root = knowledgeRoot(id);
  const folders = { id, root, memory: join(root, "memory"), skills: join(root, "skills"), learning: join(root, "learning") };
  if (regularDirectory(root)) {
    regularDirectory(folders.memory);
    regularDirectory(folders.learning);
    if (regularDirectory(folders.skills)) {
      regularDirectory(join(folders.skills, ".archive"));
      regularDirectory(join(folders.skills, ".history"));
    }
  }
  return Object.freeze(folders);
}

export const botKnowledge = () => scope.getStore() ?? main;
export const withBotKnowledge = (id, run) => scope.run(knowledgeFolders(id), run);

export function skillFolderLabel() {
  const { id } = botKnowledge();
  return id ? `${DATA_DIR_LABEL}/bots/${id}/skills` : `${DATA_DIR_LABEL}/skills`;
}

function regularFile(path) {
  const stats = lstatSync(path, { throwIfNoEntry: false });
  if (stats && (!stats.isFile() || stats.nlink > 1)) throw new Error("The bot needs a regular library file.");
}

// CONFIG_DIR itself may be the compatibility link of an older install.
// Check everything below it, including the original bot's directories,
// again at access time in case a link appeared after the turn began.
export function knowledgeDirectory(path) {
  const { root = CONFIG_DIR } = botKnowledge();
  if (!path.startsWith(root + sep) || resolve(path) !== path) throw new Error("Invalid bot library path.");
  const parts = path.slice(root.length + 1).split(sep);
  if (!["memory", "skills", "learning"].includes(parts[0])) throw new Error("Invalid bot library path.");
  if (root !== CONFIG_DIR && (!regularDirectory(BOTS_DIR) || !regularDirectory(root))) return path;
  let parent = root;
  for (const part of parts) {
    parent = join(parent, part);
    if (!regularDirectory(parent)) break;
  }
  return path;
}

export function knowledgeFile(path, { backup = false } = {}) {
  if (resolve(path) !== path) throw new Error("Invalid bot library path.");
  knowledgeDirectory(dirname(path));
  regularFile(path);
  if (backup) regularFile(path + ".bak");
  return path;
}

// Reuse parsed files across concurrent turns without retaining a separate
// library in memory for every bot ever opened.
export function botCache(create) {
  const recent = new Map();
  return () => {
    const { id } = botKnowledge();
    const value = recent.get(id) ?? create();
    recent.delete(id);
    recent.set(id, value);
    if (recent.size > 8) recent.delete(recent.keys().next().value);
    return value;
  };
}
