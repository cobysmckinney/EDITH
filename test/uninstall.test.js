import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeLink, settleDataFolderAtStart } from "../src/data-folder-move.js";
import { planUninstall, removePlanned, runsElevated, runUninstall, runsThisCopy, scannedEdithProcesses, sharedElectronProfile, sizeLabel } from "../src/update/uninstall.js";
import { removeTreeSync } from "../src/core/remove-tree.js";

const fixtures = [];
test.after(() => { for (const path of fixtures) removeTreeSync(path); });

// An installed copy, a home with data, a shortcut that runs the copy and one
// that runs another copy, and the per-user runtime cache.
function installed({ checkout = false } = {}) {
  const base = mkdtempSync(join(tmpdir(), "edith-uninstall-"));
  fixtures.push(base);
  const root = join(base, "Programs", "EDITH");
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "main.js"), "// launcher\n");
  writeFileSync(join(root, "release.json"), "{}\n");
  if (checkout) mkdirSync(join(root, ".git"));
  const home = join(base, "home");
  mkdirSync(join(home, ".edith", "memory"), { recursive: true });
  writeFileSync(join(home, ".edith", "memory", "office.md"), "kept\n");
  const desktop = join(base, "Desktop"), other = join(base, "Other");
  mkdirSync(desktop); mkdirSync(other);
  const name = process.platform === "win32" ? "EDITH.cmd" : "edith.desktop";
  const shortcut = join(desktop, name), foreign = join(other, name);
  writeFileSync(shortcut, `start "EDITH" /min "node" "${join(root, "src", "main.js")}" desktop\n`);
  writeFileSync(foreign, `start "EDITH" /min "node" "${join(base, "elsewhere", "src", "main.js")}" desktop\n`);
  const localAppData = join(base, "Local");
  mkdirSync(join(localAppData, "edith-electron", "win32-x64-v1"), { recursive: true });
  writeFileSync(join(localAppData, "edith-electron", "win32-x64-v1", "electron.exe"), "x".repeat(2048));
  const binDir = join(base, "bin");
  mkdirSync(binDir);
  writeFileSync(join(binDir, "edith"), `#!/usr/bin/env bash\nexec node ${join(root, "src", "main.js").replaceAll(" ", "\\ ")} "$@"\n`);
  const env = { LOCALAPPDATA: localAppData, EDITH_BIN_DIR: binDir };
  // Program Files and ProgramData as Windows names them: folders of this
  // test's (none there yet), so nothing on this computer is ever planned.
  const systemFolders = { programFiles: join(base, "no-PF"), programData: join(base, "no-PD") };
  return { base, root, home, shortcut, foreign, env, systemFolders, runtime: join(localAppData, "edith-electron"), command: join(binDir, "edith"),
    folders: [{ folder: desktop, admin: false }, { folder: other, admin: false }] };
}

const run = (fixture, args, extra = {}) => {
  const lines = [];
  return runUninstall(args, { root: fixture.root, home: fixture.home, env: fixture.env, systemFolders: fixture.systemFolders, folders: fixture.folders, readLnk: () => new Map(),
    processes: [], removeSignIn: async () => false, write: (text) => lines.push(text),
    // Not run as an administrator, unless a test says so (CI's Windows runner is one).
    elevated: false,
    // A test never asks Windows for an administrator.
    elevate: async () => { throw new Error("a test asked for an administrator"); }, runAdmin: async () => { throw new Error("a test ran administrator steps"); },
    ...extra }).then((code) => ({ code, output: lines.join("\n") }));
};

test("a matching sign-in entry is removed only after uninstall is confirmed", async () => {
  const fixture = installed();
  const calls = [];
  const removeSignIn = async ({ root }) => { calls.push(root); return true; };
  const declined = await run(fixture, [], { removeSignIn, ask: async () => false });
  assert.equal(declined.code, 1);
  assert.deepEqual(calls, []);
  const accepted = await run(fixture, ["--yes"], { removeSignIn });
  assert.equal(accepted.code, 0, accepted.output);
  assert.deepEqual(calls, [fixture.root]);

  const elevated = installed();
  const admin = await run(elevated, ["--yes"], { platform: "win32", elevated: true, removeSignIn, later: () => {} });
  assert.equal(admin.code, 0, admin.output);
  assert.deepEqual(calls, [fixture.root, elevated.root], "an elevated uninstall cleans this account’s matching entry");
});

test("uninstall removes the shortcut, runtime, command and install folder and keeps ~/.edith", async () => {
  const fixture = installed();
  const { code, output } = await run(fixture, ["--yes"]);
  assert.equal(code, 0, output);
  assert.equal(existsSync(fixture.root), false);
  assert.equal(existsSync(fixture.shortcut), false);
  assert.equal(existsSync(fixture.foreign), true, "a shortcut of another copy is left alone");
  if (process.platform === "win32") assert.equal(existsSync(fixture.runtime), false);
  else assert.equal(existsSync(fixture.command), false);
  assert.equal(existsSync(join(fixture.home, ".edith", "memory", "office.md")), true);
  assert.match(output, /Install folder: .*\(\d+ (bytes|KB)\)/);
  assert.match(output, /Kept:[\s\S]*Your data in .*uninstall --data/);
  if (process.platform !== "win32") assert.match(output, /Node\.js stays installed/);
  assert.match(output, /Your data is kept/);
});

test("uninstall --data also deletes ~/.edith", async () => {
  const fixture = installed();
  const { code, output } = await run(fixture, ["--data", "--yes"]);
  assert.equal(code, 0, output);
  assert.equal(existsSync(join(fixture.home, ".edith")), false);
  assert.match(output, /Your Orion data/);
});

test("uninstall --data deletes the data folder the resolver finds, never one WINGMAN_HOME chose", async () => {
  // A marked ~/.wingman is the data folder; ~/.edith beside it is not touched.
  const moved = installed();
  mkdirSync(join(moved.home, ".wingman"));
  writeFileSync(join(moved.home, ".wingman", ".wingman-data"), "");
  const first = await run(moved, ["--data", "--yes"]);
  assert.equal(first.code, 0, first.output);
  assert.equal(existsSync(join(moved.home, ".wingman")), false);
  assert.equal(existsSync(join(moved.home, ".edith", "memory", "office.md")), true);
  // A folder chosen with WINGMAN_HOME can be any folder: it is listed, kept.
  const chosen = installed();
  const folder = join(chosen.base, "chosen-data");
  mkdirSync(folder);
  writeFileSync(join(folder, "config"), "MODEL=m\n");
  const second = await run(chosen, ["--data", "--yes"], { env: { ...chosen.env, WINGMAN_HOME: folder } });
  assert.equal(second.code, 0, second.output);
  assert.equal(existsSync(join(folder, "config")), true);
  assert.match(second.output, /WINGMAN_HOME[\s\S]*Delete it yourself/);
});

test("uninstall --data after the move removes the ~/.edith link itself, never through it, then ~/.orion", async () => {
  const fixture = installed();
  // The move (#765): the data in ~/.orion, ~/.edith a link to it.
  const result = await settleDataFolderAtStart({ role: "desktop", home: fixture.home, env: {}, inUse: async () => null, place: () => null });
  assert.equal(result.outcome, "moved");
  const legacy = join(fixture.home, ".edith"), moved = join(fixture.home, ".orion");
  const order = [];
  const { code, output } = await run(fixture, ["--data", "--yes"], {
    unlink: (path) => { order.push(["link", path]); removeLink(path); },
    remove: (path, options) => {
      if (path === moved) {
        order.push(["tree", path]);
        assert.equal(existsSync(legacy), false, "the link is gone before the folder is removed");
      }
      removeTreeSync(path, options);
    } });
  assert.equal(code, 0, output);
  assert.deepEqual(order, [["link", legacy], ["tree", moved]]);
  assert.equal(existsSync(legacy), false);
  assert.equal(existsSync(moved), false);
  assert.match(output, /A link to your data under its other name/);
  // A link of the user's own to another folder is not Orion's: kept.
  const own = installed();
  const elsewhere = join(own.base, "Elsewhere");
  mkdirSync(elsewhere);
  writeFileSync(join(elsewhere, "keep.txt"), "mine\n");
  await settleDataFolderAtStart({ role: "desktop", home: own.home, env: {}, inUse: async () => null, place: () => null });
  removeLink(join(own.home, ".edith"));
  symlinkSync(elsewhere, join(own.home, ".edith"), process.platform === "win32" ? "junction" : "dir");
  const second = await run(own, ["--data", "--yes"]);
  assert.equal(second.code, 0, second.output);
  assert.equal(existsSync(join(own.home, ".orion")), false);
  assert.equal(readFileSync(join(elsewhere, "keep.txt"), "utf8"), "mine\n");
  removeLink(join(own.home, ".edith"));
});

test("uninstall from a git checkout refuses and changes nothing", async () => {
  const fixture = installed({ checkout: true });
  const { code, output } = await run(fixture, ["--yes", "--data"]);
  assert.equal(code, 1);
  assert.match(output, /not an installed copy/);
  for (const path of [fixture.root, fixture.shortcut, fixture.runtime, join(fixture.home, ".edith")]) assert.equal(existsSync(path), true, path);
});

test("uninstall refuses while Orion runs, by its records or its processes", async () => {
  const fixture = installed();
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
  try {
    mkdirSync(join(fixture.root, "versions", "running"), { recursive: true });
    writeFileSync(join(fixture.root, "versions", "running", `${child.pid}.json`), JSON.stringify({ pid: child.pid, commit: "abcdef1" }));
    const recorded = await run(fixture, ["--yes"]);
    assert.equal(recorded.code, 1);
    assert.match(recorded.output, /still running: .*pid \d+.*Close Orion.*Nothing was removed/);
    assert.equal(existsSync(fixture.root), true);
  } finally { child.kill(); }
  removeTreeSync(join(fixture.root, "versions"));
  const scanned = await run(fixture, ["--yes"], { processes: [{ pid: 4242, command: `electron ${join(fixture.root, "src", "desktop", "main.js")}` }] });
  assert.equal(scanned.code, 1);
  assert.match(scanned.output, /pid 4242/);
  assert.equal(existsSync(fixture.shortcut), true);
});

test("uninstall asks once and a no changes nothing", async () => {
  const fixture = installed();
  const questions = [];
  const { code, output } = await run(fixture, [], { ask: async (question) => { questions.push(question); return false; } });
  assert.equal(code, 1);
  assert.equal(questions.length, 1);
  assert.match(questions[0], /Remove Orion\? \[y\/N\]/);
  assert.match(output, /Nothing was removed/);
  assert.equal(existsSync(fixture.root), true);
  const data = await run(fixture, ["--data"], { ask: async (question) => { questions.push(question); return false; } });
  assert.match(questions[1], /delete your data/);
  assert.equal(data.code, 1);
});

test("an install folder Windows keeps open is removed after exit", async () => {
  const fixture = installed();
  const later = [];
  const { code, output } = await run(fixture, ["--yes"], { platform: "win32",
    remove: (path, options) => { if (path === fixture.root) throw Object.assign(new Error("busy"), { code: "EBUSY" }); removeTreeSync(path, options); },
    later: (path) => later.push(path) });
  assert.equal(code, 0, output);
  assert.deepEqual(later, [fixture.root]);
  assert.match(output, /removed once this window closes/);
});

// #565: on Windows uninstall runs on the desktop runtime it removes, often
// through the edith command; both go once it has exited.
test("the runtime it runs on and the edith command are removed after it exits", async () => {
  const fixture = installed();
  const command = join(fixture.base, "bin", "edith.cmd");
  writeFileSync(command, `@echo off\r\nset ELECTRON_RUN_AS_NODE=1\r\n"C:\\rt\\electron.exe" "${join(fixture.root, "src", "main.js")}" %*\r\n`);
  const later = [];
  const { code, output } = await run(fixture, ["--yes"], { platform: "win32", later: (path) => later.push(path),
    execPath: join(fixture.runtime, "win32-x64-v1", "electron.exe") });
  assert.equal(code, 0, output);
  assert.match(output, /The edith command: .*edith\.cmd/);
  assert.deepEqual(later, [command, fixture.runtime]);
  assert.equal(existsSync(command), true, "left for after this command ends");
  assert.equal(existsSync(fixture.root), false);
  assert.match(output, /edith\.cmd is in use by this command; it is removed a few seconds after it ends/);
  assert.doesNotMatch(output, /Node\.js stays installed/);
});

// #519: an all-users copy under Program Files, run without elevation.
// #684: a folder whose name only begins with the runtime folder's name is another folder.
test("a runtime in a folder beside the cache does not make the cache in use", async () => {
  const fixture = installed();
  const sibling = `${fixture.runtime}-dev`;
  mkdirSync(sibling);
  writeFileSync(join(sibling, "electron.exe"), "x");
  const later = [];
  const { code, output } = await run(fixture, ["--yes"], { platform: "win32", later: (path) => later.push(path), execPath: join(sibling, "electron.exe") });
  assert.equal(code, 0, output);
  assert.deepEqual(later, [], "nothing is left for after the command ends");
  assert.equal(existsSync(fixture.runtime), false, "the cache is removed now");
  assert.doesNotMatch(output, /in use by this command/);
  assert.equal(existsSync(sibling), true);
});

test("an install folder this account cannot change is left for an administrator, not reported removed", async () => {
  const fixture = installed();
  const later = [], removed = [];
  const { code, output } = await run(fixture, ["--yes"], { platform: "win32", canChange: (path) => path !== fixture.root,
    remove: (path, options) => { removed.push(path); removeTreeSync(path, options); }, later: (path) => later.push(path) });
  assert.equal(code, 1, output);
  assert.equal(existsSync(fixture.root), true);
  assert.ok(!removed.includes(fixture.root));
  assert.deepEqual(later, []);
  assert.match(output, /need an administrator and are left in place:\n\s+Install folder \(installed by an administrator; shared by every user of this computer\): /);
  assert.match(output, /Orion was partly removed; its install folder needs an administrator/);
  assert.doesNotMatch(output, /Orion was removed/);
});

test("canChangeFolder: a folder this account can write to, and one that does not exist", async () => {
  const { canChangeFolder } = await import("../src/update/uninstall.js");
  const fixture = installed();
  assert.equal(canChangeFolder(fixture.root), true);
  assert.deepEqual(readdirSync(fixture.root).filter((name) => name.startsWith(".uninstall-check")), []);
  assert.equal(canChangeFolder(join(fixture.base, "missing")), true, "a missing folder is not an administrator's");
});

test("launcher matching: a shortcut must run this copy's src/main.js", () => {
  const root = join(tmpdir(), "My Apps", "EDITH");
  assert.ok(runsThisCopy(`"node" "${join(root, "src", "main.js")}" desktop`, root));
  assert.ok(!runsThisCopy(`"node" "${join(root, "..", "Other", "src", "main.js")}" desktop`, root));
  if (process.platform === "win32") assert.ok(runsThisCopy(`node ${join(root, "src", "main.js").toUpperCase()}`, root, "win32"));
  else assert.ok(runsThisCopy(`exec node ${join(root, "src", "main.js").replaceAll(" ", "\\ ")}`, root, "linux"));
  const processes = [{ pid: 1, command: `node ${join(root, "src", "main.js")} uninstall` }, { pid: 2, command: "node other.js" }];
  assert.deepEqual(scannedEdithProcesses(processes, { root, selfPids: new Set([1]) }), []);
  assert.equal(sizeLabel(5 * 1_048_576), "5 MB");
});

test("a real Windows .lnk that runs this copy is found through the shortcut object", { skip: process.platform !== "win32" }, async () => {
  const { findShortcuts } = await import("../src/update/uninstall.js");
  const { spawnSync } = await import("node:child_process");
  const fixture = installed();
  const { powerShellChildEnv, powerShellHost } = await import("../src/windows-system.js");
  // Not ASCII: the paths come back through PowerShell's output, read as UTF-8.
  const folder = join(fixture.base, "Verkn\u00fcpfungen");
  mkdirSync(folder);
  const host = powerShellHost();
  const make = (name, main) => spawnSync(host.path, ["-NoProfile", "-NonInteractive", "-Command",
    "$l = (New-Object -ComObject WScript.Shell).CreateShortcut($env:EDITH_LNK); $l.TargetPath = $env:EDITH_NODE; $l.Arguments = $env:EDITH_ARGS; $l.Save()"],
  { encoding: "utf8", env: powerShellChildEnv(host, { ...process.env, EDITH_LNK: join(folder, name), EDITH_NODE: process.execPath, EDITH_ARGS: `"${main}" desktop` }) });
  assert.equal(make("EDITH.lnk", join(fixture.root, "src", "main.js")).status, 0);
  assert.deepEqual(findShortcuts(fixture.root, { folders: [{ folder, admin: false }] }).map((entry) => entry.path), [join(folder, "EDITH.lnk")]);
  assert.equal(make("EDITH.lnk", join(fixture.base, "other", "src", "main.js")).status, 0);
  assert.deepEqual(findShortcuts(fixture.root, { folders: [{ folder, admin: false }] }), []);
  // All three shortcut names can be installed on one machine.
  assert.equal(make("Orion.lnk", join(fixture.root, "src", "main.js")).status, 0);
  assert.equal(make("Wingman.lnk", join(fixture.root, "src", "main.js")).status, 0);
  assert.equal(make("EDITH.lnk", join(fixture.root, "src", "main.js")).status, 0);
  assert.deepEqual(findShortcuts(fixture.root, { folders: [{ folder, admin: false }] }).map((entry) => entry.path), [join(folder, "Orion.lnk"), join(folder, "Wingman.lnk"), join(folder, "EDITH.lnk")]);
});

// Installed under Program Files by the website installer: the install folder
// and the runtime there are removed as an administrator once this ends.
function programFilesCopy() {
  const fixture = installed();
  const programFiles = join(fixture.base, "Program Files");
  mkdirSync(join(programFiles, "Wingman", "electron", "win32-x64-v1"), { recursive: true });
  const root = join(programFiles, "Wingman", "app");
  renameSync(fixture.root, root);
  // The update task's inbox would be in this ProgramData (none yet).
  const programData = join(fixture.base, "Shared data");
  mkdirSync(programData);
  // Program Files and ProgramData as Windows names them: stand-ins, never the environment (#945).
  return { ...fixture, root, programFiles, programData, systemFolders: { programFiles, programData } };
}

test("an install under Program Files is removed as an administrator once the uninstall ends", async () => {
  const fixture = programFilesCopy();
  const asked = [];
  const { code, output } = await run(fixture, ["--yes"], { platform: "win32", canChange: (path) => !path.startsWith(fixture.programFiles), later: () => {},
    elevate: async (options) => { asked.push(options); return { approved: true }; } });
  assert.equal(code, 0, output);
  assert.match(output, /And, as an administrator \(Windows asks first; other users of this computer lose them too\):\n\s+Desktop runtime under Program Files[^\n]*\n\s+Install folder \(installed by an administrator/);
  assert.match(output, /They are removed a few seconds after this ends\.\nOrion was removed\. Your data is kept\./);
  assert.equal(asked.length, 1);
  assert.equal(asked[0].wait, false, "it waits for this process, so this one must not wait for it");
  assert.match(asked[0].script, new RegExp(`Wait-Process -Id ${process.pid} `));
  assert.ok(asked[0].script.includes(`'${join(fixture.programFiles, "Wingman", "electron")}'`) && asked[0].script.includes(`'${fixture.root}'`));
  assert.equal(existsSync(fixture.root), true, "the administrator removes it, not this process");
  // The scheduled update task goes with it (#729); there was no inbox to remove.
  assert.match(output, /scheduled update task \(installs updates for every user of this computer\): \\Wingman\\Update/);
  assert.match(asked[0].script, /schtasks\.exe'\) \/delete \/tn '\\Wingman\\Update' \/f/);
  assert.doesNotMatch(asked[0].script, /\$inboxParent/);
  assert.ok(!asked[0].script.includes("'\\Wingman\\Update', "), "the task is not a path to remove");
});

test("the update task's inbox is removed only when it is a folder Administrators own, and only its files", async () => {
  const fixture = programFilesCopy();
  mkdirSync(join(fixture.programData, "Wingman", "inbox"), { recursive: true });
  writeFileSync(join(fixture.programData, "Wingman", "inbox", "blob-x"), "12345");
  mkdirSync(join(fixture.programData, "Wingman", "running"));
  writeFileSync(join(fixture.programData, "Wingman", "running", "123.json"), "{}");
  const asked = [];
  const { code, output } = await run(fixture, ["--yes"], { platform: "win32", canChange: (path) => !path.startsWith(fixture.programFiles), later: () => {},
    elevate: async (options) => { asked.push(options); return { approved: true }; } });
  assert.equal(code, 0, output);
  assert.ok(output.includes("Update inbox (files the update task had not used yet) and running-copy records: " + join(fixture.programData, "Wingman")), output);
  const script = asked[0].script.split("\r\n");
  // The task first, so it does not start while its files go; the inbox after the install folder.
  const taskLine = script.findIndex((line) => line.includes("/delete /tn"));
  const pathsLine = script.findIndex((line) => line.startsWith("foreach ($path in"));
  const inboxLine = script.findIndex((line) => line.startsWith("$inboxParent = "));
  assert.ok(taskLine >= 0 && taskLine < pathsLine && pathsLine < inboxLine, asked[0].script);
  assert.equal(script[inboxLine], "$inboxParent = Join-Path ([Environment]::GetFolderPath('CommonApplicationData')) 'Wingman'", "found through Windows, not the environment");
  assert.ok(script.includes("  if (-not $item -or -not $item.PSIsContainer -or \"$($item.Attributes)\" -match 'ReparsePoint') { return $false }"), "never through a link");
  assert.ok(script.some((line) => line.includes("GetOwner([System.Security.Principal.SecurityIdentifier]).Value -eq 'S-1-5-32-544'")), "only one Administrators own");
  // The inbox and the running-copy records (#953), each checked the same way.
  assert.ok(script.includes("  foreach ($dropFolder in @((Join-Path $inboxParent 'inbox'), (Join-Path $inboxParent 'running'))) {"), asked[0].script);
  assert.ok(script.includes("    if (-not (Test-AdministratorsFolder $dropFolder)) { continue }"));
  assert.ok(script.includes("    Get-ChildItem -LiteralPath $dropFolder -Force | Where-Object { -not $_.PSIsContainer } | ForEach-Object { Remove-Item -LiteralPath $_.FullName -Force -ErrorAction SilentlyContinue }"));
  assert.ok(script.indexOf("if (Test-AdministratorsFolder $inboxParent) {") < script.indexOf("  foreach ($dropFolder in @((Join-Path $inboxParent 'inbox'), (Join-Path $inboxParent 'running'))) {"), "the folder above first");
  assert.ok(!script.some((line) => /\$(?:inbox|dropFolder)/.test(line) && line.includes("-Recurse")), "never recursively");
  assert.ok(!asked[0].script.includes(`'${join(fixture.programData, "Wingman")}'`), "not one of the paths removed by name");
});

test("when nobody approves, the update task is left with the command that removes it", async () => {
  const fixture = programFilesCopy();
  const { output } = await run(fixture, ["--yes"], { platform: "win32", canChange: (path) => !path.startsWith(fixture.programFiles), later: () => {},
    elevate: async () => ({ approved: false }) });
  assert.match(output, /Remove-Item -Recurse -Force -LiteralPath '<path>'\n {2}and the scheduled update task with: schtasks \/delete \/tn \\Wingman\\Update \/f/);
});

test("when nobody approves, the Program Files parts are left and the uninstall says how to remove them", async () => {
  const fixture = programFilesCopy();
  let removed = false;
  const { code, output } = await run(fixture, ["--yes"], { platform: "win32", canChange: (path) => !path.startsWith(fixture.programFiles), later: () => {},
    removeSignIn: async () => { removed = true; }, elevate: async () => ({ approved: false }) });
  assert.equal(removed, false, "a declined administrator step preserves registration");
  assert.equal(code, 1, output);
  assert.ok(output.includes([
    "Nobody approved it, so these are left in place:",
    "  " + join(fixture.programFiles, "Wingman", "electron"),
    "  " + fixture.root,
    "  HKLM:\\SOFTWARE\\Wingman",
    "  Remove them from an administrator PowerShell",
  ].join("\n")), output);
  assert.match(output, /Orion was partly removed; its install folder needs an administrator/);
});

test("the administrator's removal checks every path again against the folders Windows names", async () => {
  const { adminRemovalScript } = await import("../src/update/uninstall.js");
  const script = adminRemovalScript(["C:\\Program Files\\Wingman\\electron", "C:\\Users\\o'neil\\Desktop\\Wingman.lnk"], 4321);
  assert.match(script, /\$programFiles = \[Environment\]::GetFolderPath\('ProgramFiles'\)/);
  assert.match(script, /CommonDesktopDirectory.*CommonPrograms/);
  // The runtime, and an install folder in Program Files\Wingman (app) or directly under Program Files.
  assert.match(script, /\$installParent = Join-Path \$programFiles 'Wingman'/);
  assert.match(script, /if \(\$full -ieq \(Join-Path \$installParent 'electron'\)\) \{ return \$true \}/);
  assert.match(script, /if \(\(\$parent -ieq \$programFiles -or \$parent -ieq \$installParent\) -and \(Test-Path/);
  assert.match(script, /Test-Path -LiteralPath \(Join-Path \$full 'release\.json'\)\) -and \(Test-Path -LiteralPath \(Join-Path \$full 'src\\main\.js'\)\)/);
  assert.match(script, /Wait-Process -Id 4321 -Timeout 120/);
  // Removed without going through a link or junction (#974).
  assert.match(script, /foreach \(\$path in @\('C:\\Program Files\\Wingman\\electron', 'C:\\Users\\o''neil\\Desktop\\Wingman\.lnk'\)\) \{ if \(Test-Removable \$path\) \{ Remove-TreeNoFollow \$path \} \}/);
  assert.ok(script.includes("function Remove-TreeNoFollow {"), "defined in the script itself");
  assert.doesNotMatch(script.replace(/Remove-Item -LiteralPath 'HKLM:[^']*' -Recurse/g, ""), /-Recurse/, "no recursive Remove-Item");
  // Program Files\Wingman goes too once only the copy of these steps, and their temporary folders, are left in it.
  assert.match(script, /Get-ChildItem -LiteralPath \$installParent -Force \| Where-Object \{ \$_\.Name -notlike '\.elevated-\*' -and \$_\.Name -notlike '\.temp-\*' \}\)\) \{ Remove-TreeNoFollow \$installParent \}/);
});

// Orion's own Electron profile is in the data folder (#763); the shared
// one releases before 27.1 used is named, and left to the user.
test("the shared Electron profile of older releases is named and kept; Orion's own goes with the data", () => {
  assert.equal(sharedElectronProfile({ platform: "win32", env: { APPDATA: "C:\\Users\\me\\AppData\\Roaming" } }), join("C:\\Users\\me\\AppData\\Roaming", "Electron"));
  assert.equal(sharedElectronProfile({ platform: "win32", env: {} }), null);
  assert.equal(sharedElectronProfile({ platform: "darwin", env: {}, home: "/Users/me" }), join("/Users/me", "Library", "Application Support", "Electron"));
  assert.equal(sharedElectronProfile({ platform: "linux", env: {}, home: "/home/me" }), join("/home/me", ".config", "Electron"));
  assert.equal(sharedElectronProfile({ platform: "linux", env: { XDG_CONFIG_HOME: "/home/me/conf" }, home: "/home/me" }), join("/home/me/conf", "Electron"));
  const base = mkdtempSync(join(tmpdir(), "orion-uninstall-profile-"));
  try {
    const root = join(base, "app");
    mkdirSync(root);
    writeFileSync(join(root, "release.json"), "{}");
    const home = join(base, "home");
    mkdirSync(join(home, ".edith", "desktop"), { recursive: true });
    const appData = join(base, "Roaming");
    mkdirSync(join(appData, "Electron"), { recursive: true });
    const plan = planUninstall({ root, home, env: { APPDATA: appData }, platform: "win32", withData: true, folders: [], readLnk: () => null, canChange: () => true, execPath: join(base, "node.exe"),
      systemFolders: { programFiles: join(base, "no-PF"), programData: join(base, "no-PD") } });
    assert.ok(plan.kept.some((line) => line.startsWith(join(appData, "Electron")) && /before 27\.1/.test(line)), plan.kept.join("\n"));
    assert.ok(plan.remove.some((item) => item.path === join(home, ".edith") && /window preferences/.test(item.label)));
  } finally { removeTreeSync(base); }
});

// --- Run as an administrator or SYSTEM (#974) ----------------------------------

// The data folder and the per-user runtime are this account's own: its other
// processes can change them while an administrator's walk goes through
// them. An uninstall run as an administrator keeps them, and says so.
test("as an administrator, uninstall --data keeps the user's own folders and says so", async () => {
  const fixture = installed();
  const { code, output } = await run(fixture, ["--data", "--yes"], { platform: "win32", elevated: true, later: () => {} });
  assert.equal(code, 0, output);
  assert.equal(existsSync(join(fixture.home, ".edith", "memory", "office.md")), true, "the data folder is kept");
  assert.equal(existsSync(fixture.runtime), true, "the per-user runtime is kept");
  assert.equal(existsSync(fixture.root), false, "the install folder, outside the user's profile, is removed");
  assert.match(output, /Kept:[^]*\n\s+Your data in [^\n]+? \(chats, memory, skills, bots, settings\): kept, since this runs as an administrator, which never deletes your own folders\. Delete it yourself, from a window that is not an administrator's\./);
  assert.match(output, /Desktop runtime \(shared[^\n]*: kept, since this runs as an administrator/);
  assert.doesNotMatch(output.split("Kept:")[0], /Your Orion data/, "not listed as removed");
  assert.match(output, /Orion was removed\. Your data is kept\./);
  // Not as an administrator: removed as before.
  const own = installed();
  const second = await run(own, ["--data", "--yes"], { platform: "win32", elevated: false, later: () => {} });
  assert.equal(second.code, 0, second.output);
  assert.equal(existsSync(join(own.home, ".edith")), false);
  assert.equal(existsSync(own.runtime), false);
  assert.match(second.output, /Orion was removed\.$/);
});

test("as an administrator, uninstall --data after the move keeps ~/.orion and the ~/.edith link to it", async () => {
  const fixture = installed();
  const result = await settleDataFolderAtStart({ role: "desktop", home: fixture.home, env: {}, inUse: async () => null, place: () => null });
  assert.equal(result.outcome, "moved");
  const unlinked = [];
  const { code, output } = await run(fixture, ["--data", "--yes"], { platform: "win32", elevated: true, later: () => {}, unlink: (path) => unlinked.push(path) });
  assert.equal(code, 0, output);
  assert.deepEqual(unlinked, [], "no link to the kept data is removed");
  assert.equal(readFileSync(join(fixture.home, ".orion", "memory", "office.md"), "utf8"), "kept\n");
  assert.equal(readFileSync(join(fixture.home, ".edith", "memory", "office.md"), "utf8"), "kept\n", "6.4's name still finds the data");
  assert.match(output, /A link to your data under its other name: [^\n]+: kept, since this runs as an administrator/);
  removeLink(join(fixture.home, ".edith"));
});

test("as an administrator, a copy in the user's own profile is not removed at all", async () => {
  const fixture = installed();
  const root = join(fixture.home, "AppData", "Local", "Programs", "Orion");
  mkdirSync(join(fixture.home, "AppData", "Local", "Programs"), { recursive: true });
  renameSync(fixture.root, root);
  const { code, output } = await run({ ...fixture, root }, ["--yes"], { platform: "win32", elevated: true, later: () => {} });
  assert.equal(code, 1, output);
  assert.match(output, /is in your own folders, so it is not removed as an administrator: run the uninstall from a window that is not an administrator's\. Nothing was removed\./);
  for (const path of [root, fixture.shortcut, fixture.runtime]) assert.equal(existsSync(path), true, path);
});

// Elevated, items other than the install folder are removed only when they
// are a file, a link (itself) or an empty folder: nothing is walked.
test("removing without walking takes files and links, never a folder's contents", () => {
  const base = mkdtempSync(join(tmpdir(), "orion-uninstall-nowalk-"));
  fixtures.push(base);
  const file = join(base, "Orion.cmd"), folder = join(base, "folder"), link = join(base, "link"), victim = join(base, "victim");
  writeFileSync(file, "x");
  mkdirSync(folder);
  writeFileSync(join(folder, "inside.txt"), "x");
  mkdirSync(victim);
  writeFileSync(join(victim, "keep.txt"), "x");
  symlinkSync(victim, link, process.platform === "win32" ? "junction" : "dir");
  const outcome = removePlanned({ remove: [{ path: file }, { path: folder }, { path: link }] }, { platform: "linux", walk: false, later: () => {} });
  assert.deepEqual(outcome.removed, [file, link]);
  assert.deepEqual(outcome.failed.map((entry) => entry.path), [folder]);
  assert.equal(existsSync(join(folder, "inside.txt")), true);
  assert.deepEqual(readdirSync(victim), ["keep.txt"]);
});

// Whether it runs elevated: the integrity level whoami lists by SID, the same
// in every language. When it cannot tell, it takes it that it is.
test("an uninstall knows it runs as an administrator or SYSTEM by its integrity level", () => {
  const whoami = (stdout, status = 0) => () => ({ status, stdout });
  const line = (sid) => `"Mandatory Label\\Level","Label","${sid}","Mandatory group, Enabled by default, Enabled group"\r\n`;
  assert.equal(runsElevated({ platform: "win32", run: whoami(`"Everyone","Well-known group","S-1-1-0",""\r\n${line("S-1-16-8192")}`) }), false, "medium: a user");
  assert.equal(runsElevated({ platform: "win32", run: whoami(line("S-1-16-12288")) }), true, "high: elevated");
  assert.equal(runsElevated({ platform: "win32", run: whoami(line("S-1-16-16384")) }), true, "system");
  assert.equal(runsElevated({ platform: "win32", run: whoami("", 1) }), true, "unknown");
  assert.equal(runsElevated({ platform: "win32", run: whoami("\"Everyone\",\"Well-known group\",\"S-1-1-0\",\"\"\r\n") }), true, "no label: unknown");
  assert.equal(runsElevated({ platform: "linux", run: () => { throw new Error("not run"); } }), false);
});
