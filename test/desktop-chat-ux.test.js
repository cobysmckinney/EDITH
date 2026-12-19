// The desktop's chat conveniences: the command menu and message recall
// (#211), keyboard shortcuts and text size (#208), copying replies and the
// right-click menu (#214), the files a reply wrote (#215) and Help (#219).
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { fixtureHome } from "./helpers/fixture-home.js";

const originalCwd = process.cwd();
const { root: fixture, workspace } = fixtureHome("chat-ux", { workspace: true, env: {
  API_URL: "https://fixture.invalid/v1", API_KEY: "fixture-not-a-secret", MODEL: "fixture", TOOL_MODE: "native",
} });
delete process.env.MODEL_RUNTIME;
const { CONFIG_PATH, CONFIG_DIR } = await import("../src/constants.js");
mkdirSync(CONFIG_DIR, { recursive: true });
writeFileSync(CONFIG_PATH, "API_URL=https://fixture.invalid/v1\nAPI_KEY=fixture-not-a-secret\nMODEL=fixture\nTOOL_MODE=native\nLEARNING=off\n");
const { createAgent } = await import("../src/agent.js");
const { finishReply } = await import("../src/api.js");
const { final } = await import("./helpers/model-replies.js");
const { COMMANDS, COMMAND_DETAILS, DESKTOP_COMMAND_DETAILS, HELP_TEXT } = await import("../src/agent/command-catalog.js");
const { commandSuggestions, busyInputAction, sentMessages, recallStep } = await import("../src/desktop/renderer/composer-input.js");
const { SHORTCUTS, browserShortcut, shortcutFor, shortcutKeys, withShortcut, allowedWhileDictating } = await import("../src/desktop/shortcuts.js");
const { nextZoomLevel, normalZoomLevel, scaleBounds, createZoomStore, zoomPercent, MIN_ZOOM_LEVEL, MAX_ZOOM_LEVEL } = await import("../src/desktop/zoom.js");
const { contextMenuTemplate } = await import("../src/desktop/context-menu.js");
const { filesFromResult, createFileRecord } = await import("../src/desktop/turn-files.js");
const { createDesktopUI } = await import("../src/desktop/ui.js");
const { createReplayBuffer } = await import("../src/desktop/chats.js");
const { createChat, applyChatEvent, turnFilesView } = await import("../src/desktop/renderer/chat-store.js");
const { replyMarkdown, conversationMarkdown } = await import("../src/desktop/renderer/copy-markdown.js");
const { parseDoc, joinWrapped, helpTopics, helpTopic, findTopic, commandsTopic } = await import("../src/help-topics.js");
const { shortcutsTopic, withShortcutsTopic, HELP_CARDS, helpHome, topicGroups } = await import("../src/desktop/renderer/help-view.js");
const { FOLDERS } = await import("../src/desktop/data.js");
const { demoHelpTopics, demoHelpTopic } = await import("../site/demo/backend.js");

const key = (k, mods = {}) => ({ key: k, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...mods });
const ctrl = (k, mods = {}) => key(k, { ctrlKey: true, ...mods });
const names = (list) => list.map((item) => item.command);

// --- #211 The command menu and message recall ---------------------------------

test("the desktop command list has every command, everyday ones first, terminal-only ones marked", () => {
  assert.deepEqual(names(DESKTOP_COMMAND_DETAILS).sort(), names(COMMAND_DETAILS).sort(), "nothing is lost");
  assert.deepEqual(names(DESKTOP_COMMAND_DETAILS).slice(0, 4), ["/task", "/task new", "/continue", "/schedule"]);
  assert.deepEqual(names(commandSuggestions("/task", DESKTOP_COMMAND_DETAILS, false)).slice(0, 2), ["/task", "/task new"]);
  const marked = DESKTOP_COMMAND_DETAILS.filter((item) => item.desktop === false).map((item) => item.command);
  for (const command of ["/update", "/attach", "/exit"]) assert(marked.includes(command), command);
  // Subcommands follow their command.
  const commands = names(DESKTOP_COMMAND_DETAILS);
  const skillsAt = commands.indexOf("/skills");
  assert.deepEqual(commands.slice(skillsAt, skillsAt + 4), ["/skills", "/skills list", "/skills show", "/skills run"]);
  assert.ok(!commands.some(command => /^\/(?:mode|agents|notes)(?: |$)/.test(command)));
  assert.ok(DESKTOP_COMMAND_DETAILS.every((item) => typeof item.usage === "string"));
});

test("typing / lists every desktop command, and more text finds commands by prefix, then by name or description", () => {
  const all = commandSuggestions("/", DESKTOP_COMMAND_DETAILS, false);
  const topLevel = COMMANDS.filter((entry) => entry.description && entry.desktop !== false).map((entry) => entry.name);
  assert.deepEqual(names(all).sort(), topLevel.sort(), "every desktop command, no cap and no subcommands");
  for (const hidden of ["/exit", "/update", "/attach"]) assert(!names(all).includes(hidden), hidden);
  for (const everyday of ["/skills", "/model", "/schedule", "/usage", "/context"]) assert(names(all).slice(0, 12).includes(everyday), `${everyday} is near the top`);
  assert.equal(names(commandSuggestions("/sch", DESKTOP_COMMAND_DETAILS, false))[0], "/schedule");
  assert.equal(names(commandSuggestions("/usage", DESKTOP_COMMAND_DETAILS, false))[0], "/usage");
  assert(names(commandSuggestions("/token", DESKTOP_COMMAND_DETAILS, false)).includes("/usage"), "found by its description");
  assert.deepEqual(names(commandSuggestions("/mode", DESKTOP_COMMAND_DETAILS, false)), ["/model", "/models"]);
  assert.equal(commandSuggestions("/schedule", DESKTOP_COMMAND_DETAILS, false)[0].usage, "[list|pause|resume|run|remove] [id]", "usage travels with the entry");
  assert.deepEqual(names(commandSuggestions("/", DESKTOP_COMMAND_DETAILS, true)).sort(), ["/btw", "/stop"], "while busy only /stop and /btw");
  assert.deepEqual(commandSuggestions("/ex", DESKTOP_COMMAND_DETAILS, false).filter((item) => item.command === "/exit"), []);
  // Hidden from the menu, still a command: refused while a task runs, not sent as a follow-up.
  assert.equal(busyInputAction("/exit", DESKTOP_COMMAND_DETAILS), "refuse");
});

test("Up in an empty box recalls this chat's sent messages; Down goes forward; other text is left alone", () => {
  const entries = [
    { role: "YOU", text: "first" }, { role: "EDITH", text: "reply" },
    { role: "YOU", text: "second\n\n📎 report.pdf\n📎 notes.txt" }, { role: "HISTORY", text: "resumed" }, { role: "YOU", text: "  " },
  ];
  const sent = sentMessages(entries);
  assert.deepEqual(sent, ["first", "second", "resumed"], "attachment lines are not part of what was typed");
  let step = recallStep({ key: "ArrowUp", text: "", sent, position: null });
  assert.deepEqual(step, { position: 2, text: "resumed" });
  step = recallStep({ key: "ArrowUp", text: step.text, sent, position: step.position });
  assert.deepEqual(step, { position: 1, text: "second" });
  assert.deepEqual(recallStep({ key: "ArrowDown", text: "second", sent, position: 1 }), { position: 2, text: "resumed" });
  assert.deepEqual(recallStep({ key: "ArrowDown", text: "resumed", sent, position: 2 }), { position: null, text: "" }, "past the newest: the empty box");
  assert.equal(recallStep({ key: "ArrowUp", text: "first", sent, position: 0 }), null, "nothing older");
  assert.equal(recallStep({ key: "ArrowUp", text: "typed", sent, position: null }), null, "text present: the caret moves instead");
  assert.equal(recallStep({ key: "ArrowUp", text: "second edited", sent, position: 1 }), null, "an edited recall is the user's text now");
  assert.equal(recallStep({ key: "ArrowDown", text: "", sent, position: null }), null);
  assert.equal(recallStep({ key: "ArrowUp", text: "", sent: [], position: null }), null);
});

test("Up and Down step past a recalled message of several lines; lines the user typed keep their arrows (#665)", () => {
  const sent = ["first question", "second question", "two\nlines"];
  const shown = recallStep({ key: "ArrowUp", text: "", sent, position: null });
  assert.deepEqual(shown, { position: 2, text: "two\nlines" });
  assert.deepEqual(recallStep({ key: "ArrowUp", text: shown.text, sent, position: shown.position }), { position: 1, text: "second question" });
  assert.deepEqual(recallStep({ key: "ArrowDown", text: shown.text, sent, position: shown.position }), { position: null, text: "" });
  assert.equal(recallStep({ key: "ArrowUp", text: "typed\nby hand", sent, position: null }), null, "the caret moves through the user's own lines");
  assert.equal(recallStep({ key: "ArrowUp", text: "two\nlines, edited", sent, position: 2 }), null, "an edited recall is the user's text");
  // The message box asks recallStep and adds no rule of its own about line
  // breaks: one there also stopped the keys on the message recall had shown.
  const composer = readFileSync(new URL("../src/desktop/renderer/Composer.jsx", import.meta.url), "utf8");
  const recall = composer.slice(composer.indexOf("const recall = event =>"), composer.indexOf("const keyDown = event =>"));
  assert.match(recall, /const step = recallStep\(\{ key: event\.key, text, sent: sentHistory\(\), position: recalled\.current \}\);\s+if \(!step\) return false;/);
  assert.doesNotMatch(recall, /\\n/, "no line-break check in the box");
});

// --- #208 Keyboard shortcuts and text size ------------------------------------

test("every shortcut needs Ctrl (Cmd on a Mac); single keys, Alt and IME composition never act", () => {
  for (const k of ["n", "b", "k", "/", ",", ".", "1", "Tab", "Enter", "Escape", "=", "F1", "y", "a", "d"]) {
    assert.equal(shortcutFor(key(k)), null, `${k} alone`);
    assert.equal(shortcutFor(key(k, { shiftKey: true })), null, `Shift+${k}`);
  }
  assert.equal(shortcutFor(ctrl("n", { altKey: true })), null, "AltGr (Ctrl+Alt) is typing, not a shortcut");
  assert.equal(shortcutFor(ctrl("n", { isComposing: true })), null);
  assert.equal(shortcutFor(ctrl("n"), { mac: true }), null, "Ctrl+N on a Mac is the text field's own key");
  assert.equal(shortcutFor(ctrl("n", { metaKey: true })), null);
  assert.deepEqual(shortcutFor(key("n", { metaKey: true }), { mac: true }), { id: "new-chat" });
  assert.deepEqual(shortcutFor(ctrl("Tab"), { mac: true }), { id: "next-chat" }, "Ctrl+Tab stays Ctrl on a Mac");
  // Nothing answers a request, and every action has a key.
  for (const shortcut of SHORTCUTS) assert.doesNotMatch(`${shortcut.id} ${shortcut.label}`, /approve|deny|allow|answer/i);
});

test("the browser and its toolbar agree on command keys, including their shifted forms", () => {
  for (const [key, normal, shifted = normal] of [
    ["t", "new-tab", "reopen"], ["p", null, "take-over"], ["h", "library", null], ["l", "address"],
    ["f", "find", null], ["d", "bookmark", null], ["pagedown", "next-tab"], ["pageup", "previous-tab"],
    ["=", "zoom-in"], ["+", "zoom-in"], ["-", "zoom-out"], ["_", "zoom-out"], ["0", "zoom-reset"],
    ["tab", null], ["1", null], ["k", null], ["constructor", null],
  ]) {
    assert.equal(browserShortcut(key), normal, key);
    assert.equal(browserShortcut(key, true), shifted, "shift+" + key);
  }
});

test("each key press maps to its own shortcut", () => {
  const cases = [
    [ctrl("n"), "new-chat"], [ctrl("N", { shiftKey: true }), null], [ctrl("Tab"), "next-chat"], [ctrl("Tab", { shiftKey: true }), "previous-chat"],
    [ctrl("j"), "focus-composer"], [ctrl("."), "stop"], [ctrl("b"), "toggle-sidebar"], [ctrl("B", { shiftKey: true }), "toggle-browser"],
    [ctrl("K", { shiftKey: true }), "find-bot"], [ctrl(","), "settings"], [ctrl("/"), "shortcuts"], [ctrl("="), "zoom-in"], [ctrl("+", { shiftKey: true }), "zoom-in"],
    [ctrl("-"), "zoom-out"], [ctrl("0"), "zoom-reset"], [ctrl("l"), null], [ctrl("w"), "close-tab"], [ctrl("W", { shiftKey: true }), null], [ctrl("r"), null], [ctrl("c"), null], [ctrl("v"), null],
  ];
  for (const [event, id] of cases) assert.equal(shortcutFor(event)?.id ?? null, id, JSON.stringify(event));
  assert.deepEqual(shortcutFor(ctrl("3", { code: "Digit3" })), { id: "chat-number", index: 2 });
  assert.deepEqual(shortcutFor(ctrl("&", { code: "Digit1" })), { id: "chat-number", index: 0 }, "a layout whose digits need Shift");
  assert.equal(shortcutFor(ctrl("0", { code: "Digit0" }))?.id, "zoom-reset");
  // An Electron input event from a page in the browser panel reads the same.
  assert.deepEqual(shortcutFor({ type: "keyDown", key: "B", code: "KeyB", control: true, shift: true, alt: false, meta: false }), { id: "toggle-browser" });
  assert.equal(shortcutFor({ type: "keyDown", key: "l", control: true }), null, "Ctrl+L stays the browser's address bar");
});

test("shortcut keys read as the platform says them, in tooltips and the list", () => {
  assert.equal(shortcutKeys("new-chat"), "Ctrl+N");
  assert.equal(shortcutKeys("new-chat", { mac: true }), "Cmd+N");
  assert.equal(shortcutKeys("next-chat", { mac: true }), "Ctrl+Tab");
  assert.equal(withShortcut("New bot", "new-chat"), "New bot (Ctrl+N)");
  assert.equal(withShortcut("Plain", "no-such-shortcut"), "Plain");
  const topic = shortcutsTopic();
  for (const shortcut of SHORTCUTS) assert(topic.markdown.includes(`| ${shortcut.keys} | ${shortcut.label} |`), shortcut.id);
  assert(shortcutsTopic({ mac: true }).markdown.includes("| Cmd+N | New bot |"));
  // While dictating only text size acts: leaving the chat page ends the
  // recording and throws it away, and the list of shortcuts is a Help page (#665).
  assert.equal(allowedWhileDictating("zoom-in"), true);
  assert.equal(allowedWhileDictating("new-chat"), false);
  assert.equal(allowedWhileDictating("stop"), false);
  assert.equal(allowedWhileDictating("shortcuts"), false);
  assert.deepEqual(SHORTCUTS.map((shortcut) => shortcut.id).filter(allowedWhileDictating), ["zoom-in", "zoom-out", "zoom-reset"]);
});

test("the bot shortcuts follow the roster, and Ctrl+W closes a place or the panel (#754)", () => {
  const label = id => SHORTCUTS.find((shortcut) => shortcut.id === id).label;
  assert.equal(label("next-chat"), "Next bot");
  assert.equal(label("previous-chat"), "Previous bot");
  assert.equal(label("chat-number"), "Switch to bot 1–9");
  assert.match(label("close-tab"), /^Return to the bot or close the side panel/);
  for (const id of ["next-chat", "previous-chat", "chat-number", "close-tab"]) assert.doesNotMatch(label(id), /\btab\b/, id);
  assert.equal(allowedWhileDictating("close-tab"), false, "leaving a place would end the dictation");
});

test("text size steps within bounds, is remembered, and scales the browser panel's area", () => {
  assert.equal(nextZoomLevel(0, "in"), 0.5);
  assert.equal(nextZoomLevel(0, "out"), -0.5);
  assert.equal(nextZoomLevel(2.3, "reset"), 0);
  assert.equal(nextZoomLevel(MAX_ZOOM_LEVEL, "in"), MAX_ZOOM_LEVEL);
  assert.equal(nextZoomLevel(MIN_ZOOM_LEVEL, "out"), MIN_ZOOM_LEVEL);
  assert.equal(nextZoomLevel(0.7, "in"), 1, "an off-grid level comes back to the grid");
  assert.throws(() => nextZoomLevel(0, "sideways"), /Invalid/);
  assert.equal(normalZoomLevel("2"), 0);
  assert.equal(normalZoomLevel(99), MAX_ZOOM_LEVEL);
  assert.equal(zoomPercent(0), 100);
  assert.equal(zoomPercent(1), 120);
  const path = join(fixture, "zoom.json");
  const store = createZoomStore(path);
  assert.equal(store.level(), 0);
  store.save(1.5);
  assert.equal(createZoomStore(path).level(), 1.5, "kept across launches");
  writeFileSync(path, "not json");
  assert.equal(createZoomStore(path).level(), 0, "a damaged file means the usual size");
  assert.deepEqual(scaleBounds({ x: 100, y: 50, width: 400, height: 300 }, 1), { x: 100, y: 50, width: 400, height: 300 });
  assert.deepEqual(scaleBounds({ x: 100, y: 50, width: 400, height: 300 }, 1.2), { x: 120, y: 60, width: 480, height: 360 });
  assert.deepEqual(scaleBounds({ x: 10, y: 10, width: 101, height: 100 }, 1.44), { x: 14, y: 14, width: 146, height: 144 }, "edges round, not sizes");
  assert.equal(scaleBounds(null, 1.2), null);
});

// --- #214 Copy and the right-click menu ---------------------------------------

test("a reply copies as its answer's Markdown; a conversation as messages and answers without work", () => {
  const turn = [
    { id: 1, role: "THINKING", text: "hmm", turnId: "t" }, { id: 2, role: "EDITH", text: "Let me look.", turnId: "t" },
    { id: 3, role: "STEP", label: "Reading · a.md", turnId: "t" }, { id: 4, role: "EDITH", text: "## Result\n\n- **one**\n- two", turnId: "t" },
  ];
  assert.equal(replyMarkdown(turn), "## Result\n\n- **one**\n- two", "interim text before a step is work, not answer");
  assert.equal(replyMarkdown([{ id: 5, role: "STEP", label: "x" }]), "");
  const groups = [
    { entry: { id: 0, role: "YOU", text: "Compare **A** and B" } }, { turnId: "t", entries: turn },
    { entry: { id: 9, role: "SYSTEM", text: "Stopped." } }, { entry: { id: 10, role: "RUN REPORT", text: "Nightly ran." } },
    { entry: { id: 11, role: "EDITH", text: "Resumed reply" } },
  ];
  assert.equal(conversationMarkdown(groups, { author: "Scout" }),
    "### You\n\nCompare **A** and B\n\n### Scout\n\n## Result\n\n- **one**\n- two\n\n### Run report\n\nNightly ran.\n\n### Scout\n\nResumed reply");
  assert.equal(conversationMarkdown([]), "");
});

test("the right-click menu offers spelling, link, clipboard and selection items, and nothing that navigates", () => {
  const done = [];
  const actions = { replaceMisspelling: (word) => done.push(["replace", word]), addToDictionary: (word) => done.push(["add", word]), copyText: (text) => done.push(["copy", text]) };
  const field = contextMenuTemplate({ isEditable: true, misspelledWord: "teh", dictionarySuggestions: ["the", "ten"], editFlags: { canCut: false, canCopy: false, canPaste: true, canSelectAll: true } }, actions);
  assert.deepEqual(field.map((item) => item.label ?? item.type), ["the", "ten", "Add to dictionary", "separator", "Cut", "Copy", "Paste", "separator", "Select all"]);
  assert.equal(field.find((item) => item.label === "Cut").enabled, false);
  assert.equal(field.find((item) => item.label === "Paste").enabled, true);
  field[0].click(); field[2].click();
  assert.deepEqual(done, [["replace", "the"], ["add", "teh"]]);
  const noSuggestions = contextMenuTemplate({ isEditable: true, misspelledWord: "qzx", dictionarySuggestions: [] }, actions);
  assert.equal(noSuggestions[0].enabled, false);
  const link = contextMenuTemplate({ linkURL: "https://example.com/a", selectionText: "" }, actions);
  assert.deepEqual(link.map((item) => item.label), ["Copy link address"]);
  link[0].click();
  assert.deepEqual(done.at(-1), ["copy", "https://example.com/a"]);
  assert.deepEqual(contextMenuTemplate({ selectionText: "some words" }, actions).map((item) => item.role), ["copy"]);
  assert.deepEqual(contextMenuTemplate({ selectionText: "   " }, actions), []);
  assert.deepEqual(contextMenuTemplate({}, actions), []);
  assert.deepEqual(contextMenuTemplate({ misspelledWord: "teh", dictionarySuggestions: ["the"] }, actions), [], "spelling only where text can be typed");
  const every = [...field, ...link];
  for (const item of every) assert.doesNotMatch(String(item.label ?? item.role ?? item.type), /open|go to|navigate|back|forward|reload|inspect/i);
});

// --- #215 Files a reply wrote --------------------------------------------------

test("tool results name the files they created, changed, moved, copied or saved", () => {
  const file = join(workspace, "report.csv");
  assert.deepEqual(filesFromResult({ path: file, action: "file_created" }), [{ path: file, kind: "created" }]);
  assert.deepEqual(filesFromResult({ path: file, action: "modified" }), [{ path: file, kind: "changed" }]);
  assert.deepEqual(filesFromResult({ source: "a", destination: file, action: "moved" }), [{ path: file, kind: "moved" }]);
  assert.deepEqual(filesFromResult({ source: "a", destination: file, action: "copied" }), [{ path: file, kind: "copied" }]);
  assert.deepEqual(filesFromResult({ saved_path: file, url: "https://example.com/r.pdf" }), [{ path: file, kind: "saved" }]);
  assert.deepEqual(filesFromResult({ path: file, action: "unchanged" }), []);
  assert.deepEqual(filesFromResult({ path: file, action: "file_created", error: "denied" }), [], "a failure wrote nothing");
  assert.deepEqual(filesFromResult({ path: "relative/report.csv", action: "file_created" }), [], "only full paths");
  assert.deepEqual(filesFromResult({ stdout: "wrote report.csv", exit_code: 0 }), []);
  assert.deepEqual(filesFromResult(null), []);
});

test("a chat's file record gives each reply's files ids, bounded, and resolves only ids it gave", () => {
  const record = createFileRecord({ maxPerRun: 2, maxRecorded: 3 });
  const path = (name) => join(workspace, name);
  record.startRun();
  record.add({ path: path("a.txt"), action: "file_created" });
  record.add({ path: path("a.txt"), action: "modified" });
  record.add({ path: path("b.txt"), action: "modified" });
  record.add({ path: path("c.txt"), action: "modified" });
  const first = record.finishRun();
  assert.deepEqual(first.files.map(({ name, kind }) => [name, kind]), [["a.txt", "created"], ["b.txt", "changed"]], "created, then changed, is created");
  assert.equal(first.more, 1);
  assert.equal(first.files[0].folder, workspace);
  assert.equal(record.pathOf(first.files[0].id), path("a.txt"));
  assert.equal(record.pathOf(999), null);
  assert.equal(record.pathOf("1"), null);
  record.startRun();
  record.add({ path: path("d.txt"), action: "file_created" });
  record.add({ path: path("e.txt"), action: "file_created" });
  const second = record.finishRun();
  assert.equal(record.pathOf(first.files[0].id), null, "the oldest is forgotten past the limit");
  assert.equal(record.pathOf(second.files[1].id), path("e.txt"));
  record.startRun();
  assert.deepEqual(record.finishRun(), { files: [], more: 0 });
  record.clear();
  assert.equal(record.pathOf(second.files[1].id), null);
});

const callsWith = (...entries) => finishReply({ role: "assistant", content: null, tool_calls: entries.map(([name, args], index) => ({
  id: `call-${index}-${Math.random().toString(36).slice(2)}`, type: "function", function: { name, arguments: JSON.stringify(args) } })) }, "tool_calls");

test("a reply that writes a file sends it with the run, and only that chat's record resolves it (#215)", async () => {
  const events = [];
  const ui = createDesktopUI((event) => events.push(event));
  const replies = [callsWith(["edit_file", { path: "summary.md", old_str: "", new_str: "# Summary\n" }]), final("Saved summary.md.")];
  const agent = createAgent(ui, { executeLlmCall: async () => replies.shift(), loadCustomTools: async () => [] });
  await agent.start();
  await agent.submit("write a summary");
  const filesAt = events.findIndex((event) => event.type === "turn-files");
  assert(filesAt >= 0, "the run reports its files");
  assert.equal(events.slice(filesAt + 1).find((event) => event.type === "finished")?.type, "finished", "files come before the run's end");
  const [file] = events[filesAt].files;
  assert.deepEqual({ name: file.name, kind: file.kind }, { name: "summary.md", kind: "created" });
  assert.ok(!("path" in file), "the event carries no path");
  assert.equal(ui.recordedFile(file.id), join(workspace, "summary.md"));
  assert.ok(existsSync(ui.recordedFile(file.id)));
  assert.equal(createDesktopUI(() => {}).recordedFile(file.id), null, "another chat's record does not know it");
  // The store puts the files on the finished turn.
  let chat = createChat("chat-aaaaaaaaaaaa");
  for (const event of events) chat = applyChatEvent(chat, event, 1);
  const turn = Object.values(chat.turns).at(-1);
  assert.deepEqual(turn.files.files.map((item) => item.name), ["summary.md"]);
  // The replay keeps it, so switching back shows the files again.
  const buffer = createReplayBuffer();
  events.forEach((event, index) => buffer.push({ ...event, chatId: "chat-aaaaaaaaaaaa", seq: index + 1 }));
  assert(buffer.view().events.some((event) => event.type === "turn-files"));
  agent.quit();
});

test("the renderer keeps turn files as bounded plain data", () => {
  const view = turnFilesView({ files: [{ id: 1, name: "a.txt", folder: "C:\\x", kind: "created", path: "C:\\x\\a.txt" }, { id: "2", name: "b" }, { id: 3, name: "c", kind: "weird" }, null], more: 4 });
  assert.deepEqual(view, { files: [{ id: 1, name: "a.txt", folder: "C:\\x", kind: "created" }, { id: 3, name: "c", folder: "", kind: "changed" }], more: 4 });
  assert.equal(turnFilesView({ files: Array.from({ length: 30 }, (_, index) => ({ id: index + 1, name: `f${index}` })) }).files.length, 20);
  let chat = applyChatEvent(createChat("chat-bbbbbbbbbbbb"), { type: "turn-files", files: [{ id: 1, name: "a" }] }, 1);
  assert.deepEqual(chat.turns, {}, "outside a run it is ignored");
  chat = applyChatEvent(applyChatEvent(chat, { type: "run-start", seq: 1 }, 1), { type: "turn-files", files: [] }, 2);
  assert.equal(Object.values(chat.turns)[0].files, undefined, "an empty list adds nothing");
});

test("Settings, Tools and folders lists Downloads and Outputs among Orion's own folders", () => {
  assert.equal(FOLDERS.downloads, join(CONFIG_DIR, "downloads"));
  assert.equal(FOLDERS.outputs, join(CONFIG_DIR, "outputs"));
  const settings = readFileSync(join(originalCwd, "src/desktop/renderer/SettingsPanel.jsx"), "utf8");
  assert.match(settings, /\['downloads', 'Downloads'\], \['outputs', 'Outputs'\]/);
});

test("main reveals only recorded files and opens only the chat's own folder (#215)", async () => {
  const main = readFileSync(join(originalCwd, "src/desktop/main.js"), "utf8");
  const reveal = main.slice(main.indexOf("handle('chats:reveal-file'"), main.indexOf("handle('chats:reveal-file'") + 700);
  assert.match(reveal, /ui\.recordedFile\?\.\(fileId\)/, "the path comes from the chat's record");
  assert.match(reveal, /shell\.showItemInFolder\(path\)/);
  assert.doesNotMatch(reveal, /openPath|openExternal/, "a written file is never opened");
  const folder = main.slice(main.indexOf("handle('chats:open-directory'"), main.indexOf("handle('chats:open-directory'") + 400);
  assert.match(folder, /chats\.get\(chatId\)\.agent\.directory \|\| process\.cwd\(\)/);
  const { methodForChannel } = await import(new URL("../src/desktop/ipc/index.js", import.meta.url));
  assert.deepEqual(methodForChannel("chats:reveal-file").params.map((param) => [param.name, param.check]),
    [["chatId", ["string", { pattern: "CHAT_ID" }]], ["fileId", ["integer", { min: 1 }]]], "the window sends a chat id and a file id, never a path");
});

// --- #219 Help ---------------------------------------------------------------

// A small docs/ folder and its README.md index, as an installed copy has them.
function writeManual(root) {
  const docs = join(root, "docs");
  mkdirSync(docs, { recursive: true });
  writeFileSync(join(root, "README.md"), "# Orion\n\nSee [Bots](docs/bots.md) first.\n\n## Documentation\n\n- [Schedules](docs/scheduled-tasks.md)\n- [Bots](docs/bots.md)\n");
  writeFileSync(join(docs, "scheduled-tasks.md"), "# Scheduled tasks\r\n\r\nTasks run on a schedule while Orion is open.\r\n\r\n## Moving a task\r\n\r\nEdit its time on the Schedule page, or see [Bots](bots.md#run-now).\r\n\r\n```\r\n## not a heading\r\nedith schedule run 3\r\n```\r\n");
  writeFileSync(join(docs, "bots.md"), "# Bots\n\nA bot keeps doing one job.\n\n## Run now\n\nStarts the bot. Its schedule stays.\n\n### Details\n\nNone.\n");
  writeFileSync(join(docs, "microsoft-365.md"), "# Microsoft 365\n\n<!-- a maintainer note -->\nSign in from Settings.\n");
  writeFileSync(join(docs, "commands.md"), "# Commands\n\n## /generated\n\nFrom the catalog.\n");
  writeFileSync(join(docs, "Not A Topic.md"), "# Ignored\n");
  return docs;
}

test("a docs file is a topic: its title line, its ## headings, local links as text, comments left out", () => {
  const topic = parseDoc("scheduled-tasks", "# Scheduled tasks\r\n\r\nIntro.\r\n\r\n<!-- note -->\r\n## Moving a task\r\n\r\nSee [Bots](bots.md#run-now) and [the site](https://agent.ascii.computer).\r\n\r\n### Deeper\r\n\r\n```\r\n## code [x](y.md)\r\n```");
  assert.equal(topic.title, "Scheduled tasks");
  assert.equal(topic.markdown, "Intro.\n\n### Moving a task\n\nSee Bots and [the site](https://agent.ascii.computer).\n\n#### Deeper\n\n```\n## code [x](y.md)\n```");
  assert.match(topic.raw, /^# Scheduled tasks\n\nIntro\.\n\n## Moving a task/);
  assert.doesNotMatch(topic.raw, /note/);
  assert.equal(parseDoc("untitled", "Just text.").title, "untitled");
  // Prose wrapped at about 80 columns reads as one paragraph; columns, list
  // items and code keep their lines (the commands topic's help text).
  const long = "Restore idle history without running saved operations. --here explicitly";
  assert.deepEqual(joinWrapped([long, "accepts a different workspace.", "", "Ctrl+N             New bot that is long enough to count",
    "Ctrl+B             Show or hide", `${long}`, "- a list item", "```", `${long}`, "next code line", "```"]),
  [`${long} accepts a different workspace.`, "", "Ctrl+N             New bot that is long enough to count", "Ctrl+B             Show or hide",
    long, "- a list item", "```", long, "next code line", "```"]);
});

test("Help lists the docs files in the index's order, narrows them to what mentions the words, and reads only listed topics", () => {
  const dir = writeManual(join(fixture, "manual"));
  const all = helpTopics("", { dir });
  assert.deepEqual(all.map((topic) => topic.id), ["commands", "scheduled-tasks", "bots", "microsoft-365"],
    "the index order, then the rest; docs/commands.md and names that are not ids are left out");
  assert.deepEqual(all[1].headings, ["Moving a task"]);
  assert.equal(all.find((topic) => topic.id === "commands").headings.includes("/generated"), false, "commands come from the catalog");
  const found = helpTopics("schedule", { dir });
  assert.deepEqual(found.map((topic) => topic.id), ["commands", "scheduled-tasks", "bots"]);
  assert.deepEqual(found.find((topic) => topic.id === "commands").headings.filter((heading) => heading.startsWith("/schedule")).length, 1);
  assert.deepEqual(found.find((topic) => topic.id === "bots").headings, ["Run now"], "the heading whose text mentions it");
  assert.deepEqual(helpTopics("no such words anywhere", { dir }), []);
  assert.equal(helpTopic("bots", { dir }).title, "Bots");
  assert.doesNotMatch(helpTopic("microsoft-365", { dir }).markdown, /maintainer note/);
  for (const bad of ["../README", "../README.md", "C:\\Windows\\win.ini", "BOTS", "commands.md", "", "nope", 7, null]) {
    assert.throws(() => helpTopic(bad, { dir }), /Unknown help topic/, String(bad));
  }
  assert.equal(findTopic("sched", { dir })?.id, "scheduled-tasks");
  assert.equal(findTopic("Bots", { dir })?.id, "bots");
  assert.equal(findTopic("run now", { dir })?.id, "bots", "a heading finds its topic");
  assert.equal(findTopic("zebra", { dir }), null);
  // Without a manual, Help still has the commands.
  assert.deepEqual(helpTopics("", { dir: join(fixture, "missing") }).map((topic) => topic.id), ["commands"]);
  // A file that changes is read again.
  writeFileSync(join(dir, "bots.md"), "# Bots, renamed\n\n## Run now\n\nText.\n");
  assert.equal(helpTopic("bots", { dir }).title, "Bots, renamed");
});

test("the commands topic leaves out terminal-only commands in the desktop, and the real manual reads", () => {
  assert.doesNotMatch(commandsTopic().markdown, /### \/exit|### \/update/);
  assert.match(commandsTopic({ desktop: false }).markdown, /### \/bye {2}\/exit {2}\/quit/);
  const real = helpTopics("");
  // The user guide first, then the commands and the manual, then the pages for administrators (#758).
  const firstReference = real.findIndex((topic) => topic.section !== "guide");
  assert.ok(firstReference >= 7, "the guide's pages come first");
  assert.deepEqual(real.slice(firstReference, firstReference + 3).map((topic) => topic.id), ["commands", "desktop", "providers"]);
  const firstAdmin = real.findIndex((topic) => topic.section === "admin");
  assert.ok(real.slice(firstAdmin).every((topic) => topic.section === "admin"), "the administrators' pages come last");
  for (const id of ["configuration", "terminal", "maintaining", "deploying", "files"]) assert.equal(real.find((topic) => topic.id === id)?.section, "admin", id);
  // An internal planning document is not in Help at all (#758, owner decision on #960).
  assert.equal(real.some((topic) => topic.id === "github-releases-plan"), false, "the GitHub releases plan is not listed");
  assert.equal(helpTopics("GitHub Pages").some((topic) => topic.id === "github-releases-plan"), false, "nor found by a search");
  assert.throws(() => helpTopic("github-releases-plan"), /Unknown help topic/, "nor opened");
  assert.equal(findTopic("github-releases-plan")?.id === "github-releases-plan", false);
  for (const card of HELP_CARDS) assert.equal(real.find((topic) => topic.id === card.id)?.section, "guide", `the ${card.title} card has its guide`);
  assert(real.length >= 12, "docs/ has its topics");
  assert(real.find((topic) => topic.id === "desktop").headings.includes("Keyboard shortcuts"));
  const notebook = helpTopics("notebook");
  assert(notebook.length < real.length && notebook.some((topic) => topic.id === "bots-and-schedules"));
  assert.match(helpTopic("desktop").markdown, /\| Ctrl\+N \| New bot \|/, "the manual lists the desktop shortcuts");
  assert.equal(findTopic("keyboard")?.id, "desktop");
  assert.equal(findTopic("configuration")?.id, "configuration");
});

test("the user guide comes first in its index's order, and a page marked for administrators comes last (#758)", () => {
  const root = join(fixture, "guided");
  const dir = writeManual(root);
  mkdirSync(join(dir, "guide"), { recursive: true });
  writeFileSync(join(dir, "guide", "README.md"), "# User guide\n\n- [Second first](second.md)\n- [First](first.md)\n");
  writeFileSync(join(dir, "guide", "first.md"), "# First steps\n\nRead [Bots](../bots.md).\n\n## Start\n\nType.\n");
  writeFileSync(join(dir, "guide", "second.md"), "# Second\n\nMore.\n");
  writeFileSync(join(dir, "guide", "bots.md"), "# A guide that takes a docs file's id\n");
  writeFileSync(join(dir, "guide", "extra.md"), "# Extra\n\nNot in the index.\n");
  writeFileSync(join(dir, "maintaining.md"), "# Maintaining\n\n<!-- help: administrators -->\n\nFor people who change Orion.\n");
  writeFileSync(join(dir, "plan.md"), "# A plan\n\n<!-- help: none -->\n\nInternal planning, not for Help.\n");
  writeFileSync(join(dir, "guide", "draft.md"), "# Draft guide\n\n<!-- help: none -->\n\nNot yet.\n");
  const all = helpTopics("", { dir });
  assert.deepEqual(all.map((topic) => [topic.id, topic.section]), [
    ["second", "guide"], ["first", "guide"], ["extra", "guide"],
    ["commands", "reference"], ["scheduled-tasks", "reference"], ["bots", "reference"], ["microsoft-365", "reference"],
    ["maintaining", "admin"],
  ], "the guide's index order, then the rest; a guide never takes a docs file's id");
  const first = helpTopic("first", { dir });
  assert.equal(first.title, "First steps");
  assert.equal(first.markdown, "Read Bots.\n\n### Start\n\nType.", "a link to another page reads as its text");
  assert.doesNotMatch(helpTopic("maintaining", { dir }).markdown, /help: administrators/);
  assert.equal(findTopic("first", { dir })?.id, "first");
  assert.equal(findTopic("bots", { dir })?.id, "bots");
  assert.deepEqual(helpTopics("type", { dir }).map((topic) => topic.id), ["first"]);
  assert.throws(() => helpTopic("guide/first", { dir }), /Unknown help topic/);
  assert.throws(() => helpTopic("README", { dir }), /Unknown help topic/);
  assert.throws(() => helpTopic("plan", { dir }), /Unknown help topic/, "a page marked help: none is not in Help");
  assert.deepEqual(helpTopics("planning", { dir }), []);
});

test("Help's home: the six cards whose guides exist, the other guides, the reference, and the administrators' pages apart", () => {
  const topics = [
    { id: "research", title: "Ask for research", section: "guide" }, { id: "getting-started", title: "Getting started", section: "guide" },
    { id: "commands", title: "Commands", section: "reference" }, { id: "shortcuts", title: "Keyboard shortcuts", section: "reference" },
    { id: "about-the-demo", title: "About the demo" }, { id: "maintaining", title: "Maintaining Orion", section: "admin" },
  ];
  const home = helpHome(topics);
  assert.deepEqual(home.cards.map((card) => card.id), ["research"], "a card needs its guide");
  assert.deepEqual(home.guides.map((topic) => topic.id), ["getting-started"]);
  assert.deepEqual(home.reference.map((topic) => topic.id), ["commands", "shortcuts", "about-the-demo"], "no section is reference");
  assert.deepEqual(home.admin.map((topic) => topic.id), ["maintaining"]);
  assert.deepEqual(HELP_CARDS.map((card) => card.id), ["research", "use-a-website", "inbox-every-morning", "teach-a-procedure", "undo-something", "what-it-can-see"]);
  assert.deepEqual(topicGroups(topics).map((group) => [group.title, group.topics.length]), [["Guides", 2], ["Reference", 3], ["For administrators and developers", 1]]);
  assert.deepEqual(topicGroups([]), []);
  assert.deepEqual(helpHome(null), { cards: [], guides: [], reference: [], admin: [] });
});

test("the Help page's shortcuts topic joins the list after the commands, when the search mentions it", () => {
  const list = [{ id: "commands", title: "Commands", headings: [] }, { id: "bots", title: "Bots", headings: [] }];
  assert.deepEqual(withShortcutsTopic(list).map((topic) => topic.id), ["commands", "shortcuts", "bots"]);
  assert.deepEqual(withShortcutsTopic(list, "sidebar").map((topic) => topic.id), ["commands", "shortcuts", "bots"]);
  assert.deepEqual(withShortcutsTopic(list, "zebra").map((topic) => topic.id), ["commands", "bots"]);
  assert.deepEqual(withShortcutsTopic([], "").map((topic) => topic.id), ["shortcuts"]);
});

test("/help and /docs in the desktop open Help and add nothing to the conversation (#219)", async () => {
  const events = [];
  const ui = createDesktopUI((event) => events.push(event));
  const agent = createAgent(ui, { executeLlmCall: async () => final(), loadCustomTools: async () => [] });
  await agent.start();
  const before = events.length;
  await agent.submit("/help");
  await agent.submit("/docs bots");
  await agent.submit("/docs where are debug packs");
  await agent.submit("/docs");
  const after = events.slice(before);
  assert.deepEqual(after.filter((event) => event.type === "open-help").map(({ topic, query }) => ({ topic, query })), [
    { topic: "commands", query: "" }, { topic: "bots-and-schedules", query: "" }, { topic: null, query: "where are debug packs" }, { topic: null, query: "" },
  ]);
  assert.deepEqual(after.filter((event) => event.type === "message"), [], "no message joins the conversation");
  // A replay does not reopen Help.
  const buffer = createReplayBuffer();
  after.forEach((event, index) => buffer.push({ ...event, chatId: "chat-aaaaaaaaaaaa", seq: index + 1 }));
  assert(!buffer.view().events.some((event) => event.type === "open-help"));
  agent.quit();
});

test("the terminal's /docs lists the topics and shows one; /help keeps its text", async () => {
  const notices = [];
  const ui = { viewMode: "splash" };
  for (const name of ["setMeta", "setState", "focusInput", "activity", "follow", "append", "cancelModal", "close", "showSplash"]) ui[name] = () => {};
  ui.message = () => ({});
  ui.notice = (title, text) => { notices.push([title, text]); return Promise.resolve(false); };
  ui.enterConversation = () => {}; ui.reset = () => {};
  const agent = createAgent(ui, { executeLlmCall: async () => final(), loadCustomTools: async () => [] });
  await agent.start();
  await agent.submit("/docs");
  const [title, index] = notices.at(-1);
  assert.equal(title, "Docs");
  assert.match(index, /Manual topics:/);
  assert.match(index, /bots-and-schedules\s+Bots and scheduled tasks/);
  assert.ok(index.length < 10_000, "an index, not the whole manual");
  await agent.submit("/docs keyboard");
  assert.equal(notices.at(-1)[0], "Desktop app", "a heading finds its topic");
  assert.match(notices.at(-1)[1], /^# Desktop app\n[\s\S]*## Keyboard shortcuts/);
  await agent.submit("/docs zebra-giraffe");
  assert.match(notices.at(-1)[1], /No topic matches "zebra-giraffe"/);
  await agent.submit("/help");
  assert.deepEqual(notices.at(-1), ["Orion help", HELP_TEXT]);
  agent.quit();
});

test("the website demo stubs the two Help methods", () => {
  assert.deepEqual(demoHelpTopics("").map((topic) => topic.id), ["commands", "about-the-demo"]);
  assert.deepEqual(demoHelpTopics("schedule").map((topic) => [topic.id, topic.headings]), [["commands", ["/schedule"]], ["about-the-demo", ["Scheduled tasks"]]]);
  assert.equal(demoHelpTopic("commands").title, "Commands");
  assert.throws(() => demoHelpTopic("../README"), /Unknown help topic/);
});

test("while busy, /stop stops, known commands are refused and other text is a correction", () => {
  assert.equal(busyInputAction("/stop", COMMAND_DETAILS), "stop");
  assert.equal(busyInputAction("  /STOP ", COMMAND_DETAILS), "stop");
  assert.equal(busyInputAction("/new", COMMAND_DETAILS), "refuse");
  assert.equal(busyInputAction("/skills run x y", COMMAND_DETAILS), "refuse");
  assert.equal(busyInputAction("use the other file", COMMAND_DETAILS), "update");
  assert.equal(busyInputAction("/home/me/report.txt is the right one", COMMAND_DETAILS), "update");
});

test("slash suggestions: only while typing the command word, and only /stop while busy", () => {
  const commands = [{ command: "/save" }, { command: "/sessions" }, { command: "/stop" }];
  assert.deepEqual(commandSuggestions("/s", commands, false).map((item) => item.command), ["/save", "/sessions", "/stop"]);
  assert.deepEqual(commandSuggestions("/s", commands, true).map((item) => item.command), ["/stop"]);
  assert.deepEqual(commandSuggestions("/save now", commands, false), []);
  assert.deepEqual(commandSuggestions("hello", commands, false), []);
});
