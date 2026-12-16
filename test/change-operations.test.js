// Two Wingman processes, one isolated home. No script or host is needed to
// exercise ownership of the record around a long operation.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fixtureHome } from "./helpers/fixture-home.js";

const { home } = fixtureHome("change-operations");
const source = new URL("../src/change-records.js", import.meta.url).href;
const { reserveId, recordDir, saveRecord, loadRecord, withChangeOperation } = await import(source);

function otherProcess(id, crash = false) {
  const script = `
    const { withChangeOperation, saveRecord } = await import(process.argv[1]);
    const result = await withChangeOperation(process.argv[2], record => {
      if (process.argv[3] === "crash") {
        saveRecord({ ...record, status: "applying" });
        process.exit(23);
      }
      return { observed: record.status };
    });
    console.log(JSON.stringify(result));`;
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", script, source, id, crash ? "crash" : "inspect"], {
    env: { ...process.env, HOME: home, USERPROFILE: home }, windowsHide: true, encoding: "utf8", timeout: 20000,
  });
  assert.equal(run.status, crash ? 23 : 0, run.error?.message ?? run.stderr);
  return crash ? null : JSON.parse(run.stdout);
}

test("another process cannot inspect or reapply an in-flight change and a different record remains usable", async () => {
  const id = reserveId();
  const other = reserveId();
  saveRecord({ id, status: "planned", extra: "keep me" });
  saveRecord({ id: other, status: "planned" });
  await withChangeOperation(id, async record => {
    const busy = otherProcess(id);
    assert.equal(busy.not_executed, true);
    assert.match(busy.error, /in use by another Wingman process/);
    assert.deepEqual(otherProcess(other), { observed: "planned" });
    record.status = "applied";
    saveRecord(record);
  });
  assert.deepEqual(otherProcess(id), { observed: "applied" });
  assert.equal(loadRecord(id).extra, "keep me");
  assert.equal(Object.hasOwn(loadRecord(id), "owner"), false);
});

test("a stopped owner leaves the interrupted checkpoint for verification and an error releases the claim", async () => {
  const id = reserveId();
  saveRecord({ id, status: "planned" });
  otherProcess(id, true);
  await assert.rejects(withChangeOperation(id, record => {
    assert.equal(record.status, "applying");
    throw new Error("fixture stopped");
  }), /fixture stopped/);
  assert.deepEqual(otherProcess(id), { observed: "applying" });
  const absent = "CHG-20000101-999";
  assert.equal((await withChangeOperation(absent, assert.fail)).not_executed, true);
  assert.equal(existsSync(recordDir(absent)), false);
});
