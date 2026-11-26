// Chats that keep working after their window closed. The closed window's
// process (it may be an older release, after an update) records them in
// ~/.edith/background/<pid>.json; a newer window reads that to show them as
// "finishing in the background" and opens each one once its task ends.
//
//   <pid>.json  { pid, startedAt, beat, chats: [{ id, sessionId, done, reason }] }
//               written only by that process; beat changes each time it
//               writes, and it writes every few seconds while it works
//   <pid>.stop  chat ids a window asked to stop; written only by windows
//
// Records hold chat ids and recovery ids, never conversation content. A
// record outlives its process so the last results are not missed; whoever
// reads it after the process exited removes it.
//
// Whether that process still runs is asked of its PID, and a PID can be given
// to another program once the process is gone. A record whose heartbeat stops
// changing is therefore taken as dead even though its PID answers. A record
// without a heartbeat (written by an older release) is judged by its PID alone.
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_DIR } from "../constants.js";
import { PROCESS_STARTED_AT, processAlive } from "../process-owner.js";

export const BACKGROUND_DIR = join(CONFIG_DIR, "background");
const CHAT_ID = /^chat-[0-9a-f]{12}$/;
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/;
// Why a background task ended early: it needed an answer, or was stopped.
const REASONS = new Set(["needs_answer", "stopped"]);
// How often a process finishing chats rewrites its record, and how long a
// window keeps reading an unchanged heartbeat before it gives the record up.
export const HEARTBEAT_MS = 5000;
export const STALE_AFTER_MS = 60_000;
// It takes at least this many reads: the time between two reads counts for no
// more than its share (5 s of the minute). A computer that slept, or a
// process held up for a while, wakes the writer and the reader together, and
// the time in between is not evidence that the writer is gone.
const MIN_STALE_READS = 12;

function writeAtomic(path, value) {
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 });
  renameSync(temporary, path);
}

function readJson(path) {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; }
}

function cleanChats(value) {
  return (Array.isArray(value) ? value : []).filter((entry) => CHAT_ID.test(entry?.id ?? "")).slice(0, 64).map((entry) => ({
    id: entry.id, sessionId: SESSION_ID.test(entry.sessionId ?? "") ? entry.sessionId : null, done: entry.done === true,
    reason: REASONS.has(entry.reason) ? entry.reason : null,
  }));
}

// staleAfterMs, now: see heartbeatStopped (tests shorten the first).
export function createBackgroundRegistry({ directory = BACKGROUND_DIR, pid = process.pid, startedAt = PROCESS_STARTED_AT, alive = processAlive,
  staleAfterMs = STALE_AFTER_MS, now = () => performance.now() } = {}) {
  const recordPath = (owner) => join(directory, `${owner}.json`);
  const stopPath = (owner) => join(directory, `${owner}.stop`);
  // Per other process: the heartbeat last read, and for how long this
  // process has kept reading that same one.
  const watched = new Map();

  // True once owner's heartbeat has stayed the same over staleAfterMs of
  // reads by this process. Call it once per read of the record.
  function heartbeatStopped(owner, beat) {
    if (!Number.isFinite(beat)) { watched.delete(owner); return false; }
    const readAt = now();
    const seen = watched.get(owner);
    if (seen?.beat !== beat) { watched.set(owner, { beat, unchangedMs: 0, readAt }); return false; }
    seen.unchangedMs += Math.min(Math.max(0, readAt - seen.readAt), staleAfterMs / MIN_STALE_READS);
    seen.readAt = readAt;
    return seen.unchangedMs >= staleAfterMs;
  }

  return {
    // This process: the chats it is finishing. Publishing again with nothing
    // changed is its heartbeat.
    publish(chats) {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      writeAtomic(recordPath(pid), { pid, startedAt, beat: Date.now(), chats: cleanChats(chats) });
    },
    // This process: the chat ids a window asked it to stop.
    stopRequests() {
      const ids = readJson(stopPath(pid));
      return Array.isArray(ids) ? ids.filter((id) => CHAT_ID.test(id)) : [];
    },
    // Other processes' records: [{ pid, alive, chats }]. Each call is one
    // read of their heartbeats; a window calls it once per poll.
    others() {
      let names = [];
      try { names = readdirSync(directory); } catch { return []; }
      const records = names.map((name) => /^(\d+)\.json$/.exec(name)).filter(Boolean).map((match) => Number(match[1])).filter((owner) => owner !== pid)
        .map((owner) => {
          const record = readJson(recordPath(owner));
          if (!record || record.pid !== owner) return null;
          const stopped = heartbeatStopped(owner, record.beat);
          return { pid: owner, alive: alive(owner, record.startedAt) && !stopped, chats: cleanChats(record.chats) };
        }).filter(Boolean);
      for (const owner of [...watched.keys()]) if (!records.some((record) => record.pid === owner)) watched.delete(owner);
      return records;
    },
    // A window: ask the process finishing chatId to stop it.
    requestStop(owner, chatId) {
      if (!CHAT_ID.test(chatId)) return;
      const ids = new Set(readJson(stopPath(owner)) ?? []);
      ids.add(chatId);
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      writeAtomic(stopPath(owner), [...ids].filter((id) => CHAT_ID.test(id)));
    },
    // Removes a finished process's record once its results were read.
    remove(owner) {
      rmSync(recordPath(owner), { force: true });
      rmSync(stopPath(owner), { force: true });
    },
  };
}
