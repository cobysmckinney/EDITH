// Path forms and protection (src/paths.js): 8.3 short names, protected Wingman
// files reached through either form, and wildcard patterns.

import test from "node:test";
import assert from "node:assert/strict";
import fs, {
  mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, readdirSync, realpathSync, linkSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
// A home directory with spaces gets its own 8.3 short name on Windows.
const home = mkdtempSync(join(tmpdir(), "edith paths "));
process.env.HOME = home; process.env.USERPROFILE = home;
const workspace = join(home, "workspace");
mkdirSync(workspace);
process.chdir(workspace);
const constants = await import("../src/constants.js");
const { canonicalPath, isProtectedPath, isPrivateConfigFile, describeProtection, wildcardToRegExp } = await import("../src/paths.js");
const { globToRegExp: nameGlob } = await import("../src/file-tools.js");
const { globToRegExp: pathGlob } = await import("../src/approvals.js");
test.after(() => { process.chdir(tmpdir()); rmSync(home, { recursive: true, force: true, maxRetries: 5 }); });
const windows = process.platform === "win32";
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

// 2. 8.3 short names resolve to the same canonical path.
test("canonicalPath expands Windows 8.3 short names, including for new files", { skip: !windows }, (t) => {
  const long = join(realpathSync.native(home), "Long Directory Name");
  mkdirSync(long, { recursive: true });
  const short = shortPath(long);
  if (!short) return t.skip("8.3 short names are disabled on this volume.");
  assert.equal(canonicalPath(short), canonicalPath(long));
  assert.equal(canonicalPath(join(short, "not-yet.txt")), canonicalPath(join(long, "not-yet.txt")));
});

test("protection checks match Wingman files through short and long path forms", { skip: !windows }, (t) => {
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

// 21. One glob implementation with each caller's semantics.
test("name globs and approval path globs share one implementation", () => {
  assert.ok(nameGlob("*.{js,ts}").test("MAIN.TS"));
  assert.ok(pathGlob("/a/**/b.md").test("/a/x/y/b.md"));
  assert.ok(!pathGlob("/a/*.md").test("/a/x/b.md"));
  assert.ok(pathGlob("/a/{b}.md").test("/a/{b}.md"), "approval rules keep literal braces");
  assert.throws(() => wildcardToRegExp("{a,{b}}"), /Nested/);
});

test("**/name matches the name in any folder, not names that merely end with it", () => {
  const pattern = wildcardToRegExp("**/notes.md");
  assert.equal(pattern.test("notes.md"), true);
  assert.equal(pattern.test("a/b/notes.md"), true);
  assert.equal(pattern.test("secretnotes.md"), false);
  assert.equal(wildcardToRegExp("src/**/build").test("src/rebuild"), false);
  assert.equal(wildcardToRegExp("src/**/build").test("src/a/build"), true);
  assert.equal(wildcardToRegExp("src/**").test("src/a/b.js"), true);
});

// 25. Distinct files whose 64-bit file IDs round to the same Number are not
// the same file (NTFS IDs exceed Number precision).
test("file identity uses exact inodes, not rounded Numbers", async (t) => {
  const { statSync } = await import("node:fs");
  const { sameFile } = await import("../src/paths.js");
  const directory = join(workspace, "inode-probe");
  mkdirSync(directory, { recursive: true });
  const seen = new Map();
  let pair = null;
  for (let index = 0; index < 400 && !pair; index++) {
    const path = join(directory, `file-${index}.txt`);
    writeFileSync(path, "x");
    const rounded = statSync(path).ino;
    if (seen.has(rounded) && statSync(seen.get(rounded), { bigint: true }).ino !== statSync(path, { bigint: true }).ino) pair = [seen.get(rounded), path];
    seen.set(rounded, path);
  }
  try {
    if (!pair) return t.skip("this filesystem reports exact Number inodes");
    assert.equal(sameFile(pair[0], pair[1]), false);
    assert.equal(sameFile(pair[0], pair[0]), true);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

// The browser's profile (cookies, Local Storage, saved form data) and the
// Microsoft 365 sign-in folder are as private as the API keys: no file tool
// may read them, search them, copy them out or attach them, whether named
// directly, through "..", or through a link to the folder.
test("the browser profile and the Graph sign-in folder are private to every file reader", async () => {
  const { readFileTool } = await import("../src/tools.js");
  const { searchFilesTool, copyPathTool } = await import("../src/file-tools.js");
  const { storeAttachmentFromPath } = await import("../src/attachments.js");
  const profile = join(constants.CONFIG_DIR, "browser", "Default");
  const graph = join(constants.CONFIG_DIR, "graph");
  mkdirSync(join(profile, "Local Storage", "leveldb"), { recursive: true });
  mkdirSync(graph, { recursive: true });
  const cookies = join(profile, "Cookies");
  const storage = join(profile, "Local Storage", "leveldb", "000003.log");
  const graphCache = join(graph, "token.bin.0123456789abcdef0123456789abcdef.tmp");
  const connections = join(constants.CONFIG_DIR, "connections.json");
  writeFileSync(cookies, "SID=browser-session-secret\n");
  writeFileSync(storage, "token=browser-storage-secret\n");
  writeFileSync(graphCache, "graph-secret\n");
  writeFileSync(join(graph, "notes.txt"), "graph-secret\n");
  writeFileSync(connections, "{\"token\":\"retired-secret\"}\n");
  const link = join(workspace, "profile-link");
  try { fs.symlinkSync(join(constants.CONFIG_DIR, "browser"), link, windows ? "junction" : "dir"); } catch {}
  try {
    const spellings = [cookies, storage, join(workspace, "..", ".edith", "browser", "Default", "Cookies"),
      join(graph, "notes.txt"), graphCache, connections];
    if (existsSync(link)) spellings.push(join(link, "Default", "Cookies"));
    if (windows) spellings.push(cookies.toUpperCase());
    for (const path of spellings) {
      assert.equal(isPrivateConfigFile(path), true, path);
      const read = readFileTool({ path });
      assert.match(read.error ?? "", /not exposed/, path);
      assert.throws(() => storeAttachmentFromPath(path), /cannot be attached/, path);
    }
    for (const root of [join(constants.CONFIG_DIR, "browser"), constants.CONFIG_DIR, graph]) {
      const found = searchFilesTool({ path: root, pattern: "secret" });
      assert.deepEqual(JSON.stringify(found).match(/browser-session|browser-storage|graph-secret|retired-secret/g), null, root);
    }
    const copied = await copyPathTool({ source: join(constants.CONFIG_DIR, "browser"), destination: join(workspace, "profile-copy") });
    assert.ok(copied.error, "copying the profile out is refused");
    assert.equal(existsSync(join(workspace, "profile-copy", "Default", "Cookies")), false);
  } finally {
    rmSync(join(constants.CONFIG_DIR, "browser"), { recursive: true, force: true });
    rmSync(graph, { recursive: true, force: true });
    rmSync(connections, { force: true });
    rmSync(link, { force: true, recursive: true });
    rmSync(join(workspace, "profile-copy"), { recursive: true, force: true });
  }
});
