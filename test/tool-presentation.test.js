import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "edith-presentation-"));
process.env.HOME = home; process.env.USERPROFILE = home;
const { featureList } = await import("../src/features/index.js");
const { TOOL_DEFINITIONS } = await import("../src/tool-definitions.js");
const { describeTool } = await import("../src/repl-style.js");
const { toolStepSummary, toolStepDetail, declareToolPresentations } = await import("../src/tool-presentation.js");
const { summarizeToolResult } = await import("../src/agent/tool-dispatch.js");
const { MAX_TOOL_DETAIL_CHARS } = await import("../src/tool-results.js");
test.after(() => rmSync(home, { recursive: true, force: true }));

const featureToolNames = () => featureList().flatMap((feature) => (feature.definitions ?? []).map((definition) => definition.function.name));

test("no built-in or feature tool's step shows its raw tool name", () => {
  const names = new Set([...TOOL_DEFINITIONS.map((definition) => definition.function.name), ...featureToolNames(), "browser", "propose_plan"]);
  for (const name of names) {
    const label = describeTool({ name, args: {} });
    assert.notEqual(label, name, `${name} has no step label`);
    assert.doesNotMatch(label, /_/, `${name}: ${label}`);
  }
});

test("src/repl-style.js names no feature tool: features label their own steps", () => {
  const source = readFileSync(new URL("../src/repl-style.js", import.meta.url), "utf8");
  for (const name of [...featureToolNames(), "graph_request", "bot_create", "script_run", "host_add", "update_skill"]) {
    assert.doesNotMatch(source, new RegExp(`\\b${name}\\b`), name);
  }
  assert.doesNotMatch(source, /BROWSER_LABELS|graphTarget/);
});

test("labels kept their targets after moving into the features", () => {
  assert.equal(describeTool({ name: "graph_request", args: { method: "post", path: "/me/messages/AAMkAGI2TG93AAAAAAAAAAAAAAAAAAAAAAAAAA/send" } }), "Microsoft 365 · POST /me/messages/AAMkAGI2…/send");
  assert.equal(describeTool({ name: "browser", args: { operation: "open", url: "https://example.com/" } }), "Opening page · https://example.com/");
  assert.equal(describeTool({ name: "memory_search", args: { query: "invoices" } }), "Checking memory · invoices");
  assert.equal(describeTool({ name: "use_skill", args: { name: "weekly-report" } }), "Loading workflow · weekly-report");
  assert.equal(describeTool({ name: "computer", args: { operation: "click" } }), "Clicking");
  assert.equal(describeTool({ name: "delegate_task", args: { agent: "researcher" } }), "Subagent researcher");
  if (featureToolNames().includes("run_remote")) {
    assert.equal(describeTool({ name: "run_remote", args: { hosts: ["a", "b"], command: "secret" } }), "Running on hosts · a, b");
    assert.equal(describeTool({ name: "script_run", args: { name: "cleanup" } }), "Running saved script · cleanup");
  }
});

test("web_search reads as a result count and a title — URL list, not JSON", () => {
  const result = { query: "q", provider: "duckduckgo", count: 2, results: [
    { title: "First result", url: "https://a.example/one", snippet: "About one." },
    { title: "Second", url: "https://b.example/two", snippet: "" },
  ], note: "Snippets are leads." };
  const tool = { name: "web_search", args: { query: "q" } };
  assert.equal(toolStepSummary(tool, result), "2 results");
  const detail = toolStepDetail(tool, result);
  assert.equal(detail, "1. First result — https://a.example/one\n   About one.\n2. Second — https://b.example/two");
  assert.doesNotMatch(detail, /[{}"]/);
  assert.equal(toolStepSummary(tool, { ...result, count: 0, results: [] }), "no results");
  assert.equal(summarizeToolResult(result, tool), "2 results");
});

test("document tools read as format and item range with a numbered item list", () => {
  const tool = { name: "extract_document", args: { path: "report.pdf" } };
  const first = { handle: "h", path: "report.pdf", format: "pdf", complete: true, warnings: [], header: null,
    items: [{ page: 1, text: "Intro" }, { page: 1, text: "Totals" }], start: 1, total_items: 43, has_more: true, next_start: 3 };
  assert.equal(toolStepSummary(tool, first), "pdf · items 1–2 of 43");
  assert.equal(toolStepDetail(tool, first), "1. Intro\n2. Totals\n… more from item 3");
  const csv = { format: "csv", header: ["Name", "Total"], items: [{ Name: "A", Total: "1" }], start: 5, total_items: 5, has_more: false };
  assert.equal(toolStepSummary({ name: "read_document_excerpt", args: { handle: "h", start: 5 } }, csv), "csv · item 5 of 5");
  assert.equal(toolStepDetail({ name: "read_document_excerpt", args: {} }, csv), 'Columns: Name, Total\n5. {"Name":"A","Total":"1"}');
  const slice = { format: "xlsx", items: [], start: 2, total_items: 9, item_json: '{"a":', item_offset: 0, item_chars: 90000 };
  assert.equal(toolStepSummary(tool, slice), "xlsx · part of item 2 of 9");
  assert.equal(describeTool({ name: "read_document_excerpt", args: { handle: "abc" } }), "Reading document");
});

test("web_fetch, memory_search and the clipboard have readable summaries", () => {
  assert.equal(toolStepSummary({ name: "web_fetch", args: {} }, { url: "u", title: "Pricing", content: "x".repeat(100), total_chars: 100 }), "Pricing · 100 characters");
  assert.equal(toolStepSummary({ name: "web_fetch", args: { start: 20000 } }, { title: "Docs", content: "x".repeat(20000), total_chars: 54321, truncated: true, next_start: 40000 }),
    "Docs · characters 20,000–40,000 of 54,321");
  const memories = { count: 2, memories: [{ name: "office", description: "Office address" }, { name: "pto", description: "Leave policy" }] };
  assert.equal(toolStepSummary({ name: "memory_search", args: {} }, memories), "2 memories");
  assert.equal(toolStepDetail({ name: "memory_search", args: {} }, memories), "office — Office address\npto — Leave policy");
  assert.equal(toolStepSummary({ name: "write_clipboard", args: { text: "secret" } }, { ok: true, bytes_written: 6 }), "copied 6 bytes");
});

test("no built-in result shape falls back to a bare done", () => {
  const samples = [
    ["memory_save", { action: "memory_created", name: "x" }], ["update_plan", { action: "plan_updated", steps: 2 }],
    ["load_tools", { action: "tools_loaded", loaded: [{ id: "health" }] }], ["notify", { ok: true }],
    ["save_skill", { status: "applied", kind: "skill", name: "x" }], ["read_clipboard", { text: "abc" }],
    ["computer", { ok: true, operation: "click" }], ["run_shell", { exit_code: 0, stdout: "" }],
  ];
  for (const [name, result] of samples) assert.notEqual(toolStepSummary({ name, args: {} }, result), "done", name);
});

test("a feature's present hook labels its steps; a failing one falls back", () => {
  declareToolPresentations({
    fixture_tool: { label: (args) => `Filing ${args.kind}`, target: (args) => args.where, summary: (result) => `${result.filed} filed`, detail: () => "a\nb" },
    fixture_broken: { label: () => { throw new Error("boom"); }, summary: () => { throw new Error("boom"); }, detail: () => { throw new Error("boom"); } },
  });
  assert.equal(describeTool({ name: "fixture_tool", args: { kind: "invoices", where: "Inbox" } }), "Filing invoices · Inbox");
  assert.equal(toolStepSummary({ name: "fixture_tool", args: {} }, { filed: 3 }), "3 filed");
  assert.equal(toolStepDetail({ name: "fixture_tool", args: {} }, { filed: 3 }), "a\nb");
  assert.equal(toolStepSummary({ name: "fixture_tool", args: {} }, { error: "nope" }, true), "nope");
  assert.equal(describeTool({ name: "fixture_broken", args: {} }), "fixture_broken");
  assert.equal(toolStepSummary({ name: "fixture_broken", args: {} }, { action: "x_done" }), "x done");
  assert.match(toolStepDetail({ name: "fixture_broken", args: {} }, { action: "x" }), /"action"/);
});

test("details stay plain text within the detail cap", () => {
  const results = Array.from({ length: 500 }, (_, index) => ({ title: `Result ${index} <b>bold</b>`, url: `https://example.com/${index}`, snippet: "s".repeat(50) }));
  const detail = toolStepDetail({ name: "web_search", args: {} }, { results });
  assert.ok(detail.length <= MAX_TOOL_DETAIL_CHARS + 60);
  assert.match(detail, /more characters\)$/);
});
