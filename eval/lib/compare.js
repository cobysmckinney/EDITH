// Per-task summaries of eval runs, the committed baseline made from them
// (eval/baselines/<provider>.json), and the comparison --compare prints.
// Numbers only: a baseline holds no task text, replies or paths.
import { assertContentFree } from "./record.js";

export const BASELINE_FORMAT = 1;

// The numbers summarized per task, by where each is in a result line.
export const METRICS = Object.freeze({
  rounds: (result) => result.rounds,
  tool_calls: (result) => result.tool_calls,
  weighted_tokens: (result) => result.tokens?.weighted,
  prompt_tokens: (result) => result.tokens?.prompt,
  cached_tokens: (result) => result.tokens?.cached,
  cache_write_tokens: (result) => result.tokens?.cache_write,
  completion_tokens: (result) => result.tokens?.completion,
  max_result_chars: (result) => result.max_result_chars,
  wall_ms: (result) => result.wall_ms,
  reply_chars: (result) => result.reply_lint?.chars,
});

const round2 = (value) => Math.round(value * 100) / 100;

function spread(values) {
  const numbers = values.filter(Number.isFinite);
  if (!numbers.length) return { mean: 0, min: 0, max: 0 };
  return { mean: round2(numbers.reduce((sum, value) => sum + value, 0) / numbers.length), min: Math.min(...numbers), max: Math.max(...numbers) };
}

// { [task]: { runs, pass_rate, false_success_rate, errors, <metric>: { mean, min, max } } }
export function summarize(results) {
  const byTask = new Map();
  for (const result of results) {
    if (!byTask.has(result.task)) byTask.set(result.task, []);
    byTask.get(result.task).push(result);
  }
  const tasks = {};
  for (const [task, runs] of byTask) {
    const completed = runs.filter((run) => !run.error_kind);
    tasks[task] = {
      runs: runs.length,
      pass_rate: round2(runs.filter((run) => run.pass).length / runs.length),
      false_success_rate: round2(runs.filter((run) => run.false_success).length / runs.length),
      errors: runs.length - completed.length,
      ...Object.fromEntries(Object.entries(METRICS).map(([name, read]) => [name, spread(completed.map(read))])),
    };
  }
  return tasks;
}

// The baseline file's object for these results. meta: { provider, kind,
// model, tool_mode, wingman }.
export function baselineFrom(results, meta) {
  const runs = Math.max(0, ...Object.values(summarize(results)).map((task) => task.runs));
  const baseline = { format: BASELINE_FORMAT, ...meta, runs_per_task: runs, tasks: summarize(results) };
  assertContentFree(baseline);
  return baseline;
}

export function readBaseline(text) {
  let baseline;
  try { baseline = JSON.parse(text); } catch { throw new Error("The baseline is not valid JSON."); }
  if (baseline?.format !== BASELINE_FORMAT || !baseline.tasks || typeof baseline.tasks !== "object") {
    throw new Error(`The baseline is not an eval baseline (format ${BASELINE_FORMAT}).`);
  }
  assertContentFree(baseline);
  return baseline;
}

const percent = (from, to) => (from ? `${to >= from ? "+" : ""}${Math.round(((to - from) / from) * 100)}%` : to ? "new" : "0%");
const signed = (value) => `${value >= 0 ? "+" : ""}${round2(value)}`;
const range = (metric) => (metric.min === metric.max ? `${metric.min}` : `${metric.min}-${metric.max}`);

// Rows of the comparison: per task, the pass rate and each main metric now
// and in the baseline, the change, and the spread across runs (min-max).
export function compare(current, baseline) {
  const rows = [];
  const names = [...new Set([...Object.keys(baseline.tasks), ...Object.keys(current)])];
  for (const task of names) {
    const now = current[task];
    const before = baseline.tasks[task];
    if (!now || !before) { rows.push({ task, missing: now ? "baseline" : "this run" }); continue; }
    rows.push({
      task,
      pass_rate: { now: now.pass_rate, before: before.pass_rate, delta: round2(now.pass_rate - before.pass_rate) },
      ...Object.fromEntries(["rounds", "weighted_tokens", "wall_ms"].map((metric) => [metric, {
        now: now[metric].mean, before: before[metric]?.mean ?? 0,
        delta: percent(before[metric]?.mean ?? 0, now[metric].mean),
        spread_now: range(now[metric]), spread_before: before[metric] ? range(before[metric]) : "-",
      }])),
      below_baseline: now.pass_rate < before.pass_rate,
    });
  }
  return rows;
}

function table(header, lines) {
  const all = [header, ...lines];
  const widths = header.map((_, column) => Math.max(...all.map((line) => String(line[column]).length)));
  return all.map((line) => line.map((cell, column) => String(cell).padEnd(widths[column])).join("  ").trimEnd()).join("\n");
}

export function formatComparison(rows, baseline) {
  const lines = rows.map((row) => row.missing
    ? [row.task, `not in ${row.missing}`, "", "", "", ""]
    : [row.task,
      `${row.pass_rate.before} -> ${row.pass_rate.now} (${signed(row.pass_rate.delta)})${row.below_baseline ? " BELOW" : ""}`,
      `${row.rounds.before} -> ${row.rounds.now} (${row.rounds.delta}) [${row.rounds.spread_before} | ${row.rounds.spread_now}]`,
      `${row.weighted_tokens.before} -> ${row.weighted_tokens.now} (${row.weighted_tokens.delta}) [${row.weighted_tokens.spread_before} | ${row.weighted_tokens.spread_now}]`,
      `${row.wall_ms.before} -> ${row.wall_ms.now} (${row.wall_ms.delta})`,
      `${row.wall_ms.spread_before} | ${row.wall_ms.spread_now}`]);
  const title = `Compared with the baseline for ${baseline.provider ?? "?"} (${baseline.model ?? "?"}, ${baseline.runs_per_task ?? "?"} runs per task)`;
  return `${title}\nmean before -> now (change) [spread across runs: baseline | now]\n\n${table(
    ["task", "pass rate", "rounds", "weighted tokens", "wall ms", "wall spread"], lines)}`;
}
