// The desktop renderer's approval card, message box and sidebar, rendered
// with the data the website demo replays from the real app (#744). Clicks
// and keys are the desktop smoke test's (npm run test:desktop); this checks
// what each component shows for a given state, and that model text stays text.
import test from "node:test";
import assert from "node:assert/strict";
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

test("the message box: Send when idle, Follow up while a task runs, closed while a question waits", () => {
  const base = { chatId: waiting.chatId, commands: [], onDraft: NOOP, onUnsent: NOOP, onSubmit: NOOP, onUpdate: NOOP, onSide: NOOP, onStop: NOOP, onError: NOOP,
    mode: "ask", onMode: NOOP };
  const idle = markup(Composer, { ...base, busy: false, waiting: false });
  assert.match(idle, /<textarea id="input"[^>]* aria-label="Message Wingman"[^>]* placeholder="Message Wingman…  Type \/ for commands"/);
  assert.match(idle, /<button id="send" class="send-button" type="submit" aria-label="Send message" disabled="">/, "nothing typed: Send waits");
  assert.match(idle, /<button id="update-task"[^>]* hidden=""/);
  // The approval mode, one radio per mode.
  assert.match(idle, /<div class="mode-switch" role="radiogroup" aria-label="Approval mode">/);
  assert.deepEqual([...idle.matchAll(/role="radio" aria-checked="(true|false)"[^>]*>(\w+)<\/button>/g)].map((match) => `${match[2]}:${match[1]}`), ["Ask:true", "Auto:false", "Plan:false"]);

  const busy = markup(Composer, { ...base, busy: true, waiting: false, mode: "auto" });
  assert.match(busy, /aria-label="Follow up on the running task"/);
  assert.match(busy, /placeholder="Send a follow-up, or \/btw to ask a side question"/);
  assert.match(busy, /<button id="send"[^>]* hidden=""/);
  assert.match(busy, /<button id="attach"[^>]* disabled=""/, "files cannot join a running task");

  const asking = markup(Composer, { ...base, busy: true, waiting: true });
  assert.match(asking, /<textarea id="input"[^>]* placeholder="Answer the question above first" disabled=""/);
  // A bot's chat names the bot; no mode switch without a mode.
  const bot = markup(Composer, { ...base, busy: false, waiting: false, mode: undefined, recipient: "Inbox bot" });
  assert.match(bot, /aria-label="Message Inbox bot"/);
  assert.doesNotMatch(bot, /mode-switch/);
});

test("the sidebar groups chats by what they need, and a chat's title is text", () => {
  const props = { selectedChatId: waiting.chatId, page: "chat", bots: [], featurePacks: { windowsAdmin: false }, collapsed: false, browserOpen: false, revealMore: false,
    onToggle: NOOP, onToggleBrowser: NOOP, onNewChat: NOOP, onSelect: NOOP, onRename: NOOP, onClose: NOOP, onSettle: NOOP, onClearSettled: NOOP, onNavigate: NOOP,
    onOpenBot: NOOP, onRunBot: NOOP, onManageBot: NOOP, onNewBot: NOOP };
  // The recorded chat waiting at its approval is under Needs attention.
  const list = waiting.store.list;
  assert.equal(list.find((item) => item.id === waiting.chatId).status, "awaiting_approval");
  const html = markup(Sidebar, { ...props, list });
  assert.match(html, /<aside id="sidebar" class="sidebar" aria-label="Chats and sections">/);
  assert.match(html, /<button id="new-chat" type="button" class="new-chat"/);
  const attention = html.slice(html.indexOf('<ul id="attention-list"'), html.indexOf("</ul>", html.indexOf('<ul id="attention-list"')));
  assert.match(attention, new RegExp(`<li class="chat-item status-awaiting_approval selected" data-chat-id="${waiting.chatId}">`), "the waiting chat is under Needs attention");
  assert.match(attention, /<span class="chat-title">Clear out last year&#x27;s build folders under builds\.<\/span><span class="chat-sub">Needs approval/);
  // Working, open and settled chats each have their group; settled starts folded.
  const chat = (id, over) => ({ id, title: `Chat ${id.slice(-1)}`, status: "idle", createdAt: 1, lastActivity: 1, ready: true, ...over });
  const grouped = markup(Sidebar, { ...props, selectedChatId: null, list: [
    chat("chat-00000000000a", { status: "working" }), chat("chat-00000000000b"), chat("chat-00000000000c", { settled: true, settledAt: new Date(0).toISOString() }),
    chat("chat-00000000000d", { title: '<img src=x onerror="alert(1)">' }),
  ] });
  const groups = [...grouped.matchAll(/<section class="side-group (\w+)-group" aria-label="([^"]+)">/g)].map((match) => match[2]);
  assert.deepEqual(groups, ["Bots", "Working", "Open", "Settled"]);
  assert.match(grouped, /data-chat-id="chat-00000000000a"><button type="button" class="chat-open" title="Chat a — Working">/);
  assert.match(grouped, /aria-expanded="false" aria-controls="settled-list"><svg[^]*?<span>Settled<\/span><span class="group-count">1<\/span>/);
  assert.doesNotMatch(grouped, /<img/);
  assert.match(grouped, /<span class="chat-title">&lt;img src=x onerror=&quot;alert\(1\)&quot;&gt;<\/span>/);
  // The Windows admin pages are in the More menu only with that pack.
  const more = (featurePacks) => markup(Sidebar, { ...props, list: [], featurePacks, revealMore: true });
  assert.match(more({ windowsAdmin: false }), /id="nav-menu"/);
  assert.doesNotMatch(more({ windowsAdmin: false }), />Scripts</);
  assert.match(more({ windowsAdmin: true }), />Scripts</);
});
