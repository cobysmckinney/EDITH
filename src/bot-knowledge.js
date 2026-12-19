// The main Orion bot owns the original library. Other bots start empty,
// under a folder older releases do not scan. Bind the owner to the async
// work, including tools and background learning, never to the focused tab.
import { AsyncLocalStorage } from "node:async_hooks";
import { join } from "node:path";
import { BOTS_DIR, CONFIG_DIR, MEMORY_DIR, SKILLS_DIR } from "./constants.js";
import { isBotId } from "./bot-tasks.js";

const scope = new AsyncLocalStorage();
const main = Object.freeze({ id: null, memory: MEMORY_DIR, skills: SKILLS_DIR, learning: join(CONFIG_DIR, "learning") });

export function knowledgeFolders(id) {
  if (id === null) return main;
  if (!isBotId(id)) throw new Error("Invalid bot id.");
  const root = join(BOTS_DIR, id);
  return Object.freeze({ id, memory: join(root, "memory"), skills: join(root, "skills"), learning: join(root, "learning") });
}

export const botKnowledge = () => scope.getStore() ?? main;
export const withBotKnowledge = (id, run) => scope.run(knowledgeFolders(id), run);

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
