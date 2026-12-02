// The windows that are Wingman's own, across every Wingman process on this
// computer.
//
// The desktop app's window holds controls only the user operates: approval
// prompts, the Foreground switch, the Browser panel's certificate choice. The
// computer tool therefore never lists or acts on it. The process that owns
// the window knows its pids, but a scheduled run, the scheduler and the
// terminal are other processes. So the owner records its pids in
// ~/.edith/own-windows/<pid>.json, and every process's Cua filter
// (src/computer/cua.js) reads the records of the owners still running.
import { mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_DIR } from "../constants.js";
import { processAlive, PROCESS_STARTED_AT } from "../process-owner.js";

export const OWN_WINDOWS_DIR = join(CONFIG_DIR, "own-windows");
const RECORD_NAME = /^([1-9]\d{0,15})\.json$/;
const isPid = (value) => Number.isSafeInteger(value) && value > 0;
const forgottenOnExit = new Set();

function remove(path) {
  try { unlinkSync(path); } catch { /* already gone */ }
}

function forgetOnExit(path) {
  if (forgottenOnExit.has(path)) return;
  forgottenOnExit.add(path);
  process.once("exit", () => remove(path));
}

// Records the pids whose windows belong to this process (itself included)
// until it exits. Throws when the record cannot be written: other Wingman
// processes then cannot know these windows are Wingman's.
export function recordOwnWindowPids(pids, { directory = OWN_WINDOWS_DIR, pid = process.pid, startedAt = PROCESS_STARTED_AT } = {}) {
  const path = join(directory, `${pid}.json`);
  mkdirSync(directory, { recursive: true });
  writeFileSync(path, JSON.stringify({ pid, startedAt, pids: [...new Set([pid, ...pids.filter(isPid)])] }), { mode: 0o600 });
  if (pid === process.pid) forgetOnExit(path);
}

function recordNames(directory) {
  try { return readdirSync(directory).filter((name) => RECORD_NAME.test(name)); }
  catch (error) {
    // No Wingman process has ever recorded a window.
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

function readRecord(path) {
  try {
    const record = JSON.parse(readFileSync(path, "utf8"));
    return record && typeof record === "object" ? record : null;
  } catch { return null; }
}

// Every pid a running Wingman process recorded as owning its windows. The
// file name is the owner's pid, so a record that cannot be read (it is being
// written) still hides its owner. Records of owners that have exited are
// removed. Throws when the records cannot be listed: the caller must then
// refuse, since it cannot tell which windows are Wingman's.
export function recordedOwnWindowPids({ directory = OWN_WINDOWS_DIR, alive = processAlive } = {}) {
  const pids = new Set();
  for (const name of recordNames(directory)) {
    const owner = Number(RECORD_NAME.exec(name)[1]);
    const path = join(directory, name);
    const record = readRecord(path);
    if (!isPid(owner) || !alive(owner, record?.startedAt)) { remove(path); continue; }
    pids.add(owner);
    for (const pid of Array.isArray(record?.pids) ? record.pids : []) if (isPid(pid)) pids.add(pid);
  }
  return pids;
}
