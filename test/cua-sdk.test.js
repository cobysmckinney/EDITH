import test from "node:test";
import assert from "node:assert/strict";
import { runCuaOperation, shutdownCua } from "../src/computer/cua.js";
import { CUA_OPERATIONS } from "../src/computer/operations.js";

test("Cua is the only backend and exposes its installed native availability", async () => {
  delete process.env.EDITH_CUA;
  const status = await runCuaOperation("status", {});
  assert.equal(status.ok, true, status.error);
  assert.equal(status.backend, "cua");
  assert.equal(typeof status.available, "boolean");
  assert.ok(CUA_OPERATIONS.includes("get_window_state"));
  assert.ok(CUA_OPERATIONS.includes("browser_type"));
  await shutdownCua();
});

test("unknown and unsafe calls fail before native dispatch", async () => {
  assert.match((await runCuaOperation("describe", {})).error, /Unsupported/);
  assert.match((await runCuaOperation("click", { window: "forged", x: 1, y: 2 })).error, /invalid window/);
  assert.match((await runCuaOperation("clipboard_write", { image_path: "/tmp/x" })).error, /unknown argument/);
  assert.match((await runCuaOperation("wait", { ms: 10_001 })).error, /limited/);
});
