import { existsSync, readdirSync, unlinkSync } from "node:fs";
import { removeTreeSync } from "../core/remove-tree.js";
import { join } from "node:path";

// Packages npm installs that Wingman never runs, removed from node_modules
// after npm ci. The Claude Agent SDK's optional dependencies are Claude Code
// itself, about 400 MB for each platform: Wingman starts the user's own
// Claude Code instead (#811, src/model-runtimes/claude-code.js).
// @napi-rs/canvas is an optional dependency of pdfjs-dist for drawing pages:
// Wingman reads a PDF's text and never draws one (src/pdf-worker.js), and the
// package is 38 MB of native code on Windows.
export const UNUSED_PACKAGES = Object.freeze([{ scope: "@anthropic-ai", prefix: "claude-agent-sdk-" }, { scope: "@napi-rs", prefix: "canvas" }]);

// Files Node.js never loads from node_modules: source maps, and TypeScript
// declarations and sources (Node.js refuses to run TypeScript from there).
// They were more than half of the files in the dependencies archive, and a
// network that unpacks an archive to scan it takes that much longer over it.
const UNUSED_FILE = /\.map$|\.[cm]?ts$/;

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

// Removes the files UNUSED_FILE names from the node_modules folder, never
// going through a link; returns how many it removed.
export function removeUnusedFiles(nodeModules) {
  if (!existsSync(nodeModules)) return 0;
  let removed = 0;
  for (const entry of readdirSync(nodeModules, { withFileTypes: true })) {
    const path = join(nodeModules, entry.name);
    if (entry.isDirectory()) removed += removeUnusedFiles(path);
    else if (entry.isFile() && UNUSED_FILE.test(entry.name)) { unlinkSync(path); removed++; }
  }
  return removed;
}
