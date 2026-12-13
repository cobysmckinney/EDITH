// Subagents (delegate_task): child frames of the engine. These drive a real
// agent with a scripted model and check what the host enforces: toolsets,
// read-only access, budgets, approvals labelled with the subagent, the
// host's record of changes, source-checked findings, parallel runs and
// cancellation.
import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const fixture = mkdtempSync(join(tmpdir(), "edith-subagents-"));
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
const { CONFIG_PATH, CONFIG_DIR, SUBAGENTS_DIR } = await import("../src/constants.js");
const { createAgent } = await import("../src/agent.js");
const { finishReply } = await import("../src/api.js");
const { TOOL_DEFINITIONS } = await import("../src/tool-definitions.js");
const { groupToolBatches, MAX_PARALLEL_AGENTS } = await import("../src/agent/tool-dispatch.js");
const { parseSubagentFile, readSubagentProfiles, delegateTaskDefinition, BUILT_IN_SUBAGENTS, defaultProfileName, findProfile } = await import("../src/subagents/profiles.js");
const { normalizeSubagentSettings, readSubagentSettings, saveSubagentSettings, applySubagentSettings } = await import("../src/subagents/settings.js");
const { subagentsView, saveSubagentsFromDesktop, createSubagentFromDesktop, deleteSubagentFromDesktop } = await import("../src/desktop/subagents-data.js");
const { buildReport, readSources } = await import("../src/subagents/report.js");
const { resolveSubagentModel, subagentDefinitions } = await import("../src/agent/subagents.js");
mkdirSync(CONFIG_DIR, { recursive: true });
mkdirSync(SUBAGENTS_DIR, { recursive: true });
const baseConfig = "API_URL=https://fixture.invalid/v1\nAPI_KEY=fixture-not-a-secret\nMODEL=fixture\nTOOL_MODE=native\n";
beforeEach(() => {
  writeFileSync(CONFIG_PATH, baseConfig);
  rmSync(SUBAGENTS_DIR, { recursive: true, force: true });
  mkdirSync(SUBAGENTS_DIR, { recursive: true });
});
after(() => {
  process.chdir(originalCwd);
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
  Object.assign(process.env, originalEnv);
  rmSync(fixture, { recursive: true, force: true });
});

function mockUi({ approve = true } = {}) {
  const events = [];
  const ui = { events, viewMode: "splash" };
  for (const name of ["setMeta", "setState", "focusInput", "activity", "follow", "append", "cancelModal", "notice", "close", "showSplash"]) ui[name] = (...args) => { events.push([name, ...args]); };
  ui.message = (...args) => { events.push(["message", ...args]); return {}; };
  ui.enterConversation = () => { ui.viewMode = "conversation"; };
  ui.reset = () => { ui.viewMode = "splash"; events.push(["reset"]); };
  ui.toolStarted = (tool, nested) => events.push(["toolStarted", tool.name, nested?.agent ?? null, nested?.parent?.name ?? null]);
  ui.toolFinished = (tool, result, nested) => events.push(["toolFinished", tool.name, nested?.agent ?? null, result]);
  ui.confirmTool = async (tool, options) => { events.push(["approval", tool.name, tool.agent ?? null, options.agent ?? null]); return approve; };
  return ui;
}
let callId = 0;
function callsWith(...specs) {
  return finishReply({ role: "assistant", content: null, tool_calls: specs.map(([name, args = {}]) => ({ id: `id-${++callId}`, type: "function", function: { name, arguments: JSON.stringify(args) } })) }, "tool_calls");
}
const final = (text = "done") => finishReply({ role: "assistant", content: text }, "stop");
const report = (fields) => callsWith(["submit_report", { status: "complete", summary: "Done.", ...fields }]);
async function agentWith(api, ui = mockUi()) {
  const agent = createAgent(ui, { executeLlmCall: api, loadCustomTools: async () => [] });
  await agent.start();
  return { agent, ui };
}
const toolResults = (agent) => agent.conversation.filter((message) => message.role === "tool").map((message) => JSON.parse(message.content));
const reports = (agent) => toolResults(agent).filter((result) => result.action === "agent_report");

// Routes each model request: a subagent's requests carry its briefing.
function subagentOf(messages) {
  const text = JSON.stringify(messages);
  const name = /WINGMAN SUBAGENT: ([a-z0-9_-]+)/.exec(text)?.[1] ?? null;
  const task = /\\nGOAL\\n(.*?)\\n/.exec(text)?.[1] ?? null;
  const rounds = messages.filter((message) => message.role === "assistant").length;
  return name ? { name, task, rounds, text } : null;
}
// root(messages) answers the conversation; child(sub, messages) a subagent.
function router({ root, child }) {
  const sent = [];
  const api = async (messages, _onText, signal, options) => {
    const sub = subagentOf(messages);
    sent.push({ messages, options, sub, signal });
    return sub ? child(sub, messages, signal, options) : root(messages, signal, options);
  };
  return { api, sent };
}
// The conversation delegates once (calls), then answers after the results.
const delegating = (...calls) => (messages) => messages.some((message) => message.role === "tool") ? final("All done.") : callsWith(...calls);

function writeProfile(name, text) {
  writeFileSync(join(SUBAGENTS_DIR, `${name}.md`), text);
}

// --------------------------------------------------------------- reports --

test("a researcher's findings may cite only sources it read; unsupported findings are dropped", async () => {
  writeFileSync(join(workspace, "a.txt"), "Launch: March 4");
  const { api } = router({
    root: delegating(["delegate_task", { agent: "researcher", task: "Find the launch date" }]),
    child: (sub) => sub.rounds === 0 ? callsWith(["read_file", { path: "a.txt" }]) : report({ findings: [
      { key: "launch", value: "March 4", refs: ["a.txt"] },
      { key: "price", value: "$5", refs: ["b.txt"] },
      { key: "team", value: "Unknown" },
    ] }),
  });
  const { agent } = await agentWith(api);
  await agent.submit("When is the launch?");
  const [result] = reports(agent);
  assert.equal(result.status, "partial");
  assert.deepEqual(result.findings, [{ key: "launch", value: "March 4", refs: ["a.txt"] }]);
  assert.match(result.gaps.join(" "), /price.*not read|price.*no source/i);
  assert.match(result.gaps.join(" "), /team.*no source/i);
  assert.equal(result.source_verification, "tool_result_only");
  agent.quit();
});

test("a subagent that answers in prose is asked once for a report, then its prose is kept as unchecked", async () => {
  const { api, sent } = router({
    root: delegating(["delegate_task", { task: "Summarize" }]),
    child: () => final("It is March 4."),
  });
  const { agent } = await agentWith(api);
  await agent.submit("Summarize it");
  const childRequests = sent.filter((entry) => entry.sub);
  assert.equal(childRequests.length, 2);
  assert.match(childRequests[1].sub.text, /Finish by calling submit_report/);
  const [result] = reports(agent);
  assert.equal(result.status, "partial");
  assert.equal(result.summary, "It is March 4.");
  assert.match(result.gaps.join(" "), /without a structured report/);
  agent.quit();
});

test("submit_report must be alone in its reply; other calls in that reply are not run", async () => {
  writeFileSync(join(workspace, "x.txt"), "x");
  let rounds = 0;
  const { api } = router({
    root: delegating(["delegate_task", { task: "Read x" }]),
    child: () => (++rounds === 1 ? callsWith(["read_file", { path: "x.txt" }], ["submit_report", { status: "complete", summary: "early" }]) : report({ summary: "after" })),
  });
  const { agent } = await agentWith(api);
  await agent.submit("Go");
  const [result] = reports(agent);
  assert.equal(result.summary, "after");
  assert.equal(result.tool_calls, 0);
  agent.quit();
});

test("report checks: redirects, failed reads, conflicts and unsettled changes keep a report partial", () => {
  const profile = { name: "researcher", requireSources: true };
  const fetch = { name: "web_fetch", args: { url: "https://start.example/" } };
  const observed = new Set(readSources(fetch, { content: "x", final_url: "https://final.example/" }));
  assert.ok(observed.has("https://final.example/") && observed.has("https://start.example/"));
  assert.deepEqual(readSources({ name: "read_file", args: { path: "a" } }, { error: "missing" }), []);
  assert.deepEqual(readSources({ name: "web_search", args: { query: "q" } }, { results: [] }), []);
  const conflict = buildReport({ submission: { status: "complete", summary: "s", findings: [
    { key: "k", value: "1", refs: ["https://final.example/"] }, { key: "k", value: "2", refs: ["https://final.example/"] }] } },
  { profile, observed, changes: [], stats: {} });
  assert.equal(conflict.status, "partial");
  assert.match(conflict.gaps.join(" "), /Conflicting/);
  const unsettled = buildReport({ submission: { status: "complete", summary: "s" } },
    { profile: { name: "worker" }, observed: new Set(), changes: [{ id: "a1", tool: "edit_file", state: "outcome_unknown" }], stats: {} });
  assert.equal(unsettled.status, "partial");
  const clean = buildReport({ submission: { status: "complete", summary: "s" } },
    { profile: { name: "worker" }, observed: new Set(), changes: [{ id: "a1", tool: "edit_file", state: "verified" }], stats: {} });
  assert.equal(clean.status, "complete");
  const failed = buildReport({ failed: "boom" }, { profile, observed, changes: [], stats: {} });
  assert.equal(failed.status, "failed");
});

// A subagent's redone work is judged like Wingman's own (#643).
const endRuns = (ui) => ui.events.filter((event) => event[0] === "endRun").map((event) => event[1]);
function outcomeUi() {
  const ui = mockUi();
  ui.endRun = (outcome) => ui.events.push(["endRun", outcome]);
  return ui;
}
// The worker edits `path`: a wrong old_str first when `miss`, then the right
// one, then reads the file back and reports complete.
function redoingWorker(path, { miss = true } = {}) {
  const steps = [...(miss ? [["edit_file", { path, old_str: "absent", new_str: "new" }]] : []),
    ["edit_file", { path, old_str: "old", new_str: "new" }], ["read_file", { path }]];
  return (sub) => (sub.rounds < steps.length ? callsWith(steps[sub.rounds]) : report({ summary: "Edited." }));
}

test("a subagent that redoes its own failed change reports complete, and the request ends Verified (#643)", async () => {
  writeFileSync(CONFIG_PATH, `${baseConfig}CONFIRM_TOOLS=0\n`);
  writeFileSync(join(workspace, "redo.txt"), "old text\n");
  const ui = outcomeUi();
  const { api } = router({ root: delegating(["delegate_task", { agent: "worker", task: "Edit redo.txt" }]), child: redoingWorker("redo.txt") });
  const { agent } = await agentWith(api, ui);
  await agent.submit("Have a worker edit the file");
  const [result] = reports(agent);
  assert.deepEqual(result.changes.map((change) => [change.state, change.retried ?? false]), [["not_executed", true], ["verified", false]]);
  assert.deepEqual(result.gaps, []);
  assert.equal(result.status, "complete");
  assert.deepEqual(endRuns(ui), ["Verified"]);
  agent.quit();
});

test("Wingman's failed edit is settled by a subagent's later edit of the same file, and the other way round (#643)", async () => {
  writeFileSync(CONFIG_PATH, `${baseConfig}CONFIRM_TOOLS=0\n`);
  const miss = (path) => ["edit_file", { path, old_str: "absent", new_str: "new" }];
  // Wingman fails first, then a worker does the edit and reads it back.
  writeFileSync(join(workspace, "handed-over.txt"), "old text\n");
  const first = outcomeUi();
  const handedOver = router({
    root: (messages) => {
      const results = messages.filter((message) => message.role === "tool").length;
      if (results === 0) return callsWith(miss("handed-over.txt"));
      return results === 1 ? callsWith(["delegate_task", { agent: "worker", task: "Edit handed-over.txt" }]) : final("All done.");
    },
    child: redoingWorker("handed-over.txt", { miss: false }),
  });
  const one = await agentWith(handedOver.api, first);
  await one.agent.submit("Edit the file");
  assert.equal(reports(one.agent)[0].status, "complete");
  assert.deepEqual(endRuns(first), ["Verified"]);
  one.agent.quit();
  // A worker fails and gives up; Wingman then does the edit itself. The
  // worker's attempt no longer blocks the task; its report was partial.
  writeFileSync(join(workspace, "taken-back.txt"), "old text\n");
  const second = outcomeUi();
  const takenBack = router({
    root: (messages) => {
      const results = messages.filter((message) => message.role === "tool").length;
      if (results === 0) return callsWith(["delegate_task", { agent: "worker", task: "Edit taken-back.txt" }]);
      if (results === 1) return callsWith(["edit_file", { path: "taken-back.txt", old_str: "old", new_str: "new" }]);
      return results === 2 ? callsWith(["read_file", { path: "taken-back.txt" }]) : final("All done.");
    },
    child: (sub) => (sub.rounds === 0 ? callsWith(miss("taken-back.txt")) : report({ summary: "Could not find the text." })),
  });
  const two = await agentWith(takenBack.api, second);
  await two.agent.submit("Edit the file");
  assert.equal(reports(two.agent)[0].status, "partial");
  assert.match(reports(two.agent)[0].gaps.join(" "), /1 change by this subagent failed/);
  assert.deepEqual(endRuns(second), ["Partial"], "a subagent that did not report complete still leaves the request Partial, not Blocked");
  assert(!second.events.some((event) => event[0] === "message" && /Failed or did not run/.test(String(event[2]))));
  two.agent.quit();
});

// ------------------------------------------------------ access and budget --

test("a worker's run_shell is judged as the one-off workspace run it is, not in the chat's shell session (#389)", async () => {
  writeFileSync(CONFIG_PATH, `${baseConfig}CONFIRM_TOOLS=1\n`);
  const { api } = router({
    root: (messages) => {
      const results = messages.filter((message) => message.role === "tool").length;
      if (results === 0) return callsWith(["run_shell", { command: "echo root" }]);
      if (results === 1) return callsWith(["delegate_task", { agent: "worker", task: "Say hello" }]);
      return final("All done.");
    },
    child: (sub) => sub.rounds === 0 ? callsWith(["run_shell", { command: "echo worker" }]) : report({ summary: "Said hello." }),
  });
  const ui = mockUi();
  const approved = [];
  ui.confirmTool = async (tool, options) => { approved.push({ name: tool.name, agent: options.agent ?? null, args: tool.args }); return true; };
  const { agent } = await agentWith(api, ui);
  await agent.submit("Run both");
  const shells = approved.filter((item) => item.name === "run_shell");
  assert.deepEqual(shells.map((item) => [item.agent, item.args.command, item.args.fresh ?? null]),
    [[null, "echo root", null], ["worker", "echo worker", true]], "approval sees the arguments that run");
  assert.equal(reports(agent)[0].status, "complete");
  agent.quit();
});

test("a worker's change is approved like Wingman's own, labelled with the worker, and recorded by the host", async () => {
  writeFileSync(CONFIG_PATH, `${baseConfig}CONFIRM_TOOLS=1\n`);
  const { api } = router({
    root: delegating(["delegate_task", { agent: "worker", task: "Create the out folder" }]),
    child: (sub) => sub.rounds === 0 ? callsWith(["make_directory", { path: "out" }]) : report({ summary: "Created out." }),
  });
  const { agent, ui } = await agentWith(api);
  await agent.submit("Make a folder");
  assert.ok(existsSync(join(workspace, "out")));
  assert.deepEqual(ui.events.filter((event) => event[0] === "approval"), [["approval", "make_directory", "worker", "worker"]]);
  const [result] = reports(agent);
  assert.equal(result.agent, "worker");
  assert.equal(result.changes.length, 1);
  assert.equal(result.changes[0].tool, "make_directory");
  assert.ok(["submitted", "verified"].includes(result.changes[0].state));
  // The subagent's steps nest under its delegation in the UI.
  assert.ok(ui.events.some((event) => event[0] === "toolStarted" && event[1] === "make_directory" && event[2] === "worker" && event[3] === "delegate_task"));
  agent.quit();
});

test("while a worker's change runs, recovery already records it and the delegation as outcome unknown", async () => {
  const saves = [];
  let seenAtDispatch = null;
  const slowWrite = { name: "slow_write", execute: async () => { seenAtDispatch = saves.at(-1); return { ok: true }; },
    definition: { type: "function", function: { name: "slow_write", description: "Fixture write", parameters: { type: "object", properties: {}, additionalProperties: false } } } };
  const { api } = router({
    root: delegating(["delegate_task", { agent: "worker", task: "Write it" }]),
    child: (sub) => sub.rounds === 0 ? callsWith(["slow_write", {}]) : report({ summary: "Written." }),
  });
  const agent = createAgent(mockUi(), { executeLlmCall: api, loadCustomTools: async () => [slowWrite],
    saveRecovery: (state) => saves.push(JSON.parse(JSON.stringify(state))) });
  await agent.start();
  await agent.submit("Write");
  assert.ok(seenAtDispatch, "a checkpoint was saved before the worker's change ran");
  const inFlight = allActions(seenAtDispatch.taskEvidence).find((action) => action.name === "slow_write");
  assert.equal(inFlight?.state, "outcome_unknown");
  const delegation = seenAtDispatch.messages.find((message) => message.role === "tool");
  assert.match(delegation.content, /outcome unknown/);
  assert.equal(reports(agent)[0].changes[0].tool, "slow_write");
  agent.quit();
});

test("a worker's read-only rounds save nothing; a round with a change saves before it and once after (#531)", async () => {
  for (const name of ["n0.txt", "n1.txt", "n2.txt"]) writeFileSync(join(workspace, name), "notes");
  const saves = [];
  const atRound = [];
  const write = { name: "fixture_write", execute: async () => ({ ok: true }),
    definition: { type: "function", function: { name: "fixture_write", description: "Fixture write", parameters: { type: "object", properties: {}, additionalProperties: false } } } };
  const { api } = router({
    root: delegating(["delegate_task", { agent: "worker", task: "Look, then write" }]),
    child: (sub) => {
      atRound.push(saves.length);
      if (sub.rounds < 3) return callsWith(["read_file", { path: `n${sub.rounds}.txt` }]);
      return sub.rounds === 3 ? callsWith(["fixture_write", {}]) : report({ summary: "Written." });
    },
  });
  const agent = createAgent(mockUi(), { executeLlmCall: api, loadCustomTools: async () => [write],
    saveRecovery: (state) => saves.push(JSON.parse(JSON.stringify(state))) });
  await agent.start();
  await agent.submit("Go");
  assert.equal(reports(agent)[0].tool_calls, 4, "the reads ran");
  assert.equal(atRound.length, 5);
  assert.equal(atRound[3] - atRound[0], 0, "three read-only rounds saved nothing");
  assert.equal(atRound[4] - atRound[3], 2, "the change is saved before it runs and after");
  const outcome = allActions(saves[atRound[4] - 1].taskEvidence).find((action) => action.name === "fixture_write");
  assert.notEqual(outcome?.state, "outcome_unknown", "the save after the change holds its outcome");
  agent.quit();
});

test("a denied change stops that line of work and the report is not complete", async () => {
  writeFileSync(CONFIG_PATH, `${baseConfig}CONFIRM_TOOLS=1\n`);
  const { api, sent } = router({
    root: delegating(["delegate_task", { agent: "worker", task: "Create the denied folder" }]),
    child: (sub) => sub.rounds === 0 ? callsWith(["make_directory", { path: "denied" }]) : report({ status: "blocked", summary: "Approval denied." }),
  });
  const { agent } = await agentWith(api, mockUi({ approve: false }));
  await agent.submit("Make a folder");
  assert.ok(!existsSync(join(workspace, "denied")));
  const childResult = sent.filter((entry) => entry.sub).at(-1).messages.find((message) => message.role === "tool");
  assert.match(childResult.content, /User denied/);
  const [result] = reports(agent);
  assert.equal(result.status, "blocked");
  // The subagent's next request lists its own denied call (#794), and so
  // does the conversation's answer, as the subagent's.
  const tail = (entry) => JSON.stringify(entry.messages.at(-1));
  assert.match(tail(sent.filter((entry) => entry.sub).at(-1)), /UNRESOLVED IN THIS TASK[^"]*make_directory on denied: denied, nothing ran/);
  assert.match(tail(sent.filter((entry) => !entry.sub).at(-1)), /make_directory on denied \(by a subagent\): denied, nothing ran/);
  agent.quit();
});

// ----------------------------------------------------- briefs (#799) --

test("a brief's fields reach the subagent in their own sections", async () => {
  const { api, sent } = router({
    root: delegating(["delegate_task", { agent: "researcher", task: "Find the opening hours", context: "The depot is in Eastfield.",
      constraints: "Official pages only.", report: "Hours per weekday." }]),
    child: () => report({}),
  });
  const { agent } = await agentWith(api);
  await agent.submit("When is the depot open?");
  const brief = sent.find((entry) => entry.sub).messages.find((message) => message.role === "user").content;
  assert.match(brief, /\nGOAL\nFind the opening hours\n/);
  assert.match(brief, /\nCONTEXT FROM WINGMAN \(known facts, paths, what is ruled out\)\nThe depot is in Eastfield\./);
  assert.match(brief, /\nCONSTRAINTS\nOfficial pages only\./);
  assert.match(brief, /\nEXPECTED REPORT\nHours per weekday\./);
  agent.quit();
});

test("AGENTS.md goes to a worker, and to a read-only subagent only when its brief names a workspace file", async () => {
  const guidance = "# Project rules\nAlways use tabs.\n";
  writeFileSync(join(workspace, "AGENTS.md"), guidance);
  writeFileSync(join(workspace, "notes.md"), "notes\n");
  try {
    const { api, sent } = router({
      root: delegating(["delegate_task", { agent: "researcher", task: "Look up the release date of the product on the web" }],
        ["delegate_task", { agent: "researcher", task: "Summarize the open questions", context: "They are in notes.md." }],
        ["delegate_task", { agent: "verifier", task: "Check https://example.com/page.html says 42" }],
        ["delegate_task", { agent: "worker", task: "Tidy the folder" }]),
      child: () => report({}),
    });
    const { agent } = await agentWith(api);
    await agent.submit("Several things");
    const firstRequest = (task) => sent.find((entry) => entry.sub?.task === task).sub.text;
    assert.doesNotMatch(firstRequest("Look up the release date of the product on the web"), /PROJECT GUIDANCE FROM AGENTS.md/);
    assert.match(firstRequest("Summarize the open questions"), /PROJECT GUIDANCE FROM AGENTS.md[^]*Always use tabs/);
    assert.doesNotMatch(firstRequest("Check https://example.com/page.html says 42"), /PROJECT GUIDANCE FROM AGENTS.md/);
    assert.match(firstRequest("Tidy the folder"), /PROJECT GUIDANCE FROM AGENTS.md[^]*Always use tabs/);
    // The conversation itself still has it.
    assert.match(JSON.stringify(sent.find((entry) => !entry.sub).messages), /Always use tabs/);
    agent.quit();
  } finally {
    rmSync(join(workspace, "AGENTS.md"), { force: true });
    rmSync(join(workspace, "notes.md"), { force: true });
  }
});

test("with this repository's AGENTS.md, a researcher's round is at least 4,000 tokens (16,000 characters) smaller than a worker's", async () => {
  const repository = new URL("../AGENTS.md", import.meta.url);
  writeFileSync(join(workspace, "AGENTS.md"), readFileSync(repository, "utf8"));
  try {
    const { api, sent } = router({
      root: delegating(["delegate_task", { agent: "researcher", task: "Find the answer on the web" }]),
      child: () => report({}),
    });
    const { agent } = await agentWith(api);
    await agent.submit("Research it");
    const researcher = sent.find((entry) => entry.sub);
    const size = (entry) => JSON.stringify(entry.messages).length + JSON.stringify(entry.options?.tools ?? []).length;
    assert.match(JSON.stringify(sent.find((entry) => !entry.sub).messages), /PROJECT GUIDANCE FROM AGENTS.md/, "the conversation carries the guidance");
    assert.doesNotMatch(researcher.sub.text, /PROJECT GUIDANCE FROM AGENTS.md/);
    // The same researcher brief, naming a workspace file, carries it: the difference is the guidance.
    const { api: api2, sent: sent2 } = router({
      root: delegating(["delegate_task", { agent: "researcher", task: "Find the answer on the web", context: "See AGENTS.md" }]),
      child: () => report({}),
    });
    const { agent: agent2 } = await agentWith(api2);
    await agent2.submit("Research it");
    const withGuidance = sent2.find((entry) => entry.sub);
    assert.ok(size(withGuidance) - size(researcher) >= 16_000, `${size(withGuidance) - size(researcher)} characters saved`);
    agent.quit();
    agent2.quit();
  } finally {
    rmSync(join(workspace, "AGENTS.md"), { force: true });
  }
});

test("a read-only subagent's change is refused before anyone is asked", async () => {
  writeFileSync(CONFIG_PATH, `${baseConfig}CONFIRM_TOOLS=1\n`);
  writeProfile("auditor", "---\ndescription: Audits folders\ntools: read_file, make_directory\naccess: read-only\n---\nCheck the folder.\n");
  const { api, sent } = router({
    root: delegating(["delegate_task", { agent: "auditor", task: "Create audit folder" }]),
    child: (sub) => sub.rounds === 0 ? callsWith(["make_directory", { path: "audit" }]) : report({ status: "blocked", summary: "Read-only." }),
  });
  const { agent, ui } = await agentWith(api);
  await agent.submit("Audit");
  assert.ok(!existsSync(join(workspace, "audit")));
  assert.ok(!ui.events.some((event) => event[0] === "approval"));
  const childResult = sent.filter((entry) => entry.sub).at(-1).messages.find((message) => message.role === "tool");
  assert.match(childResult.content, /read-only/);
  // A read-only delegation is itself a read-only call.
  assert.equal(reports(agent)[0].agent, "auditor");
  agent.quit();
});

test("a subagent's prompt has the shell section only with run_shell, and no output rendering", async () => {
  const { api, sent } = router({
    root: delegating(["delegate_task", { agent: "researcher", task: "Look something up" }], ["delegate_task", { agent: "worker", task: "Run the build" }]),
    child: () => report({}),
  });
  const { agent } = await agentWith(api);
  await agent.submit("Research and build");
  const request = (name) => sent.find((entry) => entry.sub?.name === name).sub.text;
  const conversation = JSON.stringify(sent.find((entry) => !entry.sub).messages);
  assert.match(conversation, /SHELL ACCESS \(run_shell\)/);
  assert.match(conversation, /OUTPUT RENDERING/);
  // The researcher has no run_shell; the worker has every tool.
  assert.doesNotMatch(request("researcher"), /SHELL ACCESS/);
  assert.match(request("worker"), /SHELL ACCESS \(run_shell\)/);
  for (const name of ["researcher", "worker"]) assert.doesNotMatch(request(name), /OUTPUT RENDERING/);
  assert.equal(reports(agent).length, 2);
  agent.quit();
});

test("a subagent's tool-call budget is enforced by the host", async () => {
  writeFileSync(join(workspace, "one.txt"), "1");
  writeFileSync(join(workspace, "two.txt"), "2");
  writeProfile("tiny", "---\ndescription: Reads one file\ntools: read_file\nmax_tool_calls: 1\n---\nRead the file.\n");
  const { api, sent } = router({
    root: delegating(["delegate_task", { agent: "tiny", task: "Read twice" }]),
    child: (sub) => sub.rounds === 0 ? callsWith(["read_file", { path: "one.txt" }], ["read_file", { path: "two.txt" }]) : report({ status: "partial", summary: "Budget." }),
  });
  const { agent } = await agentWith(api);
  await agent.submit("Read");
  const results = sent.filter((entry) => entry.sub).at(-1).messages.filter((message) => message.role === "tool").map((message) => JSON.parse(message.content));
  assert.ok(!results[0].error, results[0].error);
  assert.match(results[1].error, /budget of 1 tool calls/);
  assert.equal(reports(agent)[0].tool_calls, 1);
  agent.quit();
});

test("a subagent that keeps working past its reply budget is stopped with a partial record", async () => {
  for (let index = 1; index <= 4; index++) writeFileSync(join(workspace, `loop${index}.txt`), "loop");
  writeProfile("looper", "---\ndescription: Loops\ntools: read_file\nmax_rounds: 2\n---\nKeep reading.\n");
  let offset = 0;
  const { api } = router({
    root: delegating(["delegate_task", { agent: "looper", task: "Loop" }]),
    child: () => callsWith(["read_file", { path: `loop${++offset}.txt` }]),
  });
  const { agent } = await agentWith(api);
  await agent.submit("Loop");
  const [result] = reports(agent);
  assert.equal(result.status, "stopped");
  assert.match(result.gaps.join(" "), /used all 2 of its replies/);
  agent.quit();
});

test("subagents never get delegation, conversation tools or Wingman's own configuration tools", () => {
  const worker = BUILT_IN_SUBAGENTS.find((profile) => profile.name === "worker");
  const names = subagentDefinitions(worker, TOOL_DEFINITIONS).definitions.map((definition) => definition.function.name);
  for (const excluded of ["delegate_task", "update_plan", "use_skill", "memory_save", "save_skill", "schedule_task", "run_shell_elevated", "shell_session", "host_credential_set"]) {
    assert.ok(!names.includes(excluded), excluded);
  }
  for (const kept of ["run_shell", "edit_file", "web_fetch", "submit_report", "load_tools"]) assert.ok(names.includes(kept), kept);
  const verifier = BUILT_IN_SUBAGENTS.find((profile) => profile.name === "verifier");
  const verifierNames = subagentDefinitions(verifier, TOOL_DEFINITIONS).definitions.map((definition) => definition.function.name);
  assert.ok(verifierNames.includes("web_fetch") && verifierNames.includes("read_file"));
  for (const list of [names, verifierNames]) assert.ok(!list.includes("computer"));
  assert.ok(!verifierNames.includes("edit_file") && !verifierNames.includes("run_shell"));
});

test("a subagent's call that would run as Administrator is refused before anyone is asked; the conversation's own still asks (#638)", async () => {
  // A stand-in for a call marked elevated: run_shell_elevated's definition says so, a change_* call's assessment does.
  let ran = 0;
  const raise = { name: "raise_rights", definition: { type: "function", elevated: true, alwaysConfirm: true,
    function: { name: "raise_rights", description: "Stand-in for a tool that runs as Administrator.", parameters: { type: "object", properties: {}, additionalProperties: false } } },
    execute: async () => { ran++; return { ok: true }; } };
  const { api } = router({
    root: (messages) => {
      const results = messages.filter((message) => message.role === "tool").length;
      if (results === 0) return callsWith(["delegate_task", { agent: "worker", task: "Raise rights" }]);
      return results === 1 ? callsWith(["raise_rights", {}]) : final("All done.");
    },
    child: (sub) => sub.rounds === 0 ? callsWith(["raise_rights", {}]) : report({ summary: "Could not raise rights.", gaps: ["Needs Administrator."] }),
  });
  const ui = mockUi();
  const agent = createAgent(ui, { executeLlmCall: api, loadCustomTools: async () => [raise] });
  await agent.start();
  await agent.submit("Raise rights");
  // The worker was given the tool (nothing marks this stand-in subagents: false), so only the dispatcher stood in the way.
  const refusal = ui.events.find((event) => event[0] === "toolFinished" && event[1] === "raise_rights" && event[2] === "worker")?.[3];
  assert.match(refusal.error, /would run as Administrator, and a subagent runs nothing elevated[\s\S]*worker subagent cannot/);
  assert.deepEqual([refusal.denied, refusal.not_executed, refusal.needs_admin], [true, true, true]);
  // One prompt only, for the conversation's own call, and it ran once.
  assert.deepEqual(ui.events.filter((event) => event[0] === "approval"), [["approval", "raise_rights", null, null]]);
  assert.equal(ran, 1);
  assert.equal(ui.events.find((event) => event[0] === "toolFinished" && event[1] === "raise_rights" && event[2] === null)?.[3].ok, true);
  agent.quit();
});

// ------------------------------------------------- parallel and cancelling --

test("several delegations in one reply run at the same time, and their reports come back in order", async () => {
  const arrived = new Set();
  let releaseBoth;
  const both = new Promise((resolve) => { releaseBoth = resolve; });
  const { api } = router({
    root: delegating(["delegate_task", { task: "alpha" }], ["delegate_task", { task: "beta" }]),
    child: async (sub) => {
      arrived.add(sub.task);
      if (arrived.size === 2) releaseBoth();
      const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error("subagents ran one after another")), 3000));
      await Promise.race([both, timeout]);
      return report({ summary: `${sub.task} done` });
    },
  });
  const { agent } = await agentWith(api);
  await agent.submit("Do both");
  assert.deepEqual(reports(agent).map((result) => [result.summary, result.status]), [["alpha done", "complete"], ["beta done", "complete"]]);
  agent.quit();
});

test("delegations batch side by side, at most MAX_PARALLEL_AGENTS at a time, without reordering other calls", () => {
  const delegate = (agent) => ({ name: "delegate_task", args: { agent, task: "t" } });
  const shell = { name: "run_shell", args: { command: "x" } };
  const read = { name: "read_file", args: { path: "a" } };
  const indexes = (batches) => batches.map((batch) => batch.map((item) => item.index));
  assert.deepEqual(indexes(groupToolBatches([delegate("worker"), delegate("worker"), shell, delegate("researcher"), read], TOOL_DEFINITIONS)),
    [[0, 1], [2], [3, 4]]);
  const many = Array.from({ length: MAX_PARALLEL_AGENTS + 1 }, () => delegate("researcher"));
  assert.deepEqual(groupToolBatches(many, TOOL_DEFINITIONS).map((batch) => batch.length), [MAX_PARALLEL_AGENTS, 1]);
});

test("stopping the request stops its subagents; no report enters the conversation", async () => {
  let started;
  const childStarted = new Promise((resolve) => { started = resolve; });
  let childSignal;
  const { api } = router({
    root: delegating(["delegate_task", { task: "slow" }]),
    child: (_sub, _messages, signal) => {
      childSignal = signal;
      started();
      return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    },
  });
  const { agent } = await agentWith(api);
  const pending = agent.submit("Slow work");
  await childStarted;
  agent.cancel();
  await pending;
  assert.equal(childSignal.aborted, true);
  assert.equal(reports(agent).length, 0);
  const [result] = toolResults(agent);
  assert.match(result.error, /Cancel/i);
  agent.quit();
});

// ----------------------------------------------------------- profiles --

test("personal subagent files are parsed strictly and clashing or broken ones are skipped", () => {
  const isReadOnlyTool = (name) => ["read_file", "web_fetch"].includes(name);
  const parsed = parseSubagentFile("drafter", "---\ndescription: Drafts replies\ntools: read_file, edit_file\nmax_rounds: 5\n---\nDraft carefully.\n", { isReadOnlyTool });
  assert.equal(parsed.readOnly, false, "a listed tool that changes things makes the profile able to act");
  assert.equal(parsed.maxRounds, 5);
  assert.deepEqual(parsed.tools, ["read_file", "edit_file"]);
  assert.equal(parseSubagentFile("reader", "---\ndescription: Reads\ntools: read_file, web_fetch\n---\nRead.\n", { isReadOnlyTool }).readOnly, true);
  assert.throws(() => parseSubagentFile("x", "no front matter"), /front matter/);
  assert.throws(() => parseSubagentFile("x", "---\ntools: all\n---\nBody\n"), /description/);
  assert.throws(() => parseSubagentFile("x", "---\ndescription: d\ncolor: red\n---\nBody\n"), /Unknown front matter field/);
  assert.throws(() => parseSubagentFile("x", "---\ndescription: d\nmax_rounds: 999\n---\nBody\n"), /max_rounds/);
  assert.throws(() => parseSubagentFile("Bad Name", "---\ndescription: d\n---\nBody\n"), /File name/);

  const directory = join(fixture, "profiles");
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "worker.md"), "---\ndescription: Mine\n---\nBody\n");
  writeFileSync(join(directory, "broken.md"), "---\ndescription: d\nbogus\n---\nBody\n");
  writeFileSync(join(directory, "helper.md"), "---\ndescription: Helps\n---\nHelp.\n");
  const { profiles, warnings } = readSubagentProfiles({ directory, isReadOnlyTool });
  assert.deepEqual(profiles.map((profile) => profile.name), ["researcher", "verifier", "worker", "helper"]);
  assert.equal(profiles.find((profile) => profile.name === "worker").builtIn, true);
  assert.equal(warnings.length, 2);
  const definition = delegateTaskDefinition(profiles);
  assert.deepEqual(definition.function.parameters.properties.agent.enum, ["researcher", "verifier", "worker", "helper"]);
  assert.equal(definition.effect({ agent: "helper" }), "read-only");
  assert.equal(definition.effect({}), "read-only", "the default subagent is the researcher");
  assert.match(definition.function.description, /helper \(read-only\): Helps/);
});

test("a personal subagent appears in delegate_task and is reloaded with extensions", async () => {
  writeProfile("summarizer", "---\ndescription: Summarizes long documents\ntools: read_file\n---\nSummarize.\n");
  const { api, sent } = router({ root: () => final("ok"), child: () => report({}) });
  const { agent } = await agentWith(api);
  await agent.submit("Hello");
  const delegate = sent[0].options.tools.find((tool) => tool.function.name === "delegate_task");
  assert.ok(delegate.function.parameters.properties.agent.enum.includes("summarizer"));
  assert.match(delegate.function.description, /summarizer \(read-only\): Summarizes long documents/);
  agent.quit();
});

// A custom tool as loadCustomTools returns it (src/extensions.js).
function customTool(name, effect) {
  return { name, effect, filename: `${name}.js`, path: join(fixture, `${name}.js`), execute: async () => ({ ok: true }),
    definition: { type: "function", effect, function: { name, description: `Custom ${name}.`, parameters: { type: "object", properties: {} } } } };
}

test("a custom tool that declares itself read-only keeps a personal subagent read-only (#648)", async () => {
  writeProfile("crm", "---\ndescription: Looks customers up\ntools: read_file, crm_lookup\n---\nLook up.\n");
  writeProfile("crmwriter", "---\ndescription: Updates customers\ntools: read_file, crm_update\n---\nUpdate.\n");
  const tools = [customTool("crm_lookup", "read-only"), customTool("crm_update", "mutating")];
  const { api, sent } = router({ root: () => final("ok"), child: () => report({}) });
  const agent = createAgent(mockUi(), { executeLlmCall: api, loadCustomTools: async () => tools });
  await agent.start();
  await agent.submit("Hello");
  const delegate = sent[0].options.tools.find((tool) => tool.function.name === "delegate_task");
  assert.match(delegate.function.description, /- crm \(read-only\): Looks customers up/);
  assert.match(delegate.function.description, /- crmwriter \(can make changes\): Updates customers/, "a custom tool that changes things still makes its subagent able to act");
  agent.quit();

  // Settings, Subagents shows the same access and default budget as the agent uses.
  const definitions = tools.map((tool) => tool.definition);
  const shown = (view, name) => { const profile = view.profiles.find((entry) => entry.name === name); return [profile.readOnly, profile.defaultMaxRounds]; };
  assert.deepEqual(shown(subagentsView(SUBAGENTS_DIR, definitions), "crm"), [true, 10]);
  assert.deepEqual(shown(subagentsView(SUBAGENTS_DIR, definitions), "crmwriter"), [false, 30]);
  assert.deepEqual(shown(await saveSubagentsFromDesktop({ enabled: true, profiles: {} }, SUBAGENTS_DIR, definitions), "crm"), [true, 10]);
});

test("a personal subagent file that starts with a byte order mark loads (#648)", () => {
  const withMark = "\uFEFF---\r\ndescription: Drafts\r\n---\r\nDraft.\r\n";
  assert.equal(parseSubagentFile("drafter", withMark).description, "Drafts");
  const directory = join(fixture, "marked");
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "drafter.md"), withMark);
  const { profiles, warnings } = readSubagentProfiles({ directory });
  assert.deepEqual(warnings, []);
  assert.equal(profiles.find((profile) => profile.name === "drafter")?.instructions, "Draft.");
  assert.throws(() => parseSubagentFile("x", "\uFEFFno front matter"), /front matter/);
});

// ------------------------------------------------------------ settings --

test("subagent settings are validated strictly and a broken file falls back to the defaults", () => {
  assert.deepEqual(normalizeSubagentSettings({ profiles: { worker: { enabled: true, model: " fast ", maxRounds: 5 } } }),
    { enabled: true, profiles: { worker: { model: "fast", maxRounds: 5 } } });
  assert.deepEqual(normalizeSubagentSettings({ enabled: false, profiles: { verifier: { enabled: true } } }), { enabled: false, profiles: {} });
  assert.throws(() => normalizeSubagentSettings({ profiles: { worker: { maxRounds: 0 } } }), /from 1 to 60/);
  assert.throws(() => normalizeSubagentSettings({ profiles: { worker: { maxToolCalls: 201 } } }), /from 1 to 200/);
  assert.throws(() => normalizeSubagentSettings({ profiles: { worker: { model: "has space" } } }), /without spaces/);
  assert.throws(() => normalizeSubagentSettings({ profiles: { "../x": {} } }), /Invalid subagent name/);
  assert.throws(() => normalizeSubagentSettings({ profiles: { worker: { tools: "all" } } }), /Unknown subagent setting/);
  assert.throws(() => normalizeSubagentSettings({ extra: 1 }), /Unknown subagent setting/);
  writeFileSync(join(SUBAGENTS_DIR, "settings.json"), "{ not json");
  const { settings, warning } = readSubagentSettings();
  assert.equal(settings.enabled, true);
  assert.match(warning, /ignored/);
});

test("settings switch subagents off, change their budget and model, and can turn delegation off", () => {
  const settings = { enabled: true, profiles: { researcher: { enabled: false }, worker: { model: "fast", maxRounds: 3, maxToolCalls: 7 } } };
  const applied = applySubagentSettings(BUILT_IN_SUBAGENTS, settings);
  assert.deepEqual(applied.map((profile) => profile.name), ["verifier", "worker"]);
  const worker = applied.find((profile) => profile.name === "worker");
  assert.deepEqual([worker.model, worker.maxRounds, worker.maxToolCalls], ["fast", 3, 7]);
  assert.equal(BUILT_IN_SUBAGENTS.find((profile) => profile.name === "worker").maxRounds, 30, "built-in profiles are not changed");
  // Without the researcher, delegate_task defaults to the first one offered.
  assert.equal(defaultProfileName(applied), "verifier");
  assert.equal(findProfile(applied, undefined).name, "verifier");
  assert.match(delegateTaskDefinition(applied).function.parameters.properties.agent.description, /default verifier/);
  assert.deepEqual(applySubagentSettings(BUILT_IN_SUBAGENTS, { enabled: false, profiles: {} }), []);
});

test("delegation switched off in settings removes delegate_task from the next request", async () => {
  saveSubagentSettings({ enabled: true, profiles: { worker: { enabled: false } } });
  const { api, sent } = router({ root: () => final("ok"), child: () => report({}) });
  const { agent } = await agentWith(api);
  await agent.submit("Hello");
  const delegate = sent[0].options.tools.find((tool) => tool.function.name === "delegate_task");
  assert.deepEqual(delegate.function.parameters.properties.agent.enum, ["researcher", "verifier"]);
  saveSubagentSettings({ enabled: false, profiles: {} });
  await agent.submit("Again");
  assert.equal(sent.at(-1).options.tools.some((tool) => tool.function.name === "delegate_task"), false);
  agent.quit();
});

test("the desktop saves only overrides that differ from defaults, and creates and deletes personal subagents", async () => {
  let view = subagentsView();
  assert.deepEqual(view.profiles.map((profile) => profile.name), ["researcher", "verifier", "worker"]);
  view = await saveSubagentsFromDesktop({ enabled: true, profiles: {
    researcher: { enabled: true, model: null, maxRounds: 10, maxToolCalls: 30 },
    worker: { enabled: false, model: "fast", maxRounds: 30, maxToolCalls: 100 } } });
  assert.deepEqual(readSubagentSettings().settings.profiles, { worker: { enabled: false, model: "fast" } });
  assert.deepEqual(view.profiles.find((profile) => profile.name === "worker"), { name: "worker", description: BUILT_IN_SUBAGENTS[2].description,
    builtIn: true, readOnly: false, tools: "All tools", enabled: false, model: "fast", defaultModel: "", maxRounds: 30, maxToolCalls: 100,
    defaultMaxRounds: 30, defaultMaxToolCalls: 100 });
  await assert.rejects(() => saveSubagentsFromDesktop({ enabled: "yes" }), /true or false/);

  view = createSubagentFromDesktop({ name: "Drafter", description: "Drafts replies", access: "read-only", tools: "list", toolList: "web_search, read_file", instructions: "Draft." });
  const drafter = view.profiles.find((profile) => profile.name === "drafter");
  assert.deepEqual([drafter.builtIn, drafter.readOnly, drafter.tools], [false, true, "web_search, read_file"]);
  assert.ok(existsSync(join(SUBAGENTS_DIR, "drafter.md")));
  assert.throws(() => createSubagentFromDesktop({ name: "drafter", description: "x", access: "read-only", tools: "all", instructions: "x" }), /already exists/);
  assert.throws(() => createSubagentFromDesktop({ name: "worker", description: "x", access: "act", tools: "all", instructions: "x" }), /built-in/);
  assert.throws(() => createSubagentFromDesktop({ name: "x", description: "x", access: "act", tools: "list", toolList: "no_such_tool", instructions: "x" }), /Unknown tool/);
  // A loaded custom tool may be listed (#920).
  const lookupTicket = { type: "function", function: { name: "lookup_ticket", description: "Looks up a ticket", parameters: { type: "object", properties: {} } } };
  view = createSubagentFromDesktop({ name: "triage", description: "Triage", access: "act", tools: "list", toolList: "lookup_ticket, read_file", instructions: "Triage." },
    undefined, [lookupTicket]);
  assert.equal(view.profiles.find((profile) => profile.name === "triage").tools, "lookup_ticket, read_file");
  rmSync(join(SUBAGENTS_DIR, "triage.md"));
  assert.throws(() => createSubagentFromDesktop({ name: "x", description: "x\ntools: all", access: "admin", tools: "all", instructions: "x" }), /Invalid subagent/);

  await saveSubagentsFromDesktop({ enabled: true, profiles: { drafter: { enabled: false } } });
  await assert.rejects(() => deleteSubagentFromDesktop("worker"), /cannot be deleted/);
  view = await deleteSubagentFromDesktop("drafter");
  assert.equal(view.profiles.some((profile) => profile.name === "drafter"), false);
  assert.equal(existsSync(join(SUBAGENTS_DIR, "drafter.md")), false);
  assert.equal(readSubagentSettings().settings.profiles.drafter, undefined);
});

test("a subagent's own model is used only when a saved, enabled provider serves it", () => {
  const providers = { providers: [
    { id: "p-off", name: "Off", kind: "api", toolMode: "native", models: ["fast-model"], disabledUntil: new Date(Date.now() + 60_000).toISOString() },
    { id: "p-on", name: "On", kind: "api", toolMode: "native", models: ["vendor/fast-model"] },
  ] };
  assert.deepEqual(resolveSubagentModel("fast-model", () => providers), { selection: { providerId: "p-on", model: "vendor/fast-model" }, mode: "native", modelName: "vendor/fast-model" });
  assert.match(resolveSubagentModel("other", () => providers).warning, /not served/);
  assert.equal(resolveSubagentModel(null, () => providers), null);
});

test("a subagent on its own model is budgeted for that model's window, not the chat's", async (t) => {
  const { PROVIDERS_PATH } = await import("../src/constants.js");
  const { saveProvider } = await import("../src/providers.js");
  t.after(() => rmSync(PROVIDERS_PATH, { force: true }));
  saveProvider({ name: "Chat", apiUrl: "https://fixture.invalid/v1", apiKey: "fixture-not-a-secret", toolMode: "native", model: "fixture", contextTokens: "200000" });
  saveProvider({ name: "Small", apiUrl: "https://small.invalid/v1", apiKey: "small-fixture", toolMode: "native", model: "small-model", contextTokens: "65536" });
  saveSubagentSettings({ enabled: true, profiles: { worker: { model: "small-model" } } });
  const budgets = [];
  const { api } = router({
    root: delegating(["delegate_task", { agent: "worker", task: "Summarize" }]),
    child: () => report({ summary: "Summarized." }),
  });
  const recording = async (messages, onText, signal, options) => {
    budgets.push([subagentOf(messages)?.name ?? "chat", options.tuning.contextBudget?.source, options.tuning.contextBudget?.tokens]);
    return api(messages, onText, signal, options);
  };
  const ui = mockUi();
  const agent = createAgent(ui, { executeLlmCall: recording, loadCustomTools: async () => [], contextWindows: { known: () => null, refresh: async () => false } });
  await agent.start();
  await agent.submit("Delegate a summary");
  assert.deepEqual(budgets[0], ["chat", "model", 200_000]);
  assert.deepEqual(budgets.find(([who]) => who === "worker"), ["worker", "model", 65_536]);
});

// ---------------------------------------------------------------- desktop --

test("desktop events nest a subagent's steps under its delegation without touching the status line", async () => {
  const { createDesktopUI } = await import("../src/desktop/ui.js");
  const events = [];
  const ui = createDesktopUI((event) => events.push(event));
  const delegation = { name: "delegate_task", args: { agent: "worker", task: "Tidy the folder" } };
  const inner = { name: "read_file", args: { path: "a.txt" } };
  ui.toolStarted(delegation);
  const states = events.filter((event) => event.type === "state").length;
  ui.toolStarted(inner, { parent: delegation, agent: "worker" });
  ui.toolFinished(inner, { content: "x" }, { parent: delegation, agent: "worker" });
  ui.toolFinished(delegation, { action: "agent_report", status: "stopped", summary: "Ran out of replies.\nMore" });
  const starts = events.filter((event) => event.type === "step-start");
  assert.equal(starts[0].label, "Subagent worker · Tidy the folder");
  assert.equal(starts[1].parent, starts[0].id);
  assert.equal(starts[1].agent, "worker");
  assert.equal(events.filter((event) => event.type === "state").length, states, "a nested step leaves the status line alone");
  const finish = events.filter((event) => event.type === "step-finish").at(-1);
  assert.equal(finish.ok, false);
  assert.equal(finish.summary, "stopped · Ran out of replies.");
});

test("the renderer counts a subagent's steps in its own row and shows who asked for approval", async () => {
  const { childSteps } = await import("../src/desktop/renderer/turns.js");
  const { foldSummary, liveLabel, approvalView, applyChatEvent, createChat } = await import("../src/desktop/renderer/chat-store.js");
  let chat = createChat("chat-000000000001");
  chat = applyChatEvent(chat, { type: "run-start", seq: 1 }, 1000);
  for (const [seq, event] of [
    [2, { type: "step-start", id: 10, label: "Subagent researcher · alpha" }],
    [3, { type: "step-start", id: 11, label: "Subagent researcher · beta" }],
    [4, { type: "step-start", id: 12, label: "Reading · a.txt", parent: 10, agent: "researcher" }],
  ]) chat = applyChatEvent(chat, { ...event, seq }, 1000 + seq);
  const steps = chat.entries.filter((entry) => entry.role === "STEP");
  assert.equal(steps[2].parent, "step-10");
  assert.deepEqual(childSteps(steps).get("step-10").map((entry) => entry.id), ["step-12"]);
  assert.equal(liveLabel(steps, "Tool: delegate_task"), "2 subagents working");
  chat = applyChatEvent(chat, { type: "step-finish", seq: 5, id: 12, ok: true, summary: "1 line" }, 1100);
  const finished = chat.entries.filter((entry) => entry.role === "STEP");
  assert.match(foldSummary(finished, { startedAt: 1000, finishedAt: 2000 }).text, /^2 steps/);
  const view = approvalView({ kind: "confirm", tool: "edit_file", agent: "worker", label: "Requested by the worker subagent\nedit_file\nnotes.md" });
  assert.equal(view.agent, "worker");
  assert.doesNotMatch(view.details, /Requested by/);
});

test("a document saved by web_fetch is citable by its URL once it was extracted", () => {
  const downloads = new Map();
  const fetch = { name: "web_fetch", args: { url: "https://example.test/report.pdf" } };
  const saved = join(workspace, "report.pdf");
  assert.deepEqual(readSources(fetch, { saved_path: saved, bytes: 10 }, downloads), [], "saving is not reading");
  const extracted = readSources({ name: "extract_document", args: { path: saved } }, { text: "Revenue 4%" }, downloads);
  assert.ok(extracted.includes("https://example.test/report.pdf"));
  assert.ok(extracted.includes(saved));
  assert.ok(!readSources({ name: "extract_document", args: { path: join(workspace, "other.pdf") } }, { text: "x" }, downloads)
    .includes("https://example.test/report.pdf"));
});

test("a subagent's last reply is steered to submit_report, so its findings survive the reply budget", async () => {
  for (let index = 1; index <= 3; index++) writeFileSync(join(workspace, `budget${index}.txt`), "notes");
  writeProfile("budgeted", "---\ndescription: Reads\ntools: read_file\nmax_rounds: 2\n---\nKeep reading.\n");
  let offset = 0;
  const { api, sent } = router({
    root: delegating(["delegate_task", { agent: "budgeted", task: "Read" }]),
    child: (sub, messages, _signal, options) => options?.toolChoice?.function?.name === "submit_report"
      ? report({ summary: "Read two of three files." })
      : callsWith(["read_file", { path: `budget${++offset}.txt` }]),
  });
  const { agent } = await agentWith(api);
  await agent.submit("Read");
  const [result] = reports(agent);
  assert.equal(result.status, "complete");
  assert.match(result.summary, /two of three/);
  assert.ok(sent.some((entry) => entry.sub && /This is your last reply/.test(JSON.stringify(entry.messages))));
  agent.quit();
});

test("a subagent over its context budget shortens earlier results as valid tool results and still reports", async () => {
  writeFileSync(CONFIG_PATH, `${baseConfig}MAX_CONTEXT_CHARS=60000\nOLD_RESULT_CHARS=0\n`);
  // Five files, each within what a request carries of one result (#793).
  for (let index = 1; index <= 5; index++) writeFileSync(join(workspace, `big${index}.txt`), `${index}`.repeat(11_000));
  let reads = 0;
  const { api, sent } = router({
    root: delegating(["delegate_task", { agent: "researcher", task: "Read the big files" }]),
    child: () => (++reads <= 5 ? callsWith(["read_file", { path: `big${reads}.txt` }]) : report({ summary: "Read all five." })),
  });
  const { agent } = await agentWith(api);
  await agent.submit("Read the big files");
  const [result] = reports(agent);
  assert.equal(result.status, "complete");
  const last = sent.filter((entry) => entry.sub).at(-1).messages;
  const shortened = last.filter((message) => message.role === "tool" && message.content.includes("wingman_truncated"));
  assert.ok(shortened.length >= 1);
  for (const message of shortened) assert.doesNotThrow(() => JSON.parse(message.content));
  agent.quit();
});
