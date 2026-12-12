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
const { Composer } = await import("../src/desktop/renderer/Composer.jsx");
const { Sidebar } = await import("../src/desktop/renderer/Sidebar.jsx");

const NOOP = () => {};
const cleanup = SCENARIOS.find((item) => item.id === "cleanup").request;
// The recorded run that stops at a risky command, played up to its approval.
const waiting = await play(cleanup);
const prompt = waiting.store.chats[waiting.chatId].prompt;

test("a risky command's approval shows why, the exact command, and puts Deny first", () => {
  assert.equal(prompt?.kind, "confirm", "the recorded run asks before deleting");
  const html = markup(PromptCard, { prompt, onAnswer: NOOP, onCredential: NOOP });
  assert.match(html, /<section id="prompt"[^>]* class="prompt-card approval approval-risky"[^>]* data-kind="confirm" role="alertdialog"/);
  assert.match(html, /<strong>Deletes files recursively<\/strong>/);
  assert.match(html, /a recursive delete can remove whole folder trees/);
  assert.match(html, /<pre id="prompt-label" class="prompt-details">[^<]*Remove-Item -Recurse -Force/);
  // Deny is the primary button; Approve is the danger one and waits before it takes a click.
  assert.match(html, /<button id="cancel" type="button" class="primary-button">Deny<\/button>/);
  assert.match(html, /<button id="confirm" type="button" class="danger-button" aria-disabled="true">Approve anyway<\/button>/);
  assert.match(html, /<button id="always"[^>]*>Always allow<\/button>/);
  assert.match(html, /skips this prompt from now on for this exact command when it runs in C:\\Users\\alex/);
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
  // A routine approval: Approve is the primary button.
  const routine = markup(PromptCard, { prompt: { id: 94, kind: "confirm", title: "Allow this action?", label: "Write notes.txt", tool: "write_file" }, onAnswer: NOOP });
  assert.match(routine, /<button id="cancel" type="button" class="outline-button">Deny<\/button>/);
  assert.match(routine, /class="primary-button" aria-disabled="true">Approve<\/button>/);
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

  const asking = markup(Composer, { ...base, busy: true, waiting: true });
  assert.match(asking, /<textarea id="input"[^>]* placeholder="Answer the question above first" disabled=""/);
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
  assert.match(attention, /<span class="chat-title">Clear out last year&#x27;s build folders under builds\.<\/span><span class="chat-sub">Needs approval/);
  assert.match(html, /<span>Needs you<\/span><span class="chat-badge"/);
  // One Chats band: working, unread and idle chats together, pinned first, then newest. A Done chat is in History, not here.
  const chat = (id, over) => ({ id, title: `Chat ${id.slice(-1)}`, status: "idle", createdAt: 1, lastActivity: 1, ready: true, ...over });
  const grouped = markup(Sidebar, { ...props, selectedChatId: null, list: [
    chat("chat-00000000000a", { status: "working", createdAt: 2 }), chat("chat-00000000000b", { createdAt: 3 }),
    chat("chat-00000000000c", { settled: true, settledAt: new Date(0).toISOString() }),
    chat("chat-00000000000d", { title: '<img src=x onerror="alert(1)">' }), chat("chat-00000000000e", { status: "done", createdAt: 4 }),
    chat("chat-00000000000f", { kept: true, createdAt: 0 }),
  ] });
  const groups = [...grouped.matchAll(/<section class="side-group (\w+)-group" aria-label="([^"]+)">/g)].map((match) => match[2]);
  assert.deepEqual(groups, ["Chats", "Bots"], "no Needs you while nothing waits, and no Settled group");
  const chatsBand = grouped.slice(grouped.indexOf('<ul id="chats-list"'), grouped.indexOf("</ul>", grouped.indexOf('<ul id="chats-list"')));
  assert.deepEqual([...chatsBand.matchAll(/data-chat-id="chat-00000000000(\w)"/g)].map((match) => match[1]), ["f", "e", "b", "a", "d"]);
  assert.match(grouped, /data-chat-id="chat-00000000000a"><button type="button" class="chat-open" title="Chat a — Working"><span class="chat-icon chat-icon-working" aria-hidden="true"><span class="spinner"><\/span><\/span>/);
  assert.match(grouped, /data-chat-id="chat-00000000000e"><button type="button" class="chat-open" title="Chat e — Finished"><span class="chat-icon chat-icon-done" aria-hidden="true">✓<\/span>/, "a result not read yet has its check");
  assert.doesNotMatch(grouped, /chat-00000000000c|settled-list|>Clear</, "the Done chat is not listed, and nothing clears");
  assert.match(grouped, /data-chat-id="chat-00000000000f"><button type="button" class="chat-open" title="Chat f">[^]*?<span class="chat-pin" aria-hidden="true">/, "a pinned chat shows its pin");
  assert.doesNotMatch(grouped, /class="chat-close"|class="chat-settle"/, "Done and Delete are in the chat, not on its row");
  assert.doesNotMatch(grouped, /<img/);
  assert.match(grouped, /<span class="chat-title">&lt;img src=x onerror=&quot;alert\(1\)&quot;&gt;<\/span>/);
  // Bots link to all bots and to Schedule by name.
  assert.match(grouped, /<button type="button" id="nav-bots" class="side-link">All bots<\/button><button type="button" id="nav-schedule" class="side-link">Schedule<\/button>/);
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
