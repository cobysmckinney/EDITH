// mark_done (#748): the model's signal that the chat's work is finished.
// Who is offered it, how a final reply carrying it ends the turn in the same
// round, and when the request reports it (src/agent/mark-done.js).
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { agentFixture } from "./helpers/fixture-home.js";
import { recordingUi } from "./helpers/agent-ui.js";

agentFixture("mark-done");
const { CONFIG_PATH, CONFIG_DIR } = await import("../src/constants.js");
const { createAgent } = await import("../src/agent.js");
const { finishReply } = await import("../src/api.js");
const { final } = await import("./helpers/model-replies.js");
const { TOOL_DEFINITIONS } = await import("../src/tool-definitions.js");
const { subagentDefinitions } = await import("../src/agent/subagents.js");
const { BUILT_IN_SUBAGENTS } = await import("../src/subagents/profiles.js");
const { MARK_DONE_NAME, MARK_DONE_DEFINITION, endsTurnWithDone, withoutDoneCalls, markDoneOffered } = await import("../src/agent/mark-done.js");
const { createDesktopUI } = await import("../src/desktop/ui.js");
mkdirSync(CONFIG_DIR);

const baseConfig = "API_URL=https://fixture.invalid/v1\nAPI_KEY=fixture-not-a-secret\nMODEL=fixture\nTOOL_MODE=native\nRECOVERY_ENABLED=0\n";
beforeEach(() => { writeFileSync(CONFIG_PATH, baseConfig); process.env.TOOL_MODE = "native"; });

function mockUi() {
  const ui = recordingUi({ also: ["setPlan"] });
  ui.confirmTool = async (tool) => { ui.events.push(["approval", tool.name]); return true; };
  ui.askUser = async () => "yes";
  ui.endRun = (outcome, extra = {}) => ui.events.push(["endRun", outcome, extra]);
  return ui;
}
let serial = 0;
const toolCall = (name, args = {}) => ({ id: `call-${++serial}`, type: "function", function: { name, arguments: JSON.stringify(args) } });
const calls = (text, ...list) => finishReply({ role: "assistant", content: text, tool_calls: list }, "tool_calls");
const doneReply = (text) => calls(text, toolCall(MARK_DONE_NAME));
const offered = { chatDone: { offered: () => true } };

// An agent whose model answers with `replies` in turn; `requests` keeps the
// tools each request offered.
async function agentWith(replies, { ui = mockUi(), deps = offered } = {}) {
  const requests = [];
  const agent = createAgent(ui, { loadCustomTools: async () => [], ...deps,
    executeLlmCall: async (messages, _onText, _signal, options = {}) => {
      requests.push((options.tools ?? []).map((tool) => tool.function?.name));
      const reply = replies[Math.min(requests.length - 1, replies.length - 1)];
      return typeof reply === "function" ? reply() : reply;
    } });
  await agent.start();
  return { agent, ui, requests };
}
const endRuns = (ui) => ui.events.filter((event) => event[0] === "endRun").map((event) => [event[1], event[2]]);

test("mark_done is a read-only core tool with one short sentence, kept out of subagents and task evidence", () => {
  const definition = TOOL_DEFINITIONS.find((item) => item.function.name === MARK_DONE_NAME);
  assert.equal(definition.effect, "read-only");
  assert.equal(definition.evidence, false);
  assert.equal(definition, TOOL_DEFINITIONS.find((item) => item.function.name === MARK_DONE_NAME));
  assert.match(MARK_DONE_DEFINITION.function.description, /^[^.]+;[^.]+\.$/, "one sentence");
  assert.match(MARK_DONE_DEFINITION.function.description, /never to end a conversation early/);
  for (const profile of BUILT_IN_SUBAGENTS) {
    assert(!subagentDefinitions(profile, TOOL_DEFINITIONS).definitions.some((item) => item.function?.name === MARK_DONE_NAME), profile.name);
  }
});

test("it is offered only to an attended chat whose host offers it", async () => {
  assert.equal(markDoneOffered({}, false), false, "the terminal: no host offer");
  assert.equal(markDoneOffered(offered, false), true);
  assert.equal(markDoneOffered(offered, true), false, "an unattended run");
  assert.equal(markDoneOffered({ chatDone: { offered: () => { throw new Error("gone"); } } }, false), false);

  const desktop = await agentWith([final("Hi.")]);
  await desktop.agent.submit("Hello");
  assert.ok(desktop.requests[0].includes(MARK_DONE_NAME));

  const terminal = await agentWith([final("Hi.")], { deps: {} });
  await terminal.agent.submit("Hello");
  assert.ok(!terminal.requests[0].includes(MARK_DONE_NAME));

  const unattended = await agentWith([final("Hi.")], { deps: { ...offered, headless: true } });
  await unattended.agent.submit("Hello");
  assert.ok(!unattended.requests[0].includes(MARK_DONE_NAME));

  // The host's answer is read every turn: a bot's chat or the setting off.
  let allowed = true;
  const switching = await agentWith([final("Hi.")], { deps: { chatDone: { offered: () => allowed } } });
  await switching.agent.submit("Hello");
  allowed = false;
  await switching.agent.submit("Hello again");
  assert.deepEqual(switching.requests.map((tools) => tools.includes(MARK_DONE_NAME)), [true, false]);
});

test("a final reply that marks the work done ends the turn in that round and reports done", async () => {
  const { agent, ui, requests } = await agentWith([doneReply("The file is renamed.")]);
  await agent.submit("Rename the file");
  assert.equal(requests.length, 1, "no extra model round for the signal");
  const last = agent.conversation.at(-1);
  assert.equal(last.role, "assistant");
  assert.equal(last.content, "The file is renamed.");
  assert.equal(last.tool_calls, undefined, "stored as an ordinary final reply");
  assert.ok(!agent.conversation.some((message) => message.role === "tool"));
  assert.deepEqual(endRuns(ui), [["Finished", { done: true }]]);
  // The next turn starts from a well-formed history.
  const next = await agentWith([doneReply("Done.")]);
  await next.agent.submit("One");
  await next.agent.submit("Two");
  assert.deepEqual(next.agent.conversation.map((message) => message.role), ["user", "assistant", "user", "assistant"]);
});

test("a reply without the signal reports nothing; a bare call or one beside other calls runs as a tool", async () => {
  const plain = await agentWith([final("Here it is.")]);
  await plain.agent.submit("Show me");
  assert.deepEqual(endRuns(plain.ui), [["Finished", {}]]);

  // No text with the call: it runs, and the model then writes its reply.
  const bare = await agentWith([calls(null, toolCall(MARK_DONE_NAME)), final("All set.")]);
  await bare.agent.submit("Do it");
  assert.equal(bare.requests.length, 2);
  assert.match(bare.agent.conversation.find((message) => message.role === "tool").content, /End with your final reply/);
  assert.deepEqual(endRuns(bare.ui), [["Finished", { done: true }]]);

  // Beside another call: both run.
  const mixed = await agentWith([calls("Checking, then done.", toolCall("update_plan", { items: [{ text: "Check", status: "done" }] }), toolCall(MARK_DONE_NAME)), final("Checked.")]);
  await mixed.agent.submit("Check it");
  assert.equal(mixed.requests.length, 2);
  assert.deepEqual(endRuns(mixed.ui), [["Finished", { done: true }]]);
});

test("the wrap-up on the last allowed reply may carry the signal: it is kept, not thrown away (#911)", async () => {
  writeFileSync(CONFIG_PATH, `${baseConfig}MAX_TOOL_ROUNDS=1\n`);
  const plan = () => calls(null, toolCall("update_plan", { items: [{ text: "Check", status: "done" }] }));
  const native = await agentWith([plan(), doneReply("Checked; nothing remains.")]);
  await native.agent.submit("Check it");
  assert.equal(native.requests.length, 2);
  assert.equal(native.agent.conversation.at(-1).content, "Checked; nothing remains.");
  assert.equal(native.agent.conversation.at(-1).tool_calls, undefined);
  assert.deepEqual(endRuns(native.ui), [["Finished", { done: true }]]);

  // Another call on the last reply is still past the limit.
  const over = await agentWith([plan(), plan()]);
  await over.agent.submit("Check it");
  assert.deepEqual(endRuns(over.ui), [["Needs attention", {}]]);

  // Bridge mode has no tool_choice "none" to hold the model back.
  process.env.TOOL_MODE = "bridge";
  writeFileSync(CONFIG_PATH, `${baseConfig.replace("TOOL_MODE=native", "TOOL_MODE=bridge")}MAX_TOOL_ROUNDS=1\n`);
  const bridge = await agentWith([final('edith: update_plan({"items": [{"text": "Check", "status": "done"}]})'), final("Checked.\n\nedith: mark_done({})")]);
  await bridge.agent.submit("Check it");
  assert.equal(bridge.requests.length, 2);
  assert.equal(bridge.agent.conversation.at(-1).content, "Checked.");
  assert.deepEqual(endRuns(bridge.ui), [["Finished", { done: true }]]);
});

test("an update during the final mark_done yield reports the exhausted budget", async () => {
  writeFileSync(CONFIG_PATH, baseConfig + "MAX_TOOL_ROUNDS=1\n");
  const plan = calls(null, toolCall("update_plan", { items: [{ text: "Check", status: "done" }] }));
  const { agent, ui } = await agentWith([plan, () => {
    setImmediate(() => agent.submit("/update Check the other file too"));
    return doneReply("Checked.");
  }]);
  await agent.submit("Check it");
  assert.equal(agent.conversation.at(-1).content, "Check the other file too");
  assert.ok(ui.events.some(([event, kind, text]) => event === "message" && kind === "ERROR" && /tool-round budget is exhausted/.test(text)));
  assert.deepEqual(endRuns(ui), [["Needs attention", {}]]);
  agent.quit();
});

test("a saved update retires an earlier completion signal but permits a fresh one", async () => {
  writeFileSync(CONFIG_PATH, baseConfig + "MAX_TOOL_ROUNDS=2\n");
  for (const renewed of [false, true]) {
    const { agent, ui } = await agentWith([
      calls(null, toolCall("update_plan", { items: [{ text: "Check", status: "done" }] }), toolCall(MARK_DONE_NAME)),
      async () => {
        await agent.submit("/update Check the other file too");
        return final("Checked the first file.");
      },
      renewed ? doneReply("Both checked.") : final("I have not checked the other file."),
    ]);
    try {
      await agent.submit("Check the first file");
      assert.ok(agent.conversation.some(m => m.role === "user" && m.content === "Check the other file too"));
      assert.deepEqual(endRuns(ui), renewed ? [["Finished", { done: true }]] : [["Partial", {}]]);
    } finally { await agent.quit(); }
  }
});

test("waiting on the user after the signal drops it", async () => {
  const { agent, ui } = await agentWith([calls(null, toolCall(MARK_DONE_NAME)), calls(null, toolCall("ask_user", { question: "Anything else?" })), final("Ok.")]);
  await agent.submit("Do it");
  assert.deepEqual(endRuns(ui), [["Finished", {}]]);
});

test("a request that does not end as a success reports no signal", async () => {
  const { agent, ui } = await agentWith([calls(null, toolCall(MARK_DONE_NAME)), () => { throw new Error("The provider is down."); }]);
  await agent.submit("Do it");
  assert.deepEqual(endRuns(ui), [["Needs attention", {}]]);
});

test("bridge mode: a whole mark_done line ends the turn too; anything else runs as a tool", async () => {
  process.env.TOOL_MODE = "bridge";
  writeFileSync(CONFIG_PATH, baseConfig.replace("TOOL_MODE=native", "TOOL_MODE=bridge"));
  const { agent, ui, requests } = await agentWith([final("All done.\n\nedith: mark_done({})"), final("Again.")]);
  await agent.submit("Do it");
  assert.equal(requests.length, 1);
  assert.equal(agent.conversation.at(-1).content, "All done.");
  assert.deepEqual(endRuns(ui), [["Finished", { done: true }]]);

  // No prose of its own: the call runs and the model replies after it.
  const bare = await agentWith([final("edith: mark_done({})"), final("All done.")]);
  await bare.agent.submit("Do it");
  assert.equal(bare.requests.length, 2);
  assert.equal(bare.agent.conversation.at(-1).content, "All done.");
  assert.deepEqual(endRuns(bare.ui), [["Finished", { done: true }]]);
});

test("the helpers: which replies end the turn, and the stored reply without the call", () => {
  const done = { name: MARK_DONE_NAME };
  assert.equal(endsTurnWithDone([done], { text: "Finished." }, "native"), true);
  assert.equal(endsTurnWithDone([done], { text: "  " }, "native"), false);
  assert.equal(endsTurnWithDone([done], { text: "Finished." }, "bridge"), false);
  assert.equal(endsTurnWithDone([done, { name: "read_file" }], { text: "Finished." }, "native"), false);
  assert.equal(endsTurnWithDone([], { text: "Finished." }, "native"), false);
  const message = { role: "assistant", content: "Finished.", tool_calls: [toolCall(MARK_DONE_NAME)] };
  assert.deepEqual(withoutDoneCalls(message), { role: "assistant", content: "Finished." });
  const bridge = (text) => endsTurnWithDone([done], { text }, "bridge");
  assert.equal(bridge("Finished.\nedith: mark_done({})"), true);
  assert.equal(bridge("Finished.\n`edith: mark_done()`"), true);
  assert.equal(bridge("Finished.\n```\nedith: mark_done({})\n```"), true);
  assert.equal(bridge("edith: mark_done({})"), false, "no prose of its own");
  assert.equal(bridge("Finished.\nedith: mark_done({\"x\": 1})"), false, "not a whole, plain request");
  assert.equal(bridge("Finished.\nedith: mark_done({})\nedith: read_file({\"path\": \"a\"})"), false);
  assert.deepEqual(withoutDoneCalls({ role: "assistant", content: "Finished.\n```\nedith: mark_done({})\n```" }, "bridge"), { role: "assistant", content: "Finished." });
});

test("the desktop UI passes the signal on with the finished event", () => {
  const sent = [];
  const ui = createDesktopUI((event) => sent.push(event));
  ui.endRun("Finished", { done: true });
  ui.endRun("Finished");
  assert.deepEqual(sent.filter((event) => event.type === "finished").map(({ outcome, done }) => ({ outcome, done })),
    [{ outcome: "Finished", done: true }, { outcome: "Finished", done: undefined }]);
});
