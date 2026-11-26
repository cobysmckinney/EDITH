import test from "node:test";
import assert from "node:assert/strict";
// Modules that read ~/.edith load after HOME points at a fixture.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "edith-ui-rebuild-"));
process.env.HOME = home; process.env.USERPROFILE = home;
for (const key of ["API_URL", "API_KEY", "MODEL", "MODEL_RUNTIME"]) delete process.env[key];
test.after(() => rmSync(home, { recursive: true, force: true }));

const {
  createStore, createChat, receiveEvent, receiveEvents, hydrate, selectChat, localError, chatsNeedingSnapshot,
  applyChatEvent, chatStatusView, chatTitle, relativeTime, foldSummary, outcomeView, turnDuration, stepParts,
  outputPreview, approvalView, liveLabel, RISK_CATEGORIES,
} = await import("../src/desktop/renderer/chat-store.js");
const { logView, entryParts, contextSegments, cachedPercent, formatCost, clockLabel } = await import("../src/desktop/renderer/activity-view.js");
const { commandSuggestions } = await import("../src/desktop/renderer/composer-input.js");
const { createDesktopUI, riskFindings } = await import("../src/desktop/ui.js");
const { interactiveSetup } = await import("../src/agent/setup.js");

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

// --- Routing and ordering -------------------------------------------------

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

// --- Turns, steps and the folded summary -----------------------------------

function runTurn(store, chatId, events, start = 0) {
  return receiveEvents(store, events, start);
}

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

// --- Approvals ---------------------------------------------------------------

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
  assert.equal(Object.keys(RISK_CATEGORIES).length, 10);
});

test("the desktop UI forwards the risk findings, tool and description with a confirm prompt", async () => {
  const events = [];
  const ui = createDesktopUI((event) => events.push(structuredClone(event)));
  const risk = { findings: [{ category: "destructive", label: "Deletes files recursively", reason: "whole trees", extra: { nested: true } }] };
  const tool = { name: "run_shell", args: { command: "rm -rf ./build" }, risk };
  const approval = ui.confirmTool(tool, { allowAlways: true, risk });
  const prompt = events.at(-1);
  assert.equal(prompt.kind, "confirm");
  assert.equal(prompt.tool, "run_shell");
  assert.equal(prompt.description, "Running command");
  assert.deepEqual(prompt.risk, { findings: [{ category: "destructive", label: "Deletes files recursively", reason: "whole trees" }] });
  assert.match(prompt.label, /Risky command: Deletes files recursively/, "the label still leads with the warning");
  assert.equal(prompt.allowAlways, true);
  ui.answer(prompt.id, null);
  assert.equal(await approval, false);
  const safe = ui.confirmTool({ name: "read_file", args: { filename: "a.md" } });
  assert.equal(events.at(-1).risk, undefined);
  ui.close();
  assert.equal(await safe, false);
  assert.deepEqual(riskFindings({ findings: "nope" }), []);
  assert.equal(riskFindings({ findings: Array.from({ length: 50 }, () => ({ label: "x" })) }).length, 20);
});

// --- Sidebar view -----------------------------------------------------------

test("sidebar status, titles and relative times", () => {
  assert.deepEqual(chatStatusView({ status: "working", phase: "Searching the web" }), { status: "working", label: "Working", tone: "working", detail: "Searching the web" });
  assert.equal(chatStatusView({ status: "working", phase: "Ready" }).detail, undefined);
  assert.equal(chatStatusView({ status: "awaiting_approval", promptKind: "confirm" }).label, "Needs approval");
  assert.equal(chatStatusView({ status: "awaiting_approval", promptKind: "input" }).label, "Needs your answer");
  assert.equal(chatStatusView({ status: "error" }).tone, "error");
  assert.equal(chatStatusView({ status: "done" }).label, "Done");
  assert.equal(chatStatusView({ status: "bogus" }).status, "idle");
  assert.equal(chatTitle({ title: "  " }), "New chat");
  assert.equal(chatTitle({ title: "x".repeat(200) }).length, 80);
  const now = new Date(2026, 10, 23, 15, 0).getTime();
  assert.equal(relativeTime(now - 10_000, now), "now");
  assert.equal(relativeTime(now - 5 * 60_000, now), "5m");
  assert.equal(relativeTime(now - 3 * 3_600_000, now), "3h");
  assert.equal(relativeTime(now - 26 * 3_600_000, now), "Yesterday");
  assert.equal(relativeTime(undefined, now), "");
});

test("renderer errors land in the shown chat, global activity is capped", () => {
  let store = twoChats();
  store = localError(store, A, "That did not work", 5);
  assert.equal(store.chats[A].entries.at(-1).role, "ERROR");
  store = localError(store, null, "No chat yet", 5);
  assert.equal(store.globalActivity.at(-1).text, "No chat yet");
  for (let index = 0; index < 250; index++) store = receiveEvent(store, { type: "activity", text: `x${index}` });
  assert.equal(store.globalActivity.length, 200);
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

test("the activity log folds details away and counts problems, newest first", () => {
  const entries = [
    { id: 1, level: "detail", text: "Workspace\nC:\\work" }, { id: 2, level: "info", text: "Request #1 started" },
    { id: 3, level: "warning", text: "Retry 1/4" }, { id: 4, level: "error", text: "Request #1: failed" }, { id: 5, role: "THINKING", text: "hm" },
  ];
  const all = logView(entries);
  assert.deepEqual(all.lines.map((entry) => entry.id), [5, 4, 3, 2]);
  assert.deepEqual(all.details.map((entry) => entry.id), [1]);
  assert.equal(all.problems, 2);
  const problems = logView(entries, "problems");
  assert.deepEqual(problems.lines.map((entry) => entry.id), [4, 3]);
  assert.equal(problems.details.length, 1);
  assert.deepEqual(logView([]), { lines: [], details: [], problems: 0 });
  assert.deepEqual(entryParts("Workspace\nC:\\work\nmore"), { title: "Workspace", detail: "C:\\work\nmore" });
  assert.deepEqual(entryParts("one line"), { title: "one line", detail: "" });
});

test("the context meter's segments add up to the share of the budget in use", () => {
  const request = { percent: 40, parts: [{ id: "instructions", label: "Instructions and tools", chars: 100, tokens: 25 },
    { id: "conversation", label: "Conversation", chars: 300, tokens: 75 }, { id: "results", label: "Tool results", chars: 0, tokens: 0 }] };
  const segments = contextSegments(request);
  assert.deepEqual(segments.map((segment) => segment.width), [10, 30, 0]);
  assert.deepEqual(segments.map((segment) => segment.id), ["instructions", "conversation", "results"]);
  assert.deepEqual(contextSegments(null), []);
  assert.deepEqual(contextSegments({ percent: 250, parts: [{ id: "results", chars: 5, tokens: 1 }] }).map((segment) => segment.width), [100]);
  assert.equal(cachedPercent({ input: 200, cached: 50 }), 25);
  assert.equal(cachedPercent({ input: 0, cached: 0 }), null);
  assert.equal(formatCost(0.004), "$0.0040");
  assert.equal(formatCost(1.239), "$1.24");
  assert.equal(formatCost(0), "$0.00");
});

test("a log time shows the date only for another day", () => {
  const now = new Date(2026, 10, 25, 15, 0).getTime();
  const sameDay = clockLabel(new Date(2026, 10, 25, 9, 5).getTime(), now);
  const otherDay = clockLabel(new Date(2026, 10, 24, 9, 5).getTime(), now);
  assert.match(sameDay, /9[:.]05/);
  assert.ok(otherDay.endsWith(sameDay) && otherDay.length > sameDay.length);
  assert.equal(clockLabel(undefined, now), "");
});

test("the activity drawer opens only for the shown chat's hint", () => {
  let store = twoChats();
  store = receiveEvent(store, ev(B, "activity-visible", { visible: true }));
  assert.equal(store.drawerOpen, false);
  store = receiveEvent(store, ev(A, "activity-visible", { visible: true }));
  assert.equal(store.drawerOpen, true);
});

test("one-off hints change a nonce so the view can react once", () => {
  const chat = { ...createChat(A), hydrated: true };
  const focused = applyChatEvent(chat, { type: "focus", seq: 1 });
  assert.equal(focused.focusRequest, chat.focusRequest + 1);
  const restored = applyChatEvent(chat, { type: "restore-input", seq: 9, text: "draft" });
  assert.deepEqual(restored.restoreInput, { text: "draft", nonce: 9 });
});

test("slash suggestions: only while typing the command word, and only /stop while busy", () => {
  const commands = [{ command: "/save" }, { command: "/sessions" }, { command: "/stop" }];
  assert.deepEqual(commandSuggestions("/s", commands, false).map((item) => item.command), ["/save", "/sessions", "/stop"]);
  assert.deepEqual(commandSuggestions("/s", commands, true).map((item) => item.command), ["/stop"]);
  assert.deepEqual(commandSuggestions("/save now", commands, false), []);
  assert.deepEqual(commandSuggestions("hello", commands, false), []);
});

// --- First-run setup --------------------------------------------------------

test("dismissing the first-run runtime choice cancels setup instead of continuing as API setup", async () => {
  // HOME is an empty fixture, so setup asks which runtime to use first.
  const asked = [];
  const ui = { pickSetting: async () => null, ask: async (label) => { asked.push(label); return "x"; }, setState() {}, activity() {}, message() {} };
  await assert.rejects(interactiveSetup(ui), /Setup cancelled/);
  assert.deepEqual(asked, [], "no API question follows a dismissed choice");
  // Choosing a runtime still continues setup.
  const chosen = { ...ui, pickSetting: async () => "api", ask: async () => { throw new Error("Cancelled."); } };
  await assert.rejects(interactiveSetup(chosen), /Cancelled/);
});
