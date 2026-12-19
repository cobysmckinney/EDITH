// The desktop renderer's approval card, message box and sidebar, rendered
// with the data the website demo replays from the real app (#744). Clicks
// and keys are the desktop smoke test's (npm run test:desktop); this checks
// what each component shows for a given state, and that model text stays text.
import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { readFileSync } from "node:fs";
import { markup, play } from "./fixtures/renderer-components.js";
import { SCENARIOS } from "../site/demo/scenarios.js";

const { PromptCard } = await import("../src/desktop/renderer/ApprovalCard.jsx");
const { Composer, MODES } = await import("../src/desktop/renderer/Composer.jsx");
const { MODE_NAMES, ANSWER_PLACEHOLDER } = await import("../src/approval-wording.js");
const { Sidebar } = await import("../src/desktop/renderer/Sidebar.jsx");
const { botRoster } = await import("../src/desktop/renderer/bots-view.js");
const { RunControls, ScheduleFooter } = await import("../src/desktop/renderer/ScheduleParts.jsx");

const NOOP = () => {};
const cleanup = SCENARIOS.find((item) => item.id === "cleanup").request;
// The recorded run that stops at a risky command, played up to its approval.
const waiting = await play(cleanup);
const prompt = waiting.store.chats[waiting.chatId].prompt;

test("the shared schedule controls keep mission timing, run reports and administrator limits distinct", () => {
  const bot = { id: "bot", name: "Scout", enabled: true, schedule: "every 10m", lastStatus: "running", workspace: "team", recentRuns: [] };
  const job = { id: "task", name: "Digest", enabled: false, runs: 2, lastSession: "previous", lastReport: "Some **results**" };
  const controls = props => markup(RunControls, { item: props.bot ?? props.job, onEdit: NOOP }) + markup(ScheduleFooter, props);
  const running = controls({ bot });
  assert.match(running, /No runs yet/);
  assert.doesNotMatch(running, /Delete bot|Delete task/, "removing a mission schedule must keep the bot");
  assert.match(running, /<button [^>]*disabled=""[^>]*><svg[^]*? Run now<\/button>/);
  assert.match(running, /title="Pause schedule"><input type="checkbox" aria-label="Schedule for Scout" checked=""/);
  assert.match(running, /aria-label="Edit Scout"[^]*>Remove schedule<\/button>/);
  const task = controls({ job });
  assert.match(task, /<div class="report"><div class="message-content /, "a task with no run list still offers its saved report");
  assert.match(task, /title="Resume schedule"><input type="checkbox" aria-label="Schedule for Digest"\/>/);
  assert.match(task, /aria-label="Edit Digest"[^]*>Open last run<\/button>/);
  assert.doesNotMatch(task, /Teach bot| Message<\/button>/);
  assert.match(task, /Delete task/);
  for (const type of ["bot", "job"]) {
    const limited = controls({ [type]: { ...job, runsDisabled: true, recentRuns: [{ outcome: "Finished" }] } });
    assert.match(limited, /Recent runs[^]*>Finished</);
    assert.doesNotMatch(limited, /Run now|class="report"/);
    assert.match(limited, /title="Resume schedule"><input type="checkbox" disabled="" aria-label="Schedule for Digest"/);
  }
});

test("a required approval shows sharing recipients without expanding Details and defaults to Deny", () => {
  const html = markup(PromptCard, { prompt: { id: 4, kind: "confirm", tool: "graph_request", reviewRequired: true,
    label: "Microsoft 365\nRecipients: reviewer@example.invalid\nName: <quarterly>.xlsx", allowAlways: true,
    effect: { kind: "share", what: "Share a file with other people", where: "OneDrive", undo: "Partly", undoable: "unknown" } },
    onAnswer: NOOP });
  const beforeDetails = html.split('<details class="approval-more">')[0];
  assert.match(beforeDetails, /aria-details="prompt-label"/);
  assert.match(beforeDetails, /Recipients: reviewer@example.invalid/);
  assert.match(beforeDetails, /&lt;quarterly&gt;\.xlsx/);
  assert.match(html, /id="cancel" type="button" class="primary-button"/);
  assert.doesNotMatch(html, /id="always"/);
});

test("a risky command's approval shows why, the exact command, and puts Deny first", () => {
  assert.equal(prompt?.kind, "confirm", "the recorded run asks before deleting");
  const html = markup(PromptCard, { prompt, onAnswer: NOOP, onCredential: NOOP });
  assert.match(html, /<section id="prompt"[^>]* class="prompt-card approval approval-risky"[^>]* data-kind="confirm" role="alertdialog"/);
  assert.match(html, /<strong>Deletes files recursively<\/strong>/);
  assert.match(html, /a recursive delete can remove whole folder trees/);
  assert.match(html, /<pre id="prompt-label" class="prompt-details">[^<]*Remove-Item -Recurse -Force/);
  // "Don't allow" is the primary button; "Allow once" is the danger one and waits before it takes a click.
  assert.match(html, /<button id="cancel" type="button" class="primary-button">Don&#x27;t allow<\/button>/);
  assert.match(html, /<button id="confirm" type="button" class="danger-button" aria-disabled="true">Allow once<\/button>/);
  // "Always allow…" opens its own step, where the scope is stated (below).
  assert.match(html, /<button id="always"[^>]* aria-haspopup="dialog"[^>]*>Always allow…<\/button>/);
  assert.doesNotMatch(html, /skips this prompt from now on/, "the long sentence moved into the step");
});

// The recorded prompt with the plain words a current recording carries
// (src/approval-effect.js builds them in the real app).
const described = { ...prompt, id: 95, reason: "You asked to clear out last year's builds.",
  effect: { kind: "delete", what: 'Delete every item matching "2024-*" and everything in them (3 found)', where: "C:\\Users\\alex\\builds",
    undo: "Cannot be undone: deleted files skip the Recycle Bin", undoable: "no", count: 3 } };

test("a described approval leads with What, Where, Undo and Why, and keeps the exact command in view when risky", () => {
  const html = markup(PromptCard, { prompt: described, onAnswer: NOOP, onCredential: NOOP });
  assert.match(html, /<h2 id="prompt-title">Orion wants to delete files<\/h2>/, "the headline is Orion's, not the model's");
  assert.match(html, /<dl id="approval-effect" class="approval-effect" aria-label="What will happen"><dt>What<\/dt><dd>Delete every item matching &quot;2024-\*&quot; and everything in them \(3 found\)<\/dd><dt>Where<\/dt><dd>C:\\Users\\alex\\builds<\/dd><dt>Undo<\/dt><dd class="undo-no">Cannot be undone: deleted files skip the Recycle Bin<\/dd><dt>Why<\/dt><dd class="approval-why">&quot;You asked to clear out last year&#x27;s builds.&quot;<small>Orion&#x27;s own explanation<\/small><\/dd><\/dl>/);
  assert.match(html, /<div class="approval-exact"><div class="approval-exact-label">Exact command<\/div><pre id="prompt-label" class="prompt-details">[^<]*Remove-Item -Recurse -Force/);
  assert.match(html, /<button id="cancel" type="button" class="primary-button">Don&#x27;t allow<\/button>/, "Deny still has the focus on risky prompts");
  assert.match(html, /aria-disabled="true">Allow once<\/button>/, "and Allow once still waits out the arming delay");
  assert.doesNotMatch(html, /<code class="prompt-tool">/, "the tool's name is under Details");
  assert.match(html, /<details class="approval-more"><summary>Details<\/summary><p>Tool: <code>run_shell<\/code><\/p><\/details>/);

  // A routine change: the request goes under Details.
  const routine = markup(PromptCard, { prompt: { id: 96, kind: "confirm", tool: "edit_file", label: "edit_file: notes.txt\n+ hello", allowAlways: true, alwaysScope: "edits in C:\\work",
    effect: { kind: "create_file", what: 'Create the file "notes.txt"', where: "C:\\work", undo: "Can be undone: delete the file", undoable: "yes" } }, onAnswer: NOOP });
  assert.match(routine, /<h2 id="prompt-title">Orion wants to create a file<\/h2>/);
  assert.doesNotMatch(routine, /class="approval-exact"/);
  assert.match(routine, /<details class="approval-more"><summary>Details<\/summary><div class="approval-exact-label">Exact request<\/div><pre id="prompt-label" class="prompt-details">edit_file: notes.txt/);
  assert.match(routine, /<button id="cancel" type="button" class="outline-button">Don&#x27;t allow<\/button>/);
  assert.match(routine, /class="primary-button" aria-disabled="true">Allow once<\/button>/);

  // Model text in a described card is still text.
  const hostile = '<img src=x onerror="alert(1)">';
  const tricked = markup(PromptCard, { prompt: { ...described, id: 97, reason: hostile, effect: { ...described.effect, what: hostile, where: hostile } }, onAnswer: NOOP });
  assert.doesNotMatch(tricked, /<img/);
});

test("a plan approval explicitly limits the change to this session", () => {
  const html = markup(PromptCard, { prompt: { id: 98, kind: "confirm", plan: true, planText: "1. Read the invoices\n2. Rename them" }, onAnswer: NOOP });
  assert.match(html, /<h2 id="prompt-title">Orion&#x27;s plan<\/h2>/);
  assert.match(html, /Approval switches <strong>only this session<\/strong> to Works on its own\. Orion will carry out the plan now\./);
  assert.match(html, /<button id="cancel" type="button" class="outline-button">Change the plan<\/button>/);
  assert.match(html, /aria-disabled="true" aria-describedby="prompt-description">Approve for this session<\/button>/);
});

test("only a free-form question pairs suggestions with a typed answer", () => {
  const card = (kind, fields) => markup(PromptCard, { prompt: { id: 1, kind, items: [{ key: 2, label: "Tomorrow" }], ...fields }, onAnswer: NOOP });
  const question = card("question");
  const choice = card("choice");
  for (const html of [question, choice]) assert.match(html, /class="choice" aria-disabled="true">Tomorrow/);
  assert.match(question, /maxLength="10000".*Or type your own answer/);
  assert.match(question, />Skip<.*disabled="">Answer</);
  assert.doesNotMatch(choice, /prompt-input|type="submit"/);
  const input = card("input", { secret: true });
  assert.match(input, /type="password"/);
  assert.doesNotMatch(input, /Tomorrow/);
  assert.match(card("editor", { initial: "Draft" }), /<textarea[^>]*maxLength="100000"[^>]*>Draft<\/textarea>.*>Save</);
});

test("an approval, a question and a credential request show the model's words as text, never as markup", () => {
  const hostile = '<img src=x onerror="alert(1)"><b>bold</b>';
  const approval = { ...prompt, id: 91, title: hostile, label: `$ echo ${hostile}`, description: hostile, risk: null, allowAlways: false };
  const question = { id: 92, kind: "choice", title: hostile, label: hostile, items: [{ key: "a", label: hostile }] };
  const credential = { id: 93, kind: "credential", title: hostile, label: hostile, host: "srv01" };
  for (const card of [approval, question, credential]) {
    const html = markup(PromptCard, { prompt: card, onAnswer: NOOP, onCredential: NOOP });
    assert.doesNotMatch(html, /<img|<b>/, card.kind);
    assert.match(html, /&lt;img src=x onerror=&quot;alert\(1\)&quot;&gt;/, card.kind);
  }
  // A routine approval Orion cannot describe keeps its description: Allow once is the primary button.
  const routine = markup(PromptCard, { prompt: { id: 94, kind: "confirm", title: "Allow this action?", label: "Write notes.txt", tool: "write_file" }, onAnswer: NOOP });
  assert.match(routine, /<h2 id="prompt-title">Allow this action\?<\/h2>/);
  assert.match(routine, /<code class="prompt-tool">write_file<\/code>/);
  assert.match(routine, /<button id="cancel" type="button" class="outline-button">Don&#x27;t allow<\/button>/);
  assert.match(routine, /class="primary-button" aria-disabled="true">Allow once<\/button>/);
  // The password field never starts filled.
  const login = markup(PromptCard, { prompt: credential, onAnswer: NOOP, onCredential: NOOP });
  assert.match(login, /<input id="credential-password" type="password" maxLength="1024" autoComplete="new-password" value=""\/>/);
});

test("the message box: Send when idle, Follow up while a task runs, closed while a question waits (#749)", () => {
  const base = { chatId: waiting.chatId, commands: [], onDraft: NOOP, onUnsent: NOOP, onSubmit: NOOP, onUpdate: NOOP, onSide: NOOP, onStop: NOOP, onError: NOOP,
    mode: "ask", onMode: NOOP };
  const idle = markup(Composer, { ...base, busy: false, waiting: false });
  assert.match(idle, /<textarea id="input"[^>]* aria-label="Message Orion"[^>]* placeholder="Message Orion…"/);
  assert.match(idle, /<button id="send" class="send-button" type="submit" aria-label="Send message" disabled="">/, "nothing typed: Send waits");
  assert.match(idle, /<button id="update-task"[^>]* hidden=""/);
  // Four controls under the box: attach (with its folder choice), the
  // microphone (only once dictation is installed), the mode chip with its
  // menu, and the model picker; each has a name that does not rely on title.
  assert.match(idle, /<div class="composer-tools">/);
  assert.match(idle, /<button id="attach" type="button" class="icon-button" aria-haspopup="menu" aria-expanded="false" aria-label="Attach files or work in a folder"/);
  assert.match(idle, /<button id="mode-chip" type="button" class="mode-chip mode-ask" aria-haspopup="menu" aria-expanded="false" aria-label="How much Orion asks: Asks first"><svg[^]*?<\/svg>Asks first<svg/);
  assert.doesNotMatch(idle, /folder-chip/, "no folder chip until a folder is chosen");
  const inFolder = markup(Composer, { ...base, busy: false, waiting: false, folder: { ready: true, onPick: NOOP, onClear: NOOP, directory: "C:\\Users\\Ana\\Reports" } });
  assert.match(inFolder, /<span class="folder-chip"[^>]*>[^]*?<span class="folder-name">Reports<\/span><button id="folder-clear"[^>]* aria-label="Stop working in C:\\Users\\Ana\\Reports"/);
  const model = React.createElement("span", { id: "model-stand-in" });
  assert.match(markup(Composer, { ...base, busy: false, waiting: false, model }), /<span class="composer-tools-spacer"><\/span><span id="model-stand-in"><\/span><button id="send"/, "the model picker sits beside Send without dictation");
  assert.deepEqual(MODES.map((mode) => `${mode.id}:${mode.label}:${mode.description}`),
    Object.entries(MODE_NAMES).map(([id, { label, description }]) => `${id}:${label}:${description}`), "the chip uses the names Settings and /mode use");
  const done = markup(Composer, { ...base, busy: false, waiting: false, done: true });
  assert.match(done, /placeholder="Message Orion to continue…"/);

  const busy = markup(Composer, { ...base, busy: true, waiting: false, mode: "auto" });
  assert.match(busy, /aria-label="Follow up on the running task"/);
  assert.match(busy, /placeholder="Send a follow-up, or \/btw to ask a side question"/);
  assert.match(busy, /<button id="send"[^>]* hidden=""/);
  // The clip still opens its menu (to open the folder), but files and the
  // folder cannot change while a task runs.
  assert.doesNotMatch(busy, /<button id="attach"[^>]* disabled=""/);
  const composerSource = readFileSync(new URL("../src/desktop/renderer/Composer.jsx", import.meta.url), "utf8");
  assert.match(composerSource, /<MenuItem id="attach-files"[^>]* disabled={locked}/, "files cannot join a running task");
  assert.match(composerSource, /<MenuItem id="folder-pick"[^>]* disabled={locked}/);
  assert.ok(composerSource.includes("<AttachMenu folder={folder} locked={waiting || busy}"));

  // A card waits (#742, board M3): no Send and no Follow up, and the box says where to answer.
  const asking = markup(Composer, { ...base, busy: true, waiting: true, answering: true });
  assert.match(asking, new RegExp(`<textarea id="input"[^>]* placeholder="${ANSWER_PLACEHOLDER}" disabled=""`));
  assert.equal(ANSWER_PLACEHOLDER, "Answer the request above");
  assert.match(asking, /<button id="send"[^>]* hidden=""/);
  assert.match(asking, /<button id="update-task"[^>]* hidden=""/);
  // A chat another Orion process is finishing waits too, without a card to answer.
  const background = markup(Composer, { ...base, busy: true, waiting: true });
  assert.match(background, /placeholder="Orion is finishing this task in the background…" disabled=""/);
  // A bot's chat names the bot; no mode chip without a mode.
  const bot = markup(Composer, { ...base, busy: false, waiting: false, mode: undefined, recipient: "Inbox bot" });
  assert.match(bot, /aria-label="Message Inbox bot"/);
  assert.doesNotMatch(bot, /mode-chip/);
});

const { HistoryPage } = await import("../src/desktop/renderer/HistoryPage.jsx");
const { ScheduleRow } = await import("../src/desktop/renderer/ScheduleRow.jsx");

test("the sidebar offers only bots, with live status, task results and access to earlier requests", () => {
  const props = { selectedChatId: waiting.chatId, page: "chat", bots: [], featurePacks: { windowsAdmin: false }, collapsed: false,
    onToggle: NOOP, onSearch: NOOP, onNavigate: NOOP, onOpenBot: NOOP, onRunBot: NOOP, onManageBot: NOOP, onNewBot: NOOP };
  const list = waiting.store.list;
  const pending = list.find(item => item.id === waiting.chatId);
  assert.equal(pending.status, "awaiting_approval");
  const html = markup(Sidebar, { ...props, list });
  assert.match(html, /<aside id="sidebar" class="sidebar" aria-label="Bots and places">/);
  assert.match(html, /<input id="sidebar-search"[^>]+type="search"[^>]+aria-label="Find a bot"/);
  assert.match(html, /<button id="new-bot"[^>]*aria-label="New bot"/);
  assert.doesNotMatch(html, /new-chat|chats-list|Other conversations|New conversation/);
  assert.match(html, /<li class="bot-item bot-attention selected" data-bot-id="main"/);
  assert.match(html, /title="Orion, Main bot, [^"]*Needs approval[^"]*"><svg class="bot-avatar face-waiting"/);
  assert.equal(html.split('data-chat-id="' + waiting.chatId + '"').length, 2, "one entry point per bot");
  const main = { id: "active", title: "A different request", status: "idle" };
  const other = markup(Sidebar, { ...props, list: [main, ...list], selectedChatId: main.id });
  assert.match(other, /id="nav-history" class="place-row has-dot" aria-label="History \(Needs you\)"/);
  assert.equal(other.match(/data-bot-id=/g).length, 1);
  assert.ok(!other.includes(waiting.chatId), "a second request adds no bot");
  const history = markup(HistoryPage, { sessions: [{ id: "old", kept: true, title: '<img src=x onerror="alert(1)">' }],
    list: [{ ...pending, sessionId: "reply", title: "Clear out last year's build folders under builds." }, main], bots: [] });
  assert.match(history, /aria-label="Needs you"[^]*?data-work-id="[^"]+"[^]*?Clear out last year&#x27;s build folders under builds\.[^]*?Needs approval/);
  assert.match(history, /aria-label="Pinned"[^]*?data-session-id="old"[^]*?aria-label="Unpin/);
  assert.doesNotMatch(history, /<img/);
  assert.match(history, /<span class="session-title">&lt;img src=x onerror=&quot;alert\(1\)&quot;&gt;<\/span>/);
  assert.match(html, /title="Tools" aria-label="Tools" aria-haspopup="menu" aria-expanded="false"/);

  const task = { id: "t1", name: "Clean <b>Downloads</b>", enabled: false, schedule: "0 15 * * 5", lastStatus: "ok", newResults: 2 };
  const bot = { id: "b1", name: "Inbox bot", enabled: true, schedule: null, runs: 0, recentRuns: [] };
  const roster = markup(Sidebar, { ...props, list: [{ id: "reply", botId: "b1", status: "working", phase: "Reading messages" }],
    ...botRoster({ bots: [bot] }, [task]) });
  assert.deepEqual([...roster.matchAll(/data-(bot|task)-id="(\w+)"/g)].map(match => match[2]), ["main", "b1"]);
  assert.match(roster, /<nav class="bots-group" aria-label="Bots">/);
  assert.match(roster, /data-bot-id="b1"[^]*?face-working[^]*?Reading messages/);
  assert.match(roster, /title="Inbox bot, Reading messages, Working"/);
  assert.match(roster, /Inbox bot<\/span>[^]*?<span class="chat-sub">Reading messages<\/span><span class="sr-only"> Working<\/span>/);
  assert.match(roster, /aria-label="Manage bots \(New task results\)"/);
  const row = markup(ScheduleRow, { entry: { type: "task", item: task }, onAction: NOOP, onEdit: NOOP });
  assert.match(row, /data-task-id="t1"/);
  assert.match(row, /Clean &lt;b&gt;Downloads&lt;\/b&gt;[^]*?Paused[^]*?2 new results/);
  assert.match(row, /Run now/);
  // Frequent destinations stay visible. The Tools menu is checked open in the desktop smoke test.
  const places = [...html.matchAll(/<button type="button" id="([\w-]+)" class="place-row"[^>]*><svg[^]*?<\/svg><span>([^<]+)<\/span><\/button>/g)];
  assert.deepEqual(places.map(([, id, label]) => [id, label]), [["nav-bots", "Manage bots"], ["nav-history", "History"], ["nav-help", "Help"], ["settings", "Settings"]]);
  assert.doesNotMatch(html, /nav-more|nav-menu|role="menu"|nav-icon|nav-browser/);
  // The place shown is marked; a chat row is not then.
  const onHistory = markup(Sidebar, { ...props, list, page: "history" });
  assert.match(onHistory, /<button type="button" id="nav-history" class="place-row" aria-current="page"/);
  assert.doesNotMatch(onHistory, /class="chat-open" aria-current="page"/);
});

test("the welcome screen and roster use the same current task results even when overview is older", async () => {
  const { Welcome } = await import("../src/desktop/renderer/Welcome.jsx");
  const home = newResults => {
    const { mainBot } = botRoster({ bots: [] }, [{ id: "digest", newResults }]);
    return markup(Welcome, { mainBot, overview: { newResults: 9 }, onTasks: NOOP });
  };
  assert.match(home(2), /New results<[^]*2 new reports · Orion tasks/);
  assert.doesNotMatch(home(0), /New results/);
});

// #752: a failed request says what to do next.
const { Message } = await import("../src/desktop/renderer/Message.jsx");
const { toastTimesOut } = await import("../src/desktop/renderer/window-store.js");
const { createStore: newStore, receiveEvent: storeEvent, hydrate: hydrateChat } = await import("../src/desktop/renderer/chat-store.js");
const { createDesktopUI } = await import("../src/desktop/ui.js");
const { problemText, RETRY_HINT } = await import("../src/terminal-ui-shared.js");

test("a failed task offers Try again and the troubleshooting topic; other problems only the topic", () => {
  const failed = { id: 7, role: "ERROR", text: "The model did not answer in time.", retry: true };
  const html = markup(Message, { entry: failed, onRetry: NOOP, onHelp: NOOP });
  assert.match(html, /role="alert"/);
  assert.match(html, /<button type="button" class="outline-button small-button problem-retry">Try again<\/button>/);
  assert.match(html, /<button type="button" class="text-button small-button problem-help">Troubleshooting<\/button>/);
  // Not the last message, or the chat is busy: no Try again (onRetry null).
  assert.doesNotMatch(markup(Message, { entry: failed, onRetry: null, onHelp: NOOP }), /Try again/);
  // A problem that cannot be repeated (an attachment refused, say) only links the help.
  const plain = markup(Message, { entry: { id: 8, role: "ERROR", text: "That file is too large." }, onRetry: NOOP, onHelp: NOOP });
  assert.doesNotMatch(plain, /Try again/);
  assert.match(plain, /Troubleshooting/);
  // A notice is not a problem: no actions at all.
  assert.doesNotMatch(markup(Message, { entry: { id: 9, role: "SYSTEM", text: "Saved.", retry: true }, onRetry: NOOP, onHelp: NOOP }), /Try again|Troubleshooting/);
});

test("the retry flag travels from the main process to the message, only on a problem", () => {
  const sent = [];
  const ui = createDesktopUI((event) => sent.push(event));
  ui.message("ERROR", "Request failed.", { retry: true });
  ui.message("ERROR", "Another failure.");
  ui.message("SYSTEM", "A notice.", { retry: true });
  const entries = sent.filter((event) => event.type === "message").map((event) => event.entry);
  assert.deepEqual(entries.map((entry) => entry.retry), [true, undefined, true]);
  const chatId = "chat-retry0000000";
  let store = storeEvent(newStore(), { type: "chats:status", chats: [{ id: chatId, title: "New chat", status: "idle", lastActivity: 0 }], activeChatId: chatId, maxWorking: 4, working: 0, awaitingApproval: 0 });
  store = hydrateChat(store, chatId, { chatId, seq: 0, events: [], truncated: false });
  entries.forEach((entry, index) => { store = storeEvent(store, { type: "message", chatId, seq: index + 1, entry }); });
  assert.deepEqual(store.chats[chatId].entries.map((entry) => entry.retry === true), [true, false, false],
    "only an ERROR keeps the flag in the window's store");
});

test("the terminals say the same next steps; error toasts stay, notices time out", () => {
  assert.equal(problemText("Request failed.", { retry: true }), `Request failed.\n${RETRY_HINT}`);
  assert.equal(problemText("Request failed."), "Request failed.");
  assert.match(RETRY_HINT, /\/continue/);
  assert.equal(toastTimesOut("error"), false);
  assert.equal(toastTimesOut("info"), true);
});
