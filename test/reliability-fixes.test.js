import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync, truncateSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { terminalText } from "../src/ui-helpers.js";
import { boundedSearchFilesTool } from "../src/search-worker.js";
import { searchFilesTool, findFilesTool } from "../src/file-tools.js";
import { readFileTool } from "../src/tools.js";
import { desktopSettingsChanges } from "../src/desktop/settings.js";

test("terminal output strips untrusted escape controls but keeps EDITH colors", () => {
  const input = "hello\x1b]0;malicious title\x07\x1b[2J\x1b[31mred\x1b[0m\x1b[999m";
  assert.equal(terminalText(input), "hellored".replace("red", "\x1b[31mred\x1b[0m"));
});

test("a pathological search regex can be cancelled without blocking the agent event loop", async () => {
  const root = mkdtempSync(join(tmpdir(), "edith-search-worker-"));
  try {
    writeFileSync(join(root, "sample.txt"), `${"a".repeat(30_000)}!`);
    const controller = new AbortController();
    const started = Date.now();
    const search = boundedSearchFilesTool({ path: root, pattern: "^(a+)+$" }, { signal: controller.signal });
    setTimeout(() => controller.abort(), 100);
    const result = await search;
    assert.equal(result.complete, false);
    assert.match(result.error, /cancelled/i);
    assert.ok(Date.now() - started < 2_000);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("missing search roots and large paged reads report explicit limits", () => {
  const root = mkdtempSync(join(tmpdir(), "edith-file-limits-"));
  try {
    assert.equal(searchFilesTool({ path: join(root, "missing"), pattern: "x" }).complete, false);
    assert.equal(findFilesTool({ path: join(root, "missing"), pattern: "*" }).complete, false);
    const huge = join(root, "huge.txt");
    writeFileSync(huge, "x"); truncateSync(huge, 33_000_000);
    assert.match(readFileTool({ filename: huge, max_lines: 1 }).error, /32 MB/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("desktop settings reject model IDs that a slash command would reject", () => {
  assert.throws(() => desktopSettingsChanges({ model: "two words" }), /MODEL/);
  assert.throws(() => desktopSettingsChanges({ model: "bad\tmodel" }), /MODEL/);
});
