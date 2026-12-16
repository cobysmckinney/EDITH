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

const NOOP = () => {};
const cleanup = SCENARIOS.find((item) => item.id === "cleanup").request;
// The recorded run that stops at a risky command, played up to its approval.
const waiting = await play(cleanup);
const prompt = waiting.store.chats[waiting.chatId].prompt;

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
  assert.match(html, /<h2 id="prompt-title">Wingman wants to delete files<\/h2>/, "the headline is Wingman's, not the model's");
  assert.match(html, /<dl id="approval-effect" class="approval-effect" aria-label="What will happen"><dt>What<\/dt><dd>Delete every item matching &quot;2024-\*&quot; and everything in them \(3 found\)<\/dd><dt>Where<\/dt><dd>C:\\Users\\alex\\builds<\/dd><dt>Undo<\/dt><dd class="undo-no">Cannot be undone: deleted files skip the Recycle Bin<\/dd><dt>Why<\/dt><dd class="approval-why">&quot;You asked to clear out last year&#x27;s builds.&quot;<small>Wingman&#x27;s own explanation<\/small><\/dd><\/dl>/);
  assert.match(html, /<div class="approval-exact"><div class="approval-exact-label">Exact command<\/div><pre id="prompt-label" class="prompt-details">[^<]*Remove-Item -Recurse -Force/);
  assert.match(html, /<button id="cancel" type="button" class="primary-button">Don&#x27;t allow<\/button>/, "Deny still has the focus on risky prompts");
  assert.match(html, /aria-disabled="true">Allow once<\/button>/, "and Allow once still waits out the arming delay");
  assert.doesNotMatch(html, /<code class="prompt-tool">/, "the tool's name is under Details");
  assert.match(html, /<details class="approval-more"><summary>Details<\/summary><p>Tool: <code>run_shell<\/code><\/p><\/details>/);

  // A routine change: the request goes under Details.
  const routine = markup(PromptCard, { prompt: { id: 96, kind: "confirm", tool: "edit_file", label: "edit_file: notes.txt\n+ hello", allowAlways: true, alwaysScope: "edits in C:\\work",
    effect: { kind: "create_file", what: 'Create the file "notes.txt"', where: "C:\\work", undo: "Can be undone: delete the file", undoable: "yes" } }, onAnswer: NOOP });
  assert.match(routine, /<h2 id="prompt-title">Wingman wants to create a file<\/h2>/);
  assert.doesNotMatch(routine, /class="approval-exact"/);
  assert.match(routine, /<details class="approval-more"><summary>Details<\/summary><div class="approval-exact-label">Exact request<\/div><pre id="prompt-label" class="prompt-details">edit_file: notes.txt/);
  assert.match(routine, /<button id="cancel" type="button" class="outline-button">Don&#x27;t allow<\/button>/);
  assert.match(routine, /class="primary-button" aria-disabled="true">Allow once<\/button>/);

  // Model text in a described card is still text.
  const hostile = '<img src=x onerror="alert(1)">';
  const tricked = markup(PromptCard, { prompt: { ...described, id: 97, reason: hostile, effect: { ...described.effect, what: hostile, where: hostile } }, onAnswer: NOOP });
  assert.doesNotMatch(tricked, /<img/);
});

test("a plan approval says it switches this chat only", () => {
  const html = markup(PromptCard, { prompt: { id: 98, kind: "confirm", plan: true, planText: "1. Read the invoices\n2. Rename them" }, onAnswer: NOOP });
  assert.match(html, /<h2 id="prompt-title">Wingman&#x27;s plan<\/h2>/);
  assert.match(html, /Approving switches <strong>this chat only<\/strong> to Works on its own, and Wingman carries the plan out now\.\s+Other chats are not affected\./);
  assert.match(html, /<button id="cancel" type="button" class="outline-button">Change the plan<\/button>/);
  assert.match(html, /aria-disabled="true" aria-describedby="prompt-description">Approve for this chat<\/button>/);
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
  // A routine approval Wingman cannot describe keeps its description: Allow once is the primary button.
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
  assert.match(idle, /<textarea id="input"[^>]* aria-label="Message Wingman"[^>]* placeholder="Message Wingman…"/);
  assert.match(idle, /<button id="send" class="send-button" type="submit" aria-label="Send message" disabled="">/, "nothing typed: Send waits");
  assert.match(idle, /<button id="update-task"[^>]* hidden=""/);
  // Four controls under the box: attach (with its folder choice), the
  // microphone (only once dictation is installed), the mode chip with its
  // menu, and the model picker; each has a name that does not rely on title.
  assert.match(idle, /<div class="composer-tools">/);
  assert.match(idle, /<button id="attach" type="button" class="icon-button" aria-haspopup="menu" aria-expanded="false" aria-label="Attach files or work in a folder"/);
  assert.match(idle, /<button id="mode-chip" type="button" class="mode-chip mode-ask" aria-haspopup="menu" aria-expanded="false" aria-label="How much Wingman asks: Asks first">Asks first<svg/);
  assert.doesNotMatch(idle, /folder-chip/, "no folder chip until a folder is chosen");
  const inFolder = markup(Composer, { ...base, busy: false, waiting: false, folder: { ready: true, onPick: NOOP, onClear: NOOP, directory: "C:\\Users\\Ana\\Reports" } });
  assert.match(inFolder, /<span class="folder-chip"[^>]*>[^]*?<span class="folder-name">Reports<\/span><button id="folder-clear"[^>]* aria-label="Stop working in C:\\Users\\Ana\\Reports"/);
  const model = React.createElement("span", { id: "model-stand-in" });
  assert.match(markup(Composer, { ...base, busy: false, waiting: false, model }), /<span class="composer-tools-spacer"><\/span><span id="model-stand-in"><\/span><\/div>/, "the model picker sits last, beside Send");
  assert.deepEqual(MODES.map((mode) => `${mode.id}:${mode.label}:${mode.description}`),
    Object.entries(MODE_NAMES).map(([id, { label, description }]) => `${id}:${label}:${description}`), "the chip uses the names Settings and /mode use");
  const done = markup(Composer, { ...base, busy: false, waiting: false, done: true });
  assert.match(done, /placeholder="Message Wingman to continue this chat…"/);

  const busy = markup(Composer, { ...base, busy: true, waiting: false, mode: "auto" });
  assert.match(busy, /aria-label="Follow up on the running task"/);
  assert.match(busy, /placeholder="Send a follow-up, or \/btw to ask a side question"/);
  assert.match(busy, /<button id="send"[^>]* hidden=""/);
  // The clip still opens its menu (to open the folder), but files and the
  // folder cannot change while a task runs.
  assert.doesNotMatch(busy, /<button id="attach"[^>]* disabled=""/);
  const composerSource = readFileSync(new URL("../src/desktop/renderer/Composer.jsx", import.meta.url), "utf8");
  assert.match(composerSource, /<button id="attach-files"[^>]* disabled={locked}/, "files cannot join a running task");
  assert.match(composerSource, /<button id="folder-pick"[^>]* disabled={locked}/);
  assert.ok(composerSource.includes("<AttachMenu folder={folder} locked={waiting || busy}"));

  // A card waits (#742, board M3): no Send and no Follow up, and the box says where to answer.
  const asking = markup(Composer, { ...base, busy: true, waiting: true, answering: true });
  assert.match(asking, new RegExp(`<textarea id="input"[^>]* placeholder="${ANSWER_PLACEHOLDER}" disabled=""`));
  assert.equal(ANSWER_PLACEHOLDER, "Answer the request above");
  assert.match(asking, /<button id="send"[^>]* hidden=""/);
  assert.match(asking, /<button id="update-task"[^>]* hidden=""/);
  // A chat another Wingman process is finishing waits too, without a card to answer.
  const background = markup(Composer, { ...base, busy: true, waiting: true });
  assert.match(background, /placeholder="Wingman is finishing this task in the background…" disabled=""/);
  // A bot's chat names the bot; no mode chip without a mode.
  const bot = markup(Composer, { ...base, busy: false, waiting: false, mode: undefined, recipient: "Inbox bot" });
  assert.match(bot, /aria-label="Message Inbox bot"/);
  assert.doesNotMatch(bot, /mode-chip/);
});

test("the sidebar has Needs you, Chats and Bots, then labelled places, and a chat's title is text (#748)", () => {
  const props = { selectedChatId: waiting.chatId, page: "chat", bots: [], featurePacks: { windowsAdmin: false }, collapsed: false,
    onToggle: NOOP, onSearch: NOOP, onNewChat: NOOP, onSelect: NOOP, onRename: NOOP, onSettle: NOOP, onPin: NOOP, onNavigate: NOOP,
    onOpenBot: NOOP, onRunBot: NOOP, onManageBot: NOOP, onNewBot: NOOP };
  // The recorded chat waiting at its approval is under Needs you.
  const list = waiting.store.list;
  assert.equal(list.find((item) => item.id === waiting.chatId).status, "awaiting_approval");
  const html = markup(Sidebar, { ...props, list });
  assert.match(html, /<aside id="sidebar" class="sidebar" aria-label="Chats and places">/);
  assert.match(html, /<button type="button" id="sidebar-search" class="sidebar-search"[^>]*><svg[^]*?<span class="sidebar-search-label">Search chats<\/span><kbd aria-hidden="true">Ctrl K<\/kbd><\/button>/);
  assert.match(html, /<button id="new-chat" type="button" class="new-chat"/);
  const attention = html.slice(html.indexOf('<ul id="attention-list"'), html.indexOf("</ul>", html.indexOf('<ul id="attention-list"')));
  assert.match(attention, new RegExp(`<li class="chat-item status-awaiting_approval selected" data-chat-id="${waiting.chatId}">`), "the waiting chat is under Needs you");
  assert.match(attention, /<span class="chat-title">Clear out last year&#x27;s build folders under builds\.<\/span> <span class="chat-sub">Needs approval/);
  // The row's name says its status (#759); the badge's count is said in words.
  assert.match(attention, /aria-label="Clear out last year&#x27;s build folders under builds\., needs approval(, [^"]+)?"/);
  assert.match(html, /<span class="chat-badge" title="Chats waiting on you" aria-hidden="true">1<\/span><span class="sr-only">, 1 waiting on you<\/span>/);
  assert.match(html, /<span>Needs you<\/span><span class="chat-badge"/);
  // One Chats band: working, unread and idle chats together, pinned first, then newest. A Done chat is in History, not here.
  const chat = (id, over) => ({ id, title: `Chat ${id.slice(-1)}`, status: "idle", createdAt: 1, lastActivity: 1, ready: true, ...over });
  const grouped = markup(Sidebar, { ...props, selectedChatId: null, list: [
    chat("chat-00000000000a", { status: "working", createdAt: 2 }), chat("chat-00000000000b", { createdAt: 3 }),
    chat("chat-00000000000c", { settled: true, settledAt: new Date(0).toISOString() }),
    chat("chat-00000000000d", { title: '<img src=x onerror="alert(1)">' }), chat("chat-00000000000e", { status: "done", createdAt: 4 }),
    chat("chat-00000000000f", { kept: true, createdAt: 0 }),
  ] });
  const groups = [...grouped.matchAll(/<section class="side-group (\w+)-group" role="group" aria-label="([^"]+)">/g)].map((match) => match[2]);
  assert.deepEqual(groups, ["Chats", "Bots"], "no Needs you while nothing waits, and no Settled group");
  const chatsBand = grouped.slice(grouped.indexOf('<ul id="chats-list"'), grouped.indexOf("</ul>", grouped.indexOf('<ul id="chats-list"')));
  assert.deepEqual([...chatsBand.matchAll(/data-chat-id="chat-00000000000(\w)"/g)].map((match) => match[1]), ["f", "e", "b", "a", "d"]);
  assert.match(grouped, /data-chat-id="chat-00000000000a"><button type="button" class="chat-open" aria-label="Chat a, working(, [^"]+)?" title="Chat a — Working"><span class="chat-icon chat-icon-working" aria-hidden="true"><span class="spinner"><\/span><\/span>/);
  assert.match(grouped, /data-chat-id="chat-00000000000e"><button type="button" class="chat-open" aria-label="Chat e, finished(, [^"]+)?" title="Chat e — Finished"><span class="chat-icon chat-icon-done" aria-hidden="true">✓<\/span>/, "a result not read yet has its check");
  assert.doesNotMatch(grouped, /chat-00000000000c|settled-list|>Clear</, "the Done chat is not listed, and nothing clears");
  assert.match(grouped, /data-chat-id="chat-00000000000f"><button type="button" class="chat-open" aria-label="Chat f, pinned(, [^"]+)?" title="Chat f">[^]*?<span class="chat-pin" aria-hidden="true">/, "a pinned chat shows its pin");
  assert.doesNotMatch(grouped, /class="chat-close"|class="chat-settle"/, "Done and Delete are in the chat, not on its row");
  assert.doesNotMatch(grouped, /<img/);
  assert.match(grouped, /<span class="chat-title">&lt;img src=x onerror=&quot;alert\(1\)&quot;&gt;<\/span>/);
  // Bots link to all bots and to their Upcoming view (once the Schedule page) by name.
  assert.match(grouped, /<button type="button" id="nav-bots" class="side-link">All bots<\/button><button type="button" id="nav-upcoming" class="side-link">Upcoming<\/button>/);
  // Scheduled tasks are listed with the bots (#757), after them, with a clock: a row shows the task on the Bots page.
  const tasks = [{ id: "t1", name: "Clean <b>Downloads</b>", enabled: true, nextRunAt: new Date(Date.now() + 3_600_000).toISOString(), schedule: "0 8 * * *", lastStatus: null, newResults: 0 },
    { id: "t2", name: "Timesheet reminder", enabled: false, schedule: "0 15 * * 5", lastStatus: "ok", newResults: 2 }];
  const withTasks = markup(Sidebar, { ...props, list: [], bots: [{ id: "b1", name: "Inbox bot", enabled: true, schedule: null, runs: 0, recentRuns: [] }], tasks, onRunTask: NOOP });
  const botsBand = withTasks.slice(withTasks.indexOf('<ul id="bots-list"'), withTasks.indexOf("</ul>", withTasks.indexOf('<ul id="bots-list"')));
  assert.deepEqual([...botsBand.matchAll(/data-(bot|task)-id="(\w+)"/g)].map((match) => `${match[1]}:${match[2]}`), ["bot:b1", "task:t1", "task:t2"]);
  assert.match(withTasks, /<span>Bots<\/span><span class="group-count">3<\/span>/);
  assert.match(botsBand, /<li class="bot-item task-item bot-idle" data-task-id="t1">/);
  assert.match(botsBand, /<span class="chat-title">Clean &lt;b&gt;Downloads&lt;\/b&gt;<\/span> <span class="chat-sub">Next in 1 hour<\/span>/);
  assert.match(botsBand, /aria-label="Clean &lt;b&gt;Downloads&lt;\/b&gt;, Next in 1 hour"/);
  assert.match(botsBand, /data-task-id="t2">[^]*?<span class="chat-sub">2 new results<\/span>/, "a paused task's new results show");
  assert.match(botsBand, /aria-label="Run Timesheet reminder now"/);
  // Places are labelled rows; Help and Settings at the foot; no More menu and no icon row.
  const rows = (navHtml) => [...navHtml.matchAll(/<button type="button" id="([\w-]+)" class="place-row"[^>]*><svg[^]*?<\/svg><span>([^<]+)<\/span><\/button>/g)].map((match) => `${match[1]}:${match[2]}`);
  const places = (featurePacks) => { const out = markup(Sidebar, { ...props, list: [], featurePacks }); return out.slice(out.indexOf('<nav id="places"')); };
  assert.deepEqual(rows(places({ windowsAdmin: false })), ["nav-skills:Skills", "nav-memory:Memory", "nav-history:History", "nav-help:Help", "settings:Settings"]);
  assert.deepEqual(rows(places({ windowsAdmin: true })), ["nav-skills:Skills", "nav-memory:Memory", "nav-history:History", "nav-scripts:Scripts", "nav-changes:Changes",
    "nav-help:Help", "settings:Settings"]);
  assert.deepEqual(rows(places(undefined)).length, 5, "the admin places wait for the overview");
  assert.doesNotMatch(html, /nav-more|nav-menu|role="menu"|nav-icon|nav-browser/);
  // The place shown is marked; a chat row is not then.
  const onHistory = markup(Sidebar, { ...props, list, page: "history" });
  assert.match(onHistory, /<button type="button" id="nav-history" class="place-row" aria-current="page"/);
  assert.doesNotMatch(onHistory, /class="chat-open" aria-current="page"/);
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
