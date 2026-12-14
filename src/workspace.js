// The directory an agent works in. By default that is the directory Wingman was
// started from (process.cwd()). A chat can choose its own folder instead; since
// several chats share one process, the choice travels with the agent's async
// context rather than with the process.
//
// An agent owns one holder ({ directory: string | null, conversationId }) and runs its work
// inside runInWorkspace(holder, ...). Tools, the shell, approvals and the
// model's context read workspaceDirectory(). The holder is read at call time,
// so work that began before the folder changed sees the new folder.
import { AsyncLocalStorage } from "node:async_hooks";
import { statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";

export const MAX_DIRECTORY_CHARS = 4096;

const scope = new AsyncLocalStorage();

export function workspaceDirectory() {
  return scope.getStore()?.directory || process.cwd();
}

// True when the running agent works in a folder its user chose.
export function hasChosenDirectory() {
  return Boolean(scope.getStore()?.directory);
}

// The conversation the running agent works in, or null outside an agent.
// Its saved tool results (tool-results/<id>/, src/result-store.js) are the
// only ones its file tools may read (src/paths.js).
export function workspaceConversation() {
  const id = scope.getStore()?.conversationId;
  return typeof id === "string" && id ? id : null;
}

export function runInWorkspace(holder, run) {
  return scope.run(holder, run);
}

// A saved or requested folder as a normalized absolute path, or null when it
// is not one. Does not touch the disk.
export function normalizeDirectory(value) {
  if (typeof value !== "string" || !value.trim() || value.length > MAX_DIRECTORY_CHARS || value.includes("\0")) return null;
  return isAbsolute(value) ? resolve(value) : null;
}

export function isExistingDirectory(path) {
  try { return statSync(path).isDirectory(); } catch { return false; }
}

// The folder to work in; throws when it cannot be used.
export function checkDirectory(value) {
  const directory = normalizeDirectory(value);
  if (!directory) throw new Error("Choose a folder by its full path.");
  if (!isExistingDirectory(directory)) throw new Error(`That folder does not exist or is not a folder: ${directory}`);
  return directory;
}
