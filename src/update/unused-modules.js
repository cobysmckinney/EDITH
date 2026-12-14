import { existsSync, readdirSync } from "node:fs";
import { removeTreeSync } from "../core/remove-tree.js";
import { join } from "node:path";

// Packages npm installs that Wingman never runs, removed from node_modules
// after npm ci. The Claude Agent SDK's optional dependencies are Claude Code
// itself, about 400 MB for each platform: Wingman starts the user's own
// Claude Code instead (#811, src/model-runtimes/claude-code.js).
export const UNUSED_PACKAGES = Object.freeze([{ scope: "@anthropic-ai", prefix: "claude-agent-sdk-" }]);

// Removes UNUSED_PACKAGES from the node_modules folder; returns the names it
// removed. npm's hidden lockfile (.package-lock.json) is left: npm sees that
// the folders changed and reads the tree again.
export function removeUnusedModules(nodeModules) {
  const removed = [];
  for (const { scope, prefix } of UNUSED_PACKAGES) {
    const folder = join(nodeModules, scope);
    if (!existsSync(folder)) continue;
    for (const name of readdirSync(folder)) {
      if (!name.startsWith(prefix)) continue;
      removeTreeSync(join(folder, name), { maxRetries: 5 });
      removed.push(`${scope}/${name}`);
    }
  }
  return removed;
}
