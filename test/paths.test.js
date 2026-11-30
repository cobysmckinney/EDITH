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
