// The Wingman Update task (#729) and its inbox (#739): the scheduled task
// that installs updates as SYSTEM where Wingman is under Program Files, and
// the folder the desktop leaves checked downloads in for it. Program Files
// and ProgramData are folders of this test's own; Task Scheduler and icacls
// are stand-ins, apart from one test of icacls' grants on a folder of this
// user's. Nothing here registers or starts a real task.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, symlinkSync, utimesSync,
  writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, win32 } from "node:path";
import { EVERY_RELEASE_UPDATE_OPTIONS } from "../src/update/boot-guard.js";
import { generateReleaseKeyPair } from "../src/update/signing.js";
import { signedEnvelope } from "../src/update/release-envelope.js";
import { machineFolder, machineTaskPaths, queryUpdateTask, readTaskStatus, registerUpdateTask, removeUpdateTask, startUpdateTask, taskStatusPath,
  UPDATE_TASK_NAME, UPDATE_TASK_SECURITY, updateTaskAction, updateTaskXml, writeTaskStatus } from "../src/update/system-task.js";
import { cleanInbox, copyInboxBlob, ensureUpdateInbox, inboxDownloads, inboxEnvelope, inboxRecordPath, INBOX_CAP_BYTES, putInboxBlob, putInboxEnvelope,
  removeOwnInboxFiles, verifiedInbox, verifiedRunningFolder } from "../src/update/update-inbox.js";
import { runUpdate, runUpdateTask, UP_TO_DATE } from "../src/update/update-cli.js";
import { machineFolders, windowsSystemTool } from "../src/windows-system.js";

const windowsOnly = { skip: process.platform !== "win32" && "Windows paths, junctions and file IDs" };
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const PF = "C:\\Program Files";
const PATHS = { runtime: `${PF}\\Wingman\\electron\\win32-x64-v44.4.5-8ea7670d94e5\\electron.exe`, launcher: `${PF}\\Wingman\\app\\src\\main.js`,
  runtimeDirectory: `${PF}\\Wingman\\electron` };

function folder(t, prefix = "wingman-task-") {
  // Its real path: the task refuses a path reached any other way (a short
  // 8.3 name, as some temporary folders have, included).
  const path = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

// Task Scheduler and icacls as the code calls them (by their System32 path):
// one task, and every call recorded.
function standIn({ icaclsStatus = 0, createStatus = 0 } = {}) {
  const calls = [];
  const state = { task: null, created: [] };
  const run = (program, args) => {
    const tool = win32.basename(program).toLowerCase();
    calls.push({ tool, program, args });
    if (tool === "icacls.exe") {
      // The update's temporary folder (src/update/admin-temp.js) is read back
      // as icacls saves it: what it was given, administrators only.
      const save = args.indexOf("/save");
      if (save > 0 && !icaclsStatus) writeFileSync(args[save + 1], Buffer.from(`﻿${win32.basename(args[0])}\r\nD:PAI(A;OICI;FA;;;BA)(A;OICI;FA;;;SY)\r\n`, "utf16le"));
      return { status: icaclsStatus, stdout: "", stderr: icaclsStatus ? "Access is denied." : "" };
    }
    assert.equal(tool, "schtasks.exe", `only icacls and schtasks run: ${program}`);
    if (args[0] === "/query") return state.task ? { status: 0, stdout: state.task, stderr: "" } : { status: 1, stdout: "", stderr: "ERROR: The system cannot find the file specified.\r\n" };
    if (args[0] === "/create") {
      const file = args[args.indexOf("/xml") + 1];
      const bytes = readFileSync(file);
      state.created.push({ file, bytes });
      if (createStatus) return { status: createStatus, stdout: "", stderr: "ERROR: Access is denied.\r\n" };
      // Task Scheduler gives the definition back with quotes unescaped.
      state.task = bytes.subarray(2).toString("utf16le").replaceAll("&quot;", "\"");
      return { status: 0, stdout: "SUCCESS", stderr: "" };
    }
    if (args[0] === "/delete") { state.task = null; return { status: 0, stdout: "", stderr: "" }; }
    if (args[0] === "/run") return state.task ? { status: 0, stdout: "SUCCESS", stderr: "" } : { status: 1, stdout: "", stderr: "ERROR: The system cannot find the file specified." };
    throw new Error(`unexpected schtasks ${args.join(" ")}`);
  };
  return { run, calls, state, icacls: () => calls.filter((call) => call.tool === "icacls.exe").map((call) => call.args) };
}

// Program Files\Wingman (app with its launcher, electron with a runtime) and
// ProgramData, in a folder of this test's.
function machine(t) {
  const base = folder(t);
  const programFiles = join(base, "PF"), programData = join(base, "PD");
  const root = join(programFiles, "Wingman", "app");
  const runtimeDirectory = join(programFiles, "Wingman", "electron");
  const runtime = join(runtimeDirectory, "win32-x64-v1", "electron.exe");
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "versions"));
  writeFileSync(join(root, "src", "main.js"), "// launcher\n");
  writeFileSync(join(root, "release.json"), JSON.stringify({ version: "27.1.0", commit: "aaaaaaaaaaaa" }));
  mkdirSync(dirname(runtime), { recursive: true });
  writeFileSync(runtime, "");
  mkdirSync(programData);
  // Stand-ins for the folders Windows names (#945). The environment names
  // neither: nothing here reads %ProgramFiles% or %ProgramData%.
  const folders = { programFiles, programData };
  const env = { SystemRoot: process.env.SystemRoot ?? "C:\\Windows" };
  return { base, root, runtime, runtimeDirectory, env, folders, programData, inbox: join(programData, "Wingman", "inbox"),
    running: join(programData, "Wingman", "running") };
}

// --- The task's definition ----------------------------------------------------

test("the task runs the pinned runtime and the launcher under Program Files\\Wingman as SYSTEM, with options every release accepts", () => {
  const xml = updateTaskXml(PATHS);
  const one = (pattern) => { const found = [...xml.matchAll(pattern)]; assert.equal(found.length, 1, String(pattern)); return found[0][1]; };
  assert.equal(one(/<UserId>([^<]+)<\/UserId>/g), "S-1-5-18", "SYSTEM, by SID");
  assert.equal(one(/<RunLevel>([^<]+)<\/RunLevel>/g), "HighestAvailable");
  assert.equal(one(/<SecurityDescriptor>([^<]+)<\/SecurityDescriptor>/g), UPDATE_TASK_SECURITY);
  // SYSTEM and Administrators may do anything with it; signed-in users may read and run it, nothing more.
  assert.equal(UPDATE_TASK_SECURITY, "D:(A;;FA;;;SY)(A;;FA;;;BA)(A;;FRFX;;;AU)");
  assert.equal(one(/<URI>([^<]+)<\/URI>/g), UPDATE_TASK_NAME);
  // Daily within four hours of 03:00, and 15 minutes after anyone signs in.
  assert.match(xml, /<CalendarTrigger>\s*<StartBoundary>2026-01-01T03:00:00<\/StartBoundary>\s*<RandomDelay>PT4H<\/RandomDelay>\s*<ScheduleByDay><DaysInterval>1<\/DaysInterval><\/ScheduleByDay>/);
  assert.match(xml, /<LogonTrigger>\s*<Delay>PT15M<\/Delay>\s*<Enabled>true<\/Enabled>\s*<\/LogonTrigger>/);
  assert.doesNotMatch(/<LogonTrigger>[^]*?<\/LogonTrigger>/.exec(xml)[0], /UserId/, "at anyone's sign-in");
  for (const [name, value] of [["MultipleInstancesPolicy", "IgnoreNew"], ["StartWhenAvailable", "true"], ["AllowStartOnDemand", "true"], ["ExecutionTimeLimit", "PT2H"],
    ["DisallowStartIfOnBatteries", "false"], ["Hidden", "false"]]) assert.equal(one(new RegExp(`<${name}>([^<]+)</${name}>`, "g")), value, name);
  // cmd.exe by the full path of the folder Windows started from, never %SystemRoot% (#940).
  assert.equal(one(/<Command>([^<]+)<\/Command>/g), windowsSystemTool("cmd.exe"));
  assert.match(windowsSystemTool("cmd.exe"), /^[A-Z]:\\.+\\System32\\cmd\.exe$/i);
  const args = one(/<Arguments>([^<]+)<\/Arguments>/g).replaceAll("&amp;", "&").replaceAll("&quot;", "\"");
  assert.equal(args, updateTaskAction(PATHS).arguments);
  assert.equal(args, `/d /c set ELECTRON_RUN_AS_NODE=1&& set WINGMAN_UPDATE_TASK=1&& "${PATHS.runtime}" "${PATHS.launcher}" update --runtime-dir "${PATHS.runtimeDirectory}"`);
  // Every path it names is under Program Files\Wingman; every option is one 6.4 knows.
  for (const [, path] of args.matchAll(/"([^"]+)"/g)) assert.ok(path.startsWith(`${PF}\\Wingman\\`), path);
  const options = args.slice(args.indexOf(" update ") + 8).split(" ").filter((word) => word.startsWith("--"));
  assert.deepEqual(options, ["--runtime-dir"]);
  for (const option of options) assert.ok(EVERY_RELEASE_UPDATE_OPTIONS.includes(option));
  assert.match(xml, /^<\?xml version="1\.0" encoding="UTF-16"\?>\r\n<Task version="1\.4" xmlns="http:\/\/schemas\.microsoft\.com\/windows\/2004\/02\/mit\/task">/);
});

test("the task runs nothing outside Program Files\\Wingman, through a link, or with characters cmd.exe reads", () => {
  const folders = { programFiles: PF, programData: "C:\\ProgramData" };
  const same = (path) => path;
  const paths = (overrides = {}, realpath = same) => machineTaskPaths({ root: `${PF}\\Wingman\\app`, runtime: PATHS.runtime, runtimeDirectory: PATHS.runtimeDirectory,
    folders, realpath, ...overrides });
  assert.deepEqual(paths(), PATHS);
  assert.equal(machineFolder(folders), `${PF}\\Wingman`);
  // Program Files is the one Windows names, never an environment variable (#945).
  const named = win32.join(machineFolders().programFiles, "Wingman");
  assert.equal(machineFolder({ ProgramW6432: "D:\\Planted", ProgramFiles: "D:\\Planted" }), named);
  assert.equal(machineFolder(process.env), named);
  assert.throws(() => paths({ runtime: "C:\\Users\\me\\AppData\\Local\\edith-electron\\v1\\electron.exe" }), /not under C:\\Program Files\\Wingman/);
  assert.throws(() => paths({ root: "C:\\Users\\me\\Wingman" }), /launcher is not under/);
  assert.throws(() => paths({ runtimeDirectory: `${PF}\\Wingman` }), /runtime folder is not under/, "not the folder itself");
  assert.throws(() => paths({ root: `${PF}\\Wingman\\..\\Other\\app` }), /not under/);
  for (const bad of ["%TEMP%", "&calc", "\"x", "a^b", "a|b", "a<b", "x!y!"]) {
    assert.throws(() => paths({ runtimeDirectory: `${PF}\\Wingman\\electron${bad}` }), /characters the update task cannot run/, bad);
  }
  assert.throws(() => paths({ runtime: `${PF}\\Wingman\\electron\\v1\\node.exe` }), /not electron\.exe/);
  assert.throws(() => paths({ runtime: `${PF}\\Wingman\\app\\electron.exe` }), /not in C:\\Program Files\\Wingman\\electron/);
  assert.throws(() => paths({}, (path) => path.replace(`${PF}\\Wingman\\electron`, "C:\\Users\\me\\planted")), /through a link/);
  assert.throws(() => paths({}, () => { throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }); }), /missing/);
  // Case is Windows': the same folder.
  assert.deepEqual(paths({}, (path) => path.toLowerCase()), PATHS);
});

test("registering the task: a definition in the install folder, removed after; unchanged when it runs the same; an administrator's off stays off", (t) => {
  const definitionFolder = folder(t);
  const tasks = standIn();
  const common = { definitionFolder, run: tasks.run, platform: "win32", env: { SystemRoot: "C:\\Windows" } };
  assert.deepEqual(queryUpdateTask(common), { exists: false, enabled: null, definition: null });
  assert.equal(registerUpdateTask(PATHS, common), "registered");
  const created = tasks.state.created[0];
  assert.equal(dirname(created.file), definitionFolder, "written where only administrators can change it");
  assert.match(win32.basename(created.file), /^\.update-task-[0-9a-f-]{36}\.xml$/);
  assert.deepEqual([...created.bytes.subarray(0, 2)], [0xff, 0xfe], "UTF-16 with its byte-order mark");
  assert.equal(created.bytes.subarray(2).toString("utf16le"), updateTaskXml(PATHS));
  assert.deepEqual(readdirSync(definitionFolder), [], "and removed after");
  const create = tasks.calls.find((call) => call.args[0] === "/create");
  assert.match(create.program, /System32\\schtasks\.exe$/i);
  assert.deepEqual(create.args, ["/create", "/tn", UPDATE_TASK_NAME, "/xml", created.file, "/f"]);

  assert.deepEqual(queryUpdateTask(common), { exists: true, enabled: true, definition: { description: updateTaskXml(PATHS).match(/<Description>([^<]+)</)[1],
    command: windowsSystemTool("cmd.exe"), arguments: updateTaskAction(PATHS).arguments.replaceAll("&", "&amp;") } });
  assert.equal(registerUpdateTask(PATHS, common), "unchanged");
  assert.equal(tasks.state.created.length, 1);
  // A new runtime: registered again for it.
  const newer = { ...PATHS, runtime: `${PF}\\Wingman\\electron\\win32-x64-v45.0.0-0123456789ab\\electron.exe` };
  assert.equal(registerUpdateTask(newer, common), "registered");
  // Turned off by an administrator (schtasks /change /disable): left so, unless one asks for it.
  tasks.state.task = tasks.state.task.replace("<Enabled>true</Enabled>\r\n    <Hidden>", "<Enabled>false</Enabled>\r\n    <Hidden>");
  assert.equal(queryUpdateTask(common).enabled, false);
  assert.equal(registerUpdateTask(PATHS, common), "disabled");
  assert.equal(registerUpdateTask(newer, common), "disabled");
  assert.equal(registerUpdateTask(newer, { ...common, force: true }), "registered");
  assert.equal(queryUpdateTask(common).enabled, true);

  assert.deepEqual(startUpdateTask(common), { started: true, error: null });
  assert.equal(removeUpdateTask(common), true);
  assert.deepEqual(startUpdateTask(common), { started: false, error: "ERROR: The system cannot find the file specified." });
  assert.throws(() => registerUpdateTask(PATHS, { ...common, platform: "linux" }), /only for Windows/);
  assert.deepEqual(queryUpdateTask({ ...common, platform: "linux" }).exists, false);
});

test("a definition Windows refuses is said, and still removed", (t) => {
  const definitionFolder = folder(t);
  const tasks = standIn({ createStatus: 1 });
  assert.throws(() => registerUpdateTask(PATHS, { definitionFolder, run: tasks.run, platform: "win32", env: {} }), /Windows did not register the update task: ERROR: Access is denied\./);
  assert.deepEqual(readdirSync(definitionFolder), []);
});

test("the task's status file is written whole and read field by field", (t) => {
  const root = folder(t);
  mkdirSync(join(root, "versions"));
  assert.equal(readTaskStatus(root), null);
  assert.equal(writeTaskStatus(root, { state: "running", pid: 42, startedAt: "2026-12-12T03:00:00.000Z", step: "Downloading\u0007 the release", percent: 140 }), true);
  const status = readTaskStatus(root);
  assert.deepEqual([status.state, status.pid, status.step, status.percent], ["running", 42, "Downloading  the release", 100]);
  assert.ok(Date.parse(status.updatedAt));
  assert.deepEqual(readdirSync(join(root, "versions")), ["update-task.json"], "no temporary file is left");
  for (const saved of ["not json", JSON.stringify({ state: "hacked", startedAt: "2026-12-12T03:00:00Z" }), JSON.stringify({ state: "done" })]) {
    writeFileSync(taskStatusPath(root), saved);
    assert.equal(readTaskStatus(root), null, saved);
  }
  writeFileSync(taskStatusPath(root), JSON.stringify({ state: "done", startedAt: "2026-12-12T03:00:00Z", result: "pwned", message: "x".repeat(1000), version: 7 }));
  assert.deepEqual([readTaskStatus(root).result, readTaskStatus(root).message.length, readTaskStatus(root).version], [null, 400, null]);
  assert.equal(writeTaskStatus(join(root, "missing"), { state: "running" }), false, "a status that cannot be written is not an error");
});

// --- The inbox ------------------------------------------------------------------

const GRANTS = {
  inbox: ["/inheritance:r", "/grant:r", "*S-1-5-18:(OI)(CI)F", "*S-1-5-32-544:(OI)(CI)F", "*S-1-5-32-545:(RX,WD)", "*S-1-3-0:(OI)(IO)M", "/L", "/Q"],
  parent: ["/inheritance:r", "/grant:r", "*S-1-5-18:(OI)(CI)F", "*S-1-5-32-544:(OI)(CI)F", "*S-1-5-32-545:(OI)(CI)RX", "/L", "/Q"],
  owner: ["/setowner", "*S-1-5-32-544", "/T", "/L", "/Q"],
};

test("the inbox is made where only administrators can change it, then moved into ProgramData whole and recorded", windowsOnly, (t) => {
  const { folders, root, inbox, running, base } = machine(t);
  const tools = standIn();
  const made = ensureUpdateInbox({ root, folders, run: tools.run, platform: "win32" });
  const id = (path) => { const stats = lstatSync(path, { bigint: true }); return `${stats.dev}:${stats.ino}`; };
  assert.deepEqual(made, { status: "created", inbox, running: { folder: running, id: id(running) }, reason: null });
  // Its permissions were set, and its owner made Administrators, in Program Files\Wingman, before it moved.
  const calls = tools.icacls();
  assert.equal(calls.length, 4);
  const building = calls[2][0];
  assert.match(building, /\\PF\\Wingman\\\.inbox-new-[0-9a-f-]{36}$/);
  assert.deepEqual(calls, [[join(building, "inbox"), ...GRANTS.inbox], [join(building, "running"), ...GRANTS.inbox], [building, ...GRANTS.parent],
    [building, ...GRANTS.owner]]);
  assert.deepEqual(readdirSync(join(base, "PF", "Wingman")).sort(), ["app", "electron"], "nothing is left where it was built");
  for (const drop of [inbox, running]) {
    const keepers = readdirSync(drop);
    assert.equal(keepers.length, 1);
    assert.match(keepers[0], /^\.keep-[0-9a-f-]{36}$/, "never empty, so never a junction (#924)");
  }
  const record = JSON.parse(readFileSync(inboxRecordPath(root), "utf8"));
  assert.deepEqual(record, { format: 1, parent: id(dirname(inbox)), inbox: id(inbox), running: id(running) });
  assert.equal(verifiedInbox(root, folders), inbox);
  assert.deepEqual(verifiedRunningFolder(root, folders), { folder: running, id: id(running) });
  // Made once.
  assert.deepEqual(ensureUpdateInbox({ root, folders, run: tools.run, platform: "win32" }), { status: "ready", inbox, running: made.running, reason: null });
  assert.equal(tools.icacls().length, 4);
  assert.deepEqual(ensureUpdateInbox({ root, folders, run: tools.run, platform: "linux" }).status, "unavailable");
});

test("whatever else is at ProgramData\\Wingman is moved aside, never opened, used or removed", windowsOnly, (t) => {
  const { folders, root, inbox, programData, base } = machine(t);
  const tools = standIn();
  // A user made the folder first, with an inbox of their own in it.
  mkdirSync(join(programData, "Wingman", "inbox"), { recursive: true });
  writeFileSync(join(programData, "Wingman", "inbox", "blob-planted"), "mine");
  assert.equal(verifiedInbox(root, folders), null);
  assert.equal(ensureUpdateInbox({ root, folders, run: tools.run, platform: "win32" }).status, "created");
  const aside = readdirSync(programData).filter((name) => name.startsWith("Wingman.replaced-"));
  assert.equal(aside.length, 1);
  assert.deepEqual(readdirSync(join(programData, aside[0], "inbox")), ["blob-planted"], "moved, not changed");
  assert.equal(readdirSync(inbox).filter((name) => !name.startsWith(".keep-")).length, 0);

  // A junction to a folder of an administrator's: the junction moves, not what it points to.
  const victim = join(base, "victim");
  mkdirSync(join(victim, "inbox"), { recursive: true });
  writeFileSync(join(victim, "inbox", "secret.txt"), "admin data");
  rmSync(join(programData, "Wingman"), { recursive: true });
  rmSync(inboxRecordPath(root));
  symlinkSync(victim, join(programData, "Wingman"), "junction");
  assert.equal(ensureUpdateInbox({ root, folders, run: tools.run, platform: "win32" }).status, "created");
  assert.deepEqual(readdirSync(victim), ["inbox"]);
  assert.deepEqual(readdirSync(join(victim, "inbox")), ["secret.txt"]);
  const links = readdirSync(programData).filter((name) => name.startsWith("Wingman.replaced-") && lstatSync(join(programData, name)).isSymbolicLink());
  assert.equal(links.length, 1);
  assert.equal(lstatSync(join(programData, "Wingman")).isSymbolicLink(), false);
  assert.equal(verifiedInbox(root, folders), inbox);
});

test("an inbox other than the recorded one, or reached through a junction, is not used", windowsOnly, (t) => {
  const { folders, root, inbox, base } = machine(t);
  const tools = standIn();
  ensureUpdateInbox({ root, folders, run: tools.run, platform: "win32" });
  assert.equal(verifiedInbox(root, folders), inbox);
  // The same names, another folder.
  renameSync(inbox, `${inbox}-old`);
  mkdirSync(inbox);
  assert.equal(verifiedInbox(root, folders), null);
  // A junction where the inbox was.
  rmSync(inbox, { recursive: true });
  const elsewhere = join(base, "elsewhere");
  mkdirSync(elsewhere);
  symlinkSync(elsewhere, inbox, "junction");
  assert.equal(verifiedInbox(root, folders), null);
  // The real folder back: used again. A junction goes with rmdir: the
  // desktop runtime's Node refuses rmSync on one (EISDIR).
  rmdirSync(inbox);
  renameSync(`${inbox}-old`, inbox);
  assert.equal(verifiedInbox(root, folders), inbox);
  // No record (or an unreadable one): nothing is used.
  writeFileSync(inboxRecordPath(root), "{");
  assert.equal(verifiedInbox(root, folders), null);
});

test("when the inbox's permissions cannot be set, nothing reaches ProgramData", windowsOnly, (t) => {
  const { folders, root, programData, base } = machine(t);
  const tools = standIn({ icaclsStatus: 5 });
  const made = ensureUpdateInbox({ root, folders, run: tools.run, platform: "win32" });
  assert.equal(made.status, "unavailable");
  assert.match(made.reason, /could not make its update inbox/);
  assert.deepEqual(readdirSync(programData), []);
  assert.deepEqual(readdirSync(join(base, "PF", "Wingman")).sort(), ["app", "electron"]);
  assert.equal(existsSync(inboxRecordPath(root)), false);
});

// The grants as icacls makes them, on folders of this user's (the owner
// needs an administrator, so it is left out here; CI runs as one).
test("icacls leaves users listing the inbox and adding files, changing only their own, and reading the folder above", windowsOnly, (t) => {
  const { folders, root, inbox } = machine(t);
  const icacls = windowsSystemTool("icacls.exe");
  const run = (program, args, options) => (args.includes("/setowner") ? { status: 0 } : spawnSync(program, args, options));
  try { checkInboxGrants({ root, folders, inbox, icacls, run }); }
  // Its folders are this user's: give them back their usual access, so they can be removed.
  finally { spawnSync(icacls, [dirname(inbox), "/reset", "/T", "/C", "/Q"]); }
});

function checkInboxGrants({ root, folders, inbox, icacls, run }) {
  assert.equal(ensureUpdateInbox({ root, folders, run, platform: "win32" }).status, "created");
  const sddl = (path) => {
    const saved = join(dirname(root), `acl-${Date.now()}.txt`);
    assert.equal(spawnSync(icacls, [path, "/save", saved, "/Q"]).status, 0);
    const text = readFileSync(saved, "utf16le");
    rmSync(saved);
    return text;
  };
  const inboxAcl = sddl(inbox);
  assert.match(inboxAcl, /D:P/, `nothing inherited: ${inboxAcl}`);
  assert.ok(inboxAcl.includes("(A;OICI;FA;;;SY)") && inboxAcl.includes("(A;OICI;FA;;;BA)"), inboxAcl);
  assert.ok(inboxAcl.includes("(A;;0x1200ab;;;BU)"), `Users list it and add files only: ${inboxAcl}`);
  assert.ok(inboxAcl.includes("(A;OIIO;0x1301bf;;;CO)"), `each changes only what they added: ${inboxAcl}`);
  assert.equal([...inboxAcl.matchAll(/\(A;[^;]*;[^;]*;;;BU\)/g)].length, 1, inboxAcl);
  const parentAcl = sddl(dirname(inbox));
  assert.match(parentAcl, /D:P/);
  assert.ok(parentAcl.includes("(A;OICI;0x1200a9;;;BU)"), `Users only read the folder above: ${parentAcl}`);
  assert.equal([...parentAcl.matchAll(/\(A;[^;]*;[^;]*;;;BU\)/g)].length, 1, parentAcl);
}

// --- The task reading the inbox ---------------------------------------------------

test("the task copies a file from the inbox only when it is a plain file with the signed size and SHA-256", (t) => {
  const inbox = folder(t, "wingman-inbox-"), out = folder(t, "wingman-out-");
  const bytes = Buffer.from("the release's source archive");
  const hash = sha(bytes);
  const destination = join(out, "release.zip.part");
  const want = { sha256: hash, size: bytes.length, destination };
  assert.equal(copyInboxBlob(inbox, want), false, "nothing there");
  writeFileSync(join(inbox, `blob-${hash}-00000000-0000-0000-0000-000000000001`), bytes);
  assert.equal(copyInboxBlob(inbox, want), true);
  assert.deepEqual(readFileSync(destination), bytes);
  rmSync(destination);
  assert.equal(copyInboxBlob(inbox, { ...want, size: bytes.length + 1 }), false, "another size");
  assert.equal(copyInboxBlob(inbox, { ...want, sha256: sha("other") }), false, "another file");
  assert.equal(copyInboxBlob(inbox, { ...want, sha256: "../../x" }), false);
  // Changed after the desktop checked it: same name and size, other bytes.
  writeFileSync(join(inbox, `blob-${hash}-00000000-0000-0000-0000-000000000001`), Buffer.from("the release's source archivX"));
  assert.equal(copyInboxBlob(inbox, want), false);
  assert.equal(existsSync(destination), false, "a copy that does not match is removed");
});

test("the task refuses a hard link, a symbolic link and a folder or junction in the inbox", (t) => {
  const inbox = folder(t, "wingman-inbox-"), out = folder(t, "wingman-out-"), elsewhere = folder(t, "wingman-elsewhere-");
  const bytes = Buffer.from("an administrator's file");
  const hash = sha(bytes);
  const want = { sha256: hash, size: bytes.length, destination: join(out, "x.part") };
  const target = join(elsewhere, "target.zip");
  writeFileSync(target, bytes);
  // A hard link to a file elsewhere (the inbox's own name for it counts as one).
  linkSync(target, join(inbox, `blob-${hash}-hardlink-0001`));
  assert.equal(copyInboxBlob(inbox, want), false);
  rmSync(join(inbox, `blob-${hash}-hardlink-0001`));
  // A folder, and a junction, under a blob's name.
  mkdirSync(join(inbox, `blob-${hash}-folder-00001`));
  symlinkSync(elsewhere, join(inbox, `blob-${hash}-junction-001`), process.platform === "win32" ? "junction" : "dir");
  assert.equal(copyInboxBlob(inbox, want), false);
  // A symbolic link to a file (where this account may make one).
  let linked = false;
  try { symlinkSync(target, join(inbox, `blob-${hash}-symlink-0001`), "file"); linked = true; } catch { /* needs a privilege on Windows */ }
  if (linked) assert.equal(copyInboxBlob(inbox, want), false);
  assert.equal(existsSync(want.destination), false);
  assert.deepEqual(readFileSync(target), bytes, "what a link pointed to is untouched");
});

const keys = generateReleaseKeyPair(), otherKeys = generateReleaseKeyPair();
const publicKeys = [keys.publicKey];
// A format-3 release shaped like the ones published (test/release-envelope.test.js).
const SOURCE_SHA = "9550d8a74ff9907739f47b201bbbbd41a47a3770a5f55ba05b613a1be98f0e1d";
const releaseOf = (channel, releasedAt, signer = keys) => Buffer.from(signedEnvelope({
  format: 3, name: "EDITH", channel, version: "27.1.0", commit: "ebf3893fa462", releasedAt, expires: "2027-06-09T20:51:07.241Z", notes: "",
  files: [["src/main.js", "0ba6b5e617d9a98d629e009a26eea2d213de3ab994ea6a1bde6a7426f1e92504", 5764]],
  source: { file: `source/${SOURCE_SHA}.zip`, size: 2539517, sha256: SOURCE_SHA },
  assets: { tag: "v27.1.0", files: { [`source/${SOURCE_SHA}.zip`]: `source-${SOURCE_SHA}.zip` } } }, signer.privateKey));

test("the task takes signed release information from the inbox only when the server does not answer", async (t) => {
  const inbox = folder(t, "wingman-inbox-");
  const url = "https://agent.ascii.computer/releases/stable.json";
  const older = releaseOf("stable", "2026-12-01T00:00:00Z"), newer = releaseOf("stable", "2026-12-10T00:00:00Z");
  putInboxEnvelope(inbox, "stable", older);
  putInboxEnvelope(inbox, "stable", newer);
  putInboxEnvelope(inbox, "stable", releaseOf("stable", "2026-12-20T00:00:00Z", otherKeys));
  putInboxEnvelope(inbox, "beta", releaseOf("beta", "2026-12-30T00:00:00Z"));
  writeFileSync(join(inbox, "envelope-stable-junk00000.json"), "{}");
  assert.deepEqual(inboxEnvelope(inbox, "stable", { publicKeys }), newer, "the newest one signed by the release key");
  assert.equal(inboxEnvelope(inbox, "beta", { publicKeys: [otherKeys.publicKey] }), null);

  const asked = [];
  let answer = async () => Buffer.from("from the server");
  const network = { download: async (address, options) => { asked.push({ address, options }); return answer(); }, downloadFile: async () => {} };
  const downloads = inboxDownloads(network, inbox, { publicKeys });
  assert.deepEqual(await downloads.download(url, { maxBytes: 9 }), Buffer.from("from the server"), "the server first");
  assert.deepEqual(asked[0].options, { maxBytes: 9, attempts: 1, timeoutMs: 15_000 }, "one quick try while the inbox has one");
  answer = async () => { throw new Error("could not connect"); };
  assert.deepEqual(await downloads.download(url, {}), newer);
  answer = async () => { throw Object.assign(new Error("not found"), { notFound: true }); };
  await assert.rejects(downloads.download(url, {}), /not found/, "a server that says there is none is believed");
  // Anything else, and a channel the inbox has nothing for, only from the server.
  answer = async () => { throw new Error("could not connect"); };
  await assert.rejects(downloads.download("https://agent.ascii.computer/content/channels/stable.json", {}), /could not connect/);
  await assert.rejects(inboxDownloads(network, folder(t, "wingman-empty-"), { publicKeys }).download(url, { maxBytes: 9 }), /could not connect/);
  assert.deepEqual(asked.at(-1).options, { maxBytes: 9 }, "the usual tries without one");
});

test("the task copies a file the signed manifest names from the inbox, and downloads anything else", async (t) => {
  const inbox = folder(t, "wingman-inbox-"), out = folder(t, "wingman-out-");
  const bytes = Buffer.from("dependencies");
  writeFileSync(join(inbox, `blob-${sha(bytes)}-00000000-0000-0000-0000-000000000002`), bytes);
  const fetched = [], progress = [];
  const downloads = inboxDownloads({ download: async () => null, downloadFile: async (url, path) => { fetched.push(url); writeFileSync(path, "net"); } }, inbox);
  await downloads.downloadFile("https://github.com/x/deps.zip", join(out, "deps.zip.part"), { sha256: sha(bytes), maxBytes: bytes.length,
    onProgress: (value) => progress.push(value) });
  assert.deepEqual(readFileSync(join(out, "deps.zip.part")), bytes);
  assert.deepEqual([fetched, progress], [[], [{ received: bytes.length }]]);
  await downloads.downloadFile("https://github.com/x/source.zip", join(out, "source.zip.part"), { sha256: sha("other"), maxBytes: 5 });
  assert.deepEqual(fetched, ["https://github.com/x/source.zip"]);
});

test("the inbox stays under its cap, and the task empties it of what was there before its run", (t) => {
  const inbox = folder(t, "wingman-inbox-");
  const at = (seconds) => new Date(Date.UTC(2026, 11, 12, 0, 0, seconds));
  const put = (name, size, seconds) => { writeFileSync(join(inbox, name), Buffer.alloc(size)); utimesSync(join(inbox, name), at(seconds), at(seconds)); };
  put(".keep-00000000-0000-0000-0000-000000000000", 10, 0);
  put("blob-a", 40, 1);
  put("blob-b", 40, 2);
  put("blob-c", 40, 3);
  cleanInbox(inbox, { cap: 90 });
  assert.deepEqual(readdirSync(inbox).sort(), [".keep-00000000-0000-0000-0000-000000000000", "blob-b", "blob-c"], "the oldest go first; the keeper stays");
  cleanInbox(inbox, { before: at(3).getTime() });
  assert.deepEqual(readdirSync(inbox).sort(), [".keep-00000000-0000-0000-0000-000000000000", "blob-c"]);
  assert.equal(INBOX_CAP_BYTES, 2_000_000_000);
});

test("the desktop puts a file in the inbox only once it matches the signed manifest, and within the cap", async (t) => {
  const inbox = folder(t, "wingman-inbox-");
  const bytes = Buffer.from("source archive");
  const file = { url: "https://github.com/x/source.zip", size: bytes.length, sha256: sha(bytes) };
  const fake = (content) => ({ downloadFile: async (url, path) => writeFileSync(path, content) });
  const name = await putInboxBlob(inbox, file, fake(bytes));
  assert.match(name, new RegExp(`^blob-${file.sha256}-[0-9a-f-]{36}$`));
  assert.deepEqual(readFileSync(join(inbox, name)), bytes);
  await assert.rejects(putInboxBlob(inbox, file, fake(Buffer.from("source archivX"))), /did not match its signed checksum/);
  assert.deepEqual(readdirSync(inbox), [name], "a file that does not match is not left");
  await assert.rejects(putInboxBlob(inbox, file, { ...fake(bytes), cap: bytes.length + 5 }), /inbox is full/);
  await assert.rejects(putInboxBlob(inbox, { ...file, sha256: "x" }, fake(bytes)), /valid size and SHA-256/);
  const envelope = putInboxEnvelope(inbox, "beta", Buffer.from("{}"));
  assert.match(envelope, /^envelope-beta-[0-9a-f-]{36}\.json$/);
  assert.throws(() => putInboxEnvelope(inbox, "nightly", Buffer.from("{}")), /Not a release envelope/);
  removeOwnInboxFiles(inbox, [envelope]);
  assert.deepEqual(readdirSync(inbox), [name]);
  removeOwnInboxFiles(inbox);
  assert.deepEqual(readdirSync(inbox), []);
});

// --- The update as the task runs it ------------------------------------------------

test("the update as the task runs it: only under Program Files, with the inbox, its progress and result in the status file", windowsOnly, async (t) => {
  const { folders, root, runtime, runtimeDirectory, env, inbox } = machine(t);
  const tools = standIn();
  ensureUpdateInbox({ root, folders, run: tools.run, platform: "win32" });
  const bytes = Buffer.from("the release");
  writeFileSync(join(inbox, `blob-${sha(bytes)}-00000000-0000-0000-0000-000000000003`), bytes);
  const taskEnv = { ...env, WINGMAN_UPDATE_TASK: "1" };
  const lines = [], seen = [];
  const install = async (options) => {
    seen.push({ ...options, status: readTaskStatus(root) });
    options.report.start("Downloading the release");
    seen.push({ status: readTaskStatus(root) });
    await options.downloads.downloadFile("https://github.com/x/source.zip", join(root, "versions", "source.zip.part"), { sha256: sha(bytes), maxBytes: bytes.length });
    return { status: "updated", version: "27.1.5", from: "27.1.0", channel: "stable" };
  };
  const later = () => Date.now() + 10_000;
  // The detection value (#950), written once the status says how it went.
  const detections = [];
  const detect = (where, options) => { detections.push({ where, state: readTaskStatus(root).state, platform: options.platform }); return "27.1.5"; };
  const code = await runUpdate(["--runtime-dir", runtimeDirectory], { root, write: (line) => lines.push(line), install, platform: "win32", run: tools.run,
    env: taskEnv, folders, execPath: runtime, now: later, detect });
  assert.equal(code, 0);
  assert.deepEqual(detections, [{ where: root, state: "done", platform: "win32" }]);
  assert.ok(lines.includes("Detection value: 27.1.5"), lines.join("\n"));
  assert.equal(seen[0].status.state, "running");
  assert.equal(seen[0].channel, null, "the copy keeps its channel");
  assert.equal(seen[0].runtimeDirectory, runtimeDirectory);
  assert.equal(seen[0].retainRollback, true, "the task keeps an extra fallback without reading user profiles");
  assert.deepEqual([seen[1].status.state, seen[1].status.step], ["running", "Downloading the release"], "each step, for the desktop to show");
  assert.deepEqual(readFileSync(join(root, "versions", "source.zip.part")), bytes, "taken from the inbox");
  const done = readTaskStatus(root);
  assert.deepEqual([done.state, done.result, done.version], ["done", "updated", "27.1.5"]);
  assert.ok(done.finishedAt);
  assert.deepEqual(readdirSync(inbox).filter((name) => !name.startsWith(".keep-")), [], "emptied after the update");
  assert.ok(lines.includes("Updated Wingman 27.1 to 27.1.5  stable channel"), lines.join("\n"));
  // The task is registered for the runtime it ran on.
  assert.match(tools.state.task, new RegExp(runtime.replaceAll("\\", "\\\\")));

  // A failed update: said in the status file, and the exit code says so.
  await assert.rejects(runUpdate(["--runtime-dir", runtimeDirectory], { root, write: () => {}, platform: "win32", run: tools.run, env: taskEnv, folders, execPath: runtime,
    install: async () => { throw new Error("The release is not signed"); }, detect }), /not signed/);
  assert.deepEqual([readTaskStatus(root).state, readTaskStatus(root).message], ["failed", "The release is not signed"]);
  assert.equal(detections.length, 1, "not after a failed run");
  // Up to date.
  assert.equal(await runUpdate(["--runtime-dir", runtimeDirectory], { root, write: () => {}, platform: "win32", run: tools.run, env: taskEnv, folders, execPath: runtime,
    install: async () => ({ status: "up-to-date", version: "27.1.5", channel: "stable" }), detect }), UP_TO_DATE);
  assert.equal(readTaskStatus(root).result, "up-to-date");
  assert.equal(detections.length, 2, "and after one that found the copy up to date, as the other writers do");
});

test("the task refuses to run a copy, or a runtime, outside Program Files\\Wingman", windowsOnly, async (t) => {
  const { folders, root, runtime, runtimeDirectory, env } = machine(t);
  const elsewhere = folder(t, "wingman-user-");
  mkdirSync(join(elsewhere, "src"));
  writeFileSync(join(elsewhere, "src", "main.js"), "");
  const installs = [];
  const install = async () => { installs.push(true); return { status: "updated", version: "1", channel: "stable" }; };
  const taskEnv = { ...env, WINGMAN_UPDATE_TASK: "1" };
  await assert.rejects(runUpdate(["--runtime-dir", runtimeDirectory], { root: elsewhere, write: () => {}, install, platform: "win32", run: standIn().run, env: taskEnv, folders, execPath: runtime }),
    /launcher is not under/);
  await assert.rejects(runUpdate(["--runtime-dir", runtimeDirectory], { root, write: () => {}, install, platform: "win32", run: standIn().run, env: taskEnv, folders,
    execPath: join(elsewhere, "electron.exe") }), /desktop runtime is not under/);
  assert.deepEqual(installs, []);
  assert.equal(readTaskStatus(root), null, "nothing written");
});

test("an update an administrator approves turns the task on; update-task on, off and status", windowsOnly, async (t) => {
  const { folders, root, runtime, runtimeDirectory, env, inbox } = machine(t);
  const tools = standIn();
  const lines = [];
  const install = async () => ({ status: "updated", version: "27.1.5", from: "27.1.0", channel: "stable" });
  assert.equal(await runUpdate(["--runtime-dir", runtimeDirectory], { root, write: (line) => lines.push(line), install, platform: "win32", run: tools.run, env, folders, execPath: runtime }), 0);
  assert.ok(lines.includes("Automatic updates are on: Windows installs new releases without asking an administrator."), lines.join("\n"));
  assert.ok(tools.state.task, "registered");
  assert.equal(verifiedInbox(root, folders), inbox);
  // Turned off by an administrator: an update does not turn it on again.
  tools.state.task = tools.state.task.replace("<Enabled>true</Enabled>\r\n    <Hidden>", "<Enabled>false</Enabled>\r\n    <Hidden>");
  lines.length = 0;
  await runUpdate(["--runtime-dir", runtimeDirectory], { root, write: (line) => lines.push(line), install, platform: "win32", run: tools.run, env, folders, execPath: runtime });
  assert.ok(lines.includes("Automatic updates stay off: an administrator turned the Wingman Update task off."), lines.join("\n"));
  // update-task on: an administrator asks for it.
  lines.length = 0;
  const cli = (args) => runUpdateTask(args, { root, write: (line) => lines.push(line), env, folders, platform: "win32", run: tools.run, execPath: runtime });
  assert.equal(await cli(["on", "--runtime-dir", runtimeDirectory]), 0);
  assert.match(lines.join("\n"), /^Automatic updates are on: Windows installs/);
  assert.equal(queryUpdateTask({ run: tools.run, platform: "win32", env }).enabled, true);
  assert.equal(await cli(["on"]), 2, "--runtime-dir is needed");
  assert.equal(await cli(["on", "--runtime-dir", folder(t, "wingman-rt-")]), 1, "only for a copy under Program Files");
  lines.length = 0;
  assert.equal(await cli(["status"]), 0);
  const status = JSON.parse(lines.join("\n"));
  assert.deepEqual([status.task.exists, status.task.enabled, status.inbox], [true, true, inbox]);
  assert.equal(await cli(["off"]), 0);
  assert.equal(tools.state.task, null);
  assert.equal(await cli(["restart"]), 2);
});
