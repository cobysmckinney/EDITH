// What a listing shows of each saved session, kept between runs in
// ~/.edith/index/session-list.json. Conversations are kept until the user
// deletes them, so there can be hundreds of session files of up to 8 MB
// each: without this file the first listing in every process (opening
// History, starting a chat) would read and validate all of them.
//
// An entry is used only while its file's identity, size and modification
// time are unchanged (the key src/sessions.js computes), so a stale or
// missing file here costs a re-read and nothing else. The entries hold
// titles and folders, like the session files: they stay in the user's
// profile and go when the session goes.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_DIR } from "./constants.js";
import { atomicWrite } from "./learning/skill-store.js";

export const LISTING_PATH = join(CONFIG_DIR, "index", "session-list.json");
// Raise when the listed fields or the rules that validate a session change:
// entries written by another version are then read from the files again.
// 2: entries hold only the listed fields, not the task state (#525).
export const LISTING_VERSION = 2;

const record = (value) => value && typeof value === "object" && !Array.isArray(value);

// The stored entries as [file name, { key, metadata }] pairs; none when the
// file is missing, damaged or from another version. An entry without the id
// and save time a listing sorts by is left out (its file is read again).
export function readStoredListing() {
  try {
    const data = JSON.parse(readFileSync(LISTING_PATH, "utf8"));
    if (data?.version !== LISTING_VERSION || !record(data.sessions)) return [];
    return Object.entries(data.sessions).filter(([, entry]) => typeof entry?.key === "string" && record(entry.metadata)
      && typeof entry.metadata.id === "string" && typeof entry.metadata.savedAt === "string");
  } catch { return []; }
}

export function writeStoredListing(entries) {
  atomicWrite(LISTING_PATH, JSON.stringify({ version: LISTING_VERSION, sessions: Object.fromEntries(entries) }));
}
