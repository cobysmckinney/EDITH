// The terminal interface: what may answer a prompt, and giving the shell its
// screen back however the process ends.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { removeTreeSync } from "../src/core/remove-tree.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { createReplUI } from "../src/repl.js";
import { restoreOnExit, createRowCache, screenText, terminalRows } from "../src/terminal-screen.js";
import { terminalText } from "../src/ui-helpers.js";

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

// Both Orion and Node's readline check TERM. The fake terminal has cursor
// keys and supports erasing a line even when the test runner has neither.
process.env.TERM = "xterm-256color";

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

// --- #119: what may answer an approval ------------------------------------

const scoped = { allowAlways: true, alwaysScope: "writes in the current folder" };
const APPROVALS = {
  "a tool approval": [{ name: "write_file", args: { path: "a.txt" } }, {}],
  "a risky command": [{ name: "run_shell", args: { command: "rm -rf build" },
    risk: { findings: [{ kind: "delete", label: "Deletes files", detail: "rm -rf build" }] } }, {}],
  "a plan": [{ name: "propose_plan", args: { steps: 2 }, approval_text: "1. Delete the old build\n2. Rebuild", plan: true }, { plan: true }],
  "an approval that offers always": [{ name: "write_file", args: { path: "a.txt" } }, scoped],
};

for (const [kind, [tool, options]] of Object.entries(APPROVALS)) {
  test(`${kind} is not answered by a line entered before it appeared`, async () => {
    const t = terminal();
    try {
      t.ui.setState("Working", true);
      for (const early of ["y", "a", "Y"]) t.stdin.write(`${early}\r`);
      assert.equal(t.ui.pendingInput(), 3, "lines typed while busy are queued");
      const approval = t.ui.confirmTool(tool, options);
      assert.equal(await waiting(approval), true, "nothing typed since the prompt appeared: still asking");
      t.clock.time += READ_TIME_MS;
      t.stdin.write("n\r");
      assert.equal(await approval, false);
      assert.equal(t.ui.pendingInput(), 3, "the earlier lines stay queued for the next task");
      assert.equal(await t.ui.readLine(), "y");
    } finally { t.ui.close(); }
  });
}

test("an approval is answered by y or a typed after it appeared", async () => {
  const t = terminal();
  try {
    t.stdin.write("stray\r");
    const once = t.ui.confirmTool({ name: "write_file", args: {} });
    await turn();
    t.clock.time += READ_TIME_MS;
    t.stdin.write("y\r");
    assert.equal(await once, true);
    const always = t.ui.confirmTool({ name: "write_file", args: {} }, scoped);
    await turn();
    t.clock.time += READ_TIME_MS;
    t.stdin.write("a\r");
    assert.equal(await always, "always");
    assert.equal(await t.ui.readLine(), "stray");
  } finally { t.ui.close(); }
});

for (const rows of [undefined, 24]) {
  test(`a line still being typed when an approval appears is queued, not used as the answer (${rows ? "screen" : "line"} mode)`, async () => {
    const t = terminal({ rows });
    try {
      t.ui.setState("Working", true);
      t.stdin.write("read it carefull");
      const approval = t.ui.confirmTool({ name: "write_file", args: { path: "a.txt" } });
      // The screen draws on a frame timer.
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.match(t.text(), /Approve local operation\?/, "the request is shown without waiting for the line");
      t.clock.time += READ_TIME_MS;
      // The user finishes the word and presses Enter without looking up.
      t.stdin.write("y\r");
      assert.equal(await waiting(approval), true, "the end of a sentence does not approve");
      assert.equal(t.ui.pendingInput(), 1);
      t.clock.time += READ_TIME_MS;
      t.stdin.write("y\r");
      assert.equal(await approval, true);
      assert.equal(await t.ui.readLine(), "read it carefully", "the sentence is kept for the next task");
    } finally { t.ui.close(); }
  });
}

test("a lone y typed ahead without Enter cannot approve when Enter follows the prompt", async () => {
  const t = terminal();
  try {
    t.stdin.write("y");
    const approval = t.ui.confirmTool({ name: "write_file", args: {} });
    await turn();
    t.clock.time += READ_TIME_MS;
    t.stdin.write("\r");
    assert.equal(await waiting(approval), true);
    t.stdin.write("\r");
    assert.equal(await approval, false, "an empty answer denies");
    assert.equal(await t.ui.readLine(), "y");
  } finally { t.ui.close(); }
});

test("y in the first moment after an approval appears is asked again; n denies at once", async () => {
  const t = terminal();
  try {
    const approval = t.ui.confirmTool({ name: "write_file", args: {} }, scoped);
    await turn();
    t.clock.time += 599;
    t.stdin.write("y\r");
    assert.equal(await waiting(approval), true, "a key already on its way down does not approve");
    t.stdin.write("a\r");
    assert.equal(await waiting(approval), true, "the delay starts again with each asking");
    assert.match(t.text(), /too soon/i);
    t.clock.time += 600;
    t.stdin.write("y\r");
    assert.equal(await approval, true);

    const denied = t.ui.confirmTool({ name: "write_file", args: {} });
    await turn();
    t.stdin.write("n\r");
    assert.equal(await denied, false);
  } finally { t.ui.close(); }
});

test("the A key cannot save an unstated rule or make a one-time approval permanent", async () => {
  const t = terminal();
  try {
    for (const [tool, options] of [[{}, { allowAlways: true }], [{ reviewRequired: true }, scoped], [{ elevated: true }, scoped]]) {
      const approval = t.ui.confirmTool({ name: "write_file", args: {}, ...tool }, options);
      t.clock.time += READ_TIME_MS;
      t.stdin.write("a\r");
      assert.equal(await approval, false);
    }
    assert.doesNotMatch(t.text(), /a=always/);
  } finally { t.ui.close(); }
});

test("a password prompt does not take a line or a half-typed line entered before it appeared", async () => {
  const t = terminal();
  try {
    t.stdin.write("not a user name\r");
    t.stdin.write("half a sen");
    const credential = t.ui.requestCredential({ host: "server-1" });
    await turn();
    t.stdin.write("tence\r");
    await turn();
    t.stdin.write("CORP\\admin\r");
    await turn();
    t.stdin.write("secret-fixture\r");
    assert.deepEqual(await credential, { username: "CORP\\admin", password: "secret-fixture" });
    assert.equal(await t.ui.readLine(), "not a user name");
    assert.equal(await t.ui.readLine(), "half a sentence");
    assert.doesNotMatch(t.text(), /secret-fixture/);
  } finally { t.ui.close(); }
});

// #637: Ctrl+C at a prompt discards what was typed into it. Left in the line,
// a secret would be drawn in clear at the next prompt and sent on Enter.
for (const [name, options] of [["line mode", {}], ["the full screen", { rows: 24 }]]) {
  test(`Ctrl+C at a secret prompt leaves nothing typed behind (${name})`, async () => {
    const t = terminal(options);
    try {
      const secret = t.ui.ask("API key", true);
      await turn();
      // Left arrow: the cursor is not at the end of the line when it is cancelled.
      t.stdin.write("hunter2\x1b[D");
      await turn();
      t.stdin.write("\x03");
      await assert.rejects(secret, /Cancelled/);
      const next = t.ui.readLine();
      await turn();
      t.stdin.write("\r");
      assert.equal(await next, "");
      assert.doesNotMatch(t.text(), /hunter2|r2/);
    } finally { t.ui.close(); }
  });
}

test("a secret prompt cancelled by its signal leaves nothing typed behind", async () => {
  const t = terminal();
  try {
    const abort = new AbortController();
    const secret = t.ui.readLine("  Password: ", { signal: abort.signal, secret: true, fresh: true });
    await turn();
    t.stdin.write("hunter2\x1b[D\x1b[D");
    await turn();
    abort.abort();
    assert.equal(await secret, null);
    const next = t.ui.readLine();
    await turn();
    t.stdin.write("\r");
    assert.equal(await next, "");
    assert.doesNotMatch(t.text(), /hunter2|r2/);
  } finally { t.ui.close(); }
});

test("closing a hidden prompt discards its paste, undo history and cut text", async () => {
  for (const stop of ["cancel", "abort", "submit"]) {
    const t = terminal();
    try {
      const abort = new AbortController();
      const hidden = t.ui.readLine("Password", { secret: true, signal: abort.signal });
      t.stdin.write("cut-fixture\x15\x1b[200~paste-fixture\ntail-fixture\x1b[201~");
      if (stop === "cancel") t.ui.cancelModal();
      if (stop === "abort") abort.abort();
      if (stop === "submit") t.stdin.write("\r");
      assert.equal(await hidden, stop === "submit" ? "paste-fixture\ntail-fixture" : null);
      const next = t.ui.readLine();
      t.stdin.write("\x1f\x19next\r"); // undo, yank, then type
      assert.equal(await next, "next", stop);
      assert.doesNotMatch(t.text(), /fixture/);
    } finally { t.ui.close(); }
  }
});

test("cancelling during a paste discards the remainder up to paste-end", async () => {
  const t = terminal();
  try {
    const hidden = t.ui.readLine("Password", { secret: true });
    t.stdin.write("\x1b[200~start-fixture\npartial-fixture");
    t.ui.cancelModal();
    assert.equal(await hidden, null);
    const next = t.ui.readLine();
    t.stdin.write("tail-fixture\nlast-fixture\x1b[201~next\r");
    assert.equal(await next, "next");
    assert.doesNotMatch(t.text(), /fixture/);
  } finally { t.ui.close(); }
});

test("a hidden prompt waits its turn and keeps the ordinary input history", async () => {
  const t = terminal();
  try {
    const first = t.ui.readLine();
    t.stdin.write("draft");
    const secret = t.ui.readLine("Password", { secret: true });
    t.stdin.write("\r/stop\r");
    assert.equal(await first, "draft");
    assert.equal(await secret, "/stop");
    const next = t.ui.readLine();
    t.stdin.write("\x1b[A\r");
    assert.equal(await next, "draft");
    assert.doesNotMatch(t.text(), /\/stop/);
  } finally { t.ui.close(); }
});

test("cancelling a hidden prompt clears a partial piped line and preserves later input", async () => {
  const t = terminal({ tty: false });
  try {
    const hidden = t.ui.readLine("Password", { secret: true });
    t.stdin.write("partial-fixture");
    t.ui.cancelModal();
    assert.equal(await hidden, null);
    t.stdin.write("next\nfollowing\n");
    assert.equal(await t.ui.readLine(), "next");
    assert.equal(await t.ui.readLine(), "following");
    assert.equal(t.ui.pendingInput(), 0);
  } finally { t.ui.close(); }
});

test("piped input still answers prompts in order, with no delay", async () => {
  const t = terminal({ tty: false });
  try {
    t.stdin.write("y\nn\n");
    assert.equal(t.ui.pendingInput(), 2);
    assert.equal(await t.ui.confirmTool({ name: "write_file", args: {} }), true);
    assert.equal(await t.ui.confirmTool({ name: "write_file", args: {} }), false);
  } finally { t.ui.close(); }
});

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
      removeTreeSync(home, { maxRetries: 5 });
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

test("terminal output strips untrusted escape controls but keeps Orion colors", () => {
  const input = "hello\x1b]0;malicious title\x07\x1b[2J\x1b[31mred\x1b[0m\x1b[999m";
  assert.equal(terminalText(input), "hellored".replace("red", "\x1b[31mred\x1b[0m"));
});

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

// #679: a two-cell character counted as one overflows its row, and the
// overflow is erased when the next row is drawn.
test("two-cell characters outside the basic plane wrap at half the width", () => {
  const WIDE = {
    "CJK Extension B (U+20BB7)": "\u{20BB7}",
    "CJK Extension G (U+30000)": "\u{30000}",
    "a vertical form (U+FE10)": "\uFE10",
    "a CJK compatibility form (U+FE30)": "\uFE30",
    "a small form variant (U+FE50)": "\uFE50",
    "Hangul Jamo Extended-A (U+A960)": "\uA960",
    "a historic kana (U+1B000)": "\u{1B000}",
    "a fullwidth sign (U+FFE5)": "\uFFE5",
    "a basic-plane ideograph (U+5409)": "\u5409",
  };
  const plain = (rows) => rows.map((row) => stripVTControlCharacters(row));
  for (const [name, character] of Object.entries(WIDE)) {
    assert.deepEqual(plain(terminalRows(character.repeat(12), 8)), Array(3).fill(character.repeat(4)), name);
  }
  // One cell each: Latin, box drawing, a halfwidth katakana.
  for (const character of ["a", "\u2500", "\uFF76"]) {
    assert.deepEqual(plain(terminalRows(character.repeat(12), 8)), [character.repeat(8), character.repeat(4)]);
  }
});

test("the screen's input row keeps wide characters inside the terminal's width", async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  stdin.isTTY = true; stdout.isTTY = true; stdout.columns = 21; stdout.rows = 24;
  let output = "";
  stdout.on("data", (chunk) => { output += chunk.toString(); });
  const ui = createReplUI({ stdin, stdout, host: fakeHost() });
  try {
    ui.readLine();
    await turn();
    output = "";
    stdin.write("\u{20BB7}".repeat(30));
    await new Promise((resolve) => setTimeout(resolve, 50));
    const inputRows = stripVTControlCharacters(output).split("\n").filter((row) => row.includes("\u{20BB7}"));
    const lastRow = output.slice(output.lastIndexOf("\x1b[24;1H"));
    const drawn = [...stripVTControlCharacters(lastRow)].filter((character) => character === "\u{20BB7}").length;
    assert(inputRows.length > 0 && drawn > 0);
    assert(4 + drawn * 2 <= 20, `${drawn} two-cell characters after a 4-cell prompt in 20 columns`);
  } finally { ui.close(); }
});

test("screen text keeps trusted colors and drops bare control characters", () => {
  assert.equal(screenText("\x1b[36mok\x1b[0m\r\b\x07\x7fdone\x1b]0;title\x07\x1b[2J"), "\x1b[36mok\x1b[0mdone");
});
