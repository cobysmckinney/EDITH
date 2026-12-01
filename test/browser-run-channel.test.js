// Wingman's browser for scheduled and bot runs (src/browser/run-channel.js):
// the run's side (a browser host that asks over the run's IPC channel), the
// desktop's side (it serves only the run it started, checks every call again
// and owns the run's tabs), and a real job process asking a stand-in browser.
// The desktop's own browser with run tabs is exercised by test/desktop-smoke.js.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const fixture = mkdtempSync(join(tmpdir(), "edith-browser-run-"));
const originalEnv = { ...process.env };
process.env.HOME = fixture; process.env.USERPROFILE = fixture;
after(() => {
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
  Object.assign(process.env, originalEnv);
  rmSync(fixture, { recursive: true, force: true });
});

const { createRunBrowserHost, serveRunBrowser, browserRunServer, BROWSER_CHANNEL_ENV, NO_DESKTOP, MAX_PENDING_CALLS } = await import("../src/browser/run-channel.js");
const { spawnJobProcess } = await import("../src/scheduler.js");
const { addJob } = await import("../src/schedule.js");

const offered = { [BROWSER_CHANNEL_ENV]: "1" };
const tick = () => new Promise((resolve) => setImmediate(resolve));

// The run's process as the host sees it: what it sent, and a way to answer.
function runProcess() {
  const channel = new EventEmitter();
  channel.connected = true;
  channel.sent = [];
  channel.send = (message) => { channel.sent.push(message); };
  return channel;
}

// The run's process as the desktop sees it (a ChildProcess).
function childProcess() {
  const child = new EventEmitter();
  child.connected = true;
  child.sent = [];
  child.send = (message) => { child.sent.push(message); };
  return child;
}

test("a run that the desktop app did not start is told so, and nothing is sent", async () => {
  const channel = runProcess();
  const host = createRunBrowserHost({ channel, env: {} });
  const result = await host.run("open", { url: "https://example.com/" });
  assert.deepEqual(result, { error: NO_DESKTOP, not_executed: true });
  assert.match(NO_DESKTOP, /desktop app/);
  channel.connected = false;
  assert.equal((await createRunBrowserHost({ channel, env: offered }).run("tabs", {})).not_executed, true, "a run without its channel is not served either");
  assert.equal(channel.sent.length, 0);
});

test("a run's calls go to the desktop checked, and its answer comes back", async () => {
  const channel = runProcess();
  const host = createRunBrowserHost({ channel, env: offered });
  const refused = await host.run("click", { tab: "t1" });
  assert.equal(refused.not_executed, true, "a malformed call is refused before it is sent");
  assert.equal(channel.sent.length, 0);

  const pending = host.run("open", { url: "https://example.com/" });
  assert.deepEqual(channel.sent, [{ type: "edith-browser-call", id: 1, operation: "open", args: { url: "https://example.com/" } }]);
  assert.equal(channel.listenerCount("message"), 1);
  channel.emit("message", { type: "edith-browser-result", id: 99, result: { ok: true } });
  channel.emit("message", { type: "something-else", id: 1, result: { ok: true } });
  channel.emit("message", { type: "edith-browser-result", id: 1, result: { ok: true, tab: "t4", url: "https://example.com/" } });
  assert.deepEqual(await pending, { ok: true, tab: "t4", url: "https://example.com/" });
  assert.equal(channel.listenerCount("message"), 0, "nothing listens while no call waits");
});

test("a run's stop cancels its call at the desktop; a lost desktop leaves the outcome open", async () => {
  const channel = runProcess();
  const host = createRunBrowserHost({ channel, env: offered });
  const controller = new AbortController();
  const stopped = host.run("wait_for", { tab: "t1", settled: true }, { signal: controller.signal });
  controller.abort(new Error("stopped"));
  await assert.rejects(stopped, /stopped/);
  assert.deepEqual(channel.sent.at(-1), { type: "edith-browser-cancel", id: 1 });
  assert.equal(channel.listenerCount("message"), 0);

  const lost = host.run("click", { tab: "t1", ref: "e2" });
  channel.connected = false;
  channel.emit("disconnect");
  const result = await lost;
  assert.equal(result.outcome_unknown, true, "the task record holds it as unknown, not failed (#482)");
  assert.match(result.error, /desktop app closed.*unknown/);

  // The limit's timer is unref'd: in a run the IPC channel keeps the process
  // alive. The stand-in channel does not, so on Node 22 the event loop would
  // empty before the limit fires; hold it open for the wait.
  const keepAlive = setTimeout(() => {}, 10_000);
  try {
    const slow = createRunBrowserHost({ channel: runProcess(), env: offered, limitMs: 20 });
    assert.equal((await slow.run("tabs", {})).outcome_unknown, true, "a desktop that never answers does not hold the run forever");
  } finally { clearTimeout(keepAlive); }
});

test("the desktop checks a run's calls again and runs them as that run, unattended", async () => {
  const child = childProcess();
  const calls = [];
  const ended = [];
  const browser = { run: async (operation, args, context) => { calls.push({ operation, args, run: context.run, unattended: context.unattended }); return { ok: true, operation }; },
    endRun: (run) => ended.push(run) };
  serveRunBrowser(child, { browser: () => browser, runId: "run-a" });

  child.emit("message", { type: "edith-browser-call", id: 1, operation: "read", args: { tab: "t2" } });
  // The operation named by the message wins over one hidden in its arguments.
  child.emit("message", { type: "edith-browser-call", id: 2, operation: "tabs", args: { operation: "close_tab" } });
  child.emit("message", { type: "edith-browser-call", id: 3, operation: "open", args: { url: "file:///C:/Windows/win.ini" } });
  child.emit("message", { type: "edith-browser-call", id: 4, operation: "read", args: ["t2"] });
  child.emit("message", { type: "edith-browser-call", id: 5, operation: "read", args: JSON.parse('{"tab":"t2","__proto__":{"x":1}}') });
  child.emit("message", { type: "edith-browser-call", id: 0, operation: "tabs", args: {} });
  child.emit("message", "not a message");
  await tick(); await tick();
  assert.deepEqual(calls, [{ operation: "read", args: { tab: "t2" }, run: "run-a", unattended: true }, { operation: "tabs", args: {}, run: "run-a", unattended: true }]);
  const answers = new Map(child.sent.map((message) => [message.id, message.result]));
  assert.deepEqual(answers.get(1), { ok: true, operation: "read" });
  for (const id of [3, 4, 5]) assert.equal(answers.get(id).not_executed, true, `call ${id} is refused`);
  assert.equal(answers.has(0), false);

  child.emit("exit", 0);
  assert.deepEqual(ended, ["run-a"], "the run's tabs close when its process ends");
});

test("a run's cancel and its end stop what the desktop is doing for it", async () => {
  const child = childProcess();
  const signals = [];
  const browser = { run: (_operation, _args, { signal }) => new Promise((_resolve, reject) => { signals.push(signal); signal.addEventListener("abort", () => reject(signal.reason)); }),
    endRun: () => {} };
  serveRunBrowser(child, { browser: () => browser, runId: "run-b" });
  for (let id = 1; id <= MAX_PENDING_CALLS + 1; id++) child.emit("message", { type: "edith-browser-call", id, operation: "tabs", args: {} });
  await tick();
  assert.equal(signals.length, MAX_PENDING_CALLS);
  assert.equal(child.sent.find((message) => message.id === MAX_PENDING_CALLS + 1).result.not_executed, true, "a run has a few calls waiting at most");
  child.emit("message", { type: "edith-browser-cancel", id: 1 });
  assert.equal(signals[0].aborted, true);
  child.emit("exit", null, "SIGKILL");
  assert.ok(signals.every((signal) => signal.aborted), "a killed run's calls are cancelled");
  await tick();
  assert.equal(child.sent.filter((message) => message.id <= MAX_PENDING_CALLS).length, 0, "a cancelled call is not answered");
});

test("with no browser any more the desktop answers that nothing was done", async () => {
  const child = childProcess();
  serveRunBrowser(child, { browser: () => null, runId: "run-c" });
  child.emit("message", { type: "edith-browser-call", id: 1, operation: "tabs", args: {} });
  assert.equal(child.sent[0].result.not_executed, true);
  child.emit("exit", 0);
});

test("each run the desktop serves owns its tabs under an id of its own", async () => {
  const runs = [];
  const browser = { run: async (_operation, _args, { run }) => { runs.push(run); return { ok: true }; }, endRun: () => {} };
  const serve = browserRunServer(() => browser);
  const first = childProcess(), second = childProcess();
  serve(first); serve(second);
  first.emit("message", { type: "edith-browser-call", id: 1, operation: "tabs", args: {} });
  second.emit("message", { type: "edith-browser-call", id: 1, operation: "tabs", args: {} });
  await tick();
  assert.equal(runs.length, 2);
  assert.notEqual(runs[0], runs[1]);
  assert.ok(runs.every((run) => /^run-[0-9a-f-]{36}$/.test(run)));
});

// --- A real job process -----------------------------------------------------

// A stand-in model: the run opens a page, reads it, looks for another tab
// and asks to show its tab; its report says what each step returned.
function fakeModel(request, response, body) {
  if (request.url.endsWith("/models")) {
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ data: [{ id: "fixture" }] }));
    return;
  }
  const messages = (() => { try { return JSON.parse(body).messages ?? []; } catch { return []; } })();
  const results = new Map(messages.filter((message) => message.role === "tool").map((message) => [message.tool_call_id, String(message.content ?? "")]));
  const sse = (...chunks) => {
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    for (const chunk of chunks) response.write(`data: ${JSON.stringify(chunk)}\n\n`);
    response.end("data: [DONE]\n\n");
  };
  const call = (id, args) => sse({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id, type: "function", function: { name: "browser", arguments: JSON.stringify(args) } }] } }] },
    { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
  const say = (text) => sse({ choices: [{ index: 0, delta: { content: text } }] }, { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
  if (!results.has("call_open")) return call("call_open", { operation: "open", url: "https://portal.example.com/orders" });
  const opened = results.get("call_open");
  if (/not_executed|denied/.test(opened)) return say(`Report: no browser (${/approval/.test(opened) ? "needs approval" : /desktop app/.test(opened) ? "desktop app named" : "no reason"}).`);
  if (!results.has("call_read")) return call("call_read", { operation: "read", tab: "t7" });
  if (!results.has("call_show")) return call("call_show", { operation: "show", tab: "t7", reason: "Sign in to the portal", wait: true });
  const read = /Order 1042 is open/.test(results.get("call_read")) ? "Order 1042 is open" : "nothing";
  const show = /not_executed/.test(results.get("call_show")) ? "refused" : "shown";
  return say(`Report: ${read}; show ${show}.`);
}

test("a scheduled run uses the browser of the desktop app that started it, and says when none did", { timeout: 120_000 }, async () => {
  const server = createServer((request, response) => { let body = ""; request.on("data", (chunk) => { body += chunk; }); request.on("end", () => fakeModel(request, response, body)); });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    mkdirSync(join(fixture, ".edith"), { recursive: true });
    writeFileSync(join(fixture, ".edith", "config"),
      `API_URL=http://127.0.0.1:${server.address().port}/v1\nAPI_KEY=fixture\nMODEL=fixture\nTOOL_MODE=native\nRECOVERY_ENABLED=0\nLEARNING_SCHEDULED=0\n`);
    const job = addJob({ name: "Portal check", schedule: "every 1h", prompt: "Check the supplier portal website for open orders.", workspace: fixture });

    // Started by the desktop app: the calls reach its browser as this run's.
    const calls = [];
    const ended = [];
    const browser = {
      run: async (operation, args, context) => {
        calls.push({ operation, run: context.run, unattended: context.unattended });
        if (operation === "open") return { ok: true, tab: "t7", url: args.url, title: "Orders", navigated: true };
        if (operation === "read") return { ok: true, tab: "t7", text: "Order 1042 is open." };
        return { error: "Not executed: nobody is watching this unattended run.", not_executed: true };
      },
      endRun: (run) => ended.push(run),
    };
    const served = await spawnJobProcess(job, { serve: browserRunServer(() => browser), timeoutMs: 100_000 });
    // A refused step leaves the run partial: it says what needs the user.
    assert.ok(["Finished", "Partial"].includes(served.outcome), JSON.stringify(served));
    assert.match(served.reply, /Report: Order 1042 is open; show refused\./);
    assert.deepEqual(calls.map((entry) => entry.operation), ["open", "read", "show"]);
    assert.ok(calls.every((entry) => entry.unattended === true && entry.run === calls[0].run && /^run-/.test(entry.run)));
    assert.deepEqual(ended, [calls[0].run], "the run's tabs are closed when it ends");

    // Not started by the desktop app (the terminal or the scheduler daemon):
    // even a variable inherited from elsewhere does not make it ask.
    process.env[BROWSER_CHANNEL_ENV] = "1";
    let alone;
    try { alone = await spawnJobProcess(job, { timeoutMs: 100_000 }); }
    finally { delete process.env[BROWSER_CHANNEL_ENV]; }
    // It ends with a report that names the reason, blocked on that step.
    assert.ok(["Finished", "Partial", "Blocked"].includes(alone.outcome), JSON.stringify(alone));
    assert.match(alone.reply, /Report: no browser \(desktop app named\)\./);

    // With approvals on, an unattended run's changes are refused by its own
    // approval policy, as for every other tool: they never reach the desktop.
    writeFileSync(join(fixture, ".edith", "config"),
      `API_URL=http://127.0.0.1:${server.address().port}/v1\nAPI_KEY=fixture\nMODEL=fixture\nTOOL_MODE=native\nRECOVERY_ENABLED=0\nLEARNING_SCHEDULED=0\nCONFIRM_TOOLS=1\n`);
    calls.length = 0;
    const asking = await spawnJobProcess(job, { serve: browserRunServer(() => browser), timeoutMs: 100_000 });
    assert.match(asking.reply, /Report: no browser \(needs approval\)\./, JSON.stringify(asking));
    assert.deepEqual(calls, []);
  } finally { server.close(); }
});
