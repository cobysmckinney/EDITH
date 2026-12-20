import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { createTuiController, APPROVAL_ARM_DELAY_MS } from "../src/tui/controller.js";
import { createTuiUI, tuiSupported } from "../src/tui/index.js";
import * as editor from "../src/tui/editor.js";

const NO_KEY = {};
const key = (name) => ({ [name]: true });

function harness() {
  let time = 1_000_000;
  const controller = createTuiController({ now: () => time });
  const type = (text) => { for (const character of text) controller.handleKey(character, NO_KEY); };
  const press = (name, input = "") => controller.handleKey(input, key(name));
  const items = () => controller.getSnapshot().committed.items;
  const texts = () => items().map((item) => stripVTControlCharacters(`${item.kind}:${item.role ?? ""}${item.text ?? item.outcome ?? item.label ?? ""}`));
  return { controller, ui: controller.ui, type, press, items, texts, advance: (ms) => { time += ms; }, snapshot: () => controller.getSnapshot() };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

test("the line editor moves, deletes and keeps multi-line drafts", () => {
  let draft = editor.insertText(editor.emptyDraft(), "hello world");
  draft = editor.moveWordLeft(draft);
  assert.equal(draft.cursor, 6);
  draft = editor.deleteWordBackward(draft);
  assert.deepEqual(draft, { text: "world", cursor: 0 });
  draft = editor.insertText(editor.moveLineEnd(draft), "\r\nnext\tline\x1b");
  assert.equal(draft.text, "world\nnext  line");
  assert.equal(editor.onFirstLine(draft), false);
  draft = editor.moveVertical(draft, -1);
  assert.equal(draft.cursor, 5);
  draft = editor.deleteToLineStart(draft);
  assert.equal(draft.text, "\nnext  line");
});

test("history keeps the draft being typed while browsing", () => {
  const history = editor.createHistory();
  history.add("first");
  history.add("second");
  const typed = { text: "draft", cursor: 5 };
  assert.equal(history.previous(typed).text, "second");
  assert.equal(history.previous(typed).text, "first");
  assert.equal(history.previous(typed), null);
  assert.equal(history.next().text, "second");
  assert.deepEqual(history.next(), typed);
});

test("a submitted line answers the main prompt and is echoed once", async () => {
  const t = harness();
  const line = t.ui.readLine();
  t.type("do the thing");
  t.press("return");
  assert.equal(await line, "do the thing");
  t.ui.message("YOU", "do the thing");
  assert.equal(t.items().filter((item) => item.kind === "user").length, 1);
  assert.equal(t.snapshot().composer.text, "");
});

test("lines sent while busy are queued; steering commands act at once", async () => {
  const t = harness();
  const submitted = [];
  const cancels = [];
  t.ui.onSubmit = (line) => submitted.push(line);
  t.ui.onCancel = (...args) => cancels.push(args);
  t.ui.setState("Working", true);
  t.type("later please");
  t.press("return");
  t.type("/update use the other file");
  t.press("return");
  t.type("/stop");
  t.press("return");
  assert.deepEqual(submitted, ["/update use the other file"]);
  assert.deepEqual(cancels, [[false, "/stop"]]);
  assert.equal(t.ui.pendingInput(), 1);
  assert.deepEqual(t.snapshot().queued, ["later please"]);
  t.press("escape");
  assert.deepEqual(cancels.at(-1), [false, "Esc"]);
  t.ui.setState("Ready", false);
  assert.equal(await t.ui.readLine(), "later please");
});

test("approvals ignore keys that come too soon and leave the draft alone", async () => {
  const t = harness();
  t.type("half a thought");
  const answer = t.ui.confirmTool({ name: "run_shell", args: { command: "dir" } }, { allowAlways: true, alwaysScope: "dir" });
  assert.equal(t.snapshot().card.kind, "approval");
  assert.equal(t.snapshot().card.choices[t.snapshot().card.choice], "no");
  t.type("y");
  assert.match(t.snapshot().hint, /too soon/);
  t.advance(APPROVAL_ARM_DELAY_MS);
  t.type("a");
  assert.equal(await answer, "always");
  assert.equal(t.snapshot().composer.text, "half a thought");
  assert(t.texts().some((text) => /Always allowed/.test(text)));
});

test("Enter on the default button and Esc both decline", async () => {
  const t = harness();
  const first = t.ui.confirmTool({ name: "run_shell", args: { command: "dir" } });
  t.advance(APPROVAL_ARM_DELAY_MS);
  t.press("return");
  assert.equal(await first, false);
  const second = t.ui.confirmTool({ name: "run_shell", args: { command: "dir" } });
  t.press("escape");
  assert.equal(await second, false);
  const third = t.ui.confirmTool({ name: "run_shell", args: { command: "dir" } });
  t.advance(APPROVAL_ARM_DELAY_MS);
  t.press("leftArrow");
  t.press("return");
  assert.equal(await third, true);
});

test("approvals wait their turn and an aborted one resolves as declined", async () => {
  const t = harness();
  const controller = new AbortController();
  const first = t.ui.confirmTool({ name: "a", args: {} }, { signal: controller.signal });
  const second = t.ui.confirmTool({ name: "b", args: {} });
  assert.equal(t.snapshot().waitingCards, 1);
  controller.abort();
  assert.equal(await first, false);
  t.advance(APPROVAL_ARM_DELAY_MS);
  t.type("y");
  assert.equal(await second, true);
});

test("long approval details and plans keep the live area small", () => {
  const t = harness();
  const script = Array.from({ length: 40 }, (_, index) => `Write-Output ${index}`).join("\n");
  t.ui.confirmTool({ name: "run_shell", args: { command: script } });
  assert.match(stripVTControlCharacters(t.snapshot().card.body), /Full details above/);
  assert(t.items().some((item) => item.kind === "notice" && item.text.includes("Write-Output 39")));
  t.ui.beginRun();
  t.ui.setPlan(Array.from({ length: 20 }, (_, index) => ({ text: `step ${index}`, status: index < 10 ? "done" : "pending" })));
  const plan = t.snapshot().plan;
  assert.equal(plan.items.length, 8);
  assert.equal(plan.items[2].text, "step 10");
  assert.deepEqual([plan.done, plan.total], [10, 20]);
});

test("ask_user takes a number, an arrow choice, free text or nothing", async () => {
  const t = harness();
  let answer = t.ui.askUser({ question: "Which?", options: ["red", "blue"] });
  t.type("2");
  t.press("return");
  assert.equal(await answer, "blue");
  answer = t.ui.askUser({ question: "Which?", options: ["red", "blue"] });
  t.press("downArrow");
  t.press("return");
  assert.equal(await answer, "red");
  answer = t.ui.askUser({ question: "Which?", options: ["red"] });
  t.type("green");
  t.press("return");
  assert.equal(await answer, "green");
  answer = t.ui.askUser({ question: "Which?", options: [] });
  t.press("return");
  assert.equal(await answer, null);
});

test("a question arriving in the middle of a draft never takes it as the answer", async () => {
  const t = harness();
  t.ui.setState("Working", true);
  t.type("1");
  const answer = t.ui.askUser({ question: "Which?", options: ["red", "blue"] });
  t.press("return");
  assert.deepEqual(t.snapshot().queued, ["1"]);
  assert.equal(t.snapshot().composer.label, "Answer");
  t.type("2");
  t.press("return");
  assert.equal(await answer, "blue");
  assert.equal(await t.ui.readLine(), "1");
});

test("steering, status and stop stay commands while a question waits", async () => {
  const t = harness();
  const submitted = [], cancelled = [];
  t.ui.onSubmit = line => submitted.push(line);
  t.ui.onCancel = (...args) => cancelled.push(args);
  t.ui.setState("Working", true);
  t.type("/update check");
  const answer = t.ui.askUser({ question: "Which folder?" });
  t.type(" receipts");
  t.press("return");
  assert.deepEqual(submitted, ["/update check receipts"]);
  t.type("/status");
  t.press("return");
  assert.equal(t.snapshot().card.kind, "question");
  t.type("/stop");
  t.press("return");
  assert.deepEqual(cancelled, [[false, "/stop"]]);
  t.ui.cancelModal();
  assert.equal(await answer, null);
  assert.equal(t.ui.pendingInput(), 0);
});

test("cancelling a question keeps a prior draft and clears an unfinished answer", async () => {
  const t = harness();
  t.ui.setState("Working", true);
  t.type("unfinished draft");
  const approval = t.ui.confirmTool({ name: "example", args: {} });
  const next = t.ui.askUser({ question: "Which file?" });
  t.press("escape");
  assert.equal(await approval, false);
  t.press("escape");
  assert.equal(await next, null);
  assert.equal(t.snapshot().composer.text, "unfinished draft");
  t.press("return");
  const first = t.ui.askUser({ question: "First?" });
  const second = t.ui.askUser({ question: "Second?" });
  t.type("partial answer");
  t.press("escape");
  assert.equal(await first, null);
  assert.equal(t.snapshot().composer.text, "");
  t.type("right answer");
  t.press("return");
  assert.equal(await second, "right answer");
});

test("an aborted question cannot leave an answer behind a hidden prompt", async () => {
  const t = harness();
  const controller = new AbortController();
  const answer = t.ui.askUser({ question: "Folder?", signal: controller.signal });
  t.type("part of an answer");
  const hidden = t.ui.ask("Secret", true);
  t.type("hidden-input");
  controller.abort();
  assert.equal(await answer, null);
  assert.doesNotMatch(JSON.stringify(t.snapshot()), /hidden-input/);
  t.press("return");
  assert.equal(await hidden, "hidden-input");
  assert.equal(t.snapshot().composer.text, "");
});

test("secret questions are masked, kept out of history and restore the draft", async () => {
  const t = harness();
  t.type("my draft");
  const secret = t.ui.ask("API key", true);
  assert.equal(t.snapshot().composer.text, "");
  assert.equal(t.snapshot().composer.secret, true);
  t.type("hunter2");
  t.press("return");
  assert.equal(await secret, "hunter2");
  assert.equal(t.snapshot().composer.text, "my draft");
  assert(!t.texts().some((text) => text.includes("hunter2")));
  t.press("upArrow");
  assert.equal(t.snapshot().composer.text, "my draft");
});

// #637: what was typed into a prompt is not left in the composer when the
// prompt is cancelled, where it would be drawn in clear and sent on Enter.
for (const [how, cancel] of [
  ["Esc", (t) => t.press("escape")],
  ["Ctrl+C", (t) => t.controller.handleKey("c", { ctrl: true })],
  ["the turn's signal", (t, abort) => abort.abort()],
  ["closing the prompt", (t) => t.ui.cancelModal()],
]) {
  test(`a secret prompt cancelled by ${how} leaves nothing typed behind`, async () => {
    const t = harness();
    const abort = new AbortController();
    const secret = t.ui.readLine("Password", { signal: abort.signal, secret: true, fresh: true });
    t.type("hunter2");
    assert.equal(t.snapshot().composer.secret, true);
    cancel(t, abort);
    assert.equal(await secret, null);
    assert.deepEqual(t.snapshot().composer, { ...t.snapshot().composer, text: "", cursor: 0, secret: false });
    t.press("return");
    assert.equal(t.ui.pendingInput(), 0);
    t.press("upArrow");
    assert.equal(t.snapshot().composer.text, "");
    assert(!t.texts().some((text) => text.includes("hunter2")));
  });
}

test("an unnamed hidden answer is never a queued task or a steering command", async () => {
  const t = harness();
  t.ui.setState("Working", true);
  t.type("queued task");
  t.press("return");
  const secret = t.ui.readLine(undefined, { secret: true });
  assert.equal(t.snapshot().composer.secret, true);
  t.type("/update secret-fixture");
  assert.doesNotMatch(JSON.stringify(t.snapshot()), /secret-fixture/);
  t.press("return");
  assert.equal(await secret, "/update secret-fixture");
  assert.doesNotMatch(JSON.stringify(t.snapshot()), /secret-fixture/);
  assert.equal(await t.ui.readLine(), "queued task");
});

test("a question and an approval cannot receive keys from a hidden answer", async () => {
  const t = harness();
  const answer = t.ui.ask("Password", true);
  const question = t.ui.askUser({ question: "Name?" });
  const approval = t.ui.confirmTool({ name: "example", args: {} });
  t.advance(APPROVAL_ARM_DELAY_MS);
  t.controller.handlePaste("hidden-fixture");
  assert.equal(t.snapshot().card, null);
  t.press("return");
  assert.equal(await answer, "hidden-fixture");
  assert.equal(t.snapshot().card.kind, "question");
  t.type("Ada");
  t.press("return");
  assert.equal(await question, "Ada");
  t.type("y");
  assert.match(t.snapshot().hint, /too soon/);
  t.press("escape");
  assert.equal(await approval, false);
  assert.doesNotMatch(JSON.stringify(t.snapshot()), /hidden-fixture/);
});

test("queued questions never take the active answer or the saved draft", async () => {
  const t = harness();
  t.type("draft");
  const first = t.ui.ask("API key", true);
  t.type("first-fixture");
  const second = t.ui.ask("Password", true);
  t.press("return");
  assert.equal(await first, "first-fixture");
  assert.equal(t.snapshot().composer.text, "");
  t.type("second-fixture");
  t.press("return");
  assert.equal(await second, "second-fixture");
  assert.equal(t.snapshot().composer.text, "draft");
  assert.doesNotMatch(JSON.stringify(t.snapshot()), /fixture/);
});

test("a cancelled secret prompt gives back the draft typed before it", async () => {
  const t = harness();
  t.type("my draft");
  const secret = t.ui.ask("API key", true);
  t.type("hunter2");
  t.press("escape");
  await assert.rejects(secret, /Cancelled/);
  assert.equal(t.snapshot().composer.text, "my draft");
});

test("a cancelled labelled prompt clears its answer; one waiting behind the main prompt keeps the draft", async () => {
  const t = harness();
  const name = t.ui.readLine("User name", { fresh: true, commands: false });
  t.type("CORP\\admin");
  t.press("escape");
  assert.equal(await name, null);
  assert.equal(t.snapshot().composer.text, "");

  const main = t.ui.readLine();
  const abort = new AbortController();
  const queued = t.ui.readLine("Password", { signal: abort.signal, secret: true });
  t.type("a message");
  abort.abort();
  assert.equal(await queued, null);
  assert.equal(t.snapshot().composer.text, "a message");
  t.press("return");
  assert.equal(await main, "a message");
});

test("the model picker filters as you type", async () => {
  const t = harness();
  const picked = t.ui.pickModel(["gpt-a", "claude-b", "claude-c"], 3);
  t.type("claude");
  t.press("downArrow");
  t.press("return");
  assert.equal(await picked, "claude-c");
  const cancelled = t.ui.pickSetting([{ key: "x", label: "X" }]);
  t.press("escape");
  assert.equal(await cancelled, null);
});

test("the command picker completes and runs commands", async () => {
  const t = harness();
  t.type("/he");
  assert(t.snapshot().picker.items.some((item) => item.command === "/help"));
  const line = t.ui.readLine();
  t.press("return");
  assert.equal(await line, "/help");
  t.type("/upd");
  t.press("tab");
  assert.equal(t.snapshot().composer.text, "/update ");
  assert.equal(t.snapshot().picker, null);
});

test("a streamed reply commits whole lines and previews the unfinished one", async () => {
  const t = harness();
  const reply = t.ui.message("EDITH", "");
  t.ui.append(reply, "First **line**\nsecond");
  await flush();
  assert(t.texts().some((text) => text === "stream:First line"));
  assert.equal(stripVTControlCharacters(t.snapshot().partial), "second");
  t.ui.endRun();
  t.ui.beginRun();
  t.ui.endRun("Finished");
  assert.equal(t.snapshot().partial, "");
  assert(t.texts().some((text) => text === "stream:second"));
});

// #678: a line printed while a reply streams ends its live line, not its
// rendering: the rest still arrives as one formatted stream.
const REPLY_DELTAS = ["St", "eps", ":\n", "1. ", "Read the ", "**file**", ".\n", "\n", "```\n", "a  b\n", "```\n", "2. ", "Write", " it", " back.\n"];
const SEALERS = {
  "Ctrl+T": (t) => t.controller.handleKey("t", { ctrl: true }),
  "Ctrl+O": (t) => t.controller.handleKey("o", { ctrl: true }),
  "/status": (t) => t.ui.showStatus(),
  "a learning notice": (t) => t.ui.learned({ kind: "skill", name: "x" }),
  "a warning activity": (t) => t.ui.activity("Retry 2 after a network error"),
  "an approval": (t) => { t.ui.confirmTool({ name: "write_file", args: {} }); t.press("escape"); },
};
for (const [name, seal] of Object.entries(SEALERS)) {
  test(`${name} during a streaming reply does not break up the rest of it`, async () => {
    const t = harness();
    const reply = t.ui.message("EDITH", "");
    REPLY_DELTAS.forEach((delta, index) => {
      if (index === 1) seal(t);
      t.ui.append(reply, delta);
    });
    await flush();
    assert.equal(stripVTControlCharacters(t.snapshot().partial), "");
    t.ui.message("SYSTEM", "end");
    const streamed = t.items().filter((item) => item.kind === "stream").map((item) => stripVTControlCharacters(item.text));
    assert.deepEqual(streamed, ["St", "eps:\n1. Read the file.\n\n    a  b\n2. Write it back."]);
    assert.equal(t.items().filter((item) => item.kind === "text" && /Read the|Write|back/.test(item.text)).length, 0);
  });
}

test("reasoning hidden while it streams stays hidden, and shown again goes on streaming", async () => {
  const t = harness();
  t.controller.handleKey("t", { ctrl: true });
  const thinking = t.ui.message("THINKING", "");
  t.ui.append(thinking, "first thought\n");
  t.controller.handleKey("t", { ctrl: true });
  t.ui.append(thinking, "hidden thought\n");
  await flush();
  assert(!t.texts().some((text) => text.includes("hidden thought")));
  t.controller.handleKey("t", { ctrl: true });
  t.ui.append(thinking, "third ");
  t.ui.append(thinking, "thought\n");
  await flush();
  assert(t.texts().some((text) => text === "stream:third thought"));
});

test("steps show live, fold into the outcome, and errors stay visible", () => {
  const t = harness();
  t.ui.beginRun();
  const tool = { name: "read_file", args: { filename: "notes.md" } };
  t.ui.toolStarted(tool);
  t.ui.toolProgress(tool, "loading\n");
  assert.equal(t.snapshot().steps[0].status, "running");
  assert.match(t.snapshot().steps[0].progress, /loading/);
  t.ui.toolFinished(tool, { content: "x", total_lines: 2 });
  t.ui.toolFinished({ name: "run_shell", args: {} }, { error: "Control not found" });
  t.ui.toolFinished({ name: "computer", args: {} }, { ok: true, warnings: ["Desktop fallback"] });
  t.advance(4_000);
  t.ui.endRun("Partial");
  const outcome = t.items().find((item) => item.kind === "outcome");
  assert.equal(outcome.tone, "warn");
  assert.match(outcome.details, /4s · 3 actions · 1 tool error/);
  assert(t.texts().some((text) => text.includes("Control not found")));
  assert(t.texts().some((text) => text.includes("Desktop fallback")));
  assert.equal(t.snapshot().run, null);
});

test("reasoning shown while it is still collapsed and streaming keeps the rest of it", async () => {
  const t = harness();
  const thinking = t.ui.message("THINKING", "");
  t.ui.append(thinking, "first thought\nsecond ");
  t.controller.handleKey("t", { ctrl: true });
  assert.equal(t.snapshot().thinking, null, "no longer counted as hidden reasoning");
  t.ui.append(thinking, "thought\nthird thought");
  await flush();
  assert.equal(stripVTControlCharacters(t.snapshot().partial), "third thought");
  t.ui.message("EDITH", "done");
  await flush();
  const shown = t.items().filter((item) => item.kind === "stream" && item.tone === "dim").map((item) => stripVTControlCharacters(item.text));
  assert.deepEqual(shown.join("\n").split("\n"), ["first thought", "second thought", "third thought"]);
});

test("reasoning stays collapsed until shown", async () => {
  const t = harness();
  const thinking = t.ui.message("THINKING", "");
  t.ui.append(thinking, "private reasoning");
  assert.equal(t.snapshot().thinking.chars, 17);
  assert(!t.texts().some((text) => text.includes("private reasoning")));
  t.press("t", "t");
  t.controller.handleKey("t", { ctrl: true });
  await flush();
  assert(stripVTControlCharacters(t.snapshot().partial).includes("private reasoning"), "still streaming: on the live line");
  t.ui.message("EDITH", "done");
  assert(t.texts().some((text) => text.includes("private reasoning")));
});

test("Ctrl+C clears an idle draft, then cancels the prompt", async () => {
  const t = harness();
  const cancels = [];
  t.ui.onCancel = (...args) => cancels.push(args);
  const line = t.ui.readLine();
  t.type("oops");
  t.controller.handleKey("c", { ctrl: true });
  assert.equal(t.snapshot().composer.text, "");
  assert.deepEqual(cancels, []);
  t.controller.handleKey("c", { ctrl: true });
  assert.equal(await line, null);
  assert.deepEqual(cancels, [[true, "Ctrl+C"]]);
});

test("close resolves everything waiting", async () => {
  const t = harness();
  const line = t.ui.readLine();
  const approval = t.ui.confirmTool({ name: "x", args: {} });
  t.ui.close();
  assert.equal(await line, null);
  assert.equal(await approval, false);
  assert.equal(t.ui.closed, true);
});

test("the full-screen interface is only for real terminals", () => {
  const tty = { isTTY: true, columns: 100, rows: 30 };
  assert.equal(tuiSupported({ stdin: tty, stdout: tty, env: {} }), true);
  assert.equal(tuiSupported({ stdin: { isTTY: false }, stdout: tty, env: {} }), false);
  assert.equal(tuiSupported({ stdin: tty, stdout: tty, env: { TERM: "dumb" } }), false);
  assert.equal(tuiSupported({ stdin: tty, stdout: tty, env: { ORION_CLASSIC_CLI: "1" } }), false);
  assert.equal(tuiSupported({ stdin: tty, stdout: { ...tty, rows: 8 }, env: {} }), false);
});

test("the Ink view draws the transcript, a prompt and the status bar", async () => {
  const stdin = new PassThrough();
  Object.assign(stdin, { isTTY: true, setRawMode: () => stdin, ref: () => stdin, unref: () => stdin });
  const stdout = new PassThrough();
  Object.assign(stdout, { isTTY: true, columns: 90, rows: 40 });
  let output = "";
  stdout.on("data", (chunk) => { output += chunk.toString(); });
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const ui = createTuiUI({ stdin, stdout });
  try {
    ui.showSplash();
    ui.beginRun();
    ui.setState("Reading", true);
    const reply = ui.message("EDITH", "");
    ui.append(reply, "# Done\n- one item\n");
    const answer = ui.askUser({ question: "Which file?", options: ["a.txt", "b.txt"] });
    await wait(60);
    stdin.write("2");
    await wait(30);
    stdin.write("\r");
    assert.equal(await answer, "b.txt");
    ui.endRun("Finished");
    ui.setState("Ready", false);
    await wait(60);
    const text = stripVTControlCharacters(output);
    for (const expected of ["O R I O N", "◆ Orion", "Done", "• one item", "Which file?", "2. b.txt", "✓ Finished", "Ready"]) {
      assert(text.includes(expected), `missing ${expected}`);
    }
  } finally {
    ui.close();
    await wait(30);
  }
});
