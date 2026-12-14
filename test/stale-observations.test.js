// Stale observations and old screenshots (#795): a superseded look at a
// browser tab is sent as a one-line stub, only where the provider's cached
// prefix is not lost, and a request carries one image.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stubStaleObservations, staleObservationStub } from "../src/stale-observations.js";
import { leanResults } from "../src/context.js";
import { browserObservation } from "../src/features/browser.js";
import { latestImageOnly } from "../src/agent/request-builder.js";
import { imageMessageForFile } from "../src/agent-tools.js";

const folder = mkdtempSync(join(tmpdir(), "wingman-observations-"));
after(() => rmSync(folder, { recursive: true, force: true }));

const OLD = 3_000;
const key = (name, args, result) => (name === "browser" ? browserObservation(args, result) : null);

// A browser task: each round looks at a tab (an outline of `size`
// characters) or runs a shell command, and its result follows.
function task(steps, { size = 9_000, prompt = "Fill in the form" } = {}) {
  const items = [{ role: "user", content: prompt }];
  steps.forEach((step, index) => {
    const id = `call_${prompt.length}_${index}`;
    const args = step.tool === "run_shell" ? { command: "dir" } : { operation: step.operation ?? "snapshot", tab: step.tab ?? "t1", ...(step.args ?? {}) };
    items.push({ role: "assistant", content: "", tool_calls: [{ id, type: "function", function: { name: step.tool ?? "browser", arguments: JSON.stringify(args) } }] });
    const result = step.tool === "run_shell" ? { exit_code: 0, stdout: `listing ${index}` }
      : { ok: step.ok ?? true, tab: args.tab, url: `https://forms.example/${index}`, title: `Step ${index}`, content: `${index} ${"o".repeat(size)}` };
    items.push({ role: "tool", tool_call_id: id, content: JSON.stringify(result) });
  });
  return items;
}

const send = (items, taskStart, mode, { stubs = true } = {}) => {
  const observed = stubs ? stubStaleObservations(items, taskStart, { key, mode, oldResultChars: OLD }) : items;
  return leanResults(observed, taskStart, { oldResultChars: OLD });
};
const isStub = (message) => typeof message?.content === "string" && message.content.includes("\"superseded\":");
const stubbed = (messages) => messages.flatMap((message, index) => (isStub(message) ? [index] : []));
// Where two requests first differ, over the earlier one's messages.
function firstChange(earlier, later) {
  for (let index = 0; index < earlier.length; index++) {
    if (JSON.stringify(earlier[index]) !== JSON.stringify(later[index])) return index;
  }
  return Infinity;
}
// The request after each round of a task, from its first round on.
const requests = (items, taskStart, mode, options) =>
  items.flatMap((message, index) => (message.role === "tool" && items[index + 1]?.role !== "tool" ? [send(items.slice(0, index + 1), taskStart, mode, options)] : []));

// A provider that caches at breakpoints has an entry where each earlier
// request's history ended, before each of the model's replies. A request
// may change history only after the last of those the previous request
// repeats unchanged: where the shortening changes it anyway, or within the
// previous request's own last round.
const lastReply = (messages) => messages.findLastIndex((message) => message.role === "assistant");
test("with-rewrite: history changes only where the shortening changes it, or in the previous request's last round", () => {
  // Twenty rounds on one tab, with shell rounds and a second tab between.
  const steps = Array.from({ length: 20 }, (_, index) => (index % 5 === 3 ? { tool: "run_shell" } : { tab: index % 7 === 6 ? "t2" : "t1" }));
  const items = task(steps);
  const withStubs = requests(items, 0, "with-rewrite");
  const leanOnly = requests(items, 0, "with-rewrite", { stubs: false });
  let made = 0;
  for (let round = 1; round < withStubs.length; round++) {
    const changed = firstChange(withStubs[round - 1], withStubs[round]);
    const shortened = firstChange(leanOnly[round - 1], leanOnly[round]);
    const lastRound = lastReply(withStubs[round - 1]);
    assert.ok(changed >= shortened || changed > lastRound,
      `round ${round + 1}: stubs changed message ${changed}, shortening only from ${shortened}, the last round starts at ${lastRound}`);
    made = Math.max(made, stubbed(withStubs[round]).length);
  }
  assert.ok(made > 0, "the moves of the working set did stub superseded looks");
  // Every stubbed look has a newer one of the same tab after it.
  const last = withStubs.at(-1);
  for (const index of stubbed(last)) {
    const look = JSON.parse(items[index].content).tab;
    assert.ok(items.slice(index + 1).some((message) => message.role === "tool" && JSON.parse(message.content).tab === look));
  }
});

test("with-rewrite: a look is stubbed when the next round looks again, otherwise when the history is rewritten", () => {
  // Looks in rounds 1 and 2 (one after the other), then in 4 and 6.
  const items = task([{}, {}, { tool: "run_shell" }, {}, { tool: "run_shell" }, {}]);
  assert.deepEqual(stubbed(send(items.slice(0, 5), 0, "with-rewrite")), [2], "the look the next round superseded");
  const sent = send(items, 0, "with-rewrite");
  assert.deepEqual(stubbed(sent), [2], "looks a round apart wait for a rewrite");
  // A later task starts: the finished one is shortened anyway, and its
  // superseded looks become stubs; the newest stays (shortened).
  const later = [...items, { role: "user", content: "Now something else" }];
  const ended = send(later, items.length, "with-rewrite");
  assert.deepEqual(stubbed(ended), [2, 4, 8]);
  assert.equal(isStub(ended[12]), false);
});

test("when-superseded: each tab keeps one full look, from the request after the newer one", () => {
  const items = task([{ tab: "t1" }, { tab: "t2" }, { tab: "t1" }, { tab: "t2" }, { tab: "t1" }]);
  const sent = send(items, 0, "when-superseded");
  assert.deepEqual(stubbed(sent), [2, 4, 6]);
  for (const index of [8, 10]) assert.equal(sent[index], items[index], "the newest look of each tab is sent as it is");
  // The stub keeps the small fields and names the newer look.
  const stub = JSON.parse(sent[2].content);
  assert.equal(stub.tab, "t1");
  assert.equal(stub.url, "https://forms.example/0");
  assert.equal(stub.content, undefined);
  assert.match(stub.superseded, /newer look at browser tab t1 outline \(call_\d+_2\)/);
  assert.ok(sent[2].content.length < 400);
  // The next request stubs the same ones: a stub never turns back.
  const next = send(task([{ tab: "t1" }, { tab: "t2" }, { tab: "t1" }, { tab: "t2" }, { tab: "t1" }, { tool: "run_shell" }]), 0, "when-superseded");
  assert.deepEqual(stubbed(next), [2, 4, 6]);
  for (const index of [2, 4, 6]) assert.equal(next[index].content, sent[index].content);
});

test("only a successful look of the same kind supersedes one", () => {
  const items = task([
    { args: { query: "price" } }, { args: { query: "price" } },
    { operation: "read" }, { ok: false }, { operation: "read", args: { ref: "e5" } },
    { tool: "run_shell" },
  ]);
  const sent = send(items, 0, "when-superseded");
  // The two outlines matching "price" share a key; a failed look is no
  // observation; reading one element is not reading the page.
  assert.deepEqual(stubbed(sent), [2]);
});

test("a look before the working set's boundary stays as the shortening left it in when-superseded mode", () => {
  // Nine rounds, the newer look of the first one only at the end: by then
  // the first one is outside the working set, already shortened.
  const steps = [{ tab: "t2" }, ...Array.from({ length: 7 }, () => ({ tool: "run_shell" })), { tab: "t2" }];
  const sent = send(task(steps), 0, "when-superseded");
  assert.equal(isStub(sent[2]), false);
  assert.match(sent[2].content, /characters of this earlier result are omitted/);
});

test("bridge results are stubbed after their header", () => {
  const result = (index) => JSON.stringify({ ok: true, tab: "t1", url: "https://forms.example/", content: `${index} ${"o".repeat(9_000)}` });
  const items = [{ role: "user", content: "Look at the form" }];
  for (let index = 0; index < 2; index++) {
    items.push({ role: "assistant", content: "```tool_call\n{}\n```" });
    items.push({ role: "user", content: `WINGMAN HOST RESULT\nRequested operation: browser\nArguments: {"operation":"snapshot","tab":"t1"}\nResult: ${result(index)}` });
  }
  const sent = stubStaleObservations(items, 0, { key, mode: "when-superseded", oldResultChars: OLD });
  assert.match(sent[2].content, /^WINGMAN HOST RESULT\nRequested operation: browser\nArguments: .*\nResult: \{"ok":true,"tab":"t1"/);
  assert.match(sent[2].content, /"superseded":"Superseded: a newer look at browser tab t1 outline comes later/);
  assert.equal(sent[4], items[4]);
});

test("nothing is stubbed without a key, with an unknown mode or with one look", () => {
  const items = task([{}, {}, {}]);
  assert.equal(stubStaleObservations(items, 0, { mode: "when-superseded" }), items);
  assert.equal(stubStaleObservations(items, 0, { key, mode: "always" }), items);
  assert.equal(stubStaleObservations(task([{}]), 0, { key, mode: "when-superseded" }).length, 3);
  const notice = staleObservationStub({ role: "tool", tool_call_id: "x", content: JSON.stringify({ tab: "t1", notice: "untrusted page text", content: "big" }) }, "k");
  assert.equal(JSON.parse(notice.content).notice, undefined);
});

test("browserObservation names a successful look and nothing else", () => {
  assert.equal(browserObservation({ operation: "snapshot", tab: "t1" }, { ok: true, tab: "t1" }), "browser tab t1 outline");
  assert.equal(browserObservation({ operation: "snapshot", query: "Submit", offset: 40 }, { ok: true, tab: "t3" }), "browser tab t3 outline matching \"Submit\" from 40");
  assert.equal(browserObservation({ operation: "read", tab: "t1", format: "table" }, { ok: true }), "browser tab t1 text as a table");
  assert.equal(browserObservation({ operation: "click", ref: "e1", snapshot: true }, { ok: true, tab: "t1", page: { content: "outline" } }), "browser tab t1 outline");
  assert.equal(browserObservation({ operation: "click", ref: "e1" }, { ok: true, tab: "t1" }), null);
  assert.equal(browserObservation({ operation: "snapshot", tab: "t1" }, { ok: false, tab: "t1" }), null);
  assert.equal(browserObservation({ operation: "screenshot", tab: "t1" }, { ok: true, tab: "t1" }), null);
});

test("a request carries only the latest image; earlier ones say how to see them again", () => {
  // A 1x1 PNG.
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
  const files = ["first.png", "second.png", "third.png"].map((name) => { const path = join(folder, name); writeFileSync(path, png); return path; });
  const pending = files.map((path, index) => imageMessageForFile(path, `Screenshot ${index + 1}.`));
  const sent = latestImageOnly(pending);
  assert.equal(sent.length, 3);
  assert.equal(sent[2], pending[2]);
  const images = sent.filter((message) => Array.isArray(message.content) && message.content.some((part) => part.type === "image_url"));
  assert.equal(images.length, 1);
  assert.equal(sent[0].content, `Screenshot 1. That image is not attached: a request carries only the latest one. To see it again, call view_image with ${JSON.stringify(files[0])}.`);
  assert.deepEqual(latestImageOnly([pending[0]]), [pending[0]]);
  assert.deepEqual(latestImageOnly([]), []);
});
