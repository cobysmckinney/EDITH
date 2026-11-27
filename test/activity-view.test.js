// The activity drawer's view helpers (src/desktop/renderer/activity-view.js).

import test from "node:test";
import assert from "node:assert/strict";
// Modules that read ~/.edith load after HOME points at a fixture.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const home = mkdtempSync(join(tmpdir(), "edith-activity-view-"));
process.env.HOME = home; process.env.USERPROFILE = home;
for (const key of ["API_URL", "API_KEY", "MODEL", "MODEL_RUNTIME"]) delete process.env[key];
test.after(() => rmSync(home, { recursive: true, force: true }));
const { logView, entryParts, contextSegments, cachedPercent, formatCost, clockLabel } = await import("../src/desktop/renderer/activity-view.js");

test("the activity log folds details away and counts problems, newest first", () => {
  const entries = [
    { id: 1, level: "detail", text: "Workspace\nC:\\work" }, { id: 2, level: "info", text: "Request #1 started" },
    { id: 3, level: "warning", text: "Retry 1/4" }, { id: 4, level: "error", text: "Request #1: failed" }, { id: 5, role: "THINKING", text: "hm" },
  ];
  const all = logView(entries);
  assert.deepEqual(all.lines.map((entry) => entry.id), [5, 4, 3, 2]);
  assert.deepEqual(all.details.map((entry) => entry.id), [1]);
  assert.equal(all.problems, 2);
  const problems = logView(entries, "problems");
  assert.deepEqual(problems.lines.map((entry) => entry.id), [4, 3]);
  assert.equal(problems.details.length, 1);
  assert.deepEqual(logView([]), { lines: [], details: [], problems: 0 });
  assert.deepEqual(entryParts("Workspace\nC:\\work\nmore"), { title: "Workspace", detail: "C:\\work\nmore" });
  assert.deepEqual(entryParts("one line"), { title: "one line", detail: "" });
});

test("the context meter's segments add up to the share of the budget in use", () => {
  const request = { percent: 40, parts: [{ id: "instructions", label: "Instructions and tools", chars: 100, tokens: 25 },
    { id: "conversation", label: "Conversation", chars: 300, tokens: 75 }, { id: "results", label: "Tool results", chars: 0, tokens: 0 }] };
  const segments = contextSegments(request);
  assert.deepEqual(segments.map((segment) => segment.width), [10, 30, 0]);
  assert.deepEqual(segments.map((segment) => segment.id), ["instructions", "conversation", "results"]);
  assert.deepEqual(contextSegments(null), []);
  assert.deepEqual(contextSegments({ percent: 250, parts: [{ id: "results", chars: 5, tokens: 1 }] }).map((segment) => segment.width), [100]);
  assert.equal(cachedPercent({ input: 200, cached: 50 }), 25);
  assert.equal(cachedPercent({ input: 0, cached: 0 }), null);
  assert.equal(formatCost(0.004), "$0.0040");
  assert.equal(formatCost(1.239), "$1.24");
  assert.equal(formatCost(0), "$0.00");
});

test("a log time shows the date only for another day", () => {
  const now = new Date(2026, 10, 25, 15, 0).getTime();
  const sameDay = clockLabel(new Date(2026, 10, 25, 9, 5).getTime(), now);
  const otherDay = clockLabel(new Date(2026, 10, 24, 9, 5).getTime(), now);
  assert.match(sameDay, /9[:.]05/);
  assert.ok(otherDay.endsWith(sameDay) && otherDay.length > sameDay.length);
  assert.equal(clockLabel(undefined, now), "");
});
