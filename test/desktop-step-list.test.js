// The step list of a reply (#742, board M11): one thinking indicator, no
// times under a second, no "Updating plan" row, and a file's name in the row
// with its whole path in the details.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Nothing here may touch the real data folder: the desktop UI module records diagnostics.
const home = mkdtempSync(join(tmpdir(), "wingman-step-list-"));
process.env.HOME = home; process.env.USERPROFILE = home;
test.after(() => rmSync(home, { recursive: true, force: true }));
const { markup } = await import("./fixtures/renderer-components.js");

const { Turn } = await import("../src/desktop/renderer/Turn.jsx");
const { formatStepDuration } = await import("../src/desktop/renderer/turns.js");
const { createDesktopUI, stepLabel, STEPLESS_TOOLS } = await import("../src/desktop/ui.js");

const think = (at) => ({ id: `think-${at}`, role: "THINKING", text: "Comparing the two prices.", at, turnId: "t1" });
const step = (at, fields = {}) => ({ id: `step-${at}`, role: "STEP", label: "Reading · notes.md", status: "done", at, turnId: "t1", duration_ms: 2_400, ...fields });
const answer = (at) => ({ id: `text-${at}`, role: "EDITH", text: "Done.", at, turnId: "t1" });
const running = { id: "t1", startedAt: 0 };
const finished = { id: "t1", startedAt: 0, finishedAt: 9_000, outcome: "Finished" };

test("reasoning gets no rows without Show reasoning: the live status line is the one thinking indicator", () => {
  const entries = [think(0), step(1_000), think(2_000), step(3_000), think(4_000)];
  const live = markup(Turn, { entries, turn: running, phase: "Streaming", phaseSince: 4_000, showReasoning: false });
  assert.doesNotMatch(live, /Thought for|Thinking ·/, "no reasoning rows between the steps");
  assert.equal(live.match(/class="step step-done"/g)?.length, 2);
  assert.match(live, /<div class="live-status"><span class="spinner"[^>]*><\/span><span>Thinking<\/span>/);
  // Shown, each block is a row that opens to its text.
  const shown = markup(Turn, { entries, turn: running, phase: "Streaming", phaseSince: 4_000, showReasoning: true });
  assert.equal(shown.match(/class="work-line thinking"/g)?.length, 3);
  assert.match(shown, /Thought for 1s/);
  // A finished reply that only thought folds to a line with nothing to open.
  const onlyThought = markup(Turn, { entries: [think(0), answer(5_000)], turn: finished, showReasoning: false });
  assert.match(onlyThought, /<p class="work-summary">Thought · 9s<\/p>/);
  assert.doesNotMatch(onlyThought, /aria-expanded/);
});

test("a matching live phase shares the running step and timer, while a hand-off stays visible", () => {
  const entry = step(1_000, { status: "running" });
  const render = (phase, entries = [entry]) => markup(Turn, { entries, turn: running, phase, phaseSince: Date.now() - 2_000 });
  const merged = render(entry.label);
  assert.equal(merged.match(/notes\.md/g)?.length, 1);
  assert.equal(merged.match(/class="spinner"/g)?.length, 1);
  assert.match(merged, /class="step-duration live-time">\d+s/);
  assert.match(merged, /class="step-head" aria-expanded="false"/, "output can still be opened");
  assert.match(render("Paused: you have the browser"), /class="live-status".*Paused: you have the browser/);
  assert.match(render(entry.label, [entry, step(2_000, { status: "running" })]), /Running 2 steps/);
});

test("a step under a second shows no time; from a second it does", () => {
  assert.equal(formatStepDuration(0), "");
  assert.equal(formatStepDuration(12.4), "");
  assert.equal(formatStepDuration(999), "");
  assert.equal(formatStepDuration(undefined), "");
  assert.equal(formatStepDuration(1_000), "1.0s");
  assert.equal(formatStepDuration(2_400), "2.4s");
  const html = markup(Turn, { entries: [step(1_000, { duration_ms: 3 }), step(2_000, { label: "Searching the web · prices" })], turn: running, phase: "Working", phaseSince: 0 });
  assert.doesNotMatch(html, / ms</);
  assert.match(html, /<span class="step-duration"><\/span>/);
  assert.match(html, /<span class="step-duration">2\.4s<\/span>/);
});

test("update_plan gets no step row: the Plan panel shows the plan", () => {
  assert.ok(STEPLESS_TOOLS.has("update_plan"));
  const events = [];
  const ui = createDesktopUI((event) => events.push(event));
  const plan = { name: "update_plan", args: { items: [{ text: "Check", status: "done" }] } };
  ui.toolStarted(plan);
  ui.toolFinished(plan, { action: "plan_updated", steps: 1 });
  const read = { name: "read_file", args: { path: "C:\\Users\\ana\\Downloads\\quarterly report.xlsx" } };
  ui.toolStarted(read);
  ui.toolFinished(read, { content: "x", total_lines: 1 });
  const steps = events.filter((event) => event.type.startsWith("step-"));
  assert.deepEqual(steps.map((event) => event.type), ["step-start", "step-finish"], "only the read is a step");
  assert.ok(!events.some((event) => event.type === "state" && /plan/i.test(event.phase)));
  ui.close?.();
});

test("a file shows by its name in the row; the whole path is in its details", () => {
  const path = "C:\\Users\\ana\\Downloads\\quarterly report.xlsx";
  assert.deepEqual(stepLabel({ name: "read_file", args: { path } }), { label: "Reading · quarterly report.xlsx", target: path });
  assert.deepEqual(stepLabel({ name: "list_files", args: { path: "/home/ana/projects/site/" } }), { label: "Listing files · site", target: "/home/ana/projects/site/" });
  // A short target, a query or a root stays as it is.
  assert.deepEqual(stepLabel({ name: "read_file", args: { path: "notes.md" } }), { label: "Reading · notes.md" });
  assert.deepEqual(stepLabel({ name: "web_search", args: { query: "CRM vendor pricing per seat" } }), { label: "Searching the web · CRM vendor pricing per seat" });
  assert.deepEqual(stepLabel({ name: "list_files", args: { path: "C:\\" } }), { label: "Listing files · C:\\" });
  assert.deepEqual(stepLabel({ name: "update_plan", args: {} }), { label: "Updating plan" });

  const entry = step(1_000, { label: "Reading · quarterly report.xlsx", target: path });
  const html = markup(Turn, { entries: [entry], turn: running, phase: "Working", phaseSince: 0 });
  assert.match(html, /<span class="step-target" title="C:\\Users\\ana\\Downloads\\quarterly report.xlsx">quarterly report.xlsx<\/span>/);
  assert.doesNotMatch(html, /…/, "nothing clipped in the row");
  // The details (opened by a click, which the desktop smoke test makes) name the whole path.
  const source = readFileSync(new URL("../src/desktop/renderer/Turn.jsx", import.meta.url), "utf8");
  assert.ok(source.includes("<dt>Target</dt><dd>{entry.target || target}</dd>"));
});
