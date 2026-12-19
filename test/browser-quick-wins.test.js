// The Browser panel's quick wins (#847): bookmark folders, the editor and
// import from an exported file; page zoom; the link under the pointer (the
// user's and Orion's own); Back/Forward history and the "+n" tab list as
// native menus; this chat's downloads with Cancel; the loading line and the
// error pages' "Did you mean". Stores and pure helpers run as they are; the
// browser manager runs on a stand-in for Electron, as in
// test/browser-view-tabs.test.js. Pages themselves are exercised in the real
// app by test/desktop-smoke.js.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import module from "node:module";
import { join } from "node:path";
import { createBookmarkStore, bookmarkMatches, MAX_BOOKMARKS } from "../src/browser/bookmarks.js";
import { parseBookmarksHtml, decodeEntities, looksLikeBookmarksFile } from "../src/browser/bookmark-import.js";
import { nextPageZoom, linkAddress, PAGE_ZOOM_FACTORS } from "../src/browser/addresses.js";
import { groupedTabs, statusOf, didYouMean, bookmarksIn, bookmarkChips, bookmarkFolders, bookmarksOf, importSummary, downloadDetail, downloadPercent,
  browserViewOf, addressParts, failureKind } from "../src/desktop/renderer/browser-panel-view.js";
import { fixtureHome } from "./helpers/fixture-home.js";

const { home: fixture } = fixtureHome("browser-quick");
let files = 0;
const newPath = (name) => join(fixture, `${name}-${++files}.json`);
const at = (iso) => () => Date.parse(iso);

// --- Folders, the editor and import in the store ------------------------------

test("a folder is one more field of a bookmark, written only when set, so 6.4 still reads the file (#826)", () => {
  const path = newPath("bookmarks");
  const store = createBookmarkStore({ path, now: at("2026-12-11T09:00:00Z") });
  const plain = store.save({ url: "https://shop.example/orders", title: "Orders" });
  const filed = store.save({ url: "https://docs.example/guide", title: "Guide", folder: "  Work\nprojects ", by: "agent" });
  assert.equal(plain.bookmark.folder, "");
  assert.equal(filed.bookmark.folder, "Work projects", "one plain line");
  const file = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(file.version, 1, "still the version 6.4 reads");
  const sixFourKeys = ["id", "url", "title", "note", "by", "savedAt"];
  assert.deepEqual(Object.keys(file.bookmarks.find((entry) => entry.id === plain.bookmark.id)).sort(), [...sixFourKeys].sort(), "no folder field when there is none");
  assert.deepEqual(Object.keys(file.bookmarks.find((entry) => entry.id === filed.bookmark.id)).sort(), [...sixFourKeys, "folder"].sort());
  // Saving the page again (the browser tool's bookmark) keeps its folder.
  assert.equal(store.save({ url: "https://docs.example/guide", note: "Read first", by: "agent" }).bookmark.folder, "Work projects");
  // Another store reading the file (another process) sees it.
  assert.equal(createBookmarkStore({ path }).get(filed.bookmark.id).folder, "Work projects");
  assert.equal(bookmarkMatches(store.get(filed.bookmark.id), "projects"), true, "a query finds a bookmark by its folder");
});

test("the editor changes a bookmark's name, note and folder; an empty name becomes the site's", () => {
  const store = createBookmarkStore({ path: newPath("edit"), now: at("2026-12-11T09:00:00Z") });
  const { bookmark } = store.save({ url: "https://facilities.example/rooms", title: "Rooms", note: "Old note" });
  const changed = store.update(bookmark.id, { title: "Room booking", folder: "Office", note: "Sign in with the work account" });
  assert.deepEqual([changed.title, changed.folder, changed.note, changed.url, changed.by], ["Room booking", "Office", "Sign in with the work account", bookmark.url, "user"]);
  assert.equal(store.update(bookmark.id, { folder: "" }).folder, "", "an empty folder is none");
  assert.equal(store.update(bookmark.id, { note: "kept" }).title, "Room booking", "a field left out stays");
  assert.equal(store.update(bookmark.id, { title: "  " }).title, "facilities.example");
  assert.equal(store.update("b99", { title: "x" }), null);
});

test("an import adds the file's web addresses without credentials, skips saved and unusable ones, and stops at the limit", () => {
  const store = createBookmarkStore({ path: newPath("import"), now: at("2026-12-11T09:00:00Z") });
  store.save({ url: "https://shop.example/orders", title: "Orders" });
  const counts = store.importMany([
    { url: "https://ada:secret@intranet.example/wiki", title: "Wiki", folder: "Work" },
    { url: "https://shop.example/orders", title: "Orders again", folder: "Shopping" },
    { url: "javascript:alert(1)", title: "Bookmarklet" },
    { url: "file:///C:/Users/ada/notes.txt", title: "Notes" },
    { url: "https://news.example/", title: "News", folder: "" },
  ]);
  assert.deepEqual(counts, { added: 2, existing: 1, unusable: 2, over_limit: 0 });
  const list = store.list();
  assert.deepEqual(list.slice(0, 2).map(({ url, title, folder, by }) => [url, title, folder, by]),
    [["https://intranet.example/wiki", "Wiki", "Work", "user"], ["https://news.example/", "News", "", "user"]], "in the file's order, before the older ones");
  assert.equal(list.find((bookmark) => bookmark.url === "https://shop.example/orders").folder, "", "a page already saved is left as it was");
  // The limit: what does not fit is counted, nothing is lost silently.
  const full = createBookmarkStore({ path: newPath("full") });
  const many = Array.from({ length: MAX_BOOKMARKS + 3 }, (_, index) => ({ url: `https://site${index}.example/`, title: `Site ${index}` }));
  assert.deepEqual(full.importMany(many), { added: MAX_BOOKMARKS, existing: 0, unusable: 0, over_limit: 3 });
  assert.equal(full.list().length, MAX_BOOKMARKS);
});

// --- Reading an exported bookmarks file --------------------------------------

const CHROME_EXPORT = `<!DOCTYPE NETSCAPE-Bookmark-file-1>
<!-- This is an automatically generated file. -->
<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">
<TITLE>Bookmarks</TITLE>
<H1>Bookmarks</H1>
<DL><p>
    <DT><H3 ADD_DATE="1700000000" LAST_MODIFIED="1700000001" PERSONAL_TOOLBAR_FOLDER="true">Bookmarks bar</H3>
    <DL><p>
        <DT><A HREF="https://mail.example/" ADD_DATE="1700000000" ICON="data:image/png;base64,AAAA">Mail &amp; calendar</A>
        <DT><H3 ADD_DATE="1700000000">Work</H3>
        <DL><p>
            <DT><A HREF="https://ada:pw@intranet.example/wiki?a=1&amp;b=2">Wiki &lt;team&gt; &#8211; home</A>
            <DT><H3>Projects</H3>
            <DL><p>
                <DT><A HREF="https://tracker.example/board" TAGS="x">Board <b>v2</b></A>
            </DL><p>
        </DL><p>
        <DT><A HREF="javascript:void(0)">Bookmarklet</A>
    </DL><p>
    <DT><A HREF='https://news.example/'>News</A>
</DL><p>`;

const FIREFOX_EXPORT = `<!DOCTYPE NETSCAPE-Bookmark-file-1>
<H1>Bookmarks Menu</H1>
<DL><p>
    <DT><A HREF="https://menu.example/">In the menu</A>
    <DT><H3 ADD_DATE="1" PERSONAL_TOOLBAR_FOLDER="true">Bookmarks Toolbar</H3>
    <DL><p>
        <DT><A HREF="https://toolbar.example/">On the toolbar</A>
    </DL><p>
    <DT><H3 UNFILED_BOOKMARKS_FOLDER="true">Other Bookmarks</H3>
    <DL><p>
        <DT><H3>Travel</H3>
        <DL><p>
            <DT><A HREF="https://trains.example/" SHORTCUTURL="t">Trains</A>
        </DL><p>
    </DL><p>
</DL>`;

test("an exported file gives each link's address, text and the user's folders, not the browser's own", () => {
  assert.deepEqual(parseBookmarksHtml(CHROME_EXPORT), [
    { url: "https://mail.example/", title: "Mail & calendar", folder: "" },
    { url: "https://ada:pw@intranet.example/wiki?a=1&b=2", title: "Wiki <team> – home", folder: "Work" },
    { url: "https://tracker.example/board", title: "Board v2", folder: "Work / Projects" },
    { url: "javascript:void(0)", title: "Bookmarklet", folder: "" },
    { url: "https://news.example/", title: "News", folder: "" },
  ]);
  assert.deepEqual(parseBookmarksHtml(FIREFOX_EXPORT).map(({ title, folder }) => [title, folder]),
    [["In the menu", ""], ["On the toolbar", ""], ["Trains", "Travel"]]);
  // Nothing but these three things is taken: no icons, dates, tags or keywords.
  for (const entry of parseBookmarksHtml(CHROME_EXPORT)) assert.deepEqual(Object.keys(entry), ["url", "title", "folder"]);
  assert.equal(looksLikeBookmarksFile(CHROME_EXPORT), true);
  assert.equal(looksLikeBookmarksFile("Invoice,Amount\n1,10\n"), false);
  assert.deepEqual(parseBookmarksHtml("<p>no links</p>"), []);
});

test("a link or heading that is never closed ends at the next one, not at the end of the file (#919)", () => {
  const links = Array.from({ length: 500 }, (_, index) => `<DT><A HREF="https://site.example/${index}">Page ${index}\n`).join("");
  const entries = parseBookmarksHtml(`<DL><p><DT><H3>Work\n<DL><p>${links}</DL><p><A HREF="https://last.example/">Last</DL>`);
  assert.equal(entries.length, 501);
  assert.deepEqual(entries[7], { url: "https://site.example/7", title: "Page 7", folder: "Work" });
  assert.deepEqual(entries.at(-1), { url: "https://last.example/", title: "Last", folder: "" });
});

test("a hostile bookmarks file is scanned in linear time (#919)", () => {
  const size = 2 * 1024 * 1024;
  const filled = (piece) => piece.repeat(Math.ceil(size / piece.length));
  const started = Date.now();
  // Tags with no ">", a title of "<", lists and headings far too deep.
  assert.deepEqual(parseBookmarksHtml(filled("<a ")), []);
  assert.equal(parseBookmarksHtml(`<A HREF="https://x.example/">${filled("<")}`)[0].title.length, 4_096);
  const deep = parseBookmarksHtml(`${filled(`<h3>${"f".repeat(100)}</h3><dl>`)}<A HREF="https://x.example/">x</A>`);
  assert.ok(deep[0].folder.length < 64 * 64, "folders are followed only so deep, and their names kept short");
  assert.ok(Date.now() - started < 5_000, `took ${Date.now() - started} ms`);
});

test("an import keeps no credentials or other schemes, end to end", () => {
  const store = createBookmarkStore({ path: newPath("chrome") });
  assert.deepEqual(store.importMany(parseBookmarksHtml(CHROME_EXPORT)), { added: 4, existing: 0, unusable: 1, over_limit: 0 });
  const wiki = store.list().find((bookmark) => bookmark.title.startsWith("Wiki"));
  assert.equal(wiki.url, "https://intranet.example/wiki?a=1&b=2", "no user name or password");
  assert.equal(JSON.stringify(store.list()).includes("pw@"), false);
  assert.equal(JSON.stringify(store.list()).includes("base64"), false, "no icon from the file");
});

test("character references decode; unknown and invalid ones stay as written", () => {
  assert.equal(decodeEntities("a &amp; b &lt;c&gt; &quot;d&quot; &#39;e&#39; &#x263A; &bogus; &#xD800; &#0;"), "a & b <c> \"d\" 'e' ☺ &bogus; &#xD800; &#0;");
});

// --- Small rules: zoom steps and link addresses --------------------------------

test("page zoom steps as other browsers do, within 25 % and 500 %", () => {
  assert.equal(nextPageZoom(1, "in"), 1.1);
  assert.equal(nextPageZoom(1.1, "in"), 1.25);
  assert.equal(nextPageZoom(1, "out"), 0.9);
  assert.equal(nextPageZoom(1.17, "out"), 1.1, "from between two steps, to the next one down");
  assert.equal(nextPageZoom(5, "in"), 5);
  assert.equal(nextPageZoom(0.25, "out"), 0.25);
  assert.equal(nextPageZoom(2.5, "reset"), 1);
  assert.equal(nextPageZoom(Number.NaN, "in"), 1.1);
  assert.throws(() => nextPageZoom(1, "sideways"), /Invalid page zoom/);
  assert.deepEqual([PAGE_ZOOM_FACTORS[0], PAGE_ZOOM_FACTORS.at(-1)], [0.25, 5]);
});

test("a link under the pointer is shown as a web address without credentials", () => {
  assert.equal(linkAddress("https://ada:pw@contoso.example/legal?x=1#top"), "https://contoso.example/legal?x=1#top");
  for (const other of ["", "about:blank", "javascript:alert(1)", "mailto:ada@example.com", "file:///C:/x", null]) assert.equal(linkAddress(other), "", String(other));
  assert.equal(linkAddress(`https://long.example/${"a".repeat(5000)}`).length, 2048);
});

// --- What the panel shows -----------------------------------------------------

const tabOf = (fields) => ({ id: "t1", title: "Pricing", url: "https://contoso.example/pricing", loading: false, agent: false, failed: null, handoff: null,
  link: null, zoom: 100, loadStage: null, ...fields });

test("the line under the page: the link first, then Orion's work, a load, a download, the zoom", () => {
  assert.deepEqual(statusOf(tabOf({ link: { url: "https://contoso.example/legal/residency", agent: false }, agent: true })),
    { kind: "link", url: "https://contoso.example/legal/residency", host: "contoso.example", rest: "/legal/residency", other: false });
  assert.equal(statusOf(tabOf({ link: { url: "https://fabrikam.example/", agent: false } })).other, true, "a link to another site says so");
  assert.equal(statusOf(tabOf({ link: { url: "https://facilities.example/bookings/new", agent: true } })).kind, "agent-link", "Orion's own pointer");
  assert.equal(statusOf(tabOf({ agent: true })).kind, "working");
  assert.deepEqual(statusOf(tabOf({ agent: true, handoff: { reason: "Sign in", waiting: true, since: 5 } })), { kind: "waiting", since: 5 }, "Orion waits for the user");
  assert.deepEqual(statusOf(tabOf({ loading: true })), { kind: "loading", host: "contoso.example" });
  const downloading = { id: "d1", name: "Whitepaper.pdf", state: "progressing", received: 5, total: 10 };
  assert.equal(statusOf(tabOf({}), [downloading]).download, downloading);
  assert.deepEqual(statusOf(tabOf({ zoom: 125 })), { kind: "zoom", percent: 125, host: "contoso.example" });
  assert.equal(statusOf(tabOf({})), null);
  assert.equal(statusOf(null), null);
  assert.deepEqual(addressParts("https://contoso.example/"), { host: "contoso.example", rest: "" });
});

test("the event's view keeps only well-formed links, zoom and load stages", () => {
  const view = browserViewOf({ tabs: [
    { id: "t1", url: "https://a.example/", link: { url: "javascript:alert(1)", agent: true }, zoom: "big", loadStage: "nearly" },
    { id: "t2", url: "https://b.example/", link: { url: "https://c.example/x", agent: true }, zoom: 150, loadStage: "dom", byAgent: true, unloaded: true },
  ], activeTabId: "t2", downloads: [{ id: "d1", name: "a.pdf", state: "completed", received: 1, total: 1, host: "b.example", byAgent: true }] });
  assert.deepEqual(view.tabs.map(({ link, zoom, loadStage, byAgent, unloaded }) => ({ link, zoom, loadStage, byAgent, unloaded })), [
    { link: null, zoom: 100, loadStage: null, byAgent: false, unloaded: false },
    { link: { url: "https://c.example/x", agent: true }, zoom: 150, loadStage: "dom", byAgent: true, unloaded: true },
  ]);
  assert.deepEqual([view.downloads[0].host, view.downloads[0].byAgent], ["b.example", true]);
});

test("the strip shows the tabs it has room for and keeps the shown one; the rest are '+n'", () => {
  const tabs = Array.from({ length: 9 }, (_, index) => ({ id: `t${index + 1}`, byAgent: false }));
  const ids = ({ orion, yours, hidden }) => [[...orion, ...yours].map((tab) => tab.id), hidden];
  assert.deepEqual(ids(groupedTabs(tabs.slice(0, 3), "t1", 5)), [["t1", "t2", "t3"], 0]);
  assert.deepEqual(ids(groupedTabs(tabs, "t2", 4)), [["t1", "t2", "t3", "t4"], 5]);
  assert.deepEqual(ids(groupedTabs(tabs, "t9", 4)), [["t1", "t2", "t3", "t9"], 5], "the shown tab keeps a place");
  assert.deepEqual(ids(groupedTabs(tabs, "t9", 0)), [["t9"], 8], "at least the shown tab");
});

test("an error page suggests a site one or two letters off, from this chat's tabs and the bookmarks", () => {
  const known = ["https://contoso.example/pricing", "https://www.fabrikam.example/", "about:blank", "not a url"];
  assert.equal(didYouMean("https://contsoo.example/pricing", known), "https://contoso.example");
  assert.equal(didYouMean("https://fabrikan.example/", known), "https://www.fabrikam.example");
  assert.equal(didYouMean("https://contoso.example/x", known), "", "not the same site");
  assert.equal(didYouMean("https://northwind.example/", known), "", "nothing close");
  assert.equal(didYouMean("", known), "");
  const prefix = "a".repeat(2000);
  const failed = `https://${prefix}.orion.example`;
  const second = `https://${prefix}.orino.examlpe`;
  const first = `https://${prefix}.orino.example`;
  assert.equal(didYouMean(failed, [second]), second, "two pairs of swapped letters");
  assert.equal(didYouMean(failed, [second, first]), first, "choose the closest host");
  assert.equal(didYouMean(failed, [first, first.replace("orino", "oion")]), first, "keep the first match on a tie");
  assert.deepEqual(["ERR_NAME_NOT_RESOLVED", "ERR_INTERNET_DISCONNECTED", "ERR_CERT_DATE_INVALID", "ERR_BLOCKED_BY_CLIENT", "ERR_FAILED"].map((error) => failureKind({ error })),
    ["not-found", "offline", "insecure", "blocked", "other"]);
});

test("bookmark chips narrow the list to a folder or to Orion's; an import says what it did", () => {
  const list = bookmarksOf([
    { id: "b3", url: "https://a.example/", title: "A", folder: "Work", by: "agent" },
    { id: "b2", url: "https://b.example/", title: "B", folder: "Travel" },
    { id: "b1", url: "https://c.example/", title: "C" },
  ]);
  assert.deepEqual(bookmarkFolders(list), ["Travel", "Work"]);
  assert.deepEqual(bookmarkChips(list), [["all", "All"], ["folder:Travel", "Travel"], ["folder:Work", "Work"], ["agent", "Saved by a bot"]]);
  assert.deepEqual(bookmarksIn(list, "folder:Work").map((bookmark) => bookmark.id), ["b3"]);
  assert.deepEqual(bookmarksIn(list, "agent").map((bookmark) => bookmark.id), ["b3"]);
  assert.equal(bookmarksIn(list, "all").length, 3);
  // Folders named like the built-in chips are folders like any other (#997).
  const named = bookmarksOf([
    { id: "b1", url: "https://a.example/", title: "A", folder: "all" },
    { id: "b2", url: "https://b.example/", title: "B", folder: "agent" },
    { id: "b3", url: "https://c.example/", title: "C", by: "agent" },
  ]);
  const chips = bookmarkChips(named);
  assert.equal(new Set(chips.map(([key]) => key)).size, chips.length, "every chip has a key of its own");
  assert.deepEqual(chips, [["all", "All"], ["folder:agent", "agent"], ["folder:all", "all"], ["agent", "Saved by a bot"]]);
  assert.deepEqual(bookmarksIn(named, "folder:all").map((bookmark) => bookmark.id), ["b1"]);
  assert.deepEqual(bookmarksIn(named, "folder:agent").map((bookmark) => bookmark.id), ["b2"]);
  assert.deepEqual(bookmarksIn(named, "agent").map((bookmark) => bookmark.id), ["b3"]);
  assert.equal(bookmarksIn(named, "all").length, 3);
  assert.equal(importSummary({ added: 12, existing: 1, unusable: 2, over_limit: 0 }),
    "Imported 12 bookmarks. 1 page was already saved. 2 links are not web addresses and were left out.");
  assert.equal(importSummary({ added: 0, existing: 3, unusable: 0, over_limit: 0 }), "No bookmarks were added. 3 pages were already saved.");
  assert.equal(importSummary(null), "");
});

test("a download in the list says how far it is, where it came from and who started it", () => {
  assert.equal(downloadDetail({ state: "progressing", received: 1.1 * 1024 * 1024, total: 2.4 * 1024 * 1024, host: "contoso.example", byAgent: false }), "1.1 MB of 2.4 MB · contoso.example");
  assert.equal(downloadDetail({ state: "completed", received: 48 * 1024, total: 48 * 1024, host: "contoso.example", byAgent: true }), "48 KB · in Downloads · contoso.example · Orion downloaded it");
  assert.equal(downloadDetail({ state: "cancelled", received: 0, total: 0, host: "" }), "Cancelled");
  assert.equal(downloadPercent({ received: 46, total: 100 }), 46);
  assert.equal(downloadPercent({ received: 46, total: 0 }), null);
});

// --- The browser manager, on a stand-in for Electron ---------------------------

class StandInContents extends EventEmitter {
  static next = 1;
  constructor() {
    super();
    this.id = StandInContents.next++;
    this.url = "about:blank";
    this.destroyed = false;
    this.zoomFactor = 1;
    this.reloads = [];
    // The tab's pages and the shown one, for Back/Forward history.
    this.entries = [{ url: "about:blank", title: "" }];
    this.active = 0;
    const self = this;
    this.navigationHistory = {
      canGoBack: () => self.active > 0, canGoForward: () => self.active < self.entries.length - 1,
      getAllEntries: () => self.entries.map((entry) => ({ ...entry })), getActiveIndex: () => self.active,
      getEntryAtIndex: (index) => self.entries[index], goToIndex(index) { self.active = index; self.url = self.entries[index].url; },
      goBack() { self.active--; }, goForward() { self.active++; },
    };
    this.onCommand = async () => ({});
    this.debugger = { on() {}, isAttached: () => true, attach() {}, detach() {}, sendCommand: (method, params) => this.onCommand(method, params) };
  }
  once(name, handler) { if (name === "dom-ready") { setImmediate(handler); return this; } return super.once(name, handler); }
  loadURL(url) {
    this.url = url;
    if (url !== "about:blank") { this.entries = [...this.entries.slice(0, this.active + 1), { url, title: `Page at ${new URL(url).host}` }]; this.active = this.entries.length - 1; }
    return Promise.resolve();
  }
  setWindowOpenHandler(handler) { this.openHandler = handler; }
  setBackgroundThrottling() {}
  setAudioMuted() {}
  isDestroyed() { return this.destroyed; }
  close() { this.destroyed = true; this.emit("destroyed"); }
  getURL() { return this.url; }
  getTitle() { return this.entries[this.active]?.title ?? ""; }
  isLoadingMainFrame() { return false; }
  getZoomFactor() { return this.zoomFactor; }
  setZoomFactor(factor) { this.zoomFactor = factor; }
  reload() { this.reloads.push("reload"); }
  reloadIgnoringCache() { this.reloads.push("fresh"); }
  focus() {}
}
class StandInWindow extends EventEmitter {
  contentView = { addChildView() {}, removeChildView() {} };
  isDestroyed() { return false; }
  isVisible() { return true; }
  isMinimized() { return false; }
  destroy() {}
}
const sessionEvents = new EventEmitter();
const standInSession = {
  getUserAgent: () => "Mozilla/5.0 Electron/1.0", setUserAgent() {},
  setPermissionRequestHandler() {}, setPermissionCheckHandler() {}, setDevicePermissionHandler() {},
  on: (name, handler) => sessionEvents.on(name, handler), off: (name, handler) => sessionEvents.off(name, handler),
  webRequest: { onBeforeRequest() {} },
};
const created = [];
// The native menus the manager pops up: their templates.
const menus = [];
const Menu = { buildFromTemplate: (template) => ({ popup: () => { menus.push(template); } }) };
// The file the user "chooses" in Orion's file window.
let chosenFile = null;
const dialog = { showOpenDialog: async () => (chosenFile ? { canceled: false, filePaths: [chosenFile] } : { canceled: true, filePaths: [] }) };
const app = Object.assign(new EventEmitter(), { getPath: () => fixture });
globalThis.__edithStandInElectron = {
  app, BrowserWindow: StandInWindow, dialog, shell: {}, Menu,
  WebContentsView: class { constructor() { this.webContents = new StandInContents(); created.push(this.webContents); } setBounds() {} },
  session: { fromPath: () => standInSession },
};

const canStandIn = typeof module.registerHooks === "function";
if (canStandIn) {
  const ELECTRON_URL = "edith-test:electron-quick";
  module.registerHooks({
    resolve: (specifier, context, next) => (specifier === "electron" ? { url: ELECTRON_URL, shortCircuit: true } : next(specifier, context)),
    load: (url, context, next) => (url === ELECTRON_URL
      ? { format: "module", shortCircuit: true, source: "export const { app, BrowserWindow, WebContentsView, Menu, clipboard, dialog, session, shell } = globalThis.__edithStandInElectron;" }
      : next(url, context)),
  });
}
const { createBrowserManager } = canStandIn ? await import("../src/desktop/browser-view.js") : {};
const settle = () => new Promise((resolve) => setImmediate(resolve));
const skip = !canStandIn && "needs module.registerHooks";
const contentsOf = (url) => created.findLast((each) => each.getURL() === url);
const tabView = (browser, id) => browser.view().tabs.find((tab) => tab.id === id);
const waitForPublish = () => new Promise((resolve) => setTimeout(resolve, 120));

// A manager with a window to pop menus over, and its own bookmarks file.
function manager(name) {
  const browser = createBrowserManager({ profilePath: join(fixture, name), bookmarks: createBookmarkStore({ path: newPath(`${name}-bookmarks`) }) });
  browser.attachWindow(new StandInWindow());
  return browser;
}

test("the link under the pointer is the user's, or Orion's while its action runs", { skip }, async () => {
  const browser = manager("browser-link");
  try {
    const id = browser.user.open("https://contoso.example/pricing");
    await settle(); await settle();
    const contents = contentsOf("https://contoso.example/pricing");
    contents.emit("update-target-url", {}, "https://ada:pw@contoso.example/legal");
    await waitForPublish();
    assert.deepEqual(tabView(browser, id).link, { url: "https://contoso.example/legal", agent: false }, "the user's pointer, without credentials");
    // Orion's key press reaches a link (the same event as the user's).
    contents.onCommand = async (method) => { if (method === "Input.dispatchKeyEvent") contents.emit("update-target-url", {}, "https://contoso.example/book"); return {}; };
    await browser.run("press", { tab: id, key: "Tab" }, {});
    await waitForPublish();
    assert.deepEqual(tabView(browser, id).link, { url: "https://contoso.example/book", agent: true }, "Orion's own pointer");
    contents.emit("update-target-url", {}, "");
    await waitForPublish();
    assert.equal(tabView(browser, id).link, null, "off the link");
    contents.emit("update-target-url", {}, "javascript:alert(1)");
    await waitForPublish();
    assert.equal(tabView(browser, id).link, null, "only web addresses");
  } finally { browser.dispose(); }
});

test("page zoom: steps from the panel and the page's keys, not Orion's text", { skip }, async () => {
  const browser = manager("browser-zoom");
  try {
    const id = browser.user.open("https://contoso.example/");
    await settle(); await settle();
    const contents = contentsOf("https://contoso.example/");
    assert.equal(browser.user.zoom(id, "in"), 110);
    assert.equal(tabView(browser, id).zoom, 110);
    // Ctrl+= in the page zooms the page and is not passed on to the app.
    const sent = [];
    const key = (input) => { const event = { prevented: false, preventDefault() { this.prevented = true; } }; contents.emit("before-input-event", event, { type: "keyDown", control: true, ...input }); return event.prevented; };
    assert.equal(key({ key: "=" }), true);
    assert.equal(contents.zoomFactor, 1.25);
    assert.equal(key({ key: "-" }), true);
    assert.equal(contents.zoomFactor, 1.1);
    assert.equal(key({ key: "0" }), true);
    assert.equal(contents.zoomFactor, 1);
    // Ctrl and the mouse wheel.
    contents.emit("zoom-changed", {}, "out");
    assert.equal(contents.zoomFactor, 0.9);
    assert.throws(() => browser.user.zoom(id, "sideways"), /Invalid page zoom/);
    assert.equal(sent.length, 0);
    // Shift with reload skips the cache.
    key({ key: "r", shift: true });
    key({ key: "r" });
    assert.deepEqual(contents.reloads, ["fresh", "reload"]);
    // AltGr can be reported as Control+Alt by a Windows keyboard.
    assert.equal(key({ key: "r", alt: true }), false);
    assert.equal(key({ key: "w", alt: true }), false);
    assert.equal(contents.isDestroyed(), false);
    assert.deepEqual(contents.reloads, ["fresh", "reload"]);
    browser.user.reloadFresh(id);
    assert.equal(contents.reloads.at(-1), "fresh");
  } finally { browser.dispose(); }
});

test("a crashed page uncovers the panel and a failed retry replaces the crash notice", { skip }, async () => {
  const browser = manager("browser-crash");
  const window = new StandInWindow();
  const visible = new Set();
  window.contentView = { addChildView: view => visible.add(view), removeChildView: view => visible.delete(view) };
  browser.attachWindow(window);
  try {
    browser.user.setBounds({ x: 0, y: 0, width: 500, height: 300 });
    const url = "https://contoso.example/crash";
    const id = browser.user.open(url);
    await settle(); await settle();
    const contents = contentsOf(url);
    assert.equal(visible.size, 1);
    contents.emit("did-navigate", {}, url, 500);
    contents.emit("render-process-gone", {}, { reason: "crashed" });
    assert.equal(tabView(browser, id).crashed, true);
    assert.equal(visible.size, 0);
    contents.emit("did-start-navigation", { isMainFrame: false, url });
    assert.equal(visible.size, 0);
    contents.emit("did-start-navigation", { isMainFrame: true, url });
    assert.equal(visible.size, 1);
    contents.emit("did-fail-load", {}, -105, "ERR_NAME_NOT_RESOLVED", url, true);
    assert.equal(tabView(browser, id).crashed, false);
    assert.equal(tabView(browser, id).failed.error, "ERR_NAME_NOT_RESOLVED");
    assert.equal(visible.size, 0);
    contents.emit("did-start-navigation", { isMainFrame: true, url });
    contents.emit("did-navigate", {}, url, 200);
    assert.equal(visible.size, 1);
    assert.equal(tabView(browser, id).failed, null);
  } finally { browser.dispose(); }
});

test("the loading line moves in stages: started, answered, the page's document, done", { skip }, async () => {
  const browser = manager("browser-stages");
  try {
    const id = browser.user.open("https://contoso.example/");
    await settle(); await settle();
    const contents = contentsOf("https://contoso.example/");
    const stages = [];
    for (const event of ["did-start-loading", "did-navigate", "dom-ready", "did-stop-loading"]) {
      contents.emit(event, {}, "https://contoso.example/", 200);
      stages.push(tabView(browser, id).loadStage);
    }
    assert.deepEqual(stages, ["start", "response", "dom", null]);
    // A document ready without a load in progress (a page's own script) starts nothing.
    contents.emit("dom-ready", {});
    assert.equal(tabView(browser, id).loadStage, null);
  } finally { browser.dispose(); }
});

test("Back and Forward list the tab's pages in a native menu; choosing one goes there", { skip }, async () => {
  const browser = manager("browser-history");
  try {
    const id = browser.user.open("https://a.example/");
    await settle(); await settle();
    const contents = contentsOf("https://a.example/");
    await contents.loadURL("https://b.example/");
    await contents.loadURL("https://c.example/");
    assert.equal(tabView(browser, id).canGoBack, true);
    menus.length = 0;
    assert.equal(browser.user.historyMenu(id, "back"), 2, "not the blank page the tab started on");
    assert.deepEqual(menus[0].map((item) => item.label), ["Page at b.example", "Page at a.example"], "nearest first");
    menus[0][1].click();
    assert.equal(contents.active, 1);
    assert.equal(browser.user.historyMenu(id, "forward"), 2);
    assert.deepEqual(menus[1].map((item) => item.label), ["Page at b.example", "Page at c.example"]);
    assert.throws(() => browser.user.historyMenu(id, "up"), /Invalid history direction/);
    // On the first page there is nothing to go back to: the start is blank.
    contents.navigationHistory.goToIndex(1);
    assert.equal(tabView(browser, id).canGoBack, false, "Back does not lead to the blank start");
    browser.user.back(id);
    contents.emit("before-input-event", { preventDefault() {} }, { type: "keyDown", key: "ArrowLeft", alt: true });
    assert.equal(contents.active, 1);
    const back = await browser.run("back", { tab: id }, {});
    assert.equal(back.not_executed, true);
    assert.equal(contents.active, 1);
    // A title with "&" is not a Windows menu accelerator.
    contents.entries[2].title = "Q&A";
    browser.user.historyMenu(id, "forward");
    assert.equal(menus.at(-1)[0].label, "Q&&A");
  } finally { browser.dispose(); }
});

test("'+n' lists every tab of the chat in view in a native menu, the shown one checked", { skip }, async () => {
  const browser = manager("browser-tab-menu");
  try {
    const first = browser.user.open("https://a.example/");
    const second = browser.user.open("https://b.example/");
    await settle(); await settle();
    await browser.run("open", { url: "https://c.example/" }, {});
    menus.length = 0;
    assert.equal(browser.user.tabMenu(), 3);
    const [items] = menus;
    assert.deepEqual(items.map((item) => [item.label, item.checked]),
      [["Page at a.example — a.example", false], ["Page at b.example — b.example", false], ["Page at c.example — c.example · Orion", true]]);
    items[0].click();
    assert.equal(browser.view().activeTabId, first);
    assert.ok(second);
    assert.deepEqual(browser.view().tabs.map((tab) => tab.byAgent), [false, false, true]);
  } finally { browser.dispose(); }
});

test("this chat's downloads are listed with their site and who started them, and one in progress can be cancelled", { skip }, async () => {
  const browser = manager("browser-downloads");
  try {
    const id = browser.user.open("https://contoso.example/");
    await settle(); await settle();
    const contents = contentsOf("https://contoso.example/");
    let received = 4;
    const item = Object.assign(new EventEmitter(), {
      getFilename: () => "whitepaper.pdf", getTotalBytes: () => 10, getReceivedBytes: () => received, setSavePath(path) { this.path = path; },
      getURL: () => "https://ada:pw@files.contoso.example/whitepaper.pdf", cancelled: false,
      cancel() { this.cancelled = true; received = 4; this.emit("done", {}, "cancelled"); },
    });
    sessionEvents.emit("will-download", {}, item, contents);
    const [listed] = browser.view().downloads;
    assert.deepEqual({ ...listed, id: undefined }, { id: undefined, name: "whitepaper.pdf", state: "progressing", received: 0, total: 10, host: "files.contoso.example", byAgent: false });
    assert.equal(browser.user.cancelDownload(listed.id), true);
    assert.equal(item.cancelled, true);
    assert.equal(browser.view().downloads[0].state, "cancelled");
    assert.equal(browser.user.cancelDownload(listed.id), false, "it has ended");
    assert.throws(() => browser.user.cancelDownload("d999"), /not available/);
    assert.ok(id);
  } finally { browser.dispose(); }
});

test("the star's editor and an import go through the one bookmark list", { skip }, async () => {
  const events = [];
  const browser = createBrowserManager({ profilePath: join(fixture, "browser-editor"), bookmarks: createBookmarkStore({ path: newPath("editor-bookmarks") }), send: (event) => events.push(event) });
  browser.attachWindow(new StandInWindow());
  try {
    const id = browser.user.open("https://contoso.example/pricing");
    await settle(); await settle();
    const saved = await browser.user.addBookmark(id);
    assert.equal(saved.folder, "");
    const edited = await browser.user.updateBookmark(saved.id, { title: "Contoso pricing", folder: "CRM shortlist", note: "Prices per seat" });
    assert.deepEqual([edited.title, edited.folder, edited.note], ["Contoso pricing", "CRM shortlist", "Prices per seat"]);
    assert.equal(events.at(-2).type, "browser-bookmarks");
    // Orion sees the folder in its list.
    const listed = await browser.run("bookmarks", {}, {});
    assert.equal(listed.bookmarks[0].folder, "CRM shortlist");
    await assert.rejects(() => browser.user.updateBookmark("b99", { title: "x" }), /no longer saved/);
    // Import: the user chooses a file in Orion's file window.
    chosenFile = null;
    assert.equal(await browser.user.importBookmarks(), null, "no file chosen");
    chosenFile = join(fixture, "exported.html");
    writeFileSync(chosenFile, CHROME_EXPORT);
    assert.deepEqual(await browser.user.importBookmarks(), { added: 4, existing: 0, unusable: 1, over_limit: 0 });
    assert.equal(browser.user.bookmarks().length, 5);
    writeFileSync(chosenFile, "Invoice,Amount\n");
    await assert.rejects(browser.user.importBookmarks(), /not an exported bookmarks file/);
  } finally { chosenFile = null; browser.dispose(); }
});
