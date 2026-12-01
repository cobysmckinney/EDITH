import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { killProcessTree, stopChildTree } from "../src/process-tree.js";
import { windowsSystemTool } from "../src/windows-system.js";

function fakeSpawn(code, calls) {
  return (command, args) => {
    calls.push([command, ...args]);
    const killer = new EventEmitter();
    setImmediate(() => killer.emit("close", code));
    return killer;
  };
}

test("on Windows the tree is walked by taskkill before the parent is touched", async () => {
  const calls = [];
  let killed = 0;
  const child = { pid: 4321, kill: () => { killed++; } };
  assert.equal(await stopChildTree(child, { spawnProcess: fakeSpawn(0, calls), platform: "win32" }), true);
  // By full path: a taskkill.exe planted in the current folder must not run.
  assert.deepEqual(calls, [[windowsSystemTool("taskkill.exe"), "/PID", "4321", "/T", "/F"]]);
  assert.match(calls[0][0], /^[A-Z]:\\.*\\System32\\taskkill\.exe$/i);
  assert.equal(killed, 0, "a successful tree kill needs no separate parent kill");
});

test("a failed tree kill falls back to killing the parent", async () => {
  let signal = null;
  const child = { pid: 4321, kill: (value) => { signal = value; } };
  assert.equal(await stopChildTree(child, { spawnProcess: fakeSpawn(128, []), platform: "win32" }), false);
  assert.equal(signal, "SIGKILL");
});

test("invalid process ids are refused without running anything", async () => {
  const calls = [];
  assert.equal(await killProcessTree(0, { spawnProcess: fakeSpawn(0, calls), platform: "win32" }), false);
  assert.equal(await stopChildTree({}, { spawnProcess: fakeSpawn(0, calls), platform: "win32" }), false);
  assert.deepEqual(calls, []);
});
