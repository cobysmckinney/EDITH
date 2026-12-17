// npm test: every test/*.test.js file, in two lanes. On small Windows
// machines the main lane finishes before the process lane starts.
// The main lane runs at Node's default concurrency; the process lane
// (the files in test/helpers/lanes.js, which start PowerShell, installers and
// agents) runs two files at a time, so no more than two of them compete on a
// small runner. Each line of output starts with its lane's name. The exit
// code is 1 if either lane failed. A test that runs over two minutes fails
// (--test-timeout), and the slowest files are listed at the end.
//
//   npm test                                   both lanes
//   npm test -- --lane process                 one lane (main or process)
//   npm test -- --lane powershell              the files that start PowerShell (CI's Windows PowerShell 5.1 lane)
//   npm test -- --report results.json          also write what ran and failed (CI's nightly, #803)
//   npm test -- --test-name-pattern=PDF        other options go to node --test
//
// On Windows, CI runs it on the desktop runtime's Node, as Wingman runs
// (.github/workflows/ci.yml). Each lane runs on the same executable
// (process.execPath), so it starts no other runtime.
//
// To run some files, name them to node --test (node --test test/x.test.js);
// node --test "test/*.test.js" still runs everything in one pass.
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { removeTreeSync } from "../src/core/remove-tree.js";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { isEntryPoint } from "../src/entry-point.js";
import { POWERSHELL_LANE, PROCESS_LANE, PROCESS_LANE_CONCURRENCY } from "../test/helpers/lanes.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
// main and process make up npm test; powershell is chosen by name only.
export const LANE_NAMES = ["main", "process", "powershell"];
export const TEST_TIMEOUT_MS = 120_000;
const SLOWEST_SHOWN = 10;
const REPORTER = pathToFileURL(fileURLToPath(new URL("./test-report.js", import.meta.url))).href;
export const MACHINE_GUARD = pathToFileURL(fileURLToPath(new URL("../test/helpers/machine-guard.js", import.meta.url))).href;

// The powershell lane: POWERSHELL_LANE, two files at a time.
export function powershellLane(files = POWERSHELL_LANE) {
  return { name: "powershell", files: files.map((name) => `test/${name}`), options: [`--test-concurrency=${PROCESS_LANE_CONCURRENCY}`] };
}

// The lanes for these test file names: { name, files, options } each, files
// relative to the project folder, empty lanes left out.
export function testLanes(fileNames, processLane = PROCESS_LANE) {
  const inProcessLane = new Set(processLane);
  const tests = fileNames.filter((name) => name.endsWith(".test.js")).sort();
  const lanes = [
    { name: "main", files: tests.filter((name) => !inProcessLane.has(name)), options: [] },
    { name: "process", files: tests.filter((name) => inProcessLane.has(name)), options: [`--test-concurrency=${PROCESS_LANE_CONCURRENCY}`] },
  ];
  return lanes
    .map((lane) => ({ ...lane, files: lane.files.map((name) => `test/${name}`) }))
    .filter((lane) => lane.files.length);
}

// { lane, report, extra } from the command line: --lane NAME picks one
// lane, --report FILE writes the results there; every other argument is an
// option for node --test.
export function parseArguments(args) {
  let lane = null, report = null;
  const extra = [];
  const valueOf = (arg, name, index) => arg === name ? args[index + 1] : arg.slice(name.length + 1);
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--report" || arg.startsWith("--report=")) {
      report = valueOf(arg, "--report", index);
      if (arg === "--report") index++;
      if (!report) throw new Error("--report needs a file.");
      continue;
    }
    if (arg !== "--lane" && !arg.startsWith("--lane=")) { extra.push(arg); continue; }
    const value = valueOf(arg, "--lane", index);
    if (arg === "--lane") index++;
    if (!LANE_NAMES.includes(value)) throw new Error(`Unknown lane: ${value ?? "(none)"}. Lanes: ${LANE_NAMES.join(", ")}.`);
    lane = value;
  }
  return { lane, report, extra };
}

// node --test's arguments for one lane: the time limit and the reporters
// (spec for people, test-report.js into reportFile), unless the options
// given choose their own, then the lane's options, the others and its files.
export function laneArguments(lane, extra, reportFile) {
  const own = (option) => extra.some((arg) => arg === option || arg.startsWith(`${option}=`));
  // Every test process is kept away from this computer's own Wingman and
  // from asking for an administrator (test/helpers/machine-guard.js).
  return ["--test", `--import=${MACHINE_GUARD}`,
    ...(own("--test-timeout") ? [] : [`--test-timeout=${TEST_TIMEOUT_MS}`]),
    ...(own("--test-reporter") || !reportFile ? [] : ["--test-reporter=spec", "--test-reporter-destination=stdout",
      `--test-reporter=${REPORTER}`, `--test-reporter-destination=${reportFile}`]),
    ...lane.options, ...extra, ...lane.files];
}

// The lanes' results as one: { passed, lanes: { name: { passed, complete } },
// files: { file: ms }, failed: [{ lane, file, name }] }. A lane without a
// report (it crashed, or was stopped) is not complete.
export function mergeReports(results) {
  const merged = { passed: results.every((result) => result.passed), lanes: {}, files: {}, failed: [] };
  for (const { name, passed, report } of results) {
    merged.lanes[name] = { passed, complete: Boolean(report) };
    Object.assign(merged.files, report?.files ?? {});
    merged.failed.push(...(report?.failed ?? []).map((entry) => ({ lane: name, ...entry })));
  }
  return merged;
}

// The slowest files, slowest first: [file, ms] each.
export function slowestFiles(files, count = SLOWEST_SHOWN) {
  return Object.entries(files).sort(([, a], [, b]) => b - a).slice(0, count);
}

function readReport(path) {
  try { return JSON.parse(readFileSync(path, "utf8").trim().split("\n").at(-1)); } catch { return null; }
}

// Copies a stream to out, each line led by prefix.
function prefixLines(stream, out, prefix) {
  createInterface({ input: stream, crlfDelay: Infinity }).on("line", (line) => out.write(`${prefix}${line}\n`));
}

// Runs one lane's node --test; resolves whether it passed. With prefix, its
// output is labelled line by line (lanes running together); else passed
// through as it is.
function runLane(lane, extra, { prefix = false, reportFile = null } = {}) {
  const label = prefix ? `[${lane.name}] ` : "";
  console.log(`${label}# Lane ${lane.name}: ${lane.files.length} files${lane.options.length ? ` (${lane.options.join(" ")})` : ""}`);
  return new Promise((resolve) => {
    const child = spawn(process.execPath, laneArguments(lane, extra, reportFile),
      { cwd: ROOT, stdio: prefix ? ["ignore", "pipe", "pipe"] : "inherit" });
    if (prefix) { prefixLines(child.stdout, process.stdout, label); prefixLines(child.stderr, process.stderr, label); }
    child.once("error", (error) => { console.error(`${label}# Lane ${lane.name} did not start: ${error.message}`); resolve(false); });
    child.once("close", (code) => resolve(code === 0));
  });
}

// On a four-CPU Windows runner the main lane alone runs three files at
// once. Starting two more with PowerShell children at the same time can
// exhaust the PDF worker's startup and extraction budget. Keep the same
// limits and run both lanes even when the first one fails.
export async function runLanes(lanes, run, { platform = process.platform, cpus = availableParallelism() } = {}) {
  if (platform !== "win32" || cpus > 4) return Promise.all(lanes.map(run));
  const results = [];
  for (const lane of lanes) results.push(await run(lane));
  return results;
}

async function main(args) {
  let parsed;
  try { parsed = parseArguments(args); } catch (error) { console.error(error.message); return 2; }
  const lanes = parsed.lane === "powershell" ? [powershellLane()]
    : testLanes(readdirSync(new URL("../test/", import.meta.url))).filter((lane) => !parsed.lane || lane.name === parsed.lane);
  const work = mkdtempSync(join(tmpdir(), "wingman-test-report-"));
  try {
    const reportFile = (lane) => join(work, `${lane.name}.json`);
    const passed = await runLanes(lanes, (lane) => runLane(lane, parsed.extra, { prefix: lanes.length > 1, reportFile: reportFile(lane) }));
    const merged = mergeReports(lanes.map((lane, index) => ({ name: lane.name, passed: passed[index], report: readReport(reportFile(lane)) })));
    const slowest = slowestFiles(merged.files);
    if (slowest.length) console.log(`# Slowest files:\n${slowest.map(([file, ms]) => `#   ${(ms / 1000).toFixed(1).padStart(6)} s  ${file}`).join("\n")}`);
    if (parsed.report) writeFileSync(parsed.report, `${JSON.stringify({ ...merged, node: process.versions.node, electron: process.versions.electron ?? null }, null, 2)}\n`);
    const failed = lanes.filter((_, index) => !passed[index]).map((lane) => lane.name);
    // A long second lane can push the first lane's failure out of the CI log tail.
    for (const { lane, file, name } of merged.failed) console.error(`# [${lane}] ${file}: ${name}`);
    if (failed.length) console.error(`# Failed: the ${failed.join(" and ")} lane${failed.length > 1 ? "s" : ""}.`);
    else console.log(`# Passed: ${lanes.map((lane) => lane.name).join(" and ")} (Node ${process.versions.node}${process.versions.electron ? `, Electron ${process.versions.electron}` : ""}).`);
    return failed.length ? 1 : 0;
  } finally { removeTreeSync(work); }
}

if (isEntryPoint(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
