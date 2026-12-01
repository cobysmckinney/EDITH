import test, { mock } from "node:test";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { syncBuiltinESMExports } from "node:module";

// runPowerShellScript needs powershell.exe, so a fake child process stands in
// for it: it writes the given output and exits with the given code.
function fakeChild({ stdout = "", stderr = "", code = 0 }) {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.killed = false;
  child.kill = () => { child.killed = true; };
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
  assert.match(ok.spawn.mock.calls[0].arguments[0], /^[A-Z]:\\.*\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/i);
  assert.deepEqual(ok.spawn.mock.calls[0].arguments[1].slice(0, 6),
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand"]);

  assert.deepEqual((await run({ stderr: "  boom  ", code: 1 })).result, { error: "boom" });
  assert.deepEqual((await run({ code: 2 })).result, { error: "powershell exited with code 2" });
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
