// The test harness: npm test's lanes (scripts/run-tests.js) and the fixture
// home (test/helpers/fixture-home.js).
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArguments, testLanes } from "../scripts/run-tests.js";
import { PROCESS_LANE, PROCESS_LANE_CONCURRENCY } from "./helpers/lanes.js";
import { temporaryFolder } from "./helpers/fixture-home.js";

const TEST_FOLDER = new URL("./", import.meta.url);

test("every process-lane name is a test file here, once", () => {
  const files = new Set(readdirSync(TEST_FOLDER));
  for (const name of PROCESS_LANE) assert.ok(files.has(name) && name.endsWith(".test.js"), `${name} is not a test file in test/`);
  assert.equal(new Set(PROCESS_LANE).size, PROCESS_LANE.length);
});

test("the lanes split the test files, the process lane two at a time", () => {
  const lanes = testLanes(["b.test.js", "a.test.js", "slow.test.js", "fixtures", "helper.js"], ["slow.test.js"]);
  assert.deepEqual(lanes, [
    { name: "main", files: ["test/a.test.js", "test/b.test.js"], options: [] },
    { name: "process", files: ["test/slow.test.js"], options: [`--test-concurrency=${PROCESS_LANE_CONCURRENCY}`] },
  ]);
  assert.equal(PROCESS_LANE_CONCURRENCY, 2);
  assert.deepEqual(testLanes(["a.test.js"], ["slow.test.js"]).map((lane) => lane.name), ["main"], "an empty lane is left out");
  // Every file runs in exactly one lane.
  const real = readdirSync(TEST_FOLDER);
  const laned = testLanes(real).flatMap((lane) => lane.files);
  assert.deepEqual(laned.sort(), real.filter((name) => name.endsWith(".test.js")).map((name) => `test/${name}`).sort());
});

test("npm test takes a lane and passes other options to node --test", () => {
  assert.deepEqual(parseArguments([]), { lane: null, extra: [] });
  assert.deepEqual(parseArguments(["--lane", "process"]), { lane: "process", extra: [] });
  assert.deepEqual(parseArguments(["--lane=main", "--test-name-pattern=PDF"]), { lane: "main", extra: ["--test-name-pattern=PDF"] });
  assert.throws(() => parseArguments(["--lane", "fast"]), /Unknown lane: fast/);
  assert.throws(() => parseArguments(["--lane"]), /Unknown lane: \(none\)/);
  const scripts = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).scripts;
  assert.equal(scripts.test, "node scripts/run-tests.js");
});

// The helper sets HOME before the file imports anything, quits its agents and
// runs teardowns before the folder goes, and puts the environment back.
test("a fixture home is isolated and fully cleaned up", (t) => {
  const scratch = temporaryFolder("edith-harness-", t);
  const helper = new URL("./helpers/fixture-home.js", import.meta.url).href;
  const file = join(scratch, "probe.test.mjs");
  const record = join(scratch, "record.json");
  writeFileSync(file, `
import test, { after } from "node:test";
import { existsSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
const { fixtureHome } = await import(${JSON.stringify(helper)});
const before = { home: process.env.HOME, cwd: process.cwd(), extra: process.env.EDITH_HARNESS_PROBE };
const fixture = fixtureHome("harness-probe", { workspace: true, env: { EDITH_HARNESS_PROBE: "set" } });
const events = [];
fixture.quitAfter({ quit: async () => { events.push("agent quit, folder " + existsSync(fixture.root)); } });
fixture.teardown(() => events.push("first teardown"));
fixture.teardown(() => events.push("second teardown"));
test("inside", () => {
  if (process.env.HOME !== fixture.home || process.env.USERPROFILE !== fixture.home || homedir() !== fixture.home) throw new Error("HOME is not the fixture");
  if (process.cwd() !== fixture.workspace || process.env.EDITH_HARNESS_PROBE !== "set") throw new Error("not in the workspace");
});
after(() => writeFileSync(${JSON.stringify(record)}, JSON.stringify({ events, root: fixture.root, gone: !existsSync(fixture.root),
  restored: process.env.HOME === before.home && process.cwd() === before.cwd && process.env.EDITH_HARNESS_PROBE === before.extra })));
`);
  // A runner of its own: without NODE_TEST_CONTEXT, which tells a child of
  // this runner to report to it instead.
  const env = { ...process.env };
  delete env.EDITH_HARNESS_PROBE;
  delete env.NODE_TEST_CONTEXT;
  const run = spawnSync(process.execPath, ["--test", file], { cwd: scratch, encoding: "utf8", env });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.ok(existsSync(record), run.stdout + run.stderr);
  const result = JSON.parse(readFileSync(record, "utf8"));
  assert.deepEqual(result.events, ["agent quit, folder true", "second teardown", "first teardown"]);
  assert.equal(result.gone, true, "the fixture folder is removed");
  assert.equal(existsSync(result.root), false);
  assert.equal(result.restored, true, "HOME, the working folder and added variables are put back");
});
