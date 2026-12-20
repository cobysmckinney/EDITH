import test, { mock } from "node:test";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { syncBuiltinESMExports } from "node:module";

// runPowerShellScript needs powershell.exe, so a fake child process stands in
// for it: it writes the given output and exits with the given code.
function manualChild() {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.killed = false;
  child.kill = () => { child.killed = true; };
  return child;
}

function fakeChild({ stdout = "", stderr = "", code = 0 }) {
  const child = manualChild();
  setImmediate(() => {
    child.stdout.end(stdout);
    child.stderr.end(stderr);
    setImmediate(() => child.emit("close", child.killed ? null : code));
  });
  return child;
}

async function run(output, ...args) {
  const spawn = mock.method(childProcess, "spawn", () => fakeChild(output));
  syncBuiltinESMExports();
  try {
    const { runPowerShellScript } = await import("../src/powershell-run.js");
    return { result: await runPowerShellScript("Write-Output ok", ...args), spawn };
  } finally { spawn.mock.restore(); syncBuiltinESMExports(); }
}

test("runPowerShellScript returns stdout, reports stderr on failure, and stops on oversized output", async () => {
  const ok = await run({ stdout: "ok\n" });
  assert.deepEqual(ok.result, { stdout: "ok\n" });
  // The resolver's PowerShell, by full path (never a bare name a planted file could answer).
  const { powerShellPath } = await import("../src/windows-system.js");
  assert.equal(ok.spawn.mock.calls[0].arguments[0], powerShellPath());
  assert.match(ok.spawn.mock.calls[0].arguments[0], /^[A-Z]:\\.+\\(pwsh|powershell)\.exe$/i);
  // PowerShell 7 sends no telemetry and checks for no update.
  assert.equal(ok.spawn.mock.calls[0].arguments[2].env.POWERSHELL_TELEMETRY_OPTOUT, "1");
  assert.equal(ok.spawn.mock.calls[0].arguments[2].env.POWERSHELL_UPDATECHECK, "Off");
  assert.deepEqual(ok.spawn.mock.calls[0].arguments[1].slice(0, 6),
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand"]);

  assert.deepEqual((await run({ stderr: "  boom  ", code: 1 })).result, { error: "boom" });
  assert.deepEqual((await run({ code: 2 })).result, { error: "powershell exited with code 2" });
  assert.deepEqual((await run({ code: null })).result, { error: "PowerShell ended without an exit code.", outcome_unknown: true });
  assert.deepEqual((await run({ stdout: "x".repeat(16_001) })).result,
    { error: "PowerShell output exceeded its limit.", outcome_unknown: true });
  assert.deepEqual((await run({ stderr: "y".repeat(16_001), code: 1 })).result,
    { error: "PowerShell output exceeded its limit.", outcome_unknown: true });
});

test("runPowerShellScript does not start when already cancelled", async () => {
  const controller = new AbortController();
  controller.abort();
  const { result, spawn } = await run({}, 10_000, controller.signal);
  assert.deepEqual(result, { error: "PowerShell operation cancelled.", not_executed: true });
  assert.equal(spawn.mock.callCount(), 0);
});

async function controlledRun(t) {
  const { runPowerShellScript } = await import("../src/powershell-run.js");
  const child = manualChild();
  const spawn = mock.method(childProcess, "spawn", () => child);
  syncBuiltinESMExports();
  t.after(() => { spawn.mock.restore(); syncBuiltinESMExports(); });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const controller = new AbortController();
  const result = runPowerShellScript("Write-Output ok", 200, controller.signal);
  return { child, result, controller };
}

test("a script that exited before its deadline keeps the last output from its pipes", async (t) => {
  const { child, result } = await controlledRun(t);
  child.emit("exit", 0);
  t.mock.timers.tick(300);
  child.stdout.write("ok\n");
  child.emit("close", 0);
  assert.deepEqual(await result, { stdout: "ok\n" });
});

test("Stop after exit cannot cancel a completed script while a pipe is open", async (t) => {
  const { child, result, controller } = await controlledRun(t);
  child.emit("exit", 0);
  controller.abort();
  t.mock.timers.tick(1_100);
  assert.deepEqual(await result, { stdout: "" });
  assert.ok(child.stdout.destroyed && child.stderr.destroyed);
});

test("output limits still apply while the last bytes drain after exit", async (t) => {
  const { child, result } = await controlledRun(t);
  child.emit("exit", 0);
  child.stdout.write("x".repeat(16_001));
  child.emit("close", 0);
  assert.deepEqual(await result, { error: "PowerShell output exceeded its limit.", outcome_unknown: true });
});

test("a stopped script that never exits cannot hold the caller or pipes forever", async (t) => {
  const { child, result, controller } = await controlledRun(t);
  controller.abort();
  t.mock.timers.tick(6_000);
  const outcome = await Promise.race([result, new Promise((resolve) => { setImmediate(resolve); })]);
  assert.equal(outcome?.outcome_unknown, true);
  assert.match(outcome.error, /cancelled/);
  assert.ok(child.stdout.destroyed && child.stderr.destroyed);
});
