// Take over and hand back (#848): the user takes a tab over in the Browser
// panel, Orion's operations in that tab wait until they hand it back, and
// the note they hand back with reaches Orion in the browser tool's result
// (or, when nothing waited, the tab's chat: onHandBackNote), never
// diagnostics. The manager runs on a stand-in for Electron
// (test/helpers/browser-stand-in.js).
import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { fixtureHome } from "./helpers/fixture-home.js";
import { standInBrowser } from "./helpers/browser-stand-in.js";

const { home: fixture } = fixtureHome("browser-take-over");

const stand = await standInBrowser();
const { skip } = stand;
const { createBookmarkStore } = await import("../src/browser/bookmarks.js");
const { diagnosticEvents } = await import("../src/diagnostics.js");
const { setBrowserHost } = await import("../src/browser/host.js");
const { browserTool } = await import("../src/features/browser.js");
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

test("Orion's operations in a tab the user took over wait, and the hand-back note reaches the waiting one", { skip }, async () => {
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
    assert.equal(tabOf(browser, opened.tab).takenOver.waiting, true, "the panel says Orion waits");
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

test("a note handed back while no operation waited there goes into the tab's own chat as the user's message, and only there", { skip }, async () => {
  const posted = [];
  // A chat that cannot take a note (it closed meanwhile) throws.
  const browser = manager("take-over-later", { onHandBackNote: (post) => { if (post.note.startsWith("lost")) throw new Error("That chat is closed."); posted.push(post); } });
  try {
    const opened = await browser.run("open", { url: "https://contoso.example/pricing" }, chat);
    browser.user.takeOver(opened.tab);
    await browser.user.handBack(opened.tab, ` ${NOTE}\n`);
    assert.deepEqual(posted, [{ chat: "chat-a", tab: opened.tab, note: NOTE }], "one plain line, to the tab's chat");
    // It is the chat's message now: no browser result carries it as well.
    assert.equal((await browser.run("tabs", {}, chat)).taken_over, undefined);
    assert.equal((await browser.run("status", {}, chat)).taken_over, undefined);

    // Another chat's tab posts to that chat, never to the one that was in view before.
    browser.showChat("chat-b");
    const other = await browser.run("open", { url: "https://b.example/" }, { chat: "chat-b" });
    browser.user.takeOver(other.tab);
    await browser.user.handBack(other.tab, "for chat b only");
    assert.deepEqual(posted.at(-1), { chat: "chat-b", tab: other.tab, note: "for chat b only" });
    assert.equal((await browser.run("tabs", {}, chat)).taken_over, undefined);
    browser.showChat("chat-a");

    // An operation that waits there gets the note instead, and it is not posted too.
    browser.user.takeOver(opened.tab);
    const waiting = browser.run("scroll", { tab: opened.tab, delta_y: 50 }, chat);
    assert.equal(await settled(waiting), false);
    browser.user.handBack(opened.tab, "to the waiting one");
    assert.equal((await waiting).taken_over.note, "to the waiting one");
    assert.equal(posted.length, 2, "not posted as well");

    // A hand-back without a note leaves nothing to tell.
    browser.user.takeOver(opened.tab);
    browser.user.handBack(opened.tab, "");
    assert.equal(posted.length, 2);

    // A rejected note keeps the tab and draft with the user, who can retry without it.
    browser.user.takeOver(opened.tab);
    await assert.rejects(browser.user.handBack(opened.tab, "lost in a closed chat"), /Could not deliver/);
    assert.ok(tabOf(browser, opened.tab).takenOver);
    assert.equal(browser.user.handBack(opened.tab), true);
    assert.equal(tabOf(browser, opened.tab).takenOver, null);
    assert.equal(posted.length, 2);
    assert.equal((await browser.run("tabs", {}, chat)).taken_over, undefined, "and not kept for a result either");
    const logged = JSON.stringify(diagnosticEvents());
    for (const text of [NOTE, "for chat b only", "lost in a closed chat"]) assert.equal(logged.includes(text), false, "never in diagnostics");
  } finally { browser.dispose(); }
});

test("hand-back waits for chat acceptance and a full queue leaves the tab with the user", { skip }, async () => {
  const pending = Promise.withResolvers();
  const browser = manager("take-over-queue", { onHandBackNote: () => pending.promise });
  try {
    const { tab } = await browser.run("open", { url: "https://example.org/" }, chat);
    browser.user.takeOver(tab);
    const handing = browser.user.handBack(tab, NOTE);
    assert.ok(tabOf(browser, tab).takenOver);
    assert.throws(() => browser.user.handBack(tab), /being delivered/);
    pending.reject(Object.assign(new Error("The browser note queue is full."), { code: "NOTE_QUEUE_FULL" }));
    await assert.rejects(handing, /queue is full/);
    assert.ok(tabOf(browser, tab).takenOver);
    assert.equal(browser.user.handBack(tab), true);
    assert.equal(tabOf(browser, tab).takenOver, null);
    assert.equal(JSON.stringify(diagnosticEvents()).includes(NOTE), false);
  } finally { browser.dispose(); }
});

test("the browser's state names the chats with a tab the user has taken over, until it is handed back", { skip }, async () => {
  const browser = manager("take-over-paused");
  try {
    const first = await browser.run("open", { url: "https://a.example/" }, chat);
    const second = await browser.run("open", { url: "https://b.example/" }, chat);
    await browser.run("open", { url: "https://c.example/" }, { chat: "chat-b" });
    assert.deepEqual(browser.view().paused, []);
    browser.user.takeOver(first.tab);
    browser.user.takeOver(second.tab);
    assert.deepEqual(browser.view().paused, ["chat-a"], "each chat once, and only the one whose tab it is");
    // Done by Orion holds a taken-over chat as waiting on the user (src/desktop/main.js browserWaiting).
    assert.deepEqual(browser.pausedChats(), ["chat-a"]);
    browser.showChat("chat-b");
    assert.deepEqual(browser.view().paused, ["chat-a"], "whichever chat is in view");
    browser.showChat("chat-a");
    browser.user.handBack(first.tab);
    assert.deepEqual(browser.view().paused, ["chat-a"], "one tab is still the user's");
    browser.user.handBack(second.tab);
    assert.deepEqual(browser.view().paused, []);
    assert.deepEqual(browser.pausedChats(), []);
    const parsed = browserViewOf({ tabs: [], paused: ["chat-aaaaaaaaaaaa", "chat-aaaaaaaaaaaa", "not a chat", 7] });
    assert.deepEqual(parsed.paused, ["chat-aaaaaaaaaaaa"]);
    assert.deepEqual(browserViewOf({ tabs: [] }).paused, []);
  } finally { browser.dispose(); }
});

test("Take over holds the request clock only while waiting, including cancellation and close", { skip }, async () => {
  const browser = manager("take-over-clock");
  const controller = new AbortController();
  let holds = 0;
  const context = { chatId: chat.chat, signal: controller.signal, holdDeadline() { holds++; return () => { holds--; }; } };
  setBrowserHost(browser);
  try {
    const { tab } = await browser.run("open", { url: "https://a.example/" }, chat);
    for (const operation of ["snapshot", "close_tab"]) {
      browser.user.takeOver(tab);
      const work = browserTool({ operation, tab }, context);
      await stand.settle();
      assert.equal(holds, 1);
      browser.user.handBack(tab);
      await work;
      assert.equal(holds, 0);
    }
    const other = await browser.run("open", { url: "https://b.example/" }, chat);
    browser.user.takeOver(other.tab);
    const work = browserTool({ operation: "snapshot", tab: other.tab }, context);
    await stand.settle();
    assert.equal(holds, 1);
    controller.abort(new Error("Stopped"));
    await assert.rejects(work, /Stopped/);
    assert.equal(holds, 0);
  } finally { setBrowserHost(null); browser.dispose(); }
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
    assert.equal(browser.user.takeOver(shown.tab), false, "Orion already handed it to the user");
    browser.user.handoff(shown.tab, true);
    await handOff;

    browser.showChat("chat-b");
    assert.throws(() => browser.user.takeOver(shown.tab), /not open for this bot/);
    browser.showChat("chat-a");
    assert.throws(() => browser.user.handBack(shown.tab, "x".repeat(501)), /Invalid note/);
  } finally { browser.dispose(); }
});

test("the line under the page: Take over while Orion works, Hand back while the user has the tab", () => {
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
