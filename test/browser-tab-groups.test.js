// The Browser panel's direction C, first part (#848): tabs grouped into
// Wingman's (with its 8-tab budget) and the user's, and the activity line
// under the page that says what Wingman is doing in the shown tab. Pure
// helpers run as they are; the browser manager runs on a stand-in for
// Electron (test/helpers/browser-stand-in.js).
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const fixture = mkdtempSync(join(tmpdir(), "wingman-browser-groups-"));
const originalEnv = { ...process.env };
process.env.HOME = fixture; process.env.USERPROFILE = fixture;
after(() => {
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
  Object.assign(process.env, originalEnv);
  rmSync(fixture, { recursive: true, force: true });
});

const { activityOf, targetName, ACTIVITY_OPERATIONS } = await import("../src/browser/activity.js");
const { groupedTabs, statusOf, activityText, tabTooltip, waitedFor, siteLetter, browserViewOf } = await import("../src/desktop/renderer/browser-panel-view.js");
const { createBookmarkStore } = await import("../src/browser/bookmarks.js");
const stand = await standIn();
async function standIn() {
  const { standInBrowser } = await import("./helpers/browser-stand-in.js");
  return standInBrowser();
}
const { skip } = stand;

// --- The activity: what Wingman does, never what it types ----------------------

test("an activity names the operation and what it acts on, never text typed or a form's values", () => {
  assert.deepEqual(activityOf("open", { url: "https://ada:pw@contoso.example/pricing?q=1" }), { operation: "open", host: "contoso.example" });
  assert.deepEqual(activityOf("type", { tab: "t1", ref: "e4", text: "hunter22" }), { operation: "type" }, "the text is not kept");
  assert.deepEqual(activityOf("fill", { tab: "t1", fields: [{ ref: "e1", text: "secret" }, { ref: "e2", checked: true }] }), { operation: "fill", count: 2 });
  assert.deepEqual(activityOf("press", { tab: "t1", key: "Control+A" }), { operation: "press", key: "Control+A" });
  assert.deepEqual(activityOf("wait_for", { tab: "t1", download: true }), { operation: "wait_for", download: true });
  assert.deepEqual(activityOf("upload", { tab: "t1", ref: "e2", files: ["C:/a.pdf", "C:/b.pdf"] }), { operation: "upload", count: 2 }, "no file names");
  for (const operation of ["status", "tabs", "show", "bookmarks", "bookmark", "close_tab", "downloads", "nonsense"]) assert.equal(activityOf(operation, {}), null, operation);
  assert.ok(ACTIVITY_OPERATIONS.every((operation) => activityOf(operation, {})?.operation === operation));
});

test("a control's name comes from the page agent's description: its quoted name, else its role", () => {
  assert.equal(targetName('[e12] button "Book 08:00 – 12:00"'), "Book 08:00 – 12:00");
  assert.equal(targetName('[e3] textbox "Say \\"hi\\""'), 'Say "hi"');
  assert.equal(targetName("[e7] checkbox"), "checkbox");
  assert.equal(targetName(`[e1] link "${"x".repeat(200)}"`).length, 80, "short");
  assert.equal(targetName('[e1] link "a\u202Eb\nc"'), "a b c", "one plain line");
  assert.equal(targetName(null), "");
});

test("the activity line words what Wingman is doing; a tab's tooltip what it did there", () => {
  assert.equal(activityText({ operation: "read", target: "", host: "", count: 0, key: "", download: false }), "Wingman is reading this page");
  assert.equal(activityText({ operation: "click", target: "Book 08:00 – 12:00" }), 'Wingman is clicking "Book 08:00 – 12:00"');
  assert.equal(activityText({ operation: "click", target: "" }), "Wingman is clicking on the page");
  assert.equal(activityText({ operation: "open", host: "contoso.example" }), "Wingman is opening contoso.example");
  assert.equal(activityText({ operation: "fill", count: 1 }), "Wingman is filling in 1 field");
  assert.equal(activityText({ operation: "wait_for", download: true }), "Wingman is waiting for a download");
  assert.equal(activityText(null), "Wingman is working in this tab. You can still click and type.");
  const at = new Date(2026, 11, 11, 10, 3).getTime();
  const tooltip = tabTooltip({ url: "https://fabrikam.example/pricing", byAgent: true, openedAt: at - 60_000, lastAction: { operation: "read", at } }, "Fabrikam CRM pricing");
  assert.match(tooltip, /^Fabrikam CRM pricing · fabrikam\.example · Opened by Wingman at .+ · Wingman read it at .+$/);
  assert.equal(tabTooltip({ url: "https://g2.example/", byAgent: false, openedAt: at, lastAction: null }, "G2 reviews"), "G2 reviews · g2.example");
  assert.equal(waitedFor(1_000, 66_000), "1:05");
  assert.equal(waitedFor(5_000, 1_000), "0:00");
  assert.deepEqual(["https://www.contoso.example/", "http://lakeside.example/", "about:blank"].map(siteLetter), ["C", "L", ""]);
});

test("the event's view keeps a well-formed activity, the tab's record and Wingman's budget", () => {
  const view = browserViewOf({ maxAgentTabs: 8, tabs: [
    { id: "t1", url: "https://a.example/", agent: true, activity: { operation: "click", target: 'Save\u0000', key: 7 }, lastAction: { operation: "click", at: 1_700_000_000_000 }, openedAt: 1_700_000_000_000 },
    { id: "t2", url: "https://b.example/", activity: { operation: "steal_cookies" }, lastAction: { operation: "read", at: "soon" }, openedAt: -4, handoff: { reason: "Sign in", waiting: true, since: 5 } },
  ] });
  assert.deepEqual(view.tabs[0].activity, { operation: "click", target: "Save", host: "", count: 0, key: "", download: false });
  assert.deepEqual([view.tabs[0].lastAction, view.tabs[0].openedAt], [{ operation: "click", at: 1_700_000_000_000 }, 1_700_000_000_000]);
  assert.deepEqual([view.tabs[1].activity, view.tabs[1].lastAction, view.tabs[1].openedAt], [null, null, null]);
  assert.equal(view.tabs[1].handoff.since, 5);
  assert.equal(view.maxAgentTabs, 8);
  assert.equal(browserViewOf({ tabs: [], maxAgentTabs: "all" }).maxAgentTabs, 8);
  assert.deepEqual(statusOf(view.tabs[0]), { kind: "working", activity: view.tabs[0].activity });
});

// --- The two groups ------------------------------------------------------------

const tab = (id, byAgent, extra = {}) => ({ id, byAgent, unloaded: false, ...extra });
const ids = ({ wingman, yours, hidden }) => ({ wingman: wingman.map((item) => item.id), yours: yours.map((item) => item.id), hidden });

test("Wingman's tabs come first and the user's after, each in their order", () => {
  const tabs = [tab("t1", false), tab("t2", true), tab("t3", true), tab("t4", false)];
  assert.deepEqual(ids(groupedTabs(tabs, "t1", 8)), { wingman: ["t2", "t3"], yours: ["t1", "t4"], hidden: 0 });
  assert.deepEqual(ids(groupedTabs([tab("t1", false)], "t1", 8)), { wingman: [], yours: ["t1"], hidden: 0 });
});

test("short of room the shown tab and one of the user's keep a place, unloaded tabs go first", () => {
  const tabs = [tab("t1", true), tab("t2", true, { unloaded: true }), tab("t3", true), tab("t4", true), tab("t5", false, { unloaded: true }), tab("t6", false)];
  assert.deepEqual(ids(groupedTabs(tabs, "t4", 3)), { wingman: ["t1", "t4"], yours: ["t6"], hidden: 3 }, "the shown tab, a loaded one of Wingman's, one of the user's");
  assert.deepEqual(ids(groupedTabs(tabs, "t5", 2)), { wingman: ["t1"], yours: ["t5"], hidden: 4 }, "the shown tab even when unloaded");
  assert.deepEqual(ids(groupedTabs(tabs, "t1", 1)), { wingman: ["t1"], yours: [], hidden: 5 }, "with one place only the shown tab");
  assert.deepEqual(ids(groupedTabs(tabs.slice(0, 4), "t3", 2)), { wingman: ["t1", "t3"], yours: [], hidden: 2 });
});

// --- The manager keeps each tab's activity and record ----------------------------

function manager(name) {
  const browser = stand.createBrowserManager({ profilePath: join(fixture, name), bookmarks: createBookmarkStore({ path: join(fixture, `${name}-bookmarks.json`) }) });
  browser.attachWindow(new stand.StandInWindow());
  return browser;
}
const tabOf = (browser, id) => browser.view().tabs.find((item) => item.id === id);

test("while Wingman works in a tab the view says what, and the tab keeps when it opened and what Wingman last did", { skip }, async () => {
  const browser = manager("browser-activity");
  try {
    const before = Date.now();
    const opened = await browser.run("open", { url: "https://contoso.example/pricing" }, { chat: null });
    assert.equal(opened.ok, true, JSON.stringify(opened));
    let view = tabOf(browser, opened.tab);
    assert.equal(view.byAgent, true);
    assert.ok(view.openedAt >= before && view.openedAt <= Date.now(), "when it was opened");
    assert.deepEqual(view.activity, { operation: "open", host: "contoso.example" }, "shown as long as Wingman is shown working here");
    assert.equal(view.lastAction.operation, "open");
    assert.equal(browser.view().maxAgentTabs, 8);

    // A wait that runs a while: the line says what Wingman waits for meanwhile.
    const waiting = browser.run("wait_for", { tab: opened.tab, download: true, timeout_ms: 600 }, { chat: null });
    await stand.published();
    view = tabOf(browser, opened.tab);
    assert.deepEqual(view.activity, { operation: "wait_for", download: true });
    assert.equal(view.agent, true);
    await waiting;
    view = tabOf(browser, opened.tab);
    assert.equal(view.lastAction.operation, "wait_for");

    // A click on a control: the line names it as the page describes it.
    const page = stand.contentsOf("https://contoso.example/pricing");
    page.onCommand = async (method, params) => {
      if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "main" } } };
      if (method === "Page.createIsolatedWorld") return { executionContextId: 7 };
      if (method === "Runtime.evaluate" && params.expression.includes('"method":"describeRef"')) return { result: { value: { result: '[e5] button "Start a trial"', nextRef: 1 } } };
      return {};
    };
    await browser.run("click", { tab: opened.tab, ref: "e5" }, { chat: null }).catch(() => {});
    await stand.published();
    view = tabOf(browser, opened.tab);
    assert.equal(view.activity?.operation, "click");
    assert.equal(view.activity?.target, "Start a trial");
    assert.equal(view.lastAction.operation, "click");
  } finally { browser.dispose(); }
});

test("the user's own tab has no activity until Wingman works there, and Wingman's operations elsewhere leave it alone", { skip }, async () => {
  const browser = manager("browser-activity-user");
  try {
    const own = browser.user.open("https://news.example/");
    await stand.settle(); await stand.settle();
    let view = tabOf(browser, own);
    assert.deepEqual([view.byAgent, view.activity, view.lastAction], [false, null, null]);
    await browser.run("bookmarks", {}, { chat: null });
    await browser.run("status", {}, { chat: null });
    view = tabOf(browser, own);
    assert.deepEqual([view.activity, view.lastAction], [null, null], "not work in a page");
    await browser.run("scroll", { tab: own, delta_y: 200 }, { chat: null }).catch(() => {});
    view = tabOf(browser, own);
    assert.equal(view.lastAction?.operation, "scroll", "Wingman's work in the user's tab is on its record too");
  } finally { browser.dispose(); }
});
