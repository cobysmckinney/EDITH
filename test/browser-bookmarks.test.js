// Bookmarks of Wingman's browser: the saved-pages file (src/browser/bookmarks.js),
// the browser tool's bookmark operations, the Browser panel's side and what
// the panel shows. The browser manager runs here on a stand-in for Electron,
// just enough for its tabs to exist; the real app is exercised by
// test/desktop-smoke.js.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import module from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

const fixture = mkdtempSync(join(tmpdir(), "edith-browser-bookmarks-"));
const originalEnv = { ...process.env };
process.env.HOME = fixture; process.env.USERPROFILE = fixture;
after(() => {
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
  Object.assign(process.env, originalEnv);
  rmSync(fixture, { recursive: true, force: true });
});

const { createBookmarkStore, bookmarkUrl, bookmarkMatches, MAX_BOOKMARKS, BOOKMARKS_PATH } = await import("../src/browser/bookmarks.js");
const { validateBrowserCall, browserOperationEffect, browserOperationGuide, MAX_BOOKMARK_TITLE_CHARS, MAX_BOOKMARK_NOTE_CHARS } = await import("../src/browser/operations.js");
const { default: browserFeature } = await import("../src/features/browser.js");
const { describeTool } = await import("../src/repl-style.js");
const { getToolEffect } = await import("../src/tool-definitions.js");
const { decideApproval } = await import("../src/approvals.js");
const { mentionsWebWork } = await import("../src/web-routing.js");
const { CATEGORIES } = await import("../src/data-transfer.js");
const panel = await import("../src/desktop/renderer/browser-panel-view.js");

const definition = browserFeature.definitions[0];
let files = 0;
const newStore = (options = {}) => createBookmarkStore({ path: join(fixture, `bookmarks-${++files}.json`), ...options });

test("a bookmark keeps a web address, without any user name or password", () => {
  assert.equal(bookmarkUrl("https://example.com/a?b=1#c"), "https://example.com/a?b=1#c");
  assert.equal(bookmarkUrl("https://ada:secret@portal.example/orders"), "https://portal.example/orders");
  assert.equal(bookmarkUrl("http://localhost:3000"), "http://localhost:3000/");
  for (const bad of ["about:blank", "file:///C:/Windows/win.ini", "javascript:alert(1)", "chrome://settings", "example.com", "", null, `https://example.com/${"x".repeat(5_000)}`]) {
    assert.equal(bookmarkUrl(bad), null, String(bad).slice(0, 40));
  }
});

test("pages are saved once, newest first, and found by their address", () => {
  let clock = Date.UTC(2026, 11, 1, 9);
  const path = join(fixture, "saved.json");
  const store = createBookmarkStore({ path, now: () => clock });
  assert.deepEqual(store.list(), []);
  const first = store.save({ url: "https://shop.example/orders", title: "Orders", by: "user" });
  assert.deepEqual(first, { bookmark: { id: "b1", url: "https://shop.example/orders", title: "Orders", note: "", folder: "", by: "user", savedAt: "2026-12-01T09:00:00.000Z" }, updated: false });
  clock += 60_000;
  const second = store.save({ url: "https://ada:pw@docs.example/guide", note: "  Read\nbefore the review ", by: "agent" });
  assert.deepEqual([second.bookmark.id, second.bookmark.url, second.bookmark.title, second.bookmark.note, second.bookmark.by],
    ["b2", "https://docs.example/guide", "docs.example", "Read before the review", "agent"]);
  assert.deepEqual(store.list().map((bookmark) => bookmark.id), ["b2", "b1"]);
  assert.equal(store.find("https://shop.example/orders").id, "b1");
  assert.equal(store.find("https://other:login@docs.example/guide").id, "b2", "the same page whoever is signed in");
  assert.equal(store.find("https://shop.example/orders#refunds"), null);
  assert.equal(store.find("about:blank"), null);
  assert.equal(store.get("b2").title, "docs.example");
  assert.equal(store.get("b9"), null);

  // Saving a saved page again keeps its bookmark; a new title or note replaces the old.
  const again = store.save({ url: "https://shop.example/orders", title: "My orders", by: "agent" });
  assert.deepEqual([again.updated, again.bookmark.id, again.bookmark.title, again.bookmark.by, again.bookmark.savedAt], [true, "b1", "My orders", "user", "2026-12-01T09:00:00.000Z"]);
  assert.equal(store.save({ url: "https://docs.example/guide", title: "" }).bookmark.note, "Read before the review", "a note not given is kept");
  assert.equal(store.save({ url: "https://docs.example/guide", note: "" }).bookmark.note, "");
  assert.equal(store.list().length, 2);

  // What is not a page to come back to is not saved.
  assert.equal(store.save({ url: "about:blank", title: "Blank" }), null);
  assert.equal(store.save({ url: "file:///C:/secrets.txt", title: "File" }), null);

  assert.equal(store.remove("b1").title, "My orders");
  assert.equal(store.remove("b1"), null);
  assert.deepEqual(store.list().map((bookmark) => bookmark.id), ["b2"]);
  assert.equal(store.save({ url: "https://new.example/" }).bookmark.id, "b3", "an id is not used twice");
  const file = JSON.parse(readFileSync(path, "utf8"));
  assert.deepEqual([file.version, file.nextId, file.bookmarks.length], [1, 4, 2]);
});

test("titles and notes are one line of plain text", () => {
  const store = newStore();
  const controls = `${String.fromCharCode(0)}Your${String.fromCharCode(9)}bank${String.fromCharCode(0x202e)}${String.fromCharCode(0x2028)} sign-in  `;
  const saved = store.save({ url: "https://evil.example/", title: controls, note: "x".repeat(900) }).bookmark;
  assert.equal(saved.title, "Your bank sign-in");
  assert.equal(saved.note.length, MAX_BOOKMARK_NOTE_CHARS);
  assert.equal(store.save({ url: "https://long.example/", title: "t".repeat(900) }).bookmark.title.length, MAX_BOOKMARK_TITLE_CHARS);
  assert.equal(store.save({ url: "https://blank.example/path", title: "   " }).bookmark.title, "blank.example");
});

test("the list has a limit, and a file that is not the list is kept aside", () => {
  const path = join(fixture, "full.json");
  const full = Array.from({ length: MAX_BOOKMARKS }, (_, index) => ({ id: `b${index + 1}`, url: `https://site.example/${index}`, title: `Page ${index}`, by: "user", savedAt: "2026-12-01T00:00:00.000Z" }));
  writeFileSync(path, JSON.stringify({ version: 1, nextId: MAX_BOOKMARKS + 1, bookmarks: full }));
  const store = createBookmarkStore({ path });
  assert.equal(store.list().length, MAX_BOOKMARKS);
  assert.throws(() => store.save({ url: "https://one-more.example/" }), /500 bookmarks, the most Wingman keeps/);
  assert.equal(store.save({ url: "https://site.example/7", title: "Seven" }).updated, true, "a saved page can still be renamed");
  store.remove("b1");
  assert.equal(store.save({ url: "https://one-more.example/" }).bookmark.id, `b${MAX_BOOKMARKS + 1}`);

  // Entries that are not bookmarks are left out; the rest are read.
  const mixed = join(fixture, "mixed.json");
  writeFileSync(mixed, JSON.stringify({ bookmarks: [
    { id: "b4", url: "https://a.example/", title: "A" }, { id: "b4", url: "https://b.example/", title: "Same id" }, { id: "b5", url: "https://a.example/", title: "Same page" },
    { id: "b6", url: "javascript:alert(1)", title: "Script" }, { id: "six", url: "https://c.example/" }, null, "text",
    { id: "b7", url: "https://d.example/", title: "", by: "page", savedAt: "soon" },
  ] }));
  const read = createBookmarkStore({ path: mixed });
  assert.deepEqual(read.list().map(({ id, title, by }) => [id, title, by]), [["b4", "A", "user"], ["b7", "d.example", "user"]]);
  assert.equal(read.save({ url: "https://e.example/" }).bookmark.id, "b8");

  const damaged = join(fixture, "damaged.json");
  writeFileSync(damaged, "{ not the list");
  const recovering = createBookmarkStore({ path: damaged });
  assert.deepEqual(recovering.list(), []);
  // Set aside, not overwritten (src/core/store.js).
  const kept = readdirSync(fixture).filter((name) => name.startsWith("damaged.json.unreadable-"));
  assert.equal(kept.length, 1);
  assert.equal(readFileSync(join(fixture, kept[0]), "utf8"), "{ not the list");
  recovering.save({ url: "https://fresh.example/" });
  assert.equal(JSON.parse(readFileSync(damaged, "utf8")).bookmarks.length, 1);

  // A field of a newer release is kept by every write.
  writeFileSync(mixed, JSON.stringify({ version: 1, nextId: 9, folders: ["work"], bookmarks: [] }));
  createBookmarkStore({ path: mixed }).save({ url: "https://f.example/" });
  assert.deepEqual(JSON.parse(readFileSync(mixed, "utf8")).folders, ["work"]);
});

test("two Wingman processes add to the same list", () => {
  const path = join(fixture, "shared.json");
  const window = createBookmarkStore({ path }), background = createBookmarkStore({ path });
  assert.deepEqual(background.list(), []);
  window.save({ url: "https://a.example/" });
  assert.equal(background.find("https://a.example/"), null, "find answers from the list as last read");
  background.save({ url: "https://b.example/" });
  window.save({ url: "https://c.example/" });
  assert.deepEqual(background.list().map(({ id, url }) => [id, url]), [["b3", "https://c.example/"], ["b2", "https://b.example/"], ["b1", "https://a.example/"]]);
  assert.equal(background.find("https://a.example/").id, "b1");
});

test("a query finds bookmarks by every word, in the title, address or note", () => {
  const bookmark = { title: "Quarterly Report", url: "https://intranet.example/finance/q3", note: "Numbers for the board" };
  for (const query of ["report", "QUARTERLY board", "intranet q3", "  finance  "]) assert.equal(bookmarkMatches(bookmark, query), true, query);
  for (const query of ["invoice", "report invoice"]) assert.equal(bookmarkMatches(bookmark, query), false, query);
});

test("the bookmark operations are checked like every other", () => {
  assert.deepEqual(validateBrowserCall({ operation: "bookmarks" }).args, {});
  assert.deepEqual(validateBrowserCall({ operation: "bookmarks", query: "report" }).args, { query: "report" });
  assert.deepEqual(validateBrowserCall({ operation: "bookmark", tab: "t2" }).args, { tab: "t2" });
  assert.deepEqual(validateBrowserCall({ operation: "bookmark", url: "https://example.com/a", title: "Example", note: "Compare prices next week" }).args,
    { url: "https://example.com/a", title: "Example", note: "Compare prices next week" });
  assert.deepEqual(validateBrowserCall({ operation: "remove_bookmark", bookmark_id: "b12" }).args, { bookmark_id: "b12" });
  for (const [call, problem] of [
    [{ operation: "bookmark" }, /either a tab .* or a url, not both/],
    [{ operation: "bookmark", tab: "t1", url: "https://example.com" }, /not both/],
    [{ operation: "bookmark", url: "about:blank" }, /invalid url/],
    [{ operation: "bookmark", url: "file:///C:/notes.txt" }, /invalid url/],
    [{ operation: "bookmark", tab: "t1", title: "   " }, /invalid title/],
    [{ operation: "bookmark", tab: "t1", title: "x".repeat(MAX_BOOKMARK_TITLE_CHARS + 1) }, /invalid title/],
    [{ operation: "bookmark", tab: "t1", note: "two\nlines" }, /invalid note/],
    [{ operation: "bookmark", tab: "t1", note: 7 }, /invalid note/],
    [{ operation: "bookmark", tab: "t1", folder: "Work" }, /unknown argument folder/],
    [{ operation: "bookmarks", tab: "t1" }, /unknown argument tab/],
    [{ operation: "bookmarks", query: "" }, /invalid query/],
    [{ operation: "remove_bookmark" }, /missing bookmark_id/],
    [{ operation: "remove_bookmark", bookmark_id: "https://example.com" }, /invalid bookmark_id/],
    [{ operation: "remove_bookmark", bookmark_id: "b0" }, /invalid bookmark_id/],
  ]) assert.throws(() => validateBrowserCall(call), problem, JSON.stringify(call).slice(0, 80));
  assert.match(browserOperationGuide(), /bookmarks\(query\?\); bookmark\(tab\?, url\?, title\?, note\?\); remove_bookmark\(bookmark_id\)$/);
  for (const name of ["title", "note", "bookmark_id"]) assert.ok(definition.function.parameters.properties[name], name);
});

test("listing bookmarks only looks; saving one never asks; removing one follows the approval mode", () => {
  assert.equal(browserOperationEffect("bookmarks"), "read-only");
  assert.equal(browserOperationEffect("bookmark"), "mutating");
  assert.equal(browserOperationEffect("remove_bookmark"), "mutating");
  assert.equal(getToolEffect("browser", [{ ...definition }], { operation: "bookmarks" }), "read-only");
  assert.equal(definition.approval({ operation: "bookmark", tab: "t1" }), "never");
  for (const operation of ["remove_bookmark", "bookmarks", "click", undefined]) assert.equal(definition.approval({ operation }), undefined, String(operation));
  assert.equal(definition.approval(undefined), undefined);
  const decide = (args) => decideApproval({ name: "browser", args }, { readOnly: false, confirmTools: true, approval: definition.approval(args) }).decision;
  assert.equal(decide({ operation: "bookmark", url: "https://example.com" }), "allow");
  assert.equal(decide({ operation: "remove_bookmark", bookmark_id: "b1" }), "ask");
  assert.equal(describeTool({ name: "browser", args: { operation: "bookmarks" } }), "Checking bookmarks");
  assert.match(describeTool({ name: "browser", args: { operation: "bookmark", tab: "t1" } }), /^Saving bookmark/);
  assert.match(describeTool({ name: "browser", args: { operation: "remove_bookmark", bookmark_id: "b1" } }), /^Removing bookmark/);
  // A message about bookmarks has the browser's tools from its first request.
  assert.equal(mentionsWebWork("Bookmark that pricing page for later"), true);
  assert.equal(mentionsWebWork("open the one I bookmarked yesterday"), true);
  // They move to another computer with the rest of the user's data.
  assert.equal(CATEGORIES.find((category) => category.id === "bookmarks").path, "bookmarks.json");
  assert.equal(BOOKMARKS_PATH, join(fixture, ".edith", "bookmarks.json"));
});

test("the panel's view of the saved pages", () => {
  const list = panel.bookmarksOf([
    { id: "b2", url: "https://docs.example/guide", title: "Guide <b>now</b>", note: "Read before the review", by: "agent" },
    { id: "b1", url: "https://shop.example/orders", title: "  ", note: null, by: "user" },
    { id: "bookmark-3", url: "https://x.example/" }, { id: "b4", url: "not an address" }, { id: "b5" }, null,
  ]);
  assert.deepEqual(list, [
    { id: "b2", url: "https://docs.example/guide", title: "Guide <b>now</b>", note: "Read before the review", folder: "", byAgent: true },
    { id: "b1", url: "https://shop.example/orders", title: "shop.example", note: "", folder: "", byAgent: false },
  ]);
  assert.deepEqual(panel.bookmarksOf("x"), []);
  // The row says where a bookmark leads, whatever its title claims.
  assert.equal(panel.bookmarkDetail(list[0]), "docs.example · Read before the review");
  assert.equal(panel.bookmarkDetail(list[1]), "shop.example");
  assert.deepEqual(panel.filterBookmarks(list, "REVIEW guide").map((bookmark) => bookmark.id), ["b2"]);
  assert.deepEqual(panel.filterBookmarks(list, "shop.example").map((bookmark) => bookmark.id), ["b1"]);
  assert.equal(panel.filterBookmarks(list, "   "), list);
  assert.deepEqual(panel.filterBookmarks(list, "nothing"), []);
  // A tab says whether its page is saved; only a web page can be.
  const view = panel.browserViewOf({ tabs: [{ id: "t1", url: "https://shop.example/orders", bookmark: "b1" }, { id: "t2", url: "about:blank", bookmark: "<b1>" }, { id: "t3", url: "https://a.example/", crashed: true }] });
  assert.deepEqual(view.tabs.map((tab) => tab.bookmark), ["b1", null, null]);
  assert.deepEqual([...view.tabs.map(panel.canBookmark), panel.canBookmark(null)], [true, false, false, false]);
});

// --- The browser manager, on a stand-in for Electron -------------------------

class StandInContents extends EventEmitter {
  static next = 1;
  constructor() {
    super();
    this.id = StandInContents.next++;
    this.url = "about:blank";
    this.title = "";
    this.destroyed = false;
    this.navigationHistory = { canGoBack: () => false, canGoForward: () => false };
    this.debugger = { on() {}, isAttached: () => true, attach() {}, detach() {}, sendCommand: async () => ({}) };
  }
  // The blank page a new tab loads is ready at once.
  once(name, handler) { if (name === "dom-ready") { setImmediate(handler); return this; } return super.once(name, handler); }
  loadURL(url) { this.url = url; this.title = url === "about:blank" ? "" : `Page at ${new URL(url).host}`; return Promise.resolve(); }
  setWindowOpenHandler() {}
  setBackgroundThrottling() {}
  setAudioMuted() {}
  isDestroyed() { return this.destroyed; }
  close() { this.destroyed = true; this.emit("destroyed"); }
  getURL() { return this.url; }
  getTitle() { return this.title; }
  isLoadingMainFrame() { return false; }
  focus() {}
}
class StandInWindow extends EventEmitter {
  contentView = { addChildView() {}, removeChildView() {} };
  isDestroyed() { return false; }
  destroy() {}
}
const standInSession = {
  getUserAgent: () => "Mozilla/5.0 Electron/1.0", setUserAgent() {},
  setPermissionRequestHandler() {}, setPermissionCheckHandler() {}, setDevicePermissionHandler() {},
  on() {}, webRequest: { onBeforeRequest() {} },
};
globalThis.__wingmanStandInElectron = {
  app: Object.assign(new EventEmitter(), { getPath: () => fixture }), BrowserWindow: StandInWindow, dialog: {}, shell: {},
  WebContentsView: class { constructor() { this.webContents = new StandInContents(); } setBounds() {} },
  session: { fromPath: () => standInSession },
};
const canStandIn = typeof module.registerHooks === "function";
if (canStandIn) {
  const ELECTRON_URL = "edith-test:electron";
  module.registerHooks({
    resolve: (specifier, context, next) => (specifier === "electron" ? { url: ELECTRON_URL, shortCircuit: true } : next(specifier, context)),
    load: (url, context, next) => (url === ELECTRON_URL
      ? { format: "module", shortCircuit: true, source: "export const { app, BrowserWindow, WebContentsView, Menu, clipboard, dialog, session, shell } = globalThis.__wingmanStandInElectron;" }
      : next(url, context)),
  });
}
const { createBrowserManager } = canStandIn ? await import("../src/desktop/browser-view.js") : {};
const settle = async () => { for (let turn = 0; turn < 3; turn++) await new Promise((resolve) => setImmediate(resolve)); };
const skip = !canStandIn && "needs module.registerHooks";

function standInBrowser(name) {
  const events = [];
  const store = createBookmarkStore({ path: join(fixture, `${name}.json`) });
  const browser = createBrowserManager({ profilePath: join(fixture, name), send: (event) => events.push(event), bookmarks: store });
  const lists = () => events.filter((event) => event.type === "browser-bookmarks").map((event) => event.bookmarks.map((bookmark) => bookmark.id));
  const tabOf = (id) => browser.view().tabs.find((tab) => tab.id === id);
  return { browser, store, lists, tabOf };
}

test("the user and Wingman save pages to one list", { skip }, async () => {
  const { browser, store, lists, tabOf } = standInBrowser("one-list");
  try {
    const orders = browser.user.open("https://shop.example/orders");
    await settle();
    assert.equal(tabOf(orders).bookmark, null);
    assert.deepEqual(browser.user.bookmarks(), []);

    // The star: the page the tab shows.
    assert.deepEqual(await browser.user.addBookmark(orders), { id: "b1", url: "https://shop.example/orders", title: "Page at shop.example", note: "", folder: "", by: "user" });
    assert.equal(tabOf(orders).bookmark, "b1", "the tab says its page is saved");
    assert.deepEqual(lists(), [["b1"]], "the panel is given the new list");

    // Wingman: an address with a note; a name and password in it are not kept.
    const saved = await browser.run("bookmark", { url: "https://ada:pw@docs.example/guide", title: "Style guide", note: "Read before the review" }, {});
    assert.deepEqual(saved.bookmark, { id: "b2", title: "Style guide", url: "https://docs.example/guide", note: "Read before the review", saved_by: "Wingman", saved: new Date().toISOString().slice(0, 10) });
    assert.match(saved.note, /Bookmarks in the Browser panel/);
    assert.deepEqual(lists().at(-1), ["b2", "b1"]);
    assert.deepEqual(browser.user.bookmarks()[0], { id: "b2", url: "https://docs.example/guide", title: "Style guide", note: "Read before the review", folder: "", by: "agent" });

    // Wingman: the page of a tab. One already saved keeps its bookmark.
    const again = await browser.run("bookmark", { tab: orders, note: "Check refunds" }, {});
    assert.deepEqual([again.ok, again.already_saved, again.bookmark.id, again.bookmark.note, again.bookmark.saved_by], [true, true, "b1", "Check refunds", "the user"]);

    const listed = await browser.run("bookmarks", {}, {});
    assert.deepEqual([listed.ok, listed.total, listed.bookmarks.map((bookmark) => bookmark.id)], [true, 2, ["b2", "b1"]]);
    const found = await browser.run("bookmarks", { query: "review guide" }, {});
    assert.deepEqual([found.total, found.bookmarks.map((bookmark) => bookmark.title)], [2, ["Style guide"]]);

    // What cannot be saved or removed is refused, and says nothing changed.
    const blank = browser.user.open("");
    await settle();
    await assert.rejects(() => browser.user.addBookmark(blank), /cannot be bookmarked/);
    const refusedBlank = await browser.run("bookmark", { tab: blank }, {});
    assert.deepEqual([refusedBlank.not_executed, refusedBlank.error], [true, "This tab has no web page to bookmark."]);
    const missing = await browser.run("remove_bookmark", { bookmark_id: "b9" }, {});
    assert.equal(missing.not_executed, true);
    assert.match(missing.error, /no bookmark b9/);
    // A run sees the list, but only its own tabs.
    const foreign = await browser.run("bookmark", { tab: orders }, { run: "run-1", unattended: true });
    assert.equal(foreign.not_executed, true);
    assert.match(foreign.error, /There is no tab/);
    assert.equal((await browser.run("bookmarks", {}, { run: "run-1", unattended: true })).total, 2);
    assert.equal(store.list().length, 2);

    // The approval prompt for a removal names the page, not a bare id.
    assert.equal(await browser.describe("remove_bookmark", { bookmark_id: "b2" }), 'Remove the bookmark "Style guide" — https://docs.example/guide');
    assert.match(await browser.describe("remove_bookmark", { bookmark_id: "b9" }), /b9 \(not in the list now\)/);
    assert.match(await browser.describe("bookmark", { tab: orders }), /^Bookmark the page\nPage: Page at shop\.example — https:\/\/shop\.example\/orders$/);
    assert.equal(await browser.describe("bookmark", { url: "https://example.com/" }), "Bookmark https://example.com/");

    const removed = await browser.run("remove_bookmark", { bookmark_id: "b2" }, {});
    assert.deepEqual([removed.ok, removed.removed.title], [true, "Style guide"]);
    assert.equal(await browser.user.removeBookmark("b1"), true);
    assert.equal(await browser.user.removeBookmark("b1"), false);
    assert.equal(tabOf(orders).bookmark, null);
    assert.deepEqual(lists().at(-1), []);
  } finally { browser.dispose(); }
});

test("a bookmark opens in the blank tab the user is on, else in a new one", { skip }, async () => {
  const { browser, store, tabOf } = standInBrowser("opening");
  try {
    const { bookmark } = store.save({ url: "https://docs.example/guide", title: "Guide" });
    assert.throws(() => browser.user.openBookmark("b9"), /no longer saved/);
    const first = browser.user.openBookmark(bookmark.id);
    await settle();
    assert.deepEqual([tabOf(first).url, tabOf(first).bookmark, browser.view().tabs.length], ["https://docs.example/guide", bookmark.id, 1]);
    // The tab on show has a page: it is left alone.
    const second = browser.user.openBookmark(bookmark.id);
    await settle();
    assert.notEqual(second, first);
    assert.equal(browser.view().tabs.length, 2);
    // A blank tab of the user's is used.
    const blank = browser.user.open("");
    await settle();
    assert.equal(browser.user.openBookmark(bookmark.id), blank);
    await settle();
    assert.deepEqual([tabOf(blank).url, browser.view().tabs.length], ["https://docs.example/guide", 3]);
  } finally { browser.dispose(); }
});
