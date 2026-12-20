// The session index file (~/.edith/index/sessions.json): where it is, how it
// is read and written, and how removed sessions leave it. Kept apart from
// session-index.js, which builds and searches it, so that src/sessions.js can
// drop a removed session's entry without importing the search code back.
import { readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_DIR } from "../constants.js";
import { atomicWrite } from "./skill-store.js";

export const INDEX_DIR = join(CONFIG_DIR, "index");
export const INDEX_PATH = join(INDEX_DIR, "sessions.json");
// 4: both titles and their term counts are redacted. Older caches can
// contain unredacted copies even when the session file did not change.
export const INDEX_VERSION = 4;

// The parsed index, kept while the file's identity, size and modification
// time are unchanged: it can hold tens of megabytes, and every search and
// every session delete reads it (#526). Callers change the object they are
// given and write it back with writeIndex.
let cached = { key: null, index: null };

function fileKey() {
  try {
    const stats = statSync(INDEX_PATH, { bigint: true });
    return `${stats.mtimeNs}:${stats.size}:${stats.ino}`;
  } catch { return null; }
}

// The index on disk, or null when there is none this version can use.
function loadIndex() {
  const key = fileKey();
  if (key === null) { cached = { key: null, index: null }; return null; }
  if (cached.key === key && cached.index) return cached.index;
  cached = { key: null, index: null };
  try {
    const data = JSON.parse(readFileSync(INDEX_PATH, "utf8"));
    if (data?.version === INDEX_VERSION && data.docs && typeof data.docs === "object") {
      // Keyed by what was stat'ed before the read: a write in between only
      // makes the next call read the file again.
      cached = { key, index: data };
      return data;
    }
    // A search by a bot with no sessions may never write a replacement.
    // Drop the old unredacted cache even in that case.
    if (data?.version < INDEX_VERSION && fileKey() === key) rmSync(INDEX_PATH, { force: true });
  } catch {}
  return null;
}

export function readIndex() {
  return loadIndex() ?? { version: INDEX_VERSION, docs: {} };
}

export function writeIndex(index) {
  cached = { key: null, index: null };
  atomicWrite(INDEX_PATH, JSON.stringify(index));
  const key = fileKey();
  if (key !== null) cached = { key, index };
}

// Sessions that were deleted or pruned leave the index at once: it holds
// each session's title and word counts, which must not stay on disk after
// the session is gone. An index file this version cannot use is removed
// whole, since its entries cannot be picked apart (the next search builds a
// new one). Returns how many entries were removed.
export function forgetIndexedSessions(ids) {
  if (!ids.length) return 0;
  const index = loadIndex();
  if (!index) { rmSync(INDEX_PATH, { force: true }); return 0; }
  const indexed = ids.filter((id) => Object.hasOwn(index.docs, id));
  for (const id of indexed) delete index.docs[id];
  if (indexed.length) writeIndex(index);
  return indexed.length;
}
