// The data folder's move from ~/.edith to ~/.orion (#765): every state the
// resolver can meet, each step boundary a crash can stop at, every record
// that means another Orion process is alive, the places it must not move
// from, the revert, and a 6.4-style reader through the link. Each test has
// its own temporary home; nothing here touches this computer's own folders.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { removeTree } from "./helpers/fixture-home.js";
import { dataDir, DATA_FOLDER_MARKER } from "../src/data-dir.js";
import {
  completeLink, createFresh, daemonLeaseName, dataFolders, dataFolderState, entryKind, folderInUse, moveDataFolderNow, moveDiagnostic, moveFolder,
  NO_MOVE_FILE, placeProblem, realHomeUnderTest, recordHostProcess, removeLink, revertDataFolder, schedulerLeaseName, settleDataFolderAtStart,
} from "../src/data-folder-move.js";
import { runDataFolder } from "../src/data-folder-cli.js";
import { homeTag, runningDir } from "../src/update/versions.js";
import { runningPointerText } from "../src/update/running-folder.js";
import { folderId } from "../src/update/versions.js";

const repo = fileURLToPath(new URL("../", import.meta.url));
const win = process.platform === "win32";
const noOneElse = async () => null;
const nowhere = () => null;

// A temporary home. Cleanup takes the ~/.edith link out first, never
// following it.
function home(t) {
  const folder = realpathSync.native(mkdtempSync(join(tmpdir(), "orion-move-")));
  t.after(() => {
    try { if (entryKind(join(folder, ".edith")) === "link") removeLink(join(folder, ".edith")); } catch { /* removed below */ }
    removeTree(folder);
  });
  return folder;
}

// ~/.edith as 6.4 leaves it: a chat, settings, a skill and a sign-in.
function legacyData(place) {
  const data = join(place, ".edith");
  for (const [path, text] of [["config", "MODEL=m\n"], ["sessions/s1.json", "{\"id\":\"s1\"}"], ["skills/notes.md", "# Notes\n"],
    ["graph/token.bin", "sealed"], ["browser/Default/Cookies", "c"]]) {
    mkdirSync(join(data, path, ".."), { recursive: true });
    writeFileSync(join(data, path), text);
  }
  return data;
}

const read = (path) => readFileSync(path, "utf8");
const settle = (place, options = {}) => settleDataFolderAtStart({ role: "desktop", home: place, env: {}, inUse: noOneElse, place: nowhere, ...options });

// Everything 6.4 has, read the way 6.4 reads it: join(homedir(), ".edith").
function assertAllThere(place, through = ".edith") {
  const data = join(place, through);
  assert.equal(read(join(data, "config")), "MODEL=m\n");
  assert.equal(read(join(data, "sessions", "s1.json")), "{\"id\":\"s1\"}");
  assert.equal(read(join(data, "skills", "notes.md")), "# Notes\n");
  assert.equal(read(join(data, "graph", "token.bin")), "sealed");
  assert.equal(read(join(data, "browser", "Default", "Cookies")), "c");
}

// --- The resolver, in every state ---------------------------------------------------

test("a marked profile from the previous release stays put through repair, revert and move", async t => {
  const place = home(t);
  const earlier = join(place, ".wingman");
  renameSync(legacyData(place), earlier);
  writeFileSync(join(earlier, ".wingman-data"), "");
  const options = { home: place, env: {}, inUse: noOneElse, place: nowhere };
  assert.equal(dataDir(options), earlier);
  assert.equal(dataFolderState(options).state, "unlinked");
  await settle(place);
  assert.equal(dataFolderState(options).state, "moved");
  assert.equal(existsSync(join(place, ".orion")), false);
  assertAllThere(place);
  assert.equal((await revertDataFolder(options)).outcome, "reverted");
  assert.equal(dataFolderState(options).state, "pinned");
  assertAllThere(place, ".wingman");
  assert.equal((await moveDataFolderNow(options)).outcome, "moved");
  assert.equal(dataDir(options), join(place, ".orion"));
  for (const name of [".edith", ".wingman", ".orion"]) assertAllThere(place, name);
});

test("data-folder reports the variable that selected the folder and leaves it alone", async t => {
  const place = home(t);
  for (const name of ["ORION_HOME", "WINGMAN_HOME"]) {
    const lines = [];
    const options = { home: place, env: { [name]: join(place, "custom") }, write: line => lines.push(line) };
    for (const args of [[], ["--move"], ["--revert"]]) {
      await runDataFolder(args, options);
      assert.ok(lines.pop().includes(name));
    }
    assert.deepEqual(readdirSync(place), []);
  }
});

test("the resolver finds the data in every state, and never adopts or merges a ~/.orion that is not Orion's", (t) => {
  const place = home(t);
  const edith = join(place, ".edith"), orion = join(place, ".orion");
  // Before the move.
  legacyData(place);
  assert.equal(dataDir({ home: place, env: {} }), edith);
  assert.equal(dataFolderState({ home: place, env: {} }).state, "legacy");
  // Both present, ~/.orion unmarked (a stranger's): stay on ~/.edith.
  mkdirSync(orion);
  writeFileSync(join(orion, "config"), "someone else's\n");
  assert.equal(dataDir({ home: place, env: {} }), edith);
  assert.equal(dataFolderState({ home: place, env: {} }).state, "taken");
  removeTree(orion);
  // After the move: ~/.orion, with ~/.edith a link to it.
  assert.equal(moveFolder(dataFolderState({ home: place, env: {} })).outcome, "moved");
  assert.equal(dataDir({ home: place, env: {} }), orion);
  assert.equal(dataFolderState({ home: place, env: {} }).state, "moved");
  assert.equal(entryKind(edith), "link");
  assertAllThere(place, ".edith");
  assertAllThere(place, ".orion");
  // ~/.orion alone (the link gone).
  removeLink(edith);
  assert.equal(dataDir({ home: place, env: {} }), orion);
  assert.equal(dataFolderState({ home: place, env: {} }).state, "unlinked");
  // Both folders, ~/.orion marked: ~/.orion, nothing merged.
  mkdirSync(edith);
  assert.equal(dataDir({ home: place, env: {} }), orion);
  assert.equal(dataFolderState({ home: place, env: {} }).state, "both");
  // ORION_HOME: chosen, never moved.
  assert.equal(dataFolderState({ home: place, env: { ORION_HOME: join(place, "elsewhere") } }).state, "chosen");
});

// --- The move and each step boundary ------------------------------------------------

test("the move renames ~/.edith, marks it and leaves a link: 6.4's path and saved absolute paths still lead to the data", async (t) => {
  const place = home(t);
  legacyData(place);
  const saved = join(place, ".edith", "skills", "notes.md");
  const result = await settle(place);
  assert.deepEqual([result.state, result.outcome], ["legacy", "moved"]);
  assert.equal(existsSync(join(place, ".orion", DATA_FOLDER_MARKER)), true);
  assert.equal(lstatSync(join(place, ".orion")).isSymbolicLink(), false, "the data itself is in ~/.orion");
  assert.equal(realpathSync.native(join(place, ".edith")).toLowerCase(), realpathSync.native(join(place, ".orion")).toLowerCase());
  assert.equal(read(saved), "# Notes\n", "an absolute path saved under the old name");
  assertAllThere(place);
  // Once moved, a start changes nothing.
  assert.deepEqual(await settle(place), { state: "moved", outcome: "none" });
  assert.equal(moveDiagnostic({ state: "moved", outcome: "none" }), null);
});

test("a crash at any step boundary leaves the data findable, and the next start completes the move", async (t) => {
  // After the marker, before the rename: still ~/.edith; the next start moves it.
  const markerOnly = home(t);
  legacyData(markerOnly);
  writeFileSync(join(markerOnly, ".edith", DATA_FOLDER_MARKER), "");
  assert.equal(dataDir({ home: markerOnly, env: {} }), join(markerOnly, ".edith"));
  assert.equal((await settle(markerOnly)).outcome, "moved");
  assertAllThere(markerOnly);

  // After the rename, before the link: ~/.orion (it arrived marked); the
  // next start makes the link.
  const renamed = home(t);
  legacyData(renamed);
  writeFileSync(join(renamed, ".edith", DATA_FOLDER_MARKER), "");
  renameSync(join(renamed, ".edith"), join(renamed, ".orion"));
  assert.equal(dataDir({ home: renamed, env: {} }), join(renamed, ".orion"));
  const repaired = await settle(renamed);
  assert.deepEqual([repaired.state, repaired.outcome], ["unlinked", "repaired"]);
  assertAllThere(renamed);

  // The link fails: the data is in ~/.orion, found there; the next start
  // makes the link.
  const linkFails = home(t);
  legacyData(linkFails);
  const failed = moveFolder(dataFolderState({ home: linkFails, env: {} }), { link: () => { throw Object.assign(new Error("denied"), { code: "EPERM" }); } });
  assert.deepEqual([failed.outcome, failed.step, failed.code], ["unlinked", "link", "EPERM"]);
  assert.equal(dataDir({ home: linkFails, env: {} }), join(linkFails, ".orion"));
  assert.equal(moveDiagnostic({ state: "legacy", ...failed }).kind, "link");
  assert.equal((await settle(linkFails)).outcome, "repaired");
  assertAllThere(linkFails);

  // The rename fails: nothing moved, and the marker is taken out again.
  const renameFails = home(t);
  legacyData(renameFails);
  const stayed = moveFolder(dataFolderState({ home: renameFails, env: {} }), { rename: () => { throw Object.assign(new Error("busy"), { code: "EBUSY" }); } });
  assert.deepEqual([stayed.outcome, stayed.reason], ["stayed", "in_use"]);
  assert.equal(existsSync(join(renameFails, ".edith", DATA_FOLDER_MARKER)), false);
  assert.equal(existsSync(join(renameFails, ".orion")), false);
  assertAllThere(renameFails);
  // Another volume is never copied across.
  const crossed = moveFolder(dataFolderState({ home: renameFails, env: {} }), { rename: () => { throw Object.assign(new Error("cross"), { code: "EXDEV" }); } });
  assert.deepEqual([crossed.outcome, crossed.reason], ["stayed", "other_volume"]);
  assertAllThere(renameFails);
});

test("a new home gets a marked ~/.orion and the link, and a stranger's ~/.orion or a link of the user's own is left alone", async (t) => {
  const fresh = home(t);
  assert.deepEqual(await settle(fresh), { state: "fresh", outcome: "created" });
  assert.equal(dataFolderState({ home: fresh, env: {} }).state, "moved");
  assert.deepEqual(readdirSync(fresh).sort(), [".edith", ".orion"], "no staging folder left behind");

  const taken = home(t);
  legacyData(taken);
  mkdirSync(join(taken, ".orion"));
  const result = await settle(taken);
  assert.deepEqual([result.outcome, result.reason], ["stayed", "taken"]);
  assert.deepEqual(readdirSync(join(taken, ".orion")), []);
  assertAllThere(taken);

  // ~/.edith a link the user made to a folder elsewhere: never moved.
  const linked = home(t);
  const elsewhere = join(linked, "Data");
  mkdirSync(elsewhere);
  writeFileSync(join(elsewhere, "config"), "MODEL=m\n");
  if (win) (await import("node:fs")).symlinkSync(elsewhere, join(linked, ".edith"), "junction");
  else (await import("node:fs")).symlinkSync(elsewhere, join(linked, ".edith"));
  assert.deepEqual([(await settle(linked)).reason, existsSync(join(linked, ".orion"))], ["linked", false]);

  // ORION_HOME: nothing is touched.
  const chosen = home(t);
  legacyData(chosen);
  assert.deepEqual(await settle(chosen, { env: { ORION_HOME: join(chosen, "x") } }), { state: "chosen", outcome: "none" });
  assert.equal(existsSync(join(chosen, ".orion")), false);
});

test("a new home whose link cannot be made keeps its data in ~/.orion, and the next start makes the link", async (t) => {
  const place = home(t);
  const denied = () => { throw Object.assign(new Error("denied"), { code: "EPERM" }); };
  const made = createFresh(dataFolders(place), { link: denied });
  assert.deepEqual([made.outcome, made.step, made.code], ["unlinked", "link", "EPERM"]);
  assert.equal(dataDir({ home: place, env: {} }), join(place, ".orion"));
  assert.equal(existsSync(join(place, ".orion", DATA_FOLDER_MARKER)), true);
  assert.deepEqual(readdirSync(place), [".orion"], "no ~/.edith of its own, no staging folder");
  assert.deepEqual(await settle(place), { state: "unlinked", outcome: "repaired" });
  assert.equal(dataFolderState({ home: place, env: {} }).state, "moved");
});

test("two hosts starting at once on a new home end with one ~/.orion and its link", async (t) => {
  const place = home(t);
  const folders = dataFolders(place);
  assert.equal(createFresh(folders, { pid: 1 }).outcome, "created");
  writeFileSync(join(place, ".orion", "config"), "MODEL=m\n");
  // The second one's rename loses: its staging folder goes and the first
  // one's folder is untouched.
  const second = createFresh(folders, { pid: 2 });
  assert.deepEqual([second.outcome, second.reason], ["stayed", "create"]);
  assert.deepEqual(readdirSync(place).sort(), [".edith", ".orion"]);
  assert.equal(read(join(place, ".edith", "config")), "MODEL=m\n");
  // A link the other start made a moment earlier is the same link: done.
  assert.equal(completeLink(folders).outcome, "repaired");
  // Another link at ~/.edith is never taken for it.
  const other = home(t);
  const otherFolders = dataFolders(other);
  assert.equal(createFresh(otherFolders).outcome, "created");
  removeLink(otherFolders.legacy);
  mkdirSync(join(other, "Elsewhere"));
  if (win) (await import("node:fs")).symlinkSync(join(other, "Elsewhere"), otherFolders.legacy, "junction");
  else (await import("node:fs")).symlinkSync(join(other, "Elsewhere"), otherFolders.legacy);
  assert.deepEqual([completeLink(otherFolders).outcome, completeLink(otherFolders).reason], ["unlinked", "link"]);
});

test("under the test runner, a home outside the temporary folder (this computer's own) is never moved, made or reverted", async (t) => {
  const place = home(t);
  const temp = home(t); // stands in for the temporary folder, which place is then outside
  const env = { NODE_TEST_CONTEXT: "child-v8" };
  assert.equal(realHomeUnderTest({ home: place, env, temp }), true);
  assert.equal(realHomeUnderTest({ home: place, env: {}, temp }), false, "outside the test runner");
  assert.equal(realHomeUnderTest({ home: place, env }), false, "a test's own home in the temporary folder");
  assert.deepEqual(await settle(place, { env, temp }), { state: "fresh", outcome: "none", reason: "test_home" });
  assert.deepEqual(readdirSync(place), []);
  legacyData(place);
  assert.deepEqual(await settle(place, { env, temp }), { state: "legacy", outcome: "none", reason: "test_home" });
  assert.equal(await moveDataFolderNow({ home: place, env, temp, inUse: noOneElse, place: nowhere }).then((result) => result.reason), "test_home");
  assert.equal(dataFolderState({ home: place, env: {} }).state, "legacy");
  assert.equal((await settle(place)).outcome, "moved");
  assert.deepEqual(await revertDataFolder({ home: place, env, temp, inUse: noOneElse }), { outcome: "refused", reason: "test_home" });
  assert.equal(dataFolderState({ home: place, env: {} }).state, "moved");
  // ORION_HOME is the test's own folder: it is still chosen.
  assert.equal((await settle(place, { env: { ...env, ORION_HOME: join(place, "x") }, temp })).state, "chosen");
});

test("only hosts move the folder: update, uninstall and one-off modes never do", async (t) => {
  for (const role of ["update", "uninstall", "update-task", "other"]) {
    const place = home(t);
    legacyData(place);
    assert.deepEqual(await settle(place, { role }), { state: "legacy", outcome: "none" }, role);
    assert.equal(existsSync(join(place, ".orion")), false, role);
  }
});

test("a scheduled run started by a running host never moves its parent's folder", async (t) => {
  for (const name of ["ORION_SCHEDULED_CHILD", "WINGMAN_SCHEDULED_CHILD", "EDITH_SCHEDULED_CHILD"]) {
    const place = home(t);
    legacyData(place);
    assert.deepEqual(await settle(place, { role: "run-job", env: { [name]: "1" } }), { state: "legacy", outcome: "none" }, name);
    assert.equal(existsSync(join(place, ".orion")), false, name);
  }
  // Started any other way (a sign-in task, by hand), it is a host like the rest.
  const place = home(t);
  legacyData(place);
  assert.equal((await settle(place, { role: "run-job" })).outcome, "moved");
});

// --- Another Orion process alive ---------------------------------------------------

test("any record of another live Orion process keeps the folder where it is", async (t) => {
  const self = 7_000_001, other = 7_000_002;
  const isAlive = (pid) => pid === other || pid === self;
  const cases = [
    ["host_process", (data) => { mkdirSync(join(data, "run", "processes"), { recursive: true }); writeFileSync(join(data, "run", "processes", `${other}.json`), JSON.stringify({ pid: other, startedAt: Date.now() })); }],
    ["background_chats", (data) => { mkdirSync(join(data, "background")); writeFileSync(join(data, "background", `${other}.json`), JSON.stringify({ pid: other, startedAt: Date.now(), chats: [] })); }],
    ["scheduler", (data) => writeFileSync(join(data, "scheduler.lock"), JSON.stringify({ pid: other, started: new Date().toISOString() }))],
    ["scheduler", (data) => writeFileSync(join(data, "scheduler-daemon.lock"), JSON.stringify({ pid: other, process_started: Date.now() }))],
    ["scheduler_unreadable", (data) => writeFileSync(join(data, "scheduler.lock"), "{half")],
    ["launch_record", (data) => { mkdirSync(join(data, "run")); writeFileSync(join(data, "run", "desktop.json"), JSON.stringify({ pid: other, started: new Date().toISOString(), closedAt: null })); }],
  ];
  for (const [reason, plant] of cases) {
    const place = home(t);
    const data = legacyData(place);
    plant(data);
    assert.equal(await folderInUse(data, { pid: self, isAlive, home: place, leases: async () => null }), reason, reason);
    const result = await settle(place, { inUse: (folder, options) => folderInUse(folder, { ...options, pid: self, isAlive, leases: async () => null }) });
    assert.deepEqual([result.outcome, result.reason], ["stayed", reason], reason);
    assertAllThere(place);
  }
  // This process's own records, a dead process's, and a desktop that said it
  // quit do not count.
  const place = home(t);
  const data = legacyData(place);
  mkdirSync(join(data, "run", "processes"), { recursive: true });
  writeFileSync(join(data, "run", "processes", `${self}.json`), JSON.stringify({ pid: self }));
  writeFileSync(join(data, "run", "processes", "7000003.json"), JSON.stringify({ pid: 7_000_003 }));
  writeFileSync(join(data, "run", "desktop.json"), JSON.stringify({ pid: other, closedAt: new Date().toISOString() }));
  writeFileSync(join(data, "scheduler.lock"), JSON.stringify({ pid: self }));
  assert.equal(await folderInUse(data, { pid: self, isAlive, home: place, leases: async () => null }), null);
});

test("a host's record of itself is found by the next start and gone after it exits", (t) => {
  const place = home(t);
  const data = legacyData(place);
  const child = spawnSync(process.execPath, ["--input-type=module", "-e",
    `import { recordHostProcess } from ${JSON.stringify(new URL("../src/data-folder-move.js", import.meta.url).href)};
     const path = recordHostProcess(${JSON.stringify(data)}, { role: "terminal" });
     console.log(JSON.stringify(JSON.parse((await import("node:fs")).readFileSync(path, "utf8"))));`], { encoding: "utf8", windowsHide: true });
  assert.equal(child.status, 0, child.stderr);
  const record = JSON.parse(child.stdout);
  assert.equal(record.role, "terminal");
  assert.equal(Number.isSafeInteger(record.pid) && Number.isFinite(record.startedAt), true);
  assert.deepEqual(readdirSync(join(data, "run", "processes")), [], "removed when the process exits");
  assert.equal(recordHostProcess(join(place, "nowhere", "\0bad")), null, "never throws");
});

test("the scheduler's leases are probed under the names the scheduler takes them by", async () => {
  const scheduler = readFileSync(join(repo, "src", "scheduler.js"), "utf8");
  const daemon = readFileSync(join(repo, "src", "scheduler-daemon.js"), "utf8");
  // The same derivation, so a held lease is seen.
  assert.match(scheduler, /const lockLeaseName = \(path\) => `scheduler-\$\{createHash\("sha256"\)\.update\(resolve\(path\)\)\.digest\("hex"\)\.slice\(0, 16\)\}`;/);
  assert.match(daemon, /const claimLeaseName = \(path\) => `scheduler-daemon-\$\{createHash\("sha256"\)\.update\(resolve\(path\)\)\.digest\("hex"\)\.slice\(0, 16\)\}`;/);
  const lock = join(tmpdir(), "x", "scheduler.lock");
  assert.equal(schedulerLeaseName(lock), `scheduler-${createHash("sha256").update(resolve(lock)).digest("hex").slice(0, 16)}`);
  assert.equal(daemonLeaseName(lock), `scheduler-daemon-${createHash("sha256").update(resolve(lock)).digest("hex").slice(0, 16)}`);
});

test("a held scheduler lease keeps the folder where it is", async (t) => {
  const place = home(t);
  const data = legacyData(place);
  const { acquireLease } = await import("../src/core/lease.js");
  const lease = await acquireLease(schedulerLeaseName(join(data, "scheduler.lock")), { dir: data, role: "desktop" });
  assert.ok(lease);
  try {
    assert.equal(await folderInUse(data, { home: place }), "scheduler_lease");
  } finally { await lease.release(); }
  assert.equal(await folderInUse(data, { home: place }), null);
});

test("two users on an all-users install: another user's running Orion does not hold this user's folder; a record of unknown owner does", async (t) => {
  const place = home(t);
  const data = legacyData(place);
  const root = join(home(t), "Orion");
  mkdirSync(join(root, "versions"), { recursive: true });
  const shared = join(home(t), "running");
  mkdirSync(shared);
  writeFileSync(runningDir(root), runningPointerText({ folder: shared, id: folderId(shared) }));
  const packageRoot = join(root, "versions", "abcdef1234567");
  const otherUser = 7_100_001;
  const isAlive = (pid) => pid === otherUser;
  const options = { packageRoot, pid: 1, isAlive, home: place, leases: async () => null };
  const record = (fields) => writeFileSync(join(shared, `${otherUser}.json`), JSON.stringify({ pid: otherUser, commit: "abcdef1234567", install: resolve(root), ...fields }));
  record({ home: homeTag(join(place, "..", "someone-else")) });
  assert.equal(await folderInUse(data, options), null, "another user's home");
  record({ home: homeTag(place) });
  assert.equal(await folderInUse(data, options), "running_record", "this user's");
  record({});
  assert.equal(await folderInUse(data, options), "running_record", "written before 27.1: in doubt");
  // A pointer that names no folder: records unknown, in doubt.
  writeFileSync(runningDir(root), runningPointerText(null));
  assert.equal(await folderInUse(data, options), "running_records_unknown");
});

test("Windows: a file held open in the folder (the browser profile) stops the move, and the next start moves it", { skip: !win }, async (t) => {
  const place = home(t);
  const data = legacyData(place);
  const holder = spawn(process.execPath, ["-e", `const fs = require("fs"); const fd = fs.openSync(${JSON.stringify(join(data, "browser", "Default", "Cookies"))}, "r+"); console.log("held"); setInterval(() => {}, 1000);`],
    { stdio: ["ignore", "pipe", "inherit"], windowsHide: true });
  await new Promise((done) => holder.stdout.once("data", done));
  try {
    const result = await settle(place);
    assert.deepEqual([result.outcome, result.reason, result.code], ["stayed", "in_use", "EPERM"]);
    assert.equal(existsSync(join(place, ".edith", DATA_FOLDER_MARKER)), false);
    assert.equal(existsSync(join(place, ".orion")), false);
    assertAllThere(place);
  } finally {
    holder.kill();
    await new Promise((done) => holder.once("exit", done));
  }
  assert.equal((await settle(place)).outcome, "moved");
  assertAllThere(place);
});

// --- Places it never moves from ------------------------------------------------------

test("a home or folder OneDrive syncs, or a folder on another volume, stays where it is", (t) => {
  const place = home(t);
  legacyData(place);
  const folders = dataFolderState({ home: place, env: {} });
  assert.equal(placeProblem(folders, { env: {} }), null);
  // The whole profile redirected to OneDrive.
  assert.equal(placeProblem(folders, { env: { OneDrive: place } }), "cloud_folder");
  assert.equal(placeProblem(folders, { env: { OneDriveCommercial: join(place, "..") } }), "cloud_folder");
  // Only Documents (and Desktop) redirected: the data folder is not synced.
  mkdirSync(join(place, "OneDrive", "Documents"), { recursive: true });
  assert.equal(placeProblem(folders, { env: { OneDrive: join(place, "OneDrive") } }), null);
  // Another volume: the device ids differ.
  let calls = 0;
  const stat = () => ({ dev: ++calls });
  assert.equal(placeProblem(folders, { env: {}, stat, lstat: () => ({ dev: 99 }) }), "other_volume");
});

test("a profile with Documents redirected to OneDrive still moves", async (t) => {
  const place = home(t);
  legacyData(place);
  mkdirSync(join(place, "OneDrive", "Documents"), { recursive: true });
  const result = await settleDataFolderAtStart({ role: "desktop", home: place, env: { OneDrive: join(place, "OneDrive") }, inUse: noOneElse });
  assert.equal(result.outcome, "moved");
  const synced = home(t);
  legacyData(synced);
  const kept = await settleDataFolderAtStart({ role: "desktop", home: synced, env: { OneDrive: synced }, inUse: noOneElse });
  assert.deepEqual([kept.outcome, kept.reason], ["stayed", "cloud_folder"]);
  assert.equal(moveDiagnostic(kept).kind, "cloud_folder");
});

// --- Revert -----------------------------------------------------------------------------

test("data-folder --revert removes the link, renames back and pins the folder; --move moves it again", async (t) => {
  const place = home(t);
  legacyData(place);
  assert.equal((await settle(place)).outcome, "moved");
  const lines = [];
  const write = (line) => lines.push(line);
  assert.equal(await runDataFolder([], { home: place, env: {}, write }), 0);
  assert.match(lines.pop(), /Your data is in ~\/\.orion\. ~\/\.edith leads there too/);
  assert.equal(await runDataFolder(["--revert"], { home: place, env: {}, write, inUse: noOneElse }), 0);
  assert.match(lines.pop(), /Moved your data back to ~\/\.edith/);
  assert.equal(entryKind(join(place, ".edith")), "folder");
  assert.equal(entryKind(join(place, ".orion")), "link", "a link back, for paths saved while the data was there");
  assert.equal(existsSync(join(place, ".edith", DATA_FOLDER_MARKER)), false);
  assert.equal(existsSync(join(place, ".edith", NO_MOVE_FILE)), true);
  assert.equal(dataDir({ home: place, env: {} }), join(place, ".edith"));
  assertAllThere(place);
  // No start moves it again.
  assert.deepEqual(await settle(place), { state: "pinned", outcome: "none" });
  // Again: nothing to do.
  assert.equal(await runDataFolder(["--revert"], { home: place, env: {}, write, inUse: noOneElse }), 0);
  assert.match(lines.pop(), /already in ~\/\.edith/);
  assert.equal(await runDataFolder(["--move"], { home: place, env: {}, write, inUse: noOneElse, place: nowhere }), 0);
  assert.match(lines.pop(), /Your data is in ~\/\.orion/);
  assert.equal(existsSync(join(place, ".orion", NO_MOVE_FILE)), false);
  assertAllThere(place);
});

test("a revert refused while Orion runs, or whose rename fails, leaves the moved folder and its link", async (t) => {
  const place = home(t);
  legacyData(place);
  await settle(place);
  const busy = await revertDataFolder({ home: place, env: {}, inUse: async () => "launch_record" });
  assert.deepEqual(busy, { outcome: "refused", reason: "launch_record" });
  assert.equal(dataFolderState({ home: place, env: {} }).state, "moved");
  const lines = [];
  assert.equal(await runDataFolder(["--revert"], { home: place, env: {}, write: (line) => lines.push(line), inUse: async () => "launch_record" }), 1);
  assert.match(lines.pop(), /Orion is still running/);
  assert.equal(await runDataFolder(["--bogus"], { home: place, env: {}, write: (line) => lines.push(line) }), 2);
  // A crash after the link is removed: the next start makes it again.
  removeLink(join(place, ".edith"));
  assert.equal((await settle(place)).outcome, "repaired");
  assertAllThere(place);
  // A revert of a legacy folder is refused.
  const legacy = home(t);
  legacyData(legacy);
  assert.deepEqual(await revertDataFolder({ home: legacy, env: {}, inUse: noOneElse }), { outcome: "refused", reason: "not_moved" });
});

test("moveDataFolderNow and the link helpers never follow a link", async (t) => {
  const place = home(t);
  legacyData(place);
  await settle(place);
  assert.throws(() => removeLink(join(place, ".orion")), /Not a link/);
  removeLink(join(place, ".edith"));
  assert.equal(existsSync(join(place, ".orion", "config")), true, "what the link pointed to is untouched");
  assert.equal(completeLink(dataFolderState({ home: place, env: {} })).outcome, "repaired");
  assert.equal((await moveDataFolderNow({ home: place, env: {}, inUse: noOneElse, place: nowhere })).outcome, "none");
});

// --- 6.4 through the link ----------------------------------------------------------------

test("6.4's reads and writes through the link: atomic replace, new files, folders and removals land in ~/.orion", async (t) => {
  const place = home(t);
  legacyData(place);
  await settle(place);
  // 6.4: CONFIG_DIR = join(homedir(), ".edith").
  const config = join(place, ".edith");
  // Its store writes: a temporary file, then a rename over the file.
  writeFileSync(join(config, "approvals.json.tmp-1"), "{\"rules\":[]}");
  renameSync(join(config, "approvals.json.tmp-1"), join(config, "approvals.json"));
  writeFileSync(join(config, "config.tmp"), "MODEL=n\n");
  renameSync(join(config, "config.tmp"), join(config, "config"));
  mkdirSync(join(config, "sessions", "new"), { recursive: true });
  writeFileSync(join(config, "sessions", "new", "s2.json"), "{}");
  const { rmSync, unlinkSync } = await import("node:fs");
  unlinkSync(join(config, "skills", "notes.md"));
  rmSync(join(config, "sessions", "new"), { recursive: true, force: true });
  const moved = join(place, ".orion");
  assert.equal(read(join(moved, "approvals.json")), "{\"rules\":[]}");
  assert.equal(read(join(moved, "config")), "MODEL=n\n");
  assert.equal(existsSync(join(moved, "skills", "notes.md")), false);
  assert.equal(existsSync(join(moved, "sessions", "new")), false);
  assert.equal(entryKind(join(place, ".edith")), "link", "the link itself is untouched");
  assert.deepEqual(readdirSync(moved).filter((name) => name.endsWith(".tmp") || name.includes(".tmp-")), []);
});

// --- At a real start ---------------------------------------------------------------------

test("a host started through src/main.js moves the folder before it opens anything, and records it", (t) => {
  const place = home(t);
  legacyData(place);
  const env = { ...process.env, HOME: place, USERPROFILE: place, APPDATA: join(place, "AppData", "Roaming"), LOCALAPPDATA: join(place, "AppData", "Local") };
  delete env.ORION_HOME;
  delete env.WINGMAN_HOME;
  delete env.EDITH_HOME;
  env.ORION_LOG = "1";
  const run = (...args) => spawnSync(process.execPath, [join(repo, "src", "main.js"), ...args], { env, encoding: "utf8", timeout: 60_000, windowsHide: true });
  // A one-off mode leaves it where it is.
  const version = run("--version");
  assert.equal(version.status, 0, version.stderr);
  assert.equal(dataFolderState({ home: place, env: {} }).state, "legacy");
  // A host (a scheduled task's run) moves it.
  const job = run("run-job", "no-such-task");
  assert.match(job.stdout, /No scheduled task with id no-such-task/);
  assert.equal(dataFolderState({ home: place, env: {} }).state, "moved");
  assertAllThere(place);
  const log = readdirSync(join(place, ".orion", "logs")).map((name) => read(join(place, ".orion", "logs", name))).join("");
  const event = log.split("\n").filter(Boolean).map((line) => JSON.parse(line)).find((entry) => entry.event === "data_folder_move");
  assert.deepEqual([event?.outcome, event?.kind], ["moved", "legacy"]);
  assert.equal(log.includes(place), false, "no path in the diagnostic");
  assert.deepEqual(readdirSync(join(place, ".orion", "run", "processes")), [], "the host's own record is gone after it exits");
  // The next start finds it moved and records nothing about it.
  run("run-job", "no-such-task");
  const after = readdirSync(join(place, ".orion", "logs")).map((name) => read(join(place, ".orion", "logs", name))).join("");
  assert.equal(after.split("data_folder_move").length, 2);
});

test("a brand-new home started through src/main.js ends as a moved one, and a start that finds the link gone makes it again", (t) => {
  const place = home(t);
  const env = { ...process.env, HOME: place, USERPROFILE: place, APPDATA: join(place, "AppData", "Roaming"), LOCALAPPDATA: join(place, "AppData", "Local") };
  delete env.ORION_HOME;
  delete env.WINGMAN_HOME;
  delete env.EDITH_HOME;
  env.ORION_LOG = "1";
  const run = (...args) => spawnSync(process.execPath, [join(repo, "src", "main.js"), ...args], { env, encoding: "utf8", timeout: 60_000, windowsHide: true });
  const events = () => readdirSync(join(place, ".orion", "logs")).map((name) => read(join(place, ".orion", "logs", name))).join("")
    .split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((entry) => entry.event === "data_folder_move");
  const assertMovedShape = () => {
    assert.equal(dataFolderState({ home: place, env: {} }).state, "moved");
    assert.equal(lstatSync(join(place, ".orion")).isSymbolicLink(), false, "the data itself is in ~/.orion");
    assert.equal(existsSync(join(place, ".orion", DATA_FOLDER_MARKER)), true);
    assert.equal(entryKind(join(place, ".edith")), "link", "~/.edith is the link, never a folder of its own");
    assert.deepEqual(readdirSync(place).filter((name) => name.startsWith(".")).sort(), [".edith", ".orion"]);
  };
  // A one-off mode on a new home makes nothing.
  assert.equal(run("--version").status, 0);
  assert.equal(dataFolderState({ home: place, env: {} }).state, "fresh");
  // The first host start: the same end state as a moved home.
  const first = run("run-job", "no-such-task");
  assert.match(first.stdout, /No scheduled task with id no-such-task/);
  assertMovedShape();
  // What a skill, a note or 6.4 writes under ~/.edith lands in ~/.orion.
  writeFileSync(join(place, ".edith", "notes.md"), "kept\n");
  assert.equal(read(join(place, ".orion", "notes.md")), "kept\n");
  // The link gone (removed by hand): the next start makes it again and
  // never a ~/.edith of its own beside ~/.orion.
  removeLink(join(place, ".edith"));
  run("run-job", "no-such-task");
  assertMovedShape();
  assert.equal(read(join(place, ".edith", "notes.md")), "kept\n");
  // Both starts are recorded, the first one too though its logs folder did
  // not exist yet (#1017).
  assert.deepEqual(events().map((event) => [event.outcome, event.kind]), [["created", "fresh"], ["repaired", "unlinked"]]);
});

// --- Paths saved before the move ----------------------------------------------------------

test("a task's saved file targets under the old folder name compare equal to the same files after the move", async (t) => {
  const place = home(t);
  legacyData(place);
  mkdirSync(join(place, ".edith", "outputs"));
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  t.after(() => { for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  Object.assign(process.env, { HOME: place, USERPROFILE: place });
  const { canonicalPath, currentCanonicalPath } = await import("../src/paths.js");
  const { createTaskEvidence } = await import("../src/task-evidence.js");
  const before = canonicalPath(join(place, ".edith", "outputs", "report.txt"));
  const outside = canonicalPath(join(place, "Documents", "report.txt"));
  assert.equal(currentCanonicalPath(before), before, "nothing changes before the move");
  await settle(place);
  const now = canonicalPath(join(place, ".edith", "outputs", "report.txt"));
  assert.notEqual(now, before);
  assert.equal(now, canonicalPath(join(place, ".orion", "outputs", "report.txt")));
  assert.equal(currentCanonicalPath(before), now);
  assert.equal(currentCanonicalPath(outside), outside);
  assert.equal(currentCanonicalPath("window:1234"), "window:1234");
  const observedAt = new Date().toISOString();
  const record = { version: 1, taskId: "t1", actions: [{ id: "t1:0", name: "edit_file", target: before, state: "outcome_unknown", expectedRevision: null, observedAt }],
    observations: [{ target: before, revision: null, observedAt }] };
  const evidence = createTaskEvidence("t1", record).snapshot();
  assert.equal(evidence.actions[0].target, now);
  assert.equal(evidence.observations[0].target, now);
});

test("export, import and --replace act on the real folder after the move", async (t) => {
  const place = home(t);
  legacyData(place);
  mkdirSync(join(place, ".edith", "memory"));
  writeFileSync(join(place, ".edith", "memory", "office.md"), "The office is on 5th.\n");
  await settle(place);
  const { exportData, importData } = await import("../src/data-transfer.js");
  const target = join(home(t), "export");
  const saved = process.env.ORION_HOME;
  delete process.env.ORION_HOME;
  t.after(() => { if (saved !== undefined) process.env.ORION_HOME = saved; });
  const { manifest } = exportData(target, { home: place, version: "27.1.0" });
  assert.ok(manifest.categories.some((category) => category.id === "memory"));
  writeFileSync(join(place, ".orion", "memory", "office.md"), "changed\n");
  const { backup } = importData(target, { home: place, replace: true });
  assert.equal(read(join(place, ".orion", "memory", "office.md")), "The office is on 5th.\n");
  assert.ok(backup && existsSync(backup));
  assert.equal(realpathSync.native(join(backup, "..")).toLowerCase(), realpathSync.native(join(place, ".orion")).toLowerCase(), "the backup is in the real folder");
  assert.equal(entryKind(join(place, ".edith")), "link", "the link is left as it is");
});
