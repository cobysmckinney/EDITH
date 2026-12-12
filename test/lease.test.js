// Leases (src/core/lease.js, #779): held means connectable, so a holder
// that is killed frees its lease at once and a PID never keeps one alive;
// two users never share one; the process token is a lease of its own.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

const fixture = mkdtempSync(join(tmpdir(), "wingman-lease-"));
const lease = await import("../src/core/lease.js");
const leaseModule = pathToFileURL(fileURLToPath(new URL("../src/core/lease.js", import.meta.url))).href;
after(() => rmSync(fixture, { recursive: true, force: true, maxRetries: 5 }));

let folders = 0;
const folder = () => { const dir = join(fixture, `data-${++folders}`); mkdirSync(dir); return dir; };

// A process that takes the lease and keeps it until it is killed.
function holderProcess(name, dir) {
  const source = `const { acquireLease } = await import(${JSON.stringify(leaseModule)});
    const held = await acquireLease(${JSON.stringify(name)}, { dir: ${JSON.stringify(dir)}, role: "test" });
    console.log(held ? "held" : "refused");
    setInterval(() => {}, 1000);`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", source], { stdio: ["ignore", "pipe", "inherit"] });
  const answer = new Promise((resolve, reject) => {
    child.stdout.once("data", (chunk) => resolve(String(chunk).trim()));
    child.once("error", reject);
    child.once("exit", (code) => reject(new Error(`holder exited with ${code}`)));
  });
  return { child, answer };
}

test("a held lease refuses a second taker and names its holder; released, it is free", async () => {
  const dir = folder();
  const first = await lease.acquireLease("one", { dir, role: "desktop", commit: "abc123" });
  assert.ok(first, "free at first");
  assert.equal(await lease.acquireLease("one", { dir }), null, "held, even by this same process");
  const holder = await lease.leaseHolder("one", { dir });
  assert.deepEqual({ ...holder, started: typeof holder.started }, { pid: process.pid, started: "string", role: "desktop", commit: "abc123" });
  assert.ok(Date.parse(holder.started) <= Date.now());
  await first.release();
  assert.equal(await lease.leaseHolder("one", { dir }), null);
  const again = await lease.acquireLease("one", { dir });
  assert.ok(again, "free once released");
  await again.release();
});

test("killing the holder frees the lease at once, whoever has its PID afterwards", async () => {
  const dir = folder();
  const { child, answer } = holderProcess("killed", dir);
  assert.equal(await answer, "held");
  const holder = await lease.leaseHolder("killed", { dir });
  assert.equal(holder.pid, child.pid);
  assert.equal(await lease.acquireLease("killed", { dir }), null, "held while the holder lives");
  const exited = new Promise((resolve) => child.once("exit", resolve));
  child.kill("SIGKILL");
  await exited;
  // No beat, timeout or PID check stands between the kill and the next taker.
  if (process.platform !== "win32") assert.ok(existsSync(lease.leaseAddress("killed", { dir })), "a crashed holder's socket outlives it");
  assert.equal(await lease.leaseHolder("killed", { dir }), null);
  const taken = await lease.acquireLease("killed", { dir });
  assert.ok(taken, "taken at once after the kill");
  await taken.release();
});

test("two users never share a lease", async () => {
  // Windows pipe names are one namespace for the computer: the user is part of the name.
  const shared = folder();
  const alice = await lease.acquireLease("same", { dir: shared, user: "alice" });
  const bob = await lease.acquireLease("same", { dir: shared, user: "bob" });
  if (process.platform === "win32") {
    assert.ok(alice && bob);
    assert.notEqual(lease.leaseAddress("same", { dir: shared, user: "alice" }), lease.leaseAddress("same", { dir: shared, user: "bob" }));
  }
  await alice?.release(); await bob?.release();
  // Each user's own data folder.
  const carol = await lease.acquireLease("same", { dir: folder(), user: "carol" });
  const dave = await lease.acquireLease("same", { dir: folder(), user: "dave" });
  assert.ok(carol && dave);
  await carol.release(); await dave.release();
});

test("this process's token is a lease named after it", async () => {
  const token = await lease.processToken({ dir: folder() });
  assert.match(token.name, new RegExp(`^p-${process.pid}-[0-9a-f]{12}$`));
  assert.equal(await lease.processToken(), token, "taken once");
  assert.equal(token.released, false);
});

test("a lease name is checked", async () => {
  await assert.rejects(lease.acquireLease("../escape", { dir: folder() }), /Invalid lease name/);
  assert.throws(() => lease.leaseAddress("Upper"), /Invalid lease name/);
});

test("a socket path too long for the system goes to the user's own temporary folder", { skip: process.platform === "win32" }, async () => {
  const deep = join(folder(), "a".repeat(60), "b".repeat(60));
  mkdirSync(deep, { recursive: true });
  const address = lease.leaseAddress("long", { dir: deep });
  assert.ok(Buffer.byteLength(address) <= 100);
  const held = await lease.acquireLease("long", { dir: deep });
  assert.ok(held);
  assert.equal(await lease.acquireLease("long", { dir: deep }), null);
  await held.release();
});
