// The context engine's budget and working set: the request budget follows the
// model's context window (configured, reported by the endpoint, or a
// conservative assumption), and a long task sends its older results
// shortened, in steps that keep the request prefix stable.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { agentFixture, baseConfig } from "./helpers/fixture-home.js";
import { approvingUi } from "./helpers/agent-ui.js";

const { workspace } = agentFixture("context");
const { CONFIG_PATH, CONFIG_DIR, DEFAULT_MAX_CONTEXT_CHARS, MIN_CONTEXT_CHARS } = await import("../src/constants.js");
const { createAgent } = await import("../src/agent.js");
const { finishReply } = await import("../src/api.js");
const { final } = await import("./helpers/model-replies.js");
const { workingSetBoundary, fitRequestHistory, compactHistory, measureRequest, IMAGE_ALLOWANCE_CHARS } = await import("../src/context.js");
const { modelContextWindow, contextWindowsFromListing, windowBudgetChars, resolveContextBudget, createWindowDetector, cloudProviderWindow, UNKNOWN_WINDOW_TOKENS } =
  await import("../src/context-window.js");
mkdirSync(CONFIG_DIR, { recursive: true });
beforeEach(() => writeFileSync(CONFIG_PATH, baseConfig));

function mockUi() {
  return approvingUi({ also: ["beginRun", "endRun"] });
}
const calls = (name, args) => finishReply({ role: "assistant", content: null, tool_calls: [{ id: `id-${Math.random().toString(16).slice(2)}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] }, "tool_calls");
const activities = (ui) => ui.events.filter((event) => event[0] === "activity").map((event) => String(event[1]));

test("listing entries report windows from the fields providers use, preferring the runtime setting", () => {
  assert.equal(modelContextWindow({ id: "a", context_length: 131_072 }), 131_072);
  assert.equal(modelContextWindow({ id: "b", max_model_len: 32_768 }), 32_768);
  assert.equal(modelContextWindow({ id: "c", top_provider: { context_length: 200_000 } }), 200_000);
  assert.equal(modelContextWindow({ id: "d", info: { params: { num_ctx: 8192 } }, context_length: 131_072 }), 8192, "Open WebUI's num_ctx is what the server uses");
  assert.equal(modelContextWindow({ id: "e", info: { params: { num_ctx: "16384" } } }), 16_384);
  assert.equal(modelContextWindow({ id: "f", context_length: 12 }), null, "implausible values are ignored");
  assert.equal(modelContextWindow({ id: "g" }), null);
  const windows = contextWindowsFromListing([{ id: "x", context_length: 64_000 }, { id: "y" }, null]);
  assert.deepEqual([...windows], [["x", 64_000]]);
});

test("the budget leaves room for the reply and never assumes more than four characters per token", () => {
  assert.equal(windowBudgetChars(32_000), Math.floor((32_000 - 4_800) * 3.5));
  assert.equal(windowBudgetChars(32_000, { charsPerToken: 7 }), (32_000 - 4_800) * 4, "an inflated measured ratio is capped");
  assert.equal(windowBudgetChars(32_000, { charsPerToken: 3 }), (32_000 - 4_800) * 3);
  assert.equal(windowBudgetChars(1_000_000), Math.floor((1_000_000 - 16_000) * 3.5), "the reply reserve is capped");
  assert.equal(windowBudgetChars(32_000, { maxTokens: 2_000 }), Math.floor(30_000 * 3.5), "MAX_TOKENS is the reply reserve when set");
  assert.equal(windowBudgetChars(4_000), MIN_CONTEXT_CHARS);
});

test("CONTEXT_TOKENS, then an explicit MAX_CONTEXT_CHARS, then the detected window, then the assumed one", () => {
  const base = { maxContextChars: DEFAULT_MAX_CONTEXT_CHARS, maxContextCharsExplicit: false, contextTokens: null, maxTokens: null };
  assert.equal(resolveContextBudget({ ...base, contextTokens: 100_000 }, { detected: { tokens: 8_000, source: "detected" } }).source, "CONTEXT_TOKENS");
  assert.deepEqual(resolveContextBudget({ ...base, maxContextChars: 250_000, maxContextCharsExplicit: true }, { detected: { tokens: 8_000, source: "detected" } }),
    { chars: 250_000, tokens: null, source: "MAX_CONTEXT_CHARS" });
  assert.equal(resolveContextBudget(base, { detected: { tokens: 128_000, source: "detected" } }).tokens, 128_000);
  assert.equal(resolveContextBudget(base).source, "unknown");
  assert.equal(resolveContextBudget(base).tokens, UNKNOWN_WINDOW_TOKENS);
  assert.equal(resolveContextBudget(base, { runtime: "codex" }).chars, DEFAULT_MAX_CONTEXT_CHARS, "local runtimes keep the old default");
});

test("the detector caches listings, uses the smallest window of balanced routes and retries a failed listing later", async () => {
  let clock = 0;
  const listed = [];
  const listings = { "https://a": [{ id: "m", context_length: 64_000 }], "https://b": [{ id: "vendor/m", context_length: 32_000 }] };
  let down = true;
  const detector = createWindowDetector({ now: () => clock, list: async (url) => {
    listed.push(url);
    if (url === "https://b" && down) throw new Error("listing down");
    return listings[url];
  } });
  const routes = [{ apiUrl: "https://a", model: "m" }, { apiUrl: "https://b", model: "m" }];
  assert.equal(await detector.refresh(routes), false);
  assert.equal(detector.known(routes), null, "one route is unknown");
  assert.deepEqual(detector.known([routes[0]]), { tokens: 64_000, source: "detected" });
  await detector.refresh(routes);
  assert.deepEqual(listed, ["https://a", "https://b"], "nothing is listed again while fresh");
  down = false;
  clock += 5 * 60_000;
  assert.equal(await detector.refresh(routes), true);
  assert.deepEqual(detector.known(routes), { tokens: 32_000, source: "detected" }, "matched by model name without its vendor prefix");
  assert.deepEqual(detector.known([{ apiUrl: "https://api.openai.com/v1", model: "gpt-x" }]), { tokens: 128_000, source: "provider" },
    "a vendor's own API that lists no window gets the cloud assumption");
  assert.equal(cloudProviderWindow("http://localhost:11434/v1"), null);
  const controller = new AbortController();
  controller.abort(new DOMException("stop", "AbortError"));
  clock += 60 * 60_000;
  await assert.rejects(createWindowDetector({ list: async () => { throw new Error("aborted"); } }).refresh(routes, controller.signal), /stop/);
});

test("the working-set boundary keeps the latest rounds whole and moves only every few rounds", () => {
  const task = (rounds) => [{ role: "user", content: "go" }, ...Array.from({ length: rounds }, (_, index) => [
    { role: "assistant", content: null, tool_calls: [{ id: `c${index}` }] }, { role: "tool", tool_call_id: `c${index}`, content: "r" }]).flat()];
  assert.equal(workingSetBoundary(task(7), 0), -1);
  const at8 = workingSetBoundary(task(8), 0);
  assert.equal(at8, 1 + 4 * 2, "rounds 1-4 are outside the working set");
  assert.equal(workingSetBoundary(task(11), 0), at8, "the boundary holds for four rounds");
  assert.equal(workingSetBoundary(task(12), 0), 1 + 8 * 2);
  assert.equal(workingSetBoundary(task(12), 1 + 8 * 2), -1, "counted from the task's start");
});

test("a long task sends its older results shortened with a stable prefix, and the saved history stays whole", async () => {
  // Longer than the working set keeps of an earlier result, shorter than a
  // request carries of one (#793).
  for (let index = 1; index <= 11; index++) writeFileSync(join(workspace, `page${index}.txt`), `START${index} ${"x".repeat(9_000)} END${index}`);
  const sent = [];
  const api = async (messages) => {
    sent.push(messages);
    return sent.length <= 11 ? calls("read_file", { path: `page${sent.length}.txt` }) : final("Read them all.");
  };
  writeFileSync(CONFIG_PATH, `${baseConfig}MAX_CONTEXT_CHARS=1000000\n`);
  const agent = createAgent(mockUi(), { executeLlmCall: api, loadCustomTools: async () => [] });
  await agent.start();
  await agent.submit("Read page1.txt to page11.txt one at a time");
  const results = (messages) => messages.filter((message) => message.role === "tool").map((message) => message.content);
  // Request 9 follows eight rounds: rounds 1-4 go shortened, 5-8 whole.
  const ninth = results(sent[8]);
  assert.equal(ninth.length, 8);
  for (const content of ninth.slice(0, 4)) assert.match(content, /omitted to save tokens/);
  for (const content of ninth.slice(4)) assert.doesNotMatch(content, /omitted to save tokens/);
  assert.ok(results(sent[7]).every((content) => !/omitted to save tokens/.test(content)), "seven rounds are all whole");
  // Requests 9-12 share the same shortened prefix.
  assert.deepEqual(results(sent[11]).slice(0, 8), ninth);
  assert.match(JSON.stringify(agent.conversation), /START1 x{9000} END1/, "the saved history is unchanged");
  agent.quit();
});

test("the request budget follows the endpoint's reported window and is noted in Activity", async () => {
  const sent = [];
  const windows = { known: () => ({ tokens: 50_000, source: "detected" }), refresh: async () => false };
  const ui = mockUi();
  const agent = createAgent(ui, { executeLlmCall: async (messages) => { sent.push(messages); return final("ok"); }, loadCustomTools: async () => [], contextWindows: windows });
  await agent.start();
  await agent.submit("hello");
  assert.ok(activities(ui).some((line) => /Context window 50,000 tokens for fixture \(reported by the endpoint\)/.test(line)), activities(ui).join("\n"));
  agent.quit();

  const other = mockUi();
  const fallback = createAgent(other, { executeLlmCall: async () => final("ok"), loadCustomTools: async () => [] });
  await fallback.start();
  await fallback.submit("hello");
  assert.ok(activities(other).some((line) => /Context window unknown for fixture; assuming 32,000 tokens/.test(line)));
  fallback.quit();
});

test("a task too large for an assumed window says which window was assumed", async () => {
  // One batch of large reads: the latest batch is never shortened, so it
  // cannot fit the assumed window. Each is sent as one page of at most
  // SENT_RESULT_CHARS (#793).
  for (let index = 1; index <= 12; index++) writeFileSync(join(workspace, `huge${index}.txt`), "y\n".repeat(25_000));
  let request = 0;
  const batch = () => finishReply({ role: "assistant", content: null, tool_calls: Array.from({ length: 12 }, (_, at) => at + 1).map((index) => ({ id: `huge-${index}`, type: "function",
    function: { name: "read_file", arguments: JSON.stringify({ path: `huge${index}.txt`, max_lines: 25_000 }) } })) }, "tool_calls");
  const api = async () => (++request === 1 ? batch() : final("done"));
  const ui = mockUi();
  const agent = createAgent(ui, { executeLlmCall: api, loadCustomTools: async () => [] });
  await agent.start();
  await agent.submit("Read the huge files");
  const errors = ui.events.filter((event) => event[0] === "message" && event[1] === "ERROR").map((event) => String(event[2]));
  assert.ok(errors.some((text) => /Context window unknown for fixture; assuming 32,000 tokens/.test(text)), errors.join("\n"));
  agent.quit();
});

test("a memory saved mid-conversation leaves the request prefix unchanged and is listed at the end", async () => {
  const { saveMemory } = await import("../src/memory.js");
  saveMemory({ name: "home-city", description: "Lives in Portland", type: "user", content: "Portland, Oregon." });
  const sent = [];
  let request = 0;
  const api = async (messages) => {
    sent.push(messages);
    request++;
    if (request === 1) return calls("memory_save", { name: "likes-tea", description: "Prefers green tea", type: "preference", content: "Green tea." });
    return final("ok");
  };
  const agent = createAgent(mockUi(), { executeLlmCall: api, loadCustomTools: async () => [] });
  await agent.start();
  await agent.submit("Remember that I like green tea");
  await agent.submit("Thanks");
  const text = (message) => (Array.isArray(message.content) ? message.content.map((part) => part.text ?? "").join("") : message.content);
  const prefix = (messages) => text(messages[0]).split("[User message")[0];
  assert.match(prefix(sent[0]), /home-city/);
  assert.equal(prefix(sent[1]), prefix(sent[0]), "the saved memory does not change the cached prefix");
  assert.equal(prefix(sent[2]), prefix(sent[0]), "nor on the next turn");
  assert.doesNotMatch(prefix(sent[2]), /likes-tea/);
  assert.match(text(sent[2].at(-1)), /MEMORY CHANGES SINCE[\s\S]*likes-tea \(preference\): Prefers green tea \[new\]/);
  await agent.submit("/new");
  await agent.submit("Hello again");
  assert.match(prefix(sent.at(-1)), /likes-tea/, "a new conversation takes a fresh memory list");
  assert.doesNotMatch(text(sent.at(-1).at(-1)), /MEMORY CHANGES/);
  agent.quit();
});

test("an edited, deleted or hand-changed memory stops being sent in the request prefix on the next request", async () => {
  const { saveMemory, deleteMemory } = await import("../src/memory.js");
  const { botKnowledge } = await import("../src/bot-knowledge.js");
  saveMemory({ name: "coffee-order", description: "Orders a flat white", type: "preference", content: "Flat white." });
  saveMemory({ name: "gym-day", description: "Goes to the gym on Mondays", type: "fact", content: "Mondays." });
  saveMemory({ name: "desk-plant", description: "Keeps a fern on the desk", type: "fact", content: "A fern." });
  const sent = [];
  const replies = [
    () => calls("memory_save", { name: "coffee-order", description: "Orders an oat latte", type: "preference", content: "Oat latte." }),
    () => calls("memory_delete", { name: "gym-day" }),
    () => calls("memory_save", { name: "new-hobby", description: "Learning the cello", type: "fact", content: "Cello." }),
  ];
  const api = async (messages) => {
    sent.push(messages);
    return (replies.shift() ?? (() => final("ok")))();
  };
  const agent = createAgent(mockUi(), { executeLlmCall: api, loadCustomTools: async () => [] });
  await agent.start();
  await agent.submit("Update my memories");
  const text = (message) => (Array.isArray(message.content) ? message.content.map((part) => part.text ?? "").join("") : message.content);
  const prefix = (messages) => text(messages[0]).split("[User message")[0];
  assert.match(prefix(sent[0]), /coffee-order \(preference\): Orders a flat white/);
  assert.match(prefix(sent[0]), /gym-day/);
  assert.doesNotMatch(prefix(sent[1]), /flat white/, "the edited entry is not sent again");
  assert.match(prefix(sent[1]), /coffee-order \(preference\): Orders an oat latte/);
  assert.doesNotMatch(prefix(sent[2]), /gym-day/, "nor the deleted one");
  assert.equal(prefix(sent[3]), prefix(sent[2]), "an added memory leaves the prefix as it was");
  assert.match(text(sent[3].at(-1)), /MEMORY CHANGES SINCE[\s\S]*new-hobby \(fact\): Learning the cello \[new\]/);
  // Changed by hand between turns, with its `updated` header left alone.
  const path = join(botKnowledge().memory, "desk-plant.md");
  writeFileSync(path, readFileSync(path, "utf8").replace("Keeps a fern on the desk", "Keeps a cactus on the windowsill"));
  await agent.submit("Thanks");
  assert.doesNotMatch(prefix(sent.at(-1)), /fern/);
  assert.match(prefix(sent.at(-1)), /desk-plant \(fact\): Keeps a cactus on the windowsill/);
  agent.quit();
  for (const name of ["coffee-order", "desk-plant", "new-hobby"]) deleteMemory(name);
});

test("semantic recall reaches the agent and its search tool without exposing vectors", async () => {
  const { saveMemory, deleteMemory } = await import("../src/memory.js");
  saveMemory({ name: "weekly", description: "Trash pickup", content: "Waste removal happens every Wednesday." });
  const query = "When is the garbage collected?";
  const sent = [];
  const api = async messages => {
    sent.push(messages);
    if (sent.length === 1) return calls("memory_search", { query });
    return final("Wednesday.");
  };
  const agent = createAgent(mockUi(), { executeLlmCall: api, loadCustomTools: async () => [] });
  await agent.start();
  try {
    await agent.submit(query);
    assert.match(JSON.stringify(sent[0].at(-1)), /Waste removal happens every Wednesday.*similar meaning/);
    assert.doesNotMatch(JSON.stringify(sent[0][0]), /Waste removal/);
    const tool = sent[1].find(message => message.role === "tool");
    assert.match(tool.content, /semantic/);
    assert.doesNotMatch(tool.content, /vector|embedding|safetensors|\.bin/);
  } finally {
    await agent.quit();
    deleteMemory("weekly");
  }
});

test("a linked excerpt disappears in the next tool round after forgetting either end", async () => {
  const { saveMemory, deleteMemory } = await import("../src/memory.js");
  saveMemory({ name: "office", description: "Assigned device", content: "Harbor uses PRN01." });
  saveMemory({ name: "stock", description: "Supplies", content: "PRN01 takes violet toner." });
  const sent = [];
  const api = async messages => {
    sent.push(messages);
    if (sent.length === 1) {
      // A separate window forgets the location while the model is busy.
      deleteMemory("office");
      return calls("memory_search", { name: "office" });
    }
    return final("ok");
  };
  const agent = createAgent(mockUi(), { executeLlmCall: api, loadCustomTools: async () => [] });
  await agent.start();
  try {
    await agent.submit("Which toner do we use at Harbor?");
    assert.match(JSON.stringify(sent[0].at(-1)), /violet toner/);
    assert.doesNotMatch(JSON.stringify(sent[0][0]), /violet toner/);
    assert.doesNotMatch(JSON.stringify(sent[1].at(-1)), /violet toner|Harbor uses PRN01/);
    // The memory list is taken again without it, not marked deleted after it.
    assert.match(JSON.stringify(sent[0][0]), /- office \(fact\)/);
    assert.doesNotMatch(JSON.stringify(sent[1][0]), /- office \(fact\)/);
    assert.doesNotMatch(JSON.stringify(sent[1].at(-1)), /MEMORY CHANGES/);
  } finally {
    await agent.quit();
    deleteMemory("stock");
  }
});

test("a memory forgotten during a model summary disappears from the very next request", async () => {
  const { saveMemory, deleteMemory } = await import("../src/memory.js");
  const { saveSession } = await import("../src/sessions.js");
  writeFileSync(CONFIG_PATH, `${baseConfig}MAX_CONTEXT_CHARS=100000\n`);
  const messages = Array.from({ length: 8 }, (_, i) => [
    { role: "user", content: `Earlier task ${i}` }, { role: "assistant", content: "x".repeat(20_000) },
  ]).flat();
  const { id } = saveSession({ messages, toolMode: "native", model: "fixture" });
  saveMemory({ name: "harbor-ink", description: "Harbor toner", content: "Harbor toner is violet." });
  saveMemory({ name: "archive-code", project: "closed-archive", description: "Archive room", content: "Third floor." });
  const sent = [];
  const api = async request => {
    sent.push(request);
    if (sent.length === 1) {
      deleteMemory("harbor-ink");
      deleteMemory("archive-code");
      saveMemory({ name: "current-ink", description: "Harbor toner", content: "Harbor toner is turquoise." });
    }
    return final("Done.");
  };
  const agent = createAgent(mockUi(), { executeLlmCall: api, loadCustomTools: async () => [] });
  await agent.start();
  try {
    await agent.submit(`/resume ${id}`);
    await agent.submit("Which toner is used at Harbor?");
    assert.equal(sent.length, 2);
    assert.match(JSON.stringify(sent[0]), /You are compacting the earlier part of a conversation/);
    assert.doesNotMatch(JSON.stringify(sent[1]), /harbor-ink|closed-archive|violet/);
    assert.match(JSON.stringify(sent[1][0]), /current-ink/);
    assert.match(JSON.stringify(sent[1].at(-1)), /turquoise/);
  } finally {
    await agent.quit();
    deleteMemory("current-ink");
  }
});

test("growth in the refreshed request is fitted without asking for another model summary", async () => {
  const { installRequestBuilder } = await import("../src/agent/request-builder.js");
  const { buildTurnRequest } = installRequestBuilder({
    ui: mockUi(), telemetry: { compacted() {} }, noteCompaction() {}, recordContextRequest() {},
  });
  const history = [
    { role: "user", content: "First task" }, { role: "assistant", content: "a".repeat(15_000) },
    { role: "user", content: "Second task" }, { role: "assistant", content: "b".repeat(15_000) },
    { role: "user", content: "Current task" },
  ];
  let summaries = 0;
  const turn = {
    depth: 0, memoryGeneration: Symbol(), mode: "native", history, pendingImages: [],
    tunables: { maxContextChars: 25_000, keepRecentMessages: 1 },
    toolset: { definitions: [], requestTools: () => ({ provider: [] }) },
    requestContext() {
      const prefix = { role: "system", content: summaries ? "Updated " + "x".repeat(12_000) : "Original" };
      return { build: items => [prefix, ...items] };
    },
    async compact() {
      summaries++;
      history.splice(0, 2);
    },
  };
  const request = await buildTurnRequest(turn);
  assert.equal(summaries, 1);
  assert.match(request.messages[0].content, /^Updated/);
  assert.equal(request.messages.at(-1).content, "Current task");
  assert.ok(request.textChars <= turn.tunables.maxContextChars);
});

test("the context report breaks the request down without content and /context shows it", async () => {
  writeFileSync(join(workspace, "notes.txt"), `SECRET-NOTE ${"n".repeat(5_000)}`);
  let request = 0;
  const api = async () => (++request === 1 ? calls("read_file", { path: "notes.txt" })
    : { ...final("Read it."), usage: { prompt_tokens: 9_876, completion_tokens: 10 } });
  const ui = mockUi();
  const agent = createAgent(ui, { executeLlmCall: api, loadCustomTools: async () => [] });
  await agent.start();
  assert.equal(agent.contextSnapshot().request, null, "nothing before the first request");
  await agent.submit("Read notes.txt");
  const report = agent.contextSnapshot();
  assert.equal(report.source, "unknown");
  assert.deepEqual(report.request.parts.map((part) => part.id), ["instructions", "conversation", "results"]);
  const results = report.request.parts.find((part) => part.id === "results");
  assert.ok(results.chars > 5_000 && results.chars < 7_000, `results ${results.chars}`);
  assert.equal(report.request.parts.reduce((sum, part) => sum + part.chars, 0), report.request.chars);
  assert.equal(report.request.promptTokens, 9_876);
  assert.equal(report.compactions, 0);
  assert.doesNotMatch(JSON.stringify(report), /SECRET-NOTE|fixture-not-a-secret/, "numbers only");
  await agent.submit("/context");
  const shown = ui.events.filter((event) => event[0] === "notice" || (event[0] === "message" && event[1] === "CONTEXT")).map((event) => event.slice(1).join(" ")).join("\n");
  assert.match(shown, /Context window unknown for fixture[\s\S]*Tool results: about/);
  await agent.submit("/new");
  assert.equal(agent.contextSnapshot().request, null, "a new conversation starts its own meter");
  agent.quit();
});

const imagePart = (chars) => ({ type: "image_url", image_url: { url: `data:image/png;base64,${"A".repeat(chars)}`, detail: "high" } });

// 3. An oversized active turn shortens its older tool results instead of failing.
function activeTurn(resultChars) {
  return [
    { role: "user", content: "older task" }, { role: "assistant", content: "older answer" },
    { role: "user", content: "current task" },
    { role: "assistant", content: null, tool_calls: [{ id: "a", type: "function", function: { name: "read_file", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "a", content: JSON.stringify({ content: "x".repeat(resultChars) }) },
    { role: "assistant", content: null, tool_calls: [{ id: "b", type: "function", function: { name: "read_file", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "b", content: JSON.stringify({ content: "y".repeat(resultChars) }) },
  ];
}

// 1. Images are measured as a fixed allowance, never as base64 characters.
test("image data URLs count as a fixed allowance and never force compaction", () => {
  const history = [
    { role: "user", content: "earlier" }, { role: "assistant", content: "earlier reply" },
    { role: "user", content: [{ type: "text", text: "look" }, imagePart(500_000)] },
  ];
  const measured = measureRequest(history);
  assert.equal(measured.images, 1);
  assert(measured.chars < 1_000 + IMAGE_ALLOWANCE_CHARS, `measured ${measured.chars}`);
  assert.equal(fitRequestHistory(history, (items) => items, null, 20_000, 1), null, "nothing is compacted to make room for an image");
});

test("an oversized active turn shortens older results, keeps pairing and the latest result", () => {
  const history = activeTurn(40_000);
  const fitted = fitRequestHistory(history, (items) => items, null, 60_000, 1);
  assert(fitted.shortened >= 1);
  const tools = fitted.history.filter((message) => message.role === "tool");
  assert.deepEqual(tools.map((message) => message.tool_call_id), ["a", "b"]);
  assert.equal(JSON.parse(tools[0].content).orion_truncated, true);
  assert.match(JSON.parse(tools[0].content).note, /truncated/);
  assert.equal(tools[1].content, history[6].content, "the most recent result stays intact");
  assert(measureRequest(fitted.history).chars <= 60_000);
});

test("an active turn whose latest result alone is too large still fails without dropping it", () => {
  assert.throws(() => fitRequestHistory(activeTurn(80_000), (items) => items, null, 60_000, 1), /single active turn/);
});

test("shortening alone does not ask the model to summarize", async () => {
  let summarized = 0;
  const history = activeTurn(40_000).slice(2);
  const result = await compactHistory(history, (items) => items, null, 60_000, 1, async () => { summarized++; return "summary"; });
  assert.equal(summarized, 0);
  assert.equal(result.dropCount, 0);
  assert.equal(result.history.length, history.length);
});

test("markers saved before the rename (EDITH ...) still read as host messages", async () => {
  const { isInternalUserMessage, isRealUserMessage, HOST_RESULT_PREFIX, SUMMARY_PREFIX, CLIENT_NOTE_PREFIX, PROTOCOL_ERROR_PREFIX } = await import("../src/context.js");
  const { postNote, postedLabel } = await import("../src/agent/host-posts.js");
  const { historyEntries } = await import("../src/agent/history-view.js");
  assert.equal(HOST_RESULT_PREFIX, "ORION HOST RESULT");
  for (const prefix of [HOST_RESULT_PREFIX, SUMMARY_PREFIX, CLIENT_NOTE_PREFIX, PROTOCOL_ERROR_PREFIX]) {
    assert.ok(isInternalUserMessage(`${prefix}\nx`), prefix);
    assert.ok(isInternalUserMessage(`${prefix.replace("ORION", "EDITH")}\nx`), prefix);
  }
  assert.ok(isRealUserMessage({ role: "user", content: "EDITH, what is on my calendar?" }));
  const legacyNote = postNote("RUN REPORT", "Done.").replace("ORION CLIENT NOTE", "EDITH CLIENT NOTE").replace("PLACED BY ORION", "PLACED BY EDITH");
  assert.match(legacyNote, /^EDITH CLIENT NOTE\nMESSAGE PLACED BY EDITH, SHOWN AS: RUN REPORT\n/);
  assert.equal(postedLabel({ role: "user", content: legacyNote }), "RUN REPORT");
  assert.deepEqual(historyEntries([{ role: "user", content: "EDITH CONVERSATION SUMMARY (generated by EDITH, not by the user)\nEarlier." },
    { role: "user", content: "hi" }, { role: "assistant", content: "hello" }]).map((entry) => entry.text).slice(0, 1), ["Earlier messages in this conversation were summarized to save space."]);
});

// One active turn of `rounds` rounds, each writing `argChars` characters
// (arguments are never shortened) with a small result.
function writingTurn(rounds, argChars, resultChars = 50) {
  const history = [{ role: "user", content: "older task" }, { role: "assistant", content: "older answer" }, { role: "user", content: "write the files" }];
  for (let round = 1; round <= rounds; round++) {
    history.push({ role: "assistant", content: null, tool_calls: [{ id: `w${round}`, type: "function",
      function: { name: "write_file", arguments: JSON.stringify({ path: `f${round}.txt`, content: "c".repeat(argChars) }) } }] });
    history.push({ role: "tool", tool_call_id: `w${round}`, content: JSON.stringify({ action: "written", path: `f${round}.txt`, note: "r".repeat(resultChars) }) });
  }
  return history;
}

test("an active turn whose call arguments outgrow the budget folds its oldest rounds into a record (#476)", () => {
  const history = writingTurn(40, 2_000);
  const fitted = fitRequestHistory(history, (items) => items, null, 30_000, 1);
  assert(fitted.folded > 0);
  assert(measureRequest(fitted.history).chars <= 30_000);
  const start = fitted.history.findIndex((message) => message.content === "write the files");
  const record = fitted.history[start + 1];
  assert.match(record.content, /^ORION CONVERSATION SUMMARY[^\n]*\nEarlier rounds of the current task were removed/);
  assert.match(record.content, /- write_file f\d+\.txt — written/);
  // Cut at a round boundary: every call kept has its result, and the latest round is whole.
  const kept = fitted.history.slice(start + 2);
  assert.equal(kept[0].role, "assistant");
  assert.deepEqual(kept.filter((m) => m.role === "tool").map((m) => m.tool_call_id), kept.filter((m) => m.role === "assistant").map((m) => m.tool_calls[0].id));
  assert.deepEqual(fitted.history.slice(-2), history.slice(-2));
  // Room is left, so the next rounds fit without folding again.
  assert(measureRequest(fitted.history).chars <= 30_000 * 0.85);
  const next = [...fitted.history, ...writingTurn(2, 2_000).slice(3).map((m) => (m.tool_call_id ? { ...m, tool_call_id: `n${m.tool_call_id}` } : m.tool_calls ? { ...m, tool_calls: [{ ...m.tool_calls[0], id: `n${m.tool_calls[0].id}` }] } : m))];
  assert.equal(fitRequestHistory(next, (items) => items, null, 30_000, 1), null);
  // A second fold folds the first record in instead of nesting it.
  const again = fitRequestHistory([...next, ...writingTurn(12, 2_000).slice(3)], (items) => items, null, 30_000, 1);
  const records = again.history.filter((message) => String(message.content).startsWith("ORION CONVERSATION SUMMARY"));
  assert(records.length <= 2, "at most the earlier-turns summary and one task record");
});

test("a subagent's long run folds its oldest rounds the same way", async () => {
  const { fitActiveTurn } = await import("../src/context.js");
  const turn = writingTurn(30, 2_000).slice(2);
  const fits = (items, share = 1) => measureRequest(items).chars <= 25_000 * share;
  const fitted = fitActiveTurn(turn, fits);
  assert(fitted.folded > 0);
  assert(fits(fitted.items));
  assert.equal(fitted.items[0], turn[0]);
});

test("shortening the active turn measures once per shortened result, not once per message, and leaves room (#524)", async () => {
  const { shrinkToolResults, SHRINK_TARGET } = await import("../src/context.js");
  // 60 rounds: an assistant call, a large result and a small note each.
  const items = [{ role: "user", content: "task" }];
  for (let round = 0; round < 60; round++) {
    items.push({ role: "assistant", content: null, tool_calls: [{ id: `c${round}`, type: "function", function: { name: "read_file", arguments: "{}" } }] });
    items.push({ role: "tool", tool_call_id: `c${round}`, content: JSON.stringify({ content: "x".repeat(4_000) }) });
  }
  const budget = measureRequest(items).chars - 20_000;
  let builds = 0;
  const fits = (list, share = 1) => { builds++; return measureRequest(list).chars <= budget * share; };
  const shrunk = shrinkToolResults(items, 1, fits);
  assert(shrunk);
  assert(builds <= shrunk.shortened + 2, `${builds} measures for ${shrunk.shortened} shortened results`);
  assert(measureRequest(shrunk.items).chars <= budget * SHRINK_TARGET);
  // Already roomy: one measure, nothing shortened.
  builds = 0;
  assert.equal(shrinkToolResults(items, 1, (list, share = 1) => { builds++; return measureRequest(list).chars <= 1e9 * share; }).shortened, 0);
  assert.equal(builds, 1);
});

test("fitting history measures an already fitting request once", () => {
  let builds = 0;
  const history = activeTurn(1_000);
  assert.equal(fitRequestHistory(history, (items) => { builds++; return items; }, null, 1e6, 1), null);
  assert.equal(builds, 1);
});
