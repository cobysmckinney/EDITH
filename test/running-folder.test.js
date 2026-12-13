// Where a copy under Program Files keeps its running-copy records (#953):
// versions\running becomes a file an administrator wrote (the running
// pointer) naming ProgramData\Wingman\running, which the update inbox's
// protections cover. Program Files and ProgramData are folders of this
// test's own; icacls is a stand-in, apart from the tests of the permissions
// it leaves, which run it on folders of this user's.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, win32 } from "node:path";
import { lockOldRecords, lockRunningFolder, moveRunningRecords, OLD_RUNNING_PREFIX, runningPointerText, underProgramFiles } from "../src/update/running-folder.js";
import { inboxRecordPath, verifiedRunningFolder } from "../src/update/update-inbox.js";
import { folderId, homeTag, readRunningPointer, recordedCommits, registerRunningVersion, runningCommits, runningDir } from "../src/update/versions.js";
import { windowsSystemTool } from "../src/windows-system.js";

const windowsOnly = { skip: process.platform !== "win32" && "Windows paths, junctions and icacls" };
const LINK = process.platform === "win32" ? "junction" : "dir";

function folder(t, prefix = "wingman-running-") {
  const path = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  return path;
}

// icacls as the code calls it: every call recorded, each answered with status.
const icaclsStandIn = (status = 0) => {
  const calls = [];
  return { calls, run: (program, args) => { calls.push({ program, args }); return { status, stdout: "", stderr: status ? "Access is denied." : "" }; } };
};

// An install folder and a folder of records with the pointer naming it.
function pointed(t) {
  const base = folder(t);
  const root = join(base, "app"), shared = join(base, "running");
  mkdirSync(join(root, "versions"), { recursive: true });
  mkdirSync(shared);
  writeFileSync(runningDir(root), runningPointerText({ folder: shared, id: folderId(shared) }));
  return { base, root, shared };
}

// --- The pointer, as every process reads it -------------------------------------

test("a process records the release it runs in the folder the running pointer names, with its install folder", (t) => {
  const { root, shared } = pointed(t);
  assert.deepEqual(readRunningPointer(root), { folder: shared, id: folderId(shared) });
  registerRunningVersion(root, "abcdef123456", 4242);
  assert.deepEqual(JSON.parse(readFileSync(join(shared, "4242.json"), "utf8")), { pid: 4242, commit: "abcdef123456", install: resolve(root), home: homeTag() });
  assert.equal(lstatSync(runningDir(root)).isFile(), true, "the pointer stays a file");
  // Another install's records in the same folder are not this one's.
  writeFileSync(join(shared, "5151.json"), JSON.stringify({ pid: 5151, commit: "0123456789ab", install: join(dirname(root), "other") }));
  const isAlive = (pid) => pid === 4242 || pid === 5151;
  assert.deepEqual([...runningCommits(root, { isAlive })], ["abcdef123456"]);
  assert.deepEqual([...recordedCommits(shared, { isAlive })].sort(), ["0123456789ab", "abcdef123456"]);
  // A record of a process that has exited is removed.
  assert.deepEqual([...runningCommits(root, { isAlive: (pid) => pid === 5151 })], []);
  assert.equal(existsSync(join(shared, "4242.json")), false);
});

test("a pointer that names no folder, another folder, or a folder that is not there keeps no records, and makes no folder", (t) => {
  const { base, root, shared } = pointed(t);
  // The folder it names was replaced: its file ID is not the recorded one.
  // The replacement is made while the first still exists, so it cannot reuse
  // the first one's file ID (Linux reuses a removed folder's inode at once).
  const replacement = join(base, "replacement");
  mkdirSync(replacement);
  rmSync(shared, { recursive: true });
  registerRunningVersion(root, "abcdef123456", 4242);
  assert.equal(existsSync(shared), false, "never made by a process that records");
  renameSync(replacement, shared);
  registerRunningVersion(root, "abcdef123456", 4242);
  assert.deepEqual(readdirSync(shared), [], "another folder under that name");
  assert.deepEqual([...runningCommits(root, { isAlive: () => true })], []);
  // A link where it was.
  rmSync(shared, { recursive: true });
  const elsewhere = join(base, "elsewhere");
  mkdirSync(elsewhere);
  symlinkSync(elsewhere, shared, LINK);
  writeFileSync(runningDir(root), runningPointerText({ folder: shared, id: folderId(elsewhere) }));
  registerRunningVersion(root, "abcdef123456", 4242);
  assert.deepEqual(readdirSync(elsewhere), []);
  // A pointer that names none (a copy under Program Files outside Program Files\Wingman), and one of a format this release does not know.
  for (const text of [runningPointerText(null), JSON.stringify({ format: 2, folder: elsewhere, id: folderId(elsewhere) })]) {
    writeFileSync(runningDir(root), text);
    assert.deepEqual(readRunningPointer(root), { folder: null, id: null });
    registerRunningVersion(root, "abcdef123456", 4242);
    assert.deepEqual([...runningCommits(root, { isAlive: () => true })], []);
  }
  assert.deepEqual(readdirSync(elsewhere), []);
  assert.equal(lstatSync(runningDir(root)).isFile(), true);
});

// What Wingman 6.4 does at versions\running (its launcher, a copy the boot
// guard falls back to, and its elevated update): it cannot make the folder
// where the pointer is, so it records nothing, and it reads no records.
test("with the pointer there, 6.4's way of recording and reading finds no folder, and changes nothing", (t) => {
  const { root } = pointed(t);
  const before = readFileSync(runningDir(root), "utf8");
  assert.throws(() => mkdirSync(runningDir(root), { recursive: true }), { code: "EEXIST" });
  assert.throws(() => writeFileSync(join(runningDir(root), "4242.json"), "{}"), (error) => ["ENOENT", "ENOTDIR"].includes(error.code));
  assert.throws(() => readdirSync(runningDir(root)), { code: "ENOTDIR" });
  assert.equal(readFileSync(runningDir(root), "utf8"), before);
});

// --- Putting the pointer in place (as an administrator) ----------------------------

test("the folder of records is replaced by the pointer: live records move to the shared folder, the rest goes, links are never followed", (t) => {
  const base = folder(t);
  const root = join(base, "app"), shared = join(base, "running");
  mkdirSync(shared);
  const running = runningDir(root);
  mkdirSync(running, { recursive: true });
  // An administrator's folder, linked from inside the old folder of records.
  const victim = join(base, "admin-only");
  mkdirSync(victim);
  writeFileSync(join(victim, "keep.txt"), "admin data");
  symlinkSync(victim, join(running, "planted"), LINK);
  writeFileSync(join(running, "100.json"), JSON.stringify({ pid: 100, commit: "abcdef123456" }));
  writeFileSync(join(running, "200.json"), JSON.stringify({ pid: 200, commit: "0123456789ab" }));
  writeFileSync(join(running, "300.json"), JSON.stringify({ pid: 999, commit: "0123456789ab" }));
  writeFileSync(join(running, "program.exe"), "MZ");
  writeFileSync(join(running, ".keep-earlier"), "");
  // A folder an earlier run renamed aside and could not remove.
  mkdirSync(join(root, "versions", `${OLD_RUNNING_PREFIX}earlier`));
  const target = { folder: shared, id: folderId(shared) };
  // icacls (which takes the old folders out of users' reach first) is a stand-in.
  const tools = icaclsStandIn();
  const result = lockRunningFolder(root, target, { isAlive: (pid) => pid === 100, run: tools.run });
  assert.deepEqual(result, { status: "replaced", copied: 1 });
  assert.equal(lstatSync(running).isFile(), true);
  assert.equal(readFileSync(running, "utf8"), runningPointerText(target));
  assert.deepEqual(readdirSync(shared), ["100.json"], "only a live process's record, under its own name");
  assert.deepEqual(JSON.parse(readFileSync(join(shared, "100.json"), "utf8")), { pid: 100, commit: "abcdef123456", install: resolve(root) });
  assert.deepEqual(readdirSync(join(root, "versions")), ["running"], "nothing left aside");
  assert.deepEqual(readdirSync(victim), ["keep.txt"], "what a link pointed to is left as it was");
  // Again: nothing to do.
  const calls = tools.calls.length;
  assert.deepEqual(lockRunningFolder(root, target, { run: tools.run }), { status: "ready", copied: 0 });
  // Another pointer (a folder made again): written over.
  assert.deepEqual(lockRunningFolder(root, null, { run: tools.run }), { status: "ready", copied: 0 });
  assert.equal(tools.calls.length, calls, "no folder of records left to lock");
  assert.deepEqual(readRunningPointer(root), { folder: null, id: null });
});

test("a link or junction at versions\\running is removed, never what it points to", (t) => {
  const base = folder(t);
  const root = join(base, "app"), shared = join(base, "running");
  mkdirSync(join(root, "versions"), { recursive: true });
  mkdirSync(shared);
  const victim = join(base, "admin-only");
  mkdirSync(victim);
  writeFileSync(join(victim, "100.json"), JSON.stringify({ pid: 100, commit: "abcdef123456" }));
  symlinkSync(victim, runningDir(root), LINK);
  const tools = icaclsStandIn();
  assert.deepEqual(lockRunningFolder(root, { folder: shared, id: folderId(shared) }, { isAlive: () => true, run: tools.run }), { status: "replaced", copied: 0 });
  assert.deepEqual(tools.calls, [], "a link is removed as it is: nothing to lock");
  assert.deepEqual(readdirSync(victim), ["100.json"]);
  assert.deepEqual(readdirSync(shared), [], "nothing is read through a link");
  assert.equal(lstatSync(runningDir(root)).isFile(), true);
});

// --- Where it applies ---------------------------------------------------------------

// Program Files\Wingman with its app and versions, and ProgramData, in a
// folder of this test's.
function machine(t) {
  const base = folder(t);
  const folders = { programFiles: join(base, "PF"), programData: join(base, "PD") };
  const root = join(folders.programFiles, "Wingman", "app");
  mkdirSync(join(root, "versions"), { recursive: true });
  mkdirSync(folders.programData);
  return { base, root, folders, shared: join(folders.programData, "Wingman", "running") };
}

test("a copy in Program Files\\Wingman keeps its records in ProgramData\\Wingman\\running", windowsOnly, (t) => {
  const { root, folders, shared } = machine(t);
  mkdirSync(runningDir(root));
  writeFileSync(join(runningDir(root), `${process.pid}.json`), JSON.stringify({ pid: process.pid, commit: "abcdef123456" }));
  const tools = icaclsStandIn();
  const result = moveRunningRecords({ root, folders, run: tools.run, platform: "win32" });
  assert.deepEqual(result, { status: "replaced", folder: shared, reason: null });
  assert.ok(tools.calls.every((call) => call.program === windowsSystemTool("icacls.exe")));
  const made = verifiedRunningFolder(root, folders);
  assert.deepEqual(made, { folder: shared, id: folderId(shared) });
  assert.deepEqual(readRunningPointer(root), made);
  assert.deepEqual(JSON.parse(readFileSync(inboxRecordPath(root), "utf8")).running, made.id);
  assert.ok(readdirSync(shared).includes(`${process.pid}.json`), "the live record moved");
  assert.deepEqual([...runningCommits(root)], ["abcdef123456"]);
  // Run again (the next update): the same folder, nothing changed.
  assert.deepEqual(moveRunningRecords({ root, folders, run: tools.run, platform: "win32" }), { status: "ready", folder: shared, reason: null });
  assert.deepEqual(verifiedRunningFolder(root, folders), made);
});

test("an inbox made before #953 gets its running folder beside it", windowsOnly, (t) => {
  const { root, folders, shared } = machine(t);
  const tools = icaclsStandIn();
  assert.equal(moveRunningRecords({ root, folders, run: tools.run, platform: "win32" }).status, "ready", "nothing was at versions\\running");
  // The record as 27.1 betas before #953 wrote it: no running folder.
  const record = JSON.parse(readFileSync(inboxRecordPath(root), "utf8"));
  delete record.running;
  writeFileSync(inboxRecordPath(root), JSON.stringify(record));
  rmSync(shared, { recursive: true });
  const calls = tools.calls.length;
  const result = moveRunningRecords({ root, folders, run: tools.run, platform: "win32" });
  assert.deepEqual(result, { status: "ready", folder: shared, reason: null });
  assert.equal(tools.calls.length - calls, 2, "its permissions and its owner");
  assert.match(tools.calls.at(-2).args[0], /\\PD\\Wingman\\\.running-new-[0-9a-f-]{36}$/, "built under its own name in the folder only administrators change");
  assert.deepEqual(readRunningPointer(root), verifiedRunningFolder(root, folders));
  assert.deepEqual(readdirSync(dirname(shared)).sort(), ["inbox", "running"]);
});

test("when the shared folder cannot be made, users still get no folder in the install: the pointer names none", windowsOnly, (t) => {
  const { root, folders } = machine(t);
  mkdirSync(runningDir(root));
  const result = moveRunningRecords({ root, folders, run: icaclsStandIn(5).run, platform: "win32" });
  assert.equal(result.status, "replaced");
  assert.equal(result.folder, null);
  assert.match(result.reason, /could not make its update inbox/);
  assert.deepEqual(readRunningPointer(root), { folder: null, id: null });
});

test("another copy under Program Files keeps no records; a copy elsewhere keeps #924's folder; other systems, nothing", windowsOnly, (t) => {
  const { folders } = machine(t);
  const other = join(folders.programFiles, "Other", "app");
  mkdirSync(runningDir(other), { recursive: true });
  const tools = icaclsStandIn();
  assert.deepEqual(moveRunningRecords({ root: other, folders, run: tools.run, platform: "win32" }), { status: "replaced", folder: null, reason: null });
  assert.deepEqual(readRunningPointer(other), { folder: null, id: null });
  assert.ok(tools.calls.every((call) => win32.basename(call.args[0]).startsWith(OLD_RUNNING_PREFIX)),
    "no inbox for a copy outside Program Files\\Wingman: icacls only locks the old folder of records");
  tools.calls.length = 0;
  const x86 = join(`${folders.programFiles} (x86)`, "Wingman", "app");
  assert.equal(underProgramFiles(x86, folders), true);
  const elsewhere = join(dirname(folders.programFiles), "Users", "app");
  mkdirSync(join(elsewhere, "versions"), { recursive: true });
  assert.equal(underProgramFiles(elsewhere, folders), false);
  assert.deepEqual(moveRunningRecords({ root: elsewhere, folders, run: tools.run, platform: "win32" }), { status: "in-install", folder: runningDir(elsewhere), reason: null });
  assert.equal(lstatSync(runningDir(elsewhere)).isDirectory(), true);
  assert.deepEqual(moveRunningRecords({ root: elsewhere, folders, run: tools.run, platform: "linux" }), { status: "skipped", folder: null, reason: null });
});

// --- No user may write under Program Files\Wingman (#953) -----------------------

// The access-control entries of every file and folder under path, as icacls
// saves them (SDDL).
function savedAcls(path, saveIn) {
  const saved = join(saveIn, `acl-${Date.now()}.txt`);
  const result = spawnSync(windowsSystemTool("icacls.exe"), [path, "/save", saved, "/T", "/Q"], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const lines = readFileSync(saved, "utf16le").replace(/^﻿/, "").split(/\r?\n/);
  rmSync(saved);
  const entries = [];
  for (let index = 0; index + 1 < lines.length; index += 2) entries.push({ name: lines[index], sddl: lines[index + 1] });
  return entries;
}

// File rights in SDDL: a number, or two-letter names.
const RIGHTS = { GA: 0x10000000, GX: 0x20000000, GW: 0x40000000, GR: 0x80000000, FA: 0x1f01ff, FR: 0x120089, FW: 0x120116, FX: 0x1200a0,
  SD: 0x10000, RC: 0x20000, WD: 0x40000, WO: 0x80000, CC: 0x1, DC: 0x2, LC: 0x4, SW: 0x8, RP: 0x10, WP: 0x20, DT: 0x40, LO: 0x80, CR: 0x100 };
const rightsOf = (text) => (/^0x/i.test(text) ? Number(text) : (text.match(/../g) ?? []).reduce((mask, code) => mask | (RIGHTS[code] ?? 0), 0));
// Write data or add a file (0x2), append or add a folder (0x4), and the generic rights that include them.
const WRITES = 0x2 | 0x4 | RIGHTS.GW | RIGHTS.GA;
// Every user, every signed-in user, interactive users, Users, by SDDL name or SID.
const STANDARD_USERS = new Set(["WD", "AU", "IU", "BU", "S-1-1-0", "S-1-5-11", "S-1-5-4", "S-1-5-32-545"]);

function userWrites(entries, creator) {
  const found = [];
  for (const { name, sddl } of entries) {
    for (const [ace] of sddl.matchAll(/\((?:A|OA);[^)]*\)/g)) {
      const fields = ace.slice(1, -1).split(";");
      const trustee = fields.at(-1);
      if (!STANDARD_USERS.has(trustee) || creator.has(trustee)) continue;
      if (rightsOf(fields[2]) & WRITES) found.push(`${name}: ${ace}`);
    }
  }
  return found;
}

// The account that made a folder may get full control as its creator. Only
// an administrator runs these steps (on CI the built-in Administrator, "LA").
function creatorTrustees() {
  const user = (spawnSync(windowsSystemTool("whoami.exe"), ["/user", "/fo", "csv", "/nh"], { encoding: "utf8" }).stdout.match(/"(S-1-[0-9-]+)"/) ?? [])[1];
  return new Set([user, ...(user?.endsWith("-500") ? ["LA"] : [])].filter(Boolean));
}

test("after an update, no entry under Program Files\\Wingman lets users write, append or add files; the records are in ProgramData", windowsOnly, (t) => {
  const { base, root, folders, shared } = machine(t);
  const icacls = windowsSystemTool("icacls.exe");
  // Its folders are this user's: their usual permissions back before they are removed.
  try { checkNoUserWrites({ base, root, folders, shared, icacls }); }
  finally { spawnSync(icacls, [base, "/reset", "/T", "/C", "/Q"]); }
});

function checkNoUserWrites({ base, root, folders, shared, icacls }) {
  // As 6.4 and 27.1 before #953 left it: every user may add (or, before #924, change) files.
  const running = runningDir(root);
  mkdirSync(running);
  writeFileSync(join(running, `${process.pid}.json`), JSON.stringify({ pid: process.pid, commit: "abcdef123456" }));
  assert.equal(spawnSync(icacls, [running, "/grant", "*S-1-5-32-545:(OI)(CI)M"]).status, 0);
  const creator = creatorTrustees();
  assert.notDeepEqual(userWrites(savedAcls(dirname(root), base), creator), [], "the test sees the grant it is about");
  // The real icacls, but the owner is left alone (setting it needs an
  // administrator; CI runs as one), and the old folder of records is not
  // locked (its own test below): limited to administrators, this test,
  // which is not one here, could no longer remove it.
  const run = (program, args, options) => (args.includes("/setowner") || win32.basename(args[0]).startsWith(OLD_RUNNING_PREFIX) ? { status: 0 } : spawnSync(program, args, options));
  assert.equal(moveRunningRecords({ root, folders, run, platform: "win32" }).status, "replaced");
  assert.deepEqual(userWrites(savedAcls(dirname(root), base), creator), []);
  assert.equal(lstatSync(running).isFile(), true);
  assert.ok(readdirSync(shared).includes(`${process.pid}.json`));
  // In ProgramData users add files to running\ (and change only their own), nothing more.
  const sharedAcl = savedAcls(shared, base).find((entry) => win32.basename(entry.name) === "running").sddl;
  assert.ok(sharedAcl.includes("(A;;0x1200ab;;;BU)") && sharedAcl.includes("(A;OIIO;0x1301bf;;;CO)"), sharedAcl);
  assert.equal([...sharedAcl.matchAll(/\(A;[^;]*;[^;]*;;;BU\)/g)].length, 1, sharedAcl);
}

// --- Old folders of records are locked before they are walked (#974) -------------

// Users could add to versions\running, so while an administrator walks an old
// folder of records a user could swap a folder in it for a junction. Each
// folder is first given to Administrators and limited to them, top down,
// before it is read; a link in it is never entered.
test("an old folder of records is locked, top down, before it is read or removed; a link in it is never entered", (t) => {
  const base = folder(t);
  const root = join(base, "app"), shared = join(base, "running");
  mkdirSync(shared);
  const running = runningDir(root);
  mkdirSync(join(running, "sub", "deeper"), { recursive: true });
  const victim = join(base, "admin-only");
  mkdirSync(join(victim, "inside"), { recursive: true });
  writeFileSync(join(victim, "keep.txt"), "admin data");
  symlinkSync(victim, join(running, "planted"), LINK);
  symlinkSync(victim, join(running, "sub", "planted"), LINK);
  writeFileSync(join(running, "100.json"), JSON.stringify({ pid: 100, commit: "abcdef123456" }));
  writeFileSync(join(running, "sub", "program.exe"), "MZ");
  const calls = [];
  const run = (program, args) => {
    assert.equal(program, windowsSystemTool("icacls.exe"));
    // Each folder is locked while it is still there, before any record is copied out of it.
    calls.push({ folder: args[0], action: args[1], there: existsSync(args[0]), copied: readdirSync(shared).length });
    assert.deepEqual(args.slice(-2), ["/L", "/Q"], "the folder itself, never what a link would point to");
    assert.ok(!args.includes("/T"), "never icacls' own walk, which goes through junctions");
    return { status: 0 };
  };
  const target = { folder: shared, id: folderId(shared) };
  assert.deepEqual(lockRunningFolder(root, target, { isAlive: (pid) => pid === 100, run, platform: "win32" }), { status: "replaced", copied: 1 });
  const aside = calls[0].folder;
  assert.match(win32.basename(aside), new RegExp(`^${OLD_RUNNING_PREFIX.replace(".", "\\.")}[0-9a-f-]{36}$`));
  const order = [aside, join(aside, "sub"), join(aside, "sub", "deeper")];
  assert.deepEqual(calls.map((call) => [call.folder, call.action]), order.flatMap((path) => [[path, "/setowner"], [path, "/reset"], [path, "/inheritance:r"]]));
  assert.ok(calls.every((call) => call.there && call.copied === 0), "locked before the records were read");
  assert.deepEqual(readdirSync(shared), ["100.json"], "the live record, read once the folder was locked");
  assert.deepEqual(readdirSync(join(root, "versions")), ["running"], "then removed");
  assert.deepEqual(readdirSync(victim).sort(), ["inside", "keep.txt"], "what the links pointed to is left as it was");
});

test("an old folder of records that cannot be locked is left renamed aside, not walked, and tried again by the next run", (t) => {
  const base = folder(t);
  const root = join(base, "app"), shared = join(base, "running");
  mkdirSync(shared);
  const running = runningDir(root);
  mkdirSync(join(running, "sub"), { recursive: true });
  const victim = join(base, "admin-only");
  mkdirSync(victim);
  writeFileSync(join(victim, "keep.txt"), "admin data");
  symlinkSync(victim, join(running, "sub", "planted"), LINK);
  writeFileSync(join(running, "100.json"), JSON.stringify({ pid: 100, commit: "abcdef123456" }));
  const refused = icaclsStandIn(5);
  const target = { folder: shared, id: folderId(shared) };
  assert.deepEqual(lockRunningFolder(root, target, { isAlive: (pid) => pid === 100, run: refused.run, platform: "win32" }), { status: "replaced", copied: 1 });
  assert.equal(readFileSync(running, "utf8"), runningPointerText(target), "the pointer is in place all the same");
  const left = readdirSync(join(root, "versions")).filter((name) => name.startsWith(OLD_RUNNING_PREFIX));
  assert.equal(left.length, 1, "left, renamed aside");
  assert.deepEqual(readdirSync(join(root, "versions", left[0])).sort(), ["100.json", "sub"], "nothing in it was removed");
  assert.deepEqual(readdirSync(join(root, "versions", left[0], "sub")), ["planted"]);
  assert.equal(refused.calls.length, 1, "it stops at the first refusal");
  assert.equal(lockOldRecords(join(root, "versions", left[0]), { run: refused.run, platform: "win32" }), false);
  // The next run, whose icacls works: locked, then removed.
  const tools = icaclsStandIn();
  assert.deepEqual(lockRunningFolder(root, target, { run: tools.run, platform: "win32" }), { status: "ready", copied: 0 });
  assert.deepEqual(readdirSync(join(root, "versions")), ["running"]);
  assert.deepEqual(tools.calls.map((call) => [win32.basename(call.args[0]), call.args[1]]),
    [[left[0], "/setowner"], [left[0], "/reset"], [left[0], "/inheritance:r"], ["sub", "/setowner"], ["sub", "/reset"], ["sub", "/inheritance:r"]]);
  assert.deepEqual(readdirSync(victim), ["keep.txt"]);
  // Only Windows has such folders.
  assert.equal(lockOldRecords(join(base, "nowhere"), { run: refused.run, platform: "linux" }), true);
});

// The real icacls on folders of this user's: every folder ends up with no
// grant of 6.4's for users, protected, for Administrators and SYSTEM only
// (and, since this test is not an administrator, its own account, which it
// adds so it can go on reading). The owner is left alone: setting it needs an
// administrator. What a junction in it points to keeps its permissions.
test("locking an old folder of records leaves every folder in it to administrators, and what a junction points to as it was", windowsOnly, (t) => {
  const base = folder(t);
  t.after(() => spawnSync(windowsSystemTool("icacls.exe"), [base, "/reset", "/T", "/C", "/Q"]));
  const old = join(base, `${OLD_RUNNING_PREFIX}00000000-0000-0000-0000-000000000000`);
  mkdirSync(join(old, "sub"), { recursive: true });
  writeFileSync(join(old, "123.json"), "{}");
  const victim = join(base, "admin-only");
  mkdirSync(victim);
  writeFileSync(join(victim, "keep.txt"), "admin data");
  symlinkSync(victim, join(old, "sub", "planted"), "junction");
  const icacls = windowsSystemTool("icacls.exe");
  // As 6.4 left it: every user may change it.
  assert.equal(spawnSync(icacls, [old, "/grant", "*S-1-5-32-545:(OI)(CI)M"]).status, 0);
  const saved = (path) => {
    const file = join(base, `acl-${Math.random().toString(16).slice(2)}.txt`);
    assert.equal(spawnSync(icacls, [path, "/save", file, "/L", "/Q"]).status, 0);
    const sddl = readFileSync(file, "utf16le").replace(/^﻿/, "").split(/\r?\n/)[1];
    rmSync(file);
    return sddl;
  };
  const victimAcl = saved(victim);
  const me = (spawnSync(windowsSystemTool("whoami.exe"), ["/user", "/fo", "csv", "/nh"], { encoding: "utf8" }).stdout.match(/"(S-1-[0-9-]+)"/) ?? [])[1];
  assert.ok(me);
  const run = (program, args, options) => {
    if (args.includes("/setowner")) return { status: 0 };
    const grant = args.includes("/grant:r") ? [...args.slice(0, -2), `*${me}:(OI)(CI)F`, ...args.slice(-2)] : args;
    return spawnSync(program, grant, options);
  };
  assert.equal(lockOldRecords(old, { run, platform: "win32" }), true);
  for (const path of [old, join(old, "sub")]) {
    const sddl = saved(path);
    assert.match(sddl, /^D:PAI?\(/, `protected, nothing inherited: ${sddl}`);
    const trustees = [...sddl.matchAll(/\(A;[^)]*;;;([^)]+)\)/g)].map((match) => match[1]).sort();
    // The built-in Administrator (CI runs as it) is written LA.
    const mine = (trustee) => trustee === me || (trustee === "LA" && me.endsWith("-500"));
    assert.deepEqual(trustees.filter((trustee) => !mine(trustee)), ["BA", "SY"], sddl);
  }
  assert.equal(saved(victim), victimAcl, "the junction's target keeps its permissions");
  assert.deepEqual(readdirSync(victim), ["keep.txt"]);
});
