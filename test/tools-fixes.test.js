// Regression tests for the tool-layer review fixes (shell, paths, encodings,
// result budgets, OOXML/PDF extraction, approvals, writes and memory).
import test from "node:test";
import assert from "node:assert/strict";
import fs, {
  mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, readdirSync, realpathSync, linkSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, basename } from "node:path";

// A home directory with spaces gets its own 8.3 short name on Windows.
const home = mkdtempSync(join(tmpdir(), "edith tools fixes "));
process.env.HOME = home; process.env.USERPROFILE = home;
const workspace = join(home, "workspace");
mkdirSync(workspace);
process.chdir(workspace);

const constants = await import("../src/constants.js");
const { runShellTool, buildPowerShellScript, createOutputBuffer, SHELL_HEAD_CHARS } = await import("../src/shell.js");
const { boundToolResult } = await import("../src/tool-results.js");
const { canonicalPath, isProtectedPath, isPrivateConfigFile, describeProtection, wildcardToRegExp } = await import("../src/paths.js");
const { decodeText, encodeText, isProbablyBinaryFile } = await import("../src/binary.js");
const { TOOL_REGISTRY, readFileTool, editFileTool, READ_MAX_CHARS } = await import("../src/tools.js");
const { searchFilesTool, findFilesTool, movePathTool, globToRegExp: nameGlob, SEARCH_WORK_BUDGET_MS } = await import("../src/file-tools.js");
const { boundedFindFilesTool } = await import("../src/search-worker.js");
const { htmlToText, decodeBody, webFetchTool } = await import("../src/web.js");
const { parseRules, decideApproval, alwaysAllowRule, globToRegExp: pathGlob } = await import("../src/approvals.js");
const { atomicWriteFile } = await import("../src/file-writes.js");
const { memorySaveTool, memorySearchTool, listMemories } = await import("../src/memory.js");
const { storeAttachmentFromPath, describeAttachments } = await import("../src/attachments.js");
const { validateSchemaValue } = await import("../src/tool-schema.js");
const { TOOL_DEFINITIONS, getToolEffect } = await import("../src/tool-definitions.js");
const { createAgentToolHandlers } = await import("../src/agent-tools.js");
const { docxZip, basicDocx, paragraph, contentTypes, documentXml } = await import("./fixtures/docx-package.js");
const { xlsxZip } = await import("./fixtures/xlsx-package.js");
const { pptxZip, slide, shape, R: PPTX_REL } = await import("./fixtures/pptx-package.js");

test.after(() => { process.chdir(tmpdir()); rmSync(home, { recursive: true, force: true, maxRetries: 5 }); });

const windows = process.platform === "win32";
const XLSX_NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const OFFICE_REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const PACKAGE_REL = "http://schemas.openxmlformats.org/package/2006/relationships";
const CONTENT_TYPES = "http://schemas.openxmlformats.org/package/2006/content-types";

function file(name, content) {
  const path = join(workspace, name);
  writeFileSync(path, content);
  return path;
}

function shortPath(path) {
  if (!windows) return null;
  const result = spawnSync("cmd.exe", ["/d", "/s", "/c", `"for %I in ("${path}") do @echo %~sI"`],
    { windowsVerbatimArguments: true, encoding: "utf8" });
  const short = result.stdout?.trim();
  return short && short.toLowerCase() !== path.toLowerCase() && existsSync(short) ? short : null;
}

function spyOn(t, name) {
  const spy = t.mock.method(fs, name);
  syncBuiltinESMExports();
  return { spy, restore() { spy.mock.restore(); syncBuiltinESMExports(); } };
}

function mockFs(t, name, implementation) {
  const mock = t.mock.method(fs, name, implementation);
  syncBuiltinESMExports();
  return () => { mock.mock.restore(); syncBuiltinESMExports(); };
}

// 1. Native exit codes survive the PowerShell wrapper.
test("run_shell preserves native nonzero exit codes on Windows PowerShell", { skip: !windows }, async () => {
  assert.equal((await runShellTool({ command: "cmd /c exit 7" })).exit_code, 7);
  assert.equal((await runShellTool({ command: "cmd /c exit 7; Write-Output after" })).exit_code, 7);
  assert.equal((await runShellTool({ command: "Write-Output fine" })).exit_code, 0);
  assert.equal((await runShellTool({ command: "Write-Error boom" })).exit_code, 1);
  assert.match(buildPowerShellScript("x"), /\$edithOk = \$\?/);
});

// 7. Background descendants holding the pipes do not stall the call.
test("run_shell resolves soon after the shell exits even when a background child keeps the pipes", async () => {
  const command = windows
    ? "Start-Process -NoNewWindow -FilePath cmd.exe -ArgumentList '/c ping -n 9 127.0.0.1 >nul'; Write-Output started"
    : "sleep 8 & echo started";
  const started = Date.now();
  // The orphaned child must not hold the temporary home open as its cwd.
  const result = await runShellTool({ command, cwd: tmpdir(), timeout_ms: 30_000 });
  assert.equal(result.exit_code, 0, JSON.stringify(result));
  assert.match(result.stdout, /started/);
  assert.equal(result.timed_out, undefined);
  assert.ok(Date.now() - started < 6_000, `took ${Date.now() - started}ms`);
});

// 8. Long output keeps both ends and says so accurately.
test("run_shell keeps the head and tail of long output with an accurate note", async () => {
  const command = windows
    ? "Write-Output ('x' * 40000); Write-Output 'END-MARKER'"
    : "printf 'x%.0s' $(seq 1 40000); echo; echo END-MARKER";
  const result = await runShellTool({ command });
  assert.equal(result.truncated, true);
  assert.ok(result.stdout.startsWith("xxx"));
  assert.match(result.stdout, /END-MARKER/);
  assert.match(result.stdout, /characters omitted/);
  assert.match(result.note, /first 12,000 and last 12,000/);
  assert.ok(JSON.stringify(boundToolResult(result)).length <= constants.MAX_TOOL_RESULT_CHARS);
  assert.equal(boundToolResult(result).stdout, result.stdout, "fits the result budget without further cuts");

  const buffer = createOutputBuffer(5, 5);
  for (const chunk of ["abc", "defgh", "ijklmnop", "qrstuvwxyz"]) buffer.append(chunk);
  assert.equal(buffer.totalChars, 26);
  assert.equal(buffer.text(), "abcde\n… [16 characters omitted] …\nvwxyz");
  const small = createOutputBuffer(SHELL_HEAD_CHARS, 10);
  small.append("short");
  assert.equal(small.text(), "short");
  assert.equal(small.truncated, false);
});

test("boundToolResult keeps the end of command streams it must shorten", () => {
  const stdout = `${"a".repeat(50_000)}FINAL-ERROR`;
  const bounded = boundToolResult({ exit_code: 1, stdout, stderr: "" }, 20_000);
  assert.ok(bounded.stdout.startsWith("aaa"));
  assert.ok(bounded.stdout.endsWith("FINAL-ERROR"));
  assert.ok(JSON.stringify(bounded).length <= 20_000);
});

// 5. Character paging stays exact when the result budget shortens a page.
test("boundToolResult corrects next_start for character-paged content", () => {
  const content = '"'.repeat(50_000); // JSON escaping doubles the size.
  const bounded = boundToolResult({ url: "https://x.test", content, truncated: true, next_start: 50_100, total_chars: 200_000,
    note: "Returned characters 100-50100 of 200000." });
  const start = 100;
  assert.equal(bounded.next_start, start + bounded.content.length);
  assert.match(bounded.note, new RegExp(`start ${bounded.next_start}\\b`));
  const lastPage = boundToolResult({ content: '"'.repeat(50_000), total_chars: 50_000 });
  assert.equal(lastPage.next_start, lastPage.content.length);
});

const publicLookup = async () => [{ address: "93.184.215.14", family: 4 }];

test("web_fetch caps a page below the result budget and pages without gaps", async () => {
  const text = Array.from({ length: 100_000 }, (_, i) => String.fromCharCode(97 + (i % 26))).join("");
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response(text, { headers: { "content-type": "text/plain" } });
  try {
    const first = await webFetchTool({ url: "https://example.test/", max_chars: 60_000 }, { lookup: publicLookup });
    assert.equal(first.content.length, 40_000);
    assert.equal(first.next_start, 40_000);
    const second = await webFetchTool({ url: "https://example.test/", start: first.next_start, max_chars: 60_000 }, { lookup: publicLookup });
    assert.equal(first.content + second.content, text.slice(0, 80_000));
  } finally { globalThis.fetch = original; }
});

// 13. Declared character sets are honored.
test("web_fetch decodes the HTTP or meta charset", async () => {
  const latin = Buffer.from([0x43, 0x61, 0x66, 0xe9]); // "Café" in windows-1252
  assert.equal(decodeBody(latin, "text/plain; charset=windows-1252"), "Café");
  const html = Buffer.concat([Buffer.from('<html><head><meta charset="iso-8859-1"></head><body>'), latin, Buffer.from("</body></html>")]);
  assert.match(decodeBody(html, "text/html"), /Café/);
  const sjis = Buffer.from([0x82, 0xa0]); // "あ"
  assert.equal(decodeBody(sjis, "text/plain; charset=Shift_JIS"), "あ");
  assert.equal(decodeBody(Buffer.from("plain ü"), "text/plain"), "plain ü");
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response(html, { headers: { "content-type": "text/html" } });
  try {
    assert.match((await webFetchTool({ url: "https://example.test/charset" }, { lookup: publicLookup })).content, /Café/);
  } finally { globalThis.fetch = original; }
});

// 14. WebForms pages keep their content.
test("htmlToText keeps content inside <form> and drops only the controls", () => {
  const page = htmlToText(`<html><body><form id="aspnetForm" method="post"><input type="hidden" name="__VIEWSTATE" value="abc">
    <h1>Account summary</h1><p>Balance due: $42</p><select><option>Hidden choice</option></select>
    <textarea>draft text</textarea><button>Submit now</button></form></body></html>`);
  assert.match(page.text, /# Account summary/);
  assert.match(page.text, /Balance due: \$42/);
  assert.doesNotMatch(page.text, /Hidden choice|draft text|Submit now|VIEWSTATE/);
});

// 6. Big payload fields are shortened rather than dropped.
test("boundToolResult shortens memories, text and items instead of omitting the result", () => {
  const memories = Array.from({ length: 25 }, (_, i) => ({ name: `m${i}`, content: "z".repeat(8_000) }));
  const bounded = boundToolResult({ count: 25, memories });
  assert.equal(bounded.result_omitted, undefined);
  assert.ok(bounded.memories.length > 0);
  const clipboard = boundToolResult({ text: "c".repeat(100_000) });
  assert.equal(clipboard.result_omitted, undefined);
  assert.ok(clipboard.text.length > 0);
  const items = boundToolResult({ items: Array.from({ length: 20 }, () => ({ text: "i".repeat(8_000) })), start: 3, has_more: false });
  assert.equal(items.has_more, true);
  assert.equal(items.next_start, 3 + items.items.length);
});

test("memory_search caps its own output and marks previews", () => {
  for (let i = 0; i < 12; i++) {
    assert.equal(memorySaveTool({ name: `bulk-${i}`, description: "Bulk memory", type: "fact", content: `bulk ${"w".repeat(7_900)}` }).action, "memory_created");
  }
  const result = memorySearchTool({ query: "bulk", max_results: 25 });
  assert.equal(result.count, 12);
  assert.ok(JSON.stringify(result).length <= 45_000);
  assert.ok(result.memories.some((memory) => memory.content_truncated));
  assert.match(result.note, /memory_search name/);
  assert.equal(memorySearchTool({ name: "bulk-11" }).memories[0].content.length, 7_905);
});

// 20. Parsed memories are cached by directory listing and file stamps.
test("listMemories reuses parsed files until a memory changes", (t) => {
  memorySaveTool({ name: "cache-one", description: "First", type: "fact", content: "one" });
  listMemories();
  const reads = spyOn(t, "readFileSync");
  try {
    listMemories();
    listMemories();
    assert.equal(reads.spy.mock.callCount(), 0);
  } finally { reads.restore(); }
  memorySaveTool({ name: "cache-two", description: "Second", type: "fact", content: "two" });
  assert.ok(listMemories().some((memory) => memory.name === "cache-two"));
  listMemories()[0].status = "mutated";
  assert.notEqual(listMemories()[0].status, "mutated");
});

// 2. 8.3 short names resolve to the same canonical path.
test("canonicalPath expands Windows 8.3 short names, including for new files", { skip: !windows }, (t) => {
  const long = join(realpathSync.native(home), "Long Directory Name");
  mkdirSync(long, { recursive: true });
  const short = shortPath(long);
  if (!short) return t.skip("8.3 short names are disabled on this volume.");
  assert.equal(canonicalPath(short), canonicalPath(long));
  assert.equal(canonicalPath(join(short, "not-yet.txt")), canonicalPath(join(long, "not-yet.txt")));
});

test("protection checks match EDITH files through short and long path forms", { skip: !windows }, (t) => {
  mkdirSync(constants.SESSION_DIR, { recursive: true });
  writeFileSync(constants.CONFIG_PATH, "API_KEY=secret");
  const longHome = realpathSync.native(home);
  const shortHome = shortPath(longHome);
  if (!shortHome) return t.skip("8.3 short names are disabled on this volume.");
  for (const base of [longHome, shortHome]) {
    assert.equal(isPrivateConfigFile(join(base, ".edith", "config")), true, base);
    assert.equal(isProtectedPath(join(base, ".edith", "skills", "new.md")), true, base);
    assert.match(describeProtection(join(base, ".edith", "sessions", "s.json")), /private|user-managed/, base);
  }
});

// 4. One decoder for UTF-8, UTF-16 and legacy ANSI text.
test("decodeText handles BOMs, UTF-16 and windows-1252 and encodeText round-trips", () => {
  const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("héllo\r\n", "utf16le")]);
  assert.deepEqual(decodeText(utf16), { text: "héllo\r\n", encoding: "utf-16le", bom: true });
  assert.ok(encodeText("héllo\r\n", decodeText(utf16)).equals(utf16));
  const be = Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from("hi", "utf16le").swap16()]);
  assert.equal(decodeText(be).text, "hi");
  assert.ok(encodeText("hi", decodeText(be)).equals(be));
  const bom8 = Buffer.from("\uFEFFtext", "utf8");
  assert.deepEqual(decodeText(bom8), { text: "text", encoding: "utf-8", bom: true });
  assert.ok(encodeText("text", decodeText(bom8)).equals(bom8));
  assert.deepEqual(decodeText(Buffer.from([0x80, 0x41])), { text: "€A", encoding: "windows-1252", bom: false });
  assert.throws(() => decodeText(Buffer.from([0x80]), { fallback: null }), /not valid UTF-8/);
});

test("UTF-16 files are text for read_file, search_files, edit_file and attachments", () => {
  const path = file("ps-output.txt", Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("first line\r\nneedle here\r\n", "utf16le")]));
  assert.equal(isProbablyBinaryFile(path), false);
  const read = readFileTool({ path });
  assert.equal(read.error, undefined, JSON.stringify(read));
  assert.equal(read.content, "first line\r\nneedle here\r\n");
  assert.equal(read.encoding, "utf-16le");
  assert.equal(read.bom, true);
  assert.deepEqual(searchFilesTool({ path: workspace, pattern: "needle", glob: "ps-output.txt" }).matches.map((match) => match.line), [2]);
  const edit = editFileTool({ path, old_str: "needle here", new_str: "needle moved", expected_revision: read.revision });
  assert.equal(edit.action, "modified", JSON.stringify(edit));
  const bytes = readFileSync(path);
  assert.deepEqual([...bytes.subarray(0, 2)], [0xff, 0xfe]);
  assert.equal(bytes.subarray(2).toString("utf16le"), "first line\r\nneedle moved\r\n");
  assert.equal(readFileTool({ path }).revision, edit.revision);
  const attachment = storeAttachmentFromPath(path);
  assert.equal(attachment.kind, "text");
  assert.match(describeAttachments([attachment]), /needle moved/);
  const binary = file("real.bin1", Buffer.from([0xff, 0xfe, 0, 0, 1, 2]));
  assert.equal(isProbablyBinaryFile(binary), true);
});

test("windows-1252 files can be read and searched but edits are refused, not corrupted", () => {
  const original = Buffer.from([0x43, 0x61, 0x66, 0xe9, 0x0a]); // "Café\n"
  const path = file("ansi.txt", original);
  const read = readFileTool({ path });
  assert.equal(read.content, "Café\n");
  assert.equal(read.encoding, "windows-1252");
  assert.equal(searchFilesTool({ path, pattern: "Café" }).matches.length, 1);
  assert.match(editFileTool({ path, old_str: "Café", new_str: "Cafe" }).error, /windows-1252/);
  assert.ok(readFileSync(path).equals(original));
});

test("edit_file preserves a UTF-8 byte order mark", () => {
  const path = file("bom.txt", Buffer.from("\uFEFFalpha\n", "utf8"));
  assert.equal(readFileTool({ path }).content, "alpha\n");
  assert.equal(editFileTool({ path, old_str: "alpha", new_str: "beta" }).action, "modified");
  assert.ok(readFileSync(path).equals(Buffer.from("\uFEFFbeta\n", "utf8")));
});

test("CSV exported by Excel in the ANSI code page is extracted with a warning", () => {
  const path = file("excel.csv", Buffer.concat([Buffer.from("name,city\nJos"), Buffer.from([0xe9]), Buffer.from(",M"), Buffer.from([0xfc]), Buffer.from("nchen\n")]));
  const result = TOOL_REGISTRY.extract_document({ path });
  assert.equal(result.error, undefined, JSON.stringify(result));
  assert.deepEqual(result.items[0].cells, ["José", "München"]);
  assert.ok(result.warnings.some((warning) => /windows-1252/.test(warning)));
});

// 12. read_file pages fit the budget and report the exact next line.
test("read_file pages below the result budget with exact next_start, and accepts path", () => {
  const lines = Array.from({ length: 3_000 }, (_, i) => `line ${String(i + 1).padStart(5, "0")} ${"=".repeat(40)}\n`);
  const path = file("long.txt", lines.join(""));
  let start = 1;
  let collected = "";
  let pages = 0;
  for (;;) {
    const page = readFileTool({ path, start_line: start, max_lines: 20_000 });
    pages++;
    assert.ok(page.content.length <= READ_MAX_CHARS);
    assert.ok(JSON.stringify(boundToolResult(page)).length <= constants.MAX_TOOL_RESULT_CHARS);
    assert.equal(boundToolResult(page).content, page.content, "no second shortening");
    collected += page.content;
    if (!page.truncated) break;
    assert.equal(page.next_start, start + page.returned_lines);
    assert.match(page.note, new RegExp(`start_line ${page.next_start}\\.`));
    start = page.next_start;
  }
  assert.ok(pages > 1);
  assert.equal(collected, lines.join(""));
  assert.equal(readFileTool({ filename: path, max_lines: 1 }).content, lines[0]);
  const huge = readFileTool({ path: file("one-line.txt", "q".repeat(READ_MAX_CHARS + 10)) });
  assert.equal(huge.returned_lines, 0);
  assert.equal(huge.content.length, READ_MAX_CHARS);
  assert.match(huge.note, /not complete/);
  assert.equal(readFileTool({}).error, "read_file needs a path.");
});

test("read_file reuses its line index until the file changes", (t) => {
  const path = file("cached.txt", "a\nb\n");
  readFileTool({ path });
  const reads = spyOn(t, "readFileSync");
  try {
    assert.equal(readFileTool({ path, start_line: 2 }).content, "b\n");
    assert.equal(reads.spy.mock.callCount(), 0);
  } finally { reads.restore(); }
  writeFileSync(path, "a\nchanged and longer\n");
  assert.equal(readFileTool({ path, start_line: 2 }).content, "changed and longer\n");
});

// 9 and 10. find_files runs in the worker; searches stop before the kill timer.
test("find_files runs in the bounded worker and searches stop before the hard deadline", async () => {
  mkdirSync(join(workspace, "found"), { recursive: true });
  writeFileSync(join(workspace, "found", "target.md"), "x");
  const viaWorker = await TOOL_REGISTRY.find_files({ path: workspace, pattern: "target.md" });
  assert.deepEqual(viaWorker.files.map((path) => basename(path)), ["target.md"]);
  assert.deepEqual(viaWorker, findFilesTool({ path: workspace, pattern: "target.md" }));
  const controller = new AbortController(); controller.abort();
  assert.match((await boundedFindFilesTool({ path: workspace, pattern: "*" }, { signal: controller.signal })).error, /cancelled/);
  assert.ok(SEARCH_WORK_BUDGET_MS <= constants.DEFAULT_SEARCH_TIMEOUT_MS - 3_000);
});

// 11. The search privacy check still excludes hardlinked session files.
test("search excludes hardlinked session files while scanning ordinary files", (t) => {
  mkdirSync(constants.SESSION_DIR, { recursive: true });
  const session = join(constants.SESSION_DIR, "linked.json");
  writeFileSync(session, "PRIVATE-SESSION-TOKEN");
  try { linkSync(session, join(workspace, "alias.json")); } catch { return t.skip("hard links unavailable"); }
  writeFileSync(join(workspace, "public.json"), "PRIVATE-SESSION-TOKEN in public");
  const result = searchFilesTool({ path: workspace, pattern: "PRIVATE-SESSION-TOKEN" });
  assert.deepEqual(result.matches.map((match) => basename(match.file)), ["public.json"]);
});

// 17. Case-only renames and cross-volume moves.
test("move_path allows a case-only rename of the same file", { skip: !windows && process.platform !== "darwin" }, () => {
  const source = file("Report.txt", "data");
  const destination = join(workspace, "report.txt");
  const result = movePathTool({ source, destination });
  assert.equal(result.action, "moved", JSON.stringify(result));
  assert.ok(readdirSync(workspace).includes("report.txt"));
  const other = file("other.txt", "x");
  assert.match(movePathTool({ source: other, destination }).error, /already exists/);
});

test("move_path falls back to copy and delete across volumes", (t) => {
  const source = join(workspace, "cross-src");
  mkdirSync(join(source, "nested"), { recursive: true });
  writeFileSync(join(source, "nested", "a.txt"), "payload");
  const destination = join(workspace, "cross-dst");
  const restore = mockFs(t, "renameSync", () => { const error = new Error("cross-device link not permitted"); error.code = "EXDEV"; throw error; });
  let result;
  try { result = movePathTool({ source, destination }); } finally { restore(); }
  assert.equal(result.action, "moved", JSON.stringify(result));
  assert.equal(readFileSync(join(destination, "nested", "a.txt"), "utf8"), "payload");
  assert.equal(existsSync(source), false);
});

// 18. Allow rules cannot be stretched to chained commands.
test("command allow rules never auto-allow chained or substituted commands", () => {
  const { rules } = parseRules({ rules: [{ tool: "run_shell", command: "^git (status|diff|log)\\b", decision: "allow" }] });
  const decide = (command) => decideApproval({ name: "run_shell", args: { command } }, { readOnly: false, confirmTools: true, rules }).decision;
  assert.equal(decide("git status"), "allow");
  for (const command of ["git status; Remove-Item -Recurse C:\\x", "git status | Out-File x", "git log && rm -rf /", "git diff `whoami`",
    "git status $(Remove-Item x)", "git status\nRemove-Item x", "git log > C:\\Windows\\x", "git status (Remove-Item x)"]) {
    assert.equal(decide(command), "ask", command);
  }
  const chained = "git status; git log";
  const exact = parseRules({ rules: [alwaysAllowRule({ name: "run_shell", args: { command: chained } })] }).rules;
  assert.equal(decideApproval({ name: "run_shell", args: { command: chained } }, { readOnly: false, confirmTools: true, rules: exact }).decision, "allow");
  assert.equal(decideApproval({ name: "run_shell", args: { command: `${chained}; rm x` } }, { readOnly: false, confirmTools: true, rules: exact }).decision, "ask");
  const deny = parseRules({ rules: [{ tool: "run_shell", command: "^git", decision: "deny" }] }).rules;
  assert.equal(decideApproval({ name: "run_shell", args: { command: "git status; x" } }, { readOnly: false, confirmTools: false, rules: deny }).decision, "deny");
});

test("approval path rules compare canonical paths", () => {
  const target = join(workspace, "approved", "notes.md");
  mkdirSync(join(workspace, "approved"), { recursive: true });
  const { rules } = parseRules({ rules: [{ tool: "edit_file", path: `${join(workspace, "approved").replace(/\\/g, "/")}/**`, decision: "allow" }] });
  const decide = (path) => decideApproval({ name: "edit_file", args: { path } }, { readOnly: false, confirmTools: true, rules }).decision;
  assert.equal(decide(target), "allow");
  assert.equal(decide(join(workspace, "approved", "..", "elsewhere.md")), "ask");
  const short = shortPath(join(workspace, "approved"));
  if (short) assert.equal(decide(join(short, "notes.md")), "allow");
});

// 21. One glob implementation with each caller's semantics.
test("name globs and approval path globs share one implementation", () => {
  assert.ok(nameGlob("*.{js,ts}").test("MAIN.TS"));
  assert.ok(pathGlob("/a/**/b.md").test("/a/x/y/b.md"));
  assert.ok(!pathGlob("/a/*.md").test("/a/x/b.md"));
  assert.ok(pathGlob("/a/{b}.md").test("/a/{b}.md"), "approval rules keep literal braces");
  assert.throws(() => wildcardToRegExp("{a,{b}}"), /Nested/);
});

// 19. New files on filesystems without hard links.
test("atomicWriteFile creates new files without hard links when linking is unsupported", (t) => {
  const target = join(workspace, "fat32.txt");
  const restore = mockFs(t, "linkSync", () => { const error = new Error("operation not permitted"); error.code = "EPERM"; throw error; });
  try { atomicWriteFile(target, "on exfat"); } finally { restore(); }
  assert.equal(readFileSync(target, "utf8"), "on exfat");
  assert.deepEqual(readdirSync(workspace).filter((name) => name.includes(".edith-")), []);
  assert.throws(() => atomicWriteFile(target, "again"), /EEXIST|exist/);
});

test("atomicWriteFile reports the original failure, not a cleanup error", (t) => {
  const target = join(workspace, "masked.txt");
  const restoreWrite = mockFs(t, "fsyncSync", () => { throw new Error("disk full"); });
  const restoreUnlink = mockFs(t, "unlinkSync", () => { const error = new Error("cleanup denied"); error.code = "EACCES"; throw error; });
  try {
    assert.throws(() => atomicWriteFile(target, "x"), /disk full/);
  } finally { restoreUnlink(); restoreWrite(); }
  for (const name of readdirSync(workspace).filter((entry) => entry.includes(".edith-"))) rmSync(join(workspace, name));
});

// 3. Office-saved ZIP flags, data descriptors and common workbook parts.
test("DOCX with Office general-purpose flags or data descriptors is extracted", () => {
  const entries = { "[Content_Types].xml": contentTypes, "word/document.xml": documentXml(paragraph("Office saved")) };
  for (const [name, options] of [["flags", { flags: 0x0006 }], ["descriptor", { descriptor: true }],
    ["descriptor-unsigned", { descriptor: true, signature: false }], ["utf8", { flags: 0x0806 }]]) {
    const result = TOOL_REGISTRY.extract_document({ path: file(`${name}.docx`, docxZip(entries, options)) });
    assert.equal(result.error, undefined, `${name}: ${JSON.stringify(result)}`);
    assert.equal(result.items[0].text, "Office saved");
  }
  const encrypted = TOOL_REGISTRY.extract_document({ path: file("encrypted.docx", docxZip(entries, { flags: 0x0001 })) });
  assert.match(encrypted.error, /Malformed or unsafe/);
});

test("documents larger than 1 MB with media are extracted", () => {
  const media = Buffer.alloc(3_000_000, 7);
  const bytes = docxZip({ "[Content_Types].xml": contentTypes, "word/document.xml": documentXml(paragraph("Big file")), "word/media/image1.png": media }, { method: 0 });
  assert.ok(bytes.length > 1_000_000);
  const result = TOOL_REGISTRY.extract_document({ path: file("big.docx", bytes) });
  assert.equal(result.error, undefined, JSON.stringify(result));
  assert.equal(result.items[0].text, "Big file");
  const bomb = docxZip({ "[Content_Types].xml": contentTypes, "word/document.xml": documentXml(paragraph("x") + " ".repeat(8_000_000)) });
  assert.match(TOOL_REGISTRY.extract_document({ path: file("bomb.docx", bomb) }).error, /too large to read/);
});

function excelLikeWorkbook({ drawing = false } = {}) {
  const types = `<Types xmlns="${CONTENT_TYPES}"><Default Extension="xml" ContentType="application/xml"/>` +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="bin" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.printerSettings"/>' +
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
    '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
    '<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>' +
    '<Override PartName="/xl/calcChain.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.calcChain+xml"/></Types>';
  return xlsxZip(['<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1"><f>1+1</f><v>2</v></c></row>'], {
    "[Content_Types].xml": types,
    "xl/workbook.xml": `<workbook xmlns="${XLSX_NS}" xmlns:r="${OFFICE_REL}"><sheets><sheet name="First" sheetId="1" r:id="rId1"/></sheets><definedNames><definedName name="_xlnm.Print_Area" localSheetId="0">First!$A$1:$B$1</definedName></definedNames></workbook>`,
    "xl/_rels/workbook.xml.rels": `<Relationships xmlns="${PACKAGE_REL}"><Relationship Id="rId1" Type="${OFFICE_REL}/worksheet" Target="worksheets/sheet1.xml"/>` +
      `<Relationship Id="rId2" Type="${OFFICE_REL}/sharedStrings" Target="sharedStrings.xml"/><Relationship Id="rId3" Type="${OFFICE_REL}/calcChain" Target="calcChain.xml"/></Relationships>`,
    "xl/sharedStrings.xml": `<sst xmlns="${XLSX_NS}"><si><t>Shared text</t></si></sst>`,
    "xl/calcChain.xml": `<calcChain xmlns="${XLSX_NS}"><c r="B1" i="1"/></calcChain>`,
    "xl/printerSettings/printerSettings1.bin": Buffer.from([1, 2, 3, 0, 4]),
    "xl/worksheets/_rels/sheet1.xml.rels": `<Relationships xmlns="${PACKAGE_REL}"><Relationship Id="rId1" Type="${OFFICE_REL}/printerSettings" Target="../printerSettings/printerSettings1.bin"/>` +
      `<Relationship Id="rId2" Type="${OFFICE_REL}/hyperlink" Target="https://example.test/" TargetMode="External"/></Relationships>`,
    ...(drawing ? { "xl/drawings/drawing1.xml": "<xdr:wsDr xmlns:xdr=\"urn:x\"/>" } : {}),
  }, { flags: 0x0006 });
}

test("Excel-style XLSX with calcChain, printer settings, sheet rels and defined names is extracted", () => {
  const result = TOOL_REGISTRY.extract_document({ path: file("excel.xlsx", excelLikeWorkbook()) });
  assert.equal(result.error, undefined, JSON.stringify(result));
  assert.equal(result.complete, true, JSON.stringify(result.warnings));
  assert.deepEqual(result.items, [{ sheet: "First", row: 1, cells: { A: "Shared text", B: { formula: "1+1", cached_value: "2" } } }]);
  const drawing = TOOL_REGISTRY.extract_document({ path: file("drawing.xlsx", excelLikeWorkbook({ drawing: true })) });
  assert.equal(drawing.error, undefined, JSON.stringify(drawing));
  assert.equal(drawing.complete, false);
  assert.ok(drawing.warnings.some((warning) => /xl\/drawings\/drawing1\.xml/.test(warning)));
  assert.deepEqual(Object.keys(drawing.items[0].cells), ["A", "B"]);
});

test("PPTX hyperlinks keep their text instead of failing the deck", () => {
  const linked = slide(shape("Plain") + `<p:sp><p:txBody><a:p><a:r><a:rPr><a:hlinkClick r:id="rLink"/></a:rPr><a:t>Linked text</a:t></a:r></a:p></p:txBody></p:sp>`);
  const rels = `<Relationships xmlns="${PACKAGE_REL}"><Relationship Id="rLink" Type="${PPTX_REL}/hyperlink" Target="https://example.test/page" TargetMode="External"/></Relationships>`;
  const bytes = pptxZip([linked], { extra: { "ppt/slides/_rels/slide1.xml.rels": rels }, zip: { flags: 0x0006 } });
  const result = TOOL_REGISTRY.extract_document({ path: file("linked.pptx", bytes) });
  assert.equal(result.error, undefined, JSON.stringify(result));
  assert.deepEqual(result.items.map((item) => item.text), ["Plain", "Linked text"]);
  assert.ok(result.warnings.some((warning) => /Hyperlink targets/.test(warning)));
  assert.doesNotMatch(JSON.stringify(result), /example\.test/);
});

// 15. Parsed documents are cached by content hash for excerpt paging.
test("read_document_excerpt reuses the parsed document for the same content", (t) => {
  const path = file("paged.docx", basicDocx(Array.from({ length: 30 }, (_, i) => paragraph(`P${i}`)).join("")));
  const first = TOOL_REGISTRY.extract_document({ path, max_items: 5 });
  const inflate = spyOn(t, "readFileSync");
  try {
    const next = TOOL_REGISTRY.read_document_excerpt({ handle: first.handle, start: 6, max_items: 5 });
    assert.deepEqual(next.items.map((item) => item.text), ["P5", "P6", "P7", "P8", "P9"]);
    assert.equal(inflate.spy.mock.callCount(), 1, "only the hash check reads the file");
  } finally { inflate.restore(); }
});

// 16. Attachment notes point to extract_document.
test("non-text attachment notes recommend extract_document for supported formats", () => {
  const pdf = { name: "report.pdf", mime: "application/pdf", size: 10, path: "/x/report.pdf", kind: "file" };
  const zip = { name: "bundle.zip", mime: "application/zip", size: 10, path: "/x/bundle.zip", kind: "file" };
  const text = describeAttachments([pdf, zip]);
  assert.match(text, /report\.pdf[\s\S]*extract_document/);
  assert.doesNotMatch(text, /pdftotext/);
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

test("view_image reads the image file once", (t) => {
  const png = Buffer.alloc(33);
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(png);
  png.writeUInt32BE(13, 8); png.write("IHDR", 12, "ascii"); png.writeUInt32BE(2, 16); png.writeUInt32BE(3, 20);
  const path = file("tiny.png", png);
  const queued = [];
  const handlers = createAgentToolHandlers({ setPlan() {}, findSkill() {}, activateSkill() {}, queueImage: (message) => queued.push(message), delegate() {} });
  const reads = spyOn(t, "readFileSync");
  let result;
  try { result = handlers.view_image({ path }); } finally { reads.restore(); }
  assert.equal(result.action, "image_queued", JSON.stringify(result));
  assert.equal(reads.spy.mock.callCount(), 1);
  assert.equal(result.width, 2);
  assert.match(queued[0].content[1].image_url.url, /^data:image\/png;base64,/);
});
