// The nightly's verdict (#803, .github/workflows/nightly.yml): the full
// Windows suite runs several times on each PowerShell edition, each run
// writing a report (npm test -- --report, scripts/run-tests.js). A test that
// failed in every run of an edition is broken, and so is a run that did not
// finish: either makes the nightly red, which stops that night's beta
// (release.yml runs after a green nightly only). A test that failed in only
// some runs is flaky: it is listed for the flaky-tests issue and does not
// stop the beta.
//
//   node scripts/nightly-verdict.js --reports <folder> --runs 3 [--summary <file>] [--flaky <file>]
// The folder holds <edition>-<run>.json (powershell-7-1.json, ...), each
// possibly inside a folder of the same name (how artifacts download).
import { appendFileSync, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isEntryPoint } from "../src/entry-point.js";

export const EDITIONS = ["powershell-7", "powershell-5.1"];

// { edition: [report or null for each run 1..runs] } from the folder.
export function readReports(folder, runs, editions = EDITIONS) {
  const result = {};
  for (const edition of editions) {
    result[edition] = [];
    for (let run = 1; run <= runs; run++) {
      const name = `${edition}-${run}.json`;
      const nested = join(folder, `${edition}-${run}`, name);
      const path = existsSync(nested) ? nested : join(folder, name);
      let report = null;
      try { if (statSync(path).isFile()) report = JSON.parse(readFileSync(path, "utf8")); } catch { report = null; }
      result[edition].push(report);
    }
  }
  return result;
}

const keyOf = (entry) => `${entry.file} › ${entry.name}`;

// { red, broken, flaky, incomplete }: broken and flaky are
// [{ edition, test, failures, runs }], incomplete [{ edition, run, reason }].
export function verdict(reports) {
  const broken = [], flaky = [], incomplete = [];
  for (const [edition, runs] of Object.entries(reports)) {
    const counts = new Map();
    runs.forEach((report, index) => {
      const run = index + 1;
      if (!report) { incomplete.push({ edition, run, reason: "no report: the run did not finish" }); return; }
      const unfinished = Object.entries(report.lanes ?? {}).filter(([, lane]) => !lane.complete).map(([name]) => name);
      if (unfinished.length || !Object.keys(report.lanes ?? {}).length) {
        incomplete.push({ edition, run, reason: `lane ${unfinished.join(", ") || "(none)"} did not finish` });
      }
      const failedLanes = Object.entries(report.lanes ?? {}).filter(([, lane]) => !lane.passed).map(([name]) => name);
      const named = new Set((report.failed ?? []).map((entry) => entry.lane));
      for (const lane of failedLanes) if (!named.has(lane)) incomplete.push({ edition, run, reason: `lane ${lane} failed without a named test` });
      for (const test of new Set((report.failed ?? []).map(keyOf))) counts.set(test, (counts.get(test) ?? 0) + 1);
    });
    for (const [test, failures] of counts) (failures === runs.length ? broken : flaky).push({ edition, test, failures, runs: runs.length });
  }
  const order = (a, b) => a.test.localeCompare(b.test) || a.edition.localeCompare(b.edition);
  return { red: broken.length > 0 || incomplete.length > 0, broken: broken.sort(order), flaky: flaky.sort(order), incomplete };
}

const line = (entry) => `- \`${entry.test}\` (${entry.edition}: failed ${entry.failures} of ${entry.runs})`;

// The step summary, in Markdown.
export function summaryText(result) {
  const parts = [result.red ? "## Nightly: red" : "## Nightly: green"];
  if (result.incomplete.length) parts.push("Runs that did not finish:", ...result.incomplete.map((entry) => `- ${entry.edition} run ${entry.run}: ${entry.reason}`));
  if (result.broken.length) parts.push("Failed in every run:", ...result.broken.map(line));
  if (result.flaky.length) parts.push("Failed only sometimes (flaky):", ...result.flaky.map(line));
  if (!result.red && !result.flaky.length) parts.push("Every test passed in every run.");
  return `${parts.join("\n")}\n`;
}

// The flaky-tests issue comment, or "" when nothing was flaky.
export function flakyText(result, { commit = "", date = "" } = {}) {
  if (!result.flaky.length) return "";
  return `Nightly ${date} at ${commit}: these tests failed only in some runs.\n\n${result.flaky.map(line).join("\n")}\n`;
}

function argument(args, name, fallback) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : fallback;
}

function main(args) {
  const folder = argument(args, "--reports");
  const runs = Number(argument(args, "--runs", "3"));
  if (!folder || !Number.isSafeInteger(runs) || runs < 1) {
    console.error("Usage: node scripts/nightly-verdict.js --reports <folder> --runs <n> [--summary <file>] [--flaky <file>]");
    return 2;
  }
  const result = verdict(readReports(folder, runs));
  const summary = summaryText(result);
  process.stdout.write(summary);
  const summaryFile = argument(args, "--summary");
  if (summaryFile) appendFileSync(summaryFile, summary);
  const flakyFile = argument(args, "--flaky");
  if (flakyFile) writeFileSync(flakyFile, flakyText(result, { commit: process.env.GITHUB_SHA ?? "", date: new Date().toISOString().slice(0, 10) }));
  return result.red ? 1 : 0;
}

if (isEntryPoint(import.meta.url)) process.exitCode = main(process.argv.slice(2));

