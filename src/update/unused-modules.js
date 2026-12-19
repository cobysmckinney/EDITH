import { readdirSync, unlinkSync } from "node:fs";
import { removeTreeSync } from "../core/remove-tree.js";
import { join } from "node:path";
import { isPlainDirectory } from "./versions.js";

// Packages npm installs that Orion never runs, removed from node_modules
// after npm ci. The Claude Agent SDK's optional dependencies are Claude Code
// itself, about 400 MB for each platform: Orion starts the user's own
// Claude Code instead (#811, src/model-runtimes/claude-code.js).
// @napi-rs/canvas is an optional dependency of pdfjs-dist for drawing pages:
// Orion reads a PDF's text and never draws one (src/pdf-worker.js), and the
// package is 38 MB of native code on Windows.
export const UNUSED_PACKAGES = Object.freeze([{ scope: "@anthropic-ai", prefix: "claude-agent-sdk-" }, { scope: "@napi-rs", prefix: "canvas" }]);

// Files Node.js never loads from node_modules: source maps, and TypeScript
// declarations and sources (Node.js refuses to run TypeScript from there).
// They were more than half of the files in the dependencies archive, and a
// network that unpacks an archive to scan it takes that much longer over it.
const UNUSED_FILE = /\.map$|\.[cm]?ts$/;

// A linked node_modules or scope can point to a different installation.
export function unusedModuleNames(nodeModules) {
  if (!isPlainDirectory(nodeModules)) return [];
  const names = [];
  for (const { scope, prefix } of UNUSED_PACKAGES) {
    const folder = join(nodeModules, scope);
    if (!isPlainDirectory(folder)) continue;
    for (const name of readdirSync(folder)) {
      if (name.startsWith(prefix)) names.push(`${scope}/${name}`);
    }
  }
  return names;
}

// A checkout can restrict removal to packages matching its lockfile. Keep
// npm's hidden lockfile so it can see the changed folders next time.
export function removeUnusedModules(nodeModules, { only } = {}) {
  const removed = [];
  for (const name of unusedModuleNames(nodeModules)) {
    if (only && !only.has(name)) continue;
    removeTreeSync(join(nodeModules, name), { maxRetries: 5 });
    removed.push(name);
  }
  return removed;
}

// Removes the files UNUSED_FILE names from the node_modules folder, never
// going through a link; returns how many it removed.
export function removeUnusedFiles(nodeModules) {
  if (!isPlainDirectory(nodeModules)) return 0;
  let removed = 0;
  for (const entry of readdirSync(nodeModules, { withFileTypes: true })) {
    const path = join(nodeModules, entry.name);
    if (entry.isDirectory()) removed += removeUnusedFiles(path);
    else if (entry.isFile() && UNUSED_FILE.test(entry.name)) { unlinkSync(path); removed++; }
  }
  return removed;
}
