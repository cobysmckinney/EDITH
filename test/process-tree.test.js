import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import { killProcessTree, stopChildTree } from "../src/process-tree.js";
import { windowsSystemTool } from "../src/windows-system.js";
import { processAlive } from "../src/process-owner.js";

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

test('killProcessTree stops a real process and the processes it started', async () => {
  const script = "const { spawn } = require('node:child_process'); const c = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }); console.log(c.pid); setInterval(() => {}, 1000);";
  const parent = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'ignore'], detached: process.platform !== 'win32' });
  const grandchild = await new Promise(resolve => parent.stdout.once('data', chunk => resolve(Number(String(chunk).trim()))));
  try {
    assert.equal(processAlive(grandchild), true);
    await killProcessTree(parent.pid);
    const deadline = Date.now() + 10_000;
    while (processAlive(grandchild) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(processAlive(grandchild), false);
  } finally {
    try { process.kill(grandchild, 'SIGKILL'); } catch {}
    parent.kill('SIGKILL');
  }
});
