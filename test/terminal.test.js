// The terminal interface: what may answer a prompt, and giving the shell its
// screen back however the process ends.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { createReplUI } from "../src/repl.js";
import { restoreOnExit } from "../src/terminal-screen.js";

const LEAVE_SCREEN = "\x1b[?1049l";
const PASTE_OFF = "\x1b[?2004l";
const count = (text, part) => text.split(part).length - 1;

// A stand-in for `process`: events, plus the two calls the exit hook makes.
function fakeHost() {
  const host = new EventEmitter();
  host.pid = 4242;
  host.killed = [];
  host.exits = [];
  host.kill = (pid, signal) => { host.killed.push([pid, signal]); };
  host.exit = (code) => { host.exits.push(code); };
  return host;
}

// A fake terminal. `tty: false` is piped input; `rows` enables the screen.
function terminal({ tty = true, rows } = {}) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  stdin.isTTY = tty; stdout.isTTY = tty; stdout.columns = 80; stdout.rows = rows;
  let output = "";
  stdout.on("data", (chunk) => { output += chunk.toString(); });
  const clock = { time: 1_000_000 };
  const host = fakeHost();
  const ui = createReplUI({ stdin, stdout, now: () => clock.time, host });
  return { ui, stdin, host, clock, raw: () => output, text: () => stripVTControlCharacters(output) };
}

const turn = () => new Promise((resolve) => setImmediate(resolve));
// Whether a promise is still unsettled after everything queued has run.
async function waiting(promise) {
  let settled = false;
  promise.then(() => { settled = true; }, () => { settled = true; });
  await turn();
  return !settled;
}
const READ_TIME_MS = 1_000;

// --- #197: the shell gets its screen back however the process ends ---------

test("the exit hook restores once on exit and is removed by an orderly close", () => {
  const host = fakeHost();
  let restored = 0;
  restoreOnExit(() => { restored++; }, host);
  host.emit("exit", 1);
  host.emit("exit", 1);
  assert.equal(restored, 1);
  assert.equal(host.listenerCount("exit"), 0);
  assert.equal(host.listenerCount("SIGTERM"), 0);

  const closed = fakeHost();
  const unhook = restoreOnExit(() => { restored++; }, closed);
  unhook();
  closed.emit("exit", 0);
  closed.emit("SIGTERM");
  assert.equal(restored, 1, "nothing left to restore after close");
  assert.deepEqual(closed.killed, []);
});

test("a signal nobody else handles restores, then is raised again unchanged", () => {
  const host = fakeHost();
  const order = [];
  host.kill = (pid, signal) => { order.push(["kill", pid, signal, host.listenerCount(signal)]); };
  restoreOnExit(() => { order.push(["restore"]); }, host);
  host.emit("SIGTERM");
  assert.deepEqual(order, [["restore"], ["kill", 4242, "SIGTERM", 0]], "restored first, then re-raised with no listener left to stop it");
  host.emit("exit", 0);
  assert.equal(order.length, 2, "not restored a second time");
});

test("a signal the platform cannot raise again ends the process with the signal's exit code", () => {
  const host = fakeHost();
  host.kill = () => { throw Object.assign(new Error("kill ENOSYS"), { code: "ENOSYS" }); };
  let restored = 0;
  restoreOnExit(() => { restored++; }, host);
  host.emit("SIGINT");
  assert.equal(restored, 1);
  assert.deepEqual(host.exits, [130]);
});

test("a signal another listener handles is left to it, whichever was added first", () => {
  for (const hookFirst of [true, false]) {
    const host = fakeHost();
    let restored = 0, handled = 0;
    const handle = () => { handled++; };
    if (!hookFirst) host.once("SIGTERM", handle);
    restoreOnExit(() => { restored++; }, host);
    if (hookFirst) host.once("SIGTERM", handle);
    host.emit("SIGTERM");
    assert.deepEqual([restored, handled, host.killed.length], [0, 1, 0], "the clean shutdown owns the first signal");
    host.emit("SIGTERM");
    assert.deepEqual([restored, host.killed.length], [1, 1], "a second signal, with that listener gone, ends the process");
  }
});

test("a failing restore does not replace the reason the process is ending", () => {
  const host = fakeHost();
  restoreOnExit(() => { throw new Error("stdout is gone"); }, host);
  assert.doesNotThrow(() => host.emit("exit", 1));
});

test("two terminals in one process both restore on an unhandled signal", () => {
  const host = fakeHost();
  let restored = 0;
  restoreOnExit(() => { restored++; }, host);
  restoreOnExit(() => { restored++; }, host);
  host.emit("SIGHUP");
  assert.equal(restored, 2);
  assert.equal(host.killed.length, 2);
});

for (const rows of [undefined, 24]) {
  test(`the terminal modes are restored when the process exits without a close (${rows ? "screen" : "line"} mode)`, () => {
    const t = terminal({ rows });
    assert.match(t.raw(), /\x1b\[\?2004h/);
    assert.equal(t.raw().includes("\x1b[?1049h"), Boolean(rows));
    t.host.emit("exit", 1);
    assert.equal(count(t.raw(), PASTE_OFF), 1);
    assert.equal(count(t.raw(), LEAVE_SCREEN), rows ? 1 : 0);
    t.ui.close();
    assert.equal(count(t.raw(), PASTE_OFF), 1, "close after the exit hook does not restore twice");
    assert.equal(count(t.raw(), LEAVE_SCREEN), rows ? 1 : 0);
  });
}

test("an orderly close restores once and leaves no hook on the process", () => {
  const t = terminal({ rows: 24 });
  assert.equal(t.host.listenerCount("exit"), 1);
  t.ui.close();
  assert.equal(count(t.raw(), PASTE_OFF), 1);
  assert.equal(count(t.raw(), LEAVE_SCREEN), 1);
  assert.deepEqual(t.host.eventNames(), [], "no exit or signal listener is left behind");
  t.host.emit("exit", 0);
  assert.equal(count(t.raw(), LEAVE_SCREEN), 1);
});

test("piped sessions change no terminal mode and hook nothing", () => {
  const t = terminal({ tty: false });
  try {
    assert.deepEqual(t.host.eventNames(), []);
    assert.equal(t.raw().includes("\x1b[?"), false);
  } finally { t.ui.close(); }
});

// A real process that opens the terminal interface on its own stdout (made to
// look like a terminal) and then ends in the given way.
function runFixture(ending, { signal } = {}) {
  const home = mkdtempSync(join(tmpdir(), "edith-terminal-"));
  const program = `
    import { PassThrough } from "node:stream";
    import { createReplUI } from "./src/repl.js";
    const stdin = new PassThrough();
    stdin.isTTY = true;
    Object.assign(process.stdout, { isTTY: true, columns: 80, rows: 24 });
    const ui = createReplUI({ stdin });
    ${ending}
  `;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", program], {
      cwd: process.cwd(), env: { ...process.env, HOME: home, USERPROFILE: home, TERM: "xterm-256color" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "", stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
      if (signal && stderr.includes("ready")) { child.kill(signal); signal = null; }
    });
    child.on("error", reject);
    child.on("close", (code, killedBy) => {
      rmSync(home, { recursive: true, force: true });
      resolve({ code, killedBy, stdout, stderr });
    });
  });
}

function assertRestoredOnce(run) {
  assert.match(run.stdout, /\x1b\[\?1049h/, "the fixture entered the alternate screen");
  assert.equal(count(run.stdout, LEAVE_SCREEN), 1, "left the alternate screen once");
  assert.equal(count(run.stdout, PASTE_OFF), 1, "turned bracketed paste off once");
}

test("a process that dies from an uncaught error restores the terminal and still reports the error", async () => {
  const run = await runFixture('setTimeout(() => { throw new Error("fixture crash"); }, 10);');
  assertRestoredOnce(run);
  assert.equal(run.code, 1);
  assert.match(run.stderr, /Error: fixture crash/);
});

test("a process that dies from an unhandled rejection restores the terminal and still reports the error", async () => {
  const run = await runFixture('setTimeout(() => { Promise.reject(new Error("fixture rejection")); }, 10);');
  assertRestoredOnce(run);
  assert.equal(run.code, 1);
  assert.match(run.stderr, /Error: fixture rejection/);
});

test("process.exit keeps its code and restores the terminal", async () => {
  const run = await runFixture("setTimeout(() => process.exit(3), 10);");
  assertRestoredOnce(run);
  assert.equal(run.code, 3);
});

test("a process that simply ends, with or without closing the interface, restores once", async () => {
  for (const ending of ["", "ui.close();"]) {
    const run = await runFixture(ending);
    assertRestoredOnce(run);
    assert.equal(run.code, 0, run.stderr);
  }
});

// Windows cannot deliver these signals to a child process (kill() there ends
// it outright), so the real-signal runs are for Linux and macOS.
const posixOnly = { skip: process.platform === "win32" && "signals cannot be sent to a child process on Windows" };
const STAY_ALIVE = 'const alive = setInterval(() => {}, 1000); console.error("ready");';

test("a signal nobody handles restores the terminal and still ends the process by that signal", posixOnly, async () => {
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) {
    const run = await runFixture(STAY_ALIVE, { signal });
    assertRestoredOnce(run);
    assert.equal(run.killedBy, signal, `${signal}: ${run.stderr}`);
  }
});

test("a signal the program handles shuts down its own way and restores once", posixOnly, async () => {
  const run = await runFixture(`${STAY_ALIVE} process.once("SIGTERM", () => { clearInterval(alive); ui.close(); process.exitCode = 7; });`,
    { signal: "SIGTERM" });
  assertRestoredOnce(run);
  assert.equal(run.code, 7);
  assert.equal(run.killedBy, null);
});
