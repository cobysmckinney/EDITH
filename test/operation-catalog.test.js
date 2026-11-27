// The shared operation catalog (src/operation-catalog.js) that the browser and
// computer validators are built from, and the helpers both use.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOperationCatalog, operation, checkLocalFiles, checkWaitCondition, checkWaitTimeout, isPlainRecord } from "../src/operation-catalog.js";
import { validateComputerOperation, computerOperationEffect, computerOperationGuide } from "../src/computer/operations.js";
import { validateBrowserCall, browserOperationGuide } from "../src/browser/operations.js";

const sample = () => createOperationCatalog({
  operations: { look: operation({ id: "id", note: "text" }, ["id"]), poke: operation({ id: "id", hard: "flag" }, ["id"]) },
  kinds: { id: (value) => typeof value === "string" && /^i\d$/.test(value), text: (value) => typeof value === "string", flag: (value) => typeof value === "boolean" },
  observing: new Set(["look"]),
  rules: (name, args) => { if (name === "poke" && args.hard === false) throw new Error("poke: hard is true or left out."); },
  clipArgumentNames: 5,
});

test("a catalog checks kinds, required fields and rules, in that order", () => {
  const catalog = sample();
  assert.deepEqual(catalog.names, ["look", "poke"]);
  assert.ok(Object.isFrozen(catalog.names));
  assert.deepEqual(catalog.check("look", { id: "i1", note: "x" }), { id: "i1", note: "x" });
  assert.throws(() => catalog.check("look", { id: "i1", extra_long_name: 1 }), { message: "look: unknown argument extra." });
  assert.throws(() => catalog.check("look", { id: "x" }), { message: "look: invalid id." });
  assert.throws(() => catalog.check("look", { note: "x" }), { message: "look: missing id." });
  assert.throws(() => catalog.check("poke", { id: "i1", hard: false }), { message: "poke: hard is true or left out." });
  assert.equal(catalog.effect("look"), "read-only");
  assert.equal(catalog.effect("poke"), "mutating");
  assert.equal(catalog.has("look"), true);
  for (const odd of ["toString", "constructor", ["look"], { toString: () => "look" }, undefined, 3]) assert.equal(catalog.has(odd), false);
});

test("an inherited name is an unknown argument, not a crash", () => {
  const catalog = sample();
  for (const name of ["constructor", "toString", "hasOwnProperty", "__proto__"]) {
    const args = JSON.parse(`{"id":"i1",${JSON.stringify(name)}:1}`);
    assert.throws(() => catalog.check("look", args), { message: `look: unknown argument ${name.slice(0, 5)}.` }, name);
  }
  assert.throws(() => validateBrowserCall(JSON.parse('{"operation":"status","constructor":1}')), { message: "status: unknown argument constructor." });
  assert.throws(() => validateComputerOperation("status", JSON.parse('{"__proto__":1}')), { message: "status: unknown argument __proto__." });
});

test("a table that names an unknown kind or a required field it lacks is refused when built", () => {
  assert.throws(() => createOperationCatalog({ operations: { a: operation({ x: "nope" }) }, kinds: {}, observing: new Set() }), /unknown argument kind nope/);
  assert.throws(() => createOperationCatalog({ operations: { a: operation({}, ["x"]) }, kinds: {}, observing: new Set() }), /required x is not a field/);
});

test("the guide marks optional fields, shows kinds on request and folds shared fields", () => {
  const catalog = sample();
  assert.equal(catalog.guide(), "look(id, note?); poke(id, hard?)");
  assert.equal(catalog.guide({ showKind: (kind) => kind !== "text" }), "look(id:id, note?); poke(id:id, hard?:flag)");
  assert.equal(catalog.guide({ fold: { fields: { hard: "flag" }, mark: "+", applies: (name) => name === "poke" } }), "look(id, note?); poke(id)+");
});

test("the computer guide says which arguments are required", () => {
  const guide = computerOperationGuide();
  assert.match(guide, /(^|; )wait\(ms:uint\)/);
  assert.match(guide, /capability_profile\(window:handle, target_id\?, tab_id\?\)/);
  assert.match(guide, /browser_type\(target_id, tab_id, ref, text, replace\?:boolean\)/);
  assert.match(guide, /get_browser_state\(window\?:handle, target_id\?/);
  assert.doesNotMatch(guide, /:string/);
  // The browser guide is unchanged in form.
  assert.match(browserOperationGuide(), /(^|; )open\(url\)\+/);
});

test("a computer operation must be named by a string", () => {
  for (const odd of [["status"], ["launch_app"], { toString: () => "status" }]) {
    assert.throws(() => validateComputerOperation(odd, {}), /Unsupported Cua operation/);
    assert.throws(() => computerOperationEffect(odd), /Unsupported Cua operation/);
  }
  assert.throws(() => validateBrowserCall({ operation: ["status"] }), /Unsupported browser operation: \(none\)/);
});

test("local files are absolute, distinct, existing regular files, named by position only", () => {
  const folder = mkdtempSync(join(tmpdir(), "edith-catalog-"));
  const file = join(folder, "a.txt");
  writeFileSync(file, "a");
  mkdirSync(join(folder, "sub"));
  assert.doesNotThrow(() => checkLocalFiles([file], "upload"));
  assert.throws(() => checkLocalFiles([file, file], "upload"), { message: "upload: files must not repeat." });
  assert.throws(() => checkLocalFiles([file, "a.txt"], "browser_upload"), { message: "browser_upload: file 2 must be an absolute path." });
  assert.throws(() => checkLocalFiles([join(folder, "gone.txt")], "upload"), { message: "upload: file 1 does not exist or cannot be read." });
  assert.throws(() => checkLocalFiles([join(folder, "sub")], "upload"), { message: "upload: file 1 must be a regular file, not a folder or link." });
});

test("a wait names exactly one condition within its limit", () => {
  const browser = { label: "wait_for", values: ["text", "url_contains"], flags: ["settled", "download"] };
  const computer = { label: "browser_wait_for", values: ["text", "url_contains"], flags: ["settled"] };
  assert.doesNotThrow(() => checkWaitCondition({ text: "a" }, browser));
  assert.doesNotThrow(() => checkWaitCondition({ download: true }, browser));
  assert.throws(() => checkWaitCondition({}, browser), { message: "wait_for needs exactly one condition: text, url_contains, settled:true or download:true." });
  assert.throws(() => checkWaitCondition({ text: "a", settled: true }, computer), { message: "browser_wait_for needs exactly one condition: text, url_contains or settled:true." });
  assert.throws(() => checkWaitCondition({ settled: false }, computer), /exactly one condition/);
  assert.doesNotThrow(() => checkWaitTimeout({ timeout_ms: 15_000 }, { label: "wait_for", maxMs: 15_000 }));
  assert.throws(() => checkWaitTimeout({ timeout_ms: 0 }, { label: "wait_for", maxMs: 15_000 }), { message: "wait_for timeout_ms must be 1-15000." });
  assert.throws(() => checkWaitTimeout({ timeout_ms: 10_001 }, { label: "browser_wait_for", maxMs: 10_000 }), { message: "browser_wait_for timeout_ms must be 1-10000." });
});

test("only a plain JSON object is a record of arguments", () => {
  assert.equal(isPlainRecord({}), true);
  for (const odd of [null, [], Object.create(null), new Date(), "x"]) assert.equal(isPlainRecord(odd), false);
});
