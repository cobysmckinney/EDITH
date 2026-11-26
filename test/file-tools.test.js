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
const originalEnv = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
const home = join(fixture, "home");
const workspace = join(home, "workspace");
mkdirSync(workspace, { recursive: true });
process.env.HOME = home; process.env.USERPROFILE = home;
process.chdir(workspace);

const { CONFIG_DIR, CONFIG_PATH } = await import("../src/constants.js");
const { atomicWriteFile } = await import("../src/file-writes.js");
const { editFileTool, readFileTool } = await import("../src/tools.js");
const { searchFilesTool, findFilesTool, deletePathTool, movePathTool, makeDirectoryTool } = await import("../src/file-tools.js");
const { describeProtection, namesDataStream } = await import("../src/paths.js");

after(() => {
  process.chdir(originalCwd);
  for (const [key, value] of Object.entries(originalEnv)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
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
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeFileSync(CONFIG_PATH, "API_KEY=fixture-not-a-secret\n");
  for (const spelling of [`${CONFIG_PATH}::$DATA`, `${CONFIG_DIR}::$INDEX_ALLOCATION\\config`]) {
    assert.match(readFileTool({ path: spelling }).error, /private/, spelling);
    assert.match(searchFilesTool({ path: spelling, pattern: "fixture" }).error, /private/, spelling);
    assert.ok(editFileTool({ path: spelling, old_str: "fixture", new_str: "changed" }).error, spelling);
  }
  assert.equal(readFileSync(CONFIG_PATH, "utf8"), "API_KEY=fixture-not-a-secret\n");
});

test("a colon in a file name stays usable where it is an ordinary character", { skip: windows && "not a legal file name on Windows" }, () => {
  const directory = folder("colon");
  const target = join(directory, "10:30 notes.txt");
  assert.equal(describeProtection(target), "");
  assert.equal(editFileTool({ path: target, old_str: "", new_str: "meeting" }).action, "file_created");
  assert.equal(readFileSync(target, "utf8"), "meeting");
});
