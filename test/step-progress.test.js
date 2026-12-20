// Live output of running steps: the bounded tail, the per-step throttle,
// the desktop UI event, the replay buffer, the renderer store and the shell
// and ssh producers. The output is for the user's view only.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { fixtureHome } from "./helpers/fixture-home.js";

const { home: fixture } = fixtureHome("step-progress");

const { appendTail, cleanProgressText, createProgressThrottle, LIVE_TAIL_CHARS, LIVE_TAIL_LINES, PROGRESS_INTERVAL_MS } = await import("../src/desktop/step-progress.js");
const { createDesktopUI } = await import("../src/desktop/ui.js");
const { createReplayBuffer } = await import("../src/desktop/chats.js");
const { createChat, applyChatEvent } = await import("../src/desktop/renderer/chat-store.js");
const { settleRunningSteps } = await import("../src/desktop/renderer/turns.js");
const { runShellTool, liveShellOutput } = await import("../src/shell.js");
const { runRemote, prefixLines } = await import("../src/remote.js");
const { liveOutput } = await import("../src/agent/tool-dispatch.js");
const { createHeadlessUI } = await import("../src/headless-ui.js");
const { diagnosticEvents } = await import("../src/diagnostics.js");

// A clock and timers the test advances by hand.
function fakeTimers() {
  let time = 1_000;
  const timers = new Set();
  return {
    now: () => time,
    setTimer: (fn, ms) => { const timer = { at: time + ms, fn }; timers.add(timer); return timer; },
    clearTimer: (timer) => timers.delete(timer),
    advance(ms) {
      time += ms;
      for (const timer of [...timers].sort((a, b) => a.at - b.at)) {
        if (timer.at <= time) { timers.delete(timer); timer.fn(); }
      }
    },
    get pending() { return timers.size; },
  };
}

test("the live tail keeps the last lines and characters, as plain text", () => {
  const lines = Array.from({ length: 100 }, (_, i) => `line ${i}`).join("\n");
  const tail = appendTail("", lines);
  assert.equal(tail.split("\n").length, LIVE_TAIL_LINES);
  assert.equal(tail.split("\n").at(-1), "line 99");
  const long = appendTail("", "x".repeat(LIVE_TAIL_CHARS * 3));
  assert.equal(long.length, LIVE_TAIL_CHARS);
  // Chunks join across borders; CRLF is a newline.
  assert.equal(appendTail(appendTail("", "hel"), "lo\r\nworld"), "hello\nworld");
  // A carriage return rewrites the line (progress bars).
  assert.equal(appendTail("", "10%\r50%\r100%\ndone"), "100%\ndone");
  assert.equal(appendTail(appendTail("", "10%\r"), "20%"), "20%");
  // ANSI colors and control characters never reach the view.
  assert.equal(cleanProgressText("\x1b[31mred\x1b[0m\x07 bell\x00"), "red bell");
  assert.equal(appendTail("", "\x1b]0;title\x07ok\x1b[2K"), "ok");
});

test("the throttle sends at most one update per step per interval, bounded", () => {
  const clock = fakeTimers();
  const sent = [];
  const throttle = createProgressThrottle((key, text) => sent.push([key, text]), { ...clock, maxChars: 50 });
  throttle.push(1, "a");
  assert.deepEqual(sent, [[1, "a"]], "the first chunk goes out at once");
  for (let i = 0; i < 100; i++) throttle.push(1, "b");
  throttle.push(2, "other step");
  assert.deepEqual(sent.slice(1), [[2, "other step"]], "steps are throttled independently");
  clock.advance(PROGRESS_INTERVAL_MS - 1);
  assert.equal(sent.length, 2);
  clock.advance(1);
  assert.equal(sent.length, 3);
  assert.deepEqual(sent[2], [1, "b".repeat(50)], "pending text keeps only its last maxChars");
  // Over one simulated second of constant output: at most ten updates.
  const before = sent.length;
  for (let ms = 0; ms < 1_000; ms += 5) { throttle.push(1, "c"); clock.advance(5); }
  assert.ok(sent.length - before <= 1_000 / PROGRESS_INTERVAL_MS + 1, `${sent.length - before} updates`);
  // A finished step's pending text is dropped, not sent.
  throttle.push(1, "late");
  throttle.drop(1);
  clock.advance(PROGRESS_INTERVAL_MS * 2);
  assert.ok(!sent.some(([, text]) => text.includes("late")));
  assert.equal(clock.pending, 0);
});

test("desktop UI: step-progress names the running step and stops at its finish", async () => {
  const events = [];
  const ui = createDesktopUI((event) => events.push(structuredClone(event)));
  const tool = { name: "run_shell", args: { command: "build" } };
  ui.toolProgress(tool, "before start");
  ui.toolStarted(tool);
  const start = events.find((event) => event.type === "step-start");
  ui.toolProgress(tool, "\x1b[32mcompiling\x1b[0m\n");
  ui.toolProgress(tool, "linking\n");
  await new Promise((resolve) => setTimeout(resolve, PROGRESS_INTERVAL_MS + 50));
  const progress = events.filter((event) => event.type === "step-progress");
  assert.deepEqual(progress.map((event) => event.id), progress.map(() => start.id));
  assert.equal(progress.map((event) => event.text).join(""), "compiling\nlinking\n");
  ui.toolProgress(tool, "pending at finish");
  ui.toolFinished(tool, { exit_code: 0, stdout: "compiling\nlinking\n", stderr: "" });
  ui.toolProgress(tool, "after finish");
  await new Promise((resolve) => setTimeout(resolve, PROGRESS_INTERVAL_MS + 50));
  const all = JSON.stringify(events);
  assert.doesNotMatch(all, /before start|pending at finish|after finish/);
  assert.equal(events.at(-1).type, "step-finish");
  assert.doesNotMatch(JSON.stringify(diagnosticEvents()), /compiling|linking/);
  ui.close();
});

test("headless runs and the dispatcher's callback accept progress without effect", () => {
  const headless = createHeadlessUI();
  assert.doesNotThrow(() => headless.toolProgress({ name: "run_shell" }, "text"));
  assert.equal(headless.transcript.length, 0);
  const seen = [];
  const tool = { name: "run_shell" };
  liveOutput({ toolProgress: (t, text) => seen.push([t, text]) }, tool)("chunk");
  liveOutput({ toolProgress: () => { throw new Error("view gone"); } }, tool)("chunk");
  liveOutput({}, tool)("chunk");
  liveOutput({ toolProgress: (t, text) => seen.push([t, text]) }, tool)(42);
  assert.deepEqual(seen, [[tool, "chunk"]]);
});

test("replay keeps one bounded tail per running step, after the other events", () => {
  const buffer = createReplayBuffer({ events: 10, chars: 100_000 });
  buffer.push({ type: "step-start", id: 1, label: "Running · a", seq: 1 });
  for (let i = 0; i < 500; i++) buffer.push({ type: "step-progress", id: 1, text: `out ${i}\n`, seq: 2 + i });
  buffer.push({ type: "step-start", id: 2, label: "Running · b", seq: 600 });
  buffer.push({ type: "step-progress", id: 2, text: "b output", seq: 601 });
  let view = buffer.view();
  assert.equal(view.truncated, false, "progress never pushes events out of the budget");
  assert.deepEqual(view.events.map((event) => event.type), ["step-start", "step-start", "step-progress", "step-progress"]);
  const tail = view.events[2].text;
  assert.ok(tail.length <= LIVE_TAIL_CHARS && tail.split("\n").length <= LIVE_TAIL_LINES);
  assert.match(tail, /out 499\n$/);
  buffer.push({ type: "step-finish", id: 1, ok: true, summary: "", detail: "", seq: 602 });
  view = buffer.view();
  assert.deepEqual(view.events.filter((event) => event.type === "step-progress").map((event) => event.id), [2]);
  buffer.push({ type: "finished", outcome: "Finished", seq: 603 });
  assert.ok(!buffer.view().events.some((event) => event.type === "step-progress"));
});

test("the renderer store shows a running step's tail and replaces it with the result", () => {
  let chat = applyChatEvent(createChat("chat-000000000001"), { type: "run-start", seq: 1 }, 1);
  chat = applyChatEvent(chat, { type: "step-start", id: 7, label: "Running · build" }, 2);
  chat = applyChatEvent(chat, { type: "step-progress", id: 7, text: Array.from({ length: 60 }, (_, i) => `l${i}`).join("\n") }, 3);
  chat = applyChatEvent(chat, { type: "step-progress", id: 7, text: "\nlast" }, 4);
  let step = chat.entries.find((entry) => entry.id === "step-7");
  assert.equal(step.live.split("\n").length, LIVE_TAIL_LINES);
  assert.equal(step.live.split("\n").at(-1), "last");
  // Malformed or unknown events change nothing.
  for (const event of [{ id: 7, text: 5 }, { id: "7", text: "x" }, { id: 99, text: "x" }, { id: 7, text: "" }]) {
    assert.equal(applyChatEvent(chat, { type: "step-progress", ...event }, 5), chat);
  }
  chat = applyChatEvent(chat, { type: "step-finish", id: 7, ok: true, summary: "exit 0", detail: "final", duration_ms: 10 }, 6);
  step = chat.entries.find((entry) => entry.id === "step-7");
  assert.equal(step.live, undefined);
  assert.equal(step.detail, "final");
  assert.equal(applyChatEvent(chat, { type: "step-progress", id: 7, text: "late" }, 7), chat, "a finished step ignores progress");
  // A step stopped without a result keeps what it showed as its details.
  const stopped = settleRunningSteps([{ id: "step-8", role: "STEP", status: "running", turnId: "t", live: "partial" }], "t");
  assert.deepEqual([stopped[0].status, stopped[0].detail, stopped[0].live], ["stopped", "partial", undefined]);
});

function fakeChild() {
  const child = new EventEmitter();
  child.pid = 4321;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => {};
  return child;
}

test("run_shell does not kill a finished shell while waiting for the last output", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const child = fakeChild();
  const calls = [];
  const controller = new AbortController();
  const promise = runShellTool({ command: "Write-Output example", timeout_ms: 200, cwd: fixture }, { signal: controller.signal },
    { platform: "win32", spawn: exe => { calls.push(exe); return calls.length === 1 ? child : new EventEmitter(); } });
  child.emit("exit", 0, null);
  t.mock.timers.tick(300);
  controller.abort();
  child.stdout.write("last line");
  child.emit("close", 0, null);
  const result = await promise;
  assert.equal(calls.length, 1);
  assert.equal(result.error, undefined);
  assert.equal(result.stdout, "last line");
});

test("run_shell closes inherited output pipes when a cancelled process never exits", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const child = fakeChild();
  const killer = new EventEmitter();
  const controller = new AbortController();
  const promise = runShellTool({ command: "Write-Output example", cwd: fixture }, { signal: controller.signal },
    { platform: "win32", spawn: exe => exe.endsWith("taskkill.exe") ? killer : child });
  child.stdout.write("before cancellation");
  controller.abort();
  killer.emit("close", 0);
  t.mock.timers.tick(5_000);
  const result = await promise;
  assert.equal(result.cancelled, true);
  assert.equal(result.stdout, "before cancellation");
  assert.equal(child.stdout.destroyed, true);
  assert.equal(child.stderr.destroyed, true);
});

test("run_shell streams stdout and stderr to onOutput and keeps the result unchanged", async () => {
  const child = fakeChild();
  const live = [];
  const promise = runShellTool({ command: "build", cwd: fixture }, { onOutput: (text) => live.push(text) },
    { platform: "linux", spawn: () => child });
  child.stdout.write("step one\n");
  child.stderr.write("warning\n");
  child.stdout.write("step two\n");
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(live, ["step one\n", "warning\n", "step two\n"]);
  child.stdout.end(); child.stderr.end();
  child.emit("close", 0, null);
  const result = await promise;
  assert.equal(result.stdout, "step one\nstep two\n");
  assert.equal(result.stderr, "warning\n");
  assert.equal(result.exit_code, 0);
  assert.ok(!("onOutput" in result));
});

test("a failing onOutput never affects the command, and CLIXML stderr stays out of the view", async () => {
  const child = fakeChild();
  const promise = runShellTool({ command: "build", cwd: fixture }, { onOutput: () => { throw new Error("view gone"); } },
    { platform: "linux", spawn: () => child });
  child.stdout.write("ok\n");
  child.stdout.end(); child.stderr.end();
  child.emit("close", 0, null);
  assert.equal((await promise).stdout, "ok\n");
  const seen = [];
  const forward = liveShellOutput((text) => seen.push(text));
  forward("stdout", "visible\n");
  forward("stderr", "#< CLIXML\r\n<Objs Version=\"1.1.0.1\">");
  forward("stderr", "<S S=\"Error\">boom</S></Objs>");
  assert.deepEqual(seen, ["visible\n"]);
  assert.doesNotThrow(() => liveShellOutput(undefined)("stdout", "x"));
});

test("run_remote streams ssh output with a host prefix when several hosts run", async () => {
  const hosts = { hosts: [
    { name: "web1", address: "web1.example.invalid", transport: "ssh", tags: [] },
    { name: "web2", address: "web2.example.invalid", transport: "ssh", tags: [] },
  ] };
  const live = [];
  const ssh = async (host, _command, options) => {
    options.onOutput?.(`${host.name} starting\nhal`);
    options.onOutput?.("f done\n");
    return { host: host.name, output: "ok", exit_code: 0, duration_ms: 1 };
  };
  const result = await runRemote({ hosts: ["web1", "web2"], command: "uptime" }, { ssh, hosts: hosts.hosts, onOutput: (text) => live.push(text) });
  assert.equal(result.summary.ok, 2, JSON.stringify(result));
  const text = live.join("");
  assert.match(text, /\[web1\] web1 starting\n\[web1\] half done\n/);
  assert.match(text, /\[web2\] web2 starting\n\[web2\] half done\n/);
  assert.ok(!JSON.stringify(result).includes("starting"), "live output is not part of the result");
  const single = [];
  prefixLines((text) => single.push(text), "")("raw");
  assert.deepEqual(single, ["raw"]);
});

test("a subagent's running step gets its own progress, under its own id", async () => {
  const events = [];
  const ui = createDesktopUI((event) => events.push(structuredClone(event)));
  const delegation = { name: "delegate_task", args: { agent: "worker", task: "build" } };
  const inner = { name: "run_shell", args: { command: "make" } };
  ui.toolStarted(delegation);
  ui.toolStarted(inner, { parent: delegation, agent: "worker" });
  ui.toolProgress(inner, "inner output");
  const [, child] = events.filter((event) => event.type === "step-start");
  const progress = events.find((event) => event.type === "step-progress");
  assert.deepEqual([progress.id, progress.text, child.agent], [child.id, "inner output", "worker"]);
  ui.close();
});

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
