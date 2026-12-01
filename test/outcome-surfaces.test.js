// One outcome per task, the same everywhere it is shown (#345). Each task
// runs through the real engine with a scripted model three times: in the
// terminal (its summary line), in the desktop chat (the events the window
// receives, folded by the renderer's chat store) and as a scheduled run (its
// run record, notification and the report placed in a bot's chat). The three
// must name the same outcome, and colour it by the same tone.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";

const fixture = mkdtempSync(join(tmpdir(), "edith-outcome-surfaces-"));
const originalCwd = process.cwd();
const originalEnv = { ...process.env };
const home = join(fixture, "home");
const workspace = join(fixture, "workspace");
mkdirSync(home); mkdirSync(workspace);
process.env.HOME = home; process.env.USERPROFILE = home;
process.chdir(workspace);
for (const [key, value] of Object.entries({ API_URL: "https://fixture.invalid/v1", API_KEY: "fixture-not-a-secret", MODEL: "fixture", TOOL_MODE: "native" })) process.env[key] = value;

const { SCHEDULE_RUNS_DIR } = await import("../src/constants.js");
const { createAgent } = await import("../src/agent.js");
const { finishReply } = await import("../src/api.js");
const { createReplUI } = await import("../src/repl.js");
const { createDesktopUI } = await import("../src/desktop/ui.js");
const { applyChatEvent, createChat, outcomeView, foldSummary } = await import("../src/desktop/renderer/chat-store.js");
const { outcomeTagClass } = await import("../src/desktop/renderer/outcome-tags.js");
const schedule = await import("../src/schedule.js");
const { runJobHere } = await import("../src/scheduler.js");
const { lastRun, listRunStems } = await import("../src/run-records.js");
const { runReportPost } = await import("../src/bots.js");
const { createChatManager } = await import("../src/desktop/chats.js");
const { OUTCOME_NAMES, outcomeTone } = await import("../src/outcomes.js");

after(() => {
  process.chdir(originalCwd);
  process.env = originalEnv;
  rmSync(fixture, { recursive: true, force: true, maxRetries: 5 });
});

let callId = 0;
const callsWith = (...specs) => finishReply({ role: "assistant", content: null, tool_calls: specs.map(([name, args = {}]) =>
  ({ id: `call-${++callId}`, type: "function", function: { name, arguments: JSON.stringify(args) } })) }, "tool_calls");
const final = (text) => finishReply({ role: "assistant", content: text }, "stop");
const fixtureTool = (name, execute) => ({ name, execute, definition: { type: "function", effect: "mutating",
  function: { name, description: "Fixture operation", parameters: { type: "object", properties: {}, additionalProperties: false } } } });
const ranTools = (messages) => messages.some((message) => message.role === "tool");
const isSubagent = (messages) => JSON.stringify(messages).includes("WINGMAN SUBAGENT:");

// Each task: what the scripted model does. surface names the run, so a task
// that writes a file writes its own. stop() stops the run the way the user
// does (/stop, the Stop button); a scheduled run has no button, so its
// agent is stopped the same way from inside.
const TASKS = [
  { name: "a task with nothing left to check", expected: "Finished",
    reply: () => final("All done.") },
  { name: "a change nothing has checked yet", expected: "Partial",
    reply: (messages, { surface }) => ranTools(messages) ? final("Wrote it.")
      : callsWith(["edit_file", { path: join(workspace, `${surface}-notes.txt`), old_str: "", new_str: "notes" }]) },
  { name: "a change that failed", expected: "Blocked",
    tools: [fixtureTool("change_setting", () => ({ error: "The setting was refused." }))],
    reply: (messages) => ranTools(messages) ? final("It was refused.") : callsWith(["change_setting"]) },
  { name: "a change whose effect is unknown", expected: "Unknown",
    tools: [fixtureTool("send_order", () => ({ outcome_unknown: true, error: "The shop did not answer." }))],
    reply: (messages) => ranTools(messages) ? final("No answer from the shop.") : callsWith(["send_order"]) },
  { name: "a helper whose report is partial", expected: "Partial",
    reply: (messages) => isSubagent(messages)
      ? callsWith(["submit_report", { status: "partial", summary: "Only half of it.", gaps: ["The second half was not read."] }])
      : ranTools(messages) ? final("Half done.") : callsWith(["delegate_task", { agent: "researcher", task: "Read both halves" }]) },
  { name: "a task the user stopped", expected: "Stopped",
    reply: (_messages, { stop, signal }) => {
      stop();
      return new Promise((_, reject) => {
        if (signal.aborted) reject(signal.reason);
        else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    } },
];

// The scripted model for one run. Requests after the task (the learning
// loop's) are answered plainly.
function scripted(task, surface, getAgent) {
  let stopped = false;
  const stop = () => { if (!stopped) { stopped = true; getAgent().cancel(); } };
  return async (messages, _onText, signal) => (stopped ? final("ok") : task.reply(messages, { surface, stop, signal }));
}

async function inTerminal(task) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  let output = "";
  stdout.on("data", (chunk) => { output += chunk.toString(); });
  const ui = createReplUI({ stdin, stdout });
  let agent;
  agent = createAgent(ui, { executeLlmCall: scripted(task, "terminal", () => agent), loadCustomTools: async () => task.tools ?? [] });
  await agent.start();
  await agent.submit("Do the task.");
  await agent.quit();
  // The summary line: "  <outcome> · 0s · 1 action".
  const lines = stripVTControlCharacters(output).split(/\r?\n/).filter((line) => / · \d+(?:\.\d+)?s · \d+ actions?\b/.test(line));
  assert.ok(lines.length, `the terminal printed a summary line:\n${output}`);
  return lines.at(-1).trim().split(" · ")[0];
}

async function inDesktopChat(task) {
  const events = [];
  const ui = createDesktopUI((event) => events.push(event));
  let agent;
  agent = createAgent(ui, { executeLlmCall: scripted(task, "desktop", () => agent), loadCustomTools: async () => task.tools ?? [] });
  await agent.start();
  await agent.submit("Do the task.");
  await agent.quit();
  let chat = createChat("chat-000000000001");
  events.forEach((event, index) => { chat = applyChatEvent(chat, { ...event, seq: index + 1 }, 1_000 + index); });
  const turns = Object.values(chat.turns);
  assert.equal(turns.length, 1, "one reply");
  const [turn] = turns;
  const entries = chat.groups.filter((group) => group.turnId).flatMap((group) => group.entries);
  return { outcome: turn.outcome, view: outcomeView(turn.outcome), attention: foldSummary(entries, turn).attention };
}

async function asScheduledRun(task, index) {
  const job = schedule.addJob({ name: `Outcome check ${index}`, schedule: "every 1h", prompt: "Do the task." });
  const notifications = [];
  let agent;
  const result = await runJobHere(job.id, {
    createAgent: (ui, deps) => {
      agent = createAgent(ui, { ...deps, executeLlmCall: scripted(task, `scheduled-${index}`, () => agent), loadCustomTools: async () => task.tools ?? [] });
      return agent;
    },
    notify: async (notice) => { notifications.push(notice); },
  });
  const run = lastRun(job.id);
  const [stem] = listRunStems(job.id);
  const markdown = readFileSync(join(SCHEDULE_RUNS_DIR, job.id, `${stem}.md`), "utf8");
  return { result, run, markdown, notice: notifications.at(-1)?.message ?? "", post: runReportPost({ outcome: run.outcome, report: run.report }) };
}

TASKS.forEach((task, index) => {
  test(`${task.name}: the terminal, the desktop chat and a scheduled run's report all say ${task.expected}`, async () => {
    const terminal = await inTerminal(task);
    const desktop = await inDesktopChat(task);
    const scheduled = await asScheduledRun(task, index);
    assert.ok(OUTCOME_NAMES.includes(task.expected));

    assert.equal(terminal, task.expected, "terminal summary line");
    assert.equal(desktop.outcome, task.expected, "desktop chat");
    assert.equal(scheduled.run.outcome, task.expected, "scheduled run record");
    assert.equal(scheduled.result.outcome, task.expected, "scheduled run result");

    // The desktop names the outcome in a badge beside the reply; a plain
    // Finished, the outcome of most replies, is left unmarked.
    if (task.expected === "Finished") assert.equal(desktop.view, null);
    else assert.equal(desktop.view.label, task.expected);
    // What people read of the scheduled run says the same.
    assert.match(scheduled.markdown, new RegExp(`^- Outcome: ${task.expected}$`, "m"));
    assert.ok(scheduled.post.text.startsWith(`**Unattended run: ${task.expected}**`), scheduled.post.text);
    if (task.expected !== "Finished") assert.ok(scheduled.notice.startsWith(task.expected), scheduled.notice);

    // One tone for it everywhere: the reply's badge, the run's tag, and
    // whether the folded reply asks for attention.
    const tone = outcomeTone(task.expected);
    if (desktop.view) assert.equal(desktop.view.tone, { good: "done", warn: "warning", bad: "error", stopped: "stopped" }[tone]);
    assert.equal(outcomeTagClass(scheduled.run.outcome), { good: "tag tag-sage", warn: "tag tag-brass", bad: "tag tag-rose", stopped: "tag" }[tone]);
    assert.equal(desktop.attention, tone === "bad", "a failed outcome asks for attention in the folded reply");
  });
});

async function until(condition, label, ms = 8_000) {
  const end = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > end) throw new Error(`timed out: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

// The sidebar row of a chat that finished while another was open: a failed
// task needs attention there too, not only in its reply's badge.
TASKS.forEach((task) => {
  const expected = outcomeTone(task.expected) === "bad" ? "error" : "done";
  test(`${task.name}: a chat that finished out of view reads "${expected}" in the sidebar`, async () => {
    let manager, chatId;
    manager = createChatManager({
      createAgent, send: () => {},
      agentDependencies: { loadCustomTools: async () => task.tools ?? [],
        executeLlmCall: scripted(task, `sidebar-${TASKS.indexOf(task)}`, () => manager.get(chatId).agent) },
    });
    try {
      chatId = manager.start();
      await until(() => manager.configured && manager.get(chatId).agent.ready, "chat start");
      manager.create();
      await manager.submit(chatId, "Do the task.").done;
      const row = manager.list().chats.find((chat) => chat.id === chatId);
      assert.equal(row.outcome, task.expected);
      assert.equal(row.status, expected);
    } finally {
      await manager.quitAll();
    }
  });
});

test("the terminal colours the outcome word by its tone; a plain run stays dim", async () => {
  const run = (outcome) => {
    const stdout = new PassThrough();
    stdout.isTTY = true;
    let output = "";
    stdout.on("data", (chunk) => { output += chunk.toString(); });
    const ui = createReplUI({ stdin: new PassThrough(), stdout });
    ui.beginRun();
    ui.endRun(outcome);
    ui.close();
    return output;
  };
  const previous = process.env.NO_COLOR;
  delete process.env.NO_COLOR;
  try {
    assert.match(run("Blocked"), /\x1b\[31mBlocked\x1b\[0m/);
    assert.match(run("Partial"), /\x1b\[33mPartial\x1b\[0m/);
    assert.match(run("Finished"), /\x1b\[2mFinished\x1b\[0m/);
    assert.match(run("Stopped"), /\x1b\[2mStopped\x1b\[0m/);
  } finally {
    if (previous !== undefined) process.env.NO_COLOR = previous;
  }
});
