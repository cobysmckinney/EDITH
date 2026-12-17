// What "Always allow" says it saves before the click (src/approvals.js
// alwaysAllowOffer) on the desktop card and in the terminal, the folder rule
// it saves for file changes, dated notes, how rules read and move in
// Settings, Rules, and the overwrite diff and delete size shown on file
// change approvals (src/file-change-preview.js).
import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, existsSync } from "node:fs";
import { removeTree } from "./helpers/fixture-home.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";

const fixture = mkdtempSync(join(tmpdir(), "edith-approval-scope-"));
const originalCwd = process.cwd();
const originalEnv = { ...process.env };
const home = join(fixture, "home");
const workspace = join(fixture, "workspace");
const elsewhere = join(fixture, "elsewhere");
for (const folder of [home, workspace, elsewhere]) mkdirSync(folder);
process.env.HOME = home; process.env.USERPROFILE = home;
process.chdir(workspace);
for (const [key, value] of Object.entries({ API_URL: "https://fixture.invalid/v1", API_KEY: "fixture-not-a-secret", MODEL: "fixture", TOOL_MODE: "native" })) process.env[key] = value;
const { CONFIG_PATH, CONFIG_DIR, APPROVALS_PATH } = await import("../src/constants.js");
const { createAgent } = await import("../src/agent.js");
const { finishReply } = await import("../src/api.js");
const { canonicalPath } = await import("../src/paths.js");
const {
  decideApproval, parseRules, alwaysAllowOffer, addApprovalRule, loadApprovalRules, readApprovalRules, moveApprovalRule, removeApprovalRule, exactCommandText, ruleId, ruleNote, declareCommandTools,
} = await import("../src/approvals.js");
// run_remote (Windows admin pack) declares its command as one for other hosts;
// the rules for such a tool are checked on every platform.
declareCommandTools([{ shellCommand: "remote", function: { name: "run_remote" } }]);
const { overwriteApprovalDetail, deleteApprovalDetail, lineDiff, formatDiff, measureTree, describeMeasure } = await import("../src/file-change-preview.js");
const { formatToolApproval } = await import("../src/ui-helpers.js");
const { TOOL_DEFINITIONS } = await import("../src/tool-definitions.js");
const { createDesktopUI } = await import("../src/desktop/ui.js");
const { approvalView } = await import("../src/desktop/renderer/chat-store.js");
const { createReplUI } = await import("../src/repl.js");
const data = await import("../src/desktop/data.js");

mkdirSync(CONFIG_DIR);
const baseConfig = "API_URL=https://fixture.invalid/v1\nAPI_KEY=fixture-not-a-secret\nMODEL=fixture\nTOOL_MODE=native\n";
beforeEach(() => { writeFileSync(CONFIG_PATH, baseConfig); rmSync(APPROVALS_PATH, { force: true }); });
after(() => {
  process.chdir(originalCwd);
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
  Object.assign(process.env, originalEnv);
  removeTree(fixture);
});

const canonical = (path) => canonicalPath(path).replace(/\\/g, "/");
const NOW = new Date(2026, 10, 27, 9, 30);
const offer = (tool, options = {}) => alwaysAllowOffer(tool, { workspace, now: NOW, ...options });
const compile = (...rules) => {
  const parsed = parseRules({ rules });
  assert.deepEqual(parsed.warnings, []);
  return parsed.rules;
};
const decide = (tool, rules) => decideApproval(tool, { readOnly: false, confirmTools: true, rules, shell: "powershell", workspace });
const edit = (path) => ({ name: "edit_file", args: { path, old_str: "a", new_str: "b" } });

// --- what Always allow says it saves ------------------------------------------

test("Always allow states its scope for each kind of rule, and the rule carries a dated note", () => {
  const shell = offer({ name: "run_shell", args: { command: "npm test" } });
  assert.equal(shell.rule.note, "From an approval, 2026-11-27");
  assert.equal(shell.rule.cwd, canonical(workspace));
  assert.equal(shell.scope, `this exact command when it runs in ${workspace}`);

  const script = join(workspace, "build.ps1");
  writeFileSync(script, "Write-Output build");
  // Written the way run_shell's shell reads it: bash takes ".\build.ps1" as ".build.ps1".
  const runScript = process.platform === "win32" ? ".\\build.ps1" : "./build.ps1";
  assert.match(offer({ name: "run_shell", args: { command: runScript } }).scope, /when it runs in .* and the script file it runs is unchanged$/);
  rmSync(script);

  assert.equal(offer({ name: "run_remote", args: { hosts: ["web01"], command: "Get-Date" } }).scope, "this exact command, on any host");
  assert.equal(offer({ name: "computer", args: { operation: "click" } }).scope, "every computer click action, whatever its target");
  assert.equal(offer({ name: "web_fetch", args: { url: "https://example.org" } }).scope, "every web_fetch call, whatever its arguments");
  assert.deepEqual(offer({ name: "web_fetch", args: {} }).rule, { tool: "web_fetch", decision: "allow", note: "From an approval, 2026-11-27" });
  assert.equal(ruleNote("Added in Settings", new Date(2027, 0, 5)), "Added in Settings, 2027-01-05");
});

test("a shell command whose folder is not known is offered no rule, with the reason", () => {
  assert.deepEqual(offer({ name: "run_shell", args: { command: "npm test" } }, { folder: null }), { unavailable: "the folder this command runs in is not known." });
});

// --- folder rules for file changes (#246) ---------------------------------------

test("Always allow on a file change inside the chat's folder saves a rule for the folder; outside, for that path", () => {
  const inside = offer(edit(join(workspace, "src", "app.js")));
  assert.deepEqual(inside.rule, { tool: "edit_file", path: `${canonical(workspace)}/**`, decision: "allow", note: "From an approval, 2026-11-27" });
  assert.equal(inside.scope, `edits to any file in ${workspace} and its subfolders`);
  assert.equal(offer(edit("relative/notes.md")).rule.path, `${canonical(workspace)}/**`, "relative paths start in the chat's folder");

  const outside = offer(edit(join(elsewhere, "notes.md")));
  assert.equal(outside.rule.path, canonical(join(elsewhere, "notes.md")));
  assert.equal(outside.scope, `edits to ${join(elsewhere, "notes.md")} only`);

  assert.match(offer({ name: "delete_path", args: { path: join(workspace, "dist"), recursive: true } }).scope, /^deletes of anything in .* and its subfolders$/);
  assert.match(offer({ name: "make_directory", args: { path: join(workspace, "out") } }).scope, /^new folders anywhere in /);
  const move = offer({ name: "move_path", args: { source: join(workspace, "a.txt"), destination: join(workspace, "b", "a.txt") } });
  assert.equal(move.rule.path, `${canonical(workspace)}/**`);
  assert.match(offer({ name: "move_path", args: { source: join(workspace, "a.txt"), destination: join(elsewhere, "a.txt") } }).unavailable,
    /outside this chat's folder/);
});

test("a folder rule covers edits in the folder and below it; edits outside it still ask", () => {
  const rules = compile(offer(edit(join(workspace, "a.txt"))).rule);
  assert.equal(decide(edit(join(workspace, "a.txt")), rules).decision, "allow");
  assert.equal(decide(edit(join(workspace, "deep", "er", "b.txt")), rules).decision, "allow");
  assert.equal(decide(edit(join(elsewhere, "a.txt")), rules).decision, "ask");
  assert.equal(decide(edit(join(fixture, "workspace-sibling", "a.txt")), rules).decision, "ask", "a folder whose name starts the same is another folder");
  assert.equal(decide({ name: "delete_path", args: { path: join(workspace, "a.txt") } }, rules).decision, "ask", "the rule is for edit_file only");
});

test("a chat whose folder is the home folder or a drive root gets a rule for the one path, not the whole folder", () => {
  const atHome = offer(edit(join(home, "notes.md")), { workspace: home });
  assert.equal(atHome.rule.path, canonical(join(home, "notes.md")));
  const root = canonicalPath(workspace).slice(0, process.platform === "win32" ? 3 : 1);
  assert.equal(offer(edit(join(workspace, "notes.md")), { workspace: root }).rule.path, canonical(join(workspace, "notes.md")));
});

test("saving the same rule again replaces it, whatever its note says", () => {
  addApprovalRule({ tool: "edit_file", path: "/x/**", decision: "allow", note: "From an approval, 2026-11-01" });
  addApprovalRule({ tool: "web_fetch", decision: "allow" });
  addApprovalRule({ tool: "edit_file", path: "/x/**", decision: "allow", note: "From an approval, 2026-11-27" });
  const { rules } = readApprovalRules();
  assert.deepEqual(rules.map((rule) => rule.tool), ["edit_file", "web_fetch"]);
  assert.equal(rules[0].note, "From an approval, 2026-11-27");
});

// --- the approval run, desktop card and terminal (#252) -------------------------

function mockUi(answer) {
  const events = [];
  const ui = { events, approvals: [], viewMode: "splash", streamsResponses: true, setWelcome() {}, startResponse: () => ({ write() {}, finish() {} }) };
  for (const name of ["setMeta", "setState", "focusInput", "activity", "follow", "append", "cancelModal", "notice", "close", "showSplash"]) ui[name] = (...args) => { events.push([name, ...args]); };
  ui.message = (...args) => { events.push(["message", ...args]); return {}; };
  ui.enterConversation = () => { ui.viewMode = "conversation"; };
  ui.reset = () => { ui.viewMode = "splash"; };
  ui.confirmTool = async (tool, options) => {
    ui.approvals.push({ tool, options });
    return typeof answer === "function" ? answer(tool) : answer;
  };
  return ui;
}
const callsWith = (name, args) => finishReply({ role: "assistant", content: null, tool_calls: [{ id: "id-0", type: "function", function: { name, arguments: JSON.stringify(args) } }] }, "tool_calls");
const final = () => finishReply({ role: "assistant", content: "done" }, "stop");
function scripted(...replies) {
  let count = 0;
  return async () => replies[Math.min(count++, replies.length - 1)];
}
async function runTool(name, args, answer = false) {
  const ui = mockUi(answer);
  const agent = createAgent(ui, { executeLlmCall: scripted(callsWith(name, args), final()), loadCustomTools: async () => [] });
  await agent.start();
  await agent.submit("do it");
  const results = agent.conversation.filter((message) => message.role === "tool").map((message) => JSON.parse(message.content));
  agent.quit();
  return { ui, result: results[0] };
}

test("Always allow on an edit in Ask mode states the folder scope, saves that rule, and later edits outside the folder ask", async () => {
  writeFileSync(CONFIG_PATH, `${baseConfig}CONFIRM_TOOLS=1\n`);
  const first = await runTool("edit_file", { path: "first.txt", old_str: "", new_str: "one" }, "always");
  assert.equal(first.ui.approvals.length, 1);
  const { options } = first.ui.approvals[0];
  assert.equal(options.allowAlways, true);
  assert.equal(options.alwaysScope, `edits to any file in ${process.cwd()} and its subfolders`);
  assert.equal(first.result.action, "file_created");
  const [saved] = JSON.parse(readFileSync(APPROVALS_PATH, "utf8")).rules;
  assert.equal(saved.path, `${canonical(workspace)}/**`);
  assert.match(saved.note, /^From an approval, \d{4}-\d{2}-\d{2}$/);
  const told = first.ui.events.find((event) => event[0] === "message" && event[1] === "SYSTEM");
  assert.match(told[2], /^Saved an approval rule: this prompt is skipped from now on for edits to any file in .* and its subfolders\./);

  mkdirSync(join(workspace, "sub"));
  const again = await runTool("edit_file", { path: join("sub", "second.txt"), old_str: "", new_str: "two" });
  assert.equal(again.ui.approvals.length, 0, "inside the folder: covered by the rule");
  assert.equal(again.result.action, "file_created");

  const outside = await runTool("edit_file", { path: join(elsewhere, "third.txt"), old_str: "", new_str: "three" });
  assert.equal(outside.ui.approvals.length, 1, "outside the folder: asks");
  assert.equal(outside.result.denied, true);
  assert.equal(existsSync(join(elsewhere, "third.txt")), false);
});

test("the desktop card receives the scope; elevated and unavailable cases say so instead", async () => {
  const events = [];
  const ui = createDesktopUI((event) => events.push(event));
  const pending = ui.confirmTool({ name: "edit_file", args: { path: "a.txt", old_str: "a", new_str: "b" } },
    { allowAlways: true, alwaysScope: "edits to any file in C:\\work and its subfolders" });
  let prompt = events.find((event) => event.type === "prompt");
  assert.equal(prompt.alwaysScope, "edits to any file in C:\\work and its subfolders");
  let view = approvalView(prompt);
  assert.equal(view.allowAlways, true);
  assert.equal(view.alwaysScope, "edits to any file in C:\\work and its subfolders");
  ui.answer(prompt.id, "always");
  assert.equal(await pending, "always");

  events.length = 0;
  const none = ui.confirmTool({ name: "run_shell", args: { command: "& $tool" } }, { allowAlways: false, alwaysUnavailable: "the command runs a file whose content cannot be recorded." });
  prompt = events.find((event) => event.type === "prompt");
  view = approvalView(prompt);
  assert.equal(view.allowAlways, false);
  assert.equal(view.alwaysScope, "");
  assert.equal(view.alwaysUnavailable, "the command runs a file whose content cannot be recorded.");
  ui.answer(prompt.id, "always");
  assert.equal(await none, false, "'always' is refused when it was not offered");

  events.length = 0;
  const admin = ui.confirmTool({ name: "run_shell_elevated", args: { command: "Get-Service" }, elevated: true }, { allowAlways: true, elevated: true, alwaysScope: "x" });
  prompt = events.find((event) => event.type === "prompt");
  assert.equal(prompt.alwaysScope, undefined);
  ui.answer(prompt.id, null);
  assert.equal(await admin, false);
  ui.close();
});

test("the terminal prompt says what a=always saves, or why it is not offered", async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  let output = "";
  stdout.on("data", (chunk) => { output += chunk.toString(); });
  const ui = createReplUI({ stdin, stdout });
  try {
    const answer = ui.confirmTool({ name: "edit_file", args: { path: "a.txt", old_str: "a", new_str: "b" } },
      { allowAlways: true, alwaysScope: "edits to any file in /work and its subfolders" });
    stdin.write("n\n");
    assert.equal(await answer, false);
    let text = stripVTControlCharacters(output);
    assert.match(text, /a = always: skips this prompt from now on for edits to any file in \/work and its subfolders\. Remove it in .*approvals\.json\./);
    assert.match(text, /\[y\/N\/a=always\]/);

    output = "";
    const other = ui.confirmTool({ name: "run_shell", args: { command: "& $tool" } }, { allowAlways: false, alwaysUnavailable: "the folder this command runs in is not known." });
    stdin.write("n\n");
    assert.equal(await other, false);
    text = stripVTControlCharacters(output);
    assert.match(text, /Always allow is not offered: the folder this command runs in is not known\./);
    assert.doesNotMatch(text, /a=always/);
  } finally { ui.close(); }
});

// --- reading and ordering rules in Settings, Rules ------------------------

test("an exact rule reads back as its command; other patterns do not", () => {
  for (const command of ["npm test", ".\\build.ps1 -Flag $x", "git log --format=%H (a|b) [c] {d} ^e$ *?+."]) {
    const pattern = offer({ name: "run_remote", args: { hosts: ["h"], command } }).rule.command;
    assert.equal(exactCommandText(pattern), command);
  }
  for (const pattern of ["^git (status|diff)$", "^git status", "git status$", "^a\\$", "", "^$x", 42, undefined]) {
    assert.equal(exactCommandText(pattern), null, String(pattern));
  }
  assert.equal(exactCommandText("^$"), "");
});

test("the Permissions view lists ids, exact commands and the known tool names", () => {
  writeFileSync(APPROVALS_PATH, JSON.stringify({ rules: [{ tool: "run_shell", command: "^npm test$", decision: "allow" }, { tool: "run_shell", command: "^git", decision: "ask" }] }));
  const view = data.permissionsView();
  assert.deepEqual(view.details, [{ id: ruleId(view.rules[0]), exactCommand: "npm test" }, { id: ruleId(view.rules[1]), exactCommand: null }]);
  assert.ok(view.tools.includes("edit_file") && view.tools.includes("propose_plan") && view.tools.includes("delegate_task"));
  mkdirSync(join(CONFIG_DIR, "tools"), { recursive: true });
  writeFileSync(join(CONFIG_DIR, "tools", "my_tool.mjs"), "export default {};");
  assert.ok(data.permissionsView().tools.includes("my_tool"));
});

test("moving a rule swaps it with the next allow or ask rule, leaves block rules in place, and decides in the new order", () => {
  const ask = { tool: "web_fetch", decision: "ask" };
  const block = { tool: "delete_path", decision: "deny" };
  const allow = { tool: "web_fetch", decision: "allow" };
  writeFileSync(APPROVALS_PATH, JSON.stringify({ rules: [ask, block, allow] }));
  const fetch = { name: "web_fetch", args: { url: "https://example.org" } };
  assert.equal(decide(fetch, loadApprovalRules().rules).decision, "ask");

  const moved = moveApprovalRule(2, "up", ruleId(allow));
  assert.deepEqual(moved, [allow, block, ask]);
  assert.deepEqual(readApprovalRules().rules, [allow, block, ask]);
  assert.equal(decide(fetch, loadApprovalRules().rules).decision, "allow", "the moved rule decides at once");

  assert.throws(() => moveApprovalRule(0, "up", ruleId(allow)), /already the first allow or ask rule/);
  assert.throws(() => moveApprovalRule(2, "down", ruleId(ask)), /already the last allow or ask rule/);
  assert.throws(() => moveApprovalRule(1, "up", ruleId(block)), /block rule applies wherever it is/);
  assert.throws(() => moveApprovalRule(0, "down", ruleId(ask)), /changed or no longer exists/, "a list that is out of date is refused");
  assert.throws(() => moveApprovalRule(9, "down", ruleId(ask)), /changed or no longer exists/);
  assert.throws(() => moveApprovalRule(0, "sideways", ruleId(allow)), /up or down/);
  assert.deepEqual(readApprovalRules().rules, [allow, block, ask], "nothing changed after a refusal");
});

test("the desktop data layer moves rules, validates the move and dates rules added in Settings", async () => {
  writeFileSync(APPROVALS_PATH, JSON.stringify({ rules: [{ tool: "a_tool", decision: "allow" }, { tool: "b_tool", decision: "ask" }] }));
  const view = data.permissionsView();
  const next = await data.movePermissionFromDesktop(1, "up", view.details[1].id);
  assert.deepEqual(next.rules.map((rule) => rule.tool), ["b_tool", "a_tool"]);
  assert.ok(Array.isArray(next.tools));
  assert.throws(() => data.movePermissionFromDesktop("1", "up", view.details[1].id), /Invalid rule move/);
  assert.throws(() => data.movePermissionFromDesktop(1, "up", "not-an-id"), /Invalid rule move/);
  assert.throws(() => data.movePermissionFromDesktop(1, "left", view.details[1].id), /Invalid rule move/);
  const added = await data.addPermissionFromDesktop({ tool: "unknown_tool_name", decision: "deny" });
  assert.match(added.rules[0].note, /^Added in Settings, \d{4}-\d{2}-\d{2}$/);
  assert.ok(!added.tools.includes("unknown_tool_name"), "the page warns: no tool has that name");
});

test("removing a rule from a list that is out of date is refused, not applied to another rule (#471)", async () => {
  const block = { tool: "delete_path", decision: "deny" };
  const target = { tool: "edit_file", path: "c:/x/**", decision: "allow" };
  writeFileSync(APPROVALS_PATH, JSON.stringify({ rules: [block, target] }));
  const stale = data.permissionsView();
  // "Always allow" in a chat adds a rule at the top while Settings still shows the old list.
  addApprovalRule({ tool: "run_shell", command: "^ls$", decision: "allow" });
  await assert.rejects(() => data.removePermissionFromDesktop(1, stale.details[1].id), /changed or no longer exists/);
  assert.ok(readApprovalRules().rules.some((rule) => rule.tool === "delete_path"), "the block rule is still there");
  const fresh = data.permissionsView();
  const left = (await data.removePermissionFromDesktop(2, fresh.details[2].id)).rules;
  assert.deepEqual(left.map((rule) => rule.tool), ["run_shell", "delete_path"]);
  assert.throws(() => data.removePermissionFromDesktop(0), /Invalid rule removal/);
  assert.throws(() => data.removePermissionFromDesktop("0", fresh.details[0].id), /Invalid rule removal/);
  assert.throws(() => removeApprovalRule(0, "0000000000000000"), /changed or no longer exists/);
});

test("the Permissions page no longer claims that the first matching rule wins for every rule", () => {
  const page = readFileSync(new URL("../src/desktop/renderer/SettingsPanel.jsx", import.meta.url), "utf8");
  assert.doesNotMatch(page, /The first matching rule wins/);
  assert.match(page, /Block rules stop a call wherever they are in the list/);
  assert.match(page, /movePermission/);
});

// --- what a file change approval shows (#246) -----------------------------------

test("an overwrite approval shows the lines removed and added against the current file", () => {
  const path = join(workspace, "story.txt");
  writeFileSync(path, "one\r\ntwo\r\nthree\r\nfour\r\nfive\r\nsix\r\nseven\r\n");
  const detail = overwriteApprovalDetail({ path, old_str: "", new_str: "one\ntwo\n3\nfour\nfive\nsix\nseven\neight\n", overwrite: true });
  assert.equal(detail.approval_text.split("\n")[0], "Replaces the whole file: 1 line removed, 2 lines added, 6 lines unchanged.");
  assert.match(detail.approval_text, /@@ line 1 @@\n {2}one\n {2}two\n- three\n\+ 3\n {2}four\n {2}five\n {2}six\n {2}seven\n\+ eight$/);
  const shown = formatToolApproval({ name: "edit_file", args: { path, old_str: "", new_str: "x", overwrite: true }, approval_text: detail.approval_text });
  assert.match(shown, /^edit_file: .*story\.txt\n\(whole-file overwrite\)\n\nReplaces the whole file/);
  assert.doesNotMatch(shown, /previous content not shown/);

  assert.equal(overwriteApprovalDetail({ path, old_str: "two", new_str: "2" }), null, "an exact edit already shows its old and new text");
  assert.equal(overwriteApprovalDetail({ path, old_str: "", new_str: "x" }), null, "no overwrite flag");
  assert.equal(overwriteApprovalDetail({ path: join(workspace, "missing.txt"), old_str: "", new_str: "x", overwrite: true }), null);
  assert.equal(overwriteApprovalDetail({ path: CONFIG_PATH, old_str: "", new_str: "x", overwrite: true }), null, "Wingman's private configuration is never shown");
  const big = join(workspace, "big.txt");
  writeFileSync(big, "x\n".repeat(1_100_000));
  assert.equal(overwriteApprovalDetail({ path: big, old_str: "", new_str: "x", overwrite: true }), null, "too large to compare");
  assert.match(formatToolApproval({ name: "edit_file", args: { path: big, old_str: "", new_str: "x", overwrite: true } }), /previous content not shown here/);
});

test("the line diff stays bounded for large changes", () => {
  const before = Array.from({ length: 3_000 }, (_, index) => `old ${index}`);
  const after = Array.from({ length: 3_000 }, (_, index) => `new ${index}`);
  const steps = lineDiff(before, after);
  assert.equal(steps.filter(([kind]) => kind === "-").length, 3_000);
  assert.equal(steps.filter(([kind]) => kind === "+").length, 3_000);
  const text = formatDiff(steps);
  assert.match(text, /^Replaces the whole file: 3,000 lines removed, 3,000 lines added, 0 lines unchanged\./);
  assert.match(text, /more lines of the comparison, truncated for review\)$/);
  assert.ok(text.split("\n").length <= 203);
  assert.equal(formatDiff(lineDiff(["a"], ["a"])), "Replaces the whole file with the same text.");
});

test("the edit_file and delete_path definitions supply these details through approvalDetail", () => {
  const definition = (name) => TOOL_DEFINITIONS.find((entry) => entry.function.name === name);
  assert.equal(definition("edit_file").approvalDetail, overwriteApprovalDetail);
  assert.equal(definition("delete_path").approvalDetail, deleteApprovalDetail);
});

for (const when of ["before", "during"]) {
  test(`delete reports that the file was gone ${when} approval`, async () => {
    writeFileSync(CONFIG_PATH, `${baseConfig}CONFIRM_TOOLS=1\n`);
    const path = join(workspace, `gone-${when}.txt`);
    if (when === "during") writeFileSync(path, "before");
    const { result, ui } = await runTool("delete_path", { path }, () => {
      if (when === "during") rmSync(path);
      return true;
    });
    assert.equal(ui.approvals.length, 1);
    assert.equal(result.exists, false);
    assert.match(result.error, /ENOENT/);
  });
}

for (const change of ["edited file", "new file", "nested change", "replacement folder"]) {
  test(`a delete approval does not cover a later ${change}`, async () => {
    writeFileSync(CONFIG_PATH, `${baseConfig}CONFIRM_TOOLS=1\n`);
    const path = join(workspace, change);
    const recursive = change === "nested change" || change === "replacement folder";
    const file = recursive ? join(path, "nested", "note.txt") : path;
    if (recursive) mkdirSync(join(path, "nested"), { recursive: true });
    if (change !== "new file") writeFileSync(file, "before");
    const { result, ui } = await runTool("delete_path", { path, recursive }, () => {
      if (change === "replacement folder") {
        renameSync(path, `${path}-old`);
        mkdirSync(join(path, "nested"), { recursive: true });
      }
      writeFileSync(file, change === "nested change" ? "edited" : "after review");
      if (change === "nested change") utimesSync(file, 1_600_000_000, 1_600_000_000);
      return true;
    });
    assert.equal(ui.approvals.length, 1);
    assert.equal(result.not_executed, true);
    assert.match(result.error, /changed.*approval/);
    assert.equal(readFileSync(file, "utf8"), change === "nested change" ? "edited" : "after review");
    const retried = await runTool("delete_path", { path, recursive }, true);
    assert.equal(retried.result.action, recursive ? "directory_deleted" : "file_deleted", retried.result.error);
    assert.equal(existsSync(path), false);
  });
}

test("a delete review counts a folder link without tracking or removing its contents", async () => {
  writeFileSync(CONFIG_PATH, `${baseConfig}CONFIRM_TOOLS=1\n`);
  const path = join(workspace, "delete-with-link");
  const keep = join(elsewhere, "keep.txt");
  mkdirSync(path);
  symlinkSync(elsewhere, join(path, "shared"), "junction");
  const { result, ui } = await runTool("delete_path", { path, recursive: true }, () => {
    writeFileSync(keep, "new outside");
    return true;
  });
  assert.match(ui.approvals[0].tool.approval_text, /1 link/);
  assert.equal(result.action, "directory_deleted", result.error);
  assert.equal(readFileSync(keep, "utf8"), "new outside");
});

test("a recursive delete approval says how many files and how much data it removes", () => {
  const tree = join(workspace, "tree");
  mkdirSync(join(tree, "a", "b"), { recursive: true });
  writeFileSync(join(tree, "one.txt"), "x".repeat(2048));
  writeFileSync(join(tree, "a", "two.txt"), "y".repeat(1024));
  writeFileSync(join(tree, "a", "b", "three.txt"), "z");
  const detail = deleteApprovalDetail({ path: tree, recursive: true });
  assert.equal(detail.approval_text, `${tree}\n  recursive: true\nRemoves 3 files and 2 folders inside it, 3.0 KB in all.`);
  const shown = formatToolApproval({ name: "delete_path", args: { path: tree, recursive: true }, approval_text: detail.approval_text });
  assert.match(shown, /Removes 3 files and 2 folders inside it/);

  assert.equal(deleteApprovalDetail({ path: tree }), null, "not recursive");
  assert.equal(deleteApprovalDetail({ path: join(tree, "one.txt"), recursive: true }), null, "a file says its path already");
  assert.equal(deleteApprovalDetail({ path: join(tree, "nothing"), recursive: true }), null);
  assert.equal(deleteApprovalDetail({ path: CONFIG_DIR, recursive: true }), null, "a protected folder is refused by the tool, not measured");
  mkdirSync(join(workspace, "empty"));
  assert.match(deleteApprovalDetail({ path: join(workspace, "empty"), recursive: true }).approval_text, /The folder is empty\.$/);

  const partial = measureTree(tree, { maxEntries: 2 });
  assert.equal(partial.complete, false);
  assert.match(describeMeasure(partial), /^Removes at least 2 entries \(.*\); counting stopped there\.$/);
  assert.equal(measureTree(tree, { budgetMs: -1 }).complete, false, "the time budget stops the count too");
});
