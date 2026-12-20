// The browser manager's waits (src/desktop/browser-view.js) end when the
// call is stopped or its tab goes: an operation queued behind a tab that is
// loading again, and wait_for download in a tab that closes.
// Runs on the stand-in for Electron (test/helpers/browser-stand-in.js).
import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { standInBrowser } from "./helpers/browser-stand-in.js";
import { fixtureHome } from "./helpers/fixture-home.js";

const { home: fixture } = fixtureHome("browser-lifecycle");

const { createBrowserManager, contentsOf, holdNextLoad, settle, skip } = await standInBrowser();

// Date.now() moved on by ms while work runs.
async function later(ms, work) {
  const realNow = Date.now;
  Date.now = () => realNow() + ms;
  try { return await work(); } finally { Date.now = realNow; }
}

// The promise's outcome, or "pending" when it has none within ms.
function within(promise, ms) {
  let timer;
  const limit = new Promise(resolve => { timer = setTimeout(resolve, ms, "pending"); });
  return Promise.race([promise.then((value) => ({ value }), (error) => ({ error })), limit]).finally(() => clearTimeout(timer));
}

test("a second show cannot displace a hand-off still waiting for an answer", { skip }, async () => {
  const browser = createBrowserManager({ profilePath: join(fixture, "overlap"), handoffLimitMs: 500 });
  try {
    const tab = (await browser.run("open", { url: "https://handoff.example/" }, {})).tab;
    const first = browser.run("show", { tab, reason: "Sign in", wait: true });
    const second = browser.run("show", { tab, reason: "View the page", wait: false });
    assert.equal((await second).not_executed, true);
    assert.equal(browser.user.handoff(tab, true), true);
    assert.equal((await within(first, 1_000)).value?.handed_back, true);
  } finally { browser.dispose(); }
});

test("a stop while checking for a take-over prevents closing the tab", { skip }, async () => {
  const browser = createBrowserManager({ profilePath: join(fixture, "stop-close") });
  try {
    const tab = (await browser.run("open", { url: "https://stop.example/" }, {})).tab;
    const controller = new AbortController();
    const close = browser.run("close_tab", { tab }, { signal: controller.signal });
    controller.abort(new Error("stopped"));
    await assert.rejects(close, /stopped/);
    assert.deepEqual((await browser.run("tabs", {})).tabs.map(item => item.tab), [tab]);
  } finally { browser.dispose(); }
});

test("a stopped operation does not keep waiting for its tab's page to load again", { skip }, async () => {
  const browser = createBrowserManager({ profilePath: join(fixture, "queued-cancel"), maxLoadedTabs: 1 });
  try {
    const a = { chat: "chat-aaaaaaaaaaaa" }, b = { chat: "chat-bbbbbbbbbbbb" };
    const tab = (await browser.run("open", { url: "https://queued.example/" }, a)).tab;
    await later(1_000, () => browser.run("open", { url: "https://other.example/" }, b));
    assert.equal((await browser.run("tabs", {}, a)).tabs[0].unloaded, true);
    // The page loads again for the operation, and that load never ends.
    const loading = holdNextLoad("https://queued.example/");
    const controller = new AbortController();
    const pressed = later(2_000, () => browser.run("press", { tab, key: "Enter" }, { ...a, signal: controller.signal }));
    await loading;
    controller.abort(new Error("stopped"));
    const outcome = await within(pressed, 1_000);
    assert.notEqual(outcome, "pending", "the stopped call still waits for the load");
    assert.match(outcome.error?.message ?? "", /stopped/);
  } finally { browser.dispose(); }
});

for (const end of ["close", "dispose", "window"]) {
  test(`show stops waiting for a stalled reload on ${end}`, { skip }, async () => {
    const browser = createBrowserManager({ profilePath: join(fixture, `reload-${end}`), maxLoadedTabs: 1 });
    try {
      const a = { chat: "chat-aaaaaaaaaaaa" }, b = { chat: "chat-bbbbbbbbbbbb" };
      const url = "https://reloading.example/";
      const tab = (await browser.run("open", { url }, a)).tab;
      await later(1_000, () => browser.run("open", { url: "https://elsewhere.example/" }, b));
      const loading = holdNextLoad(url);
      const showing = later(2_000, () => browser.run("show", { tab, wait: true, reason: "Sign in" }, a));
      await loading;
      const work = end === "window" ? null : browser.run("press", { tab, key: "Enter" }, a);
      if (end === "close") await browser.run("close_tab", { tab }, a);
      if (end === "dispose") browser.dispose();
      if (end === "window") browser.continueWithoutWindow();
      const outcome = await within(showing, 1_000);
      assert.notEqual(outcome, "pending");
      assert.equal(outcome.value.not_executed, true);
      assert.equal(outcome.value[end === "window" ? "window_closed" : "tab_closed"], true);
      if (work) assert.equal((await within(work, 1_000)).value?.tab_closed, true);
    } finally { browser.dispose(); }
  });
}

test("operations stay one at a time in a tab when a waiting one is stopped", { skip }, async () => {
  const browser = createBrowserManager({ profilePath: join(fixture, "queued-order") });
  try {
    const tab = (await browser.run("open", { url: "https://order.example/" }, {})).tab;
    const page = contentsOf("https://order.example/");
    const pressed = Promise.withResolvers(), releaseFirst = Promise.withResolvers();
    const order = [];
    page.onCommand = async (method, params) => {
      if (method !== "Input.dispatchKeyEvent") return {};
      order.push(params.key);
      if (order.length === 1) {
        pressed.resolve();
        await releaseFirst.promise;
      }
      return {};
    };
    const first = browser.run("press", { tab, key: "a" }, {});
    assert.notEqual(await within(pressed.promise, 1_000), "pending", "the first press reached the page");
    const controller = new AbortController();
    const second = browser.run("press", { tab, key: "b" }, { signal: controller.signal });
    const third = browser.run("press", { tab, key: "c" }, {});
    controller.abort(new Error("stopped"));
    const stopped = await within(second, 1_000);
    assert.notEqual(stopped, "pending", "the stopped press waits for the one before it");
    assert.match(stopped.error?.message ?? "", /stopped/);
    await settle(5);
    assert.deepEqual(order, ["a"], "the third press waits for the first, not for the stopped second");
    releaseFirst.resolve();
    assert.equal((await first).ok, true);
    assert.equal((await third).ok, true);
    assert.deepEqual(order, ["a", "a", "c", "c"], "the stopped press sent nothing");
  } finally { browser.dispose(); }
});

test("wait_for download ends when its tab closes, and does not read the page that went", { skip }, async () => {
  const browser = createBrowserManager({ profilePath: join(fixture, "download-closed") });
  try {
    const tab = (await browser.run("open", { url: "https://closing.example/" }, {})).tab;
    const page = contentsOf("https://closing.example/");
    // As Electron's: a destroyed page answers nothing.
    const getURL = page.getURL.bind(page), getTitle = page.getTitle.bind(page);
    page.getURL = () => { if (page.destroyed) throw new TypeError("Object has been destroyed"); return getURL(); };
    page.getTitle = () => { if (page.destroyed) throw new TypeError("Object has been destroyed"); return getTitle(); };
    const waiting = browser.run("wait_for", { tab, download: true, timeout_ms: 3_000 }, {});
    await wait(50);
    page.close();
    const outcome = await within(waiting, 1_000);
    assert.notEqual(outcome, "pending", "the wait goes on after its tab closed");
    assert.equal(outcome.error, undefined, String(outcome.error));
    assert.equal(outcome.value.tab_closed, true, JSON.stringify(outcome.value));
    assert.equal(outcome.value.error, undefined, JSON.stringify(outcome.value));
  } finally { browser.dispose(); }
});

// A page that answers its setup but never a page-agent call with `busy` in it
// (a page whose own scripts keep it busy).
function busyPage(busy, onWait) {
  return {
    debugger: {
      on() {}, isAttached: () => true, attach() {}, detach() {},
      sendCommand: async (method, params) => {
        if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "main" } } };
        if (method === "Page.createIsolatedWorld") return { executionContextId: 7 };
        if (method === "Runtime.evaluate" && params?.contextId && params.expression.includes(busy)) return onWait();
        return { result: { value: { result: {}, nextRef: 1 } } };
      },
    },
    isDestroyed: () => false, isLoadingMainFrame: () => false, getURL: () => "https://busy.example/", getTitle: () => "Busy",
    capturePage: async () => ({ isEmpty: () => false }),
  };
}

test("a stopped wait_for ends at once, also while the page does not answer", async () => {
  const { createPageDriver } = await import("../src/desktop/browser-driver.js");
  const waitingForPage = Promise.withResolvers();
  const page = Promise.withResolvers();
  const driver = createPageDriver(busyPage("waitState", () => { waitingForPage.resolve(); return page.promise; }));
  const controller = new AbortController();
  const waiting = driver.run("wait_for", { text: "Done", timeout_ms: 15_000 }, controller.signal);
  await waitingForPage.promise;
  controller.abort(new Error("stopped"));
  const outcome = await within(waiting, 1_000);
  page.reject(new Error("late page error"));
  assert.notEqual(outcome, "pending", "the stopped wait still waits for the page's answer");
  assert.match(outcome.error?.message ?? "", /stopped/);
});
