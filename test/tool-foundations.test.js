import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, readdirSync,
  symlinkSync, linkSync, lstatSync, statSync, chmodSync, existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, basename, parse } from "node:path";
import { removeTree } from "./helpers/fixture-home.js";

// Import path constants only after isolating both home and workspace. No actual
// Wingman configuration, extension, provider, or PowerShell process is accessed.
const fixture = mkdtempSync(join(tmpdir(), "edith-tool-foundations-"));
const home = join(fixture, "home");
const workspace = join(fixture, "workspace");
mkdirSync(home);
mkdirSync(workspace);
const oldCwd = process.cwd();
const oldHome = process.env.HOME;
const oldProfile = process.env.USERPROFILE;
process.env.HOME = home;
process.env.USERPROFILE = home;
process.chdir(workspace);
const constants = await import("../src/constants.js");
// The guidance file of the directory the tests run in.
const AGENTS_PATH = join(process.cwd(), constants.AGENTS_FILENAME);
const toolDefinitions = await import("../src/tool-definitions.js");
const { TOOL_DEFINITIONS, getToolEffect } = toolDefinitions;
const { validateSchemaValue } = await import("../src/tool-schema.js");
const { readFileTool, editFileTool } = await import("../src/tools.js");
const { writeClipboardTool } = await import("../src/clipboard.js");
const { notifyExecute } = await import("../src/notify.js");
const { formatToolApproval } = await import("../src/ui-helpers.js");
const { searchFilesTool, findFilesTool, globToRegExp, fileInfoTool, deletePathTool, movePathTool, makeDirectoryTool } = await import("../src/file-tools.js");
const { validateToolArguments, extractToolInvocations, prepareToolCalls, BridgeProtocolError, buildRequestMessages, toolResultMessage, looksLikeDetachedToolRefusal } = await import("../src/protocol.js");
const { loadCustomTools, readUserSkills } = await import("../src/extensions.js");
const { readAgentsContext } = await import("../src/config.js");
const { isHostRequestStart } = await import("../src/host-requests.js");
const { finishReply } = await import("../src/api.js");
const { atomicWriteFile, fileRevision } = await import("../src/file-writes.js");
const { writeDocumentBytes } = await import("../src/file-destination.js");
const { canonicalPath, describeDestructivePath } = await import("../src/paths.js");
assert.equal(constants.CONFIG_DIR, join(home, ".edith"));
mkdirSync(constants.CONFIG_DIR);
writeFileSync(constants.CONFIG_PATH, "fixture-secret-only");
writeFileSync(constants.LEGACY_NOTES_PATH, "fixture-secret-only");
writeFileSync(AGENTS_PATH, "fixture guidance");
for (const directory of [constants.TOOLS_DIR, constants.SKILLS_DIR, constants.SESSION_DIR, constants.SCRATCH_DIR]) mkdirSync(directory);

after(() => {
  process.chdir(oldCwd);
  if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome;
  if (oldProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = oldProfile;
  removeTree(fixture);
});

function file(name, content = "before\n") {
  const path = join(workspace, name);
  writeFileSync(path, content);
  return path;
}
function symlinkOrSkip(t, target, path, type) {
  try { symlinkSync(target, path, type); return true; }
  catch (err) { if (["EPERM", "EACCES", "ENOTSUP"].includes(err.code)) { t.skip(`Symlink unavailable: ${err.code}`); return false; } throw err; }
}

test("private configuration cannot be read, searched directly/recursively, or inspected as text", () => {
  assert.match(readFileTool({ filename: constants.CONFIG_PATH }).error, /private/);
  assert.match(searchFilesTool({ path: constants.CONFIG_PATH, pattern: "secret" }).error, /private/);
  assert.deepEqual(searchFilesTool({ path: home, pattern: "secret" }).matches, []);
  assert.equal(fileInfoTool({ path: constants.CONFIG_PATH }).characters, undefined);
  const hardlink = join(workspace, "config-hardlink");
  linkSync(constants.CONFIG_PATH, hardlink);
  assert.match(readFileTool({ filename: hardlink }).error, /private/);
  assert.match(searchFilesTool({ path: hardlink, pattern: "secret" }).error, /private/);
  assert.equal(searchFilesTool({ path: workspace, pattern: "secret" }).matches.length, 0);
  assert.match(editFileTool({ path: hardlink, old_str: "secret", new_str: "oops" }).error, /private/);
  assert.ok(deletePathTool({ path: hardlink }).error);
});

test("saved provider keys are private, in providers.json and in the temporary files it is written through", () => {
  const secret = "sk-FAKE-provider-one-1111";
  const temporaries = [`${constants.PROVIDERS_PATH}.0b0f6f3e-5d0e-4b1c-9d55-6a1f0c2d3e4f.tmp`, join(constants.CONFIG_DIR, ".config-4242-0b0f6f3e-5d0e-4b1c-9d55-6a1f0c2d3e4f.tmp")];
  for (const path of [constants.PROVIDERS_PATH, ...temporaries]) {
    writeFileSync(path, JSON.stringify({ providers: [{ id: "one", apiKey: secret }] }));
    assert.match(readFileTool({ filename: path }).error, /private/, path);
    assert.match(searchFilesTool({ path, pattern: "apiKey" }).error, /private/, path);
    assert.equal(fileInfoTool({ path }).characters, undefined, path);
  }
  assert.deepEqual(searchFilesTool({ path: constants.CONFIG_DIR, pattern: "sk-FAKE" }).matches, []);
  assert.match(readFileTool({ filename: "~/.edith/providers.json" }).error, /private/);
  // An ordinary temporary file elsewhere is still an ordinary file.
  const ordinary = file("notes.txt.0b0f6f3e-5d0e-4b1c-9d55-6a1f0c2d3e4f.tmp", "plain\n");
  assert.equal(readFileTool({ filename: ordinary }).error, undefined);
  for (const path of [constants.PROVIDERS_PATH, ...temporaries]) rmSync(path);
});

test("protected descendants and dangerous parent deletes/moves are refused", () => {
  assert.ok(describeDestructivePath(parse(workspace).root));
  for (const directory of [constants.TOOLS_DIR, constants.SKILLS_DIR, constants.SESSION_DIR, constants.SCRATCH_DIR]) {
    const path = join(directory, "managed.txt");
    writeFileSync(path, "managed");
    assert.ok(editFileTool({ path, old_str: "managed", new_str: "oops" }).error);
    assert.ok(editFileTool({ path: join(directory, "new.txt"), old_str: "", new_str: "oops" }).error);
    assert.ok(deletePathTool({ path, recursive: true }).error);
    assert.ok(movePathTool({ source: path, destination: join(workspace, "moved.txt") }).error);
    assert.ok(makeDirectoryTool({ path: join(directory, "new-dir") }).error);
    assert.equal(readFileSync(path, "utf8"), "managed");
  }
  for (const path of [workspace, home, fixture, constants.CONFIG_DIR]) {
    assert.ok(deletePathTool({ path, recursive: true }).error);
    assert.ok(movePathTool({ source: path, destination: `${path}-moved` }).error);
    assert.ok(existsSync(path));
  }
  assert.ok(editFileTool({ path: AGENTS_PATH, old_str: "fixture", new_str: "oops" }).error);
  const ordinary = join(workspace, "ordinary-dir");
  assert.equal(makeDirectoryTool({ path: ordinary }).action, "directory_created");
  assert.equal(makeDirectoryTool({ path: ordinary }).action, "directory_ready");
  assert.equal(movePathTool({ source: ordinary, destination: `${ordinary}-moved` }).action, "moved");
  assert.equal(deletePathTool({ path: `${ordinary}-moved` }).action, "directory_deleted");
});

// \\localhost\C$\… is the same folder as C:\…; so is the path through
// 127.0.0.1 or the computer's own name.
test("a network path that leads back to this computer gets the same protection as the local path", (t) => {
  if (process.platform !== "win32") return t.skip("UNC paths are Windows paths");
  const viaShare = (path, host = "localhost") => `\\\\${host}\\${path[0]}$${path.slice(2)}`;
  try { statSync(viaShare(home)); } catch (err) { return t.skip(`The administrative share is not reachable here: ${err.code}`); }
  const session = join(constants.SESSION_DIR, "unc-fixture.json");
  const approvals = join(constants.CONFIG_DIR, "approvals.json");
  writeFileSync(session, '{"conversation":"private chat text"}\n');
  writeFileSync(approvals, '{"rules":[]}\n');
  t.after(() => { rmSync(session, { force: true }); rmSync(approvals, { force: true }); });
  for (const host of ["localhost", "127.0.0.1", "LOCALHOST"]) {
    assert.equal(canonicalPath(viaShare(session, host)), canonicalPath(session), host);
    assert.match(readFileTool({ filename: viaShare(session, host) }).error, /private/, host);
    assert.match(readFileTool({ filename: viaShare(constants.CONFIG_PATH, host) }).error, /private/, host);
  }
  assert.match(searchFilesTool({ path: viaShare(constants.SESSION_DIR), pattern: "private" }).error ?? "", /private|user-managed/);
  // The model cannot change its own approval rules or add a custom tool this way.
  assert.ok(editFileTool({ path: viaShare(approvals), old_str: "[]", new_str: '[{"tool":"*"}]' }).error);
  assert.equal(readFileSync(approvals, "utf8"), '{"rules":[]}\n');
  assert.ok(editFileTool({ path: viaShare(join(constants.TOOLS_DIR, "x.js")), old_str: "", new_str: "export default {}" }).error);
  assert.equal(existsSync(join(constants.TOOLS_DIR, "x.js")), false);
  // Deleting Wingman's folder, the home folder or the workspace is refused by either route.
  for (const path of [constants.CONFIG_DIR, home, workspace, fixture]) {
    assert.ok(describeDestructivePath(viaShare(path)), path);
    assert.ok(deletePathTool({ path: viaShare(path), recursive: true }).error, path);
    assert.ok(existsSync(path));
  }
  // An ordinary file in the workspace stays an ordinary file by either route.
  const ordinary = file("unc-ordinary.txt", "before\n");
  assert.equal(canonicalPath(viaShare(ordinary)), canonicalPath(ordinary));
  assert.equal(readFileTool({ filename: viaShare(ordinary) }).error, undefined);
  assert.equal(editFileTool({ path: viaShare(ordinary), old_str: "before", new_str: "after" }).error, undefined);
  assert.equal(readFileSync(ordinary, "utf8"), "after\n");
});

test("symlink aliases, missing descendants, and dangling protected aliases are protected", (t) => {
  const alias = join(workspace, "config-alias");
  if (!symlinkOrSkip(t, constants.CONFIG_DIR, alias, "junction")) return;
  assert.equal(canonicalPath(join(alias, "missing", "file")), canonicalPath(join(constants.CONFIG_DIR, "missing", "file")));
  assert.match(searchFilesTool({ path: join(alias, "config"), pattern: "secret" }).error, /private/);
  assert.ok(editFileTool({ path: join(alias, "skills", "new.txt"), old_str: "", new_str: "oops" }).error);
  assert.ok(makeDirectoryTool({ path: join(alias, "missing") }).error);
  assert.ok(deletePathTool({ path: alias, recursive: true }).error);
  assert.ok(movePathTool({ source: alias, destination: join(workspace, "alias-moved") }).error);
});

test("brace globs and literal exact names work for find and content search", () => {
  const root = join(workspace, "globs"); mkdirSync(root);
  for (const name of ["main.js", "other.ts", "main.js.bak", "domain.js", "a[1].js"]) writeFileSync(join(root, name), "needle\n");
  assert.deepEqual(findFilesTool({ path: root, pattern: "main.js" }).files.map((path) => basename(path)), ["main.js"]);
  assert.deepEqual(searchFilesTool({ path: root, pattern: "needle", glob: "main.js" }).matches.map((match) => basename(match.file)), ["main.js"]);
  assert.equal(findFilesTool({ path: root, pattern: "*.{js,ts}" }).count, 4);
  assert.equal(searchFilesTool({ path: root, pattern: "needle", glob: "*.{js,ts}" }).matches.length, 4);
  assert.equal(findFilesTool({ path: root, pattern: "a[1].js" }).count, 1);
  assert.ok(findFilesTool({ path: root, pattern: "" }).error);
  assert.throws(() => globToRegExp("*.{js,{ts,tsx}}"), /Nested/);
  assert.throws(() => globToRegExp("*.{js,ts"), /Unmatched/);
});

test("formatToolApproval renders edit_file as a readable diff and gives every other mutating tool its own readable format", () => {
  const edit = formatToolApproval({ name: "edit_file", args: { path: "src/foo.js", old_str: "a\nb", new_str: "a\nc" } });
  assert.match(edit, /^edit_file: src\/foo\.js\n\n- a\n- b\n\+ a\n\+ c$/);

  const replaceAll = formatToolApproval({ name: "edit_file", args: { path: "f", old_str: "x", new_str: "y", replace_all: true } });
  assert.match(replaceAll, /^edit_file: f \(replace_all\)/);

  const create = formatToolApproval({ name: "edit_file", args: { path: "new.js", old_str: "", new_str: "hi" } });
  assert.match(create, /\(create file\)\n\n\+ hi$/);

  const overwrite = formatToolApproval({ name: "edit_file", args: { path: "new.js", old_str: "", new_str: "hi", overwrite: true } });
  assert.match(overwrite, /\(whole-file overwrite; previous content not shown here\)/);

  const longNew = formatToolApproval({ name: "edit_file", args: { path: "big.js", old_str: "x", new_str: Array.from({ length: 250 }, (_, i) => `line${i}`).join("\n") } });
  assert.match(longNew, /\(50 more lines, truncated for review\)/);

  // No color is applied without a colorizer, so these assert the plain-text shape.
  const makeDir = formatToolApproval({ name: "make_directory", args: { path: "a/b" } });
  assert.equal(makeDir, "make_directory: a/b");

  const deletePath = formatToolApproval({ name: "delete_path", args: { path: "a/b", recursive: true } });
  assert.equal(deletePath, "delete_path: a/b\n  recursive: true");

  const movePath = formatToolApproval({ name: "move_path", args: { source: "a", destination: "b" } });
  assert.equal(movePath, "move_path: a -> b");

  const shell = formatToolApproval({ name: "run_shell", args: { command: "npm test", cwd: "C:\\work", timeout_ms: 5000 } });
  assert.equal(shell, "$ npm test\n  cwd: C:\\work\n  timeout: 5000ms");

  // Any other tool (custom tools, computer, notify, clipboard) gets a
  // headline + key/value listing instead of a raw JSON dump.
  const generic = formatToolApproval({ name: "notify", args: { title: "Hi", message: "There" } });
  assert.equal(generic, "notify\n  title: Hi\n  message: There");

  const withPathHeadline = formatToolApproval({ name: "computer", args: { action: "click", x: 10, y: 20 } });
  assert.equal(withPathHeadline, "computer: click\n  x: 10\n  y: 20");
});

test("the expanded build/cache skip list is pruned, and matching still works by name in nested directories", () => {
  const root = join(workspace, "skiplist"); mkdirSync(root);
  mkdirSync(join(root, "src", "nested"), { recursive: true });
  writeFileSync(join(root, "src", "nested", "keep.js"), "needle\n");
  for (const junk of ["bin", "obj", "target", ".idea", ".pytest_cache", "coverage"]) {
    const junkDir = join(root, junk); mkdirSync(junkDir);
    writeFileSync(join(junkDir, "keep.js"), "needle\n");
  }
  assert.deepEqual(findFilesTool({ path: root, pattern: "keep.js" }).files.map((path) => basename(path)), ["keep.js"]);
  assert.equal(searchFilesTool({ path: root, pattern: "needle" }).matches.length, 1);
});

const customDefinition = (parameters, effect) => [{ type: "function", function: { name: "custom", parameters }, ...(effect ? { effect } : {}) }];

test("bounded schema validation enforces supported types, presence, nested objects, enums and bounds", () => {
  const schema = { type: "object", properties: {
    count: { type: "integer", minimum: 1, maximum: 3 },
    enabled: { type: "boolean" },
    nested: { type: "array", minItems: 1, maxItems: 2, items: { type: "object", properties: {
      label: { type: "string", enum: ["ok", "no"], minLength: 2, maxLength: 2 },
      ratio: { type: "number", exclusiveMinimum: 0, exclusiveMaximum: 1 },
      empty: { type: "null" },
    }, required: ["label", "ratio", "empty"], additionalProperties: false } },
  }, required: ["count", "enabled", "nested"], additionalProperties: false };
  const defs = customDefinition(schema);
  const valid = { count: 1, enabled: false, nested: [{ label: "ok", ratio: 0.5, empty: null }] };
  assert.equal(validateToolArguments("custom", valid, defs), valid);
  for (const invalid of [
    { ...valid, count: "1" }, { ...valid, count: 1.5 }, { ...valid, count: 0 }, { ...valid, count: 4 },
    { ...valid, enabled: "false" }, { ...valid, enabled: undefined }, { ...valid, extra: 1 },
    { ...valid, nested: [] }, { ...valid, nested: [valid.nested[0], valid.nested[0], valid.nested[0]] },
    { ...valid, nested: [{ ...valid.nested[0], label: "xx" }] },
    { ...valid, nested: [{ ...valid.nested[0], ratio: 1 }] },
    { ...valid, nested: [{ ...valid.nested[0], extra: true }] },
    { ...valid, nested: [{ label: "ok", ratio: 0.5 }] },
  ]) assert.throws(() => validateToolArguments("custom", invalid, defs), /custom arguments/);
  assert.throws(() => validateToolArguments("custom", { enabled: false }, defs), /missing required property count/);
  assert.throws(() => validateToolArguments("custom", {}, customDefinition({ type: "object", oneOf: [] })), /unsupported keyword oneOf/);
  assert.throws(() => validateToolArguments("custom", { x: NaN }, customDefinition({ type: "object", additionalProperties: true })), /JSON value/);
  assert.throws(() => validateToolArguments("custom", { x: 1n }, customDefinition({ type: "object" })), /JSON value/);
  assert.throws(() => validateToolArguments("custom", {}, customDefinition({ type: "object", properties: { x: { type: "array" } } })), /items schema/);
  let nested = { type: "string" };
  for (let i = 0; i < 18; i++) nested = { type: "object", properties: { x: nested } };
  assert.throws(() => validateToolArguments("custom", {}, customDefinition(nested)), /complexity/);
});

test("a note's source is free text, not a path", () => {
  for (const source of ["", "   ", "Email from Ana, 3 Nov\nSubject: fares", "https://example.test/fares"]) {
    assert.deepEqual(validateToolArguments("task_notes", { action: "add", text: "Fare is $212", source }), { action: "add", text: "Fare is $212", source });
  }
  // The same name is still a path where it is one.
  assert.throws(() => validateToolArguments("move_path", { source: "", destination: "b" }), /source needs a nonempty/);
});

test("a native call with empty arguments is a call without parameters", () => {
  const reply = (args) => ({ message: { tool_calls: [{ id: "c1", type: "function", function: { name: "read_clipboard", arguments: args } }] } });
  for (const empty of ["", "  ", "{}"]) {
    const [call] = prepareToolCalls(reply(empty), "native");
    assert.equal(call.name, "read_clipboard");
    assert.deepEqual(call.args, {});
  }
  assert.throws(() => prepareToolCalls(reply("{"), "native"), /Invalid JSON arguments for read_clipboard/);
});

test("a JPEG cut off inside its frame header is not an image", async () => {
  const { inspectImage } = await import("../src/image-format.js");
  // FF D8, fill bytes, then SOF0 whose two-byte segment ends the buffer.
  const truncated = Buffer.from([0xff, 0xd8, ...Array(9).fill(0xff), 0xc0, 0x00, 0x02]);
  assert.equal(inspectImage(truncated), null);
  const whole = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x10, 0x00, 0x20, 0x03, ...Array(9).fill(0), 0xff, 0xd9]);
  assert.deepEqual(inspectImage(whole), { mime: "image/jpeg", width: 32, height: 16 });
  for (let length = 0; length < whole.length; length++) assert.doesNotThrow(() => inspectImage(whole.subarray(0, length)), `cut at ${length}`);
});

test("builtin optional types, unknown keys and all path fields are checked clearly", () => {
  assert.throws(() => validateToolArguments("read_file", { filename: "a", max_lines: "1" }), /max_lines: expected integer/);
  assert.throws(() => validateToolArguments("read_file", { filename: "a", start_line: 0 }), /minimum/);
  assert.throws(() => validateToolArguments("edit_file", { path: "a", old_str: "a", new_str: "b", replace_all: "true" }), /expected boolean/);
  assert.throws(() => validateToolArguments("move_path", { source: " ", destination: "b" }), /source needs a nonempty/);
  assert.throws(() => validateToolArguments("move_path", { source: "a", destination: "b\u0000" }), /destination needs a nonempty/);
  assert.throws(() => validateToolArguments("run_shell", { command: "x", cwd: "" }), /cwd needs a nonempty/);
  assert.throws(() => validateToolArguments("read_file", { filename: "" }), /nonempty/);
  assert.throws(() => validateToolArguments("read_file", { filename: "a", bogus: true }), /unknown property bogus/);
  assert.throws(() => validateToolArguments("missing", {}), /Unknown host tool/);
  assert.deepEqual(validateToolArguments("custom", { path: 12 }, customDefinition({ type: "object", properties: { path: { type: "integer" } } })), { path: 12 });
});

test("bridge replies may sequence mutating operations in order; native mutating calls remain ordered and compatible", () => {
  assert.equal(extractToolInvocations('edith: read_file({"filename":"a"})\nedith: list_files({"path":"."})').length, 2);
  for (const request of [
    'edith: edit_file({"path":"a","old_str":"a","new_str":"b"})',
    'edith: make_directory({"path":"new"})',
    'edith: run_shell({"command":"Write-Output hello"})',
  ]) {
    assert.equal(extractToolInvocations(request).length, 1);
    assert.deepEqual(extractToolInvocations(`edith: list_files({"path":"."})\n${request}`).map(([name]) => name).slice(0, 1), ["list_files"]);
  }
  assert.throws(() => extractToolInvocations('edith: list_files({"path":"."})\nedith: nope({})'), /Unknown host tool/);
  const defs = customDefinition({ type: "object", properties: {}, additionalProperties: false });
  assert.equal(toolDefinitions.getToolEffect("custom", defs), "mutating");
  assert.equal(toolDefinitions.getToolEffect("unknown"), "mutating");
  assert.equal(extractToolInvocations("edith: custom({})\nedith: custom({})", defs).length, 2);
  defs[0].effect = "read-only";
  assert.equal(extractToolInvocations("edith: custom({})\nedith: custom({})", defs).length, 2);
  assert.equal(toolDefinitions.getToolEffect("make_directory"), "mutating");
  assert.ok(toolDefinitions.providerToolDefinitions().every((def) => !Object.hasOwn(def, "effect")));
  const calls = ["first", "second"].map((id) => ({ id, type: "function", function: { name: "edit_file", arguments: '{"path":"a","old_str":"a","new_str":"b"}' } }));
  assert.deepEqual(prepareToolCalls({ message: { tool_calls: calls } }, "native").map((call) => call.id), ["first", "second"]);
});

test("malformed or protocol-violating bridge replies raise BridgeProtocolError, not a bare Error", () => {
  assert.equal(typeof BridgeProtocolError, "function");
  const catchIt = (fn) => { try { fn(); return null; } catch (err) { return err; } };
  assert.ok(catchIt(() => extractToolInvocations('edith: list_files({"path":"."})\nedith: edit_files({"path":"a"})')) instanceof BridgeProtocolError);
  assert.ok(catchIt(() => extractToolInvocations("edith: not_json(nope)")) instanceof BridgeProtocolError);
  assert.ok(catchIt(() => validateToolArguments("missing", {})) instanceof BridgeProtocolError);
});

test("bridge replies may open with a note and end with requests in common model formats", () => {
  const read = 'edith: read_file({"filename":"a"})';
  const names = (text) => extractToolInvocations(text).map(([name]) => name);
  assert.deepEqual(names(`Let me check that file.\n${read}`), ["read_file"]);
  assert.deepEqual(names(`Checking both.\n\n${read}\nedith: list_files({"path":"."})`), ["read_file", "list_files"]);
  assert.deepEqual(names(read.replace("edith", "EDITH")), ["read_file"]);
  assert.deepEqual(names(`\`${read}\``), ["read_file"]);
  assert.deepEqual(names(`Here:\n\`\`\`text\n${read}\n\`\`\``), ["read_file"]);
  assert.deepEqual(extractToolInvocations("edith: list_scheduled_tasks()"), [["list_scheduled_tasks", {}]]);
  assert.deepEqual(extractToolInvocations('edith: read_file({\n  "filename": "a"\n})'), [["read_file", { filename: "a" }]]);
  assert.deepEqual(extractToolInvocations("Tool: a hammer.\nEdith said hi.\n```js\nx\n```"), [], "prose is not a request");
});

test("bridge replies that contain a request in the wrong shape are correctable errors, never ignored", () => {
  const read = 'edith: read_file({"filename":"a"})';
  assert.throws(() => extractToolInvocations(`${read}\nThen I will summarize.`), BridgeProtocolError);
  assert.throws(() => extractToolInvocations(`${read}\nThen I will summarize.`), /last lines of the reply/);
  assert.throws(() => extractToolInvocations(`edith: read_file({"filename":a})\n${read}`), /not valid JSON/);
  assert.throws(() => extractToolInvocations("edith: read_file"), /expected wingman: NAME/);
});

test("bridge requests alternate roles, echo short arguments and carry one footer per result batch", () => {
  const results = ["a", "b"].map((filename) => toolResultMessage({ name: "read_file", args: { filename } }, { content: filename }, "bridge"));
  const history = [{ role: "user", content: "read both" },
    { role: "assistant", content: 'edith: read_file({"filename":"a"})\nedith: read_file({"filename":"b"})' }, ...results];
  const messages = buildRequestMessages({ history, mode: "bridge" });
  assert.deepEqual(messages.map((m) => m.role), ["user", "assistant", "user"]);
  const batch = messages[2].content;
  assert.equal(batch.match(/WINGMAN HOST RESULT/g).length, 2);
  assert.equal(batch.match(/Continue the user's task/g).length, 1);
  assert.ok(batch.indexOf("Continue the user's task") > batch.lastIndexOf("WINGMAN HOST RESULT"));
  const write = toolResultMessage({ name: "write_file", args: { path: "big.txt", content: "Z".repeat(50_000) } }, { action: "wrote" }, "bridge");
  assert.ok(write.content.length < 500);
  assert.match(write.content, /"path":"big\.txt"/);
  assert.match(write.content, /<50000 characters>/);
});

test("the final bridge message includes the catalog, actual task, results and attachments", () => {
  const request = { role: "user", content: "Read notes.txt" };
  const earlier = [{ role: "user", content: "Hello" }, { role: "assistant", content: "Hello." }];
  const result = toolResultMessage({ name: "read_file", args: { filename: "notes.txt" } }, { content: "notes" }, "bridge");
  const image = { type: "image_url", image_url: { url: "data:image/png;base64,fixture" } };
  for (const promptCaching of [false, true]) {
    for (const tail of [[], [
      { role: "assistant", content: 'edith: read_file({"filename":"notes.txt"})' }, result,
      { role: "user", content: "EDITH CLIENT NOTE\nContinue the request." },
    ]]) {
      const history = [...earlier, request, ...tail];
      const original = structuredClone(history);
      const messages = buildRequestMessages({ history, mode: "bridge", guidance: "", guidanceEnabled: false, skills: [], toolDefinitions: undefined, categories: {}, promptCaching,
        turnState: { currentImages: [image] } });
      assert.doesNotMatch(JSON.stringify(messages[0]), /WINGMAN LOCAL CLIENT CONTEXT/);
      const current = messages.at(-1);
      assert.match(current.content[0].text, /^WINGMAN LOCAL CLIENT CONTEXT/);
      assert.match(current.content[0].text, /Available client operations:/);
      assert.match(current.content[1].text, /CURRENT USER REQUEST[^\n]*\nRead notes.txt/);
      if (tail.length) {
        assert.match(current.content[1].text, /WINGMAN HOST RESULT/);
        assert.match(current.content[1].text, /EDITH CLIENT NOTE/); // the fixture above, saved before the rename
      }
      assert.deepEqual(current.content.find(part => part.type === "image_url"), image);
      assert.equal(JSON.stringify(messages).split("WINGMAN LOCAL CLIENT CONTEXT").length - 1, 1);
      assert.deepEqual(messages.map(message => message.role), tail.length
        ? ["user", "assistant", "user", "assistant", "user"] : ["user", "assistant", "user"]);
      assert.deepEqual(history, original, "request construction must not modify stored history");
    }
  }
});

test("native requests send reasoning back only within the current request's tool loop", () => {
  const reasoning = { reasoning_content: "thinking", reasoning_details: [{ type: "reasoning.text", text: "plan", index: 0 }] };
  const call = (id) => ({ id, type: "function", function: { name: "list_files", arguments: '{"path":"."}' } });
  const history = [
    { role: "user", content: "earlier request" },
    { role: "assistant", content: "", tool_calls: [call("a")], ...reasoning },
    { role: "tool", tool_call_id: "a", content: "{}" },
    { role: "assistant", content: "Done.", ...reasoning },
    { role: "user", content: "current request" },
    { role: "assistant", content: "", tool_calls: [call("b")], ...reasoning },
    { role: "tool", tool_call_id: "b", content: "{}" },
  ];
  const assistants = buildRequestMessages({ history, mode: "native" }).filter((m) => m.role === "assistant");
  assert.equal(assistants.length, 3);
  for (const earlier of assistants.slice(0, 2)) {
    assert.equal(earlier.reasoning_details, undefined);
    assert.equal(earlier.reasoning_content, undefined);
  }
  assert.deepEqual(assistants[2].reasoning_details, reasoning.reasoning_details);
  assert.equal(assistants[2].reasoning_content, "thinking");
});

test("cloud-access refusals are recognized without flagging ordinary replies", () => {
  for (const text of [
    "I am Gemini Enterprise and don't have access to your local system as I run in the cloud.",
    "I do not have direct access to your computer.",
    "I'm Gemini Enterprise and can't control your computer",
    "I cannot control your computer.",
    "As an AI, I'm running in the cloud and can't see your files.",
    "I can't access your local filesystem.",
  ]) assert.ok(looksLikeDetachedToolRefusal(text), text);
  for (const text of [
    "The file notes.txt lists three tasks.",
    "Your backups run in the cloud every night.",
    "The service account has access to the shared drive.",
    "The remote app cannot control your computer.",
    "I cannot help you steal credentials from your computer.",
    // Wingman does not control desktop apps, so this may be true.
    "I can’t directly interact with your desktop.",
  ]) assert.ok(!looksLikeDetachedToolRefusal(text), text);
});

test("custom registration rejects invalid/duplicate/builtin names and unsupported schemas", async () => {
  const module = (name, extra = "") => `export default {name:${JSON.stringify(name)}, description:"A test tool.", parameters:{type:"object",properties:{},additionalProperties:false},execute:()=>({ok:true})${extra}};`;
  const sources = {
    "01-valid.mjs": module("unique"), "02-duplicate.mjs": module("unique"),
    "03-collision.mjs": module("read_file"), "04-invalid.mjs": module("bad-name"),
    "05-read.mjs": module("custom_read", ',effect:"read-only"'),
    "06-effect.mjs": module("bad_effect", ',effect:"harmless"'),
    "07-schema.mjs": 'export default {name:"bad_schema",description:"x",parameters:{type:"object",oneOf:[]},execute(){}};',
    "08-prototype.mjs": module("__proto__"), "09-empty-name.mjs": module(""), "10-null-name.mjs": module(null),
  };
  for (const [name, content] of Object.entries(sources)) writeFileSync(join(constants.TOOLS_DIR, name), content);
  const tools = await loadCustomTools();
  assert.equal(tools.filter((tool) => tool.error).length, 8);
  assert.equal(tools.filter((tool) => tool.name === "unique").length, 1);
  assert.equal(tools.find((tool) => tool.name === "unique").definition.effect, "mutating");
  assert.equal(tools.find((tool) => tool.name === "custom_read").definition.effect, "read-only");
  assert.ok(tools.find((tool) => tool.filename === "03-collision.mjs").error.includes("built-in"));
});

test("a custom tool without execute or a description is a load error, and each error is one warning line", async () => {
  const { customToolLoadWarnings, customToolsView } = await import("../src/extensions.js");
  for (const name of readdirSync(constants.TOOLS_DIR)) rmSync(join(constants.TOOLS_DIR, name), { force: true });
  writeFileSync(join(constants.TOOLS_DIR, "no_execute.mjs"), 'export default { name: "no_execute", description: "Does nothing." };');
  writeFileSync(join(constants.TOOLS_DIR, "no_description.mjs"), 'export default { name: "no_description", execute: () => ({}) };');
  writeFileSync(join(constants.TOOLS_DIR, "typo.mjs"), 'export default { name: "typo", description: "x", execute() { return {} ;');
  writeFileSync(join(constants.TOOLS_DIR, "fine.mjs"), 'export default { name: "fine", description: "Works.", effect: "read-only", execute: () => ({ ok: true }) };');
  const tools = await loadCustomTools();
  assert.match(tools.find((tool) => tool.filename === "no_execute.mjs").error, /no execute/);
  assert.match(tools.find((tool) => tool.filename === "no_description.mjs").error, /no description/);
  assert.ok(tools.find((tool) => tool.filename === "typo.mjs").error);
  const warnings = customToolLoadWarnings(tools);
  assert.equal(warnings.length, 3);
  assert.ok(warnings.every((line) => /^Custom tool \S+\.mjs did not load: /.test(line) && !line.includes("\n")));
  assert.deepEqual(customToolsView(tools).find((entry) => entry.file === "fine.mjs"), { name: "fine", file: "fine.mjs", effect: "read-only", error: "" });
  const broken = customToolsView(tools).find((entry) => entry.file === "typo.mjs");
  assert.equal(broken.name, ""); assert.ok(broken.error);
  for (const name of readdirSync(constants.TOOLS_DIR)) rmSync(join(constants.TOOLS_DIR, name), { force: true });
});

test("/tools new writes a template that loads cleanly and never overwrites a file", async () => {
  const { createCustomToolFile, customToolTemplate } = await import("../src/custom-tool-template.js");
  const { path } = createCustomToolFile("foo");
  assert.equal(path, join(constants.TOOLS_DIR, "foo.mjs"));
  const tools = await loadCustomTools();
  const foo = tools.find((tool) => tool.filename === "foo.mjs");
  assert.equal(foo.error, undefined);
  assert.equal(foo.name, "foo");
  assert.equal(foo.effect, "read-only");
  const progress = [];
  const result = await foo.execute({ text: "hello" }, { signal: new AbortController().signal, workspace, onOutput: (text) => progress.push(text) });
  assert.deepEqual(result, { ok: true, text: "hello", workspace });
  assert.equal(progress.length, 1);
  writeFileSync(path, "// mine\n");
  assert.throws(() => createCustomToolFile("foo"), /already exists/);
  assert.equal(readFileSync(path, "utf8"), "// mine\n");
  assert.throws(() => createCustomToolFile("read_file"), /built-in/);
  assert.throws(() => createCustomToolFile("../escape"), /Usage/);
  assert.throws(() => createCustomToolFile(""), /Usage/);
  assert.match(customToolTemplate("bar"), /workspace[\s\S]*onOutput/);
  rmSync(path, { force: true });
});

test("safe creation, explicit overwrite and revisions including paged reads", () => {
  const path = join(workspace, "create.txt");
  const created = editFileTool({ path, old_str: "", new_str: "one\ntwo\n" });
  assert.equal(created.action, "file_created");
  const read = readFileTool({ filename: path, max_lines: 1 });
  assert.equal(read.revision, fileRevision(readFileSync(path)));
  assert.equal(read.revision, created.revision);
  assert.ok(read.truncated);
  assert.match(editFileTool({ path, old_str: "", new_str: "oops" }).error, /overwrite:true/);
  assert.ok(editFileTool({ path, old_str: "", new_str: "oops", overwrite: true }).error);
  assert.ok(editFileTool({ path, old_str: "", new_str: "oops", expected_revision: read.revision }).error);
  assert.equal(readFileSync(path, "utf8"), "one\ntwo\n");
  writeFileSync(path, "one\nexternal\n");
  assert.match(editFileTool({ path, old_str: "one", new_str: "three", expected_revision: read.revision }).error, /Stale/);
  assert.match(editFileTool({ path, old_str: "", new_str: "oops", overwrite: true, expected_revision: read.revision }).error, /Stale/);
  const current = readFileTool({ filename: path }).revision;
  const overwritten = editFileTool({ path, old_str: "", new_str: "whole\n", overwrite: true, expected_revision: current });
  assert.equal(overwritten.action, "file_overwritten", JSON.stringify(overwritten));
  assert.equal(readFileSync(path, "utf8"), "whole\n");
  assert.match(editFileTool({ path, old_str: "whole", new_str: "legacy" }).note, /Compatibility/);
});

test("exact edits preserve CRLF, permissions, literal dollars, ambiguity guards and raw revision", () => {
  const path = file("exact.txt", "first\r\nrepeat\r\nrepeat\r\nlast\r\n");
  if (process.platform !== "win32") chmodSync(path, 0o640);
  const beforeStats = statSync(path);
  const beforeMode = beforeStats.mode;
  const original = readFileSync(path);
  assert.equal(editFileTool({ path, old_str: "repeat", new_str: "x" }).action, "multiple_matches");
  assert.equal(editFileTool({ path, old_str: "missing", new_str: "x" }).action, "old_str_not_found");
  assert.deepEqual(readFileSync(path), original);
  const result = editFileTool({ path, old_str: "first\nrepeat", new_str: "$&\nnew", expected_revision: fileRevision(original) });
  assert.equal(result.action, "modified");
  assert.equal(result.eol, "CRLF");
  assert.equal(readFileSync(path, "utf8"), "$&\r\nnew\r\nrepeat\r\nlast\r\n");
  assert.equal(statSync(path).mode, beforeMode);
  assert.equal(statSync(path).uid, beforeStats.uid);
  assert.equal(statSync(path).gid, beforeStats.gid);
  assert.equal(result.revision, fileRevision(readFileSync(path)));
  assert.equal(editFileTool({ path, old_str: "last", new_str: "last" }).action, "unchanged");
  assert.equal(editFileTool({ path, old_str: "", new_str: "a\nb\n", overwrite: true, expected_revision: result.revision }).action, "file_overwritten");
  assert.equal(readFileSync(path, "utf8"), "a\r\nb\r\n");
  const repeated = file("repeat.txt", "x x");
  assert.equal(editFileTool({ path: repeated, old_str: "x", new_str: "$&", replace_all: true }).replacements, 2);
  assert.equal(readFileSync(repeated, "utf8"), "$& $&");
  const invalid = file("invalid-utf8.txt", Buffer.from([0xff, 0xfe, 0x61]));
  assert.ok(editFileTool({ path: invalid, old_str: "", new_str: "x", overwrite: true, expected_revision: fileRevision(readFileSync(invalid)) }).error);
});

test("edits preserve symlink targets and refuse dangling links and multiply hardlinked files", (t) => {
  const target = file("link-target.txt");
  const alias = join(workspace, "editable-link.txt");
  if (!symlinkOrSkip(t, target, alias, "file")) return;
  assert.equal(editFileTool({ path: alias, old_str: "before", new_str: "after" }).action, "modified");
  assert.ok(lstatSync(alias).isSymbolicLink());
  assert.equal(readFileSync(target, "utf8"), "after\n");
  const dangling = join(workspace, "dangling.txt");
  symlinkSync(join(workspace, "nonexistent.txt"), dangling, "file");
  assert.ok(editFileTool({ path: dangling, old_str: "", new_str: "x" }).error);
  assert.ok(lstatSync(dangling).isSymbolicLink());
  const hardlink = join(workspace, "editable-hardlink.txt"); linkSync(target, hardlink);
  assert.match(editFileTool({ path: hardlink, old_str: "after", new_str: "oops" }).error, /hardlinked/);
  assert.equal(readFileSync(target, "utf8"), "after\n");
});

test("atomic writes reject destination conflicts and stale snapshots, cleaning temporary files on failure", () => {
  const path = file("atomic.txt");
  assert.throws(() => atomicWriteFile(path, "concurrent create"), /EEXIST/);
  assert.equal(readFileSync(path, "utf8"), "before\n");
  const stats = statSync(path);
  const previous = { mode: stats.mode, uid: stats.uid, gid: stats.gid, ino: stats.ino, dev: stats.dev, revision: fileRevision("stale") };
  assert.throws(() => atomicWriteFile(path, "replacement", previous), /changed during edit/);
  assert.equal(readFileSync(path, "utf8"), "before\n");
  const directory = join(workspace, "atomic-directory"); mkdirSync(directory);
  assert.throws(() => atomicWriteFile(directory, "replacement", previous), /changed during edit/);
  assert.deepEqual(readdirSync(workspace).filter((name) => /^\..+\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/.test(name)), []);
});


for (const during of ["unlock", "edit", "cancel"]) {
  test(`edit_file retries a busy file with its original revision and signal: ${during}`, async (t) => {
    const path = file("retry-edit-" + during + ".txt", "draft note");
    const controller = new AbortController();
    const rename = fs.renameSync;
    let attempts = 0;
    const mocked = t.mock.method(fs, "renameSync", (from, to) => {
      if (to !== path || attempts++ > 0) return rename(from, to);
      if (during === "edit") queueMicrotask(() => writeFileSync(path, "changed draft note"));
      if (during === "cancel") queueMicrotask(() => controller.abort());
      throw Object.assign(new Error("file is busy"), { code: "EPERM" });
    });
    syncBuiltinESMExports();
    try {
      const save = () => editFileTool({ path, old_str: "draft", new_str: "finished" }, { signal: controller.signal });
      if (during === "cancel") await assert.rejects(save, { name: "AbortError" });
      else {
        const result = await save();
        if (during === "edit") assert.match(result.error, /changed during edit/);
        else assert.equal(result.action, "modified", JSON.stringify(result));
      }
      assert.equal(readFileSync(path, "utf8"), during === "edit" ? "changed draft note" : during === "cancel" ? "draft note" : "finished note");
      if (during !== "unlock") assert.equal(attempts, 1);
      assert.equal(readdirSync(workspace).some(name => name.startsWith(".retry-edit-")), false);
    } finally { mocked.mock.restore(); syncBuiltinESMExports(); }
  });
}

test("a brief file lock retries the rename only while the reviewed file still matches", async (t) => {
  const rename = fs.renameSync;
  for (const edited of [false, true]) {
    const path = file(`brief-lock-${edited}.txt`, "reviewed");
    const previous = { ...statSync(path), revision: fileRevision("reviewed") };
    let attempts = 0;
    const mocked = t.mock.method(fs, "renameSync", (from, to) => {
      if (to !== path || attempts++ > 0) return rename(from, to);
      if (edited) writeFileSync(path, "someone else's edit");
      throw Object.assign(new Error("brief file lock"), { code: "EPERM" });
    });
    syncBuiltinESMExports();
    try {
      const save = () => writeDocumentBytes(path, "replacement", previous);
      if (edited) await assert.rejects(save, /changed during edit/);
      else await save();
      assert.equal(readFileSync(path, "utf8"), edited ? "someone else's edit" : "replacement");
      if (edited) assert.equal(attempts, 1);
      else assert.ok(attempts >= 2);
    } finally { mocked.mock.restore(); syncBuiltinESMExports(); }
  }
});

test("cancelling a save while the document is busy leaves the original and no temporary file", async (t) => {
  const path = file("cancel-busy.txt", "original");
  const previous = { ...statSync(path), revision: fileRevision("original") };
  const controller = new AbortController();
  const mocked = t.mock.method(fs, "renameSync", () => {
    queueMicrotask(() => controller.abort());
    throw Object.assign(new Error("busy"), { code: "EBUSY" });
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(writeDocumentBytes(path, "new", previous, controller.signal), { name: "AbortError" });
    assert.equal(mocked.mock.callCount(), 1);
    assert.equal(readFileSync(path, "utf8"), "original");
    assert.deepEqual(readdirSync(workspace).filter((name) => name.startsWith(".cancel-busy.txt.")), []);
  } finally { mocked.mock.restore(); syncBuiltinESMExports(); }
});

test("mocked ownership/rename failures leave originals and no temporary files", (t) => {
  const path = file("failure-cleanup.txt");
  const original = readFileSync(path);
  const stats = statSync(path);
  const previous = { mode: stats.mode, uid: stats.uid, gid: stats.gid, ino: stats.ino, dev: stats.dev, revision: fileRevision(original) };
  const checkUnchanged = () => {
    assert.deepEqual(readFileSync(path), original);
    assert.deepEqual(readdirSync(workspace).filter((name) => /^\..+\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/.test(name)), []);
  };
  try {
    t.mock.method(fs, "renameSync", () => { throw new Error("mocked rename failure (open target)"); });
    syncBuiltinESMExports();
    assert.throws(() => atomicWriteFile(path, "new", previous), /mocked rename failure/);
    checkUnchanged();
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
  if (process.platform !== "win32") {
    try {
      const actualFstat = fs.fstatSync;
      t.mock.method(fs, "fstatSync", (fd) => ({ ...actualFstat(fd), uid: stats.uid + 1 }));
      t.mock.method(fs, "fchownSync", () => { throw new Error("mocked EPERM"); });
      syncBuiltinESMExports();
      assert.throws(() => atomicWriteFile(path, "new", previous), /Cannot preserve file ownership/);
      checkUnchanged();
    } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
  }
});


test("read_file preserves paging terminators and mixed-EOL exact edit round-trips", () => {
  const path = file("mixed-eol.txt", "one\r\ntwo\nthree\r\n");
  const read = readFileTool({ filename: path });
  assert.equal(read.eol, "mixed");
  assert.equal(read.content, readFileSync(path, "utf8"));
  assert.equal(read.total_lines, 3);
  assert.equal(read.returned_lines, 3);
  const page = readFileTool({ filename: path, start_line: 2, max_lines: 1 });
  assert.equal(page.content, "two\n");
  assert.equal(page.eol, "mixed");
  assert.equal(page.revision, read.revision);
  assert.equal(page.returned_lines, 1);
  assert.ok(page.truncated);
  assert.equal(editFileTool({ path, old_str: "one\ntwo", new_str: "oops", expected_revision: read.revision }).action, "old_str_not_found");
  assert.equal(readFileSync(path, "utf8"), read.content);
  const replacement = "ONE\r\ntwo\nthree\r\n";
  assert.equal(editFileTool({ path, old_str: read.content, new_str: replacement, expected_revision: read.revision }).action, "modified");
  assert.equal(readFileSync(path, "utf8"), replacement);
  assert.equal(editFileTool({ path, old_str: "", new_str: "new\nwhole\r\n", overwrite: true, expected_revision: fileRevision(replacement) }).action, "file_overwritten");
  assert.equal(readFileSync(path, "utf8"), "new\nwhole\r\n");
  const crlf = file("read-crlf.txt", "one\r\ntwo\r\n");
  const crlfPage = readFileTool({ filename: crlf, start_line: 2, max_lines: 1 });
  assert.equal(crlfPage.content, "two\r\n");
  assert.equal(crlfPage.eol, "CRLF");
  assert.equal(crlfPage.truncated, undefined);
});

test("clipboard and notify tools validate arguments before touching PowerShell, and are registered with the right effect", async () => {
  assert.equal((await writeClipboardTool({})).error, "write_clipboard needs text as a string.");
  assert.match((await writeClipboardTool({ text: "x".repeat(4_001) })).error, /too long/);
  assert.equal((await notifyExecute({})).error, "notify needs a nonempty message.");
  assert.equal((await notifyExecute({ message: "  " })).error, "notify needs a nonempty message.");
  assert.match((await notifyExecute({ message: "x".repeat(501) })).error, /500 characters/);

  const definitions = new Map(toolDefinitions.TOOL_DEFINITIONS.map((tool) => [tool.function.name, tool]));
  assert.equal(definitions.get("read_clipboard").effect, "read-only");
  assert.equal(definitions.get("write_clipboard").effect, "mutating");
  // notify has a backend on every platform (toast, notify-send, osascript).
  assert.equal(definitions.has("notify"), true);
  if (process.platform === "win32") assert.equal(definitions.get("notify").effect, "mutating");
});

test("readUserSkills caches file content by mtime: unchanged files are not re-parsed, edited files are picked up", () => {
  const skillPath = join(constants.SKILLS_DIR, "cache-probe.md");
  writeFileSync(skillPath, "version one");

  const first = readUserSkills().find((skill) => skill.name === "cache-probe");
  assert.equal(first.content, "version one");

  // Unchanged on disk: the cache should serve the exact same object, not a
  // freshly re-read one.
  const second = readUserSkills().find((skill) => skill.name === "cache-probe");
  assert.equal(second, first);

  // Edited in place, same filename: mtime-based invalidation must still pick
  // this up rather than serving stale cached content.
  writeFileSync(skillPath, "version two");
  const third = readUserSkills().find((skill) => skill.name === "cache-probe");
  assert.equal(third.content, "version two");
  assert.notEqual(third, first);
});

test('structured user skills load selectively; malformed/private metadata files are omitted', () => {
  const valid = {
    version: 1, summary: 'Review records.', prerequisites: ['Source available'],
    parameters: { source: { type: 'string', required: true } }, applications: [],
    steps: ['Review records'], verification: ['Read back results'],
    failureRecovery: ['Stop on unknown effects'], provenance: { level: 'proposed', source: 'user-reviewed' },
  };
  const files = ['structured-valid.md', 'structured-bad.md', 'structured-private.md'];
  try {
    writeFileSync(join(constants.SKILLS_DIR, files[0]), `\`\`\`edith-skill-metadata\n${JSON.stringify(valid)}\n\`\`\`\n# Records`);
    writeFileSync(join(constants.SKILLS_DIR, files[1]), '\`\`\`edith-skill-metadata\n{bad\n\`\`\`\n# Records');
    writeFileSync(join(constants.SKILLS_DIR, files[2]), `\`\`\`edith-skill-metadata\n${JSON.stringify({ ...valid, summary: 'jane@example.org' })}\n\`\`\`\n# Records`);
    const loaded = readUserSkills();
    assert.equal(loaded.find(skill => skill.name === 'structured-valid')?.metadata?.version, 1);
    assert.equal(loaded.some(skill => skill.name === 'structured-bad' || skill.name === 'structured-private'), false);
  } finally {
    for (const file of files) rmSync(join(constants.SKILLS_DIR, file), { force: true });
  }
});

test("a personal skill file that does not load is reported with its file name and reason, never its text (#677)", async () => {
  const { readUserSkillFiles, skillLoadWarnings, skillLoadFailuresView } = await import("../src/extensions.js");
  const files = ["ok-skill.md", "long-sop.md", "bad-meta.md", "private-meta.md"];
  const valid = { version: 1, summary: "Review records.", prerequisites: ["Source available"], parameters: {}, applications: [],
    steps: ["Review records"], verification: ["Read back results"], failureRecovery: ["Stop"], provenance: { level: "proposed", source: "user-reviewed" } };
  try {
    writeFileSync(join(constants.SKILLS_DIR, files[0]), "# OK\n\n1. Do it.\n");
    writeFileSync(join(constants.SKILLS_DIR, files[1]), `# Long SOP\n\n${"SECRET-SOP-LINE do the thing.\n".repeat(1_200)}`);
    writeFileSync(join(constants.SKILLS_DIR, files[2]), "```edith-skill-metadata\n{\"summary\": SECRET-TYPO\n```\n# Records");
    writeFileSync(join(constants.SKILLS_DIR, files[3]), `\`\`\`edith-skill-metadata\n${JSON.stringify(valid)}\n\`\`\`\n# Records\n\nMail jane@example.org.`);
    const { skills, failures } = readUserSkillFiles();
    assert.ok(skills.some((skill) => skill.name === "ok-skill"));
    assert.equal(skills.some((skill) => ["long-sop", "bad-meta", "private-meta"].includes(skill.name)), false);
    assert.deepEqual(readUserSkills(), skills);
    const mine = failures.filter((failure) => files.includes(failure.filename));
    assert.deepEqual(mine.map((failure) => failure.filename), ["bad-meta.md", "long-sop.md", "private-meta.md"]);
    const warnings = skillLoadWarnings(mine);
    assert.match(warnings[0], /^Skill bad-meta\.md did not load: .*metadata/);
    assert.match(warnings[1], /^Skill long-sop\.md did not load: .*longer than 32,000 characters/);
    assert.match(warnings[2], /^Skill private-meta\.md did not load: .*(email|web address|path)/);
    assert.ok(warnings.every((line) => !line.includes("\n") && !/SECRET|jane@/.test(line)));
    assert.deepEqual(skillLoadFailuresView(mine).map((entry) => Object.keys(entry)), [["file", "reason"], ["file", "reason"], ["file", "reason"]]);
    assert.equal(skillLoadFailuresView(mine)[1].file, "long-sop.md");
    // A file that still fails is not read again until it changes; a fixed one loads.
    assert.equal(readUserSkillFiles().failures.find((failure) => failure.filename === "bad-meta.md"), mine[0]);
    writeFileSync(join(constants.SKILLS_DIR, files[2]), "# Records\n\n1. Fixed.\n");
    const fixed = readUserSkillFiles();
    assert.ok(fixed.skills.some((skill) => skill.name === "bad-meta"));
    assert.equal(fixed.failures.some((failure) => failure.filename === "bad-meta.md"), false);
  } finally {
    for (const file of files) rmSync(join(constants.SKILLS_DIR, file), { force: true });
  }
  assert.equal(readUserSkillFiles().failures.some((failure) => files.includes(failure.filename)), false);
});

test("readAgentsContext caches AGENTS.md content by mtime and picks up edits", () => {
  const first = readAgentsContext();
  assert.match(first.text, /fixture guidance/);

  const second = readAgentsContext();
  assert.equal(second.text, first.text);

  writeFileSync(AGENTS_PATH, "fixture guidance, revised");
  const third = readAgentsContext();
  assert.match(third.text, /fixture guidance, revised/);
  // What its caller reads, and nothing else (#687).
  assert.deepEqual(Object.keys(third).sort(), ["text", "warnings"]);
});

// 21. Effects come from one source; schemas validate once; images read once.
test("built-in tool effects come only from READ_ONLY_TOOLS", () => {
  assert.equal(getToolEffect("read_clipboard"), "read-only");
  assert.equal(getToolEffect("write_clipboard"), "mutating");
  assert.equal(getToolEffect("view_image"), "read-only");
  assert.equal(getToolEffect("run_shell"), "mutating");
  assert.equal(getToolEffect("batch_read"), "read-only");
  // delegate_task's effect follows the chosen subagent's access.
  assert.equal(getToolEffect("delegate_task", TOOL_DEFINITIONS, { agent: "researcher" }), "read-only");
  assert.equal(getToolEffect("delegate_task", TOOL_DEFINITIONS, { agent: "worker" }), "mutating");
  assert.equal(getToolEffect("delegate_task", TOOL_DEFINITIONS, { agent: "nobody" }), "mutating");
  // graph_request's follows what the request does (src/graph/policy.js).
  assert.equal(getToolEffect("graph_request", TOOL_DEFINITIONS, { path: "/me/messages" }), "read-only");
  assert.equal(getToolEffect("graph_request", TOOL_DEFINITIONS, { method: "PATCH", path: "/me/messages/A" }), "mutating");
  assert.equal(getToolEffect("graph_request", TOOL_DEFINITIONS, undefined), "mutating");
  // update_skill reads a skill with name alone and changes it with content.
  assert.equal(getToolEffect("update_skill", TOOL_DEFINITIONS, { name: "invoices" }), "read-only");
  assert.equal(getToolEffect("update_skill", TOOL_DEFINITIONS, { name: "invoices", content: "# Invoices", version: 1 }), "mutating");
  assert.equal(getToolEffect("update_skill", TOOL_DEFINITIONS, undefined), "read-only");
  const computed = ["delegate_task", "graph_request", "update_skill"];
  for (const definition of TOOL_DEFINITIONS) {
    if (computed.includes(definition.function.name)) assert.equal(typeof definition.effect, "function", definition.function.name);
    else assert.ok(["read-only", "mutating"].includes(definition.effect), definition.function.name);
  }
});

test("validateSchemaValue checks a schema once and still rejects bad schemas", () => {
  const schema = { type: "object", properties: { a: { type: "string" } }, additionalProperties: false };
  assert.deepEqual(validateSchemaValue({ a: "x" }, schema), { a: "x" });
  assert.throws(() => validateSchemaValue({ b: 1 }, schema), /unknown property b/);
  assert.throws(() => validateSchemaValue({}, { type: "object", bogus: true }), /unsupported keyword/);
  const readFile = TOOL_DEFINITIONS.find((tool) => tool.function.name === "read_file").function.parameters;
  assert.deepEqual(validateSchemaValue({ path: "a.txt" }, readFile), { path: "a.txt" });
  // The former name is not advertised; calls that still use it are checked in file-tools-listing.test.js.
  assert.throws(() => validateSchemaValue({ filename: "a.txt" }, readFile), /missing required property path/);
});

function callsWith(...entries) {
  return finishReply({ role: "assistant", content: null, tool_calls: entries.map(([name, args], index) => ({
    id: `call-${Math.random().toString(36).slice(2)}-${index}`, type: "function", function: { name, arguments: typeof args === "string" ? args : JSON.stringify(args ?? {}) } })) }, "tool_calls");
}

// 14. Only "edith: NAME(" starts a bridge request.
test("prose starting with Edith: is not a host request", () => {
  assert.equal(isHostRequestStart("Edith: here is what I found"), false);
  assert.equal(isHostRequestStart("edith: read_file({})"), true);
  assert.equal(isHostRequestStart("tool: list_files ({})"), true);
  assert.deepEqual(extractToolInvocations("Edith: summary of the results\nAll done."), []);
});

test("collectInvalid is opt-in; the default still rejects the reply", () => {
  const reply = callsWith(["read_file", "{bad"]);
  assert.throws(() => prepareToolCalls(reply, "native"), /Invalid JSON/);
  assert.equal(prepareToolCalls(reply, "native", undefined, { collectInvalid: true })[0].invalid.includes("Invalid JSON"), true);
});
