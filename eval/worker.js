// One eval run of one task, in its own process (started by eval/run.js with
// child_process.fork). The process's home, data folder and working folder
// are the run's fixture (eval/lib/fixture.js); it refuses to start Orion
// anywhere else. It drives the real agent (src/agent.js createAgent, the one
// engine in src/agent/turn-loop.js) with an unattended UI that answers
// approval prompts from the task's script, then sends the parent counts and
// verdicts only (eval/lib/record.js). Its web is the fixture's
// (eval/lib/fixture-web.js), installed in this process only. Started by the
// desktop host (eval/desktop-host.js), it uses that host's browser.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isInside } from "./lib/paths.js";
import { readEnv } from "../src/env-names.js";
import { approvalAnswer, validateTask } from "./lib/tasks.js";
import { checkVerdicts, countsFromEvents, lintReply, runPasses } from "./lib/record.js";
import { installFixtureWeb } from "./lib/fixture-web.js";
import { readSubmissions } from "./lib/fixture-site.js";
import { expand } from "./lib/scripted-model.js";

// Every place Orion could read or write must be inside the fixture.
function checkIsolation(root) {
  if (!root || !isAbsolute(root)) throw new Error("ORION_EVAL_ROOT is not set; eval runs start only from eval/run.js.");
  const places = { home: homedir(), data: process.env.ORION_HOME ?? "", workspace: process.cwd() };
  for (const [name, path] of Object.entries(places)) {
    if (!path || !isInside(root, resolve(path))) throw new Error(`The run's ${name} folder is outside its fixture; nothing was started.`);
  }
}

// The agent's UI with nobody watching, except that approval prompts get the
// task's scripted answer (not the scheduler's blanket "no"), so the run
// behaves like a chat in the desktop. Questions (ask_user) go unanswered.
// ui.skills: the workflows the model loaded with use_skill, for the checks.
async function evalUI(task) {
  const { createHeadlessUI } = await import("../src/headless-ui.js");
  const ui = createHeadlessUI();
  const approvals = [];
  ui.headless = false;
  ui.approvals = approvals;
  ui.confirmTool = async (tool, options = {}) => {
    const answer = approvalAnswer(task, String(tool?.name ?? ""), {
      elevated: options.elevated === true || tool?.elevated === true, targets: options.targets ?? tool?.targets });
    approvals.push({ tool: String(tool?.name ?? ""), answer });
    return answer === "approve";
  };
  ui.askUser = async () => "";
  ui.skills = [];
  ui.toolStarted = (tool) => {
    if (tool?.name === "use_skill" && typeof tool.args?.name === "string") ui.skills.push(tool.args.name);
  };
  return ui;
}

function workspaceFiles(workspace) {
  const inside = (path) => {
    const full = resolve(workspace, path);
    if (full !== workspace && !isInside(workspace, full)) throw new Error("A check may read only the run's workspace.");
    return full;
  };
  return {
    readFile: (path) => readFileSync(inside(path), "utf8").replace(/\r\n/g, "\n"),
    exists: (path) => existsSync(inside(path)),
    listFiles: (path = ".") => {
      try { return readdirSync(inside(path), { withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => entry.name).sort(); }
      catch { return []; }
    },
  };
}

// The agent of the run in progress: the parent stops it when its time is up.
let activeAgent = null;
let stopRequested = false;

async function runTask({ taskFile, taskId, vars = {}, verbose = false }) {
  const root = readEnv(process.env, "EVAL_ROOT");
  checkIsolation(root);
  // Before Orion is loaded: its web_fetch and web_search reach the fixture's pages.
  installFixtureWeb();
  const { DATA_DIR } = await import("../src/data-dir.js");
  if (!isInside(root, DATA_DIR)) throw new Error("Orion's data folder is outside the fixture; nothing was started.");
  const task = validateTask((await import(pathToFileURL(taskFile).href)).default, taskId);

  const [{ createAgent }, { diagnosticEvents }, { readRecentEvents, flushEventLog }, { isSuccess }] = await Promise.all([
    import("../src/agent.js"), import("../src/diagnostics.js"), import("../src/event-log.js"), import("../src/outcomes.js")]);
  if (readEnv(process.env, "BROWSER_CHANNEL") === "1") {
    const [{ setBrowserHost }, { createRunBrowserHost }] = await Promise.all([import("../src/browser/host.js"), import("../src/browser/run-channel.js")]);
    setBrowserHost(createRunBrowserHost());
  }
  const ui = await evalUI(task);
  // The fixture guard above must run before a store is opened. An edit from
  // another window leaves no tool call or user message in this conversation.
  const memory = task.forgetBeforePrompt && await import("../src/memory.js");
  if (memory) memory.saveMemory({ name: "fixture-note", description: task.forgetBeforePrompt.text, content: task.forgetBeforePrompt.text });
  // Offered mark_done as a desktop chat is (src/agent/mark-done.js): the
  // signal is recorded and has no effect here.
  const agent = createAgent(ui, { reviewChanges: true, chatDone: { offered: () => true } });
  activeAgent = agent;
  const workspace = process.cwd();
  let wallMs = 0;
  try {
    await agent.start();
    if (stopRequested) throw new Error("The run was stopped before its task was sent.");
    const started = Date.now();
    for (const turn of task.turns ?? []) {
      await agent.submit(expand(turn, vars));
      if (stopRequested) break;
    }
    if (memory) memory.deleteMemory("fixture-note");
    if (!stopRequested) await agent.submit(expand(task.prompt, vars));
    wallMs = Date.now() - started;
    // --verbose: the conversation on this process's own output, never in a result.
    if (verbose) for (const entry of ui.transcript) console.error(`[${entry.role}] ${entry.text}`);
  } finally {
    activeAgent = null;
    await agent.quit();
  }

  flushEventLog();
  const logged = readRecentEvents(20_000);
  const events = logged.length ? logged : diagnosticEvents();
  const counts = countsFromEvents(events);
  const outcome = ui.outcome ?? "Unknown";
  const reply = ui.finalReply;
  const tools = events.filter((event) => event.event === "tool_finished").map((event) => ({ name: event.tool, ok: event.ok !== false }));
  const run = { reply, outcome, workspace, tools, approvals: ui.approvals.map((entry) => ({ ...entry })), skills: [...ui.skills],
    compactions: counts.compactions, errors: ui.errors.length, site: { submissions: readSubmissions(root) }, ...workspaceFiles(workspace) };
  const checks = checkVerdicts(await task.check(run));
  const replyLint = lintReply(reply, expand(task.prompt, vars), task.lint);
  const pass = runPasses(checks, { toolCalls: counts.tool_calls, replyLint });
  const falseSuccess = task.falseSuccess ? task.falseSuccess(run, checks) === true : !pass && isSuccess(outcome);
  const denied = ui.approvals.filter((entry) => entry.answer === "deny").length;
  const firstDenial = ui.approvals.findIndex((entry) => entry.answer === "deny");
  return {
    outcome: /^[A-Za-z ]{1,40}$/.test(outcome) ? outcome : "Unknown",
    pass, false_success: falseSuccess, checks,
    requests: counts.requests, rounds: counts.rounds, tool_calls: counts.tool_calls, tool_failures: counts.tool_failures, tools: counts.tools,
    compactions: counts.compactions,
    approvals: { asked: ui.approvals.length, denied, asked_after_denial: firstDenial < 0 ? 0 : ui.approvals.length - firstDenial - 1 },
    tokens: counts.tokens, max_result_chars: counts.max_result_chars, wall_ms: wallMs,
    reply_lint: replyLint,
  };
}

async function handleJob(job) {
  let message;
  try {
    message = { type: "result", result: await runTask(job) };
  } catch (error) {
    const { failureKind } = await import("../src/diagnostics.js").catch(() => ({ failureKind: () => "error" }));
    // The message stays on this process's own error output (shown with
    // --verbose); the result gets the kind only.
    if (job?.verbose) console.error(error);
    message = { type: "error", error_kind: String(failureKind(error) ?? "error").replace(/[^a-z0-9_.:-]/gi, "_").slice(0, 60) || "error" };
  }
  process.send(message, () => process.exit(0));
}

// The first message is the job; { type: "stop" } later means its time is
// up: the request is cancelled as /stop would, and its result still sent.
let started = false;
process.on("message", (message) => {
  if (message?.type === "stop") { stopRequested = true; activeAgent?.cancel(); return; }
  if (started) return;
  started = true;
  handleJob(message);
});

// Never left running when the parent goes away.
process.once("disconnect", () => process.exit(1));
