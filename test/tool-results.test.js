// Tool result budgets (src/tool-results.js): what boundToolResult keeps when
// it must shorten a result.

import test from "node:test";
import assert from "node:assert/strict";
import fs, {
  mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, readdirSync, realpathSync, linkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// A home directory with spaces gets its own 8.3 short name on Windows.
const home = mkdtempSync(join(tmpdir(), "edith tool-results "));
process.env.HOME = home; process.env.USERPROFILE = home;
const workspace = join(home, "workspace");
mkdirSync(workspace);
process.chdir(workspace);
const { boundToolResult, toolResultData } = await import("../src/tool-results.js");
test.after(() => { process.chdir(tmpdir()); rmSync(home, { recursive: true, force: true, maxRetries: 5 }); });

test("boundToolResult keeps the end of command streams it must shorten", () => {
  const stdout = `${"a".repeat(50_000)}FINAL-ERROR`;
  const bounded = boundToolResult({ exit_code: 1, stdout, stderr: "" }, 20_000);
  assert.ok(bounded.stdout.startsWith("aaa"));
  assert.ok(bounded.stdout.endsWith("FINAL-ERROR"));
  assert.ok(JSON.stringify(bounded).length <= 20_000);
});

// 5. Character paging stays exact when the result budget shortens a page.
test("boundToolResult corrects next_start for character-paged content", () => {
  const content = '"'.repeat(50_000); // JSON escaping doubles the size.
  const bounded = boundToolResult({ url: "https://x.test", content, truncated: true, next_start: 50_100, total_chars: 200_000,
    note: "Returned characters 100-50100 of 200000." });
  const start = 100;
  assert.equal(bounded.next_start, start + bounded.content.length);
  assert.match(bounded.note, new RegExp(`start ${bounded.next_start}\\b`));
  const lastPage = boundToolResult({ content: '"'.repeat(50_000), total_chars: 50_000 });
  assert.equal(lastPage.next_start, lastPage.content.length);
});

// 6. Big payload fields are shortened rather than dropped.
test("boundToolResult shortens memories, text and items instead of omitting the result", () => {
  const memories = Array.from({ length: 25 }, (_, i) => ({ name: `m${i}`, content: "z".repeat(8_000) }));
  const bounded = boundToolResult({ count: 25, memories });
  assert.equal(bounded.result_omitted, undefined);
  assert.ok(bounded.memories.length > 0);
  const clipboard = boundToolResult({ text: "c".repeat(100_000) });
  assert.equal(clipboard.result_omitted, undefined);
  assert.ok(clipboard.text.length > 0);
  const items = boundToolResult({ items: Array.from({ length: 20 }, () => ({ text: "i".repeat(8_000) })), start: 3, has_more: false });
  assert.equal(items.has_more, true);
  assert.equal(items.next_start, 3 + items.items.length);
});

test("boundToolResult keeps null and plain values under result, so callers always get an object (#391)", () => {
  assert.deepEqual(boundToolResult(null), { result: null });
  assert.deepEqual(boundToolResult("done"), { result: "done" });
  assert.deepEqual(boundToolResult(0), { result: 0 });
  assert.deepEqual(boundToolResult(false), { result: false });
  assert.deepEqual(boundToolResult({ ok: true }), { ok: true });
  assert.match(boundToolResult(undefined).error, /no JSON result/);
});

test("a character page that counts by offset goes on from what was kept, under its own next_offset", () => {
  // The browser's read: many short lines, so the JSON text is far longer than max_chars.
  const text = "a\n".repeat(20_000);
  const bounded = boundToolResult({ ok: true, url: "https://example.test/", total_chars: 200_000, offset: 40_000, next_offset: 40_000 + text.length, text });
  assert.equal(bounded.truncated, true);
  assert.equal(bounded.next_start, undefined, "no start of another tool's vocabulary");
  assert.equal(bounded.next_offset, 40_000 + bounded.text.length);
  assert.ok(bounded.text.length < text.length);
  assert.match(bounded.note, new RegExp(`characters 40000-${40_000 + bounded.text.length} of 200000.*offset ${40_000 + bounded.text.length}`));
});

test("a result that cannot be returned says the call's outcome is unknown, not that it failed (#646)", () => {
  const circular = {}; circular.self = circular;
  for (const result of [{ ok: true, receipts: Array.from({ length: 2000 }, (_, id) => ({ id, sent: true, note: "x".repeat(40) })) }, undefined, circular, () => {}]) {
    const bounded = boundToolResult(result);
    assert.equal(bounded.outcome_unknown, true);
    assert.match(bounded.error, /may (already )?have (completed|performed)/);
  }
  // A result that fits, or is shortened, is returned as before.
  assert.equal(boundToolResult({ ok: true }).outcome_unknown, undefined);
  assert.equal(boundToolResult({ content: "x".repeat(100000) }, 1000).outcome_unknown, undefined);
});

test("toolResultData is the whole result as JSON data, a plain value under result, null when not JSON (#990)", () => {
  const long = "x".repeat(100_000);
  assert.deepEqual(toolResultData(long), { result: long });
  assert.deepEqual(toolResultData(null), { result: null });
  assert.deepEqual(toolResultData({ content: long, when: new Date(0), skipped: undefined }), { content: long, when: "1970-01-01T00:00:00.000Z" });
  const circular = {}; circular.self = circular;
  assert.equal(toolResultData(circular), null);
  assert.equal(toolResultData(undefined), null);
  assert.equal(toolResultData({ big: 1n }), null);
});
