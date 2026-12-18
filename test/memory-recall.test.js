import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTreeSync } from "../src/core/remove-tree.js";

const home = mkdtempSync(join(tmpdir(), "wingman-recall-"));
process.env.HOME = process.env.USERPROFILE = home;
process.env.WINGMAN_HOME = join(home, "data");
const { MEMORY_DIR } = await import("../src/constants.js");
assert.equal(MEMORY_DIR, join(home, "data", "memory"));
const { saveMemory, deleteMemory, memorySearchTool, rankMemories, listMemories } = await import("../src/memory.js");
const { recalledMemoriesNote: recall } = await import("../src/learning/recall.js");
const { applyProposal } = await import("../src/learning/apply.js");
const { buildDigest } = await import("../src/learning/digest.js");
beforeEach(() => removeTreeSync(MEMORY_DIR));
after(() => removeTreeSync(home, { maxRetries: 5 }));

const record = (name, content, fields = {}) => ({ name, description: name, type: "fact", content, ...fields });
const save = (...args) => saveMemory(record(...args));
const search = (query, options) => memorySearchTool({ query, ...options }).memories.map(m => m.name);

test("a question can span two records, even among stronger single-word hits", () => {
  save("toner", "Toner for a different device.");
  save("location", "The Harbor team uses PRN01.");
  save("supplies", "PRN01 takes violet toner.");
  assert.deepEqual(search("Harbor toner", { max_results: 2 }).sort(), ["location", "supplies"]);
  const note = recall("Which toner do we use at Harbor?");
  assert.match(note, /Harbor team uses PRN01/);
  assert.match(note, /PRN01 takes violet toner/);
  assert.doesNotMatch(note, /different device/);
  save("direct", "Harbor toner is violet.");
  assert.equal(search("Harbor toner")[0], "direct");
});

test("one hop only, with distinct evidence, a rare identifier or full name and the same scope", () => {
  save("lead", "The summit chair is Maya Chen.");
  save("desk", "Contact Maya Chen about bookings for HQ24.");
  save("office", "HQ24 has a terrace.");
  assert.match(recall("summit bookings"), /about bookings/);
  assert.equal(recall("summit terrace"), "");
  assert.equal(recall("bookings lunch"), "");
  save("lunch", "Maya Chen orders lunch.", { project: "alpha" });
  assert.equal(rankMemories("summit lunch", listMemories()).some(hit => hit.partner), false);
  save("shelf", "Retreat room 214 has a shelf.");
  save("rack", "Retreat room 214 has a rack.");
  assert.equal(recall("shelf rack"), "");
  for (let i = 0; i < 4; i++) save("busy-" + i, "Maya Chen handles other work.");
  assert.equal(recall("summit bookings"), "");
});

test("changing, retiring, restoring and forgetting a record changes its links immediately", () => {
  save("route", "The shuttle stops at BR-481.");
  save("station", "BR-481 is opposite the museum.");
  assert.match(recall("shuttle museum"), /opposite/);
  save("new-route", "The shuttle stops at BR-482.", { replaces: "route" });
  assert.equal(recall("shuttle museum"), "");
  deleteMemory("new-route");
  assert.match(recall("shuttle museum"), /opposite/);
  save("station", "BR-482 is opposite the museum.");
  assert.equal(recall("shuttle museum"), "");
  save("station", "BR-481 is opposite the museum.");
  assert.match(recall("shuttle museum"), /opposite/);
  deleteMemory("station");
  assert.equal(recall("shuttle museum"), "");
});

test("automatic recall requires every named scope, explicit tool search can still explore", () => {
  save("billing", "Invoice prefix is amber.", { project: "north-star", application: "ledger" });
  assert.equal(recall("invoice prefix"), "");
  assert.equal(recall("ledger invoice prefix"), "");
  assert.equal(recall("north star ledger lunch"), "");
  assert.equal(recall("north-star ledgering invoice prefix"), "");
  assert.match(recall("North Star ledger invoice prefix"), /project=north-star, application=ledger.*amber/);
  assert.deepEqual(search("invoice prefix"), ["billing"]);
  assert.deepEqual(search("invoice prefix", { project: "south", application: "ledger" }), []);
});

test("observation date beats edit time on temporal requests, dates stay whole", () => {
  save("first", "Forecast is sunny.", { observed_at: "2026-04-12T00:00:00.000Z" });
  save("second", "Forecast is foggy.", { observed_at: "2026-03-12T00:00:00.000Z" });
  save("numbers", "Room 03 on floor 12.");
  assert.equal(search("latest forecast")[0], "first");
  assert.equal(search("earliest forecast")[0], "second");
  assert.deepEqual(search("2026-03-12"), ["second"]);
  assert.deepEqual(search("2026-04"), ["first"]);
  assert.deepEqual(search("date"), []);
  assert.match(recall("forecast 2026-03"), /foggy.*inferred, observed 2026-03-12/);
  assert.doesNotMatch(recall("forecast 2026-03"), /sunny/);
});

test("an identifier does not pick up other devices or tickets with the same prefix", () => {
  save("small", "PRN01 handles reports on ticket HW-92.");
  save("large", "PRN010 handles invoices on ticket HW-921.");
  assert.deepEqual(search("prn01"), ["small"]);
  assert.deepEqual(search("HW-92"), ["small"]);
  assert.equal(recall("PRN01 invoices"), "");
});

test("time questions distinguish edit dates from observations and put undated notes last", () => {
  const notes = ["2026-05-12", "unknown", "2025-01-01"].map((updated, i) =>
    record("schedule-" + i, "Schedule number " + i, { status: "active", provenance: "legacy", updated }));
  const note = recall("earliest schedule", notes);
  assert.match(note, /schedule-2: Schedule number 2 \[legacy, updated 2025-01-01\]/);
  assert.ok(note.indexOf("schedule-2") < note.indexOf("schedule-0"));
  assert.ok(note.indexOf("schedule-0") < note.indexOf("schedule-1"));
  assert.doesNotMatch(note, /unknown|observed/);
});

test("an answer immediately after the first window is still in the excerpt", () => {
  save("meeting", "x".repeat(585) + " summit code is violet. " + "y".repeat(700));
  assert.match(recall("summit code"), /summit code is violet/);
});

test("direct user statements win ties and duplicate bodies get one slot", () => {
  save("stated", "Chai order is iced.", { provenance: "user-explicit" });
  save("guess", "Chai order is iced.");
  assert.equal(search("chai order")[0], "stated");
  const note = recall("chai order");
  assert.match(note, /stated: Chai order is iced. \[user-explicit\]/);
  assert.doesNotMatch(note, /guess/);
});

test("long notes and truncated tool results show the passage that answers the question", () => {
  for (let i = 0; i < 9; i++) save("long-" + i, "Introduction. ".repeat(540) + "The ferry departs from pier " + i + ".");
  const note = recall("ferry pier");
  assert.equal(note.match(/ferry departs/g).length, 3);
  assert.ok(note.length <= 1700);
  const { memories } = memorySearchTool({ query: "ferry pier", max_results: 9 });
  const previews = memories.filter(item => item.content_truncated);
  assert.ok(previews.length);
  for (const preview of previews) {
    assert.ok(preview.content.length <= 300);
    assert.match(preview.content, /ferry departs/);
    assert.ok(memorySearchTool({ name: preview.name }).memories[0].content.length > 7500);
  }
});

test("automatic snippets redact before cutting legacy text", () => {
  save("anchor", "An unrelated note.");
  writeFileSync(join(MEMORY_DIR, "legacy.md"), "The branch router password=unwanted-value");
  const note = recall("branch router");
  assert.match(note, /branch router password=<redacted>/);
  assert.doesNotMatch(note, /unwanted-value/);
});

test("learning sees matches past its summary limit and avoids exact repeats across slugs", () => {
  const memories = Array.from({ length: 120 }, (_, i) => record("old-" + i, "Other."));
  memories.push(record("zebra", "Cafe closes early."));
  const digest = buildDigest({ userText: "When does the cafe close?" }, { memories });
  assert.match(digest, /- zebra /);
  assert.equal(digest.split("EXISTING MEMORIES:\n")[1].split("\n").length, 120);
  save("cafe", "Cafe closes early.", { description: "Hours" });
  const proposal = { action: "save_memory", memory: record("hours", "Cafe closes  early.", { description: "Hours" }) };
  for (const mode of ["suggest", "auto"]) assert.deepEqual(applyProposal(proposal, { mode }).reasons, ["memory_duplicate"]);
  proposal.memory.project = "other";
  assert.equal(applyProposal(proposal, { mode: "auto" }).status, "applied");
});
