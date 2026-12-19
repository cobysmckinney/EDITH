// No test may change this computer's own Wingman or ask Windows for an
// administrator (wave 9; two test runs once prompted for one on the
// owner's computer). The lane runner loads test/helpers/machine-guard.js
// into every test process, and the code that would start a UAC prompt
// refuses under Node's test runner (src/test-elevation-guard.js).
//
// Nothing here touches the real folders: every check is made on a path the
// guard refuses before anything happens, or on stand-ins.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { refuseElevationUnderTests } from "../src/test-elevation-guard.js";
import { temporaryFolder } from "./helpers/fixture-home.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const windowsOnly = { skip: process.platform !== "win32" && "Program Files is Windows'" };
// Loaded by the lane runner; a file run on its own loads it here, so the
// checks below never depend on it having been loaded.
const guard = await import("./helpers/machine-guard.js");

test("a test without its own fixture and the processes it starts use a temporary home", async () => {
  const { spawnSync } = await import("node:child_process");
  const { realpathSync } = await import("node:fs");
  const { CONFIG_DIR } = await import("../src/constants.js");
  const home = homedir();
  assert.equal(dirname(home), realpathSync.native(tmpdir()));
  assert.match(basename(home), /^wingman-test-home-/);
  assert.equal(process.env.HOME, home);
  assert.equal(process.env.USERPROFILE, home);
  assert.equal(process.env.WINGMAN_HOME, undefined);
  assert.equal(dirname(CONFIG_DIR), home, "the guard ran before paths were resolved");
  const child = spawnSync(process.execPath, ["-p", "require('node:os').homedir()"], { encoding: "utf8" });
  assert.equal(child.stdout.trim(), home);
});

test("desktop checks clean up after the runtime releases its profile, including failed launches", async () => {
  const { desktopFixtureFolder, runDesktopFixture } = await import("../scripts/desktop-fixture.js");
  for (const fail of [false, true]) {
    let parent;
    const launching = runDesktopFixture(["test/desktop-smoke.js", "--setup"], async (entry, { args }) => {
      assert.equal(basename(entry), "desktop-smoke.js");
      assert.equal(args[0], "--setup");
      const { fixture, release } = desktopFixtureFolder("trial-", args);
      parent = dirname(fixture);
      assert.equal(dirname(parent), tmpdir());
      assert.match(basename(parent), /^orion-ui-/);
      release();
      assert.ok(existsSync(fixture), "the launcher still owns the profile");
      if (fail) throw new Error("fixture launch failure");
    });
    if (fail) await assert.rejects(launching, /fixture launch failure/);
    else await launching;
    assert.ok(!existsSync(parent));
  }
  await assert.rejects(runDesktopFixture(["entry.js", "--detach"]), /attached/);
});

test("desktop fixtures redirect launchers, file dialogs, downloads and temporary cleanup before startup", async () => {
  const { useDesktopFixture } = await import("../scripts/desktop-fixture.js");
  const { terminalCommandPath, posixCommandPath } = await import("../src/desktop/app-identity.js");
  const root = mkdtempSync(join(homedir(), "desktop-"));
  const home = mkdtempSync(join(root, "profile-"));
  const env = { WINGMAN_HOME: "outside", WINGMAN_BIN_DIR: "outside", APPDATA: "outside", TEMP: "outside" };
  const paths = {};
  useDesktopFixture({ setPath: (key, path) => { paths[key] = path; } }, root, { home, env });
  assert.equal(env.WINGMAN_HOME, undefined);
  assert.equal(env.HOME, home);
  assert.equal(env.USERPROFILE, home);
  assert.equal(dirname(terminalCommandPath(env, "wingman")), join(root, "bin"));
  assert.equal(dirname(posixCommandPath(env, home, "wingman")), join(root, "bin"));
  for (const key of ["TMP", "TEMP", "TMPDIR"]) assert.equal(env[key], paths.temp);
  for (const path of [paths.userData, paths.desktop, paths.documents, paths.downloads, paths.temp,
    env.APPDATA, env.LOCALAPPDATA, env.XDG_DATA_HOME]) {
    assert.ok(path.startsWith(root + sep), path);
    assert.ok(statSync(path).isDirectory());
  }
});

test("the code refuses to ask for an administrator under Node's test runner", () => {
  assert.ok(process.env.NODE_TEST_CONTEXT, "node --test runs this file");
  assert.throws(() => refuseElevationUnderTests("Running as an administrator"), /a test may not ask Windows for an administrator/);
  assert.doesNotThrow(() => refuseElevationUnderTests("Running as an administrator", {}), "outside a test it asks as before");
});

test("runElevated with the real spawn refuses before it writes or starts anything", windowsOnly, async () => {
  const { runElevated } = await import("../src/update/elevate.js");
  const before = new Set(readdirSync(tmpdir()).filter((name) => name.startsWith("wingman-elevated-")));
  await assert.rejects(runElevated({ program: "cmd.exe", args: ["/c", "exit 0"], folders: { programFiles: join(tmpdir(), "no-program-files"), programData: join(tmpdir(), "no-program-data") } }),
    /a test may not ask Windows for an administrator/);
  const after = readdirSync(tmpdir()).filter((name) => name.startsWith("wingman-elevated-") && !before.has(name));
  assert.deepEqual(after, [], "no steps were written");
});

test("the administrator session refuses to start without a test's own launcher", windowsOnly, async () => {
  const elevation = await import("../src/elevation.js");
  elevation.resetElevationForTests();
  const source = readFileSync(join(ROOT, "src", "elevation.js"), "utf8");
  const start = /async function startProcessElevated\([^)]*\) \{\r?\n([^\n]*\n){0,3}/.exec(source)?.[0] ?? "";
  assert.match(start, /refuseElevationUnderTests\(/, "startProcessElevated refuses first");
});

test("the guard refuses changes under this computer's Program Files\\Wingman and ProgramData\\Wingman", windowsOnly, async t => {
  assert.ok(globalThis[guard.GUARD], "the guard is installed");
  const programFiles = guard.GUARDED_FOLDERS.find((folder) => folder.endsWith("program files\\wingman"));
  assert.ok(programFiles, guard.GUARDED_FOLDERS.join(", "));
  assert.ok(guard.GUARDED_FOLDERS.some((folder) => folder.endsWith("programdata\\wingman")));
  const fs = await import("node:fs");
  const fsPromises = await import("node:fs/promises");
  // Every call below is checked to be the guard's before it is made, and
  // names a path that does not exist: even without the guard nothing
  // existing could change.
  for (const [api, names] of [
    [fs, ["rmSync", "writeFileSync", "mkdirSync", "renameSync", "symlinkSync", "openSync", "copyFileSync"]],
    [fsPromises, ["rm", "writeFile"]],
  ]) {
    for (const name of names) assert.equal(api[name][guard.GUARD], true, `${name} is guarded`);
  }
  const absent = join(programFiles, "electron", `guard-check-${process.pid}-${Date.now()}`);
  const refused = { code: "EWINGMANGUARD" };
  assert.throws(() => fs.rmSync(absent, { force: true }), refused);
  assert.throws(() => fs.writeFileSync(join(absent, "x.txt"), "x"), refused);
  assert.throws(() => fs.mkdirSync(join(absent, "versions"), { recursive: true }), refused);
  assert.throws(() => fs.renameSync(join(tmpdir(), "guard-check-absent"), absent), refused, "a destination counts");
  assert.throws(() => fs.symlinkSync(tmpdir(), absent, "junction"), refused);
  assert.throws(() => fs.copyFileSync(join(tmpdir(), "guard-check-absent"), absent), refused, "a copy into the folder");
  // A copy only reads its source: copying the runtime out (as a test on
  // Electron's Node does with process.execPath) is not a change to it.
  assert.throws(() => fs.copyFileSync(absent, join(tmpdir(), `guard-check-copy-${process.pid}-${Date.now()}`)), (error) => error.code === "ENOENT");
  assert.throws(() => fs.openSync(absent, "w"), refused);
  await assert.rejects(async () => fsPromises.rm(absent, { force: true }), refused);
  await assert.rejects(async () => fsPromises.writeFile(absent, "x"), refused);
  assert.throws(() => fs.rmSync(absent.toUpperCase(), { force: true }), refused, "whatever the case");
  assert.throws(() => fs.rmSync(join(absent, "..", "..", "absent-app"), { force: true }), refused, "after .. is resolved");
  const runtime = join(programFiles, "electron", "win32-x64-v44.4.5-8ea7670d94e5");
  // Reading stays allowed (the pin test resolves the real runtime's path).
  assert.doesNotThrow(() => { try { statSync(runtime); } catch (error) { if (error.code === "EWINGMANGUARD") throw error; } });
  // A stand-in folder is not guarded.
  const standIn = temporaryFolder("orion guard ", t);
  fs.mkdirSync(join(standIn, "Program Files", "Wingman", "electron"), { recursive: true });
  fs.writeFileSync(join(standIn, "Program Files", "Wingman", "electron", "x"), "x");
});

test("the guard refuses a command that asks Windows for an administrator", async () => {
  const childProcess = await import("node:child_process");
  const refused = { code: "EWINGMANGUARD" };
  const script = "Start-Process -FilePath cmd.exe -Verb RunAs -WindowStyle Hidden";
  assert.throws(() => childProcess.spawnSync("powershell-that-is-never-started.exe", ["-NoProfile", "-Command", script]), refused);
  assert.throws(() => childProcess.spawn("powershell-that-is-never-started.exe", ["-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")]), refused);
  assert.throws(() => childProcess.execSync(`powershell-that-is-never-started.exe -Command "${script}"`), refused);
  const { promisify } = await import("node:util");
  assert.throws(() => promisify(childProcess.execFile)("powershell-that-is-never-started.exe", ["-Command", script]), refused);
  // A promisified execFile still resolves { stdout, stderr }.
  const { stdout } = await promisify(childProcess.execFile)(process.execPath, ["-e", "process.stdout.write('ok')"]);
  assert.equal(stdout, "ok");
});

// The lane runner loads it into every test process; CI runs the lanes.
test("every lane loads the guard", async () => {
  const { laneArguments, MACHINE_GUARD } = await import("../scripts/run-tests.js");
  assert.ok(laneArguments({ name: "main", files: [], options: [] }, [], null).includes(`--import=${MACHINE_GUARD}`));
  assert.equal(fileURLToPath(MACHINE_GUARD), join(ROOT, "test", "helpers", "machine-guard.js"));
  const ci = readFileSync(join(ROOT, ".github", "workflows", "ci.yml"), "utf8");
  for (const line of ci.split(/\r?\n/).filter((entry) => /node(\.exe)?["']? +--test|electron[^\n]*--test/i.test(entry) && !/run-tests/.test(entry))) {
    assert.match(line, /machine-guard/, `CI runs tests outside the lane runner without the guard: ${line.trim()}`);
  }
  assert.ok(relative(ROOT, fileURLToPath(MACHINE_GUARD)).startsWith("test"));
});
