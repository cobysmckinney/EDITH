// npm test: every test/*.test.js file, in two lanes that run at the same
// time. The main lane runs at Node's default concurrency; the process lane
// (the files in test/helpers/lanes.js, which start PowerShell, installers and
// agents) runs two files at a time, so no more than two of them compete on a
// small runner. Each line of output starts with its lane's name. The exit
// code is 1 if either lane failed.
//
//   npm test                                   both lanes
//   npm test -- --lane process                 one lane (main or process)
//   npm test -- --test-name-pattern=PDF        other options go to node --test
//
// To run some files, name them to node --test (node --test test/x.test.js);
// node --test "test/*.test.js" still runs everything in one pass.
import { spawn } from "node:child_process";
import { readdirSync } from "node:fs";
import { createInterface } from "node:readline";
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

// Copies a stream to out, each line led by prefix.
function prefixLines(stream, out, prefix) {
  createInterface({ input: stream, crlfDelay: Infinity }).on("line", (line) => out.write(`${prefix}${line}\n`));
}

// Runs one lane's node --test; resolves whether it passed. With prefix, its
// output is labelled line by line (lanes running together); else passed
// through as it is.
function runLane(lane, extra, { prefix = false } = {}) {
  const label = prefix ? `[${lane.name}] ` : "";
  console.log(`${label}# Lane ${lane.name}: ${lane.files.length} files${lane.options.length ? ` (${lane.options.join(" ")})` : ""}`);
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--test", ...lane.options, ...extra, ...lane.files],
      { cwd: ROOT, stdio: prefix ? ["ignore", "pipe", "pipe"] : "inherit" });
    if (prefix) { prefixLines(child.stdout, process.stdout, label); prefixLines(child.stderr, process.stderr, label); }
    child.once("error", (error) => { console.error(`${label}# Lane ${lane.name} did not start: ${error.message}`); resolve(false); });
    child.once("close", (code) => resolve(code === 0));
  });
}

async function main(args) {
  let parsed;
  try { parsed = parseArguments(args); } catch (error) { console.error(error.message); return 2; }
  const lanes = testLanes(readdirSync(new URL("../test/", import.meta.url))).filter((lane) => !parsed.lane || lane.name === parsed.lane);
  const results = await Promise.all(lanes.map((lane) => runLane(lane, parsed.extra, { prefix: lanes.length > 1 })));
  const failed = lanes.filter((_, index) => !results[index]).map((lane) => lane.name);
  if (failed.length) console.error(`# Failed: the ${failed.join(" and ")} lane${failed.length > 1 ? "s" : ""}.`);
  else console.log(`# Passed: ${lanes.map((lane) => lane.name).join(" and ")}.`);
  return failed.length ? 1 : 0;
}

if (isEntryPoint(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
