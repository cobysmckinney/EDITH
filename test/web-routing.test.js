// Web work that needs a sign-in or interaction goes to Wingman's own browser
// where the process has one (the desktop app) and to the computer tool
// elsewhere. These tests run in plain Node, where there is no browser
// feature, so the browser route is declared by hand where a test needs it.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "edith-web-routing-"));
process.env.HOME = home; process.env.USERPROFILE = home;
test.after(() => rmSync(home, { recursive: true, force: true }));

const { declareInteractiveWebRoute, interactiveWebRoute, hasOwnBrowser, mentionsWebWork, interactiveWebHint } =
  await import("../src/web-routing.js");
const { webFetchTool, webToolDefinitions, unreadablePageReason, clearWebFetchCache } = await import("../src/web.js");
const { privateTargetNote } = await import("../src/web-guard.js");
const { buildRuntimeContext, buildRequestMessages } = await import("../src/protocol.js");
const { TOOL_DEFINITIONS } = await import("../src/tool-definitions.js");
const { readBuiltInSkills, skillsForTask, skillsForConversation } = await import("../src/built-in-skills.js");
const { featureRequiredGroups } = await import("../src/features/index.js");
const browserFeature = (await import("../src/features/browser.js")).default;

const BROWSER_ROUTE = browserFeature.webRoute;
const browserDefinition = browserFeature.definitions[0];
const withBrowserTool = [...TOOL_DEFINITIONS, browserDefinition];

// Runs `run` as the desktop app would: the browser feature has declared itself.
function withOwnBrowser(run) {
  declareInteractiveWebRoute(BROWSER_ROUTE);
  try { return run(); } finally { declareInteractiveWebRoute(null); }
}
async function withOwnBrowserAsync(run) {
  declareInteractiveWebRoute(BROWSER_ROUTE);
  try { return await run(); } finally { declareInteractiveWebRoute(null); }
}

const publicLookup = async () => [{ address: "93.184.215.14", family: 4 }];
async function withFetch(handler, run) {
  const original = globalThis.fetch;
  globalThis.fetch = handler;
  clearWebFetchCache();
  try { return await run(); } finally { globalThis.fetch = original; clearWebFetchCache(); }
}
const html = (body, head = "") => new Response(`<!doctype html><html><head>${head}</head><body>${body}</body></html>`,
  { headers: { "content-type": "text/html; charset=utf-8" } });
const fetchPage = (url) => webFetchTool({ url }, { lookup: publicLookup });

test("the route is the computer tool until a feature declares its own, and only where that tool is offered", () => {
  assert.equal(interactiveWebRoute().tool, "computer");
  assert.equal(hasOwnBrowser(), false);
  withOwnBrowser(() => {
    assert.equal(interactiveWebRoute().tool, "browser");
    assert.match(interactiveWebRoute().label, /Wingman's own browser/);
    assert.equal(hasOwnBrowser(), true);
    // A subagent whose tools do not include the browser is told about the computer tool.
    assert.equal(interactiveWebRoute((name) => name === "computer").tool, "computer");
    assert.equal(hasOwnBrowser((name) => name === "browser"), true);
  });
  declareInteractiveWebRoute({ tool: 5 });
  assert.equal(interactiveWebRoute().tool, "computer", "a malformed declaration is ignored");
});

test("the browser feature declares the route for its own tool and group", () => {
  assert.equal(BROWSER_ROUTE.tool, browserDefinition.function.name);
  assert.equal(BROWSER_ROUTE.group, browserFeature.group.id);
});

test("the always-sent instructions name the computer tool in the terminal and the browser tool in the desktop app", () => {
  const terminal = buildRuntimeContext("native", "", true, [], TOOL_DEFINITIONS);
  assert.match(terminal, /much faster than the computer tool, which is for logged-in sites and interaction/);
  assert.match(terminal, /its browser operations for logged-in pages/);

  const desktop = withOwnBrowser(() => buildRuntimeContext("native", "", true, [], withBrowserTool));
  assert.match(desktop, /much faster than the browser tool \(Wingman's own browser\), which is for logged-in sites and interaction/);
  assert.match(desktop, /websites go to the browser tool \(Wingman's own browser\), not to the user's browser/);
  assert.doesNotMatch(desktop, /computer tool, which is for logged-in sites/);
  assert.doesNotMatch(desktop, /its browser operations for logged-in pages/);

  // The process has a browser, but this run's tools do not include it.
  const withoutTool = withOwnBrowser(() => buildRuntimeContext("native", "", true, [], TOOL_DEFINITIONS));
  assert.match(withoutTool, /much faster than the computer tool/);
});

test("web_fetch's description and its private-address refusal name the same tool", () => {
  const description = (definitions) => definitions.find((tool) => tool.function.name === "web_fetch").function.description;
  assert.match(description(webToolDefinitions()), /Use the computer tool instead for pages behind a login/);
  assert.match(privateTargetNote(), /run_shell or the computer tool/);
  withOwnBrowser(() => {
    assert.match(description(webToolDefinitions()), /Use the browser tool \(Wingman's own browser\) instead for pages behind a login/);
    assert.doesNotMatch(description(webToolDefinitions()), /computer tool/);
    assert.match(privateTargetNote(), /run_shell or the browser tool/);
  });
});

test("with Wingman's own browser, web cues load the browser tools and only desktop cues select the computer-use skill", () => {
  const skills = readBuiltInSkills();
  const computerSelected = (request, options) => skillsForTask(skills, request, options).find((skill) => skill.name === "computer-use").selected;

  for (const request of ["Inspect the browser page", "Open the website and download my invoice", "Triage my Gmail inbox"]) {
    assert.equal(computerSelected(request), true, `terminal: ${request}`);
    assert.equal(computerSelected(request, { ownBrowser: true }), false, `desktop: ${request}`);
    assert.deepEqual(browserFeature.requiredGroups({}, { userText: request }), ["browser"], request);
  }
  for (const request of ["Click Save in the Excel window", "What is on my screen?", "Rename the layer in the desktop app"]) {
    assert.equal(computerSelected(request, { ownBrowser: true }), true, request);
  }
  // The computer tool was already used in this task: its skill stays.
  assert.equal(computerSelected("Continue on the website", { ownBrowser: true, computerUsed: true }), true);
  // Carried through a conversation as well.
  const selected = skillsForConversation(skills, ["Open the website and sign in"], { ownBrowser: true });
  assert.equal(selected.find((skill) => skill.name === "computer-use").selected, false);
});

test("a first request about a site has the browser group loaded; an ordinary request does not", () => {
  assert.deepEqual(browserFeature.requiredGroups({}, { userText: "Sign in to example.com and get my latest invoice" }), ["browser"]);
  assert.deepEqual(browserFeature.requiredGroups({}, { userText: "log in to the portal and check my balance" }), ["browser"]);
  assert.deepEqual(browserFeature.requiredGroups({}, { userText: "Fill in the form in the web app" }), ["browser"]);
  for (const request of ["Summarize this PDF", "What changed in the last commit?", "Design a login form in React", ""]) {
    assert.deepEqual(browserFeature.requiredGroups({}, { userText: request }), [], request);
  }
  assert.deepEqual(browserFeature.requiredGroups({}, undefined), []);
  assert.equal(mentionsWebWork("Read https://example.com/article"), false, "a public address alone needs only web_fetch");
});

test("features are given the turn's message when asked which groups they need", () => {
  const seen = [];
  const features = [
    { name: "one", requiredGroups: (state, turn) => { seen.push([state, turn]); return turn.userText.includes("site") ? ["one"] : []; } },
    { name: "two", requiredGroups: () => { throw new Error("broken feature"); } },
    { name: "three" },
  ];
  assert.deepEqual(featureRequiredGroups({ one: "state" }, { userText: "open the site" }, features), ["one"]);
  assert.deepEqual(seen, [["state", { userText: "open the site" }]]);
  assert.deepEqual(featureRequiredGroups({}, { userText: "hello" }, features), []);
});

test("the request sends the computer-use summary, not its full text, for a website task in the desktop app", () => {
  const history = [{ role: "user", content: "Open the website and download my invoice" }];
  const skills = readBuiltInSkills();
  const full = /Work alongside the user, not instead of them/;
  const text = (messages) => JSON.stringify(messages);
  assert.match(text(buildRequestMessages({ history, mode: "native", guidance: "", guidanceEnabled: true, skills, toolDefinitions: TOOL_DEFINITIONS, categories: {}, promptCaching: false, turnState: { now: new Date() } })), full);
  const desktop = withOwnBrowser(() => buildRequestMessages({ history, mode: "native", guidance: "", guidanceEnabled: true, skills, toolDefinitions: withBrowserTool, categories: {}, promptCaching: false, turnState: { now: new Date() } }));
  assert.doesNotMatch(text(desktop), full);
});

test("the computer-use skill is described without websites where Wingman has its own browser", () => {
  const description = (skills) => skills.find((skill) => skill.name === "computer-use").description;
  assert.match(description(readBuiltInSkills()), /logged-in browser pages/);
  assert.match(description(readBuiltInSkills({ ownBrowser: true })), /Websites go to the browser tool/);
  assert.equal(withOwnBrowser(() => description(readBuiltInSkills())), description(readBuiltInSkills({ ownBrowser: true })));
});

test("the built-in inbox and data-entry skills send web work to Wingman's browser first", () => {
  const content = (name) => readBuiltInSkills().find((skill) => skill.name === name).content;
  for (const name of ["inbox-triage", "data-entry", "browser-research"]) {
    assert.match(content(name), /Wingman's own browser/, name);
  }
  assert.match(content("inbox-triage"), /for web mail[^.]*use browser/);
  assert.match(content("inbox-triage"), /computer tool only for a desktop mail client/);
  assert.match(content("data-entry"), /website or web app, use browser/);
  assert.match(content("data-entry"), /desktop application, or when there is no browser tool/);
});

test("web_fetch hints at the interactive route for a page drawn by scripts", async () => {
  const shell = `<div id="root"></div><script>${"window.__DATA__ = [];".repeat(2_000)}</script>`;
  await withFetch(async () => html(shell), async () => {
    const result = await fetchPage("https://app.example.test/");
    assert.match(result.hint, /almost no text came out of it/);
    assert.match(result.hint, /computer tool/);
    assert.equal((await fetchPage("https://app.example.test/")).hint, result.hint, "the hint comes back from the cache too");
  });
  await withFetch(async () => html(shell), async () => {
    const result = await withOwnBrowserAsync(() => fetchPage("https://app.example.test/"));
    assert.match(result.hint, /Open it with the browser tool \(Wingman's own browser\)/);
  });
});

test("web_fetch hints on a sign-in redirect, a JavaScript notice and a refusal, and not on a readable page", async () => {
  await withFetch(async (url) => {
    if (String(url) === "https://example.test/account") return new Response(null, { status: 302, headers: { location: "https://login.example.test/?next=account" } });
    return html("<h1>Sign in</h1><form><input name=user><input type=password name=pass></form>");
  }, async () => {
    assert.match((await fetchPage("https://example.test/account")).hint, /looks like a sign-in page/);
  });
  await withFetch(async () => html("<noscript><p>You need to <b>enable JavaScript</b> to run this app.</p></noscript><div id=app></div>"), async () => {
    assert.match((await fetchPage("https://example.test/spa")).hint, /says it needs JavaScript/);
  });
  for (const status of [401, 403]) {
    await withFetch(async () => new Response("<html><body>Forbidden</body></html>", { status, headers: { "content-type": "text/html" } }), async () => {
      const result = await fetchPage("https://example.test/private");
      assert.match(result.error, new RegExp(`HTTP ${status}`));
      assert.match(result.hint, /refused this request/);
    });
  }
  await withFetch(async () => new Response("<html><body>Gone</body></html>", { status: 404, headers: { "content-type": "text/html" } }), async () => {
    assert.equal((await fetchPage("https://example.test/missing")).hint, undefined);
  });
  const article = `<main><h1>Guide</h1><p>${"A full paragraph of ordinary text. ".repeat(120)}</p></main>`;
  await withFetch(async () => html(`${article}<noscript><img src="/pixel.gif">Please enable JavaScript for comments.</noscript>`), async () => {
    assert.equal((await fetchPage("https://example.test/docs/auth/overview")).hint, undefined, "a readable article with a noscript note");
  });
  await withFetch(async () => html(article), async () => {
    assert.equal((await fetchPage("https://example.test/login/help")).hint, undefined, "a long page the user asked for by a sign-in-like address");
  });
  await withFetch(async () => new Response("{\"ok\":true}", { headers: { "content-type": "application/json" } }), async () => {
    assert.equal((await fetchPage("https://example.test/api/login")).hint, undefined, "not HTML");
  });
});

test("the sign-in and script checks read addresses and sizes, and stay linear on hostile HTML", () => {
  const reason = (input) => unreadablePageReason(input);
  assert.match(reason({ html: "<p>Sign in</p>", text: "Sign in", requestedUrl: "https://example.test/a", finalUrl: "https://example.test/users/sign_in" }), /sign-in page/);
  assert.match(reason({ html: "", text: "x".repeat(5_000), requestedUrl: "https://example.test/a", finalUrl: "https://accounts.example.test/o/oauth2/v2/authorize" }), /sign-in page/);
  assert.equal(reason({ html: "<p>short</p>", text: "short", requestedUrl: "https://example.test/a", finalUrl: "https://example.test/a" }), "", "a short page is not a script page");
  assert.equal(reason({ html: "x".repeat(30_000), text: "y".repeat(600), finalUrl: "https://example.test/a" }), "");
  assert.equal(reason({ html: "<p>hi</p>", text: "hi", finalUrl: "not an address" }), "");
  assert.match(reason({ html: `<p>${"İ".repeat(60)}</p><NOSCRIPT>Please enable JavaScript.</NOSCRIPT>`, text: "", finalUrl: "https://example.test/" }),
    /needs JavaScript/, "letters that lengthen when lowercased do not shift the notice");

  const hostile = "<noscript ".repeat(400_000);
  const started = Date.now();
  assert.equal(reason({ html: hostile, text: "", finalUrl: "https://example.test/" }) !== undefined, true);
  assert.ok(Date.now() - started < 1_500, `took ${Date.now() - started} ms`);
});

test("the hint sentence names the route it is given", () => {
  assert.match(interactiveWebHint("Reason."), /^Reason\. .*computer tool/);
  withOwnBrowser(() => assert.match(interactiveWebHint("Reason."), /^Reason\. Open it with the browser tool/));
  withOwnBrowser(() => assert.match(interactiveWebHint("Reason.", (name) => name === "computer"), /computer tool/));
});
