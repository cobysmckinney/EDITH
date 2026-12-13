// What runs as an administrator or SYSTEM has a temporary folder only
// administrators can use, and removes trees without following a link (#974).
// Program Files is a folder of this test's own; nothing here runs as an
// administrator, so where Windows would refuse this account as the owner,
// the test gives the folder its own account instead.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { ADMIN_TEMP_PREFIX, adminOnlyDacl, adminTempLines, makeAdminTemp, useAdminTemp, withAdminTemp } from "../src/update/admin-temp.js";
import { REMOVE_TREE_NO_FOLLOW_BODY, removeTreeNoFollowLines } from "../src/update/remove-tree-powershell.js";
import { runUpdate } from "../src/update/update-cli.js";
import { adminStepsLauncher, runsElevated } from "../src/update/uninstall.js";
import { windowsSystemTool } from "../src/windows-system.js";
import { everyPowerShell, spawnPowerShellSync } from "./powershells.js";

const windowsOnly = { skip: process.platform !== "win32" && "Windows permissions, junctions and PowerShell" };
const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const icacls = () => windowsSystemTool("icacls.exe");

function folder(t, prefix = "wingman-admin-temp-") {
  const path = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => {
    // Limited to administrators, the test can remove its folders once their permissions are back.
    if (process.platform === "win32") spawnSync(icacls(), [path, "/reset", "/T", "/C", "/Q"]);
    rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });
  return path;
}

// This account's SID: the owner Windows lets a test that is not an administrator give.
function ownSid() {
  return (spawnSync(windowsSystemTool("whoami.exe"), ["/user", "/fo", "csv", "/nh"], { encoding: "utf8" }).stdout.match(/"(S-1-[0-9-]+)"/) ?? [])[1];
}

// The DACL icacls reads for path (SDDL).
function savedDacl(path, scratch) {
  const file = join(scratch, `acl-${Math.random().toString(16).slice(2)}.txt`);
  const result = spawnSync(icacls(), [path, "/save", file, "/L", "/Q"], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const sddl = readFileSync(file, "utf16le").replace(/^\uFEFF/, "").split(/\r?\n/)[1];
  rmSync(file);
  return sddl;
}

// icacls as a stand-in: every call recorded; /save reads back sddl.
function icaclsStandIn({ status = 0, sddl = "D:PAI(A;OICI;FA;;;BA)(A;OICI;FA;;;SY)" } = {}) {
  const calls = [];
  const run = (program, args) => {
    assert.equal(program, icacls(), "icacls from System32");
    calls.push(args);
    const save = args.indexOf("/save");
    if (save > 0 && !status) writeFileSync(args[save + 1], Buffer.from(`\uFEFF${win32.basename(args[0])}\r\n${sddl}\r\n`, "utf16le"));
    return { status, stdout: "", stderr: status ? "Access is denied." : "" };
  };
  return { run, calls };
}

// --- The DACL check -------------------------------------------------------------

test("only a protected access list for Administrators and SYSTEM alone is administrators' only", () => {
  assert.equal(adminOnlyDacl("D:PAI(A;OICI;FA;;;BA)(A;OICI;FA;;;SY)"), true);
  assert.equal(adminOnlyDacl("D:P(A;OICI;FA;;;S-1-5-32-544)(A;OICI;FA;;;S-1-5-18)"), true);
  assert.equal(adminOnlyDacl("D:AI(A;OICI;FA;;;BA)(A;OICI;FA;;;SY)"), false, "not protected: it inherits");
  assert.equal(adminOnlyDacl("D:PAI(A;OICI;FA;;;BA)(A;OICI;FA;;;SY)(A;OICI;0x1200a9;;;BU)"), false, "users may read");
  assert.equal(adminOnlyDacl("D:PAI(A;OICI;FA;;;BA)(A;;FA;;;S-1-5-21-1-2-3-1001)"), false, "an account of its own");
  assert.equal(adminOnlyDacl("D:PAI(A;OICI;FA;;;BA)(D;OICI;FA;;;SY)"), false, "only allow entries");
  assert.equal(adminOnlyDacl("D:NO_ACCESS_CONTROL"), false, "a null DACL lets everyone in");
  assert.equal(adminOnlyDacl("D:P"), false, "nobody at all");
  assert.equal(adminOnlyDacl(""), false);
});

// --- Made by Node.js (the update, the task, update-task on) ------------------------

test("the update's temporary folder is new, in Program Files\\Wingman, owned by Administrators and for administrators only", windowsOnly, (t) => {
  const base = folder(t);
  const folders = { programFiles: join(base, "PF"), programData: join(base, "PD") };
  const sid = ownSid();
  assert.ok(sid);
  // The real icacls; the owner is this account, which is not an administrator.
  const made = makeAdminTemp({ folders, owner: `*${sid}` });
  assert.equal(win32.dirname(made), join(folders.programFiles, "Wingman"));
  assert.match(win32.basename(made), new RegExp(`^\\.temp-${process.pid}-[0-9a-f-]{36}$`));
  assert.ok(lstatSync(made).isDirectory());
  const dacl = savedDacl(made, base);
  assert.equal(adminOnlyDacl(dacl), true, dacl);
  assert.match(dacl, /^D:PAI?\(A;OICI;FA;;;(?:BA|SY)\)\(A;OICI;FA;;;(?:BA|SY)\)$/, "Administrators and SYSTEM in full control, nothing inherited, no one else");
  assert.deepEqual(readdirSync(join(folders.programFiles, "Wingman")), [win32.basename(made)], "the check's file is gone");
  // Not even this account can use it, unless it runs as an administrator (CI does).
  if (!runsElevated()) assert.throws(() => writeFileSync(join(made, "planted"), "x"), { code: "EPERM" });
  // A Program Files\Wingman that passes nothing on: the new folder gets its
  // creator's default access list, entries of its own that /reset removes.
  const bare = { programFiles: join(base, "PF-bare"), programData: folders.programData };
  mkdirSync(join(bare.programFiles, "Wingman"), { recursive: true });
  assert.equal(spawnSync(icacls(), [join(bare.programFiles, "Wingman"), "/inheritance:r", "/grant:r", `*${sid}:F`, "*S-1-5-32-544:F", "*S-1-5-18:F", "/Q"]).status, 0);
  const own = makeAdminTemp({ folders: bare, owner: `*${sid}` });
  const ownDacl = savedDacl(own, base);
  assert.equal(adminOnlyDacl(ownDacl), true, ownDacl);
  // Owned by Administrators, as an administrator: the default.
  const tools = icaclsStandIn();
  const second = makeAdminTemp({ folders, run: tools.run });
  assert.deepEqual(tools.calls.map((args) => args.slice(1)), [["/setowner", "*S-1-5-32-544", "/L", "/Q"], ["/reset", "/L", "/Q"],
    ["/inheritance:r", "/grant:r", "*S-1-5-32-544:(OI)(CI)F", "*S-1-5-18:(OI)(CI)F", "/L", "/Q"], ["/save", `${second}.acl`, "/L", "/Q"]]);
  assert.ok(tools.calls.every((args) => args[0] === second));
});

test("the temporary folder is refused, and removed, when it cannot be limited or reads back otherwise", windowsOnly, (t) => {
  const base = folder(t);
  const folders = { programFiles: join(base, "PF"), programData: join(base, "PD") };
  const wingman = join(folders.programFiles, "Wingman");
  assert.throws(() => makeAdminTemp({ folders, run: icaclsStandIn({ status: 5 }).run }), /could not make a temporary folder only administrators can change, so nothing was run: icacls \/setowner failed: Access is denied/);
  assert.deepEqual(readdirSync(wingman), []);
  assert.throws(() => makeAdminTemp({ folders, run: icaclsStandIn({ sddl: "D:PAI(A;OICI;FA;;;BA)(A;OICI;0x1301bf;;;BU)" }).run }), /not administrators' only/);
  assert.throws(() => makeAdminTemp({ folders, run: icaclsStandIn({ sddl: "D:AI(A;ID;FA;;;BA)" }).run }), /not administrators' only/);
  assert.deepEqual(readdirSync(wingman), [], "nothing is left");
  // Program Files\Wingman reached through a link is refused before anything is made there.
  const elsewhere = join(base, "elsewhere");
  mkdirSync(elsewhere);
  const linked = { programFiles: join(base, "PF2"), programData: folders.programData };
  mkdirSync(linked.programFiles);
  symlinkSync(elsewhere, join(linked.programFiles, "Wingman"), "junction");
  assert.throws(() => makeAdminTemp({ folders: linked, run: icaclsStandIn().run }), /could not use .* for its temporary files/);
  assert.deepEqual(readdirSync(elsewhere), []);
});

test("useAdminTemp points TEMP and TMP at the folder, then puts them back and removes it; a run's leftovers go when it has ended", windowsOnly, (t) => {
  const base = folder(t);
  const folders = { programFiles: join(base, "PF"), programData: join(base, "PD") };
  const wingman = join(folders.programFiles, "Wingman");
  mkdirSync(wingman, { recursive: true });
  const ended = join(wingman, `${ADMIN_TEMP_PREFIX}999999-00000000-0000-0000-0000-000000000001`);
  const live = join(wingman, `${ADMIN_TEMP_PREFIX}${process.ppid}-00000000-0000-0000-0000-000000000002`);
  for (const path of [ended, live]) { mkdirSync(path); writeFileSync(join(path, "x.tmp"), "x"); }
  writeFileSync(`${ended}.acl`, "x");
  const env = { TEMP: "C:\\Users\\someone\\AppData\\Local\\Temp" };
  const temp = useAdminTemp({ folders, run: icaclsStandIn().run, isAlive: (pid) => pid === process.ppid }, env);
  assert.deepEqual(env, { TEMP: temp.folder, TMP: temp.folder });
  assert.equal(existsSync(ended), false, "a run that ended left it");
  assert.equal(existsSync(`${ended}.acl`), false);
  assert.equal(existsSync(join(live, "x.tmp")), true, "a run still going keeps its own");
  temp.release();
  assert.deepEqual(env, { TEMP: "C:\\Users\\someone\\AppData\\Local\\Temp" });
  assert.equal(existsSync(temp.folder), false);
});

// The update of a copy under Program Files, as the elevated update and the
// task run it: TEMP is the folder for administrators while it installs; a
// copy elsewhere keeps its own.
test("the update under Program Files runs with the administrators' temporary folder, and not at all without one", windowsOnly, async (t) => {
  const base = folder(t);
  const folders = { programFiles: join(base, "PF"), programData: join(base, "PD") };
  const root = join(folders.programFiles, "Other", "app");
  mkdirSync(join(root, "versions"), { recursive: true });
  const before = { TEMP: process.env.TEMP, TMP: process.env.TMP };
  let seen = null;
  const install = async () => {
    seen = { TEMP: process.env.TEMP, TMP: process.env.TMP };
    return { status: "up-to-date", version: "27.1.0", channel: "stable" };
  };
  const tools = icaclsStandIn();
  await runUpdate([], { root, write: () => {}, install, platform: "win32", run: tools.run, folders });
  assert.equal(win32.dirname(seen.TEMP), join(folders.programFiles, "Wingman"));
  assert.match(win32.basename(seen.TEMP), new RegExp(`^\\.temp-${process.pid}-[0-9a-f-]{36}$`));
  assert.equal(seen.TMP, seen.TEMP);
  assert.equal(existsSync(seen.TEMP), false, "removed after");
  assert.deepEqual({ TEMP: process.env.TEMP, TMP: process.env.TMP }, before, "put back");
  // When icacls refuses, nothing is installed.
  let installed = false;
  await assert.rejects(runUpdate([], { root, write: () => {}, install: async () => { installed = true; }, platform: "win32", run: icaclsStandIn({ status: 5 }).run, folders }),
    /could not make a temporary folder only administrators can change/);
  assert.equal(installed, false);
  // A copy outside Program Files: its own temporary folder, as before.
  const elsewhere = join(base, "Users", "app");
  mkdirSync(join(elsewhere, "versions"), { recursive: true });
  seen = null;
  await runUpdate([], { root: elsewhere, write: () => {}, install, platform: "win32", run: () => ({ status: 0 }), folders });
  assert.deepEqual(seen, before);
});

// --- Made by an elevated PowerShell (src/update/elevate.js, the uninstaller) ----------

for (const host of everyPowerShell()) {
test(`the elevated steps' temporary folder is new, for administrators only, and TEMP and TMP point at it (${host.image})`, windowsOnly, (t) => {
  const base = folder(t);
  const programFiles = join(base, "Program Files");
  mkdirSync(programFiles);
  const sid = ownSid();
  // Program Files as a folder of this test's; the owner this account (not an administrator).
  const script = withAdminTemp([
    "Write-Output $env:TEMP",
    "Write-Output $env:TMP",
    "Write-Output ([IO.Path]::GetTempPath())",
    "Write-Output ((Get-Acl -LiteralPath $elevatedTemp).GetOwner([System.Security.Principal.SecurityIdentifier]).Value)",
    // Limited to administrators, the folder is out of this account's reach
    // unless it runs as one: as its owner, it gets in again, so the cleanup can remove it.
    `& (Join-Path ([Environment]::GetFolderPath('System')) 'icacls.exe') $elevatedTemp /grant '*${sid}:(OI)(CI)F' /Q | Out-Null`,
  ].join("\r\n"))
    .replace("[Environment]::GetFolderPath('ProgramFiles')", `'${programFiles.replaceAll("'", "''")}'`)
    .replace("$tempOwner = 'S-1-5-32-544'", `$tempOwner = '${sid}'`);
  const result = spawnPowerShellSync(host, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
    { encoding: "utf8" });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const [temp, tmp, path, owner] = result.stdout.trim().split(/\r?\n/);
  assert.match(temp, /\\Program Files\\Wingman\\\.temp-\d+-[0-9a-f-]{36}$/);
  assert.equal(tmp, temp);
  assert.equal(path.replace(/\\$/, ""), temp, "what .NET and PowerShell give as the temporary folder");
  assert.equal(owner, sid);
  assert.equal(existsSync(temp), false, "removed once the steps ended");
  assert.deepEqual(readdirSync(join(programFiles, "Wingman")), []);
});

test(`the elevated steps stop before running anything when their temporary folder is not administrators' only (${host.image})`, windowsOnly, (t) => {
  const base = folder(t);
  const programFiles = join(base, "Program Files");
  mkdirSync(programFiles);
  // Its access list left to inherit what the folder above gives (here: this account and others).
  const script = withAdminTemp("Write-Output 'ran'")
    .replace("[Environment]::GetFolderPath('ProgramFiles')", `'${programFiles.replaceAll("'", "''")}'`)
    .replace("$tempAcl.SetAccessRuleProtection($true, $false)", "$tempAcl.SetAccessRuleProtection($false, $true)")
    .replace("$tempOwner = 'S-1-5-32-544'", `$tempOwner = '${ownSid()}'`);
  assert.ok(script.includes("SetAccessRuleProtection($false, $true)"));
  const result = spawnPowerShellSync(host, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
    { encoding: "utf8" });
  assert.notEqual(result.status, 0, result.stdout);
  assert.doesNotMatch(result.stdout, /ran/);
  assert.match(result.stdout + result.stderr, /could not limit .* to administrators, so nothing was run/);
});

// The uninstaller's administrator's steps (#826): started by a PowerShell
// that ends at once, they run after it, in a PowerShell of their own. A
// PowerShell started detached (no console) ran nothing.
test(`the uninstaller's administrator's steps run after the PowerShell that starts them has ended (${host.image})`, windowsOnly, async (t) => {
  const base = folder(t);
  const said = join(base, "ran.txt");
  const steps = `Start-Sleep -Seconds 3\r\nSet-Content -LiteralPath '${said.replaceAll("'", "''")}' -Value $PID`;
  const started = spawnPowerShellSync(host, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", Buffer.from(adminStepsLauncher(host.path), "utf16le").toString("base64")],
    { encoding: "utf8", windowsHide: true, env: { ...process.env, WINGMAN_ADMIN_STEPS: Buffer.from(steps, "utf16le").toString("base64") } });
  assert.equal(started.status, 0, started.stdout + started.stderr);
  assert.equal(existsSync(said), false, "not yet: the starting PowerShell does not wait for them");
  for (let waited = 0; waited < 60 && !existsSync(said); waited++) await new Promise((done) => setTimeout(done, 500));
  assert.match(readFileSync(said, "utf8").trim(), /^\d+$/, "the steps ran");
  const uninstall = read("src/update/uninstall.js");
  assert.doesNotMatch(/function runAdminSteps[\s\S]*?\n\}/.exec(uninstall)[0], /detached/, "a detached PowerShell runs nothing");
});
}

// --- Remove-TreeNoFollow ------------------------------------------------------------

// A tree with junctions in it, at its top and inside, a read-only file, and
// a junction as the path itself: everything goes, what the junctions point
// to stays, in each PowerShell.
for (const host of everyPowerShell()) {
test(`Remove-TreeNoFollow removes a tree and keeps what its junctions point to (${host.image})`, windowsOnly, (t) => {
  const base = folder(t);
  const victim = join(base, "victim");
  mkdirSync(join(victim, "inside"), { recursive: true });
  writeFileSync(join(victim, "keep.txt"), "admin data");
  writeFileSync(join(victim, "inside", "keep2.txt"), "admin data");
  const tree = join(base, "tree");
  mkdirSync(join(tree, "a", "b"), { recursive: true });
  writeFileSync(join(tree, "a", "b", "file.txt"), "x");
  writeFileSync(join(tree, "readonly.txt"), "x", { mode: 0o444 });
  symlinkSync(victim, join(tree, "top-junction"), "junction");
  symlinkSync(victim, join(tree, "a", "b", "deep-junction"), "junction");
  const alone = join(base, "alone");
  symlinkSync(victim, alone, "junction");
  const script = [...removeTreeNoFollowLines(), `Remove-TreeNoFollow '${tree.replaceAll("'", "''")}'`, `Remove-TreeNoFollow '${alone.replaceAll("'", "''")}'`,
    `Remove-TreeNoFollow '${join(base, "missing").replaceAll("'", "''")}'`].join("\r\n");
  const result = spawnPowerShellSync(host, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
    { encoding: "utf8" });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(existsSync(tree), false, "the tree is gone");
  assert.equal(existsSync(alone), false, "a junction given itself is removed as a link");
  assert.deepEqual(readdirSync(victim).sort(), ["inside", "keep.txt"], "what the junctions pointed to is left");
  assert.deepEqual(readdirSync(join(victim, "inside")), ["keep2.txt"]);
  // On one line too, as the elevated steps may join it.
  const oneLine = `function Remove-TreeNoFollow { ${REMOVE_TREE_NO_FOLLOW_BODY.join("; ")} }; Remove-TreeNoFollow '${victim.replaceAll("'", "''")}\\inside'`;
  const again = spawnPowerShellSync(host, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", Buffer.from(oneLine, "utf16le").toString("base64")],
    { encoding: "utf8" });
  assert.equal(again.status, 0, again.stdout + again.stderr);
  assert.deepEqual(readdirSync(victim), ["keep.txt"]);
});
}

// --- In the source --------------------------------------------------------------------

// The installers run on their own, so they hold the same lines.
test("install.ps1 and install-wingman.ps1 hold the same Remove-TreeNoFollow as Wingman", () => {
  for (const file of ["site/public/install.ps1", "scripts/install-wingman.ps1"]) {
    const definition = /^( *)function Remove-TreeNoFollow \{\r?\n([\s\S]*?)\r?\n\1\}/m.exec(read(file));
    assert.ok(definition, file);
    assert.deepEqual(definition[2].split(/\r?\n/).map((line) => line.trim()), [...REMOVE_TREE_NO_FOLLOW_BODY], file);
  }
  for (const line of REMOVE_TREE_NO_FOLLOW_BODY) assert.doesNotMatch(line, /"/, "no double quote: the lines also go on one command line");
});

// Every elevated and SYSTEM step points TEMP and TMP at the administrators'
// folder before it runs anything.
test("elevated and SYSTEM code sets TEMP and TMP to the administrators' temporary folder", () => {
  const lines = adminTempLines();
  const temp = lines.indexOf("$env:TEMP = $elevatedTemp"), tmp = lines.indexOf("$env:TMP = $elevatedTemp");
  assert.ok(temp > lines.findIndex((line) => line.startsWith("if (((Get-Item -LiteralPath $elevatedTemp")) && tmp > temp, "after the check");
  assert.ok(lines.includes("$adminTempParent = Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'Wingman'"), "Program Files through Windows (#945)");
  assert.doesNotMatch(lines.join("\n"), /\$env:(?:ProgramFiles|ProgramW6432|SystemRoot|windir|LOCALAPPDATA|USERPROFILE)|GetTempPath/i);
  assert.match(withAdminTemp("Run-Something"), /\$env:TMP = \$elevatedTemp\r\ntry \{\r\nRun-Something\r\n\} finally \{ Remove-TreeNoFollow \$elevatedTemp \}$/);
  const elevate = read("src/update/elevate.js");
  assert.ok(elevate.includes("withAdminTemp(script ?? elevatedSteps({ program, args, env, outputId, after }))"), "every elevated step, the update's and the uninstaller's");
  const uninstall = read("src/update/uninstall.js");
  assert.match(uninstall, /function runAdminSteps[\s\S]*?const steps = Buffer\.from\(withAdminTemp\(script\), "utf16le"\)/, "the uninstaller's steps when it already runs as an administrator");
  const cli = read("src/update/update-cli.js");
  assert.match(cli, /async function runAsTask[\s\S]*?releaseTemp = platform === "win32" \? useAdminTemp\(/, "the update task (SYSTEM)");
  assert.match(cli, /export async function runUpdate\([\s\S]*?const releaseTemp = adminTempFor\(root/, "the elevated update");
  assert.match(cli, /export async function runUpdateTask\([\s\S]*?const releaseTemp = adminTempFor\(root/, "update-task on");
  const node = read("src/update/admin-temp.js");
  assert.ok(node.includes("env.TEMP = folder;") && node.includes("env.TMP = folder;"));
});

// Nothing elevated removes a tree with Remove-Item -Recurse, which in
// Windows PowerShell 5.1 goes through a junction.
test("no elevated PowerShell removes a tree with Remove-Item -Recurse", () => {
  for (const file of ["src/update/elevate.js", "src/update/uninstall.js", "src/update/admin-temp.js", "site/public/install.ps1", "scripts/install-wingman.ps1"]) {
    const code = read(file).split(/\r?\n/).filter((line) => !/^\s*(#|\/\/)/.test(line)).join("\n")
      // The registry key of the detection value, and the advice an uninstall prints for an administrator to type.
      .replace(/Remove-Item -LiteralPath '\$\{DETECTION_KEY_POWERSHELL\}' -Recurse/g, "")
      .replace(/Remove them from an administrator PowerShell with: Remove-Item -Recurse -Force -LiteralPath '<path>'/g, "");
    assert.doesNotMatch(code, /Remove-Item\b[^\n]*-Recurse/, file);
  }
});
