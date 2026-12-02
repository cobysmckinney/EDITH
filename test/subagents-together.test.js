// Several subagents under one parent (#346). Up to four delegate_task calls
// in one reply run at once as child frames of the one engine
// (src/agent/subagents.js). These drive a real agent with a scripted model,
// in native and bridge tool mode, and check what happens to all of them
// together: stopping the parent, a task update, the request's shared time
// budget running out, and a restart while they work.
import test, { after, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const fixture = mkdtempSync(join(tmpdir(), "edith-subagents-together-"));
const originalCwd = process.cwd();
// Every action of the task: its own and its subagents' records.
const allActions = (evidence) => [...evidence.actions, ...(evidence.subrecords ?? []).flatMap((record) => record.actions)];
const originalEnv = { ...process.env };
const home = join(fixture, "home");
const workspace = join(fixture, "workspace");
mkdirSync(home); mkdirSync(workspace);
process.env.HOME = home; process.env.USERPROFILE = home;
process.chdir(workspace);
for (const [key, value] of Object.entries({ API_URL: "https://fixture.invalid/v1", API_KEY: "fixture-not-a-secret", MODEL: "fixture", TOOL_MODE: "native" })) process.env[key] = value;
const { CONFIG_PATH, CONFIG_DIR } = await import("../src/constants.js");
const { createAgent } = await import("../src/agent.js");
const { finishReply } = await import("../src/api.js");
const sessions = await import("../src/sessions.js");
mkdirSync(CONFIG_DIR, { recursive: true });

let mode = "native";
function configure(toolMode, extra = "") {
  mode = toolMode;
  process.env.TOOL_MODE = toolMode;
  writeFileSync(CONFIG_PATH, `API_URL=https://fixture.invalid/v1\nAPI_KEY=fixture-not-a-secret\nMODEL=fixture\nTOOL_MODE=${toolMode}\n${extra}`);
}
beforeEach(() => configure("native"));
after(() => {
  process.chdir(originalCwd);
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
  Object.assign(process.env, originalEnv);
  rmSync(fixture, { recursive: true, force: true });
});

// --- The scripted model ------------------------------------------------------

let callId = 0;
const final = (text) => finishReply({ role: "assistant", content: text }, "stop");
// One reply with these calls: native tool calls, or bridge "edith:" lines.
function calls(...specs) {
  if (mode === "native") {
    return finishReply({ role: "assistant", content: null, tool_calls: specs.map(([name, args = {}]) =>
      ({ id: `call-${++callId}`, type: "function", function: { name, arguments: JSON.stringify(args) } })) }, "tool_calls");
  }
  return final(specs.map(([name, args = {}]) => `edith: ${name}(${JSON.stringify(args)})`).join("\n"));
}
const report = (fields) => calls(["submit_report", { status: "complete", summary: "Done.", ...fields }]);
const HOST_RESULT = "WINGMAN HOST RESULT\n";
// Whether Wingman's request carries the delegations' results (a bridge request
// may fold host results into one message with other text).
const hasResults = (messages) => messages.some((message) => message.role === "tool" ||
  (message.role === "user" && typeof message.content === "string" && message.content.includes("\nRequested operation: delegate_task\n")));
const delegations = (...tasks) => tasks.map((task) => ["delegate_task", { agent: "worker", task }]);

// Who a model request is for: a subagent's carries its briefing.
function subagentOf(messages) {
  const brief = messages.map((message) => (typeof message.content === "string" ? message.content : ""))
    .find((content) => content.includes("WINGMAN SUBAGENT: "));
  if (!brief) return null;
  const name = /WINGMAN SUBAGENT: ([a-z0-9_-]+)/.exec(brief)[1];
  const task = /\nTASK\n([^\n]*)/.exec(brief)?.[1] ?? null;
  return { name, task, rounds: messages.filter((message) => message.role === "assistant").length };
}
// root(messages, signal, options) answers the conversation; child(sub, ...) a subagent.
function router({ root, child }) {
  const sent = [];
  const api = async (messages, _onText, signal, options) => {
    const sub = subagentOf(messages);
    sent.push({ sub, options, text: JSON.stringify(messages) });
    return sub ? child(sub, messages, signal, options) : root(messages, signal, options);
  };
  return { api, sent, childRequests: (task) => sent.filter((entry) => entry.sub && (!task || entry.sub.task === task)),
    // Wingman's own requests, without the learning loop's review after the task.
    rootRequests: () => sent.filter((entry) => !entry.sub && !entry.text.includes("WINGMAN LEARNING REVIEW")) };
}

// --- The agent ---------------------------------------------------------------

function mockUi() {
  const events = [];
  const ui = { events, viewMode: "splash" };
  for (const name of ["setMeta", "setState", "focusInput", "activity", "follow", "append", "cancelModal", "notice", "close", "showSplash",
    "toolStarted", "beginRun", "setPlan", "setContinuation"]) ui[name] = (...args) => { events.push([name, ...args]); };
  ui.message = (...args) => { events.push(["message", ...args]); return {}; };
  ui.enterConversation = () => { ui.viewMode = "conversation"; };
  ui.reset = () => { ui.viewMode = "splash"; };
  ui.toolFinished = (tool, result, nested) => events.push(["toolFinished", tool.name, nested?.agent ?? null, result]);
  ui.endRun = (outcome) => events.push(["endRun", outcome]);
  ui.confirmTool = async () => true;
  return ui;
}
const outcomes = (ui) => ui.events.filter((event) => event[0] === "endRun").map((event) => event[1]);
const errorsShown = (ui) => ui.events.filter((event) => event[0] === "message" && /ERROR/.test(event[1])).map((event) => String(event[2]));

// A fixture tool taking { entry }. effect: "read-only" or "mutating".
function fixtureTool(name, effect, execute) {
  return { name, execute, definition: { type: "function", effect, function: { name, description: "Fixture operation",
    parameters: { type: "object", properties: { entry: { type: "string" } }, additionalProperties: false } } } };
}

async function agentWith(api, { tools = [], ui = mockUi(), saveRecovery } = {}) {
  const agent = createAgent(ui, { executeLlmCall: api, loadCustomTools: async () => tools, ...(saveRecovery ? { saveRecovery } : {}) });
  await agent.start();
  return { agent, ui };
}

// The results of the conversation's delegate_task calls, in order.
function delegationResults(conversation) {
  const ids = new Set(conversation.flatMap((message) => message.role === "assistant"
    ? (message.tool_calls ?? []).filter((call) => call.function?.name === "delegate_task").map((call) => call.id) : []));
  return conversation.flatMap((message) => {
    if (message.role === "tool" && ids.has(message.tool_call_id)) return [JSON.parse(message.content)];
    if (message.role === "user" && typeof message.content === "string" && message.content.startsWith(HOST_RESULT) &&
        message.content.includes("\nRequested operation: delegate_task\n")) return [JSON.parse(message.content.split("\nResult: ").at(-1))];
    return [];
  });
}

const settle = () => new Promise((resolve) => setImmediate(resolve));
// By the clock, not a count of turns: on a busy Windows runner the file work
// behind a step can outlast thousands of turns of the event loop.
async function until(condition, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await settle();
  }
}
// A model call that only ends when its request is aborted.
const untilAborted = (signal) => new Promise((_, reject) => {
  if (signal.aborted) reject(signal.reason);
  else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
});

for (const toolMode of ["native", "bridge"]) {
  // ------------------------------------------------------------- stopping --

  test(`${toolMode}: stopping the parent stops every subagent at once; none takes another step`, async () => {
    configure(toolMode);
    const signals = new Map();
    const { api, childRequests } = router({
      root: (messages) => hasResults(messages) ? final("All done.") : calls(...delegations("alpha", "beta", "gamma")),
      child: (sub, _messages, signal) => { signals.set(sub.task, signal); return untilAborted(signal); },
    });
    const { agent, ui } = await agentWith(api);
    const run = agent.submit("Do the three parts");
    await until(() => signals.size === 3);
    agent.cancel();
    await run;
    assert.deepEqual([...signals.keys()].sort(), ["alpha", "beta", "gamma"], "all three ran at the same time");
    for (const [task, signal] of signals) assert.equal(signal.aborted, true, `${task} was stopped`);
    assert.equal(childRequests().length, 3, "no subagent asked the model again after the stop");
    assert.deepEqual(outcomes(ui), ["Stopped"]);
    const results = delegationResults(agent.conversation);
    assert.equal(results.length, 3);
    for (const result of results) {
      assert.notEqual(result.action, "agent_report", "a stopped subagent's report never enters the conversation");
      assert.match(result.error, /Cancel/);
    }
    // Every delegation step is closed, none left running.
    assert.equal(ui.events.filter((event) => event[0] === "toolFinished" && event[1] === "delegate_task").length, 3);
    agent.quit();
  });

  test(`${toolMode}: a task update stops every subagent before its next step, and Wingman reads it`, async () => {
    configure(toolMode);
    let ran = 0;
    const touch = fixtureTool("touch_entry", "mutating", () => { ran++; return { ok: true }; });
    let releaseChildren;
    const gate = new Promise((resolve) => { releaseChildren = resolve; });
    const arrived = new Set();
    const { api, rootRequests, childRequests } = router({
      root: (messages) => {
        const text = JSON.stringify(messages);
        if (text.includes("Use the March figures")) return final("Switched to the March figures.");
        return hasResults(messages) ? final("All done.") : calls(...delegations("alpha", "beta"));
      },
      child: async (sub) => {
        arrived.add(sub.task);
        await gate;
        return calls(["touch_entry", { entry: sub.task }]);
      },
    });
    const { agent, ui } = await agentWith(api, { tools: [touch] });
    const run = agent.submit("Update both entries");
    await until(() => arrived.size === 2);
    const taskId = agent.sessionSnapshot().taskEvidence.taskId;
    await agent.submit(`/update ${taskId} Use the March figures`);
    releaseChildren();
    await run;
    assert.equal(ran, 0, "neither subagent's next step ran after the update");
    assert.equal(childRequests().length, 2, "each subagent stopped instead of asking again");
    const results = delegationResults(agent.conversation);
    assert.deepEqual(results.map((result) => result.status), ["stopped", "stopped"]);
    for (const result of results) assert.match(result.gaps.join(" "), /task update arrived/);
    // Wingman itself applied the update and answered it.
    assert.match(rootRequests().at(-1).text, /Use the March figures/);
    assert.equal(agent.sessionSnapshot().taskUpdate.status, "applied");
    assert.deepEqual(outcomes(ui), ["Partial"], "stopped helpers leave the task partial");
    assert.deepEqual(errorsShown(ui), []);
    agent.quit();
  });

  // ---------------------------------------------------------- shared budget --

  test(`${toolMode}: the request's time budget running out ends every subagent cleanly as partial or stopped`, async () => {
    configure(toolMode, "REQUEST_DEADLINE_MS=60000\n");
    const reads = [];
    const releases = [];
    const longRead = fixtureTool("long_read", "read-only", ({ entry }) => {
      reads.push(entry);
      return new Promise((resolve) => releases.push(() => resolve({ ok: true, text: `${entry} so far` })));
    });
    const { api, childRequests, rootRequests } = router({
      root: (messages) => hasResults(messages) ? final("Here is what the helpers found, and what is left.") : calls(...delegations("alpha", "beta", "gamma")),
      child: (sub) => {
        if (sub.rounds === 0) return calls(["long_read", { entry: sub.task }]);
        // The wrap-up reply. alpha reports, beta asks for more, gamma answers in prose.
        if (sub.task === "alpha") return report({ status: "partial", summary: "Half read.", gaps: ["The rest was not read."] });
        if (sub.task === "beta") return calls(["long_read", { entry: "beta, more" }]);
        return final("gamma: read part of it.");
      },
    });
    const { agent, ui } = await agentWith(api, { tools: [longRead] });
    mock.timers.enable({ apis: ["setTimeout", "Date"] });
    try {
      const run = agent.submit("Read the three parts");
      await until(() => releases.length === 3);
      mock.timers.tick(61_000);
      for (const release of releases) release();
      await run;
    } finally { mock.timers.reset(); }
    assert.deepEqual(reads.sort(), ["alpha", "beta", "gamma"], "nothing ran after the budget was used up");
    // Each subagent's last reply was asked for its report.
    for (const task of ["alpha", "beta", "gamma"]) {
      const last = childRequests(task).at(-1);
      assert.match(last.text, /This is your last reply/);
      if (toolMode === "native") assert.equal(last.options.toolChoice?.function?.name, "submit_report");
    }
    const results = delegationResults(agent.conversation);
    assert.deepEqual(results.map((result) => [result.status === "stopped" || result.status === "partial", result.status]),
      [[true, "partial"], [true, "stopped"], [true, "partial"]]);
    assert.match(results[1].gaps.join(" "), /time budget/);
    // Wingman wraps up too, with a normal final reply.
    assert.match(rootRequests().at(-1).text, /used its time budget \(REQUEST_DEADLINE_MS\)/);
    assert.deepEqual(outcomes(ui), ["Partial"]);
    assert.deepEqual(errorsShown(ui), []);
    agent.quit();
  });

  test(`${toolMode}: delegate_task asked for after the time budget ran out starts no subagent`, async () => {
    configure(toolMode, "REQUEST_DEADLINE_MS=60000\n");
    let answer = null;
    const { api, childRequests, rootRequests } = router({
      // The reply asking for the delegation arrives only after the budget is used up.
      root: (messages) => hasResults(messages) ? final("Out of time; here is what is left.")
        : new Promise((resolve) => { answer = () => resolve(calls(...delegations("late"))); }),
      child: () => report({ summary: "Should not run." }),
    });
    const { agent, ui } = await agentWith(api);
    mock.timers.enable({ apis: ["setTimeout", "Date"] });
    try {
      const run = agent.submit("Delegate something");
      await until(() => answer);
      mock.timers.tick(61_000);
      answer();
      await run;
    } finally { mock.timers.reset(); }
    assert.equal(childRequests().length, 0, "the subagent never got a reply, let alone tool calls");
    const [result] = delegationResults(agent.conversation);
    assert.equal(result.not_executed, true);
    assert.match(result.error, /used its time budget/);
    assert.match(rootRequests().at(-1).text, /used its time budget \(REQUEST_DEADLINE_MS\)/);
    assert.deepEqual(errorsShown(ui), []);
    agent.quit();
  });

  // --------------------------------------------------------------- restart --

  test(`${toolMode}: a restart while subagents work leaves their reports partial and blocks a matching retry of an unknown change`, async () => {
    configure(toolMode);
    // Before the restart: alpha's entry is posted; beta's is still being posted when Wingman dies.
    const posted = [];
    let betaPosting, betaEntered;
    const betaStarted = new Promise((resolve) => { betaEntered = resolve; });
    const post = fixtureTool("post_entry", "mutating", ({ entry }) => {
      if (entry === "beta") { betaEntered(); return new Promise((resolve) => { betaPosting = resolve; }); }
      posted.push(entry);
      return { ok: true };
    });
    const saves = [];
    let checkpoint = null;
    const first = router({
      root: (messages) => hasResults(messages) ? final("Both posted.") : calls(...delegations("alpha", "beta")),
      child: async (sub) => {
        if (sub.rounds === 0) return calls(["post_entry", { entry: sub.task }]);
        // alpha is done and about to report while beta's post is in flight: Wingman dies here.
        await betaStarted;
        checkpoint ??= saves.at(-1);
        return report({ summary: `${sub.task} posted.` });
      },
    });
    const { agent: before } = await agentWith(first.api, { tools: [post], saveRecovery: (state) => saves.push(JSON.parse(JSON.stringify(state))) });
    const dying = before.submit("Post both entries");
    await until(() => checkpoint !== null);
    // The process ends: nothing after the last checkpoint is kept.
    before.cancel();
    betaPosting?.({ ok: true });
    await dying;
    before.quit();

    // What the checkpoint holds: the delegations in flight, alpha's change
    // done and beta's with an unknown effect.
    const inFlight = delegationResults(checkpoint.messages);
    assert.equal(inFlight.length, 2);
    for (const result of inFlight) {
      assert.equal(result.interrupted, true);
      assert.match(result.error, /outcome unknown/);
    }
    // (Evidence keeps a digest of the arguments, never the entry itself.)
    assert.deepEqual(posted, ["alpha"]);
    assert.deepEqual(allActions(checkpoint.taskEvidence).filter((action) => action.name === "post_entry").map((action) => action.state).sort(),
      ["outcome_unknown", "submitted"]);

    // Wingman starts again and the conversation is resumed from that checkpoint.
    const { id } = sessions.saveSession({ ...checkpoint, workspace: process.cwd() });
    const retried = [];
    const again = fixtureTool("post_entry", "mutating", ({ entry }) => { retried.push(entry); return { ok: true }; });
    let rootReplies = 0;
    const second = router({
      // The continued task delegates once more: beta again, and a new entry.
      root: () => ++rootReplies === 1 ? calls(...delegations("beta", "delta")) : final("Done what could be done."),
      child: (sub) => sub.rounds === 0 ? calls(["post_entry", { entry: sub.task }]) : report({ summary: `${sub.task} posted.` }),
    });
    const { agent: after, ui } = await agentWith(second.api, { tools: [again] });
    await after.submit(`/resume ${id}`);
    const resumed = after.sessionSnapshot();
    assert.deepEqual(delegationResults(resumed.messages).map((result) => result.status ?? "interrupted"), ["interrupted", "interrupted"],
      "neither delegation reads as complete after the restart");
    await after.submit(`/continue ${resumed.taskEvidence.taskId} Finish posting the entries`);
    assert.deepEqual(retried, ["delta"], "beta's matching retry was refused; a different entry was posted");
    const results = delegationResults(after.conversation).slice(-2);
    // The helper whose change was refused cannot report it complete.
    assert.deepEqual(results.map((result) => result.status), ["partial", "complete"]);
    assert.match(results[0].gaps.join(" "), /1 change was not run: a matching earlier change has an unknown effect/);
    const betaRetry = second.childRequests("beta").at(-1).text;
    assert.match(betaRetry, /earlier matching action has an unknown effect/);
    // The task's outcome still says an effect is unknown.
    assert.deepEqual(outcomes(ui), ["Unknown"]);
    after.quit();
  });
}

for (const toolMode of ["native", "bridge"]) {
  // #481: the same change from a parallel subagent while the first one runs.
  test(`${toolMode}: a change still running in one subagent is refused to another as running, not as an unknown effect`, async () => {
    configure(toolMode);
    let ran = 0;
    let router_;
    const slow = fixtureTool("slow_change", "mutating", async () => {
      ran++;
      // Hold the first call until the other subagent has had its answer.
      await until(() => router_.childRequests().some((entry) => entry.sub.rounds >= 1));
      return { ok: true };
    });
    router_ = router({
      root: (messages) => (hasResults(messages) ? final("All done.") : calls(...delegations("alpha", "beta"))),
      child: (sub) => (sub.rounds === 0 ? calls(["slow_change", { entry: "same" }]) : report({ summary: `${sub.task} done` })),
    });
    const { agent, ui } = await agentWith(router_.api, { tools: [slow] });
    await agent.submit("Make the same change twice");
    assert.equal(ran, 1, "the change ran once");
    const results = delegationResults(agent.conversation);
    for (const result of results) assert.doesNotMatch(result.gaps.join(" "), /unknown effect/);
    assert.deepEqual(results.map((result) => result.status), ["complete", "complete"]);
    assert.equal(router_.childRequests().filter((entry) => entry.text.includes("running now in another subagent")).length, 1,
      "the other subagent was told the change is running");
    const actions = allActions(agent.sessionSnapshot().taskEvidence).filter((action) => action.name === "slow_change");
    assert.deepEqual(actions.map((action) => action.state), ["submitted"], "the refused call left no action in the record");
    assert.deepEqual(outcomes(ui), ["Finished"]);
    assert.deepEqual(errorsShown(ui), []);
    agent.quit();
  });

  // #568: an update while a subagent's tool runs stops it without another request.
  test(`${toolMode}: a task update that arrives while a subagent's tool runs stops it before its next request`, async () => {
    configure(toolMode);
    let ran = 0;
    let releaseTool;
    const held = new Promise((resolve) => { releaseTool = resolve; });
    const touch = fixtureTool("touch_entry", "mutating", async () => { ran++; await held; return { ok: true }; });
    const { api, childRequests } = router({
      root: (messages) => {
        if (JSON.stringify(messages).includes("Use the March figures")) return final("Switched to the March figures.");
        return hasResults(messages) ? final("All done.") : calls(...delegations("alpha"));
      },
      child: () => calls(["touch_entry", { entry: "alpha" }]),
    });
    const { agent } = await agentWith(api, { tools: [touch] });
    const run = agent.submit("Update the entry");
    await until(() => ran === 1);
    const taskId = agent.sessionSnapshot().taskEvidence.taskId;
    await agent.submit(`/update ${taskId} Use the March figures`);
    releaseTool();
    await run;
    assert.equal(childRequests().length, 1, "the subagent sent no request whose reply would be discarded");
    const [result] = delegationResults(agent.conversation);
    assert.equal(result.status, "stopped");
    assert.match(result.gaps.join(" "), /task update arrived/);
    agent.quit();
  });
}
