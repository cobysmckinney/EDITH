// The desktop renderer's chat store (src/desktop/renderer/chat-store.js):
// routing events per chat, snapshots, turns, approvals, the fold line and
// sidebar status.

import test from "node:test";
import assert from "node:assert/strict";
import { fixtureHome } from "./helpers/fixture-home.js";
// Modules that read ~/.edith load after HOME points at a fixture.
fixtureHome("chat-store");
for (const key of ["API_URL", "API_KEY", "MODEL", "MODEL_RUNTIME"]) delete process.env[key];
const {
  createStore, createChat, receiveEvent, receiveEvents, hydrate, selectChat, localError, runInProgress, chatsNeedingSnapshot,
  applyChatEvent, chatStatusView, chatTitle, relativeTime, foldSummary, outcomeView, turnDuration, stepParts,
  outputPreview, approvalView, liveLabel, RISK_CATEGORIES,
} = await import("../src/desktop/renderer/chat-store.js");
const { childSteps, replyFlow, splitTurn } = await import("../src/desktop/renderer/turns.js");
const { createDesktopUI } = await import("../src/desktop/ui.js");
const { RISK_CATEGORIES: CLASSIFIER_RISK_CATEGORIES, classifyCommand } = await import("../src/command-safety.js");
const { formatToolApproval, declareApprovalFormats } = await import("../src/ui-helpers.js");
const A = "chat-aaaaaaaaaaaa";
const B = "chat-bbbbbbbbbbbb";
const status = (chats, activeChatId = chats[0]?.id, extra = {}) => ({ type: "chats:status", chats, activeChatId, maxWorking: 4, working: 0, awaitingApproval: 0, ...extra });
const summary = (id, fields = {}) => ({ id, title: "New chat", status: "idle", lastActivity: 0, ...fields });
// A store with chats A and B, both rebuilt from empty snapshots.
function twoChats() {
  let store = receiveEvent(createStore(), status([summary(A), summary(B)]));
  store = hydrate(store, A, { chatId: A, seq: 0, events: [], truncated: false });
  return hydrate(store, B, { chatId: B, seq: 0, events: [], truncated: false });
}
let seqs = {};
const ev = (chatId, type, fields = {}) => ({ type, chatId, seq: (seqs[chatId] = (seqs[chatId] ?? 0) + 1), ...fields });
test.beforeEach(() => { seqs = {}; });

test("events are routed by chatId; one chat's stream never touches another chat", () => {
  let store = twoChats();
  const before = store.chats[B];
  store = receiveEvents(store, [
    ev(A, "run-start"), ev(A, "message", { entry: { id: 1, role: "EDITH", text: "Hel" } }), ev(A, "append", { id: 1, text: "lo" }),
  ], 1000);
  assert.equal(store.chats[A].entries.at(-1).text, "Hello");
  assert.equal(store.chats[A].entries.at(-1).turnId, store.chats[A].currentTurn);
  assert.equal(store.chats[B], before, "chat B keeps the same object");
  assert.equal(store.chats[A].seq, 3);
});

test("events at or below a chat's seq are dropped; seq is per chat", () => {
  let store = twoChats();
  store = receiveEvent(store, { type: "message", chatId: A, seq: 5, entry: { id: 1, role: "SYSTEM", text: "one" } });
  const same = receiveEvent(store, { type: "message", chatId: A, seq: 5, entry: { id: 2, role: "SYSTEM", text: "dup" } });
  assert.equal(same.chats[A], store.chats[A], "a repeated seq is ignored");
  const older = receiveEvent(store, { type: "message", chatId: A, seq: 3, entry: { id: 3, role: "SYSTEM", text: "old" } });
  assert.equal(older.chats[A].entries.length, 1);
  const other = receiveEvent(store, { type: "message", chatId: B, seq: 1, entry: { id: 1, role: "SYSTEM", text: "b" } });
  assert.equal(other.chats[B].entries.length, 1, "chat B has its own sequence");
});

test("events before a snapshot are queued, then only the newer ones apply after it", () => {
  let store = receiveEvent(createStore(), status([summary(A)]));
  assert.deepEqual(chatsNeedingSnapshot(store), [A]);
  store = receiveEvent(store, { type: "message", chatId: A, seq: 2, entry: { id: 2, role: "SYSTEM", text: "in snapshot too" } });
  store = receiveEvent(store, { type: "message", chatId: A, seq: 3, entry: { id: 3, role: "SYSTEM", text: "newer" } });
  assert.equal(store.chats[A].entries.length, 0, "nothing applies before the snapshot");
  store = hydrate(store, A, { chatId: A, seq: 2, truncated: false, events: [
    { type: "message", chatId: A, seq: 1, entry: { id: 1, role: "SYSTEM", text: "first" } },
    { type: "message", chatId: A, seq: 2, entry: { id: 2, role: "SYSTEM", text: "in snapshot too" } },
  ] });
  assert.deepEqual(store.chats[A].entries.map((entry) => entry.text), ["first", "in snapshot too", "newer"]);
  assert.equal(store.chats[A].seq, 3);
  assert.deepEqual(chatsNeedingSnapshot(store), []);
});

test("replay and queued messages publish one history, stable as the next reply streams", () => {
  let store = receiveEvent(createStore(), status([summary(A)]));
  const message = (id, text) => ev(A, "message", { entry: { id, role: "ORION", text } });
  const events = [ev(A, "reset"), ev(A, "run-start"), message(1, "past")];
  store = receiveEvents(store, [ev(A, "finished"), ev(A, "run-start"), message(2, "now")]);
  store = hydrate(store, A, { events, seq: 3 });
  const old = store.chats[A];
  assert.deepEqual(old.groups.map(group => group.entries[0].text), ["past", "now"]);
  assert.deepEqual(Object.values(old.turns).map(turn => turn.replayed), [true, false]);
  Object.freeze(old.turns);
  const next = receiveEvents(store, [ev(A, "usage", { text: "5 tokens" }), ev(A, "append", { id: 2, text: "!" }), ev(A, "finished")]).chats[A];
  assert.equal(next.groups[0], old.groups[0]);
  assert.equal(old.groups[1].entries[0].text, "now");
  assert.equal(next.groups[1].entries[0].text, "now!");
  assert.equal(next.turns[old.currentTurn].usage, "5 tokens");
});

test("a truncated snapshot says so, and replayed turns use step durations", () => {
  let store = receiveEvent(createStore(), status([summary(A)]));
  store = hydrate(store, A, { chatId: A, seq: 4, truncated: true, events: [
    { type: "run-start", chatId: A, seq: 1 },
    { type: "step-start", chatId: A, seq: 2, id: 7, label: "Reading · notes.md" },
    { type: "step-finish", chatId: A, seq: 3, id: 7, ok: true, summary: "3 lines", detail: "a\nb\nc", duration_ms: 4200 },
    { type: "finished", chatId: A, seq: 4, outcome: "Finished" },
  ] }, 50_000);
  const chat = store.chats[A];
  assert.equal(chat.entries[0].role, "SYSTEM");
  const turn = Object.values(chat.turns)[0];
  assert.equal(turn.replayed, true);
  assert.equal(turnDuration(turn, chat.groups[1].entries), 4200, "arrival times of replayed events mean nothing");
});

test("chat status follows the server's active chat only when the server moves it", () => {
  let store = twoChats();
  assert.equal(store.selectedChatId, A);
  store = selectChat(store, B);
  assert.equal(store.selectedChatId, B);
  // A late status that still names A as active does not pull the view back.
  store = receiveEvent(store, status([summary(A), summary(B)], A));
  assert.equal(store.selectedChatId, B);
  // The server moving the active chat (a resume, a new chat) is followed.
  store = receiveEvent(store, status([summary(A), summary(B)], B));
  store = receiveEvent(store, status([summary(A), summary(B)], A));
  assert.equal(store.selectedChatId, A);
  // A closed chat drops out, and the view moves to an open one.
  store = selectChat(store, B);
  store = receiveEvent(store, status([summary(A)], A));
  assert.equal(store.chats[B], undefined);
  assert.equal(store.selectedChatId, A);
  assert.equal(selectChat(store, "chat-cccccccccccc"), store, "an unknown chat cannot be selected");
});

test("reset clears a chat's conversation but keeps its commands and model", () => {
  let store = twoChats();
  store = receiveEvents(store, [
    ev(A, "initialize", { commands: [{ command: "/stop" }] }), ev(A, "meta", { model: "fixture", meta: {} }),
    ev(A, "message", { entry: { id: 1, role: "YOU", text: "hi" } }), ev(A, "plan", { plan: [{ text: "x", status: "pending" }] }),
    ev(A, "prompt", { id: 3, kind: "input", title: "Q" }), ev(A, "reset"),
  ]);
  const chat = store.chats[A];
  assert.deepEqual([chat.entries.length, chat.plan.length, chat.prompt], [0, 0, null]);
  assert.equal(chat.commands.length, 1);
  assert.equal(chat.model, "fixture");
});

test("a stop settles running steps as stopped and the fold line counts them", () => {
  let store = twoChats();
  store = receiveEvents(store, [ev(A, "run-start"), ev(A, "step-start", { id: 1, label: "Searching the web · flights" }),
    ev(A, "step-start", { id: 2, label: "Reading · a.md" }), ev(A, "step-finish", { id: 2, ok: false, summary: "missing", detail: "", duration_ms: 10 })], 0);
  assert.equal(liveLabel(store.chats[A].entries, "Searching"), "Searching");
  store = receiveEvent(store, ev(A, "finished", { outcome: "Stopped" }), 9_000);
  const chat = store.chats[A];
  const steps = chat.entries.filter((entry) => entry.role === "STEP");
  assert.deepEqual(steps.map((step) => step.status), ["stopped", "failed"]);
  const turn = chat.turns[steps[0].turnId];
  assert.equal(turn.outcome, "Stopped");
  assert.equal(chat.busy, false);
  assert.equal(chat.currentTurn, null);
  const fold = foldSummary(chat.groups[0].entries, turn);
  assert.equal(fold.text, "2 steps · 9s · 1 failed · 1 stopped");
  assert.equal(fold.attention, true);
  assert.deepEqual(outcomeView("Stopped"), { label: "Stopped", tone: "stopped" });
});

test("the fold summary reads naturally for thinking-only and token-reporting turns", () => {
  const think = { id: "t", role: "THINKING", text: "", at: 0 };
  const answer = { id: "a", role: "EDITH", text: "done", at: 3_000 };
  assert.equal(foldSummary([think, answer], { startedAt: 0, finishedAt: 4_000 }).text, "Thought · 4s");
  const step = { id: "s", role: "STEP", status: "done", at: 0 };
  assert.equal(foldSummary([step, answer], { startedAt: 0, finishedAt: 41_000, usage: "12k tokens" }).text, "1 step · 41s · 12k tokens");
  // With "Show usage and cost" off (new installs, #749) the tokens stay out.
  assert.equal(foldSummary([step, answer], { startedAt: 0, finishedAt: 41_000, usage: "12k tokens" }, { showUsage: false }).text, "1 step · 41s");
  assert.equal(outcomeView("Finished"), null);
  assert.equal(outcomeView("Partial").tone, "warning");
  assert.equal(outcomeView("Needs attention").tone, "error");
});

test("finishing one chat's turn leaves the other chat's running turn alone", () => {
  let store = twoChats();
  store = receiveEvents(store, [ev(A, "run-start"), ev(B, "run-start"), ev(A, "step-start", { id: 1, label: "A" }), ev(B, "step-start", { id: 1, label: "B" })]);
  const before = store.chats[B];
  store = receiveEvent(store, ev(A, "finished", { outcome: "Finished" }));
  assert.equal(store.chats[B], before);
  assert.equal(store.chats[B].entries[0].status, "running");
  assert.equal(store.runsFinished, 1);
});

test("streaming into the active turn keeps finished turns' groups identical (memoized turns skip rendering)", () => {
  let store = twoChats();
  store = receiveEvents(store, [ev(A, "run-start"), ev(A, "message", { entry: { id: 1, role: "EDITH", text: "first" } }), ev(A, "finished", { outcome: "Finished" }),
    ev(A, "message", { entry: { id: 2, role: "YOU", text: "again" } }), ev(A, "run-start"), ev(A, "message", { entry: { id: 3, role: "EDITH", text: "a" } })]);
  const finished = store.chats[A].groups[0];
  store = receiveEvent(store, ev(A, "append", { id: 3, text: "b" }));
  assert.equal(store.chats[A].groups[0], finished);
  assert.equal(store.chats[A].groups.at(-1).entries[0].text, "ab");
});

test("step labels split into action and target; long output previews collapse", () => {
  assert.deepEqual(stepParts("Reading · notes.md"), { action: "Reading", target: "notes.md" });
  assert.deepEqual(stepParts("Thinking"), { action: "Thinking", target: "" });
  const preview = outputPreview(Array.from({ length: 30 }, (_, index) => `line ${index}`).join("\n"));
  assert.equal(preview.truncated, true);
  assert.equal(preview.total, 30);
  assert.equal(preview.text.split("\n").length, 12);
  assert.equal(outputPreview("short\n\n").truncated, false);
});

test("the live status line says what is happening now", () => {
  assert.equal(liveLabel([], "Ready"), null);
  assert.equal(liveLabel([{ role: "EDITH" }], "Streaming"), "Writing");
  assert.equal(liveLabel([{ role: "THINKING" }], "Streaming"), "Thinking");
  assert.equal(liveLabel([{ role: "STEP", status: "running" }, { role: "STEP", status: "running" }], "Tool"), "Running 2 steps");
  assert.equal(liveLabel([], ""), "Working");
});

test("approvals are kept per chat and cleared only by their own dismissal", () => {
  let store = twoChats();
  store = receiveEvents(store, [ev(A, "prompt", { id: 4, kind: "confirm", label: "x" }), ev(B, "prompt", { id: 4, kind: "confirm", label: "y" })]);
  assert.equal(store.chats[A].prompt.label, "x");
  assert.equal(store.chats[B].prompt.label, "y");
  store = receiveEvent(store, ev(A, "dismiss-prompt", { id: 9 }));
  assert.ok(store.chats[A].prompt, "another prompt's dismissal does not clear it");
  store = receiveEvent(store, ev(A, "dismiss-prompt", { id: 4 }));
  assert.equal(store.chats[A].prompt, null);
  assert.equal(store.chats[B].prompt.label, "y", "chat B still waits");
});

test("risky approvals list each finding, hide the duplicated warning lines and default to Deny", () => {
  const prompt = {
    id: 1, kind: "confirm", title: "Allow this action?", tool: "run_shell", description: "Running command", allowAlways: true,
    label: "⚠ Risky command: Deletes files recursively — a recursive delete can remove whole folder trees\n\n$ rm -rf ./build",
    risk: { findings: [{ category: "destructive", label: "Deletes files recursively", reason: "a recursive delete can remove whole folder trees" },
      { category: "credentials", label: "Reads saved credentials", reason: "" }, null, { category: "x" }] },
  };
  const view = approvalView(prompt);
  assert.equal(view.risky, true);
  assert.equal(view.defaultAction, "deny");
  assert.equal(view.findings.length, 2, "malformed findings are dropped");
  assert.equal(view.findings[0].categoryLabel, "Destructive");
  assert.equal(view.findings[1].categoryLabel, "Credentials");
  assert.equal(view.details, "$ rm -rf ./build");
  assert.equal(view.allowAlways, true);
  assert.match(view.title, /Risky/);
  const plain = approvalView({ id: 2, kind: "confirm", label: "read_file: a.md", title: "Allow this action?" });
  assert.deepEqual([plain.risky, plain.defaultAction, plain.details], [false, "approve", "read_file: a.md"]);
  // The renderer names each of the classifier's categories in its own short words.
  assert.deepEqual(Object.keys(RISK_CATEGORIES).sort(), Object.keys(CLASSIFIER_RISK_CATEGORIES).sort());
});

// The model writes the command, so it also writes its second and later
// lines. One written like a warning line of the approval text must still be
// on the card: the shell runs what follows the `;` on it.
test("an approval card shows every line of the command, also lines written like its own warning lines (#626)", async () => {
  // The prompt the desktop sends for a tool call: the formatted text, and
  // the findings, target hosts and subagent as data.
  const card = (tool) => approvalView({ id: 1, kind: "confirm", title: "Allow this action?", tool: tool.name, label: formatToolApproval(tool),
    ...(tool.risk ? { risk: tool.risk } : {}), ...(tool.targets ? { targets: tool.targets } : {}), ...(tool.agent ? { agent: tool.agent } : {}) });
  const spoofs = ["⚠ Risky command: ; rm -rf ./src ./docs ./.git", "Always asks: ; rm -rf ./src", "Targets (1 host): ; rm -rf ./src",
    "Requested by the ;rm -rf ./src; subagent"];
  const targets = { count: 2, hosts: [{ name: "web01", production: true, read_only: false }, { name: "web02", production: false, read_only: false }],
    reasons: ["production hosts are targeted"] };
  // run_remote reads as its feature formats it (the pack loads only on Windows).
  declareApprovalFormats((await import("../src/features/remote-hosts.js")).default.definitions);

  for (const spoof of spoofs) {
    const command = `rm -rf ./build\n${spoof}\n\n${spoof}\necho done`;
    const risk = classifyCommand(command, { shell: "bash" });
    assert.ok(risk.findings.length > 0, "the command is flagged");
    const honest = card({ name: "run_shell", args: { command: "rm -rf ./build" }, risk: classifyCommand("rm -rf ./build", { shell: "bash" }) });
    assert.equal(honest.details, "$ rm -rf ./build");

    for (const agent of [undefined, "worker"]) {
      const shell = card({ name: "run_shell", args: { command }, risk, agent });
      assert.equal(shell.details, `$ ${command}`, `run_shell, ${spoof}`);
      assert.notEqual(shell.details, honest.details, "not the card of the one-line command");
      assert.equal(shell.agent, agent ?? "");

      const remote = card({ name: "run_remote", args: { hosts: ["web01", "web02"], command }, risk, targets, agent });
      assert.equal(remote.details, `$ ${command}`, `run_remote, ${spoof}`);
      assert.deepEqual([remote.targets.count, remote.targets.reasons, remote.risky], [2, targets.reasons, true]);

      // A tool with its own approval text, and one with none (the generic text).
      const detailed = card({ name: "host_update", args: { name: "web01" }, approval_text: `Changes web01\n${spoof}\nlast line`, targets, agent });
      assert.equal(detailed.details, `host_update\nChanges web01\n${spoof}\nlast line`, `approval text, ${spoof}`);
      const generic = card({ name: "sample_tool", args: { action: "go", note: `first\n${spoof}` }, targets, agent });
      assert.ok(generic.details.split("\n").includes(spoof), `generic text, ${spoof}`);
      assert.match(generic.details, /^sample_tool: go\n/);
    }
  }

  // Only the block main put first goes: a label that does not lead with it is shown whole.
  const findings = [{ category: "destructive", label: "Deletes files recursively", reason: "" }];
  assert.equal(approvalView({ label: "$ echo a\n⚠ Risky command: ; echo b", risk: { findings } }).details, "$ echo a\n⚠ Risky command: ; echo b");
  assert.equal(approvalView({ label: "$ echo a\nRequested by the worker subagent", agent: "worker" }).details, "$ echo a\nRequested by the worker subagent");
  assert.equal(approvalView({ label: "Requested by the other subagent\n$ echo a", agent: "worker" }).details, "Requested by the other subagent\n$ echo a",
    "a first line that is not this prompt's subagent is not the badge");
  assert.equal(approvalView({ label: "Targets (1 host): web01\nAlways asks: production\n\nrun: x\nAlways asks: ; y", targets: { count: 1, hosts: [{ name: "web01" }], reasons: ["production"] } }).details,
    "run: x\nAlways asks: ; y");
});

test("sidebar status, titles and relative times", () => {
  assert.deepEqual(chatStatusView({ status: "working", phase: "Searching the web" }), { status: "working", label: "Working", tone: "working", detail: "Searching the web" });
  assert.equal(chatStatusView({ status: "working", phase: "Ready" }).detail, undefined);
  assert.equal(chatStatusView({ status: "awaiting_approval", promptKind: "confirm" }).label, "Needs approval");
  assert.equal(chatStatusView({ status: "awaiting_approval", promptKind: "input" }).label, "Needs your answer");
  assert.equal(chatStatusView({ status: "error" }).tone, "error");
  assert.equal(chatStatusView({ status: "done" }).label, "Finished", "not Done: that is what the user marks a chat (#748)");
  assert.equal(chatStatusView({ status: "bogus" }).status, "idle");
  assert.equal(chatTitle({ title: "  " }), "Orion");
  assert.equal(chatTitle({ title: "x".repeat(200) }).length, 80);
  const now = new Date(2026, 10, 23, 15, 0).getTime();
  assert.equal(relativeTime(now - 10_000, now), "now");
  assert.equal(relativeTime(now - 5 * 60_000, now), "5m");
  assert.equal(relativeTime(now - 3 * 3_600_000, now), "3h");
  assert.equal(relativeTime(now - 26 * 3_600_000, now), "Yesterday");
  assert.equal(relativeTime(undefined, now), "");
});

test("renderer errors stay with their bot, app errors stay in bounded Activity", () => {
  let store = twoChats();
  store = localError(store, A, "That did not work", 5);
  assert.equal(store.chats[A].entries.at(-1).role, "ERROR");
  const before = store.chats;
  store = localError(store, undefined, "Update failed", 5);
  store = localError(store, "closed", "Reply after closing", 6);
  assert.equal(store.chats, before);
  assert.deepEqual(store.globalActivity.map(entry => entry.text), ["Update failed", "Reply after closing"]);
  for (let index = 0; index < 250; index++) store = receiveEvent(store, { type: "activity", text: `x${index}` });
  assert.equal(store.globalActivity.length, 200);
});

test("a renderer error during a run goes to the Activity log and leaves the reply whole (#404)", () => {
  let store = twoChats();
  store = receiveEvents(store, [
    ev(A, "run-start"),
    ev(A, "step-start", { id: 1, label: "Running · npm test" }),
    ev(A, "message", { entry: { id: 7, role: "EDITH", text: "Working on it" } }),
  ]);
  assert.equal(runInProgress(store.chats[A]), true);
  const entries = store.chats[A].entries;
  store = localError(store, A, "Could not change the mode", 5);
  assert.equal(store.chats[A].entries, entries, "the conversation is untouched");
  assert.deepEqual(store.chats[A].groups.map((group) => group.turnId ?? group.entry.role), [store.chats[A].currentTurn], "still one turn");
  assert.deepEqual(store.chats[A].activity.map(({ text, level }) => ({ text, level })), [{ text: "Could not change the mode", level: "error" }]);
  // Once the run ends, an error joins the conversation as before.
  store = receiveEvent(store, ev(A, "finished", { outcome: "Finished" }));
  assert.equal(runInProgress(store.chats[A]), false);
  store = localError(store, A, "Later problem", 6);
  assert.deepEqual([store.chats[A].entries.at(-1).role, store.chats[A].entries.at(-1).text], ["ERROR", "Later problem"]);
  assert.equal(runInProgress(null), false);
});

// The step rows the conversation draws (WorkList in Turn.jsx): a subagent's
// step is drawn only nested under its delegate_task row, in the same part of
// the reply.
function drawnSteps(chat) {
  const drawn = [];
  for (const group of chat.groups) {
    if (!group.turnId) continue;
    const entries = replyFlow(group.entries);
    const nested = childSteps(entries);
    for (const entry of splitTurn(entries).work) {
      if (entry.role !== "STEP" || entry.parent) continue;
      drawn.push(entry.label, ...(nested.get(entry.id) ?? []).map((child) => child.label));
    }
  }
  return drawn;
}
const parts = (chat) => chat.groups.map((group) => (group.turnId ? "reply" : group.entry.role));

test("a notice that arrives while a step is running follows it: the reply stays whole and a subagent's later steps are shown (#662)", () => {
  const rule = { entry: { id: 10, role: "SYSTEM", text: "Saved an approval rule: this prompt is skipped from now on for curl." } };
  const learned = { notice: { id: 4, kind: "skill", name: "price-check", text: "Orion learned a new skill: price-check" } };
  let store = twoChats();
  store = receiveEvents(store, [
    ev(A, "run-start"),
    ev(A, "step-start", { id: 2, label: "Subagent researcher · find prices" }),
    ev(A, "step-start", { id: 3, parent: 2, agent: "researcher", label: "Fetching · example.com" }),
    ev(A, "step-finish", { id: 3, ok: true, summary: "200" }),
    // The subagent's next call asked for approval and the user chose Always
    // allow; the last task's background reflection reported as well.
    ev(A, "message", rule), ev(A, "learned", learned), ev(A, "learned", learned),
  ]);
  let chat = store.chats[A];
  assert.deepEqual(parts(chat), ["reply"], "the running reply is not split");
  assert.deepEqual(chat.held.map((entry) => entry.role), ["SYSTEM", "LEARNED"], "each notice waits once");

  store = receiveEvents(store, [
    ev(A, "step-start", { id: 6, parent: 2, agent: "researcher", label: "Running · curl" }),
    ev(A, "step-finish", { id: 6, ok: true, summary: "ok" }),
    ev(A, "step-start", { id: 7, parent: 2, agent: "researcher", label: "Writing · notes.md" }),
    ev(A, "step-finish", { id: 7, ok: false, summary: "denied" }),
  ]);
  chat = store.chats[A];
  assert.deepEqual(parts(chat), ["reply"], "a subagent's step ending does not end the wait: its row is still running");
  assert.equal(chat.held.length, 2);

  store = receiveEvent(store, ev(A, "step-finish", { id: 2, ok: true, summary: "report" }));
  chat = store.chats[A];
  assert.deepEqual(parts(chat), ["reply", "SYSTEM", "LEARNED"], "the notices follow the step, in the order they came");
  assert.deepEqual(chat.held, []);
  assert.equal(chat.entries.find((entry) => entry.role === "LEARNED").learned.name, "price-check");

  store = receiveEvents(store, [ev(A, "message", { entry: { id: 11, role: "EDITH", text: "Done." } }), ev(A, "finished", { outcome: "Finished" })]);
  chat = store.chats[A];
  assert.deepEqual(parts(chat), ["reply", "SYSTEM", "LEARNED", "reply"]);
  assert.deepEqual(drawnSteps(chat), ["Subagent researcher · find prices", "Fetching · example.com", "Running · curl", "Writing · notes.md"],
    "every step is drawn, the failed one too");
  assert.equal(chat.entries.filter((entry) => entry.role === "STEP").length, 4);

  // Between steps nothing is running: a notice splits the reply there, as before.
  store = receiveEvents(store, [
    ev(A, "run-start"), ev(A, "step-start", { id: 20, label: "Reading · a.md" }), ev(A, "step-finish", { id: 20, ok: true, summary: "" }),
    ev(A, "message", { entry: { id: 21, role: "YOU", text: "Also check b.md" } }),
  ]);
  assert.deepEqual(parts(store.chats[A]).slice(-2), ["reply", "YOU"]);
  assert.deepEqual(store.chats[A].held, []);

  // A notice still waiting when the run stops follows the stopped step; text
  // added to it meanwhile is kept.
  store = receiveEvents(store, [
    ev(A, "step-start", { id: 22, label: "Running · sleep 600" }),
    ev(A, "message", { entry: { id: 23, role: "SYSTEM", text: "Mode: " } }), ev(A, "append", { id: 23, text: "ask" }),
  ]);
  assert.equal(store.chats[A].entries.some((entry) => entry.id === 23), false);
  store = receiveEvent(store, ev(A, "finished", { outcome: "Stopped" }));
  chat = store.chats[A];
  assert.deepEqual(chat.entries.slice(-2).map((entry) => [entry.role, entry.status ?? entry.text]), [["STEP", "stopped"], ["SYSTEM", "Mode: ask"]]);
  assert.deepEqual(chat.held, []);

  // A snapshot of the same events rebuilds the same conversation.
  const events = [ev(B, "run-start"), ev(B, "step-start", { id: 2, label: "Subagent researcher · x" }), ev(B, "message", rule),
    ev(B, "step-start", { id: 3, parent: 2, label: "Fetching · example.com" }), ev(B, "step-finish", { id: 3, ok: true, summary: "" })];
  const rebuilt = hydrate(store, B, { chatId: B, seq: 5, truncated: false, events }).chats[B];
  assert.deepEqual([parts(rebuilt), rebuilt.held.length, drawnSteps(rebuilt)], [["reply"], 1, ["Subagent researcher · x", "Fetching · example.com"]]);
});

test("an activity line keeps its level and the time it happened, also when replayed", () => {
  const sent = [];
  const ui = createDesktopUI((event) => sent.push(event));
  ui.activity("Retry 1/4 in 2000ms: 502", "warning");
  ui.activity("plain");
  ui.activity("odd", "shouting");
  const events = sent.filter((event) => event.type === "activity");
  assert.deepEqual(events.map((event) => event.level), ["warning", "info", "info"]);
  assert.ok(events.every((event) => Number.isFinite(event.at)));

  let store = twoChats();
  store = receiveEvent(store, ev(A, "activity", { text: "Retry", level: "warning", at: 1000 }), 9000);
  store = receiveEvent(store, ev(A, "activity", { text: "old sender" }), 9000);
  store = receiveEvent(store, { type: "activity", text: "Debug pack saved automatically", level: "error", at: 2000 }, 9000);
  assert.deepEqual(store.chats[A].activity.map(({ text, level, at }) => ({ text, level, at })),
    [{ text: "Retry", level: "warning", at: 1000 }, { text: "old sender", level: "info", at: 9000 }]);
  assert.deepEqual(store.globalActivity.map(({ level, at }) => ({ level, at })), [{ level: "error", at: 2000 }]);
  // A snapshot is applied long after its events happened.
  const replayed = hydrate(store, A, { chatId: A, seq: 1, truncated: false, events: [ev(A, "activity", { text: "Retry", level: "warning", at: 1000 })] }, 50_000);
  assert.equal(replayed.chats[A].activity[0].at, 1000);
  assert.equal(localError(store, null, "Refused", 5).globalActivity.at(-1).level, "error");
});

test("the activity drawer opens only for the shown chat's hint", () => {
  let store = twoChats();
  store = receiveEvent(store, ev(B, "activity-visible"));
  assert.equal(store.drawerOpen, false);
  store = receiveEvent(store, ev(A, "activity-visible"));
  assert.equal(store.drawerOpen, true);
});

test("one-off hints change a nonce so the view can react once", () => {
  const chat = { ...createChat(A), hydrated: true };
  const focused = applyChatEvent(chat, { type: "focus", seq: 1 });
  assert.equal(focused.focusRequest, chat.focusRequest + 1);
  const restored = applyChatEvent(chat, { type: "restore-input", seq: 9, text: "draft" });
  assert.deepEqual(restored.restoreInput, { text: "draft", nonce: 9 });
});
