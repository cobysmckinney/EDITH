import test from "node:test";
import assert from "node:assert/strict";
import { installCuaTestDriver, runCuaOperation, shutdownCua, resolveAuthorization } from "../src/computer/cua.js";

const ACTIONS = { Allow: "ALLOW", Deny: "DENY" };
function request(overrides = {}) {
  return { requestDigest: "digest-1", publicSession: "session-a", expiresUnixMs: Date.now() + 60_000, humanSummary: "attach existing browser profile", ...overrides };
}

test("browser-profile authorization only reaches the human for the live session and echoes the digest either way", async () => {
  let prompted = 0;
  const prompt = async () => { prompted++; return true; };
  const allowed = await resolveAuthorization(request(), {}, "session-a", prompt, ACTIONS);
  assert.deepEqual(allowed, { action: "ALLOW", requestDigest: "digest-1" });
  assert.equal(prompted, 1);

  prompted = 0;
  const wrongSession = await resolveAuthorization(request({ publicSession: "session-b" }), {}, "session-a", prompt, ACTIONS);
  assert.deepEqual(wrongSession, { action: "DENY", requestDigest: "digest-1" });
  assert.equal(prompted, 0, "a request naming a different session must never reach the human prompt");
});

test("browser-profile authorization denies expired requests without prompting", async () => {
  let prompted = 0;
  const prompt = async () => { prompted++; return true; };
  const expired = await resolveAuthorization(request({ expiresUnixMs: Date.now() - 1 }), {}, "session-a", prompt, ACTIONS);
  assert.deepEqual(expired, { action: "DENY", requestDigest: "digest-1" });
  assert.equal(prompted, 0);
});

test("browser-profile authorization denies when no prompt is configured, when the prompt throws, and on a non-true reply", async () => {
  assert.equal((await resolveAuthorization(request(), {}, "session-a", undefined, ACTIONS)).action, "DENY");
  assert.equal((await resolveAuthorization(request(), {}, "session-a", async () => { throw new Error("UI unavailable"); }, ACTIONS)).action, "DENY");
  assert.equal((await resolveAuthorization(request(), {}, "session-a", async () => "yes", ACTIONS)).action, "DENY");
  assert.equal((await resolveAuthorization(request(), {}, "session-a", async () => undefined, ACTIONS)).action, "DENY");
});

test("browser-profile authorization denies a true reply if the request was aborted during the prompt", async () => {
  const controller = new AbortController();
  const prompt = async (_summary, signal) => { controller.abort(); assert.equal(signal, controller.signal); return true; };
  const result = await resolveAuthorization(request(), { signal: controller.signal }, "session-a", prompt, ACTIONS);
  assert.equal(result.action, "DENY");
});

test("Cua window handles preserve uint64 IDs through the generic SDK boundary", async () => {
  process.env.EDITH_TEST_CUA = "1";
  const calls = [];
  const id = 9007199254740997n;
  const fake = {
    listWindows: async () => ({ windows: [{ windowId: id, pid: 42, appName: "Fixture", title: "Editor", bounds: { x: 0, y: 0, width: 100, height: 100 }, isOnScreen: true }] }),
    callTool: async (name, json) => { calls.push({ name, json }); return { structuredJson: name === "get_browser_state"
      ? JSON.stringify({ target_id: "target", tab_id: "tab", continuation: "next", tree: "x".repeat(45_000) })
      : "{}", text: "", images: [], isError: false }; },
    endSession: async () => ({}), shutdown: async () => {}, uniffiDestroy: () => {},
  };
  installCuaTestDriver(fake);
  try {
    const list = await runCuaOperation("list_windows", {});
    const handle = list.data.windows[0].handle;
    const click = await runCuaOperation("click", { window: handle, x: 3, y: 4 });
    assert.equal(click.ok, true, click.error);
    assert.match(calls[0].json, /"window_id":9007199254740997/);
    assert.doesNotMatch(calls[0].json, /"window_id":"9007199254740997"/);
    assert.equal(calls[0].name, "click");
    const large = await runCuaOperation("get_browser_state", { target_id: "target", tab_id: "tab" });
    assert.equal(large.complete, false);
    assert.equal(large.data.continuation, "next");
    assert.equal(large.data.tree, undefined);
    await runCuaOperation("list_windows", {});
    const stale = await runCuaOperation("click", { window: handle, x: 3, y: 4 });
    assert.match(stale.error, /expired window handle/);
    assert.equal(stale.not_executed, true);
    assert.equal(stale.outcome_unknown, undefined);
  } finally { await shutdownCua(); delete process.env.EDITH_TEST_CUA; }
});

test("Cua input actions use one exact target without conflicting legacy IDs", async () => {
  process.env.EDITH_TEST_CUA = "1";
  const calls = [];
  installCuaTestDriver({
    listWindows: async () => ({ windows: [{ windowId: 123n, pid: 42, appName: "Fixture", title: "Paint" }] }),
    callTool: async (name, json) => {
      const args = JSON.parse(json);
      calls.push({ name, args });
      if (args.target && ("pid" in args || "window_id" in args || "scope" in args)) {
        return { isError: true, errorCode: "invalid_action_target", structuredJson: '{"code":"invalid_action_target"}',
          text: "target cannot be combined with legacy scope, pid, or window_id fields" };
      }
      return { isError: false, structuredJson: "{}" };
    },
    endSession: async () => ({}), shutdown: async () => {}, uniffiDestroy: () => {},
  });
  try {
    const window = (await runCuaOperation("list_windows", {})).data.windows[0].handle;
    for (const [name, args] of [
      ["click", { x: 3, y: 4 }], ["click", { element_token: "fixture-token" }],
      ["drag", { from_x: 1, from_y: 2, to_x: 3, to_y: 4 }],
      ["type_text", { text: "flower" }], ["press_key", { key: "Enter" }],
      ["hotkey", { keys: ["CTRL", "A"] }], ["scroll", { direction: "down", amount: 1 }],
    ]) {
      const result = await runCuaOperation(name, { window, ...args });
      assert.equal(result.ok, true, result.error);
      assert.deepEqual(calls.at(-1).args.target, { kind: "window", pid: 42, window_id: 123 });
      assert.equal(calls.at(-1).args.delivery_mode, "background");
      assert.equal(calls.at(-1).args.window, undefined);
    }
    const observed = await runCuaOperation("get_window_state", { window });
    assert.equal(observed.ok, true, observed.error);
    assert.equal(calls.at(-1).args.pid, 42);
    assert.equal(calls.at(-1).args.window_id, 123);
    assert.equal(calls.at(-1).args.target, undefined);
  } finally { await shutdownCua(); delete process.env.EDITH_TEST_CUA; }
});

test("an action cancelled after dispatch quarantines Cua until restart, and its outcome is reported unknown, not failed", async () => {
  process.env.EDITH_TEST_CUA = "1";
  let release;
  const fake = {
    listWindows: async () => ({ windows: [{ windowId: 1n, pid: 42, appName: "Fixture", title: "Editor", bounds: { x: 0, y: 0, width: 10, height: 10 }, isOnScreen: true }] }),
    callTool: async () => { await new Promise((resolve) => { release = resolve; }); return { structuredJson: "{}", text: "", images: [], isError: false }; },
    endSession: async () => ({}), shutdown: async () => {}, uniffiDestroy: () => {},
  };
  installCuaTestDriver(fake);
  try {
    const handle = (await runCuaOperation("list_windows", {})).data.windows[0].handle;
    const controller = new AbortController();
    const inFlight = runCuaOperation("click", { window: handle, x: 1, y: 1 }, controller.signal);
    await new Promise((resolve) => setImmediate(resolve));
    controller.abort();
    release();
    const interrupted = await inFlight;
    assert.equal(interrupted.outcome_unknown, true);
    assert.match(interrupted.error, /interrupted; its outcome is unknown/);

    const afterward = await runCuaOperation("click", { window: handle, x: 1, y: 1 });
    assert.equal(afterward.not_executed, true);
    assert.match(afterward.error, /unavailable after shutdown or an interrupted native action/);
  } finally { await shutdownCua(); delete process.env.EDITH_TEST_CUA; }
});

test("cancelled queued Cua calls never dispatch", async () => {
  process.env.EDITH_TEST_CUA = "1";
  let release;
  let dispatched = 0;
  const fake = { callTool: async () => { dispatched++; await new Promise(resolve => { release = resolve; }); return { structuredJson: "{}", text: "", images: [], isError: false }; },
    endSession: async () => ({}), shutdown: async () => {}, uniffiDestroy: () => {} };
  installCuaTestDriver(fake);
  try {
    const first = runCuaOperation("clipboard_write", { text: "first" });
    await new Promise(resolve => setTimeout(resolve, 5));
    const controller = new AbortController();
    const second = runCuaOperation("clipboard_write", { text: "second" }, controller.signal);
    controller.abort();
    release();
    await first;
    assert.equal((await second).not_executed, true);
    assert.equal(dispatched, 1);
  } finally { await shutdownCua(); delete process.env.EDITH_TEST_CUA; }
});

// The pinned driver ends a session nobody has named for five minutes and then
// refuses every call naming it until start_session is called again.
const ENDED_MESSAGE = "this session has ended; call start_session explicitly to reuse its label";
const endedRefusal = () => ({ isError: true, errorCode: "session_ended", text: ENDED_MESSAGE,
  structuredJson: JSON.stringify({ refusal: { code: "session_ended", message: ENDED_MESSAGE }, status: "refused" }) });
const endedError = () => Object.assign(new Error("DriverError.Tool"),
  { tag: "Tool", inner: { tool: "get_window_state", message: ENDED_MESSAGE, errorCode: "session_ended" } });

// A driver whose session can be ended from the test, as the idle timeout does.
function expiringDriver(overrides = {}) {
  const log = { calls: [], starts: [], cursor: [], ended: false };
  const fake = {
    listWindows: async () => ({ windows: [{ windowId: 5n, pid: 42, appName: "Fixture", title: "Editor" }] }),
    callTool: async (name, json) => {
      log.calls.push({ name, args: JSON.parse(json), ended: log.ended });
      return log.ended ? endedRefusal() : { isError: false, structuredJson: "{}", images: [] };
    },
    getWindowState: async () => {
      log.calls.push({ name: "getWindowState", ended: log.ended });
      if (log.ended) throw endedError();
      return { elements: [], elementsComplete: true, treeMarkdown: "" };
    },
    startSession: async (input) => { log.starts.push(input.session); log.ended = false; return { active: true, revived: true }; },
    setAgentCursorEnabled: async (input) => { log.cursor.push(input.session); return { isError: false }; },
    endSession: async () => ({}), shutdown: async () => {}, uniffiDestroy: () => {}, ...overrides,
  };
  return { fake, log };
}

test("a session the driver ended while idle is restarted and the refused action dispatched once more", async () => {
  process.env.EDITH_TEST_CUA = "1";
  const { fake, log } = expiringDriver();
  installCuaTestDriver(fake);
  try {
    const window = (await runCuaOperation("list_windows", {})).data.windows[0].handle;
    const before = await runCuaOperation("click", { window, x: 1, y: 2 });
    assert.equal(before.ok, true, before.error);
    assert.equal(before.session_restarted, undefined);

    log.ended = true;
    const after = await runCuaOperation("click", { window, x: 1, y: 2 });
    assert.equal(after.ok, true, after.error);
    assert.equal(after.session_restarted, true);
    assert.match(after.session_note, /observe again/);
    assert.equal(log.starts.length, 1);
    assert.equal(log.starts[0], log.calls[0].args.session, "the session keeps its label");
    assert.deepEqual(log.cursor, log.starts, "the agent cursor setting is applied to the restarted session");
    assert.deepEqual(log.calls.map((call) => call.ended), [false, true, false], "refused once, then dispatched once");

    const later = await runCuaOperation("click", { window, x: 1, y: 2 });
    assert.equal(later.ok, true, later.error);
    assert.equal(later.session_restarted, undefined, "only the call that restarted the session reports it");
    assert.equal(log.starts.length, 1);
  } finally { await shutdownCua(); delete process.env.EDITH_TEST_CUA; }
});

test("typed window reads and browser waits also restart an ended session", async () => {
  process.env.EDITH_TEST_CUA = "1";
  const { fake, log } = expiringDriver({});
  const browserState = { status: "ok", target_id: "target", tab_id: "tab", url: "https://example.test/done", title: "Done" };
  fake.callTool = async (name) => {
    log.calls.push({ name, ended: log.ended });
    return log.ended ? endedRefusal() : { isError: false, structuredJson: JSON.stringify(browserState), images: [] };
  };
  installCuaTestDriver(fake);
  try {
    const window = (await runCuaOperation("list_windows", {})).data.windows[0].handle;
    log.ended = true;
    const table = await runCuaOperation("read_window_table", { window, label: "Results" });
    assert.equal(table.session_restarted, true);
    assert.doesNotMatch(String(table.error), /session has ended|DriverError/);
    assert.equal(log.starts.length, 1);

    log.ended = true;
    const waited = await runCuaOperation("browser_wait_for", { target_id: "target", tab_id: "tab", url_contains: "/done", timeout_ms: 1000 });
    assert.equal(waited.ok, true, waited.error);
    assert.equal(waited.session_restarted, true);
    assert.equal(log.starts.length, 2);
  } finally { await shutdownCua(); delete process.env.EDITH_TEST_CUA; }
});

test("when an ended session cannot be restarted the driver's refusal is reported, not hidden", async () => {
  process.env.EDITH_TEST_CUA = "1";
  const { fake, log } = expiringDriver({ startSession: async () => { throw new Error("runtime is not accepting new sessions"); } });
  installCuaTestDriver(fake);
  try {
    const window = (await runCuaOperation("list_windows", {})).data.windows[0].handle;
    log.ended = true;
    const refused = await runCuaOperation("get_window_state", { window });
    assert.equal(refused.ok, undefined);
    assert.equal(refused.code, "session_ended");
    assert.equal(refused.session_restarted, undefined);
    assert.equal(log.calls.length, 1, "nothing is dispatched again without a live session");

    const typed = await runCuaOperation("find_window_control", { window, role: "button", label: "Save" });
    assert.match(typed.error, /session has ended/, "a typed call reports the driver's reason, not the error class name");
  } finally { await shutdownCua(); delete process.env.EDITH_TEST_CUA; }
});

test("list_windows and list_apps restart the driver's implicit session, which idles out on its own", async () => {
  process.env.EDITH_TEST_CUA = "1";
  const { fake, log } = expiringDriver();
  let implicitEnded = false;
  const starts = [];
  const listError = (tool) => Object.assign(new Error("DriverError.Tool"), { tag: "Tool", inner: { tool, message: ENDED_MESSAGE, errorCode: "session_ended" } });
  fake.listWindows = async () => {
    if (implicitEnded) throw listError("list_windows");
    return { windows: [{ windowId: 5n, pid: 42, appName: "Fixture", title: "Editor" }] };
  };
  fake.listApps = async () => { if (implicitEnded) throw listError("list_apps"); return { apps: [] }; };
  fake.startSession = async (input) => { starts.push(input); if (input.session === undefined) implicitEnded = false; return { active: true, revived: true }; };
  installCuaTestDriver(fake);
  try {
    implicitEnded = true;
    const listed = await runCuaOperation("list_windows", {});
    assert.equal(listed.ok, true, listed.error);
    assert.equal(listed.data.windows.length, 1);
    assert.deepEqual(starts, [{}], "the implicit session is restarted without a label");
    assert.equal(listed.session_restarted, undefined, "nothing the model observed belonged to the implicit session");
    assert.deepEqual(log.cursor, [], "the named session and its cursor are untouched");

    implicitEnded = true;
    const apps = await runCuaOperation("list_apps", {});
    assert.equal(apps.ok, true, apps.error);
    assert.equal(starts.length, 2);
  } finally { await shutdownCua(); delete process.env.EDITH_TEST_CUA; }
});
