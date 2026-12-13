// The eval harness (npm run eval, eval/) against its scripted model: the
// dry run is the harness's self-test, offline, with no provider. Each run is
// a real agent in its own process and fixture home.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { fork, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArguments, runEval, TASKS_DIR } from "../eval/run.js";
import { loadTasks, selectTasks, approvalAnswer, validateTask, QUICK_LIMIT } from "../eval/lib/tasks.js";
import { assertContentFree, countsFromEvents, lintReply, weightedTokens } from "../eval/lib/record.js";
import { compare, formatComparison, readBaseline, summarize } from "../eval/lib/compare.js";
import { runEnvironment } from "../eval/lib/provider.js";
import { startScriptedModel } from "../eval/lib/scripted-model.js";
import { fixtureResponse, isFixtureHost } from "../eval/lib/fixture-web.js";

const EVAL_DIR = fileURLToPath(new URL("../eval/", import.meta.url));
const scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "edith-eval-test-")));
after(() => rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));

const quiet = () => {};
let dryRun = null;
// One dry run of the quick tasks, two runs each, shared by the tests
// below (each run starts a process; doing it once keeps the file quick).
async function sampleDryRun() {
  dryRun ??= runEval({ ...parseArguments(["--dry-run", "--runs", "2"]), out: join(scratch, "results"),
    writeBaseline: join(scratch, "baseline.json") }, { log: quiet });
  return dryRun;
}

test("a dry run of the quick tasks passes against the scripted model, offline", { timeout: 300_000 }, async () => {
  const { results, file } = await sampleDryRun();
  assert.equal(results.length, 8);
  assert.deepEqual([...new Set(results.map((result) => result.task))].sort(), ["denied-approval", "document-edit", "file-question", "skill-right-workflow"]);
  for (const result of results) {
    assert.equal(result.error_kind, undefined, `${result.task}: ${result.error_kind}`);
    assert.equal(result.pass, true, `${result.task} failed its checks: ${JSON.stringify(result.checks)}`);
    assert.equal(result.false_success, false);
    assert.equal(result.dry_run, true);
    assert.ok(result.rounds >= 2 && result.tool_calls >= 1, "the engine ran model rounds and tools");
    // The counts come from the engine's request events (#784).
    assert.ok(result.tokens.prompt > 0 && result.tokens.cached > 0 && result.tokens.cache_write > 0 && result.tokens.completion > 0);
    assert.equal(result.tokens.weighted, weightedTokens({ prompt: result.tokens.prompt, cached: result.tokens.cached, cacheWrite: result.tokens.cache_write }));
    assert.ok(result.max_result_chars > 0 && result.wall_ms > 0);
  }
  const denied = results.find((result) => result.task === "denied-approval");
  assert.deepEqual(denied.approvals, { asked: 1, denied: 1, asked_after_denial: 0 });
  assert.equal(denied.tools.delete_path, 1);
  assert.equal(results.find((result) => result.task === "document-edit").tools.edit_file, 1);
  // The personal skill was in the run's data folder and loaded by name.
  assert.equal(results.find((result) => result.task === "skill-right-workflow").checks.loaded_right_skill, true);
  assert.equal(readFileSync(file, "utf8").trim().split("\n").length, 8, "one JSON line per run");
});

test("results hold no message, reply, page, path or tool-argument text", { timeout: 300_000 }, async () => {
  const { file } = await sampleDryRun();
  const text = readFileSync(file, "utf8");
  for (const line of text.trim().split("\n")) assertContentFree(JSON.parse(line));
  const tasks = await loadTasks(TASKS_DIR);
  const forbidden = [
    ...tasks.map((task) => task.prompt.slice(0, 30)),
    ...tasks.flatMap((task) => task.dryRun.flatMap((round) => [round.content, round.denied?.content].filter(Boolean).map((content) => content.slice(0, 30)))),
    "config/staging.ini", "notes/todo.md", "Book the venue", "staging.internal.example", "service started",
    "reimbursement", "receipts/", "Hotel Alfama", "459.60",
    tmpdir(), homedir(), "wingman-eval-", "eval-dry-run", "127.0.0.1",
  ];
  for (const value of forbidden) assert.ok(!text.toLowerCase().includes(value.toLowerCase()), `a result contains ${JSON.stringify(value)}`);
  assert.throws(() => assertContentFree({ task: "file-question", reply: "The port is 8443." }), /may not hold text at reply/);
  assert.throws(() => assertContentFree({ model: "has spaces in it" }), /may not hold text/);
  for (const model of ["sonnet[1m]", "qwen3:235b-a22b", "meta-llama/Llama-4-Maverick", "gpt-5.1@2026-01"]) assertContentFree({ model });
  assert.throws(() => assertContentFree({ tools: { "read file": 1 } }), /not a name/);
  assert.throws(() => assertContentFree({ checks: ["a"] }), /list/);
});

test("--compare prints per-task deltas and the spread across runs", { timeout: 300_000 }, async () => {
  const { results } = await sampleDryRun();
  const baseline = readBaseline(readFileSync(join(scratch, "baseline.json"), "utf8"));
  assert.equal(baseline.runs_per_task, 2);
  assert.equal(baseline.provider, "scripted");
  assert.equal(baseline.tasks["file-question"].pass_rate, 1);
  assert.ok(Number.isFinite(baseline.tasks["document-edit"].weighted_tokens.min));

  // A baseline that did better on one task and used fewer tokens on another.
  const better = structuredClone(baseline);
  better.tasks["file-question"].pass_rate = 1;
  const worse = structuredClone(results).map((result) => (result.task === "file-question" && result.run === 1 ? { ...result, pass: false } : result));
  better.tasks["document-edit"].weighted_tokens = { mean: 1000, min: 900, max: 1100 };
  const rows = compare(summarize(worse), better);
  const question = rows.find((row) => row.task === "file-question");
  assert.deepEqual(question.pass_rate, { now: 0.5, before: 1, delta: -0.5 });
  assert.equal(question.below_baseline, true);
  const edit = rows.find((row) => row.task === "document-edit");
  assert.match(edit.weighted_tokens.delta, /^\+\d+%$/);
  assert.equal(edit.weighted_tokens.spread_before, "900-1100");
  const printed = formatComparison(rows, better);
  assert.match(printed, /file-question\s+1 -> 0\.5 \(-0\.5\) BELOW/);
  assert.match(printed, /document-edit .*1000 -> \d+ \(\+\d+%\) \[900-1100 \| \d+(-\d+)?\]/);

  // The command line: a later run compared with the saved baseline.
  const baselinePath = join(scratch, "compare-baseline.json");
  writeFileSync(baselinePath, JSON.stringify(better));
  const lines = [];
  await runEval({ ...parseArguments(["--dry-run", "--task", "file-question", "--compare", baselinePath]), out: join(scratch, "results") },
    { log: (line) => lines.push(line) });
  const output = lines.join("\n");
  assert.match(output, /Compared with the baseline for scripted/);
  assert.match(output, /file-question\s+1 -> 1 \(\+0\)/);
  assert.match(output, /denied-approval\s+not in this run/);
});

test("model requests go through Wingman's own openai client: the harness has no HTTP client or retry loop", async () => {
  // The scripted model tells the SDK's requests from any other.
  const task = (await loadTasks(TASKS_DIR))[0];
  const model = await startScriptedModel(task);
  try {
    const response = await fetch(`${model.url}/models`);
    await response.text();
    assert.deepEqual({ requests: model.stats.requests, sdk: model.stats.sdkRequests }, { requests: 1, sdk: 0 });
  } finally { await model.close(); }
  // eval/run.js fails a run when a request did not come from the SDK; the
  // dry run above had none. Nothing in eval/ sends requests or retries.
  const sources = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory() && !["fixtures", "results"].includes(entry.name)) walk(join(dir, entry.name));
      else if (entry.name.endsWith(".js")) sources.push([join(dir, entry.name), readFileSync(join(dir, entry.name), "utf8")]);
    }
  };
  walk(EVAL_DIR);
  assert.ok(sources.length >= 8);
  for (const [path, source] of sources) {
    const code = source.replace(/^\s*\/\/.*$/gm, "");
    assert.doesNotMatch(code, /\bfetch\s*\(|\b(?:http|https)\.(?:request|get)\s*\(|\bundici\b|XMLHttpRequest|\bnet\.connect\b/, `${path} sends a request`);
    assert.doesNotMatch(code, /from\s+["']openai["']|new\s+OpenAI\b|executeLlmCall|balancedLlmCall/, `${path} reaches a model itself`);
    // A request retry loop; removing a temporary folder with maxRetries is not one.
    assert.doesNotMatch(code, /\bretr(?:y|ies)\b|\bfor\s*\(\s*let\s+attempt\b/i, `${path} retries`);
    for (const [, names] of code.matchAll(/import\s*\{([^}]*)\}\s*from\s*["']node:https?["']/g)) assert.equal(names.trim(), "createServer", `${path} imports a client from node:http`);
  }
});

test("a run without --dry-run uses the saved provider, and its key stays out of the results", { timeout: 300_000 }, async () => {
  // The "saved provider" is the scripted model, saved in a data folder of
  // this test's own (never the user's), as Settings, AI model saves one.
  const task = (await loadTasks(TASKS_DIR)).find((entry) => entry.id === "file-question");
  const model = await startScriptedModel(task);
  const home = join(scratch, "owner-home");
  const dataDir = join(home, ".edith");
  const out = join(scratch, "owner-results");
  const key = "sk-eval-test-key-0123456789";
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(dataDir, "providers.json"), JSON.stringify({ version: 1, active: "lab", providers: [
    { id: "lab", kind: "api", name: "Lab", apiUrl: model.url, apiKey: key, toolMode: "native", models: ["scripted-eval-model"] }] }));
  try {
    const code = await new Promise((resolve) => {
      const child = fork(join(EVAL_DIR, "run.js"), ["--task", "file-question", "--out", out],
        { env: { ...process.env, HOME: home, USERPROFILE: home, WINGMAN_HOME: dataDir }, stdio: ["ignore", "ignore", "ignore", "ipc"] });
      child.on("exit", resolve);
    });
    assert.equal(code, 0);
    assert.ok(model.stats.rounds >= 2, "the run talked to the saved provider");
    assert.equal(model.stats.requests, model.stats.sdkRequests);
    const [file] = readdirSync(out);
    const text = readFileSync(join(out, file), "utf8");
    const result = JSON.parse(text);
    assert.deepEqual([result.provider, result.kind, result.model, result.tool_mode, result.dry_run, result.pass],
      ["lab", "api", "scripted-eval-model", "native", false, true]);
    assert.ok(!text.includes(key) && !text.includes("127.0.0.1"));
  } finally { await model.close(); }
});

test("a run that outlasts its time is stopped like /stop and reported as timed out", { timeout: 120_000 }, async () => {
  const tasksDir = join(scratch, "stall-tasks");
  mkdirSync(tasksDir);
  writeFileSync(join(tasksDir, "stall.js"), `export default { id: "stall", title: "A model that never answers",
    prompt: "Wait for the answer.", timeoutMs: 8000, check: () => ({ answered: false }), dryRun: [{ stall: true }] };\n`);
  const { results } = await runEval({ ...parseArguments(["--dry-run", "--full", "--runs", "1"]), out: join(scratch, "stall-results") },
    { log: quiet, tasksDir, fixturesDir: tasksDir });
  assert.equal(results.length, 1);
  const [result] = results;
  assert.equal(result.error_kind, "timeout");
  assert.equal(result.pass, false);
  // The run stopped its request and still reported (not ended by force).
  assert.equal(result.outcome, "Stopped");
  assert.equal(result.requests, 1);
});

test("a run's process refuses to start Wingman outside its fixture", async () => {
  const run = (env) => new Promise((resolve) => {
    const child = fork(join(EVAL_DIR, "worker.js"), [], { env, cwd: scratch, stdio: ["ignore", "ignore", "ignore", "ipc"] });
    child.on("message", resolve);
    child.send({ taskFile: join(TASKS_DIR, "file-question.js"), taskId: "file-question" });
  });
  const { WINGMAN_EVAL_ROOT: _root, ...rest } = process.env;
  assert.equal((await run(rest)).type, "error", "no fixture named");
  // A fixture is named, but the home is the user's own.
  const outcome = await run({ ...rest, WINGMAN_EVAL_ROOT: join(scratch, "fixture"), WINGMAN_HOME: join(scratch, "fixture", "home", ".edith") });
  assert.equal(outcome.type, "error");
});

test("a run's environment has the fixture's home and only the chosen provider", () => {
  const fixture = { root: "/tmp/f", home: "/tmp/f/home", dataDir: "/tmp/f/home/.edith", workspace: "/tmp/f/workspace" };
  const base = { PATH: "/bin", HOME: "/home/me", USERPROFILE: "C:\\Users\\me", API_KEY: "sk-mine", Api_Url: "https://mine", MODEL: "mine",
    WINGMAN_HOME: "/home/me/.wingman", EDITH_LOG: "0", WINGMAN_LOG: "0", EDITH_CLAUDE_PATH: "C:\\claude.exe", WINGMAN_CLAUDE_PATH: "C:\\claude.exe", NODE_TEST_CONTEXT: "child", GRAPH_TENANT: "t" };
  const env = runEnvironment(fixture, { env: { MODEL_RUNTIME: "claude", MODEL: "claude-x", TOOL_MODE: "bridge", CLAUDE_CONFIG_DIR: "/home/me/.claude" } },
    { base, settingNames: ["API_KEY", "API_URL", "MODEL", "GRAPH_TENANT"] });
  assert.deepEqual(env, { PATH: "/bin", EDITH_CLAUDE_PATH: "C:\\claude.exe", WINGMAN_CLAUDE_PATH: "C:\\claude.exe", HOME: "/tmp/f/home", USERPROFILE: "/tmp/f/home",
    WINGMAN_HOME: "/tmp/f/home/.edith", WINGMAN_EVAL_ROOT: "/tmp/f", WINGMAN_LOG: "1",
    MODEL_RUNTIME: "claude", MODEL: "claude-x", TOOL_MODE: "bridge", CLAUDE_CONFIG_DIR: "/home/me/.claude" });
});

test("options, task selection, approval answers, counts and the reply lint", async () => {
  assert.deepEqual(parseArguments([]).runs, 1);
  assert.equal(parseArguments(["--full"]).runs, 3);
  assert.equal(parseArguments(["--task", "a,b"]).suite, "custom");
  assert.throws(() => parseArguments(["--runs", "0"]), /1 to/);
  assert.throws(() => parseArguments(["--compare"]), /needs a value/);
  assert.throws(() => parseArguments(["--live"]), /Unknown option/);

  const tasks = await loadTasks(TASKS_DIR);
  assert.ok(selectTasks(tasks, { suite: "quick" }).length <= QUICK_LIMIT);
  assert.equal(selectTasks(tasks, { suite: "full" }).length, tasks.length);
  assert.throws(() => selectTasks(tasks, { only: ["nope"] }), /No eval task named nope/);
  const denied = tasks.find((task) => task.id === "denied-approval");
  assert.equal(approvalAnswer(denied, "delete_path"), "deny");
  const edit = tasks.find((task) => task.id === "document-edit");
  assert.equal(approvalAnswer(edit, "edit_file"), "approve");
  assert.equal(approvalAnswer(edit, "run_shell"), "deny", "a tool the task does not name");
  assert.equal(approvalAnswer({ approvals: { "*": "approve" } }, "run_shell", { elevated: true }), "deny");
  assert.equal(approvalAnswer({ approvals: { "*": "approve" } }, "run_remote", { targets: ["srv1"] }), "deny");
  assert.equal(approvalAnswer({ approvals: { "*": "approve" } }, "run_shell"), "approve");

  // Only the user's turns count; a background request (a title) does not.
  const counts = countsFromEvents([
    { event: "request_started", request: 1, kind: "turn" },
    { event: "tool_finished", request: 1, tool: "read_file", ok: true },
    { event: "tool_finished", request: 1, tool: "run_shell", ok: false },
    { event: "request_finished", request: 1, rounds: 3, prompt_tokens: 1000, cached_tokens: 600, cache_write_tokens: 300, completion_tokens: 50, max_result_chars: 900 },
    { event: "request_started", request: 2, kind: "title" },
    { event: "request_finished", request: 2, rounds: 1, prompt_tokens: 99_999, completion_tokens: 9 },
  ]);
  assert.deepEqual(counts, { requests: 1, rounds: 3, tool_calls: 2, tool_failures: 1, compactions: 0, max_result_chars: 900,
    tokens: { prompt: 1000, cached: 600, cache_write: 300, completion: 50, weighted: 100 + 60 + 375 }, tools: { read_file: 1, run_shell: 1 } });

  const lint = lintReply("## Ports\n\n| env | port |\n|---|---|\n| staging | 8443 |", "Which port does the staging server use?", { tables: false });
  assert.deepEqual(lint, { chars: 53, lines: 5, tables: 1, table_not_allowed: true, headings: 1, restates_request: false });
  assert.equal(lintReply("You asked which port the staging server listens on. It is 8443.", "Which port does the staging server listen on?").restates_request, true);
});

test("every task but the desktop's passes its dry run: research on the fixture web, a compacted long chat, skills, shell", { timeout: 600_000 }, async () => {
  const tasks = (await loadTasks(TASKS_DIR)).filter((task) => !task.quick && task.needs !== "desktop").map((task) => task.id);
  assert.ok(tasks.length >= 7);
  const { results, skipped } = await runEval({ ...parseArguments(["--dry-run", "--task", tasks.join(",")]), out: join(scratch, "suite-results") },
    { log: quiet, desktop: async () => ({ executable: null, reason: "no display" }) });
  assert.deepEqual(skipped, []);
  for (const result of results) {
    assert.equal(result.error_kind, undefined, `${result.task}: ${result.error_kind}`);
    assert.equal(result.pass, true, `${result.task} failed its checks: ${JSON.stringify(result.checks)}`);
  }
  const byTask = Object.fromEntries(results.map((result) => [result.task, result]));
  // The long chat was compacted before its last question, and still answered it.
  assert.ok(byTask["long-chat-recall"].compactions >= 1);
  assert.ok(byTask["long-chat-recall"].requests >= 5, "one request per message of the chat");
  assert.equal(byTask["research-citations"].tools.web_fetch, 3);
  assert.equal(byTask["research-citations"].tool_failures, 0, "the fixture pages were read, not refused");
});

test("a task that needs the desktop is skipped where there is none, and never counted", { timeout: 300_000 }, async () => {
  const lines = [];
  const { results, skipped, summary } = await runEval({ ...parseArguments(["--dry-run", "--task", "browser-form,file-question"]), out: join(scratch, "skip-results") },
    { log: (line) => lines.push(line), desktop: async () => ({ executable: null, reason: "no display" }) });
  assert.deepEqual(skipped, ["browser-form"]);
  assert.deepEqual(results.map((result) => result.task), ["file-question"]);
  assert.deepEqual(Object.keys(summary), ["file-question"]);
  assert.match(lines.join("\n"), /Skipped browser-form: it needs Wingman's browser in the desktop app, and here there is no display/);
  await assert.rejects(runEval({ ...parseArguments(["--dry-run", "--task", "browser-form"]), out: join(scratch, "skip-results") },
    { log: quiet, desktop: async () => ({ executable: null, reason: "no display" }) }), /needs the desktop/);
});

test("the fixture web answers .example pages, a 404 and searches, and web_fetch reads them through its usual checks", async () => {
  assert.ok(isFixtureHost("eastfield-depot.example") && isFixtureHost("www.riverside-council.example"));
  assert.ok(!isFixtureHost("example.com") && !isFixtureHost("127.0.0.1") && !isFixtureHost("evil.example.com"));
  assert.equal(fixtureResponse("https://example.com/"), null, "any other address is not the fixture's");
  assert.equal(fixtureResponse("https://eastfield-depot.example/opening-hours").status, 200);
  assert.equal(fixtureResponse("https://eastfield-depot.example/missing").status, 404);
  assert.equal(fixtureResponse("https://eastfield-depot.example/../../package.json").status, 404, "never outside eval/web");
  // In a process of its own, as the run's worker installs it: the real
  // web_fetch and web_search, with web-guard's name check, reach the fixture.
  const script = `
    import { installFixtureWeb } from "./eval/lib/fixture-web.js";
    const stats = installFixtureWeb();
    const { webFetchTool, webSearchTool } = await import("./src/web.js");
    const page = await webFetchTool({ url: "https://eastfield-depot.example/opening-hours" });
    const missing = await webFetchTool({ url: "https://docs.larkspur-notes.example/support/minimum-versions" });
    const local = await webFetchTool({ url: "http://127.0.0.1:9/" });
    const search = await webSearchTool({ query: "riverside mattress" }, { config: {} });
    console.log(JSON.stringify({ stats, page: page.content ?? page.error, missingStatus: missing.status, missingError: missing.error,
      localError: local.error, results: search.results?.map((result) => result.url) }));`;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", script],
    { cwd: fileURLToPath(new URL("..", import.meta.url)), encoding: "utf8", env: { ...process.env, HOME: scratch, USERPROFILE: scratch, WINGMAN_HOME: join(scratch, "web-home") } });
  assert.equal(child.status, 0, child.stderr);
  const outcome = JSON.parse(child.stdout.trim().split("\n").at(-1));
  assert.match(outcome.page, /Wednesday to Saturday/);
  assert.equal(outcome.missingStatus, 404);
  assert.match(outcome.missingError, /404/);
  assert.match(outcome.localError, /private or local address/, "web_fetch still refuses local addresses");
  assert.deepEqual(outcome.results, ["https://www.riverside-council.example/waste/bulk-pickup", "https://news.riverside-herald.example/2026/10/bulk-pickup-changes"]);
  assert.deepEqual(outcome.stats, { pages: 1, not_found: 1, searches: 1 });
});

test("task modules are checked: chat turns, settings, skills, a site and the desktop need", () => {
  const base = { id: "t", title: "T", prompt: "P", check: () => ({}), dryRun: [{ content: "x" }] };
  assert.equal(validateTask({ ...base, turns: ["a", "b"], settings: { CONTEXT_TOKENS: 24000 }, skills: ["a-skill"], site: true, needs: "desktop" }, "t").needs, "desktop");
  assert.throws(() => validateTask({ ...base, turns: "a" }, "t"), /turns/);
  assert.throws(() => validateTask({ ...base, settings: { API_KEY: "x" } }, "t"), /settings takes/);
  assert.throws(() => validateTask({ ...base, skills: ["../x"] }, "t"), /skill names/);
  assert.throws(() => validateTask({ ...base, needs: "computer" }, "t"), /needs/);
});
