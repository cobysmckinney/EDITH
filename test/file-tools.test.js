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

const { atomicWriteFile } = await import("../src/file-writes.js");
const { editFileTool } = await import("../src/tools.js");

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
