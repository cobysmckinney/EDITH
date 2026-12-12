// Take over and hand back (#848): the user takes a tab over in the Browser
// panel, Wingman's operations in that tab wait until they hand it back, and
// the note they hand back with reaches Wingman in the browser tool's result,
// never diagnostics. The manager runs on a stand-in for Electron
// (test/helpers/browser-stand-in.js).
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const fixture = mkdtempSync(join(tmpdir(), "wingman-browser-take-over-"));
const originalEnv = { ...process.env };
process.env.HOME = fixture; process.env.USERPROFILE = fixture;
after(() => {
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
  Object.assign(process.env, originalEnv);
  rmSync(fixture, { recursive: true, force: true });
});

const { standInBrowser } = await import("./helpers/browser-stand-in.js");
const stand = await standInBrowser();
const { skip } = stand;
const { createBookmarkStore } = await import("../src/browser/bookmarks.js");
const { diagnosticEvents } = await import("../src/diagnostics.js");
const { statusOf, canTakeOver, browserViewOf } = await import("../src/desktop/renderer/browser-panel-view.js");

function manager(name, options = {}) {
  const browser = stand.createBrowserManager({ profilePath: join(fixture, name), bookmarks: createBookmarkStore({ path: join(fixture, `${name}-bookmarks.json`) }), ...options });
  browser.attachWindow(new stand.StandInWindow());
  browser.showChat("chat-a");
  return browser;
}
const chat = { chat: "chat-a" };
const tabOf = (browser, id) => browser.view().tabs.find((item) => item.id === id);
// Whether a promise has settled by the next few turns of the event loop.
async function settled(promise) {
  let done = false;
  promise.then(() => { done = true; }, () => { done = true; });
  for (let i = 0; i < 5; i++) await stand.settle();
  return done;
}
const NOTE = "Book the afternoon instead, the morning is taken";

test("Wingman's operations in a tab the user took over wait, and the hand-back note reaches the waiting one", { skip }, async () => {
  const browser = manager("take-over");
  try {
    const opened = await browser.run("open", { url: "https://facilities.example/rooms" }, chat);
    assert.equal(browser.user.takeOver(opened.tab), true);
    assert.equal(browser.user.takeOver(opened.tab), false, "already the user's");
    assert.ok(tabOf(browser, opened.tab).takenOver.since > 0);
    assert.equal(tabOf(browser, opened.tab).takenOver.waiting, false);

    const scrolling = browser.run("scroll", { tab: opened.tab, delta_y: 300 }, chat);
    const reading = browser.run("snapshot", { tab: opened.tab }, chat);
    assert.equal(await settled(scrolling), false, "the operation waits");
    assert.equal(await settled(reading), false, "and the one after it");
    assert.equal(tabOf(browser, opened.tab).takenOver.waiting, true, "the panel says Wingman waits");
    // Other tabs and the chat's other operations go on meanwhile.
    assert.equal((await browser.run("tabs", {}, chat)).ok, true);

    assert.equal(browser.user.handBack(opened.tab, `  ${NOTE}\u0000 `), true);
    const scrolled = await scrolling;
    assert.equal(scrolled.taken_over?.handed_back, true, JSON.stringify(scrolled));
    assert.equal(scrolled.taken_over.note, NOTE, "one plain line");
    assert.equal(scrolled.taken_over.by, "the user");
    assert.ok(scrolled.taken_over.paused_ms >= 0);
    const read = await reading;
    assert.equal(read.taken_over, undefined, "the one queued behind it goes on after it: the note is given once");
    assert.equal(tabOf(browser, opened.tab).takenOver, null);
    assert.equal(browser.user.handBack(opened.tab, "again"), false, "not taken over now");

    const after = await browser.run("scroll", { tab: opened.tab, delta_y: 10 }, chat);
    assert.equal(after.taken_over, undefined, "the note is given once");
    const logged = JSON.stringify(diagnosticEvents());
    assert.equal(logged.includes("afternoon"), false, "the note never reaches diagnostics");
    assert.match(logged, /browser_take_over/);
  } finally { browser.dispose(); }
});

test("a note handed back while Wingman was not working there comes with its next browser result in the chat", { skip }, async () => {
  const browser = manager("take-over-later");
  try {
    const opened = await browser.run("open", { url: "https://contoso.example/pricing" }, chat);
    browser.user.takeOver(opened.tab);
    browser.user.handBack(opened.tab, NOTE);
    const listed = await browser.run("tabs", {}, chat);
    assert.deepEqual(listed.taken_over, { by: "the user", tab: opened.tab, handed_back: true, note: NOTE });
    assert.equal((await browser.run("status", {}, chat)).taken_over, undefined, "once");
    // Another chat's results never carry it.
    browser.user.takeOver(opened.tab);
    browser.user.handBack(opened.tab, "for chat a only");
    assert.equal((await browser.run("tabs", {}, { chat: "chat-b" })).taken_over, undefined);
    assert.equal((await browser.run("tabs", {}, chat)).taken_over.note, "for chat a only");
    // A hand-back without a note leaves nothing to tell.
    browser.user.takeOver(opened.tab);
    browser.user.handBack(opened.tab, "");
    assert.equal((await browser.run("tabs", {}, chat)).taken_over, undefined);
  } finally { browser.dispose(); }
});

test("a pause ends with a refusal when the time runs out, the tab closes or the window closes, and a Stop cancels it", { skip }, async () => {
  const browser = manager("take-over-ends", { handoffLimitMs: 150 });
  try {
    const first = await browser.run("open", { url: "https://a.example/" }, chat);
    browser.user.takeOver(first.tab);
    const timedOut = await browser.run("click", { tab: first.tab, x: 5, y: 5 }, chat);
    assert.equal(timedOut.not_executed, true);
    assert.match(timedOut.error, /did not hand it back within/);
    assert.ok(tabOf(browser, first.tab).takenOver, "the tab stays the user's");

    const closing = browser.run("click", { tab: first.tab, x: 5, y: 5 }, chat);
    await stand.settle();
    browser.user.close(first.tab);
    const closed = await closing;
    assert.deepEqual([closed.not_executed, closed.tab_closed], [true, true]);

    const second = await browser.run("open", { url: "https://b.example/" }, chat);
    browser.user.takeOver(second.tab);
    const stop = new AbortController();
    const stopped = browser.run("scroll", { tab: second.tab, delta_y: 5 }, { ...chat, signal: stop.signal });
    await stand.settle();
    stop.abort(new Error("Stopped"));
    await assert.rejects(stopped, /Stopped/);
    assert.equal(tabOf(browser, second.tab).takenOver.waiting, false, "nothing waits after a Stop");

    const windowGone = browser.run("scroll", { tab: second.tab, delta_y: 5 }, chat);
    await stand.settle();
    browser.continueWithoutWindow();
    const gone = await windowGone;
    assert.equal(gone.not_executed, true);
    assert.match(gone.error, /window closed/);
  } finally { browser.dispose(); }
});

test("closing a tab and showing it wait too; a tab handed to the user cannot be taken over, nor another chat's", { skip }, async () => {
  const browser = manager("take-over-other");
  try {
    const opened = await browser.run("open", { url: "https://a.example/" }, chat);
    browser.user.takeOver(opened.tab);
    const closing = browser.run("close_tab", { tab: opened.tab }, chat);
    assert.equal(await settled(closing), false);
    browser.user.handBack(opened.tab, "close it");
    const closed = await closing;
    assert.equal(closed.closed, opened.tab);
    assert.equal(closed.taken_over.note, "close it");

    const shown = await browser.run("open", { url: "https://b.example/" }, chat);
    const handOff = browser.run("show", { tab: shown.tab, reason: "Sign in", wait: true }, chat);
    await stand.settle();
    assert.equal(browser.user.takeOver(shown.tab), false, "Wingman already handed it to the user");
    browser.user.handoff(shown.tab, true);
    await handOff;

    browser.showChat("chat-b");
    assert.throws(() => browser.user.takeOver(shown.tab), /not open in this chat/);
    browser.showChat("chat-a");
    assert.throws(() => browser.user.handBack(shown.tab, "x".repeat(501)), /Invalid note/);
  } finally { browser.dispose(); }
});

test("the line under the page: Take over while Wingman works, Hand back while the user has the tab", () => {
  const view = browserViewOf({ tabs: [
    { id: "t1", url: "https://a.example/", agent: true },
    { id: "t2", url: "https://a.example/", agent: true, takenOver: { since: 1_700_000_000_000, waiting: true }, link: { url: "https://a.example/next", agent: false } },
    { id: "t3", url: "https://a.example/", agent: true, handoff: { reason: "Sign in", waiting: true } },
    { id: "t4", url: "https://a.example/", takenOver: { since: "now" } },
  ] });
  const [working, yours, handedOff, malformed] = view.tabs;
  assert.deepEqual([canTakeOver(working), canTakeOver(yours), canTakeOver(handedOff)], [true, false, false]);
  assert.deepEqual(statusOf(yours), { kind: "yours", since: 1_700_000_000_000, waiting: true, link: { url: "https://a.example/next", host: "a.example", rest: "/next" } });
  assert.equal(malformed.takenOver, null);
});
