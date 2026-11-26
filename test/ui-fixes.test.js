import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { createDesktopUI, APPEND_FLUSH_MS } from "../src/desktop/ui.js";
import { createGracefulStop } from "../src/desktop/launch.js";
import { appendCapped, groupByTurn, settleRunningSteps } from "../src/desktop/renderer/turns.js";
import { busyInputAction } from "../src/desktop/renderer/composer-input.js";
import { createRowCache, screenText, terminalRows } from "../src/terminal-screen.js";
import { createMarkdownRenderer } from "../src/terminal-markdown.js";
import { createColorizer } from "../src/ui-helpers.js";
import { COMMAND_DETAILS } from "../src/repl-style.js";
import { createReplUI } from "../src/repl.js";

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// --- Desktop renderer reducers -------------------------------------------

test("a finished run settles its still-running steps and leaves others alone", () => {
  const entries = [
    { id: "step-1", role: "STEP", status: "running", turnId: "t1" },
    { id: "step-2", role: "STEP", status: "done", turnId: "t1" },
    { id: "step-3", role: "STEP", status: "running", turnId: "t2" },
  ];
  const settled = settleRunningSteps(entries, "t1");
  assert.equal(settled[0].status, "stopped");
  assert.equal(settled[1], entries[1]);
  assert.equal(settled[2].status, "running", "another run's step keeps running");
  assert.equal(settleRunningSteps(settled, "t1"), settled, "nothing to settle returns the same array");
});

test("activity entries are capped wherever they come from", () => {
  let activity = [];
  for (let index = 0; index < 450; index++) activity = appendCapped(activity, { id: index }, 200);
  assert.equal(activity.length, 200);
  assert.equal(activity[0].id, 250);
  assert.equal(activity.at(-1).id, 449);
});

test("grouping reuses unchanged turns so memoized turns skip re-rendering", () => {
  const you = { id: "you", role: "YOU", text: "hi" };
  const a = { id: "a", role: "EDITH", text: "done", turnId: "t1" };
  const b = { id: "b", role: "THINKING", text: "x", turnId: "t2" };
  const first = groupByTurn([you, a, b]);
  const streamed = { ...b, text: "xy" };
  const second = groupByTurn([you, a, streamed], first);
  assert.equal(second[0], first[0]);
  assert.equal(second[1], first[1], "the finished turn keeps the same group and entries array");
  assert.notEqual(second[2], first[2], "the streaming turn gets a new group");
  assert.deepEqual(second[2].entries, [streamed]);
});

test("while busy, /stop stops, known commands are refused and other text is a correction", () => {
  assert.equal(busyInputAction("/stop", COMMAND_DETAILS), "stop");
  assert.equal(busyInputAction("  /STOP ", COMMAND_DETAILS), "stop");
  assert.equal(busyInputAction("/new", COMMAND_DETAILS), "refuse");
  assert.equal(busyInputAction("/skills run x y", COMMAND_DETAILS), "refuse");
  assert.equal(busyInputAction("use the other file", COMMAND_DETAILS), "update");
  assert.equal(busyInputAction("/home/me/report.txt is the right one", COMMAND_DETAILS), "update");
});

// --- Desktop main-process UI ---------------------------------------------

function desktopHarness() {
  const events = [];
  const ui = createDesktopUI((event) => events.push(structuredClone(event)));
  return { ui, events };
}

test("streamed tokens are batched per entry and flushed before any other event", async () => {
  const { ui, events } = desktopHarness();
  const entry = ui.message("EDITH", "");
  for (const token of ["a", "b", "c"]) ui.append(entry, token);
  assert.deepEqual(events.map((event) => event.type), ["message"], "nothing is sent per token");
  ui.activity("next");
  assert.deepEqual(events.map((event) => event.type), ["message", "append", "activity"]);
  assert.equal(events[1].text, "abc");
  ui.append(entry, "d");
  await delay(APPEND_FLUSH_MS * 4);
  assert.deepEqual(events.at(-1), { type: "append", id: entry.id, text: "d" }, "a timer flushes the rest");
  ui.append(entry, "e");
  ui.close();
  assert.equal(events.at(-1).text, "e", "closing flushes pending text");
  assert.equal(entry.text, "abcde");
});

test("replay re-sends state, an open run and a pending prompt to a reloaded page", async () => {
  const { ui, events } = desktopHarness();
  ui.setMeta({ toolMode: "native" });
  ui.setState("Reading files", true);
  const approval = ui.confirmTool({ name: "test", args: {} });
  events.length = 0;
  ui.replay();
  const types = events.map((event) => event.type);
  assert.deepEqual(types, ["initialize", "meta", "reasoning-visible", "state", "message", "run-start", "prompt"]);
  assert.deepEqual(events[3], { type: "state", phase: "Reading files", busy: true });
  ui.answer(events.at(-1).id, "approve");
  assert.equal(await approval, true);
  assert.equal(types.includes("conversation") || types.includes("splash"), false);
});

// --- Desktop launcher ----------------------------------------------------

function fakeChild() {
  const child = new EventEmitter();
  child.exitCode = null; child.signalCode = null; child.connected = true;
  child.sent = []; child.kills = [];
  child.send = (message) => child.sent.push(message);
  child.kill = (signal) => { child.kills.push(signal); return true; };
  return child;
}

test("Ctrl+C asks Electron to quit gracefully and only force-kills after a grace period or a second signal", async () => {
  const quiet = { log: () => {} };
  const child = fakeChild();
  const windows = createGracefulStop(child, { ...quiet, platform: "win32", graceMs: 30 });
  windows.stop("SIGINT");
  assert.deepEqual(child.sent, [{ type: "edith:quit" }]);
  assert.deepEqual(child.kills, [], "no immediate TerminateProcess on Windows");
  await delay(60);
  assert.deepEqual(child.kills, ["SIGKILL"], "a hung app is killed after the grace period");

  const second = fakeChild();
  const repeat = createGracefulStop(second, { ...quiet, platform: "win32", graceMs: 10_000 });
  repeat.stop("SIGINT"); repeat.stop("SIGINT");
  assert.deepEqual(second.kills, ["SIGKILL"], "a second Ctrl+C forces it");
  repeat.dispose();

  const posix = fakeChild();
  const term = createGracefulStop(posix, { ...quiet, platform: "linux", graceMs: 10_000 });
  term.stop("SIGTERM");
  assert.deepEqual(posix.kills, ["SIGTERM"], "SIGTERM is forwarded where it is graceful");
  posix.exitCode = 0;
  term.dispose();
});

// --- Terminal screen -----------------------------------------------------

test("cached transcript rows match a full wrap after every append and on width changes", () => {
  const pieces = ["plain words ", "\x1b[36mcyan text that keeps going past the edge\x1b[0m\n", "宽字符宽字符宽字符\n",
    "\x1b[1mbold\nstill bold\x1b[0m after\n", "tab\there\n", "", "🙂🙂🙂🙂 emoji row\n", "no newline yet"];
  const cache = createRowCache();
  let transcript = "";
  for (let round = 0; round < 40; round++) {
    transcript += pieces[round % pieces.length];
    const width = round < 25 ? 17 : 11;
    for (const preview of ["", "partial preview", "ends\n"]) {
      const expected = terminalRows(transcript + preview, width);
      if ((transcript + preview).endsWith("\n")) expected.pop();
      const rows = cache.rows(transcript, preview, width);
      assert.deepEqual([...rows.committed, ...rows.tail], expected, `round ${round}, preview ${JSON.stringify(preview)}`);
      assert.equal(rows.length, expected.length);
    }
  }
  cache.reset();
  const rows = cache.rows("fresh\n", "", 17);
  assert.deepEqual([...rows.committed, ...rows.tail], terminalRows("fresh\n", 17).slice(0, -1));
});

test("screen text keeps trusted colors and drops bare control characters", () => {
  assert.equal(screenText("\x1b[36mok\x1b[0m\r\b\x07\x7fdone\x1b]0;title\x07\x1b[2J"), "\x1b[36mok\x1b[0mdone");
});

test("terminal replies and their live preview drop bare control characters", () => {
  let output = "";
  const previews = [];
  const renderer = createMarkdownRenderer(createColorizer(null), (text) => { output += text; }, (text) => previews.push(text));
  renderer.write("safe\rover\bwrite\x07\x7f\nnext\x07 line");
  assert.equal(output, "safeoverwrite\n");
  assert.equal(previews.at(-1), "next line");
  renderer.flush();
  assert.equal(output, "safeoverwrite\nnext line");
});

// --- REPL ----------------------------------------------------------------

function terminal(tty) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  stdin.isTTY = tty; stdout.isTTY = tty; stdout.columns = 80;
  let output = "";
  stdout.on("data", (chunk) => { output += chunk.toString(); });
  const ui = createReplUI({ stdin, stdout });
  return { ui, stdin, raw: () => output };
}

test("a bracketed multi-line paste is one submission in a terminal", async () => {
  const t = terminal(true);
  try {
    assert.match(t.raw(), /\x1b\[\?2004h/, "bracketed paste is enabled");
    const complete = t.ui.readLine();
    t.stdin.write("\x1b[200~first line\rsecond line\rthird line\r\x1b[201~");
    assert.equal(await complete, "first line\nsecond line\nthird line");
    const edited = t.ui.readLine();
    t.stdin.write("\x1b[200~alpha\rbeta\x1b[201~");
    t.stdin.write(" and more\r");
    assert.equal(await edited, "alpha\nbeta and more");
    const next = t.ui.readLine();
    t.stdin.write("typed\r");
    assert.equal(await next, "typed", "typing after a paste is unaffected");
  } finally { t.ui.close(); }
  assert.match(t.raw(), /\x1b\[\?2004l/, "bracketed paste is disabled on exit");
});

test("piped input keeps one submission per line", async () => {
  const t = terminal(false);
  try {
    t.stdin.write("one\ntwo\n");
    assert.equal(await t.ui.readLine(), "one");
    assert.equal(await t.ui.readLine(), "two");
    assert.doesNotMatch(t.raw(), /2004h/);
  } finally { t.ui.close(); }
});

test("a second Ctrl+C while stopping quits", () => {
  const t = terminal(true);
  try {
    const calls = [];
    t.ui.onCancel = (...args) => { calls.push(["cancel", ...args]); t.ui.setState("Stopping", true); };
    t.ui.onExit = () => calls.push(["exit"]);
    t.ui.setState("Working", true);
    t.stdin.write("\x03");
    assert.deepEqual(calls, [["cancel", true, "Ctrl+C"]]);
    t.stdin.write("\x03");
    assert.deepEqual(calls.at(-1), ["exit"]);
  } finally { t.ui.close(); }
});

test("EDITH does not take keyboard focus from someone who is typing", async () => {
  const policy = await import("../src/desktop/renderer/focus-policy.js");
  const field = (tagName, extra = {}) => ({ tagName, type: "", ...extra });
  const NOW = 1_000_000;

  // A prompt appears. Typing in a field that still works: focus stays there.
  assert.equal(policy.promptFocus({ active: field("INPUT", { type: "url" }), lastKeyAt: NOW - 50, now: NOW }), "stay");
  assert.equal(policy.promptFocus({ active: field("TEXTAREA"), lastKeyAt: 0, now: NOW }), "stay");
  // The message box was just disabled under the user's hands: the card gets
  // focus, where Space and Enter answer nothing.
  assert.equal(policy.promptFocus({ active: field("TEXTAREA", { disabled: true }), lastKeyAt: NOW - 200, now: NOW }), "card");
  assert.equal(policy.promptFocus({ active: field("BODY"), lastKeyAt: NOW - policy.TYPING_WINDOW_MS + 1, now: NOW }), "card");
  // A default button that refuses (Deny on a risky action) may still get focus: a stray Enter denies.
  assert.equal(policy.promptFocus({ active: field("TEXTAREA", { disabled: true }), lastKeyAt: NOW - 200, now: NOW, affirmative: false }), "button");
  assert.equal(policy.promptFocus({ active: field("INPUT", { type: "url" }), lastKeyAt: NOW - 200, now: NOW, affirmative: false }), "stay");
  // Nobody is typing: the prompt's default button, as before.
  assert.equal(policy.promptFocus({ active: field("BODY"), lastKeyAt: NOW - policy.TYPING_WINDOW_MS, now: NOW }), "button");
  assert.equal(policy.promptFocus({ active: null, lastKeyAt: 0, now: NOW }), "button");
  assert.ok(policy.ARM_DELAY_MS >= 300, "Approve stays inert long enough to cover a key already on its way down");

  // What counts as a field keystrokes go into.
  for (const typing of [field("INPUT"), field("INPUT", { type: "search" }), field("INPUT", { type: "password" }), field("TEXTAREA"), field("SELECT"), field("DIV", { isContentEditable: true })]) {
    assert.equal(policy.isTextEntry(typing), true, JSON.stringify(typing));
  }
  for (const other of [null, field("BODY"), field("BUTTON"), field("INPUT", { type: "checkbox" }), field("INPUT", { disabled: true }), field("TEXTAREA", { readOnly: true }), field("DIV")]) {
    assert.equal(policy.isTextEntry(other), false, JSON.stringify(other));
  }

  // A finished reply offers the message box focus.
  const composer = field("TEXTAREA");
  assert.equal(policy.mayTakeFocus(null), true);
  assert.equal(policy.mayTakeFocus(field("BODY")), true);
  assert.equal(policy.mayTakeFocus(composer, { ownField: composer }), true);
  assert.equal(policy.mayTakeFocus(field("INPUT", { type: "text" })), false, "a chat being renamed, the address bar");
  assert.equal(policy.mayTakeFocus({ tagName: "BUTTON", closest: (selector) => (selector.includes("dialog") ? {} : null) }), false, "the tour card");
  assert.equal(policy.mayTakeFocus({ tagName: "BUTTON", closest: () => null }), true);

  // Only keys that type something count as typing.
  const before = policy.lastTypedAt();
  for (const key of ["Shift", "Control", "Alt", "Meta", "Tab", "Escape"]) policy.noteKey({ key, target: field("TEXTAREA") }, NOW);
  policy.noteKey({ key: "Enter", target: field("BUTTON") }, NOW);
  assert.equal(policy.lastTypedAt(), before);
  policy.noteKey({ key: "a", target: field("TEXTAREA") }, NOW);
  assert.equal(policy.lastTypedAt(), NOW);
});
