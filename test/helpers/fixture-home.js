// Fixtures for test files that start processes (PowerShell, workers, agents).
// Opt in per file; nothing here is required.
//
// fixtureHome: an isolated HOME (and USERPROFILE) in a new temporary folder,
// set before the file imports src/ (constants.js reads the home folder when
// it loads). After the file's tests it quits the agents it was given, runs
// the file's teardowns, restores the working folder and environment, and
// removes the folder with retries.
//
// On Windows a child process that has just exited, or one still shutting
// down, can hold a file open briefly. Retry on EPERM and EBUSY.
import { after } from "node:test";
import fs, { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTreeSync } from "../../src/core/remove-tree.js";

export const CLEANUP_RETRIES = Object.freeze({ maxRetries: 10, retryDelay: 200 });

// Use the same offline provider whether the test reads the environment or config.
export const modelEnv = Object.freeze({
  API_URL: "https://fixture.invalid/v1",
  API_KEY: "fixture-not-a-secret",
  MODEL: "fixture",
  TOOL_MODE: "native",
});
export const baseConfig = Object.entries(modelEnv).map(([key, value]) => `${key}=${value}\n`).join("");

export function agentFixture(name) {
  return fixtureHome(name, { workspace: true, env: modelEnv });
}

export function fileWriter(folder) {
  return (name, content) => {
    const path = join(folder, name);
    writeFileSync(path, content);
    return path;
  };
}

// Named imports must see both the spy and its restoration.
export function spyOnFs(t, name) {
  const spy = t.mock.method(fs, name);
  syncBuiltinESMExports();
  return { spy, restore() { spy.mock.restore(); syncBuiltinESMExports(); } };
}

// Removes a folder (or file) and everything in it, retrying while Windows
// still holds it, and read-only files included (removeTreeSync). A path that
// is already gone is fine.
export function removeTree(path) {
  removeTreeSync(path, CLEANUP_RETRIES);
}

// A new folder in the temporary folder, by its real path (Windows may give
// tmpdir() as a short 8.3 name). Removed with retries after the test t, or
// after the file's tests when t is omitted.
export function temporaryFolder(prefix, t) {
  const path = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  (t ? t.after.bind(t) : after)(() => removeTree(path));
  return path;
}

// name: a short label for the folder (orion-<name>-XXXXXX).
// workspace: true changes to <root>/workspace, "home" to <home>/workspace.
// env: more variables to set, restored afterwards with the rest.
// Returns { root, home, workspace, quitAfter(agent), teardown(fn) }.
export function fixtureHome(name, { workspace = false, env = {} } = {}) {
  const savedEnv = { ...process.env };
  const savedCwd = process.cwd();
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), `orion-${name}-`)));
  const home = join(root, "home");
  mkdirSync(home);
  // With USERPROFILE pointing here, Windows PowerShell keeps its module
  // analysis cache under AppData\Local; when that folder is missing it writes
  // the cache relative to the current folder instead (e.g. src/Microsoft).
  if (process.platform === "win32") mkdirSync(join(home, "AppData", "Local"), { recursive: true });
  const workspacePath = workspace ? join(workspace === "home" ? home : root, "workspace") : null;
  if (workspacePath) mkdirSync(workspacePath);
  // An inherited data-folder override would take priority over this home.
  delete process.env.ORION_HOME;
  delete process.env.WINGMAN_HOME;
  Object.assign(process.env, { HOME: home, USERPROFILE: home }, env);
  if (workspacePath) process.chdir(workspacePath);

  const agents = new Set();
  const teardowns = [];
  after(async () => {
    const failures = [];
    // Agents first: quitting one ends its shell sessions and workers, which
    // may hold files in the folder.
    for (const agent of agents) {
      try { await agent.quit(); } catch (error) { failures.push(error); }
    }
    for (const teardown of teardowns.reverse()) {
      try { await teardown(); } catch (error) { failures.push(error); }
    }
    process.chdir(savedCwd);
    for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
    Object.assign(process.env, savedEnv);
    removeTree(root);
    if (failures.length) throw failures.length === 1 ? failures[0] : new AggregateError(failures, "fixture teardown failed");
  });

  return {
    root,
    home,
    workspace: workspacePath,
    // Quits the agent after the file's tests (quit is idempotent, so a test
    // may also quit it itself). Returns the agent.
    quitAfter(agent) { agents.add(agent); return agent; },
    // Runs fn after the agents quit and before the folder is removed; the
    // last one added runs first. Use it for anything that holds files in the
    // folder (a parse worker, a shell session), rather than a separate
    // after(), which node:test would run after this file's cleanup.
    teardown(fn) { teardowns.push(fn); },
  };
}
