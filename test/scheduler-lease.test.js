// The scheduler lock on a lease (#779): a gone holder of this release is
// replaced at once even when its PID now belongs to a live program, and a
// 6.4 scheduler (test/fixtures/scheduler-lock-6.4.js, its lock code copied
// unchanged) and this release's never both hold the lock.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { fixtureHome } from "./helpers/fixture-home.js";

const { root: fixture, home } = fixtureHome("scheduler-lease");
const scheduler = await import("../src/scheduler.js");
const older = await import("./fixtures/scheduler-lock-6.4.js");
const moduleUrl = (path) => pathToFileURL(fileURLToPath(new URL(path, import.meta.url))).href;
const MODULES = { current: moduleUrl("../src/scheduler.js"), "6.4": moduleUrl("./fixtures/scheduler-lock-6.4.js") };
const childEnv = { ...process.env, HOME: home, USERPROFILE: home };

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const BEAT_MS = 30_000;
const readLock = (path) => JSON.parse(readFileSync(path, "utf8"));

// A scheduler in a process of its own: waits for `go` (when given), tries
// for the lock once, writes whether it won to `out`, and keeps what it won
// until `done` exists or it is killed.
const CONTENDER = `
import { existsSync, renameSync, writeFileSync } from "node:fs";
const [moduleUrl, lockPath, owner, ready, go, done, out] = process.argv.slice(2);
const { acquireSchedulerLock } = await import(moduleUrl);
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
writeFileSync(ready, "");
while (go !== "-" && !existsSync(go)) await pause(1);
writeFileSync(out + ".tmp", String(await acquireSchedulerLock(lockPath, owner, "background", ${BEAT_MS})));
renameSync(out + ".tmp", out);
while (!existsSync(done)) await pause(10);
`;
const script = join(fixture, "contender.mjs");
writeFileSync(script, CONTENDER);

async function waitForFiles(paths, timeoutMs = 60_000) {
  const until = Date.now() + timeoutMs;
  while (!paths.every((path) => existsSync(path))) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${paths.filter((path) => !existsSync(path)).join(", ")}`);
    await sleep(5);
  }
}

function startContender(kind, lockPath, dir, name, go = "-") {
  const files = { ready: join(dir, `ready-${name}`), out: join(dir, `out-${name}`), done: join(dir, "done") };
  const child = spawn(process.execPath, [script, MODULES[kind], lockPath, name, files.ready, go, files.done, files.out], { env: childEnv, stdio: "ignore" });
  const exited = new Promise((resolve, reject) => { child.on("error", reject); child.on("exit", resolve); });
  return { kind, name, child, exited, ...files };
}

// A scheduler of this release that took the lock and was then killed: its
// lock file stays, naming the lease it was written under.
async function killedHolder(lockPath, dir) {
  const holder = startContender("current", lockPath, dir, "holder");
  await waitForFiles([holder.out]);
  assert.equal(readFileSync(holder.out, "utf8"), "true");
  holder.child.kill("SIGKILL");
  await holder.exited;
  return readLock(lockPath);
}

test("a killed holder's lock is taken at once, even when its PID now belongs to a live program", async () => {
  const dir = join(fixture, "reused");
  mkdirSync(dir);
  const lockPath = join(dir, "scheduler.lock");
  const left = await killedHolder(lockPath, dir);
  assert.equal(typeof left.lease, "string", "written under the lease");
  // Its PID is reused by a live program (this test's parent), and the file was just touched.
  writeFileSync(lockPath, JSON.stringify({ ...left, pid: process.ppid, process_started: Date.now() }));
  const now = new Date();
  utimesSync(lockPath, now, now);
  assert.equal(scheduler.schedulerStatus(lockPath).running, true, "by PID and beat it still looks held");
  assert.equal(older.acquireSchedulerLock(lockPath, "six-four", null, BEAT_MS), false, "6.4 waits for its beats to stop, as it always has");
  assert.equal(await scheduler.acquireSchedulerLock(lockPath, "next", "background", BEAT_MS), true, "the lease is free: its holder is gone");
  assert.equal(readLock(lockPath).owner, "next");
  assert.equal(older.acquireSchedulerLock(lockPath, "six-four", null, BEAT_MS), false, "and 6.4 sees a live holder");
  writeFileSync(join(dir, "done"), "");
});

test("a live holder keeps the lock from this release and from 6.4", async () => {
  const dir = join(fixture, "live");
  mkdirSync(dir);
  const lockPath = join(dir, "scheduler.lock");
  const holder = startContender("current", lockPath, dir, "holder");
  try {
    await waitForFiles([holder.out]);
    assert.equal(readFileSync(holder.out, "utf8"), "true");
    assert.equal(await scheduler.acquireSchedulerLock(lockPath, "other", null, BEAT_MS), false);
    // Even with its file gone, the lease says it lives: no second holder of this release.
    const held = readFileSync(lockPath, "utf8");
    rmSync(lockPath);
    assert.equal(await scheduler.acquireSchedulerLock(lockPath, "other", null, BEAT_MS), false);
    writeFileSync(lockPath, held, { flag: "wx" });
    assert.equal(older.acquireSchedulerLock(lockPath, "six-four", null, BEAT_MS), false);
  } finally {
    writeFileSync(holder.done, "");
    await holder.exited;
  }
});

// Of 6.4 and this release's schedulers trying at the same moment, exactly one
// holds the lock: with no lock, after a 6.4 holder that died, and after one
// of this release that was killed.
test("6.4 and this release never both win the scheduler lock", { timeout: 300_000 }, async () => {
  const KINDS = ["6.4", "current", "6.4", "current"];
  const SCENARIOS = ["free", "dead 6.4 holder", "killed holder"];
  for (let round = 0; round < SCENARIOS.length * 2; round++) {
    const scenario = SCENARIOS[round % SCENARIOS.length];
    const dir = join(fixture, `race-${round}`);
    mkdirSync(dir);
    const lockPath = join(dir, "scheduler.lock");
    if (scenario === "dead 6.4 holder") writeFileSync(lockPath, JSON.stringify({ pid: 2147483647, owner: "gone", started: new Date().toISOString(), beat_ms: BEAT_MS }));
    if (scenario === "killed holder") await killedHolder(lockPath, dir);
    const go = join(dir, "go");
    const contenders = KINDS.map((kind, index) => startContender(kind, lockPath, dir, `${kind}-${index}`, go));
    try {
      await waitForFiles(contenders.map((contender) => contender.ready));
      writeFileSync(go, "");
      await waitForFiles(contenders.map((contender) => contender.out));
      const answers = contenders.map((contender) => `${contender.name}: ${readFileSync(contender.out, "utf8")}`);
      const winners = contenders.filter((contender) => readFileSync(contender.out, "utf8") === "true");
      assert.equal(winners.length, 1, `${scenario}: ${answers.join(", ")}`);
      assert.equal(readLock(lockPath).owner, winners[0].name, `${scenario}: the file names the winner`);
    } finally {
      writeFileSync(join(dir, "done"), "");
      await Promise.all(contenders.map((contender) => contender.exited));
    }
  }
});

test("the lock has its own module, and the scheduler still exports what it always did", async () => {
  const lock = await import("../src/scheduler-lock.js");
  for (const name of ["acquireSchedulerLock", "beatSchedulerLock", "schedulerStatus"]) assert.equal(scheduler[name], lock[name], name);
  assert.equal(lock.LOCK_PATH.endsWith("scheduler.lock"), true);
});
