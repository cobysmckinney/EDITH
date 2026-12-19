// Orion's list of visited pages (#848, src/browser/visits.js) and each
// chat's timeline in the Library: what the list keeps (addresses without
// credentials or fragments, titles, when, by whom), for how long, that a
// run's browsing is not on it, that "Clear browsing data" and Clear history
// forget it, and that it reaches neither diagnostics nor the browser tool.
// The manager runs on a stand-in for Electron (test/helpers/browser-stand-in.js).
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const fixture = mkdtempSync(join(tmpdir(), "orion-browser-visits-"));
const originalEnv = { ...process.env };
process.env.HOME = fixture; process.env.USERPROFILE = fixture;
after(() => {
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
  Object.assign(process.env, originalEnv);
  rmSync(fixture, { recursive: true, force: true });
});

const { createVisitStore, visitUrl, visitMatches, VISIT_DAYS, VISITS_PATH } = await import("../src/browser/visits.js");
const { standInBrowser } = await import("./helpers/browser-stand-in.js");
const stand = await standInBrowser();
const { skip } = stand;
const { createBookmarkStore } = await import("../src/browser/bookmarks.js");
const { diagnosticEvents } = await import("../src/diagnostics.js");
const { BROWSER_OPERATIONS } = await import("../src/browser/operations.js");
const { DATA_DIR_LABEL } = await import("../src/constants.js");
const { visitsOf, timelineOf, timelineText, byDay, dayLabel, suggestionRows } = await import("../src/desktop/renderer/browser-panel-view.js");

const DAY = 24 * 60 * 60 * 1000;
let fileCount = 0;
const freshPath = () => join(fixture, `visits-${++fileCount}.json`);

test("the list lives beside the bookmarks, in Orion's data folder", () => {
  assert.equal(VISITS_PATH.endsWith("browser-visits.json"), true);
  assert.equal(VISITS_PATH.startsWith(fixture), true, `under the data folder (${DATA_DIR_LABEL})`);
});

test("a visit keeps a web address without credentials or the part after #", () => {
  assert.equal(visitUrl("https://ada:secret@crm.example/orders?id=4#row-7"), "https://crm.example/orders?id=4");
  assert.equal(visitUrl("http://lakeside.example/"), "http://lakeside.example/");
  for (const value of ["about:blank", "file:///C:/notes.txt", "javascript:alert(1)", "chrome://settings", "", null, 42]) assert.equal(visitUrl(value), null, String(value));
  assert.equal(visitMatches({ title: "Fabrikam pricing", url: "https://fabrikam.example/pricing" }, "fab PRICING"), true);
  assert.equal(visitMatches({ title: "Fabrikam pricing", url: "https://fabrikam.example/pricing" }, "fab calculator"), false);
});

test("visits are written together, newest first, one a page; a title arriving later names it", async () => {
  let now = Date.parse("2026-12-10T10:00:00Z");
  const path = freshPath();
  const visits = createVisitStore({ path, now: () => now, writeDelayMs: 60_000 });
  assert.equal(visits.record({ url: "https://crm.example/login", by: "agent", chat: "chat-a" }), true);
  now += 1000;
  assert.equal(visits.record({ url: "https://g2.example/crm", title: "G2: CRM\u0000 reviews\n", by: "user", chat: "chat-b" }), true);
  assert.equal(visits.record({ url: "about:blank" }), false);
  assert.equal(existsSync(path), false, "nothing written yet: the changes gather");
  assert.deepEqual(visits.list({ chat: "chat-a" }).map((visit) => visit.url), ["https://g2.example/crm", "https://crm.example/login"], "pending visits are listed");
  await visits.flush();
  assert.equal(existsSync(path), true);
  const saved = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(saved.version, 1);
  assert.deepEqual(saved.visits.map((visit) => visit.title), ["G2: CRM reviews", ""], "one plain line");

  // The same page again moves to the top and keeps its title; a title learnt later renames it.
  now += 1000;
  visits.record({ url: "https://crm.example/login#top", by: "user", chat: "chat-a" });
  visits.retitle("https://g2.example/crm", "G2 reviews: CRM");
  await visits.flush();
  const listed = visits.list({ chat: "chat-a" });
  assert.deepEqual(listed.map(({ url, title, by, here }) => ({ url, title, by, here })), [
    { url: "https://crm.example/login", title: "", by: "user", here: true },
    { url: "https://g2.example/crm", title: "G2 reviews: CRM", by: "user", here: false },
  ]);
  assert.equal(listed[0].at, new Date(now).toISOString());
  assert.equal("chat" in listed[0], false, "a chat's id stays in the file");
  assert.deepEqual(visits.list({ query: "reviews" }).map((visit) => visit.url), ["https://g2.example/crm"]);
  assert.equal(visits.list({ limit: 1 }).length, 1);
});

test(`visits older than ${VISIT_DAYS} days are dropped, and a damaged entry is skipped`, async () => {
  const now = Date.parse("2026-12-10T10:00:00Z");
  const path = freshPath();
  writeFileSync(path, JSON.stringify({ version: 1, futureField: "kept", visits: [
    { url: "https://recent.example/", title: "Recent", at: new Date(now - 2 * DAY).toISOString(), by: "user", chat: "chat-a" },
    { url: "https://old.example/", title: "Old", at: new Date(now - (VISIT_DAYS + 1) * DAY).toISOString(), by: "user" },
    { url: "javascript:alert(1)", at: new Date(now).toISOString() },
    { url: "https://no-time.example/" },
    "not a visit",
  ] }));
  const visits = createVisitStore({ path, now: () => now, writeDelayMs: 60_000 });
  assert.deepEqual(visits.list().map((visit) => visit.url), ["https://recent.example/"]);
  visits.record({ url: "https://new.example/" });
  await visits.flush();
  const saved = JSON.parse(readFileSync(path, "utf8"));
  assert.deepEqual(saved.visits.map((visit) => visit.url), ["https://new.example/", "https://recent.example/"], "the old one is gone from the file too");
  assert.equal(saved.futureField, "kept", "a field a newer Orion wrote is kept");
});

test("Clear history removes the file and what waits to be written; no copy of the list is kept", async () => {
  const path = freshPath();
  const visits = createVisitStore({ path, writeDelayMs: 60_000 });
  visits.record({ url: "https://crm.example/" });
  await visits.flush();
  visits.record({ url: "https://waiting.example/" });
  await visits.clear();
  assert.equal(existsSync(path), false);
  assert.deepEqual(visits.list(), []);
  await visits.flush();
  assert.equal(existsSync(path), false, "a visit recorded before the clear is not written after it");
  assert.deepEqual(readdirSync(fixture).filter((name) => name.startsWith("visits-") && name.endsWith(".bak")), [], "a record store keeps no .bak");
});

test("the browser tool has no operation that reads the list", () => {
  for (const name of BROWSER_OPERATIONS) assert.doesNotMatch(name, /history|visit/i, name);
});

// --- The manager: what it records, the timeline, clearing -----------------------

function manager(name, options = {}) {
  const visits = createVisitStore({ path: join(fixture, `${name}-visits.json`), writeDelayMs: 60_000 });
  const browser = stand.createBrowserManager({ profilePath: join(fixture, name), bookmarks: createBookmarkStore({ path: join(fixture, `${name}-bookmarks.json`) }), visits, ...options });
  browser.attachWindow(new stand.StandInWindow());
  browser.showChat("chat-a");
  return { browser, visits };
}

test("a chat's pages are recorded by who browsed there; a run's are not; the timeline lists opens and closes", { skip }, async () => {
  const { browser, visits } = manager("record");
  try {
    const opened = await browser.run("open", { url: "https://crm.example/orders#row-3" }, { chat: "chat-a" });
    await stand.settle();
    const page = stand.contentsOf("https://crm.example/orders#row-3");
    page.entries[page.active].title = "Orders";
    page.emit("page-title-updated", {}, "Orders");
    const mine = browser.user.open("https://g2.example/crm");
    await stand.settle(); await stand.settle();
    await browser.run("open", { url: "https://scheduled.example/report" }, { run: "run-1" });
    await stand.settle();

    const listed = browser.user.history({});
    assert.deepEqual(listed.map(({ url, by, here }) => ({ url, by, here })), [
      { url: "https://g2.example/crm", by: "user", here: true },
      { url: "https://crm.example/orders", by: "agent", here: true },
    ], "a run's browsing is not recorded");
    assert.equal(listed[1].title, "Orders");
    assert.throws(() => browser.user.history({ query: "x".repeat(201) }), /Invalid history request/);
    assert.throws(() => browser.user.history({ limit: 0 }), /Invalid history request/);

    browser.user.close(typeof mine === "string" ? mine : mine?.id ?? browser.view().activeTabId);
    await browser.run("close_tab", { tab: opened.tab }, { chat: "chat-a" });
    const timeline = timelineOf(browser.user.timeline());
    assert.deepEqual(timeline.map(timelineText), ["Orion closed Orders", "You closed Page at g2.example", "You opened g2.example", "Orion opened Orders"]);
    assert.equal(timeline.every((entry) => entry.open === false), true, "both tabs are closed");

    // Another chat has a timeline of its own.
    browser.showChat("chat-b");
    assert.deepEqual(browser.user.timeline(), []);
    assert.equal(browser.user.history({}).every((visit) => visit.here === false), true, "the visits were in chat-a");
    browser.showChat("chat-a");

    const logged = JSON.stringify(diagnosticEvents());
    for (const word of ["crm.example", "g2.example", "Orders"]) assert.equal(logged.includes(word), false, `${word} never reaches diagnostics`);
    await visits.flush();
  } finally { browser.dispose(); }
});

test("waking an unloaded tab keeps the original visit and who made it", { skip }, async () => {
  const { browser } = manager("wake", { maxLoadedTabs: 1 });
  try {
    const url = "https://orders.example/weekly";
    const { tab } = await browser.run("open", { url }, { chat: "chat-a" });
    await stand.settle();
    const history = browser.user.history({});
    const timeline = browser.user.timeline();
    assert.equal(history[0].by, "agent");
    browser.showChat("chat-b");
    browser.user.open("https://other.example/");
    await stand.settle(); await stand.settle();
    assert.equal((await browser.run("tabs", {}, { chat: "chat-a" })).tabs[0].unloaded, true);
    browser.showChat("chat-a");
    await stand.settle(); await stand.settle(); await stand.settle();
    assert.deepEqual(browser.user.timeline(), timeline);
    assert.deepEqual(browser.user.history({}).filter(entry => entry.here), history);
    browser.user.navigate(tab, "https://orders.example/today");
    await stand.settle(); await stand.settle();
    assert.equal(browser.user.timeline().length, 2, "a later navigation is still a visit");
  } finally { browser.dispose(); }
});

test("an interrupted background reload cannot hide a later visit", { skip }, async () => {
  const { browser } = manager("interrupt");
  try {
    const url = "https://idle.example/";
    await browser.run("open", { url }, { chat: "chat-a" });
    await stand.settle();
    const page = stand.contentsOf(url);
    page.reload = () => page.emit("did-start-navigation", { url, isMainFrame: true });
    await browser.user.clearData();
    const next = "https://idle.example/other";
    page.emit("did-start-navigation", { url: next, isMainFrame: true });
    page.emit("did-navigate", {}, next, 200);
    assert.deepEqual(browser.user.history({}).map(entry => entry.url), [next]);
  } finally { browser.dispose(); }
});

test("Clear browsing data and Clear history forget the list and the timelines; bookmarks stay", { skip }, async () => {
  const { browser, visits } = manager("clear");
  try {
    await browser.run("open", { url: "https://crm.example/" }, { chat: "chat-a" });
    await stand.settle();
    await visits.flush();
    assert.equal(existsSync(join(fixture, "clear-visits.json")), true);
    const page = stand.contentsOf("https://crm.example/");
    page.reload = () => {
      page.emit("did-start-navigation", { url: page.getURL(), isMainFrame: true });
      page.emit("did-navigate", {}, "https://crm.example/signed-out", 200);
    };
    await browser.user.clearData();
    assert.equal(existsSync(join(fixture, "clear-visits.json")), false);
    assert.deepEqual(browser.user.history({}), []);
    assert.deepEqual(browser.user.timeline(), []);

    page.emit("did-start-navigation", { url: page.getURL(), isMainFrame: true });
    page.emit("did-navigate", {}, page.getURL(), 200);
    assert.equal(browser.user.timeline().length, 1, "a later user reload is recorded");
    await browser.user.clearHistory();
    browser.user.open("https://g2.example/");
    await stand.settle(); await stand.settle();
    assert.equal(browser.user.history({}).length, 1);
    assert.equal(await browser.user.clearHistory(), true);
    assert.deepEqual(browser.user.history({}), []);
    assert.deepEqual(browser.user.timeline(), []);
    assert.match(JSON.stringify(diagnosticEvents()), /browser_history_cleared/);
  } finally { browser.dispose(); }
});

// --- The panel's helpers ----------------------------------------------------------

test("the panel takes only web visits and timeline entries, and words them", () => {
  const at = "2026-12-10T10:03:00.000Z";
  assert.deepEqual(visitsOf([{ url: "https://crm.example/", title: "", at, by: "agent", here: true }, { url: "javascript:x", at }, { url: "https://x.example/", at: "soon" }, null]),
    [{ url: "https://crm.example/", title: "crm.example", at, byAgent: true, here: true }]);
  assert.deepEqual(visitsOf("nope"), []);
  const entries = timelineOf([{ at: 5, kind: "closed", by: "agent", tab: "t1", url: "https://crm.example/login", title: "Login", open: false },
    { at: 4, kind: "opened-something", by: "user" }, { at: "x", kind: "visited" }]);
  assert.equal(entries.length, 1);
  assert.equal(timelineText(entries[0]), "Orion closed Login");
  assert.equal(timelineText(entries[0], { botName: "Research" }), "Research closed Login");
  assert.equal(timelineText({ kind: "visited", byAgent: false, title: "", url: "" }), "You opened a page");
});

test("History groups visits by day", () => {
  const now = new Date(2026, 11, 10, 15, 0).getTime();
  const items = [new Date(2026, 11, 10, 9).toISOString(), new Date(2026, 11, 10, 8).toISOString(), new Date(2026, 11, 9, 20).toISOString(), new Date(2026, 10, 30, 9).toISOString()].map((at) => ({ at }));
  const groups = byDay(items, now);
  assert.deepEqual(groups.map((group) => [group.day, group.items.length]).slice(0, 2), [["Today", 2], ["Yesterday", 1]]);
  assert.equal(groups.length, 3);
  assert.equal(dayLabel(items[3].at, now), groups[2].day);
});

test("suggestions: this chat's tabs, bookmarks, visited pages not already there, the web, then asking Orion", () => {
  const tabs = [{ id: "t1", url: "https://fabrikam.example/pricing", title: "Fabrikam CRM pricing", byAgent: true }, { id: "t2", url: "about:blank", title: "" }];
  const bookmarks = [{ id: "b1", url: "https://fabrikam.example/security", title: "Fabrikam CRM security", folder: "", note: "SOC 2 report is behind a form", byAgent: true }];
  const visits = [{ url: "https://fabrikam.example/pricing", title: "Fabrikam CRM pricing", at: "2026-12-10T10:00:00Z" },
    { url: "https://fabrikam.example/calculator", title: "Fabrikam price calculator", at: "2026-12-09T10:00:00Z", here: false },
    { url: "https://other.example/", title: "Other", at: "2026-12-09T10:00:00Z" }];
  const rows = suggestionRows(" fab ", { tabs, bookmarks, visits });
  assert.deepEqual(rows.map((row) => row.kind), ["tab", "bookmark", "visited", "search", "ask"]);
  assert.equal(rows[2].url, "https://fabrikam.example/calculator", "a visit already open as a tab is not repeated");
  assert.equal(rows.at(-1).text, "fab");
  assert.deepEqual(suggestionRows("   ", { tabs, bookmarks, visits }), []);
  assert.deepEqual(suggestionRows("zzz", { tabs, bookmarks, visits }).map((row) => row.kind), ["search", "ask"]);
});
