// Invitations run real frames of the engine against scripted replies, in a
// throwaway home. Never touch a live account, browser profile or provider.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { agentFixture, removeTree } from "./helpers/fixture-home.js";

agentFixture("bot-board");
const { CONFIG_DIR } = await import("../src/constants.js");
const { createAgent } = await import("../src/agent.js");
const { createDesktopUI } = await import("../src/desktop/ui.js");
const { invitedBots } = await import("../src/desktop/bots-data.js");
const { finishReply } = await import("../src/api.js");
const { createBot, writeNotebook, pendingChat } = await import("../src/bots.js");
const { workspaceDirectory, workspaceConversation } = await import("../src/workspace.js");

beforeEach(() => {
  process.env.TOOL_MODE = "native";
  removeTree(CONFIG_DIR);
});

const answer = content => finishReply({ role: "assistant", content }, "stop");
const calls = (...tools) => finishReply({ role: "assistant", content: null, tool_calls: tools.map(([name, args], index) => ({
  id: "call-" + name + index, type: "function", function: { name, arguments: JSON.stringify(args) },
})) }, "tool_calls");
const make = name => createBot({ name, mission: name + " own mission" });

async function setup(t, respond, { approval, ...dependencies } = {}) {
  const requests = [], events = [];
  const ui = createDesktopUI(event => events.push(event));
  ui.confirmTool = approval ?? (async () => false);
  const agent = createAgent(ui, { processHooks: false, loadCustomTools: async () => [], ...dependencies,
    executeLlmCall: async (messages, _stream, signal, options) => {
      const text = JSON.stringify(messages);
      const bot = /ORION BOT BOARD\\nYou are @(\w+)/.exec(text)?.[1] ?? null;
      const request = { bot, messages, text, signal, tools: options.tools?.map(tool => tool.function.name),
        cwd: workspaceDirectory(), conversation: workspaceConversation() };
      requests.push(request);
      return respond(request, requests.length);
    } });
  await agent.start();
  t.after(() => agent.quit());
  return { agent, requests, events };
}

test("a specialist invites two bots, one asks the other a question, and the lead gets their shared posts", async t => {
  const lead = make("Writing"), inbox = make("Inbox"), research = make("Research");
  for (const bot of [lead, inbox, research]) writeNotebook(bot.id, bot.name + " private note");
  const { agent, requests, events } = await setup(t, (_request, index) => answer([
    "Previous private reply", "Deadline is Tuesday.", "@Inbox can you check the time?", "It is noon.",
    "A combined answer.", "Ordinary reply.",
  ][index - 1] ?? "Unexpected call"));
  agent.featureAction("bindBotChat", lead.id);
  await agent.submit("Only the lead should see this.");
  const text = "Draft a response with @Inbox and @Research.";
  const board = invitedBots(text, lead.id, [inbox.id, research.id]);
  await agent.submit(text, { board });
  assert.deepEqual(requests.map(r => r.bot), [null, "Inbox", "Research", "Inbox", null], JSON.stringify(events.slice(-5)));
  const [, first, second, third, last] = requests;
  assert.match(first.text, /Inbox private note/);
  assert.match(first.text, /Inbox own mission/);
  assert.match(first.text, /Draft a response/);
  assert.doesNotMatch(first.text, /Research private note/);
  assert.match(second.text, /Research private note/);
  assert.match(second.text, /Deadline is Tuesday/);
  assert.doesNotMatch(second.text, /Inbox private note/);
  assert.match(third.text, /check the time/);
  for (const req of [first, second, third]) {
    assert.doesNotMatch(req.text, /Writing private note|Writing own mission|Only the lead should see|Previous private reply/);
    assert.equal(req.conversation, null);
    assert.ok(req.tools.every(name => ["web_search", "web_fetch", "graph_status", "graph_request", "submit_report"].includes(name)));
  }
  assert.equal(first.cwd, board.members[0].directory);
  assert.equal(second.cwd, board.members[1].directory);
  assert.match(last.text, /It is noon/);
  assert.match(last.text, /Deadline is Tuesday/);
  assert.match(last.text, /Writing private note/);
  assert.doesNotMatch(last.text, /Inbox private note|Research private note/);
  assert.equal(agent.conversation.at(-1).content, "A combined answer.");
  assert.equal(pendingChat(inbox.id).length, 0);
  assert.equal(pendingChat(research.id).length, 0);
  assert.doesNotMatch(JSON.stringify(agent.conversation), /It is noon|Inbox private note|Research private note/);
  assert.equal(events.filter(e => e.type === "step-start").length, 3);
  await agent.submit("Another question.");
  assert.doesNotMatch(requests.at(-1).text, /It is noon|Deadline is Tuesday|BOT BOARD/);
  assert.equal(requests.at(-1).tools.includes("ask_bot"), false);
});

test("the lead can ask for one follow-up and cannot expand the board or loop", async t => {
  const inbox = make("Inbox");
  make("Secret");
  const { agent, requests } = await setup(t, (_request, index) => [
    answer("There was one change."),
    calls(["ask_bot", { bot: "@Secret", question: "Join?" }]),
    calls(["ask_bot", { bot: "@Inbox", question: "Which date?" }], ["ask_bot", { bot: "@Inbox", question: "Again?" }]),
    answer("Friday."),
    answer("The deadline moved to Friday."),
  ][index - 1] ?? answer("Unexpected"));
  const text = "Check with @Inbox";
  await agent.submit(text, { board: invitedBots(text, null, [inbox.id]) });
  assert.deepEqual(requests.map(r => r.bot), ["Inbox", null, null, "Inbox", null]);
  assert.ok(requests[1].tools.includes("ask_bot"));
  const refused = JSON.parse(requests[2].messages.find(message => message.role === "tool").content);
  assert.equal(refused.not_executed, true);
  assert.match(refused.error, /ask_bot arguments.bot/);
  assert.match(requests[3].text, /Which date/);
  assert.doesNotMatch(requests[3].text, /@Secret|Again/);
  assert.match(requests[4].text, /Friday/);
  assert.match(requests[4].text, /Only invited bots/);
});

for (const mode of ["native", "bridge"]) {
  test("a corrected follow-up keeps the invited bot’s work under the call that ran in " + mode, async t => {
    process.env.TOOL_MODE = mode;
    const ask = (name, args) => mode === "native" ? calls([name, args]) : answer(`orion: ${name}(${JSON.stringify(args)})`);
    const inbox = make("Inbox");
    const { agent, requests, events } = await setup(t, (_request, index) => [
      answer("I will check."),
      ask("ask_bot", { bot: "@Inbox", question: " " }),
      ask("ask_bot", { bot: "@Inbox", question: "Are you signed in?" }),
      ask("graph_status", {}),
      answer("No account is connected."),
      answer("The inbox is offline."),
    ][index - 1] ?? answer("Unexpected"));
    const text = "Check with @Inbox";
    await agent.submit(text, { board: invitedBots(text, null, [inbox.id]) });
    assert.deepEqual(requests.map(r => r.bot), ["Inbox", null, null, "Inbox", "Inbox", null]);
    const steps = events.filter(event => event.type === "step-start");
    const followUps = steps.filter(step => step.label.startsWith("Follow-up"));
    assert.equal(followUps.length, 2);
    const check = steps.find(step => step.agent);
    assert.equal(check?.parent, followUps[1].id, JSON.stringify(steps));
    assert.equal(followUps[1].speaker, inbox.id);
  });
}

test("a bot can ask Orion while its private history, files and queued browser hand-back stay with it", async t => {
  const writer = make("Writing");
  const { agent, requests } = await setup(t, request => answer(request.bot ? "Check the deadline." : "Got it."));
  agent.featureAction("bindBotChat", writer.id);
  const text = "Get @Orion to review this";
  await agent.submit("Private hand-back for Writing mentioning @Secret.\n" + text,
    { board: invitedBots(text, writer.id, ["main"]), plainText: true });
  assert.deepEqual(requests.map(request => request.bot), ["Orion", null]);
  assert.doesNotMatch(requests[0].text, /Private hand-back|@Secret/);
  assert.match(requests[1].text, /Private hand-back/);
  assert.equal(requests[1].cwd, process.cwd());
});

test("Stop cancels a collaborator without starting the next one or the lead", { timeout: 10000 }, async t => {
  const first = make("Inbox"), next = make("Research");
  const started = Promise.withResolvers();
  const { agent, requests, events } = await setup(t, ({ signal }) => {
    started.resolve();
    return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  });
  const text = "Ask @Inbox and @Research";
  const work = agent.submit(text, { board: invitedBots(text, null, [first.id, next.id]) });
  await started.promise;
  agent.cancel();
  await work;
  assert.deepEqual(requests.map(request => request.bot), ["Inbox"]);
  assert.ok(requests[0].signal.aborted);
  assert.equal(agent.busy, false);
  assert.equal(events.filter(e => e.type === "step-start").length, events.filter(e => e.type === "step-finish").length);
});

test("a correction retires outstanding invitations and discards the outdated post", { timeout: 10000 }, async t => {
  const first = make("Inbox"), next = make("Research");
  const started = Promise.withResolvers(), finish = Promise.withResolvers();
  const { agent, requests } = await setup(t, ({ bot }) => {
    if (bot) { started.resolve(); return finish.promise; }
    return answer("I will use the new direction.");
  });
  const text = "Ask @Inbox and @Research";
  const work = agent.submit(text, { board: invitedBots(text, null, [first.id, next.id]) });
  await started.promise;
  await agent.submit("/update Reconsider, use the newer instructions.");
  finish.resolve(answer("Stale response 7723"));
  await work;
  assert.deepEqual(requests.map(request => request.bot), ["Inbox", null]);
  assert.match(requests[1].text, /newer instructions/);
  assert.doesNotMatch(requests[1].text, /Stale response 7723/);
  assert.equal(requests[1].tools.includes("ask_bot"), false);
});

test("a failed collaborator shares no raw error, and an uninvited mention cannot add a bot", async t => {
  const first = make("Inbox"), next = make("Research");
  make("Secret");
  const { agent, requests } = await setup(t, ({ bot }) => {
    if (bot === "Inbox") throw new Error("Raw provider details must stay out");
    return answer(bot ? "@Secret please look at this" : "Inbox could not finish.");
  });
  const text = "Ask @Inbox and @Research";
  await agent.submit(text, { board: invitedBots(text, null, [first.id, next.id]) });
  assert.deepEqual(requests.map(request => request.bot), ["Inbox", "Research", null]);
  for (const req of requests.slice(1)) {
    assert.match(req.text, /could not finish/);
    assert.doesNotMatch(req.text, /Raw provider details must stay out/);
  }
});

test("an invited bot cannot write mail or bring in another agent, even in auto mode", async t => {
  const inbox = make("Inbox");
  let approvals = 0;
  const { agent, requests } = await setup(t, (_request, index) => [
    calls(["graph_request", { path: "/me/messages", method: "POST", body: { subject: "Draft" } }]),
    calls(["delegate_task", { task: "Delegate once more" }]),
    answer("I could not save a draft."),
    answer("I will handle the draft."),
  ][index - 1] ?? answer("Unexpected"), { approval: async () => { approvals++; return false; } });
  assert.equal(agent.setApprovalMode("auto"), "");
  const text = "Ask @Inbox for a draft.";
  await agent.submit(text, { board: invitedBots(text, null, [inbox.id]) });
  assert.deepEqual(requests.map(request => request.bot), ["Inbox", "Inbox", "Inbox", null]);
  assert.ok(requests[0].tools.includes("graph_request"));
  for (const req of requests.slice(1, 3)) {
    const refused = JSON.parse(req.messages.filter(message => message.role === "tool").at(-1).content);
    assert.equal(refused.not_executed, true);
  }
  assert.equal(approvals, 0);
});

for (const restricted of ["disabledTools", "requireApproval"]) {
  test("managed " + restricted + " for delegation applies to invitations too", async t => {
    const inbox = make("Inbox");
    let approvals = 0;
    const { agent, requests } = await setup(t, () => answer("No bot answered."), {
      machinePolicy: { managed: true, disabledTools: [], requireApproval: [], [restricted]: ["delegate_task"] },
      approval: async () => { approvals++; return false; },
    });
    const text = "Ask @Inbox";
    await agent.submit(text, { board: invitedBots(text, null, [inbox.id]) });
    assert.deepEqual(requests.map(request => request.bot), [null]);
    assert.match(requests[0].text, /No invitations were sent/);
    assert.equal(requests[0].tools.includes("ask_bot"), false);
    assert.equal(approvals, restricted === "requireApproval" ? 1 : 0);
  });
}
