// The test harness: npm test's lanes (scripts/run-tests.js) and the fixture
// home (test/helpers/fixture-home.js).
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { laneArguments, MACHINE_GUARD, mergeReports, parseArguments, powershellLane, runLanes, slowestFiles, testLanes, TEST_TIMEOUT_MS } from "../scripts/run-tests.js";
import { POWERSHELL_LANE, PROCESS_LANE, PROCESS_LANE_CONCURRENCY } from "./helpers/lanes.js";
import { temporaryFolder } from "./helpers/fixture-home.js";

const TEST_FOLDER = new URL("./", import.meta.url);

test("small Windows runners finish one lane before starting the next, including after failure", async () => {
  for (const [platform, cpus, serial] of [["win32", 4, true], ["win32", 8, false], ["linux", 4, false]]) {
    const order = [];
    const results = await runLanes(["main", "process"], async (lane) => {
      order.push(lane);
      await Promise.resolve();
      order.push(lane + " done");
      return lane === "process";
    }, { platform, cpus });
    assert.deepEqual(results, [false, true]);
    assert.deepEqual(order, serial
      ? ["main", "main done", "process", "process done"]
      : ["main", "process", "main done", "process done"]);
  }
});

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
  assert.deepEqual(parseArguments([]), { lane: null, report: null, extra: [] });
  assert.deepEqual(parseArguments(["--lane", "process"]), { lane: "process", report: null, extra: [] });
  assert.deepEqual(parseArguments(["--lane=main", "--test-name-pattern=PDF"]), { lane: "main", report: null, extra: ["--test-name-pattern=PDF"] });
  assert.deepEqual(parseArguments(["--report", "out.json", "--lane", "main"]), { lane: "main", report: "out.json", extra: [] });
  assert.equal(parseArguments(["--report=r.json"]).report, "r.json");
  assert.throws(() => parseArguments(["--report"]), /--report needs a file/);
  assert.throws(() => parseArguments(["--lane", "fast"]), /Unknown lane: fast/);
  assert.equal(parseArguments(["--lane", "powershell"]).lane, "powershell");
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
const before = { home: process.env.HOME, data: process.env.WINGMAN_HOME, cwd: process.cwd(), extra: process.env.EDITH_HARNESS_PROBE };
const fixture = fixtureHome("harness-probe", { workspace: true, env: { EDITH_HARNESS_PROBE: "set" } });
const events = [];
fixture.quitAfter({ quit: async () => { events.push("agent quit, folder " + existsSync(fixture.root)); } });
fixture.teardown(() => events.push("first teardown"));
fixture.teardown(() => events.push("second teardown"));
test("inside", () => {
  if (process.env.HOME !== fixture.home || process.env.USERPROFILE !== fixture.home || homedir() !== fixture.home) throw new Error("HOME is not the fixture");
  if (process.env.WINGMAN_HOME) throw new Error("inherited data folder");
  if (process.cwd() !== fixture.workspace || process.env.EDITH_HARNESS_PROBE !== "set") throw new Error("not in the workspace");
});
after(() => writeFileSync(${JSON.stringify(record)}, JSON.stringify({ events, root: fixture.root, gone: !existsSync(fixture.root),
  restored: process.env.HOME === before.home && process.env.WINGMAN_HOME === before.data && process.cwd() === before.cwd && process.env.EDITH_HARNESS_PROBE === before.extra })));
`);
  // A runner of its own: without NODE_TEST_CONTEXT, which tells a child of
  // this runner to report to it instead.
  const env = { ...process.env, WINGMAN_HOME: join(scratch, "outside") };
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

// #803: a hung test fails after two minutes instead of holding the job, and
// each lane also reports its files' times and failed tests as JSON.
test("each lane has a time limit and a report, unless the options choose their own", () => {
  const lane = { name: "main", files: ["test/a.test.js"], options: [] };
  const args = laneArguments(lane, [], "lane.json");
  assert.equal(TEST_TIMEOUT_MS, 120_000);
  assert.deepEqual(args.slice(0, 3), ["--test", `--import=${MACHINE_GUARD}`, "--test-timeout=120000"]);
  assert.match(MACHINE_GUARD, /^file:.*\/test\/helpers\/machine-guard\.js$/, "every test process is guarded");
  assert.ok(args.includes("--test-reporter=spec") && args.includes("--test-reporter-destination=lane.json"));
  assert.match(args.find((arg) => arg.startsWith("--test-reporter=file:")), /scripts\/test-report\.js$/);
  assert.equal(args.at(-1), "test/a.test.js");
  const own = laneArguments(lane, ["--test-timeout=5000", "--test-reporter=tap"], "lane.json");
  assert.deepEqual(own, ["--test", `--import=${MACHINE_GUARD}`, "--test-timeout=5000", "--test-reporter=tap", "test/a.test.js"]);
});

test("the lanes' reports merge into one; a lane without one is incomplete", () => {
  const merged = mergeReports([
    { name: "main", passed: false, report: { files: { "test/a.test.js": 900, "test/b.test.js": 50 }, failed: [{ file: "test/a.test.js", name: "x" }] } },
    { name: "process", passed: false, report: null },
  ]);
  assert.deepEqual(merged, { passed: false, lanes: { main: { passed: false, complete: true }, process: { passed: false, complete: false } },
    files: { "test/a.test.js": 900, "test/b.test.js": 50 }, failed: [{ lane: "main", file: "test/a.test.js", name: "x" }] });
  assert.deepEqual(slowestFiles({ a: 1, b: 3, c: 2 }, 2), [["b", 3], ["c", 2]]);
});

test("the reporter writes each file's time and the failed top-level tests, names only", (t) => {
  const scratch = temporaryFolder("edith-report-", t);
  const file = join(scratch, "probe.test.mjs");
  writeFileSync(file, `
import test from "node:test";
test("passes", () => {});
test("fails", () => { throw new Error("secret detail"); });
test("parent", async (t) => { await t.test("child fails", () => { throw new Error("nested"); }); });
`);
  const out = join(scratch, "report.json");
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const reporter = new URL("../scripts/test-report.js", import.meta.url).href;
  const run = spawnSync(process.execPath, ["--test", `--test-reporter=${reporter}`, `--test-reporter-destination=${out}`, file], { cwd: scratch, encoding: "utf8", env });
  assert.equal(run.status, 1, run.stdout + run.stderr);
  const report = JSON.parse(readFileSync(out, "utf8"));
  assert.deepEqual(Object.keys(report.files), ["probe.test.mjs"]);
  assert.deepEqual(report.failed, [{ file: "probe.test.mjs", name: "fails" }, { file: "probe.test.mjs", name: "parent" }]);
  assert.doesNotMatch(JSON.stringify(report), /secret detail|nested/);
});

test("tests that start installed PowerShell hosts use the limited-concurrency process lane", () => {
  for (const name of readdirSync(TEST_FOLDER).filter((name) => name.endsWith(".test.js"))) {
    const source = readFileSync(new URL(name, TEST_FOLDER), "utf8");
    if (/from ["']\.\/powershells\.js["']/.test(source)) assert.ok(PROCESS_LANE.includes(name), name);
  }
});

test("the powershell lane names test files that start processes, once each", () => {
  const files = new Set(readdirSync(TEST_FOLDER));
  for (const name of POWERSHELL_LANE) assert.ok(files.has(name) && PROCESS_LANE.includes(name), name);
  assert.equal(new Set(POWERSHELL_LANE).size, POWERSHELL_LANE.length);
  assert.deepEqual(powershellLane(["a.test.js"]), { name: "powershell", files: ["test/a.test.js"], options: [`--test-concurrency=${PROCESS_LANE_CONCURRENCY}`] });
});
