// npm test: every test/*.test.js file, in two lanes, one after the other.
// The main lane runs at Node's default concurrency; the process lane (the
// files in test/helpers/lanes.js, which start PowerShell, installers and
// agents) runs two files at a time, so they do not starve each other on a
// small runner. Both lanes run even when the first fails; the exit code is 1
// if either did.
//
//   npm test                                   both lanes
//   npm test -- --lane process                 one lane (main or process)
//   npm test -- --test-name-pattern=PDF        other options go to node --test
//
// To run some files, name them to node --test (node --test test/x.test.js);
// node --test "test/*.test.js" still runs everything in one pass.
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isEntryPoint } from "../src/entry-point.js";
import { PROCESS_LANE, PROCESS_LANE_CONCURRENCY } from "../test/helpers/lanes.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
export const LANE_NAMES = ["main", "process"];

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

// { lane, extra } from the command line: --lane NAME picks one lane; every
// other argument is an option for node --test.
export function parseArguments(args) {
  let lane = null;
  const extra = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg !== "--lane" && !arg.startsWith("--lane=")) { extra.push(arg); continue; }
    const value = arg === "--lane" ? args[++index] : arg.slice("--lane=".length);
    if (!LANE_NAMES.includes(value)) throw new Error(`Unknown lane: ${value ?? "(none)"}. Lanes: ${LANE_NAMES.join(", ")}.`);
    lane = value;
  }
  return { lane, extra };
}

function runLane(lane, extra) {
  console.log(`# Lane ${lane.name}: ${lane.files.length} files${lane.options.length ? ` (${lane.options.join(" ")})` : ""}`);
  const result = spawnSync(process.execPath, ["--test", ...lane.options, ...extra, ...lane.files], { cwd: ROOT, stdio: "inherit" });
  if (result.error) console.error(`# Lane ${lane.name} did not start: ${result.error.message}`);
  return result.status === 0;
}

function main(args) {
  let parsed;
  try { parsed = parseArguments(args); } catch (error) { console.error(error.message); return 2; }
  const lanes = testLanes(readdirSync(new URL("../test/", import.meta.url))).filter((lane) => !parsed.lane || lane.name === parsed.lane);
  const failed = lanes.filter((lane) => !runLane(lane, parsed.extra)).map((lane) => lane.name);
  if (failed.length) console.error(`# Failed: the ${failed.join(" and ")} lane${failed.length > 1 ? "s" : ""}.`);
  return failed.length ? 1 : 0;
}

if (isEntryPoint(import.meta.url)) process.exitCode = main(process.argv.slice(2));
