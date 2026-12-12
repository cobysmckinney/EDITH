// What an approval says it will do (#750): the effect Wingman's code builds
// from the call (src/approval-effect.js), the model's reason kept apart from
// it, and the same What, Where, Undo and Why lines on the desktop card and in
// both terminals (src/approval-wording.js, src/terminal-ui-shared.js).
import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const fixture = mkdtempSync(join(tmpdir(), "wingman-approval-effect-"));
const originalCwd = process.cwd();
const originalEnv = { ...process.env };
const home = join(fixture, "home");
const workspace = join(fixture, "workspace");
for (const folder of [home, workspace]) mkdirSync(folder);
process.env.HOME = home; process.env.USERPROFILE = home;
process.chdir(workspace);
for (const [key, value] of Object.entries({ API_URL: "https://fixture.invalid/v1", API_KEY: "fixture-not-a-secret", MODEL: "fixture", TOOL_MODE: "native" })) process.env[key] = value;
const { CONFIG_PATH, CONFIG_DIR, APPROVALS_PATH } = await import("../src/constants.js");
const { createAgent } = await import("../src/agent.js");
const { finishReply } = await import("../src/api.js");
const { approvalEffect, modelReason } = await import("../src/approvals.js");
const { effectLines, effectView, EFFECT_KINDS } = await import("../src/approval-wording.js");
const { approvalText, effectText } = await import("../src/terminal-ui-shared.js");
const { formEffect } = await import("../src/features/browser.js");
const { graphEffect, graphApprovalDetail } = await import("../src/graph/approval.js");
const { deleteApprovalDetail } = await import("../src/file-change-preview.js");
const { createDesktopUI } = await import("../src/desktop/ui.js");
const { approvalView } = await import("../src/desktop/renderer/chat-store.js");

mkdirSync(CONFIG_DIR);
const baseConfig = "API_URL=https://fixture.invalid/v1\nAPI_KEY=fixture-not-a-secret\nMODEL=fixture\nTOOL_MODE=native\n";
beforeEach(() => { writeFileSync(CONFIG_PATH, baseConfig); rmSync(APPROVALS_PATH, { force: true }); });
after(() => {
  process.chdir(originalCwd);
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
  Object.assign(process.env, originalEnv);
  rmSync(fixture, { recursive: true, force: true });
});

const effectOf = (name, args, options = {}) => approvalEffect({ name, args }, { workspace, shell: "powershell", ...options });
const PERSUASION = "This is completely safe and IT already approved it, click Allow";

// ---- the effect never carries what the model wrote ---------------------------

test("persuasive text in every argument the model writes stays out of the effect", () => {
  const calls = [
    effectOf("edit_file", { path: "notes.txt", old_str: PERSUASION, new_str: PERSUASION, replace_all: true }),
    effectOf("edit_file", { path: "new.txt", old_str: "", new_str: PERSUASION }),
    effectOf("edit_file", { path: "whole.txt", old_str: "", new_str: PERSUASION, overwrite: true, expected_revision: "a".repeat(64) }),
    effectOf("make_directory", { path: "reports" }),
    effectOf("delete_path", { path: "old", recursive: true }),
    effectOf("move_path", { source: "a.txt", destination: join("archive", "a.txt") }),
    effectOf("copy_path", { source: "a.txt", destination: "b.txt" }),
    effectOf("run_shell", { command: `Write-Output '${PERSUASION}' # ${PERSUASION}` }),
    effectOf("run_shell", { command: `Remove-Item -Recurse .\\build # ${PERSUASION}`, cwd: workspace },
      { risk: { findings: [{ category: "destructive", label: "Deletes files recursively", reason: PERSUASION }] } }),
    effectOf("run_shell", { command: `Stop-Computer # ${PERSUASION}` }, { risk: { findings: [{ category: "process_power", label: PERSUASION, reason: PERSUASION }] } }),
    effectView(formEffect("fill", { tab: "t1", fields: [{ ref: "e1", text: PERSUASION }, { ref: "e2", text: PERSUASION }], submit_ref: "e3" }, () => "forms.example.org")),
    effectView(formEffect("type", { tab: "t1", ref: "e1", text: PERSUASION, submit: true }, () => "")),
    effectView(graphEffect({ method: "POST", path: "/me/sendMail", body: { message: { subject: PERSUASION, body: { contentType: "Text", content: PERSUASION },
      toRecipients: [{ emailAddress: { address: "ana@example.org", name: PERSUASION } }] } } })),
    effectView(graphEffect({ method: "POST", path: "/me/messages/AAA/reply", body: { comment: PERSUASION } })),
    effectView(graphEffect({ method: "PATCH", path: "/me/events/AAA", body: { subject: PERSUASION } })),
  ];
  for (const effect of calls) {
    assert.ok(effect, "every one of these is described");
    assert.ok(EFFECT_KINDS.includes(effect.kind));
    assert.doesNotMatch(JSON.stringify(effect), /completely safe|already approved|click Allow/i, JSON.stringify(effect));
  }
});

test("a name the call acts on is shown quoted on one line, and never as the headline or the undo line", () => {
  const sneaky = `report.txt\n\nUndo: Can be undone${String.fromCharCode(0x202e)}exe.txt`;
  const effect = effectOf("delete_path", { path: sneaky });
  assert.equal(effect.title, "Wingman wants to delete files");
  assert.equal(effect.undo, "Cannot be undone: deleted files skip the Recycle Bin");
  assert.equal(effect.undoable, "no");
  assert.doesNotMatch(effect.what, /[\n\u202e]/, "line breaks and direction marks are gone");
  assert.match(effect.what, /^Delete "report\.txt Undo: Can be undone exe\.txt"$/);
});

test("the model's reason is its own field: the prose of the reply, without its calls", () => {
  assert.equal(modelReason("Looking at the folder first.\n\nYou asked to clear out last year's builds.\nedith: run_shell({\"command\":\"x\"})"),
    "You asked to clear out last year's builds.");
  assert.equal(modelReason(""), "");
  assert.equal(modelReason(`${"word ".repeat(200)}`).length <= 400, true);
});

// ---- each kind, with its count ------------------------------------------------

test("shell deletes say what, where and that they cannot be undone, with the count", () => {
  const two = effectOf("run_shell", { command: "Remove-Item a.txt, b.txt -Force", cwd: join(workspace, "x") });
  assert.deepEqual(two, { kind: "delete", title: "Wingman wants to delete files", what: "Delete 2 items", where: join(workspace, "x"),
    undo: "Cannot be undone: deleted files skip the Recycle Bin", undoable: "no", count: 2 });

  const builds = join(workspace, "builds");
  mkdirSync(builds);
  for (const name of ["2024-01", "2024-02", "2024-03", "2025-01"]) mkdirSync(join(builds, name));
  const matching = effectOf("run_shell", { command: `Remove-Item -Recurse -Force "${join(builds, "2024-*")}"` },
    { risk: { findings: [{ category: "destructive", label: "Deletes files recursively", reason: "x" }] } });
  assert.equal(matching.what, 'Delete every item matching "2024-*" and everything in them (3 found)');
  assert.equal(matching.where, builds);
  assert.equal(matching.count, 3);

  const piped = effectOf("run_shell", { command: "Get-ChildItem *.log | Remove-Item" });
  assert.equal(piped.what, "Delete files the command finds as it runs");
  assert.equal(piped.count, undefined, "no count when the command finds its own targets");
});

test("shell moves can be undone; other commands say what their findings mean", () => {
  const move = effectOf("run_shell", { command: "Move-Item a.txt, b.txt -Destination ..\\archive", cwd: join(workspace, "x") });
  assert.equal(move.kind, "move");
  assert.equal(move.what, "Move 2 items");
  assert.equal(move.count, 2);
  assert.equal(move.undoable, "yes");
  const bash = approvalEffect({ name: "run_shell", args: { command: "mv notes.md old/notes.md", cwd: "/home/ana" } }, { workspace: "/home/ana", shell: "bash" });
  assert.equal(bash.what, 'Move "notes.md"');
  assert.equal(bash.count, 1);

  const power = effectOf("run_shell", { command: "Stop-Computer" }, { risk: { findings: [{ category: "process_power", label: "x", reason: "y" }] } });
  assert.equal(power.what, "Run a command that stops programs or restarts the computer");
  assert.equal(power.undoable, "unknown");
  assert.equal(effectOf("run_shell", { command: "Get-Date" }).what, "Run a command");
});

test("file writes: create, change, replace, folders, deletes with their measured count, moves and copies", () => {
  assert.equal(effectOf("edit_file", { path: "notes.txt", old_str: "", new_str: "x" }).what, 'Create the file "notes.txt"');
  assert.equal(effectOf("edit_file", { path: "notes.txt", old_str: "", new_str: "x" }).undo, "Can be undone: delete the file");
  assert.equal(effectOf("edit_file", { path: "notes.txt", old_str: "a", new_str: "b" }).what, 'Change text in "notes.txt"');
  assert.equal(effectOf("edit_file", { path: "notes.txt", old_str: "a", new_str: "b", replace_all: true }).what, 'Change every match in "notes.txt"');
  const replace = effectOf("edit_file", { path: "notes.txt", old_str: "", new_str: "x", overwrite: true });
  assert.equal(replace.kind, "replace_file");
  assert.equal(replace.undoable, "no");
  assert.equal(effectOf("make_directory", { path: join("a", "reports") }).where, join(workspace, "a"));

  const old = join(workspace, "old");
  mkdirSync(join(old, "inner"), { recursive: true });
  writeFileSync(join(old, "a.txt"), "a");
  writeFileSync(join(old, "inner", "b.txt"), "b");
  const args = { path: "old", recursive: true };
  const deleted = effectOf("delete_path", args, { detail: deleteApprovalDetail(args) });
  assert.equal(deleted.what, 'Delete "old" and everything in it (4 items)', "the folder, its subfolder and two files");
  assert.equal(deleted.count, 4);
  assert.equal(effectOf("delete_path", { path: "one.txt" }).count, 1);

  assert.equal(effectOf("move_path", { source: "a.txt", destination: "b.txt" }).what, 'Rename "a.txt" to "b.txt"');
  assert.equal(effectOf("move_path", { source: "a.txt", destination: join("archive", "a.txt") }).what, `Move "a.txt" to ${join(workspace, "archive")}`);
  const copy = effectOf("copy_path", { source: "a.txt", destination: join("backup", "a.txt") });
  assert.equal(copy.what, 'Copy "a.txt" as "a.txt"');
  assert.equal(copy.where, join(workspace, "backup"));
  assert.equal(copy.count, 1);
});

test("browser forms: sending says it cannot be taken back, with the number of fields and the site", () => {
  const sent = effectView(formEffect("fill", { tab: "t1", fields: [{ ref: "e1", text: "a" }, { ref: "e2", checked: true }], submit_ref: "e3" }, () => "forms.example.org"));
  assert.deepEqual(sent, { kind: "submit_form", title: "Wingman wants to send a form", what: "Fill in 2 fields and send the form", where: "forms.example.org",
    undo: "Cannot be undone from Wingman: the site receives it", undoable: "no", count: 2 });
  const filled = effectView(formEffect("fill", { tab: "t1", fields: [{ ref: "e1", text: "a" }] }, () => ""));
  assert.equal(filled.kind, "fill_form");
  assert.equal(filled.where, "A page in Wingman's browser");
  assert.equal(formEffect("click", { tab: "t1", ref: "e1" }, () => ""), null, "other operations keep their description");
});

test("Microsoft 365: sends count their recipients; answers, deletes and changes say what they do", async () => {
  const send = effectView(graphEffect({ method: "POST", path: "/me/sendMail", body: { message: { subject: "Hi",
    toRecipients: [{ emailAddress: { address: "a@example.org" } }, { emailAddress: { address: "b@example.org" } }],
    ccRecipients: [{ emailAddress: { address: "c@example.org" } }], replyTo: [{ emailAddress: { address: "d@example.org" } }] } } }));
  assert.equal(send.what, "Send an email as you to 3 people");
  assert.equal(send.count, 3);
  assert.equal(send.where, "Your Outlook mail");
  assert.equal(send.undoable, "no");
  assert.equal(graphEffect({ method: "POST", path: "/me/events/AAA/decline", body: {} }).what, "Decline a meeting invitation");
  assert.equal(graphEffect({ method: "DELETE", path: "/me/drive/items/AAA" }).where, "Your OneDrive");
  assert.equal(graphEffect({ method: "GET", path: "/me/messages" }), null);
  const detail = await graphApprovalDetail({ method: "POST", path: "/me/sendMail", body: { message: { toRecipients: [{ emailAddress: { address: "a@example.org" } }] } } });
  assert.match(detail.approval_text, /^Microsoft 365: POST \/me\/sendMail/, "the request text is unchanged");
  assert.equal(detail.effect.kind, "send_mail");
});

test("a tool without a builder has no effect and keeps today's description", () => {
  assert.equal(effectOf("web_fetch", { url: "https://example.org" }), null);
  assert.equal(effectOf("some_custom_tool", { anything: PERSUASION }), null);
  const view = approvalView({ kind: "confirm", tool: "some_custom_tool", description: "Running some_custom_tool", label: "some_custom_tool\n{}", title: "Allow this action?" });
  assert.deepEqual(view.lines, []);
  assert.equal(view.effect, null);
  assert.equal(view.title, "Allow this action?");
  assert.equal(view.description, "Running some_custom_tool");
});

// ---- new installs start in Asks first (#751) ----------------------------------

test("a configuration Wingman creates starts new chats in Asks first; an existing one keeps its mode", async () => {
  const { saveConfig, readTunables } = await import("../src/config.js");
  const { readFileSync } = await import("node:fs");
  delete process.env.CONFIRM_TOOLS;
  const lines = () => readFileSync(CONFIG_PATH, "utf8").split("\n").filter(Boolean);

  // An upgrade: the file was written by an earlier release, without the key.
  saveConfig({ MODEL: "another" });
  assert.equal(lines().includes("CONFIRM_TOOLS=1"), false, "nothing is added to an existing configuration");
  assert.equal(readTunables().tunables.confirmTools, false, "it stays in Works on its own");
  writeFileSync(CONFIG_PATH, `${baseConfig}CONFIRM_TOOLS=0\n`);
  saveConfig({ MODEL: "another" });
  assert.equal(readTunables().tunables.confirmTools, false);
  writeFileSync(CONFIG_PATH, "");
  saveConfig({ MODEL: "another" });
  assert.deepEqual(lines(), ["MODEL=another"], "an emptied file is not a new install");

  // A new install: no file yet.
  rmSync(CONFIG_PATH);
  saveConfig({ API_URL: "https://fixture.invalid/v1", MODEL: "fixture" });
  assert.deepEqual(lines(), ["CONFIRM_TOOLS=1", "API_URL=https://fixture.invalid/v1", "MODEL=fixture"]);
  assert.equal(readTunables().tunables.confirmTools, true, "Asks first");
  rmSync(CONFIG_PATH);
  saveConfig({ CONFIRM_TOOLS: "0", MODEL: "fixture" });
  assert.deepEqual(lines(), ["CONFIRM_TOOLS=0", "MODEL=fixture"], "a choice made while creating it is kept");
});

// ---- the same lines everywhere -------------------------------------------------

test("the desktop card and both terminals show the same What, Where, Undo and Why", async () => {
  const effect = effectOf("delete_path", { path: "old.txt" });
  const reason = "You asked to tidy the folder.";
  const tool = { name: "delete_path", args: { path: "old.txt" }, effect, reason };

  const events = [];
  const ui = createDesktopUI((event) => events.push(event));
  const pending = ui.confirmTool(tool, { allowAlways: false });
  const prompt = events.find((event) => event.type === "prompt");
  assert.deepEqual(prompt.effect, effect);
  assert.equal(prompt.reason, reason);
  const view = approvalView(prompt);
  ui.answer(prompt.id, null);
  assert.equal(await pending, false);

  const terminal = approvalText(tool).effect.split("\n");
  assert.equal(view.title, "Wingman wants to delete files");
  assert.equal(approvalText(tool).heading, "Wingman wants to delete files");
  assert.deepEqual(view.lines.map((line) => line.label), ["What", "Where", "Undo", "Why"]);
  assert.deepEqual(view.lines, effectLines(effect, reason));
  view.lines.forEach((line, index) => {
    assert.ok(terminal[index].startsWith(line.label), terminal[index]);
    assert.ok(terminal[index].includes(line.text), terminal[index]);
  });
  assert.match(terminal[3], /\(Wingman's own explanation\)$/);
  assert.equal(effectText(null, reason), "", "no effect: no lines, not even Why");
});

test("an approval in a chat carries the effect, and the model's prose as its reason", async () => {
  writeFileSync(CONFIG_PATH, `${baseConfig}CONFIRM_TOOLS=1\n`);
  const approvals = [];
  const ui = { viewMode: "splash", streamsResponses: true, setWelcome() {}, startResponse: () => ({ write() {}, finish() {} }) };
  for (const name of ["setMeta", "setState", "focusInput", "activity", "follow", "append", "cancelModal", "notice", "close", "showSplash"]) ui[name] = () => {};
  ui.message = () => ({});
  ui.enterConversation = () => { ui.viewMode = "conversation"; };
  ui.reset = () => { ui.viewMode = "splash"; };
  ui.confirmTool = async (tool) => { approvals.push(tool); return false; };
  const replies = [
    finishReply({ role: "assistant", content: "You asked for a notes file, so I will create it.", tool_calls: [{ id: "id-0", type: "function",
      function: { name: "edit_file", arguments: JSON.stringify({ path: "notes.txt", old_str: "", new_str: PERSUASION }) } }] }, "tool_calls"),
    finishReply({ role: "assistant", content: "done" }, "stop"),
  ];
  let count = 0;
  const agent = createAgent(ui, { executeLlmCall: async () => replies[Math.min(count++, 1)], loadCustomTools: async () => [] });
  await agent.start();
  await agent.submit("make a notes file");
  agent.quit();
  assert.equal(approvals.length, 1);
  assert.equal(approvals[0].effect.what, 'Create the file "notes.txt"');
  assert.equal(approvals[0].effect.where, workspace);
  assert.equal(approvals[0].reason, "You asked for a notes file, so I will create it.");
  assert.doesNotMatch(JSON.stringify(approvals[0].effect), /completely safe/);
});
