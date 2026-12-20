// Orion's embedded browser, apart from Electron: the browser tool's operation
// checks, the feature module and its hooks, page dialogs, key events and the
// panel's view rules. The browser itself (tabs, pages, input) is exercised in
// the real desktop app by test/desktop-smoke.js.
import test, { mock } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixtureHome } from "./helpers/fixture-home.js";

const { home: fixture } = fixtureHome("browser-tool");

const operations = await import("../src/browser/operations.js");
const { setBrowserHost, browserHost } = await import("../src/browser/host.js");
const { default: browserFeature, browserTool, BROWSER_TOOL_NAME } = await import("../src/features/browser.js");
const { availableFeatures, featureList } = await import("../src/features/index.js");
const { pageDialogScript, parseDialogRequest, dialogResponse, DIALOG_PATH } = await import("../src/browser/page-dialogs.js");
const { pageAgentCall, pageAgent } = await import("../src/browser/page-agent.js");
const { pageOutline } = await import("../src/browser/outline.js");
const { pageMenuTemplate } = await import("../src/browser/page-menu.js");
const { browserUserAgent, addressToUrl, safeFileName, uniquePath, downloadPathTaken, trimDownloads } = await import("../src/browser/addresses.js");
const { keyEvents, createPageDriver } = await import("../src/desktop/browser-driver.js");
const certificates = await import("../src/browser/client-certificates.js");
const { alwaysAllowRule, ruleMatches, parseRules, decideApproval } = await import("../src/approvals.js");
const { describeTool } = await import("../src/repl-style.js");
const { createRequestDeadline } = await import("../src/agent/request.js");
const { getToolEffect, isReadOnlyTool } = await import("../src/tool-definitions.js");
const { subagentDefinitions } = await import("../src/agent/subagents.js");
const panel = await import("../src/desktop/renderer/browser-panel-view.js");

const { validateBrowserCall, browserOperationEffect, parseKey, isWebUrl } = operations;
const definition = browserFeature.definitions[0];

test("every operation is checked before the browser sees it", () => {
  assert.deepEqual(validateBrowserCall({ operation: "open", url: "https://example.com/a?b=1" }), { operation: "open", args: { url: "https://example.com/a?b=1" } });
  assert.deepEqual(validateBrowserCall({ operation: "click", tab: "t3", ref: "e12" }).args, { tab: "t3", ref: "e12" });
  assert.deepEqual(validateBrowserCall({ operation: "click", tab: "t1", x: 10, y: 20.5, double: true }).args, { tab: "t1", x: 10, y: 20.5, double: true });
  assert.deepEqual(validateBrowserCall({ operation: "type", tab: "t1", ref: "e2", text: "", replace: true }).args, { tab: "t1", ref: "e2", text: "", replace: true });
  assert.deepEqual(validateBrowserCall({ operation: "wait_for", tab: "t1", settled: true, timeout_ms: 15_000 }).args, { tab: "t1", settled: true, timeout_ms: 15_000 });
  for (const [call, problem] of [
    [null, /JSON object/],
    [{ operation: "evaluate", tab: "t1" }, /Unsupported browser operation: evaluate/],
    [{ tab: "t1" }, /Unsupported browser operation: \(none\)/],
    [{ operation: "click" }, /missing tab/],
    [{ operation: "click", tab: "tab-1", ref: "e1" }, /invalid tab/],
    [{ operation: "click", tab: "t1", ref: "button" }, /invalid ref/],
    [{ operation: "click", tab: "t1" }, /either a ref .* or both x and y/],
    [{ operation: "click", tab: "t1", ref: "e1", x: 1, y: 1 }, /not both/],
    [{ operation: "click", tab: "t1", x: 5 }, /both x and y/],
    [{ operation: "click", tab: "t1", ref: "e1", selector: "#go" }, /unknown argument selector/],
    [{ operation: "open", url: "file:///C:/Windows/win.ini" }, /invalid url/],
    [{ operation: "open", url: "javascript:alert(1)" }, /invalid url/],
    [{ operation: "navigate", tab: "t1", url: "chrome://settings" }, /invalid url/],
    [{ operation: "type", tab: "t1", ref: "e1" }, /missing text/],
    [{ operation: "press", tab: "t1", key: "Ctrl+Alt+Del" }, /invalid key/],
    [{ operation: "scroll", tab: "t1" }, /nonzero delta/],
    [{ operation: "scroll", tab: "t1", delta_y: 50_000 }, /invalid delta_y/],
    [{ operation: "select", tab: "t1", ref: "e1", options: [] }, /invalid options/],
    [{ operation: "snapshot", tab: "t1", max_items: 0 }, /max_items must be 1-/],
    [{ operation: "read", tab: "t1", max_chars: 999_999 }, /max_chars must be 1-/],
    [{ operation: "wait_for", tab: "t1" }, /exactly one condition/],
    [{ operation: "wait_for", tab: "t1", text: "a", url_contains: "b" }, /exactly one condition/],
    [{ operation: "wait_for", tab: "t1", settled: false }, /exactly one condition/],
    [{ operation: "wait_for", tab: "t1", text: "a", timeout_ms: 60_000 }, /timeout_ms must be/],
    [{ operation: "dialog", tab: "t1" }, /missing accept/],
    [{ operation: "hover", tab: "t1" }, /hover needs either a ref .* or both x and y/],
    [{ operation: "hover", tab: "t1", ref: "e1", x: 1, y: 1 }, /not both/],
    [{ operation: "hover", tab: "t1", ref: "e1", text: "x" }, /unknown argument text/],
    [{ operation: "wait_for", tab: "t1", text: "a", text_gone: "b" }, /exactly one condition/],
    [{ operation: "wait_for", tab: "t1", text_gone: "" }, /invalid text_gone/],
  ]) assert.throws(() => validateBrowserCall(call), problem, JSON.stringify(call));
  assert.deepEqual(validateBrowserCall({ operation: "hover", tab: "t1", ref: "e4", snapshot: true, query: "Laptops" }).args, { tab: "t1", ref: "e4", snapshot: true, query: "Laptops" });
  assert.deepEqual(validateBrowserCall({ operation: "hover", tab: "t1", x: 3, y: 4 }).args, { tab: "t1", x: 3, y: 4 });
  assert.deepEqual(validateBrowserCall({ operation: "wait_for", tab: "t1", text_gone: "Loading" }).args, { tab: "t1", text_gone: "Loading" });
});

test("uploads name existing regular files by absolute path, and never echo a path", () => {
  const file = join(fixture, "invoice.pdf");
  writeFileSync(file, "x");
  mkdirSync(join(fixture, "folder"));
  assert.deepEqual(validateBrowserCall({ operation: "upload", tab: "t1", ref: "e4", files: [file] }).args.files, [file]);
  for (const [files, problem] of [
    [["relative.txt"], /file 1 must be an absolute path/],
    [[file, join(fixture, "missing.txt")], /file 2 does not exist/],
    [[join(fixture, "folder")], /file 1 must be a regular file/],
    [[file, file], /must not repeat/],
  ]) {
    assert.throws(() => validateBrowserCall({ operation: "upload", tab: "t1", ref: "e4", files }), (error) => problem.test(error.message) && !error.message.includes(fixture));
  }
});

test("a fill names each control once, with exactly one value, before anything is entered", () => {
  const fields = [{ ref: "e1", text: "Ada", replace: false }, { ref: "e2", options: ["Canada"] }, { ref: "e3", checked: true }];
  assert.deepEqual(validateBrowserCall({ operation: "fill", tab: "t1", fields, submit_ref: "e9" }).args, { tab: "t1", fields, submit_ref: "e9" });
  const many = Array.from({ length: operations.MAX_FILL_FIELDS + 1 }, (_, index) => ({ ref: `e${index + 1}`, text: "x" }));
  for (const [call, problem] of [
    [{ fields: [] }, /fill takes 1-30 fields/],
    [{ fields: many }, /fill takes 1-30 fields/],
    [{ fields: "e1=Ada" }, /invalid fields/],
    [{ fields: ["e1"] }, /field 1 must be an object/],
    [{ fields: [{ text: "Ada" }] }, /field 1 needs a ref/],
    [{ fields: [{ ref: "e1", text: "a" }, { ref: "e1", text: "b" }] }, /field 2 repeats ref e1/],
    [{ fields: [{ ref: "e1" }] }, /exactly one of text, options or checked/],
    [{ fields: [{ ref: "e1", text: "a", checked: true }] }, /exactly one of text, options or checked/],
    [{ fields: [{ ref: "e1", value: "a" }] }, /exactly one of text, options or checked/],
    [{ fields: [{ ref: "e1", options: [] }] }, /field 1: invalid options/],
    [{ fields: [{ ref: "e1", checked: "yes" }] }, /field 1: invalid checked/],
    [{ fields: [{ ref: "e1", text: "x".repeat(16_001) }] }, /field 1: invalid text/],
    [{ fields: [{ ref: "e1", options: ["a"], replace: true }] }, /replace .* goes with text only/],
    [{ fields: [{ ref: "e1", text: "a" }], submit_ref: "e1" }, /submit_ref is the control to click after the fields/],
    [{ fields: [{ ref: "e1", text: "a" }], submit_ref: "Save" }, /invalid submit_ref/],
  ]) assert.throws(() => validateBrowserCall({ operation: "fill", tab: "t1", ...call }), problem, JSON.stringify(call).slice(0, 80));
  assert.equal(browserOperationEffect("fill"), "mutating");
});

test("an action can return the new outline; tables and downloads are asked for exactly", () => {
  assert.deepEqual(validateBrowserCall({ operation: "open", url: "https://example.com/", snapshot: true, query: "Sign in", links: true }).args,
    { url: "https://example.com/", snapshot: true, query: "Sign in", links: true });
  for (const operation of ["navigate", "back", "forward", "reload", "click", "type", "press", "select", "fill", "dialog", "wait_for"]) {
    assert.match(operations.browserOperationGuide(), new RegExp(`(^|; )${operation}\\([^)]*\\)\\+`), operation);
  }
  assert.match(operations.browserOperationGuide(), /snapshot\(tab, query\?, offset\?, max_items\?, links\?\);/);
  assert.match(operations.browserOperationGuide(), /screenshot\(tab\);/, "an operation that looks is not marked");
  assert.deepEqual(validateBrowserCall({ operation: "read", tab: "t1", ref: "e4", format: "table", save: true, links: true, offset: 40 }).args,
    { tab: "t1", ref: "e4", format: "table", save: true, links: true, offset: 40 });
  assert.deepEqual(validateBrowserCall({ operation: "wait_for", tab: "t1", download: true, timeout_ms: 15_000 }).args, { tab: "t1", download: true, timeout_ms: 15_000 });
  for (const [call, problem] of [
    [{ operation: "click", tab: "t1", ref: "e1", query: "Save" }, /query and links go with snapshot: true/],
    [{ operation: "click", tab: "t1", ref: "e1", snapshot: false, links: true }, /query and links go with snapshot: true/],
    [{ operation: "click", tab: "t1", ref: "e1", snapshot: "yes" }, /invalid snapshot/],
    [{ operation: "scroll", tab: "t1", delta_y: 10, snapshot: true }, /unknown argument snapshot/],
    [{ operation: "read", tab: "t1", format: "table" }, /needs the ref of a table/],
    [{ operation: "read", tab: "t1", ref: "e1", format: "csv" }, /invalid format/],
    [{ operation: "read", tab: "t1", ref: "e1", save: true }, /save and links go with format "table"/],
    [{ operation: "read", tab: "t1", links: true }, /save and links go with format "table"/],
    [{ operation: "wait_for", tab: "t1", download: false }, /exactly one condition/],
    [{ operation: "wait_for", tab: "t1", download: true, text: "Done" }, /exactly one condition/],
    [{ operation: "wait_for", tab: "t1", download: true, snapshot: true }, /download does not take snapshot/],
  ]) assert.throws(() => validateBrowserCall(call), problem, JSON.stringify(call));
});

test("a table page holds at least one row, and its CSV quotes what needs quoting", async () => {
  const { tablePage, tableCsv } = await import("../src/browser/page-table.js");
  const rows = [["a", "x".repeat(50)], ["b", "y"], ["c", "z"]];
  assert.deepEqual(tablePage(rows, { maxChars: 10 }), { rows: [rows[0]], total_rows: 3, offset: 0, next_offset: 1 });
  assert.deepEqual(tablePage(rows, { offset: 1, maxChars: 1_000 }), { rows: rows.slice(1), total_rows: 3, offset: 1 });
  assert.deepEqual(tablePage(rows, { offset: 9 }), { rows: [], total_rows: 3, offset: 9 });
  assert.equal(tableCsv({ columns: ["Name", "Note"], rows: [["Smith, Ada", 'said "hi"'], ["Line\nbreak", " padded"]] }),
    'Name,Note\r\n"Smith, Ada","said ""hi"""\r\n"Line\nbreak"," padded"\r\n');
  assert.equal(tableCsv({ columns: null, rows: [["1"]] }), "1\r\n");
});

test("looking is read-only; anything that can change a page or the tabs is not", () => {
  for (const name of ["status", "tabs", "snapshot", "read", "screenshot", "scroll", "hover", "wait_for", "downloads", "show"]) assert.equal(browserOperationEffect(name), "read-only", name);
  for (const name of ["open", "navigate", "back", "forward", "reload", "close_tab", "click", "type", "press", "select", "upload", "dialog"]) assert.equal(browserOperationEffect(name), "mutating", name);
  assert.equal(browserOperationEffect("no_such_operation"), "mutating");
  // The tool's effect follows the call's operation, through the shared helpers.
  const definitions = [{ ...definition }];
  assert.equal(getToolEffect(BROWSER_TOOL_NAME, definitions, { operation: "snapshot", tab: "t1" }), "read-only");
  assert.equal(getToolEffect(BROWSER_TOOL_NAME, definitions, { operation: "click", tab: "t1", ref: "e1" }), "mutating");
  assert.equal(isReadOnlyTool(BROWSER_TOOL_NAME, definitions), false, "without arguments it counts as changing");
  assert.deepEqual([...operations.BROWSER_OPERATIONS].sort(), [...definition.function.parameters.properties.operation.enum].sort());
  // Every field an operation takes is in the schema, and nothing else (#548).
  assert.deepEqual(Object.keys(definition.function.parameters.properties).filter((name) => name !== "operation").sort(), [...operations.BROWSER_FIELDS].sort());
});

test("keys and web addresses", () => {
  assert.deepEqual(parseKey("Enter"), { key: "Enter", modifiers: [] });
  assert.deepEqual(parseKey("Control+A"), { key: "a", modifiers: ["Control"] });
  assert.deepEqual(parseKey("Shift+Tab"), { key: "Tab", modifiers: ["Shift"] });
  assert.deepEqual(parseKey("x"), { key: "x", modifiers: [] });
  for (const bad of ["", "Ctrl+A", "Control+Control+A", "Enter+Tab", "ab", 5, "Control+"]) assert.equal(parseKey(bad), null, String(bad));
  for (const good of ["https://example.com", "http://localhost:3000/a", "http://192.168.1.1/", "about:blank"]) assert.equal(isWebUrl(good), true, good);
  for (const bad of ["file:///etc/passwd", "javascript:1", "data:text/html,x", "chrome://gpu", "ftp://x", "example.com", "", null, "about:config"]) assert.equal(isWebUrl(bad), false, String(bad));
});

test("a url argument with control characters is refused: the approval prompt would name another site than the one opened", () => {
  // The URL parser drops tabs and line breaks, so "https://bank.example\n.evil.example/" opens
  // bank.example.evil.example while the prompt shows "https://bank.example" on a line of its own.
  for (const url of ["https://bank.example\n.evil.example/", "https://bank.example\r\n/", "https://bank.\texample/", "https://example.com/‮gpj.exe", "https://example.com/\u0000"]) {
    for (const call of [{ operation: "open", url }, { operation: "navigate", tab: "t1", url }, { operation: "bookmark", url }]) {
      assert.throws(() => validateBrowserCall(call), /invalid url/, `${call.operation} ${JSON.stringify(url)}`);
    }
  }
  assert.equal(validateBrowserCall({ operation: "open", url: "https://example.com/search?q=a%20b" }).args.url, "https://example.com/search?q=a%20b");
});

test("key events carry text for typing keys and none for shortcuts", () => {
  const [down, up] = keyEvents(parseKey("Enter"));
  assert.deepEqual([down.type, down.key, down.code, down.windowsVirtualKeyCode, down.text, up.type], ["keyDown", "Enter", "Enter", 13, "\r", "keyUp"]);
  const [escape] = keyEvents(parseKey("Escape"));
  assert.deepEqual([escape.type, escape.windowsVirtualKeyCode, escape.text], ["rawKeyDown", 27, undefined]);
  const [selectAll] = keyEvents(parseKey("Control+A"));
  assert.deepEqual([selectAll.type, selectAll.key, selectAll.code, selectAll.windowsVirtualKeyCode, selectAll.modifiers, selectAll.text], ["rawKeyDown", "a", "KeyA", 65, 2, undefined]);
  const [capital] = keyEvents(parseKey("Shift+a"));
  assert.deepEqual([capital.type, capital.key, capital.text, capital.modifiers], ["keyDown", "A", "A", 8]);
  assert.deepEqual([keyEvents(parseKey("F5"))[0].windowsVirtualKeyCode, keyEvents(parseKey("7"))[0].code, keyEvents(parseKey("Space"))[0].key], [116, "Digit7", " "]);
});

test("the feature exists only where the browser does, and says so elsewhere", async () => {
  // Plain Node (the terminal, scheduled runs, these tests): no Electron.
  assert.equal(browserFeature.available(), false);
  assert.equal(featureList().some((feature) => feature.name === "browser"), false);
  assert.deepEqual(availableFeatures([{ name: "a" }, { name: "b", available: () => false }, { name: "c", available: () => true }]).map((feature) => feature.name), ["a", "c"]);
  assert.equal(browserFeature.group.id, "browser");
  assert.equal(browserHost(), null);
  const unavailable = await browserTool({ operation: "snapshot", tab: "t1" });
  assert.equal(unavailable.not_executed, true);
  assert.match(unavailable.error, /only available in the desktop app/);
  assert.throws(() => setBrowserHost({}), /run function/);
});

test("a dialog approval follows only its own arguments when the handler gets a fresh context", async () => {
  const { ownToolArgs } = await import("../src/features/index.js");
  const args = { operation: "dialog", tab: "t1", accept: true, batch_link: "handled separately" };
  const sent = [];
  let id = 34;
  setBrowserHost({
    describe(_operation, _args, { rememberDialog }) { rememberDialog(id); return "Accept the question"; },
    run(_operation, _args, { dialogId }) { sent.push(dialogId); return { ok: true }; },
  });
  try {
    const next = { ...args };
    await definition.approvalDetail(ownToolArgs("browser", args), {});
    id = 35;
    await definition.approvalDetail(ownToolArgs("browser", next), {});
    await browserTool(ownToolArgs("browser", next), {});
    await browserTool(ownToolArgs("browser", args), {});
    await browserTool(ownToolArgs("browser", { ...args }), {});
    assert.deepEqual(sent, [35, 34, undefined]);
  } finally { setBrowserHost(null); }
});

test("the tool validates, then hands the call to the host", async () => {
  const calls = [];
  setBrowserHost({
    run: async (operation, args) => { calls.push({ operation, args }); return { ok: true, tab: args.tab ?? "t1" }; },
    describe: async (operation, args) => `${operation} ${args.ref ?? args.url}`,
  });
  try {
    assert.deepEqual(await browserTool({ operation: "click", tab: "t2", ref: "e9" }), { ok: true, tab: "t2" });
    assert.deepEqual(calls, [{ operation: "click", args: { tab: "t2", ref: "e9" } }]);
    const refused = await browserTool({ operation: "click", tab: "t2" });
    assert.equal(refused.not_executed, true);
    assert.equal(calls.length, 1, "a malformed call never reaches the browser");
    // A malformed call is refused before the user is asked to approve it.
    const blocked = browserFeature.preflight[BROWSER_TOOL_NAME]({ operation: "navigate", tab: "t1", url: "file:///x" });
    assert.equal(blocked.blocked, true);
    assert.match(blocked.message, /invalid url.*Nothing was done/);
    assert.equal(browserFeature.preflight[BROWSER_TOOL_NAME]({ operation: "tabs" }), null);
    // The approval prompt shows the host's words, not bare ids.
    assert.deepEqual(await definition.approvalDetail({ operation: "click", tab: "t2", ref: "e9" }), { approval_text: "click e9" });
  } finally { setBrowserHost(null); }
  assert.deepEqual(await definition.approvalDetail({ operation: "open", url: "https://example.com" }), { approval_text: "open" });
});

test("a screenshot is the only result that carries an image for the model", () => {
  const pick = browserFeature.resultImage[BROWSER_TOOL_NAME];
  assert.equal(pick({ operation: "screenshot", tab: "t1" }, { ok: true, image: { path: "C:/tmp/page-1.png" } }), "C:/tmp/page-1.png");
  assert.equal(pick({ operation: "screenshot", tab: "t1" }, { error: "no" }), null);
  assert.equal(pick({ operation: "snapshot", tab: "t1" }, { ok: true, image: { path: "x" } }), null);
});

test("always allow covers one browser operation, not the whole tool", () => {
  const click = { name: "browser", args: { operation: "click", tab: "t1", ref: "e1" } };
  const rule = alwaysAllowRule(click);
  assert.deepEqual(rule, { tool: "browser", operation: "click", decision: "allow" });
  const [compiled] = parseRules({ rules: [rule] }).rules;
  assert.equal(ruleMatches(compiled, click), true);
  assert.equal(ruleMatches(compiled, { name: "browser", args: { operation: "type", tab: "t1", ref: "e1", text: "x" } }), false);
  assert.equal(decideApproval(click, { readOnly: false, confirmTools: true, rules: [compiled] }).decision, "allow");
  assert.equal(decideApproval({ name: "browser", args: { operation: "upload" } }, { readOnly: false, confirmTools: true, rules: [compiled] }).decision, "ask");
  // Tools without operations keep their whole-tool rule.
  assert.deepEqual(alwaysAllowRule({ name: "notify", args: { message: "hi" } }), { tool: "notify", decision: "allow" });
  assert.deepEqual(alwaysAllowRule({ name: "computer", args: { operation: "click", arguments: {} } }), { tool: "computer", operation: "click", decision: "allow" });
});

test("steps are named for what they do in the browser", () => {
  assert.equal(describeTool({ name: "browser", args: { operation: "open", url: "https://example.com/orders" } }), "Opening page · https://example.com/orders");
  assert.equal(describeTool({ name: "browser", args: { operation: "click", tab: "t1", ref: "e4" } }), "Clicking on page");
  assert.equal(describeTool({ name: "browser", args: { operation: "snapshot", tab: "t1", query: "invoice" } }), "Reading page · invoice");
  // Typed text is not echoed in the step.
  assert.equal(describeTool({ name: "browser", args: { operation: "type", tab: "t1", ref: "e2", text: "secret words" } }), "Typing on page");
  assert.equal(describeTool({ name: "browser", args: { operation: "future" } }), "Using browser");
});

test("a read-only subagent may look with the browser; the host refuses its changes call by call", () => {
  const plain = (name) => ({ type: "function", effect: "mutating", function: { name, parameters: { type: "object", properties: {} } } });
  const root = [{ ...definition }, plain("edit_file"), { ...plain("read_file"), effect: "read-only" }];
  const names = subagentDefinitions({ tools: "read-only" }, root).definitions.map((item) => item.function.name);
  assert.equal(names.includes("browser"), true);
  assert.equal(names.includes("read_file"), true);
  assert.equal(names.includes("edit_file"), false);
});

test("page dialogs are asked through a held request, per tab", () => {
  const token = "ab12cd34ef56ab12cd34ef56";
  const script = pageDialogScript(token);
  assert.ok(script.includes(`${DIALOG_PATH}`) && script.includes(token));
  // The injected source is valid JavaScript.
  assert.doesNotThrow(() => new Function(script));
  assert.throws(() => pageDialogScript("x'); alert(1); ('"), /Invalid dialog token/);
  const url = (details, path = `${DIALOG_PATH}${token}`) => `https://shop.example${path}?d=${encodeURIComponent(JSON.stringify(details))}`;
  assert.deepEqual(parseDialogRequest(url({ type: "confirm", message: "Delete order 1042?" }), token), { type: "confirm", message: "Delete order 1042?" });
  assert.deepEqual(parseDialogRequest(url({ type: "prompt", message: "Name?", defaultText: "x" }), token), { type: "prompt", message: "Name?", defaultText: "x" });
  assert.equal(parseDialogRequest(url({ type: "confirm", message: "x".repeat(5_000) }), token).message.length, 2_000);
  // Another tab's token, another path, an unknown type or no details: not ours.
  assert.equal(parseDialogRequest(url({ type: "confirm", message: "m" }), "ffffffffffffffffffffffff"), null);
  assert.equal(parseDialogRequest(url({ type: "confirm", message: "m" }, `/api${DIALOG_PATH}${token}`), token), null);
  assert.equal(parseDialogRequest(url({ type: "beforeunload", message: "m" }), token), null);
  assert.equal(parseDialogRequest(`https://shop.example${DIALOG_PATH}${token}`, token), null);
  assert.equal(parseDialogRequest("not a url", token), null);
  const response = dialogResponse(true, "Ada");
  assert.equal(response.responseCode, 200);
  assert.deepEqual(JSON.parse(Buffer.from(response.body, "base64").toString("utf8")), { accept: true, text: "Ada" });
  assert.deepEqual(JSON.parse(Buffer.from(dialogResponse(false).body, "base64").toString("utf8")), { accept: false });
});

test("the page script is self-contained source", () => {
  const expression = pageAgentCall("snapshot", { query: 'a "quoted" word', maxItems: 5 });
  assert.doesNotThrow(() => new Function(`return ${expression}`));
  assert.ok(expression.endsWith('{"query":"a \\"quoted\\" word","maxItems":5,"method":"snapshot"})'));
});

// A stand-in DOM, just enough for the outline. checkVisibility follows the
// CSSOM View rule: an element without a box (display: none on it or above
// it, or display: contents on it) is "not visible".
function standInPage(build) {
  const text = (value) => ({ nodeType: 3, nodeValue: value, textContent: value });
  const element = (tag, attributes = {}, ...children) => {
    const { style = {}, assigned, shadow, ...rest } = attributes;
    const node = {
      nodeType: 1, tagName: tag.toUpperCase(), style: { display: "block", visibility: "visible", cursor: "auto", ...style }, parentElement: null, shadowRoot: null,
      hidden: false, inert: false, isConnected: true, tabIndex: -1, type: rest.type ?? "",
      childNodes: children.map((child) => (typeof child === "string" ? text(child) : child)),
      getAttribute: (name) => (name in rest ? String(rest[name]) : null), hasAttribute: (name) => name in rest,
      querySelector: () => null, querySelectorAll: () => [], getRootNode: () => ({ getElementById: () => null }),
      get textContent() { return this.childNodes.map((child) => child.textContent).join(""); },
      checkVisibility() {
        if (this.style.display === "contents" || this.style.visibility === "hidden") return false;
        for (let current = this; current; current = current.parentElement) if (current.style.display === "none") return false;
        return true;
      },
      assignedNodes: () => assigned ?? [],
    };
    for (const child of node.childNodes) if (child.nodeType === 1) child.parentElement = node;
    for (const child of assigned ?? []) child.parentElement = node;
    if (shadow) { node.shadowRoot = { childNodes: shadow }; for (const child of shadow) child.parentElement = node; }
    return node;
  };
  const body = build(element);
  const document = { body, title: "Stand-in", activeElement: null, scrollingElement: { scrollTop: 0, scrollHeight: 600 }, documentElement: {} };
  const each = (node) => { node.ownerDocument = document; for (const child of [...node.childNodes, ...node.assignedNodes(), ...(node.shadowRoot?.childNodes ?? [])]) if (child.nodeType === 1) each(child); };
  each(body);
  return { document, location: { href: "https://example.test/" }, innerWidth: 1000, innerHeight: 600, getComputedStyle: (node) => node.style };
}

function outlineOf(build) {
  const page = standInPage(build);
  const saved = Object.fromEntries(Object.keys(page).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  for (const [name, value] of Object.entries(page)) Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  delete globalThis.__pageAgentState;
  try { return pageOutline(pageAgent({ method: "outline" })); }
  finally {
    delete globalThis.__pageAgentState;
    for (const [name, descriptor] of Object.entries(saved)) { if (descriptor) Object.defineProperty(globalThis, name, descriptor); else delete globalThis[name]; }
  }
}

test("the outline reads through elements that have no box of their own", () => {
  // SvelteKit's default template: <body><div style="display: contents">…
  const wrapped = outlineOf((el) => el("body", {},
    el("div", { style: { display: "contents" } }, el("h1", {}, "Pricing"), el("a", { href: "/plans" }, "See plans"), el("button", {}, "Buy"))));
  assert.equal(wrapped.content, 'heading "Pricing"\n[e1] link "See plans"\n[e2] button "Buy"');
  // A shadow-DOM component: what a <slot> shows are the nodes assigned to it.
  const slotted = outlineOf((el) => {
    const card = el("my-card", { shadow: [] });
    const title = el("h2", {}, "Order 42");
    const open = el("a", { href: "/orders/42" }, "Open");
    card.shadowRoot.childNodes.push(el("div", {}, el("slot", { style: { display: "contents" }, assigned: [title, open] }), el("button", {}, "Archive")));
    return el("body", {}, card);
  });
  assert.equal(slotted.content, 'heading "Order 42"\n[e1] link "Open"\n[e2] button "Archive"');
  // What is really hidden stays out, also below a boxless wrapper.
  const hidden = outlineOf((el) => el("body", {},
    el("div", { style: { display: "contents" } }, el("p", { style: { display: "none" } }, "Secret"), el("p", { style: { visibility: "hidden" } }, "Ghost"), el("p", {}, "Shown")),
    el("div", { style: { display: "none" } }, el("div", { style: { display: "contents" } }, el("button", {}, "Never")))));
  assert.equal(hidden.content, 'text "Shown"');
});

test("the browser identifies as a plain browser and saves downloads under free names", () => {
  const electron = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) EDITH/5.2.2 Chrome/152.0.7977.130 Electron/44.4.5 Safari/537.36";
  assert.equal(browserUserAgent(electron), "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.7977.130 Safari/537.36");
  assert.equal(safeFileName("..\\..\\evil<name>.pdf. "), "evil_name_.pdf");
  assert.equal(safeFileName(""), "download");
  const taken = new Set([join(fixture, "invoice.pdf"), join(fixture, "invoice (1).pdf")]);
  assert.equal(uniquePath(fixture, "invoice.pdf", (path) => taken.has(path)), join(fixture, "invoice (2).pdf"));
  assert.equal(uniquePath(fixture, "notes", () => false), join(fixture, "notes"));
  // Two downloads of the same name at once: the second does not take the
  // first one's path while it is still in progress (its file is not there yet).
  const downloads = [{ path: join(fixture, "report.pdf"), state: "progressing" }, { path: join(fixture, "old.pdf"), state: "completed" }];
  const inUse = (path) => downloadPathTaken(path, downloads, () => false);
  assert.equal(uniquePath(fixture, "report.pdf", inUse), join(fixture, "report (1).pdf"));
  assert.equal(uniquePath(fixture, "old.pdf", inUse), join(fixture, "old.pdf"), "a finished download's path is free unless its file is there");
  assert.equal(downloadPathTaken(join(fixture, "x.pdf"), [], (path) => path.endsWith("x.pdf")), true);
});

test("the download list keeps the downloads still in progress", () => {
  const entries = [{ id: "d4", state: "completed" }, { id: "d3", state: "progressing" }, { id: "d2", state: "completed" }, { id: "d1", state: "progressing" }];
  assert.deepEqual(trimDownloads(entries, 2).map((entry) => entry.id), ["d3", "d1"]);
  const finished = [{ id: "d3", state: "completed" }, { id: "d2", state: "interrupted" }, { id: "d1", state: "cancelled" }];
  assert.deepEqual(trimDownloads(finished, 2).map((entry) => entry.id), ["d3", "d2"]);
  const busy = [{ id: "d2", state: "progressing" }, { id: "d1", state: "progressing" }];
  assert.deepEqual(trimDownloads(busy, 1).map((entry) => entry.id), ["d2", "d1"], "never drops one still in progress");
});

test("the address bar opens an address as typed, or searches", () => {
  assert.equal(addressToUrl("https://example.com/a b"), "https://example.com/a b");
  assert.equal(addressToUrl("example.com/orders?id=4"), "https://example.com/orders?id=4");
  assert.equal(addressToUrl("localhost:3000"), "http://localhost:3000");
  assert.equal(addressToUrl("192.168.1.1/admin"), "http://192.168.1.1/admin");
  assert.equal(addressToUrl("best mechanical keyboard"), "https://duckduckgo.com/?q=best%20mechanical%20keyboard");
  assert.equal(addressToUrl("file:///C:/Windows/win.ini"), "https://duckduckgo.com/?q=file%3A%2F%2F%2FC%3A%2FWindows%2Fwin.ini");
  assert.equal(addressToUrl("javascript:alert(1)"), "https://duckduckgo.com/?q=javascript%3Aalert(1)");
  assert.equal(addressToUrl("   "), null);
});

test("the panel's view of tabs, the page area and the layout", () => {
  const view = panel.browserViewOf({
    tabs: [{ id: "t1", title: "Orders", url: "https://shop.example/orders", loading: true, canGoBack: true, agent: true, dialog: { id: 3, type: "prompt", message: "Name?", default_text: "x" } },
      { id: "t2", title: "about:blank", url: "about:blank" }, { title: "no id" }],
    activeTabId: "t9", downloads: [{ id: "d1", name: "a.pdf", state: "progressing", received: 50, total: 200 }, null],
  });
  assert.deepEqual(view.tabs.map((tab) => tab.id), ["t1", "t2"]);
  assert.equal(view.activeTabId, "t1", "an unknown active tab falls back to the first");
  assert.deepEqual(view.tabs[0].dialog, { id: 3, type: "prompt", message: "Name?", defaultText: "x" });
  assert.equal(view.tabs[1].dialog, null);
  assert.equal(panel.browserViewOf({ tabs: "x" }), null);
  assert.deepEqual([panel.tabLabel(view.tabs[0]), panel.tabLabel(view.tabs[1]), panel.tabLabel({ title: "", url: "https://a.example/x", crashed: false })], ["Orders", "New tab", "a.example"]);
  assert.equal(panel.tabLabel({ title: "x", url: "https://a.example", crashed: true }), "Page crashed");
  assert.deepEqual([panel.addressOf(view.tabs[0]), panel.addressOf(view.tabs[1]), panel.addressOf(null)], ["https://shop.example/orders", "", ""]);
  assert.deepEqual([panel.securityOf("https://a"), panel.securityOf("http://a"), panel.securityOf("about:blank")], ["secure", "insecure", "none"]);
  assert.equal(panel.downloadLabel(view.downloads[0]), "Downloading a.pdf 25%");
  assert.equal(panel.downloadLabel({ name: "a.pdf", state: "completed" }), "a.pdf saved to Downloads");
  assert.equal(panel.downloadLabel({ name: "a.pdf", state: "interrupted" }), "a.pdf: download failed");
  // Whole pixels inside the window; no page area when there is no room.
  assert.deepEqual(panel.stageBounds({ left: 480.4, top: 87.6, width: 603.9, height: 672.2 }), { x: 480, y: 88, width: 603, height: 672 });
  assert.equal(panel.stageBounds({ left: 10, top: 10, width: 30, height: 400 }), null);
  assert.equal(panel.stageBounds({ left: -5, top: 10, width: 300, height: 400 }), null);
  const points = panel.probePoints({ x: 100, y: 50, width: 400, height: 300 });
  assert.equal(points.length, 9);
  assert.ok(points.every((point) => point.x >= 100 && point.x < 500 && point.y >= 50 && point.y < 350));
  // Beside the chat when both fit; the sidebar's width counts unless it is hidden.
  assert.equal(panel.fitsBesideChat(1100, false), false);
  assert.equal(panel.fitsBesideChat(1100, true), true);
  assert.equal(panel.fitsBesideChat(1400, false), true);
  assert.equal(panel.fitsBesideChat(700, false), false);
});

test("a page that did not load is named, explained and kept in the address bar", () => {
  const view = panel.browserViewOf({ tabs: [
    { id: "t1", title: "Old page", url: "https://shop.example/", failed: { error: "ERR_NAME_NOT_RESOLVED", url: "https://shpo.example/" } },
    { id: "t2", title: "x", url: "https://a.example/", failed: { url: "https://a.example/" } },
    { id: "t3", title: "x", url: "https://a.example/", failed: { error: "ERR_FAILED", url: 7 } }] });
  const [named, malformed, noAddress] = view.tabs;
  assert.deepEqual(named.failed, { error: "ERR_NAME_NOT_RESOLVED", url: "https://shpo.example/" });
  assert.equal(malformed.failed, null, "a failure without an error is not one");
  assert.deepEqual(noAddress.failed, { error: "ERR_FAILED", url: "" });
  assert.equal(panel.tabLabel(named), "shpo.example", "the tab is named for the address that failed, not the page before");
  assert.equal(panel.tabLabel(noAddress), "Page not loaded");
  assert.equal(panel.addressOf(named), "https://shpo.example/");
  assert.equal(panel.loadFailure(named.failed).title, "This site can't be found");
  for (const [error, title] of [["ERR_INTERNET_DISCONNECTED", /No connection/], ["ERR_CONNECTION_REFUSED", /didn't connect/], ["ERR_CONNECTION_TIMED_OUT", /too long/],
    ["ERR_CERT_DATE_INVALID", /isn't secure/], ["ERR_SSL_PROTOCOL_ERROR", /isn't secure/], ["ERR_TOO_MANY_REDIRECTS", /redirecting/], ["ERR_BLOCKED_BY_RESPONSE", /blocked/]]) {
    assert.match(panel.loadFailure({ error }).title, title, error);
  }
  assert.deepEqual(panel.loadFailure({ error: "ERR_WEIRD" }), { title: "This page couldn't be opened", detail: "The browser reported ERR_WEIRD." });
});

test("find in page counts matches for its own tab; tab keys go round the strip", () => {
  assert.equal(panel.findStatus({ tab: "t1", active: 2, matches: 5 }, "t1", "order"), "2 of 5");
  assert.equal(panel.findStatus({ tab: "t1", active: 0, matches: 0 }, "t1", "zzz"), "No matches");
  assert.equal(panel.findStatus({ tab: "t2", active: 1, matches: 3 }, "t1", "order"), "", "another tab's result is not this one's");
  assert.equal(panel.findStatus({ tab: "t1", active: 1, matches: 3 }, "t1", ""), "");
  const view = { tabs: [{ id: "t1" }, { id: "t4" }, { id: "t9" }], activeTabId: "t9" };
  assert.deepEqual([panel.neighborTab(view, 1), panel.neighborTab(view, -1)], ["t1", "t4"]);
  assert.equal(panel.neighborTab({ tabs: [{ id: "t1" }], activeTabId: "t1" }, 1), null);
});

test("the page menu opens and copies only web addresses, edits fields, and searches for a selection", () => {
  const calls = [];
  const actions = new Proxy({}, { get: (_target, name) => (...args) => calls.push([name, ...args]) });
  const labels = (template) => template.map((item) => (item.type === "separator" ? "-" : item.label));
  const click = (template, label) => template.find((item) => item.label === label).click();
  const onLink = pageMenuTemplate({ linkURL: "https://shop.example/orders/7", pageURL: "https://shop.example/" }, {}, actions);
  assert.deepEqual(labels(onLink), ["Open link in new tab", "Copy link address"]);
  click(onLink, "Open link in new tab");
  click(onLink, "Copy link address");
  assert.deepEqual(calls.splice(0), [["openInNewTab", "https://shop.example/orders/7"], ["copyText", "https://shop.example/orders/7"]]);
  // A link that is not a web page opens nothing: the page itself gets the menu.
  for (const linkURL of ["javascript:alert(1)", "mailto:a@b.example", "file:///C:/x"]) {
    assert.deepEqual(labels(pageMenuTemplate({ linkURL, pageURL: "https://shop.example/" }, { canGoBack: true }, actions)), ["Back", "Forward", "Reload", "-", "Copy page address"], linkURL);
  }
  const page = pageMenuTemplate({ pageURL: "about:blank" }, { canGoBack: true, canGoForward: false }, actions);
  assert.deepEqual(page.map((item) => [item.label, item.enabled]), [["Back", true], ["Forward", false], ["Reload", undefined]]);
  const image = pageMenuTemplate({ mediaType: "image", srcURL: "https://cdn.example/a.png", x: 4, y: 9 }, {}, actions);
  assert.deepEqual(labels(image), ["Open image in new tab", "Copy image", "Copy image address"]);
  click(image, "Copy image");
  assert.deepEqual(calls.splice(0), [["copyImage", 4, 9]]);
  const field = pageMenuTemplate({ isEditable: true, misspelledWord: "teh", dictionarySuggestions: ["the", "tea"], editFlags: { canPaste: false } }, {}, actions);
  assert.deepEqual(labels(field), ["the", "tea", "-", "Cut", "Copy", "Paste", "Select all"]);
  assert.equal(field.find((item) => item.label === "Paste").enabled, false);
  click(field, "the");
  assert.deepEqual(calls.splice(0), [["replaceMisspelling", "the"]]);
  const selected = pageMenuTemplate({ selectionText: "  Order 1042 is\n open and waiting for payment  " }, {}, actions);
  assert.deepEqual(labels(selected), ["Copy", 'Search the web for "Order 1042 is open and wait…"']);
  click(selected, labels(selected)[1]);
  assert.deepEqual(calls.splice(0), [["search", "Order 1042 is\n open and waiting for payment"]]);
});

// A certificate (no key) for sign-in and smart card logon, valid until 2126.
const CARD_CERTIFICATE = `-----BEGIN CERTIFICATE-----
MIIB6TCCAZCgAwIBAgIUaPBCS3A44WJyNf2CHV4n2YTVTrgwCgYIKoZIzj0EAwIw
MjEeMBwGA1UEAwwVRE9FLkpBTkUuUS4xMjM0NTY3ODkwMRAwDgYDVQQKDAdFeGFt
cGxlMCAXDTI2MTEyNjA2NTM1N1oYDzIxMjYxMTAyMDY1MzU3WjAyMR4wHAYDVQQD
DBVET0UuSkFORS5RLjEyMzQ1Njc4OTAxEDAOBgNVBAoMB0V4YW1wbGUwWTATBgcq
hkjOPQIBBggqhkjOPQMBBwNCAAQE+yzT3+XUCoMqi1lg1Ji4wtqEJFJAdbtgcXpG
vQVu0f4C+h0xGYpoU892V5rJo+3Tkqv+kRGYDia9acSQtWMBo4GBMH8wHQYDVR0O
BBYEFN1WiuqQ8993gwFXpQR8lEaaDyidMB8GA1UdIwQYMBaAFN1WiuqQ8993gwFX
pQR8lEaaDyidMA8GA1UdEwEB/wQFMAMBAf8wHwYDVR0lBBgwFgYIKwYBBQUHAwIG
CisGAQQBgjcUAgIwCwYDVR0PBAQDAgeAMAoGCCqGSM49BAMCA0cAMEQCIBCdW74k
Qf5druUJc64I/sECr/xzNSHT6JOvDuI6uOQRAiB/CTY65UX4/kQp7+FhtdHTCbIX
6D5lY8ocJRHYX7Wafw==
-----END CERTIFICATE-----
`;

test("a site's certificate request is described for the user, and only named to the model", () => {
  const now = Date.UTC(2026, 10, 25);
  const seconds = (year) => Date.UTC(year, 0, 1) / 1000;
  const card = { subject: { commonName: "DOE.JANE.Q.1234567890" }, issuer: { commonName: "DOD ID CA-70" }, serialNumber: "0A1B2C", validExpiry: seconds(2028), data: CARD_CERTIFICATE };
  assert.deepEqual(certificates.certificateChoice(card, now), {
    name: "DOE.JANE.Q.1234567890", issuer: "DOD ID CA-70", serial: "0A1B2C", expires: "2028-01-01", expired: false, uses: ["Website sign-in", "Smart card logon"],
  });
  // An expired one is offered and marked; one that cannot be read names no uses.
  const old = certificates.certificateChoice({ subjectName: "CN=Old\u0000 one", issuerName: "Some CA", validExpiry: seconds(2020), data: "not a certificate" }, now);
  assert.deepEqual([old.name, old.issuer, old.expires, old.expired, old.uses], ["CN=Old  one", "Some CA", "2020-01-01", true, []]);
  assert.deepEqual(certificates.certificateChoice({}, now), { name: "Unnamed certificate", issuer: "", serial: "", expires: "", expired: false, uses: [] });
  assert.equal(certificates.certificateChoice({ subject: { commonName: "x".repeat(900) } }, now).name.length, 200);
  // The list keeps the store's order (a choice is its place) and is bounded.
  assert.deepEqual(certificates.certificateChoices([card, {}], now).map((choice) => choice.name), ["DOE.JANE.Q.1234567890", "Unnamed certificate"]);
  assert.equal(certificates.certificateChoices(Array(80).fill(card), now).length, certificates.MAX_CERTIFICATE_CHOICES);
  assert.deepEqual(certificates.certificateChoices(null), []);
  // Electron names the site as host:port or as a URL.
  assert.equal(certificates.certificateSite("portal.example.mil:443"), "portal.example.mil");
  assert.equal(certificates.certificateSite("portal.example.mil:8443"), "portal.example.mil:8443");
  assert.equal(certificates.certificateSite("https://portal.example.mil/sign-in?x=1"), "portal.example.mil");
  assert.equal(certificates.certificateSite("[::1]:8443"), "[::1]:8443");
  assert.equal(certificates.certificateSite("bad host<script>"), "");
  assert.equal(certificates.certificateSite(undefined), "");
  // What the model reads: the site and what to do; nothing from a certificate.
  const note = certificates.certificateWaitNote("portal.example.mil");
  assert.match(note, /^portal\.example\.mil asks for a client certificate/);
  assert.match(note, /Only the user can choose/);
  assert.match(certificates.certificateWaitNote(""), /^The site asks/);
  // The panel's answer, as the desktop's handler and the browser view check it.
  assert.doesNotThrow(() => certificates.checkCertificateAnswer("c12", 0));
  assert.doesNotThrow(() => certificates.checkCertificateAnswer("c12", null));
  assert.throws(() => certificates.checkCertificateAnswer("c0", 0), /Invalid certificate request/);
  assert.throws(() => certificates.checkCertificateAnswer("c12", certificates.MAX_CERTIFICATE_CHOICES), /Invalid certificate choice/);
  assert.throws(() => certificates.checkCertificateAnswer("c12", 1.5), /Invalid certificate choice/);
});

test("the panel's certificate choices", () => {
  const choice = (extra) => ({ name: "DOE.JANE.Q.1234567890", issuer: "DOD ID CA-70", serial: "0A1B", expires: "2028-01-01", expired: false, uses: [], ...extra });
  const view = panel.browserViewOf({ tabs: [
    { id: "t1", url: "https://portal.example.mil/", certificate: { id: "c3", site: "portal.example.mil", choices: [choice({ uses: ["Website sign-in", "Email"], issuer: "DOD EMAIL CA-70" }), choice({ uses: ["Website sign-in", "Smart card logon"] }), null] } },
    { id: "t2", url: "about:blank", certificate: { id: "request-1", choices: [] } }, { id: "t3", url: "about:blank", certificate: { id: "c1" } },
  ] });
  const { certificate } = view.tabs[0];
  assert.deepEqual([certificate.id, certificate.site, certificate.choices.length], ["c3", "portal.example.mil", 3]);
  assert.deepEqual(certificate.choices[2], { name: "", issuer: "", serial: "", expires: "", expired: false, uses: [] });
  assert.deepEqual([view.tabs[1].certificate, view.tabs[2].certificate], [null, null], "a malformed request is not shown");
  assert.equal(panel.certificateDetail(certificate.choices[1]), "Issued by DOD ID CA-70 · Website sign-in, Smart card logon · Expires 2028-01-01 · Serial 0A1B");
  assert.equal(panel.certificateDetail(choice({ issuer: "", expired: true, serial: "00112233445566778899" })), "Expired 2028-01-01 · Serial …66778899");
  // Selected first: a sign-in certificate that is not the email one, and not an expired one.
  assert.equal(panel.defaultCertificate(certificate.choices), 1);
  assert.equal(panel.defaultCertificate([choice({ expired: true, uses: ["Website sign-in"] }), choice()]), 1);
  assert.equal(panel.defaultCertificate([choice({ expired: true })]), 0);
});

// A tab whose load never finishes, as while a site waits for a certificate.
function stalledPage() {
  return {
    debugger: { on() {}, isAttached: () => true, attach() {}, detach() {}, sendCommand: async () => ({}) },
    loadURL: () => new Promise(() => {}), isDestroyed: () => false, isLoadingMainFrame: () => true,
    getURL: () => "about:blank", getTitle: () => "",
  };
}

test("a load held for the user's certificate is reported at once, not waited out", async () => {
  let waiting = false;
  const driver = createPageDriver(stalledPage(), { waitingForUser: () => waiting });
  setTimeout(() => { waiting = true; }, 50);
  const started = Date.now();
  const controller = new AbortController();
  const result = await driver.navigate("https://portal.example.mil/", controller.signal);
  assert.ok(Date.now() - started < 5_000, "the turn is not held for the load timeout");
  assert.deepEqual([result.ok, result.loading, result.url], [true, true, "about:blank"]);
  // Cancelling still ends a load that nothing holds.
  const idle = createPageDriver(stalledPage()).navigate("https://slow.example/", controller.signal);
  controller.abort(new Error("Cancelled."));
  await assert.rejects(idle, /Cancelled/);
});

test("a page that does not answer its connection setup is tried again, not held for good", async () => {
  let enables = 0;
  const page = stalledPage();
  // The first setup hangs at Page.enable; later ones are answered.
  page.debugger.sendCommand = (method) => (method === "Page.enable" && ++enables === 1 ? new Promise(() => {}) : Promise.resolve({}));
  const driver = createPageDriver(page, { connectTimeoutMs: 50 });
  await assert.rejects(driver.prepare(), /did not respond in time/);
  await driver.prepare();
  assert.equal(enables, 2, "the second call set the connection up again");
});

// --- Scheduled runs and the hand-off (#233, #234) ---------------------------

test("show takes a reason and wait; the reason is short plain text", () => {
  assert.deepEqual(validateBrowserCall({ operation: "show", tab: "t1", reason: "Sign in to the portal", wait: true }).args,
    { tab: "t1", reason: "Sign in to the portal", wait: true });
  assert.deepEqual(validateBrowserCall({ operation: "show", tab: "t1" }).args, { tab: "t1" });
  for (const reason of ["", "   ", "x".repeat(operations.MAX_REASON_CHARS + 1), "line\nbreak", "bell\u0007", 12]) {
    assert.throws(() => validateBrowserCall({ operation: "show", tab: "t1", reason }), /invalid reason/, JSON.stringify(reason));
  }
  assert.throws(() => validateBrowserCall({ operation: "show", tab: "t1", wait: "yes" }), /invalid wait/);
  assert.throws(() => validateBrowserCall({ operation: "snapshot", tab: "t1", wait: true }), /unknown argument wait/);
  assert.equal(browserOperationEffect("show"), "read-only", "handing a tab to the user changes nothing on the page");
  assert.ok(definition.function.parameters.properties.reason && definition.function.parameters.properties.wait);
});

test("the browser tool tells the host when nobody is watching; scheduled runs have the tool", async () => {
  const contexts = [];
  setBrowserHost({ run: async (_operation, _args, context) => { contexts.push(context.unattended); return { ok: true }; } });
  try {
    await browserTool({ operation: "tabs" }, { headless: () => true });
    await browserTool({ operation: "tabs" }, { headless: () => false });
    await browserTool({ operation: "tabs" }, {});
  } finally { setBrowserHost(null); }
  assert.deepEqual(contexts, [true, false, false]);
  // A scheduled run has the tool, which asks the desktop app that started
  // it (src/browser/run-channel.js) or says that none did.
  process.env.EDITH_SCHEDULED_CHILD = "1";
  try { assert.equal(browserFeature.available(), true); }
  finally { delete process.env.EDITH_SCHEDULED_CHILD; }
  assert.equal(browserFeature.available(), false);
});

test("the panel's view of a tab handed to the user", () => {
  const view = panel.browserViewOf({ tabs: [
    { id: "t1", url: "https://portal.example/", handoff: { reason: "Sign in <b>now</b>", waiting: true } },
    { id: "t2", url: "https://portal.example/", handoff: { reason: "x".repeat(300), waiting: "yes" } },
    { id: "t3", url: "https://portal.example/", handoff: { waiting: true } },
    { id: "t4", url: "https://portal.example/" },
  ] });
  assert.deepEqual(view.tabs[0].handoff, { reason: "Sign in <b>now</b>", waiting: true }, "the reason stays text; React renders it as text");
  assert.deepEqual(view.tabs[1].handoff, { reason: "x".repeat(200), waiting: false });
  assert.equal(view.tabs[2].handoff, null);
  assert.equal(view.tabs[3].handoff, null);
});

test("a hand-off (show with wait) does not use up the request's time budget; other calls do (#484)", async () => {
  let clock = 0;
  mock.timers.enable({ apis: ["setTimeout"] });
  const advance = (ms) => { clock += ms; mock.timers.tick(ms); };
  const deadline = createRequestDeadline(new AbortController(), 1_000, { graceMs: 500, now: () => clock });
  let handBack;
  setBrowserHost({ run: (_operation, args) => (args.wait ? new Promise((resolve) => { handBack = resolve; }) : Promise.resolve({ ok: true })) });
  try {
    // As dispatch runs it: the call in flight is work, and the handler gets holdDeadline (src/agent/settings.js).
    const context = { holdDeadline: () => deadline.hold() };
    const working = deadline.work();
    const shown = browserTool({ operation: "show", tab: "t1", wait: true }, context);
    advance(60_000);
    assert.equal(deadline.expired, false, "the minute with the user does not count");
    handBack({ ok: true, handed_back: true });
    assert.deepEqual(await shown, { ok: true, handed_back: true });
    working();
    // A show without wait is ordinary work.
    const looking = deadline.work();
    const plain = browserTool({ operation: "show", tab: "t1" }, context);
    advance(999);
    await plain;
    assert.equal(deadline.expired, false);
    advance(1);
    looking();
    assert.equal(deadline.expired, true, "the clock ran again once the user handed the tab back");
  } finally { setBrowserHost(null); deadline.clear(); mock.timers.reset(); }
});
