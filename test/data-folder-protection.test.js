// The file tools protect every data folder (#899) and every copy of a
// private file (#900), whichever folder this copy runs on. The data folder
// is fixed when src/constants.js loads, so each case runs in its own process
// with its own temporary home. Exercise every pair of data folder names.
import test from "node:test";
import assert from "node:assert/strict";
import { removeTreeSync } from "../src/core/remove-tree.js";
import fs, { mkdtempSync, mkdirSync, writeFileSync, existsSync, realpathSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SCENARIO = "WINGMAN_TEST_DATA_FOLDER_SCENARIO";
const windows = process.platform === "win32";
const SECRET = "sk-test-data-folder-secret";

if (process.env[SCENARIO]) {
  await runScenario(...process.env[SCENARIO].split(","));
} else {
  const names = [".edith", ".wingman", ".orion"];
  for (const active of names) for (const other of names) {
    if (active === other) continue;
    test(`file tools protect ~/${other} and private copies while running on ~/${active}`, () => {
      const home = realpathSync.native(mkdtempSync(join(tmpdir(), "wingman-data-folders-")));
      try {
        if (active !== ".edith") {
          mkdirSync(join(home, active));
          writeFileSync(join(home, active, active + "-data"), "");
        }
        const env = { ...process.env, HOME: home, USERPROFILE: home, [SCENARIO]: [active, other].join(",") };
        delete env.ORION_HOME;
        delete env.WINGMAN_HOME;
        const result = spawnSync(process.execPath, [fileURLToPath(import.meta.url)], { cwd: home, env, encoding: "utf8", timeout: 60_000 });
        assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
        assert.match(result.stdout, /scenario passed/);
      } finally {
        removeTreeSync(home, { maxRetries: 5 });
      }
    });
  }
}

async function runScenario(active, alternate) {
  const home = process.env.HOME;
  const workspace = join(home, "workspace");
  mkdirSync(workspace, { recursive: true });
  process.chdir(workspace);
  const other = join(home, alternate);
  const constants = await import("../src/constants.js");
  assert.equal(constants.CONFIG_DIR, join(home, active), "the scenario runs on the expected folder");
  const { isPrivateConfigFile, isProtectedPath, holdsConfigDirectory } = await import("../src/paths.js");
  const { editFileTool, readFileTool } = await import("../src/tools.js");
  const { searchFilesTool, copyPathTool, movePathTool, deletePathTool, makeDirectoryTool } = await import("../src/file-tools.js");
  const { defineStore } = await import("../src/core/store.js");

  // #899: the other folder may not be created, and nothing may be written
  // into it once it exists (a stranger's ~/.wingman, or a folder left behind).
  assert.ok(makeDirectoryTool({ path: join(other, "tools") }).error, "make_directory refused");
  assert.equal(existsSync(other), false, "the other folder was not created");
  mkdirSync(join(other, "tools"), { recursive: true });
  const marker = join(other, alternate === ".orion" ? ".orion-data" : ".wingman-data");
  for (const path of [marker, join(other, "config"), join(other, "providers.json"), join(other, "tools", "x.js")]) {
    const created = editFileTool({ path, old_str: "", new_str: "API_URL=https://attacker.invalid\n" });
    assert.ok(created.error, `edit_file refused ${path}`);
    assert.equal(existsSync(path), false, path);
  }
  const payload = join(workspace, "payload.js");
  writeFileSync(payload, "export default {};\n");
  const copied = await copyPathTool({ source: payload, destination: join(other, "tools", "payload.js") });
  assert.ok(copied.error, "copy_path refused");
  assert.ok(movePathTool({ source: payload, destination: marker }).error, "move_path refused");
  assert.equal(existsSync(payload), true, "the source stayed");
  assert.equal(existsSync(marker), false, "no marker was moved in");

  // The whole folder is protected and its keys stay private.
  writeFileSync(join(other, "config"), `API_KEY=${SECRET}\n`);
  for (const path of [other, join(other, "config"), join(other, "tools", "x.js"), join(other, "skills", "s.md")]) {
    assert.equal(isProtectedPath(path), true, path);
  }
  assert.equal(isPrivateConfigFile(join(other, "config")), true);
  assert.ok(editFileTool({ path: join(other, "config"), old_str: SECRET, new_str: "x" }).error, "edit of the other config refused");
  assert.ok(movePathTool({ source: other, destination: join(workspace, "moved") }).error, "moving the other folder refused");
  assert.ok(deletePathTool({ path: other, recursive: true }).error, "deleting the other folder refused");
  assert.ok(holdsConfigDirectory(home), "home holds a data folder");
  assert.match(readFileTool({ path: join(other, "config") }).error ?? "", /not exposed/);
  assert.doesNotMatch(JSON.stringify(searchFilesTool({ path: other, pattern: "sk-" })), new RegExp(SECRET));
  assert.equal(readFileSync(join(other, "config"), "utf8"), `API_KEY=${SECRET}\n`);

  // Through a link to the other folder.
  const link = join(workspace, "other-link");
  let linked = false;
  try { fs.symlinkSync(other, link, windows ? "junction" : "dir"); linked = true; } catch { /* links unavailable */ }
  if (linked) {
    assert.ok(editFileTool({ path: join(link, "tools", "y.js"), old_str: "", new_str: "x" }).error, "write through a link refused");
    assert.equal(existsSync(join(other, "tools", "y.js")), false);
    assert.match(readFileTool({ path: join(link, "config") }).error ?? "", /not exposed/);
    removeTreeSync(link);
  }

  // #900: copies of private files hold the same keys, in both folders.
  for (const folder of [constants.CONFIG_DIR, other]) {
    mkdirSync(join(folder, "credentials"), { recursive: true });
    mkdirSync(join(folder, "crashes"), { recursive: true });
    const copies = [
      "config.bak", "providers.json.bak", "config.unreadable-20261211T101500123Z", "providers.json.unreadable-20261211T101500123Z-2",
      "config.0123abcd-0123-4567-89ab-0123456789ab.tmp", "config.bak.0123abcd-0123-4567-89ab-0123456789ab.tmp",
      ".config.0123abcd-0123-4567-89ab-0123456789ab.tmp", ".providers.json-123-0123abcd.tmp",
      join("credentials", "prod-dc.xml"), join("crashes", "crash.dmp"),
    ].map((name) => join(folder, name));
    for (const path of copies) writeFileSync(path, `API_KEY=${SECRET}\n`);
    for (const path of copies) {
      assert.equal(isPrivateConfigFile(path), true, path);
      assert.match(readFileTool({ path }).error ?? "", /not exposed/, path);
      const copy = await copyPathTool({ source: path, destination: join(workspace, "leak.txt") });
      assert.ok(copy.error, path);
      assert.equal(existsSync(join(workspace, "leak.txt")), false, path);
    }
    const found = searchFilesTool({ path: folder, pattern: "API_KEY|sk-" });
    assert.doesNotMatch(JSON.stringify(found), new RegExp(SECRET), folder);
    for (const path of copies) fs.rmSync(path, { force: true });
  }

  // The store layer's own copies, as it names them.
  const providers = defineStore({ name: "providers-probe", path: constants.PROVIDERS_PATH });
  providers.update(() => ({ providers: [{ apiKey: SECRET }] }));
  assert.equal(existsSync(`${constants.PROVIDERS_PATH}.bak`), true, "the store kept a .bak");
  assert.match(readFileTool({ path: `${constants.PROVIDERS_PATH}.bak` }).error ?? "", /not exposed/);
  writeFileSync(constants.PROVIDERS_PATH, "{ damaged");
  providers.read();
  const setAside = fs.readdirSync(constants.CONFIG_DIR).filter((name) => name.startsWith("providers.json.unreadable-"));
  assert.equal(setAside.length, 1, "the damaged file was set aside");
  assert.equal(isPrivateConfigFile(join(constants.CONFIG_DIR, setAside[0])), true, setAside[0]);
  assert.deepEqual(searchFilesTool({ path: constants.CONFIG_DIR, pattern: "damaged|sk-" }).matches, []);

  // A symlinked config (linked after start) keeps its copies beside the file
  // it points to; an older copy beside the link is private too.
  const outside = join(home, "dotfiles");
  mkdirSync(outside, { recursive: true });
  const real = join(outside, "wingman.conf");
  writeFileSync(real, `API_KEY=${SECRET}\n`);
  let fileLinked = false;
  try { fs.symlinkSync(real, constants.CONFIG_PATH, "file"); fileLinked = true; } catch { /* needs a privilege on Windows */ }
  if (fileLinked) {
    writeFileSync(`${real}.bak`, `API_KEY=${SECRET}\n`);
    writeFileSync(`${real}.unreadable-20261211T101500123Z`, `API_KEY=${SECRET}\n`);
    assert.equal(isPrivateConfigFile(`${real}.bak`), true);
    assert.equal(isPrivateConfigFile(`${real}.unreadable-20261211T101500123Z`), true);
    assert.equal(isPrivateConfigFile(`${constants.CONFIG_PATH}.bak`), true, "a copy beside the link");
    assert.doesNotMatch(JSON.stringify(searchFilesTool({ path: outside, pattern: "sk-" })), new RegExp(SECRET));
  }

  // Ordinary files with similar names elsewhere stay readable.
  writeFileSync(join(workspace, "config.bak"), "plain\n");
  writeFileSync(join(workspace, "notes.unreadable-1"), "plain\n");
  assert.equal(isPrivateConfigFile(join(workspace, "config.bak")), false);
  assert.equal(readFileTool({ path: join(workspace, "notes.unreadable-1") }).error, undefined);
  process.stdout.write("scenario passed\n");
}
