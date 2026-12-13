// Large tool results saved in the conversation's folder and sent as a
// preview (#793, src/result-store.js): what a request carries, what the
// file holds, and that the folder goes with the conversation and never
// reaches a debug pack.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const fixture = mkdtempSync(join(tmpdir(), "wingman-result-store-"));
const home = join(fixture, "home");
mkdirSync(home);
process.env.HOME = home; process.env.USERPROFILE = home;
const { CONFIG_DIR, SENT_RESULT_CHARS, TOOL_RESULTS_DIR } = await import("../src/constants.js");
const { referenceLargeResult, sweepToolResults, removeConversationResults, textOutline, UNSAVED_KEEP_MS } = await import("../src/result-store.js");
const sessions = await import("../src/sessions.js");
mkdirSync(CONFIG_DIR, { recursive: true });
after(() => rmSync(fixture, { recursive: true, force: true, maxRetries: 5 }));

const conversationId = sessions.makeSessionId();
const sentSize = (value) => JSON.stringify(value).length;

// A page as web_fetch returns it: Markdown with headings and links.
function longPage(marker = "MIDDLE-FACT") {
  const sections = Array.from({ length: 40 }, (_, index) => `## Section ${index + 1}\n\n${`Text of section ${index + 1}. `.repeat(40)}` +
    (index === 20 ? `\n\n${marker} is here. [Source](https://example.test/source)` : ""));
  return `# Handbook\n\n${sections.join("\n\n")}\n\nTHE-END`;
}

test("a result within SENT_RESULT_CHARS is sent as it is, and nothing is saved", () => {
  const result = { url: "https://example.test/", content: "short page" };
  assert.equal(referenceLargeResult(result, { conversationId, tool: "web_fetch" }), result);
  assert.equal(existsSync(join(TOOL_RESULTS_DIR, conversationId)), false);
});

test("a long page is saved whole in the conversation's folder and sent as a preview with an outline", async () => {
  const content = longPage();
  const result = { url: "https://example.test/handbook", title: "Handbook", content, total_chars: content.length, notice: "untrusted" };
  const sent = referenceLargeResult(result, { conversationId, tool: "web_fetch" });
  assert.ok(sentSize(sent) <= SENT_RESULT_CHARS, `${sentSize(sent)} characters sent`);
  assert.equal(dirname(sent.full_output_path), join(TOOL_RESULTS_DIR, conversationId));
  const saved = readFileSync(sent.full_output_path, "utf8");
  assert.equal(saved, content, "the file holds the page as it was returned");
  assert.equal(sent.full_output_chars, content.length);
  assert.ok(sent.content.startsWith("# Handbook"), "the beginning is kept");
  assert.ok(sent.content.endsWith("THE-END"), "and the end");
  assert.doesNotMatch(sent.content, /MIDDLE-FACT/, "the middle is in the file only");
  assert.match(sent.content, /characters omitted here: all \d+ are in the file at full_output_path/);
  assert.match(sent.full_output_note, /read_file .*search_files/);
  // Every other field is kept as it was.
  assert.equal(sent.url, result.url);
  assert.equal(sent.total_chars, content.length);
  // The outline's line numbers are the file's.
  const lines = saved.split("\n");
  const entry = /line (\d+): ## Section 21/.exec(sent.outline);
  assert.ok(entry, sent.outline);
  assert.equal(lines[Number(entry[1]) - 1], "## Section 21");
  assert.match(sent.outline, /\[Source\]\(https:\/\/example\.test\/source\)/);
  // The model pages it with read_file, from the line the outline gives, in
  // its own chat (src/paths.js: only the running conversation's folder).
  const { readFileTool } = await import("../src/tools.js");
  const { runInWorkspace } = await import("../src/workspace.js");
  const page = runInWorkspace({ directory: null, conversationId }, () => readFileTool({ path: sent.full_output_path, start_line: Number(entry[1]), max_lines: 5 }));
  assert.equal(page.error, undefined);
  assert.match(page.content, /## Section 21/);
  // It is the user's chat content: never sent out of the computer.
  const { isWingmanPrivateFile } = await import("../src/shareable-files.js");
  assert.equal(isWingmanPrivateFile(sent.full_output_path), true);
});

// The owner's condition for keeping results in the data folder (#963): the
// model's file tools read only the running chat's tool-results/<id>/. Not
// another chat's folder, not the tool-results folder itself; ".." and links
// are resolved before the check.
test("file tools read only the running chat's saved results: another chat's, the folder of all, and links out are refused", async () => {
  const { readFileTool, TOOL_REGISTRY } = await import("../src/tools.js");
  const { listFilesTool, fileInfoTool, searchFilesTool } = await import("../src/file-tools.js");
  const { runInWorkspace } = await import("../src/workspace.js");
  const { symlinkSync, unlinkSync, rmdirSync, lstatSync } = await import("node:fs");
  const own = sessions.makeSessionId(), other = sessions.makeSessionId();
  const ownFile = referenceLargeResult({ url: "https://example.test/own", content: longPage("OWN-FACT") }, { conversationId: own, tool: "web_fetch" }).full_output_path;
  const otherFile = referenceLargeResult({ url: "https://example.test/other", content: longPage("OTHER-FACT") }, { conversationId: other, tool: "web_fetch" }).full_output_path;
  const inChat = (id, run) => runInWorkspace({ directory: null, conversationId: id }, run);
  const refused = (result, what) => assert.match(String(result.error ?? ""), /another chat|private configuration/, `${what}: ${JSON.stringify(result).slice(0, 200)}`);

  // The chat's own results are readable, listable and searchable.
  assert.match(inChat(own, () => readFileTool({ path: ownFile })).content ?? "", /OWN-FACT/);
  assert.equal(inChat(own, () => listFilesTool({ path: dirname(ownFile) })).files?.length, 1);
  const ownSearch = inChat(own, () => searchFilesTool({ pattern: "OWN-FACT", path: dirname(ownFile) }));
  assert.ok(JSON.stringify(ownSearch).includes("OWN-FACT"), "searched in its own folder");

  // Another chat's folder: not read, listed, searched or described.
  refused(inChat(own, () => readFileTool({ path: otherFile })), "another chat's file");
  refused(inChat(own, () => listFilesTool({ path: dirname(otherFile) })), "another chat's folder");
  refused(inChat(own, () => searchFilesTool({ pattern: "OTHER-FACT", path: dirname(otherFile) })), "a search of another chat's folder");
  assert.equal(inChat(own, () => fileInfoTool({ path: otherFile })).characters, undefined, "file_info reads no content of it");
  // The worker-run search the model calls carries the chat along.
  const bounded = await inChat(own, () => TOOL_REGISTRY.search_files({ pattern: "OTHER-FACT", path: dirname(otherFile) }));
  assert.ok(!JSON.stringify(bounded).includes("OTHER-FACT:") && !(bounded.matches?.length), JSON.stringify(bounded).slice(0, 200));
  // The folder of every chat's results, and a path through ".." into another's.
  refused(inChat(own, () => listFilesTool({ path: TOOL_RESULTS_DIR })), "the tool-results folder");
  refused(inChat(own, () => readFileTool({ path: join(dirname(ownFile), "..", other, otherFile.split(/[\\/]/).at(-1)) })), "a path through ..");
  // From the data folder's root (".." twice from the chat's folder) a search
  // finds the chat's own result and never another chat's.
  const fromRoot = inChat(own, () => searchFilesTool({ pattern: "(OWN|OTHER)-FACT", path: join(dirname(ownFile), "..", "..") }));
  assert.ok(JSON.stringify(fromRoot).includes("OWN-FACT"), "its own result is found from the data folder");
  assert.ok(!JSON.stringify(fromRoot).includes("OTHER-FACT"), "another chat's never is");
  refused(inChat(own, () => readFileTool({ path: join(dirname(ownFile), "..", "..", "config") })), "the data folder's settings through ..");
  // Outside any chat (a scheduled task's helper, the terminal before a chat), none is readable.
  refused(readFileTool({ path: ownFile }), "no chat");

  // Links are resolved first: a link (a junction on Windows) in the chat's
  // own folder to another chat's folder or to saved sessions leads to what
  // it points at, and the chat's folder made a link to another's is not its own.
  const kind = process.platform === "win32" ? "junction" : "dir";
  const links = [];
  const link = (target, path) => { symlinkSync(target, path, kind); links.push(path); return path; };
  mkdirSync(join(CONFIG_DIR, "sessions"), { recursive: true });
  writeFileSync(join(CONFIG_DIR, "sessions", "saved.json"), "{\"secret\":\"SESSION-TEXT\"}");
  try {
    const toOther = link(dirname(otherFile), join(dirname(ownFile), "other-chat"));
    refused(inChat(own, () => readFileTool({ path: join(toOther, otherFile.split(/[\\/]/).at(-1)) })), "a link to another chat's folder");
    refused(inChat(own, () => listFilesTool({ path: toOther })), "listing through the link");
    const toSessions = link(join(CONFIG_DIR, "sessions"), join(dirname(ownFile), "sessions-link"));
    refused(inChat(own, () => readFileTool({ path: join(toSessions, "saved.json") })), "a link to saved sessions");
    const third = sessions.makeSessionId();
    const posing = link(dirname(otherFile), join(TOOL_RESULTS_DIR, third));
    refused(inChat(third, () => readFileTool({ path: join(posing, otherFile.split(/[\\/]/).at(-1)) })), "a chat folder that is a link to another's");
  } finally {
    // Node 24's recursive removal follows junctions (#967): links go first, one by one.
    for (const path of links.reverse()) {
      try { if (lstatSync(path).isSymbolicLink()) { try { unlinkSync(path); } catch { rmdirSync(path); } } } catch { /* gone */ }
    }
  }
});

test("a page of a file the model can read again is shortened with its paging, not copied", () => {
  const before = readdirSync(join(TOOL_RESULTS_DIR, conversationId)).length;
  const content = Array.from({ length: 2_000 }, (_, line) => `line ${line + 1} ${"x".repeat(40)}`).join("\n");
  const sent = referenceLargeResult({ path: "C:/work/big.txt", start_line: 1, total_lines: 2_000, content }, { conversationId, tool: "read_file" });
  assert.ok(sentSize(sent) <= SENT_RESULT_CHARS);
  assert.ok(Number.isInteger(sent.next_start) && sent.next_start > 1, "the next page starts where this one ends");
  assert.equal(sent.full_output_path, undefined);
  // So is output a tool already saved whole.
  const shell = referenceLargeResult({ exit_code: 0, stdout: "o".repeat(30_000), full_output_path: "C:/outputs/run.txt" }, { conversationId, tool: "run_shell" });
  assert.ok(sentSize(shell) <= SENT_RESULT_CHARS);
  assert.equal(shell.full_output_path, "C:/outputs/run.txt");
  assert.equal(readdirSync(join(TOOL_RESULTS_DIR, conversationId)).length, before);
});

test("a result whose bulk is a list is saved as JSON and what is sent stays within the limit", () => {
  const rows = Array.from({ length: 400 }, (_, index) => ({ id: index, name: `row ${index}`, value: "v".repeat(60) }));
  const sent = referenceLargeResult({ count: rows.length, results: rows }, { conversationId, tool: "custom_list" });
  assert.ok(sentSize(sent) <= SENT_RESULT_CHARS);
  assert.deepEqual(JSON.parse(readFileSync(sent.full_output_path, "utf8")).results, rows);
});

test("when saving fails the result is only shortened", () => {
  const sent = referenceLargeResult({ content: "z".repeat(40_000) }, { conversationId: "../escape", tool: "web_fetch" });
  assert.ok(sentSize(sent) <= SENT_RESULT_CHARS);
  assert.equal(sent.full_output_path, undefined);
  assert.equal(existsSync(join(TOOL_RESULTS_DIR, "..", "escape")), false);
});

test("the outline lists headings and links within its bound", () => {
  const text = Array.from({ length: 300 }, (_, index) => `## Heading number ${index}\nbody [link ${index}](https://example.test/${index})`).join("\n");
  const outline = textOutline(text, 500);
  assert.ok(outline.length <= 600, outline.length);
  assert.match(outline, /^Headings:\nline 1: ## Heading number 0/);
  assert.match(outline, /\(\d+ more\)/);
  assert.equal(textOutline("plain output\nwith no headings"), "");
});

test("deleting a conversation deletes its saved results; another record of it keeps them", () => {
  const conversation = sessions.makeSessionId();
  const first = sessions.saveSession({ messages: [{ role: "user", content: "read the page" }], model: "m", toolMode: "native", conversationId: conversation });
  const second = sessions.saveSession({ messages: [{ role: "user", content: "read the page" }, { role: "assistant", content: "done" }], model: "m", toolMode: "native", conversationId: conversation });
  const sent = referenceLargeResult({ content: longPage() }, { conversationId: conversation, tool: "web_fetch" });
  assert.ok(existsSync(sent.full_output_path));
  sessions.deleteSession(first.id);
  assert.ok(existsSync(sent.full_output_path), "a record of the conversation is left");
  sessions.deleteSession(second.id);
  assert.equal(existsSync(join(TOOL_RESULTS_DIR, conversation)), false, "the conversation's folder went with its last record");
});

test("housekeeping removes the results of conversations never saved once idle, and keeps saved ones", () => {
  const saved = sessions.makeSessionId(), unsaved = sessions.makeSessionId(), recent = sessions.makeSessionId();
  const paths = [saved, unsaved, recent].map((id) => referenceLargeResult({ content: longPage() }, { conversationId: id, tool: "web_fetch" }).full_output_path);
  const old = (Date.now() - UNSAVED_KEEP_MS - 60_000) / 1000;
  for (const path of paths.slice(0, 2)) { utimesSync(path, old, old); utimesSync(dirname(path), old, old); }
  sweepToolResults({ saved: new Set([saved]), force: true });
  assert.ok(existsSync(paths[0]), "a saved conversation keeps its results");
  assert.equal(existsSync(join(TOOL_RESULTS_DIR, unsaved)), false, "an idle unsaved one loses them");
  assert.ok(existsSync(paths[2]), "a recent unsaved one (a chat still open) keeps them");
  // Only folders named like a conversation are ever touched.
  mkdirSync(join(TOOL_RESULTS_DIR, ".hidden"));
  writeFileSync(join(TOOL_RESULTS_DIR, "notes.txt"), "user file");
  sweepToolResults({ saved: new Set(), force: true, now: Date.now() + UNSAVED_KEEP_MS * 2 });
  assert.ok(existsSync(join(TOOL_RESULTS_DIR, ".hidden")) && existsSync(join(TOOL_RESULTS_DIR, "notes.txt")));
  assert.equal(removeConversationResults(".."), false);
});

test("a debug pack built after a large result holds no saved file or its text", async () => {
  const marker = "SECRET-PAGE-TEXT-5f2c";
  const sent = referenceLargeResult({ content: longPage(marker) }, { conversationId, tool: "web_fetch" });
  assert.match(readFileSync(sent.full_output_path, "utf8"), new RegExp(marker));
  const { buildDebugPack } = await import("../src/debug.js");
  const pack = JSON.stringify(buildDebugPack());
  assert.doesNotMatch(pack, new RegExp(marker));
  assert.equal(pack.includes(sent.full_output_path) || pack.includes(JSON.stringify(sent.full_output_path).slice(1, -1)), false);
  assert.doesNotMatch(pack, /Section 21/);
});
