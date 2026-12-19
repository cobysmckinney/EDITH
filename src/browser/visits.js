// Wingman's own list of pages visited in its browser (#848), for the
// Library's History and the address bar's suggestions. It is kept in its own
// small file beside the bookmarks, ~/.edith/browser-visits.json, built from
// the browser's navigation events (src/desktop/browser-view.js): never read
// from the browser profile's stored site data. It holds addresses (without
// credentials or the part after #), titles, when, who browsed there (the user
// or Wingman) and the chat's id, nothing of a page's content.
//
// Visits older than 90 days are dropped, and the file goes with "Clear
// browsing data". The list is the user's: it is never put in diagnostics or
// given to the model (the browser tool has no operation that reads it), and
// a scheduled or bot run's browsing is not recorded. 6.4 does not know the
// file and never reads it (#826). Independent of Electron.
import { join } from "node:path";
import { defineStore } from "../core/store.js";
import { isRecord } from "../is-record.js";
import { CONFIG_DIR } from "../constants.js";
import { isWebUrl, MAX_URL_CHARS } from "./operations.js";

export const VISITS_PATH = join(CONFIG_DIR, "browser-visits.json");
// How long a visit is kept, and the most pages the list keeps (one entry a page).
export const VISIT_DAYS = 90;
export const MAX_VISITS = 2_000;
// The most visits one answer lists.
export const MAX_LISTED_VISITS = 200;
const MAX_TITLE_CHARS = 200;
const DAY_MS = 24 * 60 * 60 * 1000;
// Changes wait this long, so a page's address and its title are one write.
const WRITE_DELAY_MS = 1_500;
const VISITORS = new Set(["user", "agent"]);
const CHAT_ID = /^[A-Za-z0-9_-]{1,80}$/;

// The address a visit keeps, or null: a web page, without a user name,
// password or fragment.
export function visitUrl(value) {
  if (!isWebUrl(value) || value === "about:blank") return null;
  const url = new URL(value);
  url.username = ""; url.password = ""; url.hash = "";
  return url.href.length <= MAX_URL_CHARS ? url.href : null;
}

const plainLine = (value, max) => String(value ?? "").replace(/[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]+/gu, " ").replace(/\s+/g, " ").trim().slice(0, max);

// A stored entry as a visit, or null when it is not one.
function visitOf(entry) {
  const url = visitUrl(entry?.url);
  const at = Date.parse(entry?.at);
  if (!url || !Number.isFinite(at)) return null;
  return { url, title: plainLine(entry.title, MAX_TITLE_CHARS), at: new Date(at).toISOString(), by: VISITORS.has(entry.by) ? entry.by : "user",
    chat: typeof entry.chat === "string" && CHAT_ID.test(entry.chat) ? entry.chat : "" };
}

// The file's visits, newest first: one a page, none older than VISIT_DAYS.
function visitsOf(saved, now) {
  const since = now - VISIT_DAYS * DAY_MS;
  const seen = new Set();
  return (Array.isArray(saved?.visits) ? saved.visits : []).map(visitOf)
    .filter((visit) => visit && Date.parse(visit.at) >= since && !seen.has(visit.url) && seen.add(visit.url))
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
    .slice(0, MAX_VISITS);
}

// Whether every word of the query is in the visit's title or address.
export function visitMatches(visit, query) {
  const text = `${visit.title}\n${visit.url}`.toLowerCase();
  return String(query ?? "").toLowerCase().split(/\s+/).filter(Boolean).every((word) => text.includes(word));
}

function parseVisits(text) {
  const saved = JSON.parse(text);
  if (!isRecord(saved)) throw new Error("Not a list of visits.");
  return saved;
}

// A record: the list can be lost without harm, so no .bak copy is kept
// (one copy fewer of the user's browsing on disk).
const visitsFile = (path) => defineStore({ name: "browser-visits", path, kind: "record", parse: parseVisits, format: (value) => JSON.stringify(value), empty: () => ({}) });

// The file's text as the data export carries it and an import restores it
// (src/data-transfer.js): checked as the store reads it (throws when it is
// not a list of visits), its visits as the list keeps them (addresses
// without credentials, none older than VISIT_DAYS), other top-level fields
// kept. Visits only: the browser profile never goes into an export.
export function portableVisits(text, now = Date.now()) {
  const saved = parseVisits(text);
  return { ...saved, version: 1, visits: visitsOf(saved, now) };
}

// Writes an imported list (from portableVisits) through the store, under its lock.
export function restoreVisits(value, path = VISITS_PATH) {
  visitsFile(path).replace(value);
}

// path: the file. now(): the time. writeDelayMs: how long changes gather
// before they are written (record); flush() writes them at once.
export function createVisitStore({ path = VISITS_PATH, now = Date.now, writeDelayMs = WRITE_DELAY_MS } = {}) {
  const file = visitsFile(path);
  // Visits recorded and not written yet, oldest first.
  let pending = [];
  let timer = null;
  let writing = Promise.resolve();
  const flushing = new Set();
  let clearing = 0;

  // A batch of recorded visits merged into the file's list, oldest first: a
  // page visited again moves to the top; a title learnt later only renames.
  function merged(saved, batch) {
    const visits = visitsOf(saved, now());
    for (const { titleOnly, ...visit } of batch) {
      const at = visits.findIndex((item) => item.url === visit.url);
      if (titleOnly) { if (at >= 0) visits[at] = { ...visits[at], title: visit.title }; continue; }
      const before = at >= 0 ? visits.splice(at, 1)[0] : null;
      visits.unshift({ ...visit, title: visit.title || before?.title || "" });
    }
    return visits.slice(0, MAX_VISITS);
  }

  function flush() {
    clearTimeout(timer); timer = null;
    if (!pending.length) return writing;
    const batch = pending;
    pending = [];
    flushing.add(batch);
    writing = writing.then(() => file.updateAsync((saved) => ({ ...saved, version: 1, visits: merged(saved, batch) })))
      .catch(() => { /* the list is a convenience: a write that fails loses these visits */ })
      .finally(() => flushing.delete(batch));
    return writing;
  }

  function schedule() {
    if (timer) return;
    timer = setTimeout(flush, writeDelayMs);
    timer.unref?.();
  }

  // Visits as the panel lists them: { url, title, at, by, here } where here
  // says the visit was in `chat`. The chat ids themselves stay in the file.
  const listed = (visits, chat) => visits.map(({ url, title, at, by, chat: in_ }) => ({ url, title, at, by, here: Boolean(chat) && in_ === chat }));

  return {
    path: () => file.path(),
    // A page loaded in a chat's tab: { url, title, by ("user" or "agent"),
    // chat }. False when the address is not one the list keeps.
    record({ url, title = "", by = "user", chat = "" }) {
      const key = visitUrl(url);
      if (!key) return false;
      pending.push({ url: key, title: plainLine(title, MAX_TITLE_CHARS), at: new Date(now()).toISOString(), by: VISITORS.has(by) ? by : "user",
        chat: typeof chat === "string" && CHAT_ID.test(chat) ? chat : "" });
      schedule();
      return true;
    },
    // A page's title arrived after its address: the visit keeps its time.
    retitle(url, title) {
      const key = visitUrl(url);
      const text = plainLine(title, MAX_TITLE_CHARS);
      if (!key || !text) return false;
      const waiting = pending.findLast((visit) => visit.url === key);
      if (waiting) waiting.title = text;
      else { pending.push({ url: key, title: text, titleOnly: true }); schedule(); }
      return true;
    },
    // The visits, newest first, with every word of query (when given), at
    // most limit. chat: the chat whose visits are marked `here`.
    list({ query = "", limit = MAX_LISTED_VISITS, chat = "" } = {}) {
      // Keep new pages visible even while an earlier write waits for its lock.
      const batch = flushing.size ? [...flushing].flat().concat(pending) : pending;
      const all = merged(clearing ? {} : file.read(), batch);
      const matching = query ? all.filter((visit) => visitMatches(visit, query)) : all;
      return listed(matching.slice(0, Math.max(0, Math.min(limit, MAX_LISTED_VISITS))), chat);
    },
    // Forgets every visit: the file and what waits to be written.
    async clear() {
      pending = [];
      flushing.clear();
      clearTimeout(timer); timer = null;
      // Hide the old list immediately. A later visit queues behind this removal.
      clearing++;
      const removed = writing.then(() => file.remove());
      writing = removed.catch(() => {});
      try { await removed; } finally { clearing--; }
    },
    flush,
  };
}
