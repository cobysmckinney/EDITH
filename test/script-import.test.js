// Importing .ps1 files into the script library (script_save path, the
// Scripts page's Import) and restoring an earlier version. Reading and
// refusing files is portable; cases that need PowerShell's parser run on
// Windows only. ~/.edith points at a temp home for the imports, as in
// scripts.test.js.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const windows = process.platform === "win32";
const fixture = realpathSync.native(mkdtempSync(join(tmpdir(), "edith-script-import-")));
const home = join(fixture, "home");
const folder = join(fixture, "my scripts");
mkdirSync(home, { recursive: true });
mkdirSync(folder, { recursive: true });
const realEnv = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
process.env.HOME = home; process.env.USERPROFILE = home;
const scripts = await import("../src/scripts.js");
const feature = (await import("../src/features/scripts.js")).default;
const features = await import("../src/features/index.js");
const { CONFIG_DIR } = await import("../src/constants.js");
const { disposeScriptCheck, MAX_SCRIPT_FILE_BYTES } = await import("../src/script-check.js");
const { decideApproval } = await import("../src/approvals.js");
const { formatToolApproval, declareApprovalFormats } = await import("../src/ui-helpers.js");
const { validateToolSchema } = await import("../src/tool-schema.js");
const data = await import("../src/desktop/scripts-data.js");
const view = await import("../src/desktop/renderer/scripts-view.js");
const { createAgent } = await import("../src/agent.js");
const { finishReply } = await import("../src/api.js");
for (const [key, value] of Object.entries(realEnv)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
// The Windows admin pack is loaded only on Windows (src/features/windows-admin.js);
// elsewhere its approval text is declared here, as src/features/index.js does there.
declareApprovalFormats(feature.definitions);

const states = features.createFeatureStates("agent-script-import-test");
const handlers = features.bindFeatureHandlers(states, "agent-script-import-test");

after(async () => {
  await features.disposeFeatureStates(states);
  disposeScriptCheck();
  rmSync(fixture, { recursive: true, force: true });
});

// A script with its own help, so saving adds nothing: the saved text must be
// the file's text exactly. It holds characters outside ASCII and both a
// trailing space and a final line without a line break.
const WITH_HELP = [
  "<#",
  ".SYNOPSIS",
  "Lists the largest files in a folder.",
  "#>",
  "param([Parameter(Mandatory)][string]$Path, [int]$Top = 10)",
  "# Größe in MB – naïve café ✓ ",
  "Get-ChildItem -Path $Path -File | Sort-Object Length -Descending | Select-Object -First $Top",
  "Write-Output 'done'",
].join("\r\n");
const NO_HELP = "param([string]$Name = 'world')\nWrite-Output \"hello $Name\"\n";
const RISKY = "#Requires -RunAsAdministrator\r\nparam([string]$Path = 'C:\\Temp\\old')\r\nRemove-Item -Path $Path -Recurse -Force\r\n";
const BROKEN = "Get-ChildItem | Where-Object { $_.Length -gt 1\r\n";

const utf8 = (text) => Buffer.from(text, "utf8");
const utf8Bom = (text) => Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), utf8(text)]);
const utf16le = (text) => Buffer.from(`\ufeff${text}`, "utf16le");
const utf16be = (text) => Buffer.from(`\ufeff${text}`, "utf16le").swap16();

function file(name, bytes) {
  const path = join(folder, name);
  writeFileSync(path, bytes);
  return path;
}

const savedText = (name) => {
  const raw = readFileSync(scripts.scriptFiles(name).script);
  assert.deepEqual([...raw.subarray(0, 3)], [0xef, 0xbb, 0xbf], "saved with a UTF-8 BOM for Windows PowerShell 5.1");
  return raw.subarray(3).toString("utf8");
};

// ---- reading the file (portable) ------------------------------------------

test("a .ps1 file is read as the same text from UTF-8, UTF-8 with BOM and UTF-16", () => {
  const cases = [["plain.ps1", utf8, "UTF-8"], ["bom.ps1", utf8Bom, "UTF-8 with BOM"], ["le.ps1", utf16le, "UTF-16 LE with BOM"], ["be.ps1", utf16be, "UTF-16 BE with BOM"]];
  for (const [name, encode, label] of cases) {
    const path = file(name, encode(WITH_HELP));
    const read = scripts.readScriptFile(path);
    assert.equal(read.text, WITH_HELP, `${name}: the text, without a byte order mark`);
    assert.equal(read.encoding, label);
    assert.equal(read.path, path);
    assert.equal(read.file, name);
    assert.equal(read.bytes, encode(WITH_HELP).length);
    assert.equal(read.lines, 8);
    assert.match(read.sha256, /^[0-9a-f]{64}$/);
  }
  assert.notEqual(scripts.readScriptFile(join(folder, "plain.ps1")).sha256, scripts.readScriptFile(join(folder, "le.ps1")).sha256, "the hash is of the bytes");
});

test("files that are not .ps1 text, too large or missing are refused", () => {
  assert.throws(() => scripts.readScriptFile(file("notes.txt", utf8(NO_HELP))), /Only \.ps1 files/);
  assert.throws(() => scripts.readScriptFile(file("module.psm1", utf8(NO_HELP))), /Only \.ps1 files/);
  // "é" as one windows-1252 byte: not UTF-8, and guessing a code page could change the script.
  assert.throws(() => scripts.readScriptFile(file("ansi.ps1", Buffer.from("Write-Output 'caf\xe9'\r\n", "latin1"))), /not UTF-8 or UTF-16 text/);
  assert.throws(() => scripts.readScriptFile(file("binary.ps1", Buffer.from([0x4d, 0x5a, 0x00, 0x00, 0x41, 0x00]))), /not UTF-8 or UTF-16 text/);
  // UTF-16 with half a character at the end, and with an unpaired surrogate.
  assert.throws(() => scripts.readScriptFile(file("odd.ps1", Buffer.concat([utf16le("Get-Date"), Buffer.from([0x41])]))), /not UTF-8 or UTF-16 text/);
  assert.throws(() => scripts.readScriptFile(file("surrogate.ps1", Buffer.concat([utf16le("Get-Date"), Buffer.from([0x00, 0xd8])]))), /not UTF-8 or UTF-16 text/);
  assert.throws(() => scripts.readScriptFile(file("empty.ps1", utf8Bom("  \r\n"))), /is empty/);
  assert.throws(() => scripts.readScriptFile(file("huge.ps1", Buffer.alloc(MAX_SCRIPT_FILE_BYTES + 1, 0x20))), /larger than/);
  assert.throws(() => scripts.readScriptFile(join(folder, "missing.ps1")), /File not found/);
  mkdirSync(join(folder, "folder.ps1"), { recursive: true });
  assert.throws(() => scripts.readScriptFile(join(folder, "folder.ps1")), /Not a file/);
  for (const bad of [undefined, null, "", "   ", 42, {}]) assert.throws(() => scripts.readScriptFile(bad), /path must name a \.ps1 file/);
});

test("Wingman's own files are not importable", () => {
  mkdirSync(join(CONFIG_DIR, "tools"), { recursive: true });
  mkdirSync(join(CONFIG_DIR, "scripts", "Old-One"), { recursive: true });
  for (const path of [join(CONFIG_DIR, "tools", "helper.ps1"), join(CONFIG_DIR, "scripts", "Old-One", "script.ps1"), join(CONFIG_DIR, "config.ps1")]) {
    writeFileSync(path, NO_HELP);
    assert.throws(() => scripts.readScriptFile(path), /user-managed|private configuration/, path);
    // The same file through a path that is not spelled like the folder.
    assert.throws(() => scripts.readScriptFile(join(folder, "..", "home", ".edith", path.slice(CONFIG_DIR.length + 1))), /user-managed|private configuration/);
  }
});

test("script_save takes text or a path, never both, and neither is required by the schema alone", () => {
  const definition = feature.definitions.find((candidate) => candidate.function.name === "script_save").function;
  validateToolSchema(definition.parameters);
  assert.deepEqual(definition.parameters.required, ["name", "description"]);
  assert.equal(definition.parameters.properties.path.type, "string");
  const path = file("source.ps1", utf8(NO_HELP));
  assert.deepEqual(scripts.scriptSaveSource({ text: NO_HELP }), { text: NO_HELP, file: null });
  assert.equal(scripts.scriptSaveSource({ path }).file.path, path);
  assert.equal(scripts.scriptSaveSource({ path, text: "" }).text, NO_HELP, "an empty text beside a path is no text");
  assert.throws(() => scripts.scriptSaveSource({ path, text: NO_HELP }), /not both/);
  assert.throws(() => scripts.scriptSaveSource({}), /Script text is required/);
  assert.throws(() => scripts.scriptSaveSource({ path: "  " }), /Script text is required/);
});

test("a library name is made from the file name", () => {
  assert.equal(scripts.scriptNameFromFile("C:\\scripts\\Get-DiskReport.ps1"), windows ? "Get-DiskReport" : "C-scripts-Get-DiskReport");
  assert.equal(scripts.scriptNameFromFile(join(folder, "Get-DiskReport.PS1")), "Get-DiskReport");
  assert.equal(scripts.scriptNameFromFile(join(folder, "disk report (final) v2.ps1")), "disk-report-final-v2");
  assert.equal(scripts.scriptNameFromFile(join(folder, "_private.ps1")), "private");
  assert.equal(scripts.scriptNameFromFile(join(folder, "con.ps1")), "");
  assert.equal(scripts.scriptNameFromFile(join(folder, "日本語.ps1")), "");
  assert.equal(scripts.scriptNameFromFile(join(folder, `${"x".repeat(80)}.ps1`)).length, 64);
});

test("the approval text of an import names the file and shows what it holds", () => {
  const details = {
    kind: "script_import", path: "C:\\Users\\me\\Clear-Old.ps1", bytes: 120, lines: 3, encoding: "UTF-16 LE with BOM",
    risks: [{ category: "delete", label: "Recursive delete", reason: "Remove-Item -Recurse" }], admin: ["#Requires -RunAsAdministrator"],
    preview: "param($Path)\nRemove-Item $Path -Recurse\x1b[2J\x07", more_lines: 12,
  };
  const tool = { name: "script_save", args: { name: "Clear-Old", path: "Clear-Old.ps1", description: "Removes an old folder.", overwrite: true }, details };
  const text = formatToolApproval(tool);
  assert.match(text, /^Import into the script library: Clear-Old\n {2}from: C:\\Users\\me\\Clear-Old\.ps1\n {2}3 lines, 120 bytes, UTF-16 LE with BOM/);
  assert.match(text, /description: Removes an old folder\./);
  assert.match(text, /overwrite: true/);
  assert.match(text, /⚠ Recursive delete — Remove-Item -Recurse/);
  assert.match(text, /Needs administrator rights: #Requires -RunAsAdministrator/);
  assert.match(text, /\nparam\(\$Path\)\nRemove-Item \$Path -Recurse/);
  assert.match(text, /\.\.\. \(12 more lines\)$/);
  assert.doesNotMatch(text, /[\x00-\x08\x0b-\x1f\x7f]/, "control characters from the file never reach the approval text");
  // A save with text has no details and keeps the generic text.
  assert.match(formatToolApproval({ name: "script_save", args: { name: "X", text: "Get-Date", description: "d" } }), /^script_save\n {2}name: X\n {2}text: Get-Date/);
});

test("the Scripts page phrases the file, the import and the restore", () => {
  assert.equal(view.importFileLine({ path: "C:\\s\\a.ps1", lines: 1, bytes: 20, encoding: "UTF-8" }), "C:\\s\\a.ps1 · 1 line · 20 bytes · UTF-8");
  assert.equal(view.importFileLine({ path: "C:\\s\\a.ps1", lines: 40, bytes: 900, encoding: "UTF-16 LE with BOM" }), "C:\\s\\a.ps1 · 40 lines · 900 bytes · UTF-16 LE with BOM");
  assert.equal(view.importedNotice({ name: "A", version: 1, help_generated: false }), "Imported A as version 1.");
  assert.match(view.importedNotice({ name: "A", version: 3, help_generated: true }), /^Imported A as version 3; help was added at the top/);
  assert.match(view.importedNotice({ name: "A", version: 2, unchanged: true }), /already holds this text \(version 2\)/);
  assert.equal(view.restoredNotice({ version: 1, current_version: 2 }, { current_version: 3 }), "Version 1 is current again, saved as version 3.");
  assert.match(view.restoredNotice({ version: 1, current_version: 2 }, { current_version: 2 }), /same text as the current version/);
  const name = new RegExp(`^(?:${view.SCRIPT_NAME_INPUT_PATTERN})$`, "v");
  assert.equal(scripts.SCRIPT_NAME_PATTERN.source, `^${view.SCRIPT_NAME_INPUT_PATTERN.replace("\\-", "-")}$`, "the form's pattern is the library's");
  for (const good of ["Get-DiskReport", "a", "x_1-2"]) assert.ok(name.test(good), good);
  for (const bad of ["", "-a", "a b", "a.b", "x".repeat(65)]) assert.ok(!name.test(bad), bad);
});

test("the desktop refuses an import or restore it did not set up", async () => {
  for (const bad of [undefined, null, 42, "", "x".repeat(5000)]) await assert.rejects(data.previewScriptImport(bad), /Invalid import path/);
  await assert.rejects(data.importScriptFromDesktop("0".repeat(32), { name: "A", description: "d" }), /no longer open/);
  await assert.rejects(data.importScriptFromDesktop(undefined, { name: "A", description: "d" }), /no longer open/);
  for (const bad of [null, 42, "../x", "a b", { name: "x" }]) await assert.rejects(data.restoreScriptFromDesktop(bad, 1), /Invalid script name/);
  for (const bad of [0, -1, 1.5, "2", null, undefined]) await assert.rejects(data.restoreScriptFromDesktop("Anything", bad), /Invalid version/);
});

// ---- saving (needs PowerShell's parser) -----------------------------------

test("script_save path saves the file's text exactly, from any of the encodings", { skip: !windows, timeout: 180_000 }, async () => {
  const sources = [["Top-Utf8", utf8], ["Top-Bom", utf8Bom], ["Top-Utf16", utf16le], ["Top-Utf16be", utf16be]];
  for (const [name, encode] of sources) {
    const path = file(`${name}.ps1`, encode(WITH_HELP));
    const saved = await handlers.script_save({ name, path, description: "Lists the largest files in a folder." });
    assert.equal(saved.action, "script_saved", saved.error);
    assert.equal(saved.version, 1);
    assert.equal(saved.help_generated, false);
    assert.equal(saved.imported_from, path);
    assert.equal(saved.source.bytes, encode(WITH_HELP).length);
    assert.equal(savedText(name), WITH_HELP, `${name}: every character of the file, nothing else`);
    const meta = scripts.readScriptMeta(name);
    assert.equal(meta.origin, "user", "a file from disk is the user's script");
    assert.equal(meta.versions[0].imported_from, path);
    assert.equal(meta.versions[0].origin, "user");
    assert.deepEqual(meta.parameters.map((parameter) => parameter.name), ["Path", "Top"]);
    assert.ok(!JSON.stringify(saved).includes("Sort-Object"), "the result does not echo the script");
  }
  // The four files hold the same text, so the saved scripts are identical.
  assert.equal(new Set(sources.map(([name]) => scripts.readScriptMeta(name).sha256)).size, 1);
  assert.equal((await handlers.script_show({ name: "Top-Utf16" })).text, WITH_HELP);
});

test("an import without help gets generated help above the unchanged file text, and versions like any save", { skip: !windows, timeout: 180_000 }, async () => {
  const path = file("Say-Hello.ps1", utf16le(NO_HELP));
  const saved = await handlers.script_save({ name: "Say-Hello", path, description: "Greets someone.", tags: ["demo"], origin: "learned" });
  assert.equal(saved.action, "script_saved", saved.error);
  assert.equal(saved.help_generated, true);
  assert.ok(savedText("Say-Hello").endsWith(NO_HELP), "the file's text follows the help unchanged");
  assert.equal(scripts.readScriptMeta("Say-Hello").origin, "learned", "a given origin is kept");
  const again = await handlers.script_save({ name: "Say-Hello", path, description: "Greets someone." });
  assert.equal(again.exists, true, "an existing name still needs overwrite");
  const same = await handlers.script_save({ name: "Say-Hello", path, description: "Greets someone.", overwrite: true });
  assert.equal(same.unchanged, true);
  writeFileSync(path, utf8(NO_HELP.replace("hello", "good morning")));
  const next = await handlers.script_save({ name: "Say-Hello", path, description: "Greets someone.", overwrite: true });
  assert.equal(next.version, 2);
  assert.equal(scripts.readScriptMeta("Say-Hello").versions[1].imported_from, path);
  assert.deepEqual(scripts.readScriptMeta("Say-Hello").tags, ["demo"]);
});

test("an import gets the checks of a save: syntax errors, bad names, both sources", { skip: !windows, timeout: 120_000 }, async () => {
  const broken = await handlers.script_save({ name: "Broken-File", path: file("Broken-File.ps1", utf16le(BROKEN)), description: "broken" });
  assert.equal(broken.not_saved, true);
  assert.match(broken.error, /syntax error/);
  assert.ok(broken.syntax_errors.length >= 1);
  assert.equal(existsSync(join(scripts.SCRIPTS_DIR, "Broken-File")), false);
  const path = file("Fine.ps1", utf8(NO_HELP));
  assert.match((await handlers.script_save({ name: "../x", path, description: "d" })).error, /Script names are/);
  assert.match((await handlers.script_save({ name: "Both", path, text: NO_HELP, description: "d" })).error, /not both/);
  assert.match((await handlers.script_save({ name: "No-Description", path, description: " " })).error, /description/i);
  assert.match((await handlers.script_save({ name: "Own-File", path: join(CONFIG_DIR, "tools", "helper.ps1"), description: "d" })).error, /user-managed/);
  for (const name of ["Both", "No-Description", "Own-File"]) assert.equal(existsSync(join(scripts.SCRIPTS_DIR, name)), false, name);
});

test("the approval of an import shows the file, and the decision is the one a save with text gets", { skip: !windows, timeout: 180_000 }, async () => {
  const path = file("Clear-Old.ps1", utf16le(RISKY));
  const tool = { name: "script_save", args: { name: "Clear-Old", path, description: "Removes an old folder." } };
  const preflight = await features.featurePreflight(tool, {});
  assert.equal(preflight.blocked, undefined);
  assert.equal(preflight.findings, undefined, "risks are shown, they do not change who is asked");
  assert.equal(preflight.details.kind, "script_import");
  assert.equal(preflight.details.path, path);
  assert.equal(preflight.details.encoding, "UTF-16 LE with BOM");
  assert.equal(preflight.details.lines, 4);
  assert.ok(preflight.details.risks.length > 0, "the script's risks are part of what the user sees");
  assert.ok(Array.isArray(preflight.details.admin), "and so is its need for administrator rights");
  assert.match(preflight.details.preview, /Remove-Item -Path \$Path -Recurse -Force/);
  const text = formatToolApproval({ ...tool, details: preflight.details });
  assert.match(text, /Import into the script library: Clear-Old/);
  assert.ok(text.includes(`from: ${path}`));
  assert.match(text, /⚠ /);
  assert.match(text, /Needs administrator rights/);
  for (const confirmTools of [true, false]) {
    const withPath = decideApproval(tool, { readOnly: false, confirmTools, parsedFindings: preflight.findings });
    const withText = decideApproval({ name: "script_save", args: { name: "Clear-Old", text: RISKY, description: "d" } }, { readOnly: false, confirmTools });
    assert.deepEqual(withPath, withText);
  }
  assert.equal(await features.featurePreflight({ name: "script_save", args: { name: "X", text: RISKY, description: "d" } }, {}), null, "a save with text has no preflight");

  // What cannot be saved never reaches the user.
  const refused = [
    [{ name: "Bad", path: file("Bad.ps1", utf8(BROKEN)), description: "d" }, /Not saved: .*Bad\.ps1 has 1 syntax error \(line 1/],
    [{ name: "Own", path: join(CONFIG_DIR, "tools", "helper.ps1"), description: "d" }, /Not saved: .*user-managed/],
    [{ name: "Gone", path: join(folder, "gone.ps1"), description: "d" }, /Not saved: File not found/],
    [{ name: "a b", path, description: "d" }, /Not saved: Script names are/],
    [{ name: "Both", path, text: RISKY, description: "d" }, /Not saved: .*not both/],
    [{ name: "Text", path: file("notes.txt", utf8(RISKY)), description: "d" }, /Not saved: Only \.ps1 files/],
  ];
  for (const [args, message] of refused) {
    const result = await features.featurePreflight({ name: "script_save", args }, {});
    assert.equal(result.blocked, true, JSON.stringify(args));
    assert.match(result.message, message);
    assert.equal(result.diagnostic, "script_save_blocked");
  }

  // A file that changes between the approval and the save is not saved.
  const args = { name: "Swapped", path: file("Swapped.ps1", utf8(NO_HELP)), description: "Greets." };
  await features.featurePreflight({ name: "script_save", args }, {});
  writeFileSync(args.path, utf8(RISKY));
  const swapped = await handlers.script_save(args);
  assert.equal(swapped.not_saved, true);
  assert.match(swapped.error, /changed on disk after it was shown for approval/);
  assert.equal(existsSync(join(scripts.SCRIPTS_DIR, "Swapped")), false);
  const fresh = { ...args };
  await features.featurePreflight({ name: "script_save", args: fresh }, {});
  assert.equal((await handlers.script_save(fresh)).action, "script_saved");
});

// The real agent loop: a scripted model calls script_save with a path.
function mockUi(answer) {
  const ui = { viewMode: "splash", approvals: [] };
  for (const name of ["setMeta", "setState", "focusInput", "activity", "follow", "append", "cancelModal", "notice", "close", "showSplash", "message"]) ui[name] = () => ({});
  ui.enterConversation = () => { ui.viewMode = "conversation"; };
  ui.reset = () => { ui.viewMode = "splash"; };
  ui.confirmTool = async (tool, options) => { ui.approvals.push({ tool, options }); return answer; };
  return ui;
}

async function agentToolCall(name, args, answer) {
  const agentEnv = { API_URL: "https://fixture.invalid/v1", API_KEY: "fixture-not-a-secret", MODEL: "fixture", TOOL_MODE: "native", EDITH_TEST_CUA: "1", CONFIRM_TOOLS: "1" };
  const saved = Object.fromEntries(Object.keys(agentEnv).map((key) => [key, process.env[key]]));
  Object.assign(process.env, agentEnv);
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeFileSync(join(CONFIG_DIR, "config"), "API_URL=https://fixture.invalid/v1\nAPI_KEY=fixture-not-a-secret\nMODEL=fixture\nTOOL_MODE=native\nCONFIRM_TOOLS=1\n");
  const call = finishReply({ role: "assistant", content: null, tool_calls: [{ id: "id-0", type: "function", function: { name, arguments: JSON.stringify(args) } }] }, "tool_calls");
  const done = finishReply({ role: "assistant", content: "done" }, "stop");
  let count = 0;
  const ui = mockUi(answer);
  const agent = createAgent(ui, { executeLlmCall: async () => (count++ === 0 ? call : done), loadCustomTools: async () => [] });
  try {
    await agent.start();
    await agent.submit("import it");
    const results = agent.conversation.filter((message) => message.role === "tool").map((message) => JSON.parse(message.content));
    return { ui, result: results[0] };
  } finally {
    await agent.quit();
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
}

test("in the agent, an import asks with the file on the card and a refused one saves nothing", { skip: !windows, timeout: 240_000 }, async () => {
  const path = file("Agent-Import.ps1", utf16le(WITH_HELP));
  const args = { name: "Agent-Import", path, description: "Lists the largest files in a folder." };
  const denied = await agentToolCall("script_save", args, false);
  assert.equal(denied.ui.approvals.length, 1);
  const { tool } = denied.ui.approvals[0];
  assert.equal(tool.details.kind, "script_import");
  assert.ok(formatToolApproval(tool).includes(`from: ${path}`));
  assert.match(formatToolApproval(tool), /Sort-Object Length -Descending/);
  assert.equal(denied.result.denied, true);
  assert.equal(existsSync(join(scripts.SCRIPTS_DIR, "Agent-Import")), false);

  const approved = await agentToolCall("script_save", args, true);
  assert.equal(approved.ui.approvals.length, 1);
  assert.equal(approved.result.action, "script_saved", approved.result.error);
  assert.equal(savedText("Agent-Import"), WITH_HELP);

  const blocked = await agentToolCall("script_save", { name: "Agent-Own", path: join(CONFIG_DIR, "tools", "helper.ps1"), description: "d" }, true);
  assert.equal(blocked.ui.approvals.length, 0, "a file that may not be imported never reaches the user");
  assert.equal(blocked.result.not_executed, true);
  assert.match(blocked.result.error, /Not saved: .*user-managed/);
});

test("the Scripts page imports a chosen file with a token, and refuses one with syntax errors", { skip: !windows, timeout: 180_000 }, async () => {
  const path = file("disk report (final).ps1", utf16le(WITH_HELP));
  const preview = await data.previewScriptImport(path);
  assert.match(preview.token, /^[0-9a-f]{32}$/);
  assert.equal(preview.path, path);
  assert.equal(preview.file, "disk report (final).ps1");
  assert.equal(preview.name, "disk-report-final");
  assert.equal(preview.exists, false);
  assert.equal(preview.description, "Lists the largest files in a folder.", "the description starts as the script's own synopsis");
  assert.equal(preview.text, WITH_HELP);
  assert.equal(preview.encoding, "UTF-16 LE with BOM");
  assert.deepEqual(preview.errors, []);
  assert.equal(preview.admin, null);

  await assert.rejects(data.importScriptFromDesktop("f".repeat(32), { name: "Disk-Report", description: "d" }), /no longer open/);
  for (const bad of [null, "x", [], 42]) await assert.rejects(data.importScriptFromDesktop(preview.token, bad), /Invalid import/);
  await assert.rejects(data.importScriptFromDesktop(preview.token, { name: "../x", description: "d" }), /Invalid script name/);
  await assert.rejects(data.importScriptFromDesktop(preview.token, { name: "Disk-Report", description: 7 }), /Invalid description/);
  await assert.rejects(data.importScriptFromDesktop(preview.token, { name: "Disk-Report", description: "  " }), /description/i);
  // A path in the fields is ignored: the file is the one that was chosen.
  const saved = await data.importScriptFromDesktop(preview.token, { name: "Disk-Report", description: "Lists big files.", path: join(folder, "Clear-Old.ps1") });
  assert.equal(saved.action, "script_saved", saved.error);
  assert.equal(saved.imported_from, path);
  assert.equal(savedText("Disk-Report"), WITH_HELP);
  assert.equal(scripts.readScriptMeta("Disk-Report").origin, "user");
  await assert.rejects(data.importScriptFromDesktop(preview.token, { name: "Disk-Report-2", description: "d" }), /no longer open/, "a token imports once");

  // A taken name is reported, and the same import then saves the next version.
  writeFileSync(path, utf8(WITH_HELP.replace("'done'", "'finished'")));
  const second = await data.previewScriptImport(path);
  const taken = await data.importScriptFromDesktop(second.token, { name: "Disk-Report", description: "Lists big files." });
  assert.equal(taken.exists, true);
  assert.equal(scripts.readScriptMeta("Disk-Report").version, 1);
  const replaced = await data.importScriptFromDesktop(second.token, { name: "Disk-Report", description: "Lists big files.", overwrite: true });
  assert.equal(replaced.version, 2);
  assert.equal((await data.previewScriptImport(file("Disk-Report.ps1", utf8(NO_HELP)))).exists, true);

  // A file that changes after it was shown is not saved.
  const third = await data.previewScriptImport(path);
  writeFileSync(path, utf8(RISKY));
  const changed = await data.importScriptFromDesktop(third.token, { name: "Changed-File", description: "d" });
  assert.match(changed.error, /changed on disk after it was shown/);
  assert.equal(existsSync(join(scripts.SCRIPTS_DIR, "Changed-File")), false);

  const risky = await data.previewScriptImport(path);
  assert.ok(risky.risks.length > 0);
  assert.ok(Array.isArray(risky.admin));
  assert.equal(risky.description, "", "no help, no suggested description");

  const broken = await data.previewScriptImport(file("Broken-Page.ps1", utf8(BROKEN)));
  assert.equal(broken.token, null, "nothing to import");
  assert.equal(broken.errors.length, 1);
  assert.equal(broken.errors[0].line, 1);
  assert.equal(typeof broken.errors[0].message, "string");
  assert.deepEqual(Object.keys(broken.errors[0]).sort(), ["column", "line", "message"]);
  await assert.rejects(data.importScriptFromDesktop(risky.token, { name: "After-Broken", description: "d" }), /no longer open/, "choosing another file closes the earlier import");
  await assert.rejects(data.previewScriptImport(join(CONFIG_DIR, "tools", "helper.ps1")), /user-managed/);
});

test("an earlier version is made current again as the next version", { skip: !windows, timeout: 180_000 }, async () => {
  const first = "param([string]$Name)\r\nWrite-Output \"one $Name\"\r\n";
  const second = first.replace("one", "two");
  await handlers.script_save({ name: "Versioned", text: first, description: "Says a number." });
  await handlers.script_save({ name: "Versioned", text: second, description: "Says a number.", overwrite: true });
  const versionOne = (await handlers.script_show({ name: "Versioned", version: 1 })).text;

  await assert.rejects(scripts.restoreScriptVersion({ name: "Versioned", version: 2 }), /earlier versions 1 to 1/);
  await assert.rejects(scripts.restoreScriptVersion({ name: "Versioned", version: 0 }), /earlier versions 1 to 1/);
  await assert.rejects(scripts.restoreScriptVersion({ name: "Versioned", version: "1" }), /earlier versions 1 to 1/);
  await assert.rejects(scripts.restoreScriptVersion({ name: "Nope", version: 1 }), /No saved script/);

  const detail = await data.restoreScriptFromDesktop("Versioned", 1);
  assert.equal(detail.current_version, 3);
  assert.equal(detail.version, 3);
  assert.equal(detail.text, versionOne, "version 3 holds version 1's text");
  assert.equal(detail.description, "Says a number.");
  const meta = scripts.readScriptMeta("Versioned");
  assert.equal(meta.versions.length, 3, "nothing is removed");
  assert.equal(meta.versions[2].restored_from, 1);
  assert.equal((await handlers.script_show({ name: "Versioned", version: 2 })).text.endsWith(second), true);
  await assert.rejects(data.restoreScriptFromDesktop("Versioned", 3), /earlier versions 1 to 2/);

  // A stored version that was changed outside Wingman is not what was saved.
  const stored = join(scripts.scriptFiles("Versioned").versions, "2.ps1");
  writeFileSync(stored, "Remove-Item C:\\ -Recurse -Force\r\n");
  await assert.rejects(data.restoreScriptFromDesktop("Versioned", 2), /changed outside Wingman/);
  assert.equal(scripts.readScriptMeta("Versioned").version, 3);

  await handlers.script_save({ name: "Single", text: first, description: "One version." });
  await assert.rejects(scripts.restoreScriptVersion({ name: "Single", version: 1 }), /no earlier version/);
});
