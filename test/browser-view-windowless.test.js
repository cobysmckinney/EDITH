// Orion's browser after the window closes while chats keep working
// (src/desktop/browser-view.js, continueWithoutWindow): nobody can take over
// a tab any more, so nothing waits for them (#397). The browser manager runs
// here on a stand-in for Electron, just enough for its tabs to exist; pages
// themselves are exercised in the real app by test/desktop-smoke.js.
import test from "node:test";
import assert from "node:assert/strict";
import { standInBrowser } from "./helpers/browser-stand-in.js";
import { join } from "node:path";
import { fixtureHome } from "./helpers/fixture-home.js";

const { home: fixture } = fixtureHome("browser-windowless");

const { createBrowserManager, contentsOf, app, settle, skip } = await standInBrowser();

// A tab the user opened and Orion worked in (so it stays when the window closes).
async function workedInTab(browser, url) {
  const id = browser.user.open(url);
  await settle(2);
  await browser.run("press", { tab: id, key: "Tab" }, {});
  return id;
}

test("a hand-off waiting when the window closes ends at once, and nothing waits for the user afterwards (#397)", { skip }, async () => {
  const browser = createBrowserManager({ profilePath: join(fixture, "browser"), handoffLimitMs: 60_000 });
  try {
    const tab = await workedInTab(browser, "https://portal.example/login");
    const handoff = browser.run("show", { tab, reason: "Sign in", wait: true }, {});
    await settle();
    assert.equal(browser.view().tabs.find((each) => each.id === tab).handoff.waiting, true, "the chat waits for the user");

    browser.continueWithoutWindow();
    const ended = await Promise.race([handoff, new Promise((resolve) => setTimeout(() => resolve("still waiting"), 2_000))]);
    assert.notEqual(ended, "still waiting", "the hand-off is answered when the window closes, not after its time limit");
    assert.equal(ended.handed_back, false);
    assert.equal(ended.window_closed, true);
    assert.equal(ended.tab, tab, "the tab Orion worked in stays for the chat");
    assert.match(ended.note, /portal\.example needed the user to take over this tab, and Orion's window is closed/);
    assert.equal(browser.view().tabs.find((each) => each.id === tab).handoff, null);

    // A later hand-off is not started: nobody is there to take it.
    const later = await browser.run("show", { tab, wait: true }, {});
    assert.equal(later.not_executed, true);
    assert.match(later.error, /Orion's window is closed, so nobody can do it now/);
    assert.equal(browser.view().tabs.find((each) => each.id === tab).handoff, null, "the tab is not handed over");

    // A site that asks for a certificate: Orion is told nobody can choose one now.
    const contents = contentsOf("https://portal.example/login");
    const answers = [];
    app.emit("select-client-certificate", { preventDefault() {} }, contents, "https://portal.example/login", [], (...chosen) => answers.push(chosen));
    const acted = await browser.run("press", { tab, key: "Tab" }, {});
    assert.equal(acted.certificate_request.site, "portal.example");
    assert.match(acted.note, /client certificate.*Orion's window is closed, so nobody can do it now/);
  } finally { browser.dispose(); }
});

test("an unattended run is still told it is unattended (#397)", { skip }, async () => {
  const browser = createBrowserManager({ profilePath: join(fixture, "browser-run"), handoffLimitMs: 60_000 });
  try {
    const tab = await workedInTab(browser, "https://portal.example/login");
    const refused = await browser.run("show", { tab, wait: true }, { unattended: true });
    assert.equal(refused.not_executed, true);
    assert.match(refused.error, /nobody is watching this unattended run/);
  } finally { browser.dispose(); }
});
