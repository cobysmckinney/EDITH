// The background scheduler's process (src/scheduler-daemon.js, #769): it
// keeps running after an error nothing caught, the process --detach leaves
// behind starts it again when it dies (within a budget), and of several
// started at once exactly one claims the place.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

const fixture = mkdtempSync(join(tmpdir(), "wingman-scheduler-daemon-"));
const home = join(fixture, "home");
mkdirSync(home);
const originalEnv = { ...process.env };
process.env.HOME = home; process.env.USERPROFILE = home;
const daemon = await import("../src/scheduler-daemon.js");
const { diagnosticEvents } = await import("../src/diagnostics.js");
const daemonModule = pathToFileURL(fileURLToPath(new URL("../src/scheduler-daemon.js", import.meta.url))).href;
const childEnv = { ...process.env, HOME: home, USERPROFILE: home };
after(() => {
  process.env = originalEnv;
  rmSync(fixture, { recursive: true, force: true, maxRetries: 5 });
});

const events = (name) => diagnosticEvents().filter((entry) => entry.event === name);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Runs a Node.js script from the fixture; resolves { code, stdout }.
function runScript(name, source, args = []) {
  const path = join(fixture, name);
  writeFileSync(path, source);
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path, ...args], { env: childEnv, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.on("error", reject);
    child.on("exit", (code) => resolve({ code, stdout }));
  });
}

test("an injected throw and an unhandled rejection are recorded and the daemon keeps ticking", async () => {
  const { code, stdout } = await runScript("keeps-running.mjs", `
    const { keepDaemonRunning } = await import(${JSON.stringify(daemonModule)});
    const { diagnosticEvents } = await import(${JSON.stringify(pathToFileURL(fileURLToPath(new URL("../src/diagnostics.js", import.meta.url))).href)});
    const lines = [];
    keepDaemonRunning({ log: (text) => lines.push(text) });
    // The scheduler's tick: it throws on its 3rd round, rejects on its 5th,
    // and is still ticking at its 10th, when the script reports and ends.
    let ticks = 0;
    const timer = setInterval(() => {
      ticks++;
      if (ticks === 3) throw new Error("injected failure");
      if (ticks === 5) Promise.reject(new Error("injected rejection"));
      if (ticks < 10) return;
      clearInterval(timer);
      const recorded = diagnosticEvents().filter((entry) => entry.event === "scheduler_daemon_uncaught").map((entry) => entry.origin);
      console.log(JSON.stringify({ ticks, lines, recorded }));
    }, 10);
  `);
  assert.equal(code, 0, "the process was not ended by the errors");
  const result = JSON.parse(stdout.trim().split("\n").at(-1));
  assert.equal(result.ticks, 10, "it kept ticking after the throw and the rejection");
  assert.deepEqual(result.recorded, ["exception", "rejection"]);
  assert.match(result.lines[0], /injected failure\. The scheduler keeps running\./);
  assert.match(result.lines[1], /promise rejection nothing handled: injected rejection/);
});

test("keepDaemonRunning installs its handler once per target", () => {
  const target = new EventEmitter();
  daemon.keepDaemonRunning({ target, log: () => {} });
  daemon.keepDaemonRunning({ target, log: () => {} });
  assert.equal(target.listenerCount("uncaughtException"), 1);
  const before = events("scheduler_daemon_uncaught").length;
  target.emit("uncaughtException", new Error("boom"), "uncaughtException");
  assert.equal(events("scheduler_daemon_uncaught").length, before + 1);
});

// A stand-in for the scheduler's process: exits with `code` soon after it starts.
function exitingChild(code, signal = null) {
  const child = new EventEmitter();
  setImmediate(() => child.emit("exit", code, signal));
  return child;
}

test("a daemon that dies is restarted with growing waits; after 5 restarts in an hour the supervisor stops and records why", async () => {
  let clock = 0;
  const waits = [];
  let starts = 0;
  const before = events("scheduler_daemon_restart").length;
  const result = await daemon.superviseDaemon({
    startChild: () => { starts++; return exitingChild(1); },
    now: () => clock,
    wait: async (ms) => { waits.push(ms); clock += ms; },
  });
  assert.deepEqual(result, { reason: "limit", restarts: 5 });
  assert.equal(starts, 6, "the first start and five restarts");
  assert.deepEqual(waits, [5_000, 10_000, 20_000, 40_000, 80_000]);
  const recorded = events("scheduler_daemon_restart").slice(before);
  assert.deepEqual(recorded.map((entry) => entry.decision), ["restart", "restart", "restart", "restart", "restart", "gave_up"]);
  assert.equal(recorded.at(-1).count, 5);
  assert.equal(recorded[0].exit_code, 1);
});

test("restarts more than an hour apart never use up the budget", async () => {
  let clock = 0;
  let starts = 0;
  const result = await daemon.superviseDaemon({
    // Each run lasts two hours, then dies; the ninth exits by itself.
    startChild: () => { starts++; clock += 2 * 3_600_000; return exitingChild(starts < 9 ? 1 : 0); },
    now: () => clock,
    wait: async () => {},
  });
  assert.deepEqual(result, { reason: "exited", restarts: 8 });
});

test("a daemon that exits by itself, or is no longer wanted, is not restarted", async () => {
  let starts = 0;
  assert.deepEqual(await daemon.superviseDaemon({ startChild: () => { starts++; return exitingChild(0); }, wait: async () => {} }), { reason: "exited", restarts: 0 });
  assert.equal(starts, 1);
  starts = 0;
  assert.deepEqual(await daemon.superviseDaemon({ startChild: () => { starts++; return exitingChild(1); }, restartWanted: () => false, wait: async () => {} }),
    { reason: "not-wanted", restarts: 0 });
  assert.equal(starts, 1);
  // Turned off while waiting to restart.
  let wanted = true;
  starts = 0;
  assert.deepEqual(await daemon.superviseDaemon({ startChild: () => { starts++; return exitingChild(1); }, restartWanted: () => wanted,
    wait: async () => { wanted = false; } }), { reason: "not-wanted", restarts: 0 });
  assert.equal(starts, 1);
  // One that cannot be started at all counts as a failed run.
  starts = 0;
  const result = await daemon.superviseDaemon({ startChild: () => { starts++; if (starts === 1) throw new Error("spawn EACCES"); return exitingChild(0); }, wait: async () => {} });
  assert.deepEqual(result, { reason: "exited", restarts: 1 });
});

test("a killed daemon process is restarted (real processes)", async () => {
  const children = [];
  const result = await daemon.superviseDaemon({
    startChild: () => {
      // The first runs until it is killed; the second exits by itself.
      const child = spawn(process.execPath, ["-e", children.length === 0 ? "setInterval(() => {}, 1000)" : ""], { stdio: "ignore" });
      children.push(child);
      if (children.length === 1) child.once("spawn", () => setTimeout(() => child.kill(), 50));
      return child;
    },
    wait: async () => {},
  });
  assert.deepEqual(result, { reason: "exited", restarts: 1 });
  assert.equal(children.length, 2);
});

// --- Two started together: exactly one wins ---------------------------------

const CLAIMANT = `
import { existsSync, renameSync, writeFileSync } from "node:fs";
const [moduleUrl, claimPath, ready, go, done, out] = process.argv.slice(2);
const { claimDaemon } = await import(moduleUrl);
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
writeFileSync(ready, "");
while (!existsSync(go)) await pause(1);
// Written whole, then renamed: the test reads it as soon as it exists.
writeFileSync(out + ".tmp", String(await claimDaemon(claimPath)));
renameSync(out + ".tmp", out);
// Stays alive, holding what it won, until every claimant has answered.
while (!existsSync(done)) await pause(10);
`;

async function waitForFiles(paths, timeoutMs = 60_000) {
  const until = Date.now() + timeoutMs;
  while (!paths.every((path) => existsSync(path))) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${paths.filter((path) => !existsSync(path)).join(", ")}`);
    await sleep(5);
  }
}

test("of several daemons claiming at the same moment exactly one wins, every time", { timeout: 240_000 }, async () => {
  const script = join(fixture, "claimant.mjs");
  writeFileSync(script, CLAIMANT);
  const CLAIMANTS = 4;
  for (let round = 0; round < 5; round++) {
    const dir = join(fixture, `race-${round}`);
    mkdirSync(dir);
    const claimPath = join(dir, "scheduler-daemon.lock");
    const go = join(dir, "go"), done = join(dir, "done");
    const files = Array.from({ length: CLAIMANTS }, (_, index) => ({ ready: join(dir, `ready-${index}`), out: join(dir, `out-${index}`) }));
    const exits = files.map(({ ready, out }) => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [script, daemonModule, claimPath, ready, go, done, out], { env: childEnv, stdio: "ignore" });
      child.on("error", reject);
      child.on("exit", resolve);
    }));
    try {
      await waitForFiles(files.map((file) => file.ready));
      writeFileSync(go, "");
      await waitForFiles(files.map((file) => file.out));
      const won = files.map((file) => readFileSync(file.out, "utf8"));
      assert.equal(won.filter((answer) => answer === "true").length, 1, `round ${round}: ${won.join(", ")}`);
      assert.equal(won.filter((answer) => answer === "false").length, CLAIMANTS - 1);
    } finally {
      writeFileSync(done, "");
      await Promise.all(exits);
    }
  }
});

test("the claim is created only when no live daemon holds it, and a dead holder's is taken over", async () => {
  const claimPath = join(fixture, "takeover.lock");
  writeFileSync(claimPath, JSON.stringify({ pid: process.ppid, beat_ms: daemon.DAEMON_BEAT_MS }));
  assert.equal(await daemon.claimDaemon(claimPath), false);
  writeFileSync(claimPath, JSON.stringify({ pid: 2147483646 }));
  assert.equal(await daemon.claimDaemon(claimPath), true);
  assert.equal(await daemon.claimDaemon(claimPath), true, "this process's own claim stays its own");
  assert.equal(JSON.parse(readFileSync(claimPath, "utf8")).pid, process.pid);
  await daemon.releaseDaemon(claimPath);
  assert.equal(existsSync(claimPath), false);
  assert.equal(existsSync(`${claimPath}.lock`), false, "the store lock is not left behind");
});
