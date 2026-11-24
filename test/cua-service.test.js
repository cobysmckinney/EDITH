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
