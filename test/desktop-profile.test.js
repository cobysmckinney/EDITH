// Wingman's own Electron profile (#763): src/desktop/profile.js.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { adoptOwnProfile, copyLocalStorageOnce, desktopProfileDir, profileHeld, APP_NAME } from "../src/desktop/profile.js";

const fixture = mkdtempSync(join(tmpdir(), "wingman-profile-"));
after(() => rmSync(fixture, { recursive: true, force: true }));
let count = 0;

// An old shared profile with Local Storage as Chromium keeps it.
function oldProfile() {
  const folder = join(fixture, `Electron-${++count}`);
  const leveldb = join(folder, "Local Storage", "leveldb");
  mkdirSync(leveldb, { recursive: true });
  writeFileSync(join(leveldb, "000003.log"), "edith.sidebarCollapsed=1");
  writeFileSync(join(leveldb, "CURRENT"), "MANIFEST-000001\n");
  writeFileSync(join(leveldb, "LOCK"), "");
  writeFileSync(join(folder, "Preferences"), "{}");
  return folder;
}

const listing = (folder) => readdirSync(folder, { recursive: true }).map(String).sort();

// Electron's app, as far as the profile uses it.
function fakeApp(userData) {
  const calls = [];
  return {
    calls,
    getPath: (name) => { assert.equal(name, "userData"); return userData; },
    setName: (name) => calls.push(["setName", name]),
    setPath: (name, path) => { calls.push(["setPath", name, path]); userData = path; },
  };
}

test("the desktop gets its own name and a profile in the data folder, with the old preferences copied once", () => {
  const old = oldProfile();
  const before = listing(old);
  const dataDir = join(fixture, `data-${count}`);
  const app = fakeApp(old);
  const recorded = [];
  const result = adoptOwnProfile(app, { dataDir, record: (outcome) => recorded.push(outcome) });
  const profile = desktopProfileDir(dataDir);
  assert.equal(profile, join(dataDir, "desktop"));
  assert.deepEqual(result, { profile, outcome: "copied" });
  assert.deepEqual(app.calls, [["setName", APP_NAME], ["setPath", "userData", profile]]);
  assert.deepEqual(recorded, ["copied"]);
  assert.equal(readFileSync(join(profile, "Local Storage", "leveldb", "000003.log"), "utf8"), "edith.sidebarCollapsed=1");
  assert.ok(!existsSync(join(profile, "Local Storage", "leveldb", "LOCK")), "the old profile's lock stays behind");
  assert.ok(!existsSync(join(profile, "Preferences")), "only Local Storage is copied");
  assert.deepEqual(listing(old), before, "the old profile is unchanged");
  assert.equal(readdirSync(profile).filter((name) => name.includes("copying")).length, 0, "no staging folder is left");

  // The next start: the profile is there, nothing is copied again.
  writeFileSync(join(profile, "Local Storage", "leveldb", "000003.log"), "wingman.sidebarCollapsed=0");
  const again = adoptOwnProfile(fakeApp(old), { dataDir });
  assert.equal(again.outcome, "present");
  assert.equal(readFileSync(join(profile, "Local Storage", "leveldb", "000003.log"), "utf8"), "wingman.sidebarCollapsed=0");
});

test("no old preferences, or the profile already in use, copies nothing", () => {
  const dataDir = join(fixture, "data-empty");
  const empty = join(fixture, "Electron-empty");
  mkdirSync(empty);
  assert.equal(adoptOwnProfile(fakeApp(empty), { dataDir }).outcome, "none");
  assert.ok(existsSync(desktopProfileDir(dataDir)), "the profile folder is made");
  // Started with the profile already set (a smoke test, or a restart in the same process).
  const own = desktopProfileDir(dataDir);
  const app = fakeApp(own);
  assert.deepEqual(adoptOwnProfile(app, { dataDir }), { profile: own, outcome: "own" });
  assert.deepEqual(app.calls, [["setName", APP_NAME]]);
});

test("while a desktop of an older release holds the old profile, this start keeps it, so the single-instance lock still finds it", () => {
  const old = oldProfile();
  const dataDir = join(fixture, `data-${count}`);
  const recorded = [];
  const app = fakeApp(old);
  const result = adoptOwnProfile(app, { dataDir, otherReleaseRunning: () => true, isHeld: (folder) => folder === old, record: (outcome) => recorded.push(outcome) });
  assert.deepEqual(result, { profile: old, outcome: "older_release_running" });
  assert.deepEqual(app.calls, [["setName", APP_NAME]], "userData is left as it is");
  assert.deepEqual(recorded, ["older_release_running"]);
  assert.ok(!existsSync(desktopProfileDir(dataDir)));
  // Another release running that does not hold the old profile (a 27.x
  // finishing chats holds the new one): the switch goes ahead.
  assert.equal(adoptOwnProfile(fakeApp(old), { dataDir, otherReleaseRunning: () => true, isHeld: () => false }).outcome, "copied");
  // An old profile held by something else, with no other release running: ahead too.
  const other = oldProfile();
  assert.equal(adoptOwnProfile(fakeApp(other), { dataDir: join(fixture, `data-${count}`), otherReleaseRunning: () => false, isHeld: () => true }).outcome, "copied");
});

test("a copy is kept only if the old Local Storage did not change while it was copied", () => {
  const old = oldProfile();
  const target = join(fixture, `new-${count}`);
  mkdirSync(target);
  const written = join(old, "Local Storage", "leveldb", "000004.log");
  const result = copyLocalStorageOnce(old, target, { afterCopy: () => writeFileSync(written, "a write meanwhile") });
  assert.equal(result, "busy");
  assert.deepEqual(readdirSync(target), [], "nothing is kept, not even the staging folder");
  // Once it is quiet, a copy goes through.
  assert.equal(copyLocalStorageOnce(old, target), "copied");
  assert.equal(readFileSync(join(target, "Local Storage", "leveldb", "000004.log"), "utf8"), "a write meanwhile");
});

test("a profile is held while its lock is: Windows' lockfile, and elsewhere a SingletonLock naming a live process", () => {
  const folder = join(fixture, "held");
  mkdirSync(folder);
  assert.equal(profileHeld(folder, { platform: "win32" }), false, "no lockfile");
  writeFileSync(join(folder, "lockfile"), "");
  assert.equal(profileHeld(folder, { platform: "win32" }), false, "a lockfile nobody has open is stale");
  assert.equal(profileHeld(folder, { platform: "linux" }), false, "no SingletonLock");
});
