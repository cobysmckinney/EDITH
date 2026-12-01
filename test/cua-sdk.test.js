import test from "node:test";
import assert from "node:assert/strict";
import { runCuaOperation, shutdownCua } from "../src/computer/cua.js";
import { CUA_OPERATIONS } from "../src/computer/operations.js";

// The installed native library may not load on this machine: on a Linux
// without libX11, libXi and libxkbcommon (a headless server or container) the
// SDK fails to open it. Then there is no native availability to expose.
async function nativeCuaLoadError() {
  try { await import("@trycua/cua-driver"); return null; }
  catch (error) { return error; }
}

test("Cua is the only backend and exposes its installed native availability", async (t) => {
  delete process.env.EDITH_CUA;
  assert.ok(CUA_OPERATIONS.includes("get_window_state"));
  assert.ok(CUA_OPERATIONS.includes("browser_type"));
  const loadError = await nativeCuaLoadError();
  const status = await runCuaOperation("status", {});
  await shutdownCua();
  if (loadError) {
    // Still answered by Cua, and honestly: nothing ran, the transport is missing.
    assert.equal(status.source, "cua");
    assert.equal(status.not_executed, true);
    assert.equal(status.diagnostic, "transport_unavailable");
    t.skip(`the native Cua library does not load here: ${loadError.message}`);
    return;
  }
  assert.equal(status.ok, true, status.error);
  assert.equal(status.backend, "cua");
  assert.equal(typeof status.available, "boolean");
});

test("unknown and unsafe calls fail before native dispatch", async () => {
  assert.match((await runCuaOperation("describe", {})).error, /Unsupported/);
  assert.match((await runCuaOperation("click", { window: "forged", x: 1, y: 2 })).error, /invalid window/);
  assert.match((await runCuaOperation("clipboard_write", { image_path: "/tmp/x" })).error, /unknown argument/);
  assert.match((await runCuaOperation("wait", { ms: 10_001 })).error, /limited/);
});
