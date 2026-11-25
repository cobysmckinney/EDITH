// Chats that keep working after their window closed. The closed window's
// process (it may be an older release, after an update) records them in
// ~/.edith/background/<pid>.json; a newer window reads that to show them as
// "finishing in the background" and opens each one once its task ends.
//
//   <pid>.json  { pid, startedAt, chats: [{ id, sessionId, done, reason }] }
//               written only by that process
//   <pid>.stop  chat ids a window asked to stop; written only by windows
//
// Records hold chat ids and recovery ids, never conversation content. A
// record outlives its process so the last results are not missed; whoever
// reads it after the process exited removes it.
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_DIR } from "../constants.js";
import { PROCESS_STARTED_AT, processAlive } from "../process-owner.js";

export const BACKGROUND_DIR = join(CONFIG_DIR, "background");
const CHAT_ID = /^chat-[0-9a-f]{12}$/;
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/;
// Why a background task ended early: it needed an answer, or was stopped.
const REASONS = new Set(["needs_answer", "stopped"]);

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

export function createBackgroundRegistry({ directory = BACKGROUND_DIR, pid = process.pid, startedAt = PROCESS_STARTED_AT, alive = processAlive } = {}) {
  const recordPath = (owner) => join(directory, `${owner}.json`);
  const stopPath = (owner) => join(directory, `${owner}.stop`);

  return {
    // This process: the chats it is finishing.
    publish(chats) {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      writeAtomic(recordPath(pid), { pid, startedAt, chats: cleanChats(chats) });
    },
    // This process: the chat ids a window asked it to stop.
    stopRequests() {
      const ids = readJson(stopPath(pid));
      return Array.isArray(ids) ? ids.filter((id) => CHAT_ID.test(id)) : [];
    },
    // Other processes' records: [{ pid, alive, chats }].
    others() {
      let names = [];
      try { names = readdirSync(directory); } catch { return []; }
      return names.map((name) => /^(\d+)\.json$/.exec(name)).filter(Boolean).map((match) => Number(match[1])).filter((owner) => owner !== pid)
        .map((owner) => {
          const record = readJson(recordPath(owner));
          if (!record || record.pid !== owner) return null;
          return { pid: owner, alive: alive(owner, record.startedAt), chats: cleanChats(record.chats) };
        }).filter(Boolean);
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
