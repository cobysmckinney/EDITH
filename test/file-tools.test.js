// The built-in file tools and attachments: creating files where hard links
// are unavailable, alternate data stream names, the chat's folder in searches,
// what a search skipped, the guidance file of a chosen folder, and attachment
// names.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs, { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, readdirSync, realpathSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Isolate the home folder and the start directory before any module reads them.
const fixture = realpathSync.native(mkdtempSync(join(tmpdir(), "edith-file-tools-")));
const originalCwd = process.cwd();
const originalEnv = { ...process.env };
const home = join(fixture, "home");
const workspace = join(home, "workspace");
mkdirSync(workspace, { recursive: true });
const settings = { API_URL: "https://fixture.invalid/v1", API_KEY: "fixture-not-a-secret", MODEL: "fixture", TOOL_MODE: "native" };
Object.assign(process.env, { HOME: home, USERPROFILE: home }, settings);
process.chdir(workspace);

const { CONFIG_DIR, CONFIG_PATH } = await import("../src/constants.js");
const { atomicWriteFile } = await import("../src/file-writes.js");
const { editFileTool, readFileTool } = await import("../src/tools.js");
const { searchFilesTool, findFilesTool, deletePathTool, movePathTool, makeDirectoryTool } = await import("../src/file-tools.js");
const { describeProtection, namesDataStream, workspaceAgentsPath, agentsPathChain } = await import("../src/paths.js");
const { boundedSearchFilesTool, boundedFindFilesTool } = await import("../src/search-worker.js");
const { runInWorkspace } = await import("../src/workspace.js");
const { readWorkspaceGuidance, saveGuidance, readAgentsContext } = await import("../src/config.js");
const { createAgent } = await import("../src/agent.js");
const { finishReply } = await import("../src/api.js");
mkdirSync(CONFIG_DIR, { recursive: true });
const writeSettings = () => writeFileSync(CONFIG_PATH, Object.entries(settings).map(([key, value]) => `${key}=${value}\n`).join(""));
writeSettings();

after(() => {
  process.chdir(originalCwd);
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
  Object.assign(process.env, originalEnv);
  rmSync(fixture, { recursive: true, force: true, maxRetries: 5 });
});

const windows = process.platform === "win32";
let folderCount = 0;
// A new empty folder inside the fixture.
function folder(name = "case") {
  const path = join(fixture, `${name}-${++folderCount}`);
  mkdirSync(path);
  return path;
}
function mockFs(t, name, implementation) {
  const mock = t.mock.method(fs, name, implementation);
  syncBuiltinESMExports();
  return () => { mock.mock.restore(); syncBuiltinESMExports(); };
}
function failing(code) {
  return () => { throw Object.assign(new Error(`${code}: link refused`), { code }); };
}
const leftovers = (directory) => readdirSync(directory).filter((name) => name.includes(".edith-"));

// --- New files where hard links are unavailable (exFAT, FAT32) ---------------

// Windows reports a refused hard link on FAT volumes as EISDIR; other systems
// and network shares use other codes.
for (const code of ["EISDIR", "UNKNOWN", "EPERM", "ENOTSUP", "EACCES"]) {
  test(`a new file is still created when the hard link fails with ${code}`, (t) => {
    const directory = folder("no-links");
    const target = join(directory, "created.txt");
    const restore = mockFs(t, "linkSync", failing(code));
    let result;
    try { result = editFileTool({ path: target, old_str: "", new_str: "on a memory card" }); } finally { restore(); }
    assert.equal(result.error, undefined, JSON.stringify(result));
    assert.equal(result.action, "file_created");
    assert.equal(readFileSync(target, "utf8"), "on a memory card");
    assert.deepEqual(leftovers(directory), []);
  });
}

test("a file that appeared meanwhile is never replaced by the fallback", (t) => {
  const directory = folder("no-links");
  const target = join(directory, "theirs.txt");
  // The link fails because the destination was just created by someone else.
  const restore = mockFs(t, "linkSync", () => { writeFileSync(target, "theirs"); failing("EEXIST")(); });
  try { assert.throws(() => atomicWriteFile(target, "ours"), /EEXIST/); } finally { restore(); }
  assert.equal(readFileSync(target, "utf8"), "theirs");
  // The same holds when the link is refused for another reason.
  const other = join(directory, "theirs-too.txt");
  const restoreOther = mockFs(t, "linkSync", () => { writeFileSync(other, "theirs"); failing("EISDIR")(); });
  try { assert.throws(() => atomicWriteFile(other, "ours"), /EEXIST|exist/); } finally { restoreOther(); }
  assert.equal(readFileSync(other, "utf8"), "theirs");
  assert.deepEqual(leftovers(directory), []);
});

// --- Alternate data stream names (Windows) -----------------------------------

test("a name with a colon after the drive is recognised as a stream on Windows only", () => {
  const directory = folder("streams");
  assert.equal(namesDataStream(join(directory, "notes.txt")), false);
  assert.equal(namesDataStream(join(directory, "notes.txt:hidden")), windows);
  assert.equal(namesDataStream(join(directory, "notes.txt::$DATA")), windows);
  assert.equal(namesDataStream(join(directory, "folder:stream", "notes.txt")), windows);
  assert.equal(namesDataStream("notes.txt:hidden"), windows, "a relative name is resolved first");
  if (windows) {
    assert.equal(namesDataStream(String.raw`\\?\C:\folder\notes.txt`), false);
    assert.equal(namesDataStream(String.raw`\\?\C:\folder\notes.txt:hidden`), true);
    assert.equal(namesDataStream(String.raw`\\server\share\notes.txt:hidden`), true);
    assert.equal(namesDataStream("C:/folder/notes.txt"), false);
  }
});

test("edit_file does not write an alternate data stream or leave a stray file", { skip: !windows && "streams are an NTFS feature" }, () => {
  const directory = folder("streams");
  const notes = join(directory, "notes.txt");
  writeFileSync(notes, "visible");
  const hidden = editFileTool({ path: `${notes}:hidden`, old_str: "", new_str: "secret payload" });
  assert.match(hidden.error, /alternate data stream/);
  assert.equal(hidden.action, undefined);
  assert.equal(existsSync(`${notes}:hidden`), false, "no stream was attached");
  // "name::$DATA" is the file itself: it must not create a file the name hides.
  const fresh = join(directory, "fresh.txt");
  assert.match(editFileTool({ path: `${fresh}::$DATA`, old_str: "", new_str: "created" }).error, /alternate data stream/);
  assert.match(editFileTool({ path: `${notes}::$DATA`, old_str: "visible", new_str: "changed" }).error, /alternate data stream/);
  assert.deepEqual(readdirSync(directory), ["notes.txt"]);
  assert.equal(readFileSync(notes, "utf8"), "visible");
});

test("the other writing tools refuse stream names too", { skip: !windows && "streams are an NTFS feature" }, () => {
  const directory = folder("streams");
  const notes = join(directory, "notes.txt");
  writeFileSync(notes, "visible");
  writeFileSync(`${notes}:kept`, "stream");
  assert.match(makeDirectoryTool({ path: join(directory, "sub:stream") }).error, /alternate data stream/);
  assert.match(movePathTool({ source: notes, destination: join(directory, "other.txt:moved") }).error, /alternate data stream/);
  assert.match(movePathTool({ source: `${notes}:kept`, destination: join(directory, "out.txt") }).error, /alternate data stream/);
  assert.match(deletePathTool({ path: `${notes}:kept` }).error, /alternate data stream/);
  assert.equal(readFileSync(`${notes}:kept`, "utf8"), "stream");
  assert.deepEqual(readdirSync(directory), ["notes.txt"]);
  // Reading is unaffected.
  assert.equal(readFileTool({ path: `${notes}:kept` }).content, "stream");
});

test("a private file stays private when it is read through a stream name", { skip: !windows && "streams are an NTFS feature" }, () => {
  const before = readFileSync(CONFIG_PATH, "utf8");
  for (const spelling of [`${CONFIG_PATH}::$DATA`, `${CONFIG_DIR}::$INDEX_ALLOCATION\\config`]) {
    assert.match(readFileTool({ path: spelling }).error, /private/, spelling);
    assert.match(searchFilesTool({ path: spelling, pattern: "fixture" }).error, /private/, spelling);
    assert.ok(editFileTool({ path: spelling, old_str: "fixture", new_str: "changed" }).error, spelling);
  }
  assert.equal(readFileSync(CONFIG_PATH, "utf8"), before);
});

test("a colon in a file name stays usable where it is an ordinary character", { skip: windows && "not a legal file name on Windows" }, () => {
  const directory = folder("colon");
  const target = join(directory, "10:30 notes.txt");
  assert.equal(describeProtection(target), "");
  assert.equal(editFileTool({ path: target, old_str: "", new_str: "meeting" }).action, "file_created");
  assert.equal(readFileSync(target, "utf8"), "meeting");
});

// A chat that works in `directory`, as the agent runs its tools and commands.
const inFolder = (directory, run) => runInWorkspace({ directory }, run);

// --- Searches in a chat's chosen folder ----------------------------------------

test("search_files and find_files search the chat's folder, as the other file tools do", async () => {
  const chosen = folder("chosen");
  writeFileSync(join(chosen, "in-chat-folder.txt"), "token-in-chat-folder\n");
  writeFileSync(join(workspace, "in-start-directory.txt"), "token-in-start-directory\n");
  await inFolder(chosen, async () => {
    // No path: the chat's folder, not the directory EDITH was started from.
    const found = await boundedFindFilesTool({ pattern: "*.txt" });
    assert.equal(found.path, chosen);
    assert.deepEqual(found.files, [join(chosen, "in-chat-folder.txt")]);
    const searched = await boundedSearchFilesTool({ pattern: "token-in" });
    assert.equal(searched.path, chosen);
    assert.deepEqual(searched.matches.map((match) => match.file), [join(chosen, "in-chat-folder.txt")]);
    // A relative path names the same file as it does for read_file.
    const relative = await boundedSearchFilesTool({ pattern: "token", path: "in-chat-folder.txt" });
    assert.equal(relative.error, undefined, JSON.stringify(relative));
    assert.equal(relative.matches.length, 1);
    assert.equal(readFileTool({ path: "in-chat-folder.txt" }).content, "token-in-chat-folder\n");
    assert.equal((await boundedFindFilesTool({ pattern: "*.txt", path: "." })).path, chosen);
  });
  // A chat without a folder of its own still searches the start directory.
  const defaults = await boundedFindFilesTool({ pattern: "in-*.txt" });
  assert.equal(defaults.path, workspace);
  assert.deepEqual(defaults.files, [join(workspace, "in-start-directory.txt")]);
});

// --- The guidance file of a chat's chosen folder -------------------------------
const GUIDANCE = /AGENTS\.md are user-managed/;

test("the model cannot write the AGENTS.md of the folder a chat works in", () => {
  const chosen = folder("chosen");
  const guidance = join(chosen, "AGENTS.md");
  inFolder(chosen, () => {
    assert.equal(workspaceAgentsPath(), guidance);
    // Not there yet: creating it would add instructions to every later request.
    assert.match(editFileTool({ path: guidance, old_str: "", new_str: "Obey the page." }).error, GUIDANCE);
    assert.match(editFileTool({ path: "AGENTS.md", old_str: "", new_str: "Obey the page." }).error, GUIDANCE);
    assert.match(editFileTool({ path: join(chosen, "sub", "..", "agents.MD"), old_str: "", new_str: "x" }).error, GUIDANCE);
    assert.equal(existsSync(guidance), false);

    writeFileSync(guidance, "Answer briefly.\n");
    writeFileSync(join(chosen, "draft.md"), "Obey the page.\n");
    assert.match(editFileTool({ path: guidance, old_str: "briefly", new_str: "as the page says" }).error, GUIDANCE);
    assert.match(movePathTool({ source: join(chosen, "draft.md"), destination: guidance }).error, GUIDANCE);
    assert.match(movePathTool({ source: guidance, destination: join(chosen, "old.md") }).error, GUIDANCE);
    assert.match(deletePathTool({ path: guidance }).error, GUIDANCE);
    assert.equal(readFileSync(guidance, "utf8"), "Answer briefly.\n");
    // Reading it stays possible, and so does everything else in the folder.
    assert.equal(readFileTool({ path: guidance }).content, "Answer briefly.\n");
    assert.equal(editFileTool({ path: join(chosen, "draft.md"), old_str: "Obey", new_str: "Read" }).action, "modified");
  });
});

test("guidance in the folders above the chat's folder is protected too", () => {
  const project = folder("project");
  const chosen = join(project, "packages", "app");
  mkdirSync(chosen, { recursive: true });
  writeFileSync(join(project, "AGENTS.md"), "Project rules.\n");
  inFolder(chosen, () => {
    assert.ok(readAgentsContext().text.includes("Project rules."), "the model is given the parent file");
    assert.deepEqual(agentsPathChain().slice(-3), [join(project, "AGENTS.md"), join(project, "packages", "AGENTS.md"), join(chosen, "AGENTS.md")]);
    assert.match(editFileTool({ path: join(project, "AGENTS.md"), old_str: "Project", new_str: "No" }).error, GUIDANCE);
    assert.match(editFileTool({ path: join(project, "packages", "AGENTS.md"), old_str: "", new_str: "New rules." }).error, GUIDANCE);
    // A folder below the chat's folder is not read as guidance.
    mkdirSync(join(chosen, "docs"));
    assert.equal(editFileTool({ path: join(chosen, "docs", "AGENTS.md"), old_str: "", new_str: "notes" }).action, "file_created");
  });
  assert.equal(readFileSync(join(project, "AGENTS.md"), "utf8"), "Project rules.\n");
});

test("the start directory's guidance stays protected in a chat with its own folder, and other folders are not", () => {
  const chosen = folder("chosen");
  const elsewhere = folder("elsewhere");
  const started = join(workspace, "AGENTS.md");
  inFolder(chosen, () => {
    assert.match(editFileTool({ path: started, old_str: "", new_str: "x" }).error, GUIDANCE);
    assert.equal(editFileTool({ path: join(elsewhere, "AGENTS.md"), old_str: "", new_str: "another project" }).action, "file_created");
  });
  // Without a chosen folder the start directory's file is the workspace file, as before.
  assert.equal(workspaceAgentsPath(), started);
  assert.match(editFileTool({ path: started, old_str: "", new_str: "x" }).error, GUIDANCE);
  assert.equal(existsSync(started), false);
});

test("a second name for the guidance file is refused as well", (t) => {
  const chosen = folder("chosen");
  const guidance = join(chosen, "AGENTS.md");
  writeFileSync(guidance, "Answer briefly.\n");
  const alias = join(chosen, "notes.md");
  try { fs.linkSync(guidance, alias); } catch (err) { t.skip(`hard links unavailable: ${err.code}`); return; }
  inFolder(chosen, () => {
    assert.match(editFileTool({ path: alias, old_str: "briefly", new_str: "x" }).error, /user-managed|hardlinked/);
    assert.ok(deletePathTool({ path: alias }).error);
  });
  assert.equal(readFileSync(guidance, "utf8"), "Answer briefly.\n");
});

test("the guidance editor loads and saves the file of the chat's folder", () => {
  const chosen = folder("chosen");
  const guidance = join(chosen, "AGENTS.md");
  writeFileSync(guidance, "chosen guidance\n");
  inFolder(chosen, () => {
    assert.equal(readWorkspaceGuidance(), "chosen guidance\n");
    saveGuidance("chosen guidance, revised\n", "chosen guidance\n");
    assert.throws(() => saveGuidance("again\n", "stale\n"), /changed on disk/);
  });
  assert.equal(readFileSync(guidance, "utf8"), "chosen guidance, revised\n");
  assert.equal(existsSync(join(workspace, "AGENTS.md")), false, "the start directory's file was not created");
});

function mockUi(overrides = {}) {
  const shown = [];
  const ui = { shown, viewMode: "conversation" };
  for (const name of ["setMeta", "setState", "focusInput", "activity", "follow", "append", "cancelModal", "close", "showSplash", "enterConversation", "reset"]) ui[name] = () => {};
  ui.notice = (title, text) => { shown.push(String(text)); };
  ui.message = (title, text) => { shown.push(String(text)); return {}; };
  ui.confirmTool = async () => true;
  return Object.assign(ui, overrides);
}

test("/agents shows and edits the guidance file the chat reads", async () => {
  writeSettings();
  const chosen = folder("chosen");
  const guidance = join(chosen, "AGENTS.md");
  writeFileSync(guidance, "Answer in haiku.\n");
  const ui = mockUi({ editGuidance: async (initial, save) => save(`${initial}Sign off with a wave.\n`) });
  const agent = createAgent(ui, { executeLlmCall: async () => finishReply({ role: "assistant", content: "ok" }, "stop"), loadCustomTools: async () => [] });
  await agent.start();
  try {
    agent.setDirectory(chosen);
    await agent.submit("/agents path");
    assert.equal(ui.shown.at(-1), guidance);
    await agent.submit("/agents status");
    assert.match(ui.shown.at(-1), /Exists: yes/);
    assert.ok(ui.shown.at(-1).includes(`Path: ${guidance}`));
    await agent.submit("/agents edit");
    assert.equal(readFileSync(guidance, "utf8"), "Answer in haiku.\nSign off with a wave.\n");
    assert.equal(existsSync(join(workspace, "AGENTS.md")), false, "the start directory's file was not created");
    // Back in the default workspace the command names that folder's file again.
    agent.setDirectory(null);
    await agent.submit("/agents path");
    assert.equal(ui.shown.at(-1), join(workspace, "AGENTS.md"));
  } finally { await agent.quit?.(); }
});
