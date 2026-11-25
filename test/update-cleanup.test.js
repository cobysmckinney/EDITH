import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { OBSOLETE_FILES, isInstalledCopy, removeObsoleteFiles } from "../src/update/cleanup.js";
import { assertObsoleteFilesListed } from "../scripts/release-ftp.js";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");

function install(files, { stamped = true, checkout = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), "edith-cleanup-"));
  if (stamped) writeFileSync(join(root, "release.json"), JSON.stringify({ version: "5.2.0", commit: "abcdef123456", releasedAt: "2026-11-25T00:00:00Z" }));
  if (checkout) mkdirSync(join(root, ".git"));
  for (const file of files) {
    mkdirSync(join(root, dirname(file)), { recursive: true });
    writeFileSync(join(root, file), "x");
  }
  return root;
}

test("an updated install loses the files earlier releases left behind, and their empty folders", () => {
  const kept = ["src/main.js", "src/desktop/dist/assets/index-current.js", "src/update/cleanup.js"];
  const root = install([...OBSOLETE_FILES, ...kept]);
  try {
    const removed = removeObsoleteFiles(root);
    assert.deepEqual([...removed].sort(), [...OBSOLETE_FILES].sort());
    for (const file of OBSOLETE_FILES) assert.equal(existsSync(join(root, file)), false, file);
    for (const file of kept) assert.equal(existsSync(join(root, file)), true, file);
    assert.equal(existsSync(join(root, "vendor")), false, "the emptied vendor folder is gone");
    assert.equal(existsSync(join(root, "src", "desktop", "dist", "assets")), true, "a folder still in use stays");
    assert.deepEqual(removeObsoleteFiles(root), [], "the next start finds nothing to do");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a git checkout or an unstamped folder is never cleaned", () => {
  for (const options of [{ checkout: true }, { stamped: false }]) {
    const root = install(["scripts/apply-update.js", "vendor/electron/win32-x64/part-00"], options);
    try {
      assert.equal(isInstalledCopy(root), false);
      assert.deepEqual(removeObsoleteFiles(root), []);
      assert.equal(existsSync(join(root, "scripts", "apply-update.js")), true);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
});

test("only listed paths inside the install are removed; a folder with a listed name is left", () => {
  const root = install(["src/main.js"]);
  const outside = join(dirname(root), `${root.split(/[\\/]/).pop()}-outside.txt`);
  writeFileSync(outside, "keep");
  mkdirSync(join(root, "src", "delegate.js"), { recursive: true });
  try {
    assert.deepEqual(removeObsoleteFiles(root, [`../${outside.split(/[\\/]/).pop()}`, "src/delegate.js"]), []);
    assert.equal(readFileSync(outside, "utf8"), "keep");
    assert.equal(existsSync(join(root, "src", "delegate.js")), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { force: true });
  }
});

test("no listed file is part of this tree", () => {
  for (const file of OBSOLETE_FILES) assert.equal(existsSync(join(repo, file)), false, file);
});

test("the release script refuses an incomplete or wrong list", { skip: !existsSync(join(repo, ".git")) }, () => {
  assert.doesNotThrow(() => assertObsoleteFilesListed());
  assert.throws(() => assertObsoleteFilesListed(OBSOLETE_FILES.filter((file) => file !== "src/delegate.js")), /Add these files.*src\/delegate\.js/);
  assert.throws(() => assertObsoleteFilesListed([...OBSOLETE_FILES, "src/main.js"]), /Remove these files.*src\/main\.js/);
});
