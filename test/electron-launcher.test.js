// #565: on Windows Orion runs on the desktop runtime's own Node.js. The
// shortcuts start electron.exe with the launcher (src/main.js), which then
// runs in Electron's main process (src/desktop/electron-launcher.js); the
// edith command runs it as Node, reading keys from the console
// (src/console-input.js).
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDesktop, runInElectronMain } from "../src/desktop/electron-launcher.js";
import { asNodeEnvironment, insideElectronMain, isElectronExecutable, samePath } from "../src/launcher-executable.js";
import { terminalInput, releaseTerminalInput } from "../src/console-input.js";
import { desktopEnvironment, preparedDesktopRuntime, relaunchCommand } from "../src/desktop/launch.js";
import { LAUNCHED_AT_ENV } from "../src/desktop/launch-timings.js";
import { warmMachineFolders } from "../src/windows-system.js";
import { temporaryFolder } from "./helpers/fixture-home.js";

const electron = join("C:", "Users", "me", "AppData", "Local", "edith-electron", "win32-x64-v44.4.5-8ea7670d94e5", "electron.exe");
const launcher = join("C:", "Users", "me", "AppData", "Local", "Programs", "Orion", "src", "main.js");

function folder(t) {
  return temporaryFolder("orion-electron-launcher-", t);
}

function recordingSpawn(spawned) {
  return (file, args, options) => {
    spawned.push({ file, args, options });
    const child = new EventEmitter();
    child.unref = () => {};
    return child;
  };
}

test("the desktop runtime is told apart from Node.js, and run as Node only where it is", () => {
  assert.equal(isElectronExecutable(electron), true);
  assert.equal(isElectronExecutable("/opt/electron/electron"), true);
  assert.equal(isElectronExecutable(join("C:", "Program Files", "nodejs", "node.exe")), false);
  assert.equal(isElectronExecutable(null), false);
  assert.equal(asNodeEnvironment(electron, { A: "1" }).ELECTRON_RUN_AS_NODE, "1");
  assert.equal(asNodeEnvironment("node", { A: "1" }).ELECTRON_RUN_AS_NODE, undefined);
  assert.equal(insideElectronMain({ versions: { electron: "44.4.5" }, type: "browser" }), true);
  assert.equal(insideElectronMain({ versions: { electron: "44.4.5" } }), false, "run as Node");
  assert.equal(insideElectronMain({ versions: {} , type: "browser" }), false);
});

test("two names of one file are the same path; different files are not", (t) => {
  const base = folder(t);
  const file = join(base, "electron.exe");
  writeFileSync(file, "x");
  assert.equal(samePath(file, file.toUpperCase()), true);
  assert.equal(samePath(file, join(base, ".", "electron.exe")), true);
  assert.equal(samePath(file, join(base, "other.exe")), false);
});

test("in the runtime it was started with, the desktop starts in this process", async () => {
  const env = { ELECTRON_RUN_AS_NODE: "1" };
  let imported = 0;
  const result = await startDesktop([electron, launcher, "desktop"], { runtime: electron, execPath: electron, env, now: () => 1234,
    importMain: async () => { imported++; }, spawnChild: () => { throw new Error("nothing is spawned"); } });
  assert.equal(result, "here");
  assert.equal(imported, 1);
  assert.equal(env[LAUNCHED_AT_ENV], "1234");
  assert.equal(env.EDITH_NODE, electron, "the desktop starts the launcher with this runtime again");
  assert.equal(env.ELECTRON_RUN_AS_NODE, undefined);
});

test("the warm-up starts just before the main module and never holds it up", async () => {
  const options = { runtime: electron, execPath: electron, spawnChild: () => { throw new Error("nothing is spawned"); } };
  for (const warmup of [() => new Promise(() => {}), () => Promise.reject(new Error("no reg.exe")), () => { throw new Error("broken"); }]) {
    const order = [];
    const result = await startDesktop([electron, launcher, "desktop"], { ...options, env: {},
      warmup: () => { order.push("warmup"); return warmup(); }, importMain: async () => { order.push("main"); } });
    assert.equal(result, "here");
    assert.deepEqual(order, ["warmup", "main"]);
  }
  // Handed over to another runtime: this process starts nothing more.
  let warmed = 0;
  await startDesktop([electron, launcher, "desktop"], { ...options, runtime: null, env: {}, spawnChild: recordingSpawn([]),
    warmup: () => { warmed++; }, importMain: async () => assert.fail("not here") });
  assert.equal(warmed, 0);
});

test("another runtime, or one not unpacked yet, is left to the launcher run as Node", async () => {
  for (const runtime of [join("C:", "other", "electron.exe"), null]) {
    const spawned = [];
    let imported = 0;
    const result = await startDesktop([electron, launcher, "desktop"], { runtime, execPath: electron, env: { PATH: "x" },
      importMain: async () => { imported++; }, spawnChild: recordingSpawn(spawned) });
    assert.equal(result, "handed-over");
    assert.equal(imported, 0);
    assert.deepEqual(spawned.map(({ file, args }) => [file, args]), [[electron, [launcher, "desktop", "--detach"]]]);
    assert.equal(spawned[0].options.env.ELECTRON_RUN_AS_NODE, "1");
    assert.equal(spawned[0].options.detached, true);
  }
});

test("in Electron's main process every mode ends with the app quitting or a window", async () => {
  const exits = [];
  const app = { exit: (code) => exits.push(code) };
  // The sign-in entry's scheduler: the same command, as Node, on its own.
  const spawned = [];
  await runInElectronMain([electron, launcher, "scheduler", "--detach", "--sign-in"], { app, spawnChild: recordingSpawn(spawned), execPath: electron, env: {} });
  assert.deepEqual(spawned.map(({ file, args }) => [file, args]), [[electron, [launcher, "scheduler", "--detach", "--sign-in"]]]);
  assert.equal(spawned[0].options.env.ELECTRON_RUN_AS_NODE, "1");
  assert.equal(spawned[0].options.windowsHide, true);
  assert.deepEqual(exits, [0]);
  // The desktop in this process: the app keeps running.
  await runInElectronMain([electron, launcher, "desktop"], { app, runtime: electron, execPath: electron, env: {}, importMain: async () => {} });
  assert.deepEqual(exits, [0]);
  // A failure is shown, and the app quits.
  const shown = [];
  await runInElectronMain([electron, launcher, "desktop"], { app, runtime: electron, execPath: electron, env: {},
    importMain: async () => { throw new Error("broken release"); }, showFailure: (error) => shown.push(error.message) });
  assert.deepEqual(shown, ["broken release"]);
  assert.deepEqual(exits, [0, 1]);
  // With a release to fall back to (the boot guard), the app starts again
  // instead, in a fresh process that runs it; nothing is shown.
  const relaunches = [], failures = [];
  const restartable = { ...app, relaunch: () => relaunches.push(true) };
  await runInElectronMain([electron, launcher, "desktop"], { app: restartable, runtime: electron, execPath: electron, env: {},
    importMain: async () => { throw new Error("broken release"); }, showFailure: (error) => shown.push(error.message),
    onStartFailure: async (error) => { failures.push(error.message); return true; } });
  assert.deepEqual([failures, relaunches, shown, exits], [["broken release"], [true], ["broken release"], [0, 1, 0]]);
  // Without one, the failure is shown as before.
  await runInElectronMain([electron, launcher, "desktop"], { app: restartable, runtime: electron, execPath: electron, env: {},
    importMain: async () => { throw new Error("still broken"); }, showFailure: (error) => shown.push(error.message), onStartFailure: async () => false });
  assert.deepEqual([relaunches.length, shown.at(-1), exits.at(-1)], [1, "still broken", 1]);
});

test("the pinned runtime counts as ready only when unpacked and verified; EDITH_ELECTRON_PATH as it is", (t) => {
  const base = folder(t);
  assert.equal(preparedDesktopRuntime({ platform: "linux", env: {} }), undefined, "no pinned runtime there");
  assert.equal(preparedDesktopRuntime({ platform: "win32", arch: "x64", env: {}, cacheDirectory: base }), null);
  const explicit = join(base, "electron.exe");
  writeFileSync(explicit, "x");
  assert.equal(preparedDesktopRuntime({ platform: "win32", arch: "x64", env: { EDITH_ELECTRON_PATH: explicit } }), explicit);
  assert.equal(preparedDesktopRuntime({ platform: "win32", arch: "x64", env: { EDITH_ELECTRON_PATH: join(base, "missing.exe") } }), null);
});

test("on Windows the desktop knows the runtime as the program that runs the launcher", () => {
  const env = desktopEnvironment(electron, { launchedAt: 5, env: { ELECTRON_RUN_AS_NODE: "1" }, platform: "win32", execPath: "node.exe" });
  assert.equal(env.EDITH_NODE, electron);
  assert.equal(env.ELECTRON_RUN_AS_NODE, undefined, "the desktop starts as Electron");
  assert.equal(env[LAUNCHED_AT_ENV], "5");
  assert.equal(desktopEnvironment(electron, { env: {}, platform: "linux", execPath: "/usr/bin/node" }).EDITH_NODE, "/usr/bin/node");
});

test('"Restart to update" with the runtime runs the launcher as Node, which starts the active release\'s runtime', () => {
  const [file, args, options] = relaunchCommand({ node: electron, root: join("C:", "Orion"), cwd: () => tmpdir(), env: { PATH: "x" } });
  assert.equal(file, electron);
  assert.deepEqual(args, [join("C:", "Orion", "src", "main.js"), "desktop", "--detach"]);
  assert.equal(options.env.ELECTRON_RUN_AS_NODE, "1");
  assert.equal(options.env.PATH, "x");
  // From the tray, the new release starts hidden in it too (#776), on the same runtime.
  const [hiddenFile, hiddenArgs] = relaunchCommand({ node: electron, root: join("C:", "Orion"), hidden: true, cwd: () => tmpdir(), env: { PATH: "x" } });
  assert.equal(hiddenFile, electron);
  assert.deepEqual(hiddenArgs, [join("C:", "Orion", "src", "main.js"), "desktop", "--detach", "--hidden", "--tray-restart"]);
});

test("the sign-in entry's --hidden goes along when the desktop is left to another runtime", async () => {
  const spawned = [];
  const result = await startDesktop([electron, launcher, "desktop", "--hidden"], { runtime: join("C:", "other", "electron.exe"), execPath: electron,
    env: { PATH: "x" }, importMain: async () => assert.fail("not here"), spawnChild: recordingSpawn(spawned) });
  assert.equal(result, "handed-over");
  assert.deepEqual(spawned[0].args, [launcher, "desktop", "--detach", "--hidden"]);
});

test("the terminal reads the console's own input where the runtime's stdin is not a TTY", () => {
  const tty = { isTTY: true }, notTty = { isTTY: false }, console = { isCharacterDevice: () => true }, pipe = { isCharacterDevice: () => false };
  const opened = [];
  class ReadStream { constructor(fd) { opened.push(fd); this.isTTY = true; } destroy() { this.destroyed = true; } }
  const options = { stdout: tty, platform: "win32", versions: { electron: "44.4.5" }, stat: () => console, open: () => 7, ReadStream };
  assert.equal(terminalInput({ ...options, stdin: tty }), tty, "a real TTY stays");
  assert.equal(terminalInput({ ...options, stdin: notTty, stat: () => pipe }), notTty, "piped input stays");
  assert.equal(terminalInput({ ...options, stdin: notTty, platform: "linux" }), notTty);
  assert.equal(terminalInput({ ...options, stdin: notTty, versions: {} }), notTty, "Node.js itself");
  assert.equal(terminalInput({ ...options, stdin: notTty, stdout: notTty }), notTty, "output is not a console");
  const stream = terminalInput({ ...options, stdin: notTty });
  assert.ok(stream instanceof ReadStream);
  assert.deepEqual(opened, [7]);
  assert.equal(terminalInput({ ...options, stdin: notTty }), stream, "opened once");
  releaseTerminalInput(stream);
  assert.equal(stream.destroyed, true);
  assert.equal(terminalInput({ ...options, stdin: notTty, open: () => { throw new Error("no console"); } }), notTty);
});

// Last in this file: it uses up this process's one warm-up.
test("a stand-in main module starts no warm-up of its own", async () => {
  await startDesktop([electron, launcher, "desktop"], { runtime: electron, execPath: electron, env: {}, importMain: async () => {} });
  // Had the launcher started the real one, this would not ask again.
  const asked = [];
  const runAsync = (program, args, options, done) => { asked.push(args[1]); done(new Error("not this time")); };
  assert.equal(await warmMachineFolders({ runAsync, platform: "win32", windows: "C:\\Windows" }), false);
  assert.equal(asked.length, 2);
});
