// Full command output spooled to files (src/output-files.js) when the disk
// misbehaves: short writes, errors while spilling, joining or closing. Each
// case replaces one fs function with a deterministic stand-in.
import test from "node:test";
import assert from "node:assert/strict";
import fs, { readFileSync, readdirSync, statSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { fixtureHome } from "./helpers/fixture-home.js";

const { root: fixture } = fixtureHome("output-files");
const { createOutputSpool, writeOutputFile } = await import("../src/output-files.js");

// Named imports in src/ see the stand-in and its restoration.
function mockFs(t, name, implementation) {
  const mock = t.mock.method(fs, name, implementation);
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  return mock;
}

function diskError(code) {
  return Object.assign(new Error(`${code}: disk refused`), { code });
}

let rootCount = 0;
function newRoot() { return join(fixture, `spool-${++rootCount}`); }

// Every file left under a spool root.
function leftovers(root) {
  let days;
  try { days = readdirSync(root); } catch { return []; }
  return days.flatMap((day) => readdirSync(join(root, day)));
}

test("a short write never loses output: the file holds every byte it reports", (t) => {
  const write = fs.writeSync;
  // At most 3 bytes per call, as a full disk or slow share may answer.
  mockFs(t, "writeSync", (fd, buffer, offset = 0, length, position) => {
    if (typeof buffer === "string") return write(fd, buffer, offset, length);
    const remaining = (length ?? buffer.length - offset);
    return write(fd, buffer, offset, Math.min(3, remaining), position);
  });
  const root = newRoot();
  const spool = createOutputSpool({ root, threshold: 5 });
  spool.append("stdout", "hello world, this is the whole output\n");
  spool.append("stderr", "warnung: ünïcode ✓\n");
  const saved = spool.finish({ header: "header" });
  const body = readFileSync(saved.path, "utf8");
  assert.equal(statSync(saved.path).size, saved.bytes);
  assert.match(body, /===== stdout \(38 bytes\) =====\nhello world, this is the whole output\n\n===== end of stdout =====/);
  assert.match(body, /===== stderr \(\d+ bytes\) =====\nwarnung: ünïcode ✓\n\n===== end of stderr =====/);
  assert.deepEqual(leftovers(root).filter((name) => name.endsWith(".part")), []);
});

test("one-shot output files are removed when the disk reports an error on close", (t) => {
  const root = newRoot();
  const close = fs.closeSync;
  let closed = 0;
  mockFs(t, "closeSync", fd => {
    closed++;
    close(fd);
    throw diskError("EIO");
  });
  assert.throws(() => writeOutputFile({ root, kind: "table", text: "A,B" }), /EIO/);
  assert.equal(closed, 1);
  assert.deepEqual(leftovers(root), []);
});

test("a write that makes no progress is an error, not an endless loop", (t) => {
  mockFs(t, "writeSync", () => 0);
  const root = newRoot();
  const spool = createOutputSpool({ root, threshold: 5 });
  assert.throws(() => spool.append("stdout", "0123456789"), /no progress/);
  assert.deepEqual(leftovers(root), [], "part files are removed");
  // The spool is closed: later output and finish do nothing.
  spool.append("stdout", "more");
  assert.equal(spool.finish(), null);
});

test("a failed finish closes each descriptor once and leaves no partial output file", (t) => {
  const close = fs.closeSync;
  const write = fs.writeSync;
  const open = fs.openSync;
  // A closed descriptor's number is reused by the next open, so count:
  // every descriptor opened is closed exactly once.
  let opened = 0;
  let closed = 0;
  let refuseJoined = true;
  mockFs(t, "closeSync", (fd) => { closed++; return close(fd); });
  mockFs(t, "openSync", (path, ...rest) => {
    if (refuseJoined && String(path).endsWith(".txt")) throw diskError("ENOSPC");
    const fd = open(path, ...rest);
    opened++;
    return fd;
  });

  // The joined file cannot be created.
  const unopened = createOutputSpool({ root: newRoot(), threshold: 5 });
  unopened.append("stdout", "0123456789");
  assert.throws(() => unopened.finish(), /ENOSPC/);
  unopened.discard();
  assert.equal(closed, opened, `opened ${opened}, closed ${closed}`);

  // Writing the joined file fails part way.
  refuseJoined = false;
  opened = closed = 0;
  let writes = 0;
  mockFs(t, "writeSync", (...args) => {
    if (++writes === 3) throw diskError("EIO");
    return write(...args);
  });
  const root = newRoot();
  const failing = createOutputSpool({ root, threshold: 5 });
  failing.append("stdout", "0123456789");
  writes = 0;
  assert.throws(() => failing.finish({ header: "header" }), /EIO/);
  failing.discard();
  assert.deepEqual(leftovers(root), [], "neither parts nor a half-written .txt remain");
  assert.equal(closed, opened, `opened ${opened}, closed ${closed}`);
});

test("an error while spilling closes what was opened and stops the spool", (t) => {
  const open = fs.openSync;
  const close = fs.closeSync;
  const closed = [];
  mockFs(t, "closeSync", (fd) => { closed.push(fd); return close(fd); });
  let opened = 0;
  mockFs(t, "openSync", (path, ...rest) => {
    if (String(path).endsWith(".stderr.part")) throw diskError("EMFILE");
    opened++;
    return open(path, ...rest);
  });
  const root = newRoot();
  const spool = createOutputSpool({ root, threshold: 5 });
  assert.throws(() => spool.append("stdout", "0123456789"), /EMFILE/);
  assert.equal(closed.length, opened, "the stdout part's descriptor was closed");
  assert.deepEqual(leftovers(root), []);
  spool.append("stdout", "more");
  assert.equal(spool.finish(), null);
  spool.discard();
  assert.equal(closed.length, opened, "discard does not close it again");
});

test("the 64 MB cap never cuts a character in half", () => {
  const root = newRoot();
  // "✓" is 3 bytes in UTF-8; 10 bytes of room ends inside the fourth.
  const spool = createOutputSpool({ root, threshold: 1, maxBytes: 10 });
  spool.append("stdout", "✓✓✓✓✓");
  spool.append("stdout", "x"); // Do not fill unused space after a cut.
  const saved = spool.finish();
  assert.equal(saved.truncated, true);
  const body = readFileSync(saved.path);
  assert.match(body.toString("utf8"), /===== stdout \(9 bytes\) =====\n✓✓✓\n/);
  assert.equal(body.toString("utf8").includes("�"), false);
});
