import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computerDefinition, computerExecute } from "../src/computer.js";
import { validateComputerOperation, computerOperationEffect } from "../src/computer/operations.js";
import { validateToolArguments } from "../src/protocol.js";
import { imageMessageForComputerResult } from "../src/vision.js";

test("computer advertises one Cua envelope and rejects legacy actions before dispatch", async () => {
  assert.equal(computerDefinition.function.name, "computer");
  assert.deepEqual(computerDefinition.function.parameters.required, ["operation", "arguments"]);
  assert.throws(() => validateToolArguments("computer", { action: "click" }), /unknown property|missing/);
  assert.throws(() => validateToolArguments("computer", { operation: "click", arguments: {} }), /missing window/);
  assert.match((await computerExecute({ action: "status" })).error, /Unsupported/);
  const missingArguments = await computerExecute({ operation: "status" });
  assert.match(missingArguments.error, /must be a JSON object/);
  assert.equal(missingArguments.not_executed, true);
});

test("Cua inner validation preserves empty replacements and rejects unknown fields", () => {
  const handle = `w_${"a".repeat(32)}`;
  assert.equal(validateComputerOperation("set_value", { window: handle, element_token: "token", value: "" }).value, "");
  assert.equal(validateComputerOperation("browser_type", { target_id: "t", tab_id: "b", ref: "p1:2", text: "", replace: true }).text, "");
  assert.throws(() => validateComputerOperation("click", { window: handle }), /element_token or x and y/);
  assert.throws(() => validateComputerOperation("click", { window: handle, x: 1, y: 2, extra: true }), /unknown argument/);
  assert.throws(() => validateComputerOperation("set_value", { window: handle, element_token: "token" }), /missing value/);
  for (const selector of [5, [], true]) {
    assert.throws(() => validateComputerOperation("verify_state", { window: handle, expect: [{ element: { selector } }] }), /invalid expect/,
      `a non-object selector (${JSON.stringify(selector)}) is rejected before dispatch`);
  }
  assert.equal(computerOperationEffect("list_windows"), "read-only");
  assert.equal(computerOperationEffect("click"), "mutating");
});

test("browser_navigate takes web addresses and about:blank only (#472)", () => {
  const tab = { target_id: "t", tab_id: "b" };
  for (const url of ["https://example.com/", "http://intranet.example/a", "about:blank"]) {
    assert.equal(validateComputerOperation("browser_navigate", { ...tab, url }).url, url);
  }
  for (const url of ["about:inducebrowsercrashforrealz", "ABOUT:settings/passwords", "about:blank#x", "chrome://settings", "file:///C:/x", "javascript:alert(1)", "https://"]) {
    assert.throws(() => validateComputerOperation("browser_navigate", { ...tab, url }), /http or https URL, or about:blank/, url);
  }
});

test("an aborted computer request cannot initialize Cua", async () => {
  const controller = new AbortController(); controller.abort();
  const result = await computerExecute({ operation: "list_windows", arguments: {} }, { signal: controller.signal });
  assert.equal(result.not_executed, true);
});

test("Cua PNG and JPEG images are admitted for one model call", () => {
  const directory = mkdtempSync(join(tmpdir(), "edith-image-"));
  try {
    const png = join(directory, "capture.png");
    const jpg = join(directory, "capture.jpg");
    const pngBytes = Buffer.alloc(24);
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(pngBytes);
    pngBytes.write("IHDR", 12); pngBytes.writeUInt32BE(1, 16); pngBytes.writeUInt32BE(1, 20);
    writeFileSync(png, pngBytes);
    writeFileSync(jpg, Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x01, 0x00, 0x01, 0x01, 0x11, 0x00, 0x00]));
    assert.match(imageMessageForComputerResult("get_window_state", { ok: true, image: { path: png } }).content[1].image_url.url, /^data:image\/png/);
    assert.match(imageMessageForComputerResult("get_desktop_state", { ok: true, image: { path: jpg } }).content[1].image_url.url, /^data:image\/jpeg/);
    assert.equal(imageMessageForComputerResult("click", { ok: true, image: { path: png } }), null);
    pngBytes.writeUInt32BE(100_000, 16); writeFileSync(png, pngBytes);
    assert.equal(imageMessageForComputerResult("get_window_state", { ok: true, image: { path: png } }), null);
    writeFileSync(png, Buffer.alloc(5_000_001));
    assert.equal(imageMessageForComputerResult("get_window_state", { ok: true, image: { path: png } }), null);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("computer and its built-in skill remain registered", async () => {
  const { TOOL_DEFINITIONS } = await import("../src/tool-definitions.js");
  const { TOOL_REGISTRY } = await import("../src/tools.js");
  const { readBuiltInSkills } = await import("../src/extensions.js");
  assert.ok(TOOL_DEFINITIONS.some(entry => entry.function.name === "computer"));
  assert.equal(typeof TOOL_REGISTRY.computer, "function");
  assert.ok(readBuiltInSkills().some(skill => skill.name === "computer-use" && skill.content.includes("Cua")));
});
