// Bookmarks of Wingman's browser: pages the user or Wingman saved for later.
// They are kept in one small file, ~/.edith/bookmarks.json, apart from the
// browser's profile: "Clear browsing data" leaves them, and the file holds
// only addresses, titles, notes and folders, never cookies or anything from
// a page's content. Independent of Electron; the desktop's browser
// (src/desktop/browser-view.js) is the one that reads and writes it, for the
// Browser panel and for the browser tool alike.
//
// Folders are one level: a bookmark's `folder` is a name, "" for none. The
// file stays version 1, and `folder` is written only when a bookmark has
// one, so 6.4 (which ignores fields it does not know) still reads it (#826).
import { copyFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_DIR } from "../constants.js";
import { writeJsonAtomic } from "../desktop/json-file.js";
import { isWebUrl, MAX_URL_CHARS, MAX_BOOKMARK_TITLE_CHARS, MAX_BOOKMARK_NOTE_CHARS, BOOKMARK_ID } from "./operations.js";

export const BOOKMARKS_PATH = join(CONFIG_DIR, "bookmarks.json");
export const MAX_BOOKMARKS = 500;
// The most bookmarks one answer to the browser tool lists.
export const MAX_LISTED_BOOKMARKS = 100;
export const MAX_BOOKMARK_FOLDER_CHARS = 60;
const SAVERS = new Set(["user", "agent"]);

// The address a bookmark keeps, or null when it is not a page to come back
// to: a web address without a user name or password in it.
export function bookmarkUrl(value) {
  if (!isWebUrl(value) || value === "about:blank") return null;
  const url = new URL(value);
  url.username = ""; url.password = "";
  return url.href.length <= MAX_URL_CHARS ? url.href : null;
}

// One line of plain text: titles come from web pages and notes from a model.
function plainLine(value, max) {
  return String(value ?? "").replace(/[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]+/gu, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

const hostOf = (url) => new URL(url).host;

// A stored entry as a bookmark, or null when it is not one.
function bookmarkOf(entry) {
  const url = bookmarkUrl(entry?.url);
  if (!url || typeof entry.id !== "string" || !BOOKMARK_ID.test(entry.id)) return null;
  return {
    id: entry.id, url, title: plainLine(entry.title, MAX_BOOKMARK_TITLE_CHARS) || hostOf(url), note: plainLine(entry.note, MAX_BOOKMARK_NOTE_CHARS),
    folder: folderName(entry.folder),
    by: SAVERS.has(entry.by) ? entry.by : "user", savedAt: Number.isFinite(Date.parse(entry.savedAt)) ? entry.savedAt : new Date(0).toISOString(),
  };
}

// A folder's name: one plain line, "" for none.
export const folderName = (value) => plainLine(value, MAX_BOOKMARK_FOLDER_CHARS);

// A bookmark as the file keeps it: without `folder` when it has none, so a
// list without folders is written exactly as 6.4 wrote it.
function stored({ folder, ...bookmark }) {
  return folder ? { ...bookmark, folder } : bookmark;
}

// Whether every word of the query is in the bookmark's title, address, note or folder.
export function bookmarkMatches(bookmark, query) {
  const text = `${bookmark.title}\n${bookmark.url}\n${bookmark.note}\n${bookmark.folder ?? ""}`.toLowerCase();
  return String(query ?? "").toLowerCase().split(/\s+/).filter(Boolean).every((word) => text.includes(word));
}

// path: the bookmarks file. now(): the time a bookmark is saved at.
export function createBookmarkStore({ path = BOOKMARKS_PATH, now = Date.now } = {}) {
  // The file as last read: { bookmarks (newest first), nextId, damaged }.
  let state = null;

  function read() {
    let text;
    try { text = readFileSync(path, "utf8"); } catch { return { bookmarks: [], nextId: 1, damaged: false }; }
    let saved;
    try { saved = JSON.parse(text); } catch { return { bookmarks: [], nextId: 1, damaged: true }; }
    const seen = new Set();
    const bookmarks = (Array.isArray(saved?.bookmarks) ? saved.bookmarks : []).map(bookmarkOf)
      .filter((bookmark) => bookmark && !seen.has(bookmark.id) && !seen.has(bookmark.url) && seen.add(bookmark.id) && seen.add(bookmark.url))
      .slice(0, MAX_BOOKMARKS);
    const highest = Math.max(0, ...bookmarks.map((bookmark) => Number(bookmark.id.slice(1))));
    return { bookmarks, nextId: Math.max(highest + 1, Number.isSafeInteger(saved?.nextId) ? saved.nextId : 1), damaged: false };
  }

  // A new bookmark of an address bookmarkUrl kept.
  const newBookmark = (number, url, { title, note, folder, by }) => ({ id: `b${number}`, url, title: plainLine(title, MAX_BOOKMARK_TITLE_CHARS) || hostOf(url),
    note: plainLine(note, MAX_BOOKMARK_NOTE_CHARS), folder: folderName(folder), by: SAVERS.has(by) ? by : "user", savedAt: new Date(now()).toISOString() });

  // Another Wingman process may have written the file: every change starts
  // from what is on disk now.
  const refresh = () => { state = read(); return state; };
  const current = () => state ?? refresh();

  function write(next) {
    // A file that could not be read is kept beside the new one, not lost.
    if (next.damaged) { try { copyFileSync(path, `${path}.damaged`); } catch { /* nothing to keep */ } }
    writeJsonAtomic(path, { version: 1, nextId: next.nextId, bookmarks: next.bookmarks.map(stored) });
    state = { ...next, damaged: false };
  }

  return {
    // Every bookmark, newest first, as the file has them now.
    list: () => refresh().bookmarks.map((bookmark) => ({ ...bookmark })),
    get: (id) => { const found = current().bookmarks.find((bookmark) => bookmark.id === id); return found ? { ...found } : null; },
    // The bookmark of an address (as last read), or null.
    find(url) {
      const key = bookmarkUrl(url);
      const found = key ? current().bookmarks.find((bookmark) => bookmark.url === key) : null;
      return found ? { ...found } : null;
    },
    // Saves a page, or gives the one already saved a new title, note or
    // folder (one left undefined stays as it was). Returns { bookmark,
    // updated }, or null when the address is not a page a bookmark keeps.
    // Throws when the list is full or cannot be written.
    save({ url, title, note, folder, by = "user" }) {
      const key = bookmarkUrl(url);
      if (!key) return null;
      const next = refresh();
      const existing = next.bookmarks.find((bookmark) => bookmark.url === key);
      if (existing) {
        const changed = { ...existing, title: plainLine(title, MAX_BOOKMARK_TITLE_CHARS) || existing.title,
          note: note === undefined ? existing.note : plainLine(note, MAX_BOOKMARK_NOTE_CHARS),
          folder: folder === undefined ? existing.folder : folderName(folder) };
        write({ ...next, bookmarks: next.bookmarks.map((bookmark) => (bookmark === existing ? changed : bookmark)) });
        return { bookmark: { ...changed }, updated: true };
      }
      if (next.bookmarks.length >= MAX_BOOKMARKS) throw new Error(`There are ${MAX_BOOKMARKS} bookmarks, the most Wingman keeps. Remove one first.`);
      const bookmark = newBookmark(next.nextId, key, { title, note, folder, by });
      write({ ...next, nextId: next.nextId + 1, bookmarks: [bookmark, ...next.bookmarks] });
      return { bookmark: { ...bookmark }, updated: false };
    },
    // The user's edit of one bookmark: its title, note and folder (one left
    // undefined stays as it was; an empty title becomes the site's name).
    // Returns the bookmark, or null when there is none with that id.
    update(id, { title, note, folder } = {}) {
      const next = refresh();
      const found = next.bookmarks.find((bookmark) => bookmark.id === id);
      if (!found) return null;
      const changed = { ...found,
        title: title === undefined ? found.title : plainLine(title, MAX_BOOKMARK_TITLE_CHARS) || hostOf(found.url),
        note: note === undefined ? found.note : plainLine(note, MAX_BOOKMARK_NOTE_CHARS),
        folder: folder === undefined ? found.folder : folderName(folder) };
      write({ ...next, bookmarks: next.bookmarks.map((bookmark) => (bookmark === found ? changed : bookmark)) });
      return { ...changed };
    },
    // Adds many at once (an imported file), in their order, with one write:
    // entries { url, title, folder }. An address already saved, or one a
    // bookmark does not keep, is skipped; past MAX_BOOKMARKS the rest are.
    // Returns { added, existing, unusable, over_limit } (counts).
    importMany(entries, { by = "user" } = {}) {
      const next = refresh();
      const urls = new Set(next.bookmarks.map((bookmark) => bookmark.url));
      const added = [];
      const counts = { added: 0, existing: 0, unusable: 0, over_limit: 0 };
      let nextId = next.nextId;
      for (const entry of entries) {
        const key = bookmarkUrl(entry?.url);
        if (!key) { counts.unusable++; continue; }
        if (urls.has(key)) { counts.existing++; continue; }
        if (next.bookmarks.length + added.length >= MAX_BOOKMARKS) { counts.over_limit++; continue; }
        urls.add(key);
        added.push(newBookmark(nextId++, key, { title: entry.title, folder: entry.folder, by }));
      }
      counts.added = added.length;
      if (added.length) write({ ...next, nextId, bookmarks: [...added, ...next.bookmarks] });
      return counts;
    },
    // Removes one by id. Returns the bookmark removed, or null when there is none.
    remove(id) {
      const next = refresh();
      const found = next.bookmarks.find((bookmark) => bookmark.id === id);
      if (!found) return null;
      write({ ...next, bookmarks: next.bookmarks.filter((bookmark) => bookmark !== found) });
      return { ...found };
    },
  };
}
