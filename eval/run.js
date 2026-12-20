// npm run eval: Orion's live eval harness (#786).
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
//
// A task that needs Orion's own browser (needs: "desktop") runs in the
// desktop runtime (eval/desktop-host.js) where it and a display are, and is
// skipped elsewhere (eval/lib/desktop.js): skipped tasks are listed, never
// counted as failures.
import { fork, spawn } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_TIMEOUT_MS, loadTasks, selectTasks } from "./lib/tasks.js";
import { SKILLS_DIR, createFixture } from "./lib/fixture.js";
import { SCRIPTED_SETTINGS, runEnvironment, savedProvider, scriptedProvider } from "./lib/provider.js";
import { startScriptedModel } from "./lib/scripted-model.js";
import { SITES_DIR, startFixtureSite } from "./lib/fixture-site.js";
import { desktopEnvironment, desktopRuntime } from "./lib/desktop.js";
import { RESULT_FORMAT, assertContentFree } from "./lib/record.js";
import { baselineFrom, compare, formatComparison, readBaseline, summarize } from "./lib/compare.js";
import { stopChildTree } from "../src/process-tree.js";

const EVAL_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_DIR = resolve(EVAL_DIR, "..");
export const TASKS_DIR = join(EVAL_DIR, "tasks");
export const FIXTURES_DIR = join(EVAL_DIR, "fixtures");
export const RESULTS_DIR = join(EVAL_DIR, "results");
const WORKER = join(EVAL_DIR, "worker.js");
const DESKTOP_HOST = join(EVAL_DIR, "desktop-host.js");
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

function orionVersion() {
  return JSON.parse(readFileSync(join(REPO_DIR, "package.json"), "utf8")).version;
}

// The run's process: the worker itself, or for a task that needs the
// desktop, the desktop runtime with eval/desktop-host.js, which starts the
// worker and passes its messages on.
function startRunProcess(task, fixture, env, { verbose, desktop }) {
  const stdio = verbose ? ["ignore", "inherit", "inherit", "ipc"] : ["ignore", "ignore", "ignore", "ipc"];
  // Its own process group elsewhere than Windows, so the tree can be ended.
  const options = { cwd: fixture.workspace, detached: process.platform !== "win32", stdio };
  if (task.needs === "desktop") return spawn(desktop, [DESKTOP_HOST], { ...options, env: desktopEnvironment(env) });
  return fork(WORKER, [], { ...options, env });
}

// Runs the worker for one task in its fixture. Resolves the worker's
// message: { type: "result", result } or { type: "error", error_kind }.
// When its time is up the run is asked to stop (its request is cancelled,
// as /stop does) and still reports its counts, marked as timed out; one that
// has not reported STOP_GRACE_MS later is ended with everything it started
// (a shell, Claude Code).
function runWorker(task, fixture, env, { timeoutMs, verbose, tasksDir, vars = {}, desktop = null }) {
  const child = startRunProcess(task, fixture, env, { verbose, desktop });
  const reply = workerReply(child, timeoutMs);
  child.send({ taskFile: join(tasksDir, `${task.id}.js`), taskId: task.id, vars, verbose });
  return reply;
}

// The desktop host forwards the result before it closes the browser. Keep
// the fixture until the worker exits and releases its working directory.
// A result stops the task clock but cannot leave a stuck host unbounded.
export function workerReply(child, timeoutMs) {
  return new Promise((resolveRun) => {
    let reply = null;
    let settled = false;
    let timedOut = false;
    let forcingExit = false;
    let grace = null;
    const finish = (message) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(grace);
      if (!timedOut) resolveRun(message);
      else resolveRun(message.type === "result" ? { ...message, timedOut: true } : { type: "error", error_kind: "timeout" });
    };
    const stop = () => {
      // The task clock stopped at its report. A host that takes too long
      // to release the fixture is a separate shutdown problem. Keep the
      // result (and any real task timeout), including when kill emits exit.
      forcingExit = true;
      stopChildTree(child).finally(() => finish(reply ? { ...reply, exitForced: true } : { type: "error", error_kind: "timeout" }));
    };
    const timer = setTimeout(() => {
      timedOut = true;
      grace = setTimeout(stop, STOP_GRACE_MS);
      try { child.send({ type: "stop" }); } catch { /* already gone */ }
    }, timeoutMs);
    child.on("message", (message) => {
      if (settled || reply || (message?.type !== "result" && message?.type !== "error")) return;
      reply = message;
      clearTimeout(timer);
      grace ??= setTimeout(stop, STOP_GRACE_MS);
    });
    child.on("error", () => { if (!forcingExit) finish({ type: "error", error_kind: "worker_failed" }); });
    child.once("exit", (code) => {
      if (!forcingExit) finish(code === 0 && reply ? reply :
        { type: "error", error_kind: code === 0 ? "no_result" : "worker_exit" });
    });
  });
}

async function runOnce(task, runIndex, options, context) {
  const settings = { ...(options.dryRun ? SCRIPTED_SETTINGS : context.provider.settings), ...task.settings };
  const fixture = createFixture(task.id, context.fixturesDir, { settings, skills: task.skills ?? [], skillsDir: context.skillsDir });
  let site = null;
  let model = null;
  const startedAt = new Date().toISOString();
  try {
    site = task.site ? await startFixtureSite(task.id, fixture.root, { sitesDir: context.sitesDir }) : null;
    const vars = site ? { SITE: site.url } : {};
    model = options.dryRun ? await startScriptedModel(task, { WORKSPACE: fixture.workspace, ...vars }) : null;
    const provider = model ? scriptedProvider(model.url) : context.provider;
    const env = runEnvironment(fixture, provider, { settingNames: context.settingNames });
    const timeoutMs = task.timeoutMs ?? (options.dryRun ? DRY_RUN_TIMEOUT_MS : DEFAULT_TIMEOUT_MS);
    const message = await runWorker(task, fixture, env, { timeoutMs, verbose: options.verbose, tasksDir: context.tasksDir, vars, desktop: context.desktop });
    const base = { format: RESULT_FORMAT, task: task.id, run: runIndex, suite: options.suite, dry_run: options.dryRun,
      provider: provider.id, kind: provider.kind, model: provider.model, tool_mode: provider.toolMode,
      approval_mode: "auto", orion: context.version, started_at: startedAt };
    let record = message.type === "result" ? { ...base, ...message.result, ...(message.timedOut ? { pass: false, error_kind: "timeout" } : {}) }
      : { ...base, pass: false, false_success: false, error_kind: message.error_kind ?? "error" };
    if (message.exitForced) record.exit_forced = true;
    if (model && task.forgetBeforePrompt && record.checks) {
      const seeded = Boolean(model.stats.seedSeen);
      const forgotten = model.stats.rounds > 0 && !model.stats.staleSeen;
      Object.assign(record.checks, { memory_present_before: seeded, memory_absent_after: forgotten });
      if (record.pass && (!seeded || !forgotten)) {
        record.pass = false;
        record.false_success = true;
      }
    }
    // Every request the scripted model saw came through Orion's own
    // openai SDK client: the harness adds no HTTP client of its own.
    if (model && model.stats.requests !== model.stats.sdkRequests) {
      record = { ...record, pass: false, error_kind: "request_not_from_sdk" };
    }
    assertContentFree(record);
    return record;
  } finally {
    await model?.close();
    await site?.close();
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

// The whole eval. log: where progress and the summary go; tasksDir,
// fixturesDir, skillsDir and sitesDir: other tasks (the harness's own
// tests); desktop: the desktop runtime check (eval/lib/desktop.js).
// Returns { results, summary, skipped, file, comparison, baseline }.
export async function runEval(options, { log = console.log, tasksDir = TASKS_DIR, fixturesDir = FIXTURES_DIR, skillsDir = SKILLS_DIR,
  sitesDir = SITES_DIR, desktop = desktopRuntime } = {}) {
  const selected = selectTasks(await loadTasks(tasksDir), options);
  if (!selected.length) throw new Error("No eval tasks selected.");
  const runtime = selected.some((task) => task.needs === "desktop") ? await desktop() : { executable: null };
  const skipped = selected.filter((task) => task.needs === "desktop" && !runtime.executable).map((task) => task.id);
  for (const id of skipped) log(`Skipped ${id}: it needs Orion's browser in the desktop app, and here there is ${runtime.reason ?? "no desktop"}.`);
  const tasks = selected.filter((task) => !skipped.includes(task.id));
  if (!tasks.length) throw new Error("Every selected eval task needs the desktop, which this computer cannot start.");
  const context = {
    version: orionVersion(), tasksDir, fixturesDir, skillsDir, sitesDir, desktop: runtime.executable,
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
      // A failed run whose reply holds tool text while no tool ran (#964).
      const madeUp = !record.pass && record.tool_calls === 0 && record.reply_lint?.fabricated_session === true;
      log(`  ${task.id} #${run}: ${record.error_kind ? `error (${record.error_kind})` : record.pass ? "pass" : "fail"}` +
        `${madeUp ? " (tool session written as text, nothing ran)" : ""}` +
        `${record.exit_forced ? " (host forced to exit after reporting)" : ""}` +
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
    baseline = baselineFrom(results, { provider: providerId, kind: first.kind, model: first.model, tool_mode: first.tool_mode, orion: context.version });
    mkdirSync(dirname(options.writeBaseline), { recursive: true });
    writeFileSync(options.writeBaseline, `${JSON.stringify(baseline, null, 2)}\n`);
    log(`Baseline saved: ${options.writeBaseline}`);
  }
  return { results, summary, skipped, file, comparison, baseline };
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
