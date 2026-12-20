import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { removeTreeSync } from "../src/core/remove-tree.js";

const home = mkdtempSync(join(tmpdir(), "orion-recall-"));
process.env.HOME = process.env.USERPROFILE = home;
process.env.ORION_HOME = join(home, "data");
const { MEMORY_DIR } = await import("../src/constants.js");
assert.equal(MEMORY_DIR, join(home, "data", "memory"));
const { saveMemory, deleteMemory, memorySearchTool, rankMemories, listMemories, relatedMemories, memoryRevision } = await import("../src/memory.js");
const { embed, similarity, loadEmbeddings } = await import("../src/memory-embedding.js");
const { recallTerms } = await import("../src/memory-recall.js");
const { recalledMemoriesNote: recall } = await import("../src/learning/memory-note.js");
const { applyProposal } = await import("../src/learning/apply.js");
const { buildDigest } = await import("../src/learning/digest.js");
beforeEach(() => removeTreeSync(MEMORY_DIR));
after(() => removeTreeSync(home, { maxRetries: 5 }));

const record = (name, content, fields = {}) => ({ name, description: name, type: "fact", content, ...fields });
const save = (...args) => saveMemory(record(...args));
const search = (query, options) => memorySearchTool({ query, ...options }).memories.map(m => m.name);

test("the pinned neural model normalizes embeddings, handles accents and rejects damaged weights", () => {
  assert.throws(() => loadEmbeddings(Buffer.alloc(20)), /Invalid memory embedding model/);
  assert.equal(embed("..."), null);
  assert.deepEqual(embed("CAFÉ"), embed("cafe"));
  const car = embed("automobile");
  assert.equal(car.length, 256);
  assert.ok(Math.abs(similarity(car, car) - 1) < 1e-6);
  assert.ok(similarity(car, embed("car")) > 0.7);
  assert.ok(similarity(car, embed("cinnamon")) < 0.3);
});

test("missing weights disable embeddings without throwing on startup or search", async () => {
  const copy = join(home, "memory-embedding.mjs");
  copyFileSync(new URL("../src/memory-embedding.js", import.meta.url), copy);
  const missing = await import(pathToFileURL(copy));
  assert.equal(await missing.prepareEmbeddingModel(), false);
  assert.equal(missing.embed("automobile"), null);
  const direct = join(home, "direct-embedding.mjs");
  copyFileSync(new URL("../src/memory-embedding.js", import.meta.url), direct);
  assert.equal((await import(pathToFileURL(direct))).embed("automobile"), null);
});

test("real local embeddings find natural questions with no shared search terms", async () => {
  const cases = [
    ["When is the garbage collected?", "Trash pickup", "Waste removal happens every Wednesday."],
    ["Where can I buy medicine?", "Pharmacy", "Prescriptions are filled at the neighborhood drugstore."],
    ["My laptop is broken", "Computer repair", "Call the IT help desk for hardware failures."],
    ["What's my usual morning beverage?", "Coffee order", "I drink a double espresso before breakfast."],
    ["Where is the nearest hospital?", "Medical emergency", "The closest clinic is on Elm Avenue."],
  ];
  cases.forEach(([, description, body], i) => save("entry-" + i, body, { description }));
  for (const [i, [query, description, body]] of cases.entries()) {
    const indexed = recallTerms("entry-" + i + " " + description + " " + body);
    assert.ok(!recallTerms(query).some(word => indexed.includes(word)), "no keyword shortcut");
    const result = await memorySearchTool({ query, max_results: 1 }, { signal: new AbortController().signal });
    assert.equal(result.memories[0]?.name, "entry-" + i, query);
    assert.equal(result.memories[0].match, "semantic");
    assert.ok(recall(query).includes(body), query);
    assert.doesNotMatch(JSON.stringify(result), /"vector"|"score"|"path"|"focus"/);
  }
  for (const query of ["train timetable", "summer sports", "weather forecast", "briefly summarize this"]) {
    assert.equal(recall(query), "", query);
  }
});

test("a shared term alone cannot promote the wrong topic, but a related second term can", () => {
  save("policy", "Car insurance costs forty dollars.");
  save("garage", "Sam is my car mechanic.", { description: "Vehicle maintenance" });
  assert.match(recall("car repair"), /Sam is my car mechanic/);
  assert.doesNotMatch(recall("car repair"), /insurance/);
  assert.equal(memorySearchTool({ query: "car repair" }).memories[0].match, "hybrid");
  save("manual", "Car repair manual on shelf two.");
  assert.equal(search("car repair")[0], "manual");
  assert.equal(recall("car repair HW-92").includes("Sam"), false);
});

test("the Memory page also requires evidence beyond a single shared word", async () => {
  save("river", "I love sitting on the river bank.");
  save("living-room", "The coffee table is made of wood.");
  assert.deepEqual(await relatedMemories("bank account"), []);
  assert.deepEqual(await relatedMemories("coffee order"), []);
  save("exact", "Garbage collected on Mondays.");
  save("weekly", "Waste removal happens every Wednesday.", { description: "Trash pickup" });
  const hits = await relatedMemories("garbage collected");
  assert.ok(hits.some(hit => hit.name === "weekly"), "a literal hit in another filter cannot suppress alternatives");
});

test("semantic evidence stays inside scopes and follows replacements and edits", async () => {
  const query = "When is the garbage collected?";
  const content = "Trash pickup is on Wednesdays.";
  save("weekly", content, { project: "north" });
  assert.equal(recall(query), "");
  assert.deepEqual(search(query, { project: "south" }), []);
  assert.deepEqual(search(query, { project: "north" }), ["weekly"]);
  const [memory] = listMemories();
  assert.deepEqual(await relatedMemories(query), [{ name: "weekly", revision: memoryRevision(memory) }]);
  save("current", "The team meets on Fridays.", { project: "north", replaces: "weekly" });
  assert.deepEqual(await relatedMemories(query), []);
  assert.deepEqual(search(query), []);
  assert.equal(memorySearchTool({ name: "weekly" }).memories[0].content, content);
  deleteMemory("current");
  assert.deepEqual(search(query), ["weekly"]);
  save("weekly", "The office is blue.");
  assert.deepEqual(search(query), []);
  deleteMemory("weekly");
  assert.deepEqual(await relatedMemories(query), []);
  await assert.rejects(relatedMemories(" "), /Invalid memory query/);
  await assert.rejects(relatedMemories("w".repeat(513)), /Invalid memory query/);
});

test("a named project and application permit a paraphrase but provide no topic evidence", () => {
  save("weekly", "Waste removal happens every Wednesday.", {
    project: "north-star", application: "portal", description: "Trash pickup",
  });
  assert.equal(recall("When is the garbage collected in North Star?"), "");
  assert.equal(recall("North Star portal summer sports"), "");
  assert.match(recall("North Star portal, when is the garbage collected?"), /Wednesday.*similar meaning/);
});

test("a semantic excerpt can come from the last paragraph of a long memory", () => {
  const answer = "The pharmacy on Oak Street sells prescription drugs.";
  // An uneven number of lines would mix the answer with three filler
  // lines if the final paragraph were simply packed into the last chunk.
  save("directory", "Stationery and office equipment.\n".repeat(199) + answer);
  const query = "Where can I buy medicine?";
  const note = recall(query);
  assert.ok(note.includes(answer));
  assert.match(note, /similar meaning/);
  assert.ok(note.length < 800);
  // Six stronger word matches fill the tool budget. A shortened semantic
  // hit must still show the answer, even with no query words to center on.
  for (let i = 0; i < 6; i++) save("literal-" + i, "How to buy medicine. ".repeat(370));
  const { memories } = memorySearchTool({ query: "Where can I buy medicine locally?" });
  const preview = memories.at(-1);
  assert.equal(preview.name, "directory");
  assert.equal(preview.match, "semantic");
  assert.equal(preview.content_truncated, true);
  assert.ok(preview.content.includes(answer));
  assert.ok(preview.content.length <= 300);
});

test("near-tied semantic alternatives are searchable without volunteering either one", () => {
  save("east", "Trash pickup is on Wednesdays.");
  save("west", "Trash pickup is on Tuesdays.");
  const query = "When is the garbage collected?";
  assert.deepEqual(search(query).sort(), ["east", "west"]);
  assert.equal(recall(query), "");
});

test("a stopped agent search cannot return stale memory results", async () => {
  save("car", "Automobile.");
  await assert.rejects(memorySearchTool({ query: "vehicle" }, { signal: AbortSignal.abort() }), { name: "AbortError" });
  const controller = new AbortController();
  const pending = memorySearchTool({ query: "vehicle" }, { signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
});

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
