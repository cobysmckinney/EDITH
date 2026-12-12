// npm run eval: Wingman's live eval harness (#786).
//
//   npm run eval -- --dry-run                  every quick task against the scripted model, offline
//   npm run eval                               the quick check against the active saved provider
//   npm run eval -- --full                     every task, 3 runs each (before a release)
//   npm run eval -- --compare eval/baselines/claude.json
//   npm run eval -- --full --write-baseline eval/baselines/claude.json
//
// Each run of each task is its own process (eval/worker.js) in a new fixture
// home and workspace (eval/lib/fixture.js): the real agent engine against a
// real provider, or the scripted one. Results are one JSON line per run in
// eval/results/ (not committed): counts and verdicts only, never a message,
// reply, page, path or tool argument (eval/lib/record.js). Opt-in: a real
// model is never used by `npm test` or CI; only --dry-run is.
import { fork } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_TIMEOUT_MS, loadTasks, selectTasks } from "./lib/tasks.js";
import { createFixture } from "./lib/fixture.js";
import { SCRIPTED_SETTINGS, runEnvironment, savedProvider, scriptedProvider } from "./lib/provider.js";
import { startScriptedModel } from "./lib/scripted-model.js";
import { RESULT_FORMAT, assertContentFree } from "./lib/record.js";
import { baselineFrom, compare, formatComparison, readBaseline, summarize } from "./lib/compare.js";
import { stopChildTree } from "../src/process-tree.js";

const EVAL_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_DIR = resolve(EVAL_DIR, "..");
export const TASKS_DIR = join(EVAL_DIR, "tasks");
export const FIXTURES_DIR = join(EVAL_DIR, "fixtures");
export const RESULTS_DIR = join(EVAL_DIR, "results");
const WORKER = join(EVAL_DIR, "worker.js");
const DRY_RUN_TIMEOUT_MS = 120_000;
const STOP_GRACE_MS = 30_000;
// Result files kept in the results folder; older ones are removed.
const KEEP_RESULT_FILES = 100;
const MAX_RUNS = 10;

const USAGE = `Usage: npm run eval -- [options]
  --dry-run            use the scripted model (offline; no provider, nothing of yours is read)
  --quick              the quick check: tasks marked quick, 1 run each (default)
  --full               every task, 3 runs each
  --task <id>          only this task (repeat or separate with commas)
  --runs <n>           runs per task (1-${MAX_RUNS})
  --provider <id>      a saved provider (default: the active one)
  --model <id>         the model (default: the provider's current one)
  --compare <file>     print per-task changes and spread against a baseline
  --write-baseline <file>  save these runs as a baseline (numbers only)
  --out <folder>       where result files go (default eval/results)
  --verbose            show each run's own output (it may contain task text; it is never saved)`;

export function parseArguments(argv) {
  const options = { dryRun: false, suite: "quick", only: [], runs: null, providerId: null, model: null,
    compare: null, writeBaseline: null, out: RESULTS_DIR, verbose: false, help: false };
  const value = (index, name) => {
    const next = argv[index + 1];
    if (next === undefined || next.startsWith("--")) throw new Error(`${name} needs a value.`);
    return next;
  };
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    switch (argument) {
      case "--dry-run": options.dryRun = true; break;
      case "--quick": options.suite = "quick"; break;
      case "--full": options.suite = "full"; break;
      case "--verbose": options.verbose = true; break;
      case "--help": case "-h": options.help = true; break;
      case "--task": options.only.push(...value(index++, argument).split(",").map((id) => id.trim()).filter(Boolean)); break;
      case "--runs": {
        const runs = Number(value(index++, argument));
        if (!Number.isInteger(runs) || runs < 1 || runs > MAX_RUNS) throw new Error(`--runs is a whole number from 1 to ${MAX_RUNS}.`);
        options.runs = runs;
        break;
      }
      case "--provider": options.providerId = value(index++, argument); break;
      case "--model": options.model = value(index++, argument); break;
      case "--compare": options.compare = resolve(value(index++, argument)); break;
      case "--write-baseline": options.writeBaseline = resolve(value(index++, argument)); break;
      case "--out": options.out = resolve(value(index++, argument)); break;
      default: throw new Error(`Unknown option ${argument}.\n${USAGE}`);
    }
  }
  if (options.only.length) options.suite = "custom";
  options.runs ??= options.suite === "full" ? 3 : 1;
  return options;
}

async function settingEnvironmentNames() {
  // A setting may be read under more than one name (src/env-names.js).
  const { SETTINGS, settingEnvNames } = await import("../src/settings-registry.js");
  return SETTINGS.flatMap((entry) => settingEnvNames(entry));
}

function wingmanVersion() {
  return JSON.parse(readFileSync(join(REPO_DIR, "package.json"), "utf8")).version;
}

// Runs the worker for one task in its fixture. Resolves the worker's
// message: { type: "result", result } or { type: "error", error_kind }.
// When its time is up the run is asked to stop (its request is cancelled,
// as /stop does) and still reports its counts, marked as timed out; one that
// has not reported STOP_GRACE_MS later is ended with everything it started
// (a shell, Claude Code).
function runWorker(task, fixture, env, { timeoutMs, verbose, tasksDir }) {
  return new Promise((resolveRun) => {
    // Its own process group elsewhere than Windows, so the tree can be ended.
    const child = fork(WORKER, [], { cwd: fixture.workspace, env, detached: process.platform !== "win32",
      stdio: verbose ? ["ignore", "inherit", "inherit", "ipc"] : ["ignore", "ignore", "ignore", "ipc"] });
    let settled = false;
    let timedOut = false;
    let grace = null;
    const finish = (message) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(grace);
      if (!timedOut) resolveRun(message);
      else resolveRun(message.type === "result" ? { ...message, timedOut: true } : { type: "error", error_kind: "timeout" });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.send({ type: "stop" }); } catch { /* already gone */ }
      grace = setTimeout(() => {
        stopChildTree(child).finally(() => finish({ type: "error", error_kind: "timeout" }));
      }, STOP_GRACE_MS);
    }, timeoutMs);
    child.on("message", finish);
    child.on("error", () => finish({ type: "error", error_kind: "worker_failed" }));
    child.on("exit", (code) => finish({ type: "error", error_kind: timedOut ? "timeout" : code ? "worker_exit" : "no_result" }));
    child.send({ taskFile: join(tasksDir, `${task.id}.js`), taskId: task.id, verbose });
  });
}

async function runOnce(task, runIndex, options, context) {
  const fixture = createFixture(task.id, context.fixturesDir, { settings: options.dryRun ? SCRIPTED_SETTINGS : context.provider.settings });
  const model = options.dryRun ? await startScriptedModel(task, { WORKSPACE: fixture.workspace }) : null;
  const provider = model ? scriptedProvider(model.url) : context.provider;
  const startedAt = new Date().toISOString();
  try {
    const env = runEnvironment(fixture, provider, { settingNames: context.settingNames });
    const timeoutMs = task.timeoutMs ?? (options.dryRun ? DRY_RUN_TIMEOUT_MS : DEFAULT_TIMEOUT_MS);
    const message = await runWorker(task, fixture, env, { timeoutMs, verbose: options.verbose, tasksDir: context.tasksDir });
    const base = { format: RESULT_FORMAT, task: task.id, run: runIndex, suite: options.suite, dry_run: options.dryRun,
      provider: provider.id, kind: provider.kind, model: provider.model, tool_mode: provider.toolMode,
      approval_mode: task.approvalMode ?? "ask", wingman: context.version, started_at: startedAt };
    let record = message.type === "result" ? { ...base, ...message.result, ...(message.timedOut ? { pass: false, error_kind: "timeout" } : {}) }
      : { ...base, pass: false, false_success: false, error_kind: message.error_kind ?? "error" };
    // Every request the scripted model saw came through Wingman's own
    // openai SDK client: the harness adds no HTTP client of its own.
    if (model && model.stats.requests !== model.stats.sdkRequests) {
      record = { ...record, pass: false, error_kind: "request_not_from_sdk" };
    }
    assertContentFree(record);
    return record;
  } finally {
    await model?.close();
    try { fixture.remove(); } catch { /* a temporary folder; Windows may still hold a file */ }
  }
}

function writeResults(results, options, providerId) {
  mkdirSync(options.out, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const file = join(options.out, `${stamp}-${providerId}-${options.suite}.jsonl`);
  writeFileSync(file, results.map((result) => JSON.stringify(result)).join("\n") + "\n");
  const files = readdirSync(options.out).filter((name) => name.endsWith(".jsonl")).sort();
  for (const old of files.slice(0, Math.max(0, files.length - KEEP_RESULT_FILES))) rmSync(join(options.out, old), { force: true });
  return file;
}

function formatSummary(summary) {
  const rows = Object.entries(summary).map(([task, entry]) => [task, `${Math.round(entry.pass_rate * entry.runs)}/${entry.runs}`,
    entry.false_success_rate ? `${Math.round(entry.false_success_rate * entry.runs)}` : "0", entry.errors, entry.rounds.mean,
    entry.tool_calls.mean, entry.weighted_tokens.mean, entry.wall_ms.mean]);
  const header = ["task", "passed", "false success", "errors", "rounds", "tool calls", "weighted tokens", "wall ms"];
  const widths = header.map((_, column) => Math.max(...[header, ...rows].map((row) => String(row[column]).length)));
  return [header, ...rows].map((row) => row.map((cell, column) => String(cell).padEnd(widths[column])).join("  ").trimEnd()).join("\n");
}

// The whole eval. log: where progress and the summary go; tasksDir and
// fixturesDir: other tasks (the harness's own tests). Returns
// { results, summary, file, comparison, baseline }.
export async function runEval(options, { log = console.log, tasksDir = TASKS_DIR, fixturesDir = FIXTURES_DIR } = {}) {
  const tasks = selectTasks(await loadTasks(tasksDir), options);
  if (!tasks.length) throw new Error("No eval tasks selected.");
  const context = {
    version: wingmanVersion(), tasksDir, fixturesDir,
    settingNames: await settingEnvironmentNames(),
    provider: options.dryRun ? null : await savedProvider({ providerId: options.providerId, model: options.model }),
  };
  const providerId = context.provider?.id ?? "scripted";
  log(`Eval: ${tasks.length} task(s) x ${options.runs} run(s), ${options.dryRun ? "scripted model (dry run)" : `provider ${providerId}, model ${context.provider.model}`}.`);
  const results = [];
  for (const task of tasks) {
    for (let run = 1; run <= options.runs; run++) {
      const record = await runOnce(task, run, options, context);
      results.push(record);
      log(`  ${task.id} #${run}: ${record.error_kind ? `error (${record.error_kind})` : record.pass ? "pass" : "fail"}` +
        `${record.false_success ? ", false success" : ""}, ${record.rounds ?? 0} rounds, ${record.tokens?.weighted ?? 0} weighted tokens, ${record.wall_ms ?? 0} ms`);
    }
  }
  const file = writeResults(results, options, providerId);
  const summary = summarize(results);
  log(`\n${formatSummary(summary)}\n\nResults: ${file}`);
  let comparison = null;
  if (options.compare) {
    const baseline = readBaseline(readFileSync(options.compare, "utf8"));
    comparison = compare(summary, baseline);
    log(`\n${formatComparison(comparison, baseline)}`);
  }
  let baseline = null;
  if (options.writeBaseline) {
    const first = results[0];
    baseline = baselineFrom(results, { provider: providerId, kind: first.kind, model: first.model, tool_mode: first.tool_mode, wingman: context.version });
    mkdirSync(dirname(options.writeBaseline), { recursive: true });
    writeFileSync(options.writeBaseline, `${JSON.stringify(baseline, null, 2)}\n`);
    log(`Baseline saved: ${options.writeBaseline}`);
  }
  return { results, summary, file, comparison, baseline };
}

async function main() {
  let options;
  try { options = parseArguments(process.argv.slice(2)); }
  catch (error) { console.error(error.message); return 2; }
  if (options.help) { console.log(USAGE); return 0; }
  try {
    const { results } = await runEval(options);
    // A run that could not finish is the harness's problem; a failed check
    // is a finding, except in a dry run, where the script must pass.
    if (results.some((result) => result.error_kind)) return 1;
    return options.dryRun && results.some((result) => !result.pass) ? 1 : 0;
  } catch (error) {
    console.error(`Eval failed: ${error.message}`);
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main();
}
