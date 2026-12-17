// The boot guard (src/update/boot-guard.js): a release that fails to start
// hands over to the release before it, under the launchers installed copies
// already have.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { builtinModules } from "node:module";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  attachLaunch, beginLaunch, clearFallback, closeLaunch, EVERY_RELEASE_UPDATE_OPTIONS, fallbackInEffect, fallbackTarget, launchRecordPath, launchRelease,
  launchRole, markLaunchHealthy, readFallback, readLaunchRecord, startsNeverHealthy, updateArgumentsEveryReleaseKnows, UNHEALTHY_STARTS,
} from "../src/update/boot-guard.js";
import { folderId, homeTag, readActive, runningDir, versionPath, writeActive } from "../src/update/versions.js";
import { runningPointerText } from "../src/update/running-folder.js";
import { createUpdateController } from "../src/desktop/updates.js";
import { activateVersion, pruneVersions } from "../src/update/updater.js";

const repo = fileURLToPath(new URL("../", import.meta.url));
const HANDED_OVER = Symbol.for("wingman.bootGuard.handedOver");
const PREV = "aaaaaaaaaaaa", BAD = "bbbbbbbbbbbb", OLDER = "cccccccccccc", NEWER = "dddddddddddd";
const DEAD = 999_999_999;
const deadOnly = (pid) => pid !== DEAD && pid === process.pid;

function folder(t, prefix = "wingman-boot-guard-") {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  return directory;
}

const write = (path, text) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); };

// A complete release in versions/<commit>. main: its src/main.js; guard:
// it has a boot guard of its own (27.1 and later).
function release(install, commit, { version = "1.0.0", releasedAt = "2026-11-01T00:00:00Z", main = null, guard = false } = {}) {
  const directory = versionPath(install, commit);
  if (guard) write(join(directory, "src", "update", "boot-guard.js"), "// its boot guard\n");
  write(join(directory, "package.json"), JSON.stringify({ type: "module", version }));
  write(join(directory, "release.json"), JSON.stringify({ version, commit, releasedAt }));
  // Records what it was started with, so a test can tell which release ran.
  write(join(directory, "src", "main.js"), main ?? `export async function run(argv) { (globalThis.ranReleases ??= []).push({ commit: ${JSON.stringify(commit)}, argv }); }\n`);
  write(join(directory, ".complete"), "");
  return directory;
}

// An install folder whose stable channel runs BAD after PREV.
function install(t) {
  const root = folder(t);
  write(join(root, "src", "main.js"), "// the install folder's own copy\n");
  release(root, PREV, { version: "27.1.0", releasedAt: "2026-12-01T00:00:00Z" });
  release(root, BAD, { version: "27.2.0", releasedAt: "2026-12-10T00:00:00Z" });
  writeActive(root, { channel: "stable", stable: BAD, beta: null, previous: { stable: PREV, beta: PREV } });
  return root;
}

// launchRelease for BAD, with its start stubbed. Returns what ran.
async function launchBad(root, dataDir, argv, start, options = {}) {
  delete globalThis[HANDED_OVER];
  globalThis.ranReleases = [];
  const logs = [];
  let started = false;
  const result = await launchRelease(argv, { packageRoot: versionPath(root, BAD), dataDir, isAlive: deadOnly, pid: DEAD, parentPid: 1,
    log: (line) => logs.push(line), showNotice: async () => {}, inElectronMain: false,
    start: async (...args) => { started = true; return start(...args); }, ...options });
  const ran = globalThis.ranReleases;
  delete globalThis[HANDED_OVER];
  return { ran, logs, started, result };
}

// Under Program Files a launcher an older release installed records the
// release only where that release kept records, which users can no longer
// write (#953): the release records itself, where the running pointer says.
test("a release records itself as running where the install keeps its records; an elevated role does not", async (t) => {
  const root = install(t), dataDir = folder(t);
  const shared = join(folder(t), "running");
  mkdirSync(shared);
  writeFileSync(runningDir(root), runningPointerText({ folder: shared, id: folderId(shared) }));
  const quiet = async () => {};
  const pid = 4242_4242;
  await launchBad(root, dataDir, ["node", "main.js"], quiet, { pid });
  assert.deepEqual(JSON.parse(readFileSync(join(shared, `${pid}.json`), "utf8")), { pid, commit: BAD, install: resolve(root), home: homeTag() });
  rmSync(join(shared, `${pid}.json`));
  await launchBad(root, dataDir, ["node", "main.js", "update"], quiet, { pid });
  assert.equal(existsSync(join(shared, `${pid}.json`)), false, "the update records nothing (it may remove releases)");
});

test("src/main.js loads only Node built-ins, versions.js, entry-point.js, boot-guard.js and data-dir.js before run()", () => {
  const allowed = new Set(["src/main.js", "src/entry-point.js", "src/update/versions.js", "src/update/boot-guard.js", "src/data-dir.js"]);
  const builtins = new Set(builtinModules);
  const seen = new Set();
  const visit = (relative) => {
    if (seen.has(relative)) return;
    seen.add(relative);
    assert.ok(allowed.has(relative), `${relative} is in the launcher's static import graph`);
    const text = readFileSync(join(repo, relative), "utf8");
    for (const match of text.matchAll(/^\s*(?:import|export)\s[^;]*?\sfrom\s+["']([^"']+)["']|^\s*import\s+["']([^"']+)["']/gm)) {
      const specifier = match[1] ?? match[2];
      if (specifier.startsWith("node:") || builtins.has(specifier)) continue;
      assert.ok(specifier.startsWith("."), `${relative} imports the package ${specifier}`);
      visit(resolve(dirname(join(repo, relative)), specifier).slice(repo.length).replace(/\\/g, "/"));
    }
  };
  visit("src/main.js");
  assert.deepEqual([...seen].sort(), [...allowed].sort());
});

test("bringing the old window forward twice does not count as failed starts of a staged update", async (t) => {
  const root = install(t), dataDir = folder(t), isAlive = pid => pid === 103;
  const current = beginLaunch("desktop", { install: root, commit: PREV, pid: 103, parentPid: 1, dataDir, isAlive });
  for (const pid of [104, 105]) {
    await launchBad(root, dataDir, ["electron", "main.js", "desktop"], async () => {}, { pid, parentPid: 1, isAlive });
  }
  const beforeRestart = readLaunchRecord("desktop", { dataDir });
  const restarted = await launchBad(root, dataDir, ["electron", "main.js", "desktop"], async () => {}, { pid: 106, parentPid: 103, isAlive });
  assert.equal(restarted.started, true);
  assert.equal(readFallback({ dataDir }), null);
  assert.deepEqual(beforeRestart, current);
  assert.equal(readLaunchRecord("desktop", { dataDir }).attempts, 1);
});

for (const quit of [false, true]) {
  test(`a new primary records its release when the old one ${quit ? "quits during startup" : "finishes chats in the background"}`, async (t) => {
    const root = install(t), dataDir = folder(t), old = { install: root, commit: PREV, pid: 103, dataDir };
    const isAlive = pid => pid === old.pid;
    beginLaunch("desktop", { ...old, parentPid: 1, isAlive });
    await launchBad(root, dataDir, ["electron", "main.js", "desktop"], async () => {}, { pid: 104, parentPid: 1, isAlive });
    assert.equal(readLaunchRecord("desktop", { dataDir }).pid, old.pid);
    if (quit) closeLaunch("desktop", old);
    const attached = attachLaunch("desktop", { install: root, commit: BAD, pid: 105, dataDir, isAlive: pid => !quit && isAlive(pid) });
    assert.deepEqual([attached.pid, attached.commit, attached.attempts, attached.closedAt, attached.uncleanExit], [105, BAD, 1, null, null]);
    assert.deepEqual(readLaunchRecord("desktop", { dataDir }), attached);
  });
}

test("the launch record counts starts that never became healthy, once per launch", (t) => {
  const dataDir = folder(t);
  const where = { install: "/w", commit: BAD, dataDir };
  const first = beginLaunch("desktop", { ...where, version: "27.2.0", pid: 101, parentPid: 1, isAlive: () => false });
  assert.deepEqual([first.attempts, first.healthy, first.pid, first.version], [1, false, 101, "27.2.0"]);
  // The desktop runtime handed the start on to the launcher as Node: the same launch.
  assert.equal(beginLaunch("desktop", { ...where, pid: 102, parentPid: 101, isAlive: () => false }).attempts, 1);
  // The desktop's own process takes the record over.
  assert.equal(attachLaunch("desktop", { install: "/w", commit: BAD, pid: 103, dataDir }).pid, 103);
  // While it runs, another launch (a second window request) changes nothing.
  assert.equal(beginLaunch("desktop", { ...where, pid: 104, parentPid: 1, isAlive: (pid) => pid === 103 }).pid, 103);
  assert.equal(startsNeverHealthy(readLaunchRecord("desktop", { dataDir }), "/w", BAD, { isAlive: () => false }), false, "one start so far");
  const second = beginLaunch("desktop", { ...where, pid: 105, parentPid: 1, isAlive: () => false });
  assert.equal(second.attempts, UNHEALTHY_STARTS);
  assert.equal(startsNeverHealthy(second, "/w", BAD, { isAlive: (pid) => pid === 105 }), false, "still starting");
  assert.equal(startsNeverHealthy(second, "/w", BAD, { isAlive: () => false }), true);
  assert.equal(startsNeverHealthy(second, "/w", PREV, { isAlive: () => false }), false, "another release");
  // Healthy: the next start counts from one again.
  assert.equal(markLaunchHealthy("desktop", { install: "/w", commit: BAD, dataDir }).healthy, true);
  assert.equal(beginLaunch("desktop", { ...where, pid: 106, parentPid: 1, isAlive: () => false }).attempts, 1);
  // A new release starts its own count.
  beginLaunch("desktop", { ...where, pid: 107, parentPid: 1, isAlive: () => false });
  assert.equal(beginLaunch("desktop", { ...where, commit: NEWER, pid: 108, parentPid: 1, isAlive: () => false }).attempts, 1);
  // Records are plain JSON in <data>/run; a damaged one reads as none.
  assert.equal(launchRecordPath("desktop", dataDir), join(dataDir, "run", "desktop.json"));
  writeFileSync(launchRecordPath("desktop", dataDir), "{");
  assert.equal(readLaunchRecord("desktop", { dataDir }), null);
  assert.equal(readLaunchRecord("../x", { dataDir }), null);
});

test("the fallback is the channel's previous release, else the newest other release, else the install folder's copy", (t) => {
  const root = install(t);
  assert.deepEqual(fallbackTarget(root, BAD), { commit: PREV, directory: versionPath(root, PREV), entry: join(versionPath(root, PREV), "src", "main.js"),
    version: "27.1.0", source: "previous" });
  // A 6.4 release rewrote active.json and dropped previous: the newest other complete release.
  release(root, OLDER, { version: "6.4.0", releasedAt: "2026-10-01T00:00:00Z" });
  writeFileSync(join(root, "versions", "active.json"), JSON.stringify({ channel: "stable", stable: BAD, beta: null }));
  assert.equal(readActive(root).previous.stable, null);
  assert.deepEqual([fallbackTarget(root, BAD).commit, fallbackTarget(root, BAD).source], [PREV, "newest"]);
  // An incomplete release is never a target.
  rmSync(join(versionPath(root, PREV), ".complete"));
  assert.equal(fallbackTarget(root, BAD).commit, OLDER);
  rmSync(versionPath(root, OLDER), { recursive: true });
  const own = fallbackTarget(root, BAD);
  assert.deepEqual([own.commit, own.source, own.directory], [null, "install_folder", resolve(root)]);
  rmSync(join(root, "src"), { recursive: true });
  assert.equal(fallbackTarget(root, BAD), null);
});

test("an update handed to an older release gets only the options every release knows", () => {
  assert.deepEqual(EVERY_RELEASE_UPDATE_OPTIONS, ["--channel", "--runtime-dir", "--keep"]);
  assert.deepEqual(updateArgumentsEveryReleaseKnows(["node", "main.js", "update", "--channel", "beta", "--system-task", "--future", "1", "--keep", "abcdef1234", "--runtime-dir", "C:\\PF\\electron"]),
    ["node", "main.js", "update", "--channel", "beta", "--keep", "abcdef1234", "--runtime-dir", "C:\\PF\\electron"]);
  assert.deepEqual(updateArgumentsEveryReleaseKnows(["node", "main.js", "update", "--keep"]), ["node", "main.js", "update"]);
  assert.deepEqual(["desktop", "scheduler", "update", "uninstall", "run-job"].map((mode) => launchRole(["n", "m", mode])), ["desktop", "scheduler", "update", "uninstall", "run-job"]);
  assert.deepEqual([launchRole(["n", "m"]), launchRole(["n", "m", "--version"])], ["terminal", "other"]);
});

test("a release that throws while it starts hands over to the previous one, and the decision is kept for every role", async (t) => {
  const root = install(t), dataDir = folder(t);
  const broken = async () => { throw new Error("Cannot find module './agent.js'"); };
  const first = await launchBad(root, dataDir, ["node", "main.js"], broken);
  assert.deepEqual(first.ran, [{ commit: PREV, argv: ["node", "main.js"] }]);
  assert.match(first.logs.join("\n"), /Wingman 27\.2\.0 did not start, so Wingman 27\.1\.0 runs instead\./);
  const decision = readFallback({ dataDir });
  assert.deepEqual([decision.from, decision.to, decision.reason, decision.role, decision.noticeShown],
    [{ commit: BAD, version: "27.2.0" }, { commit: PREV, version: "27.1.0" }, "start_failed", "terminal", false]);
  // Nothing in versions/ is written: this works under Program Files too.
  assert.equal(readActive(root).stable, BAD);
  // The next launch, in any role, starts the previous release without trying this one.
  for (const argv of [["node", "main.js", "desktop"], ["node", "main.js", "scheduler", "--sign-in"], ["node", "main.js", "--version"]]) {
    const next = await launchBad(root, dataDir, argv, broken);
    assert.equal(next.started, false, argv[2]);
    assert.deepEqual(next.ran, [{ commit: PREV, argv }]);
  }
  // Without anything to fall back to, the failure is the launcher's to report.
  const lone = install(t);
  rmSync(versionPath(lone, PREV), { recursive: true });
  rmSync(join(lone, "src"), { recursive: true });
  await assert.rejects(launchBad(lone, folder(t), ["node", "main.js"], broken), /Cannot find module/);
});

test("two desktop starts that never became healthy make the next launch start the previous release", async (t) => {
  const root = install(t), dataDir = folder(t);
  const quiet = async () => {};
  for (let launch = 1; launch <= UNHEALTHY_STARTS; launch++) {
    const tried = await launchBad(root, dataDir, ["electron", "main.js", "desktop"], quiet);
    assert.deepEqual([tried.started, tried.ran], [true, []], `launch ${launch} tries the new release`);
    assert.equal(readLaunchRecord("desktop", { dataDir }).attempts, launch);
  }
  // The second launch's own hand-over (the desktop runtime starting the
  // launcher as Node, after it exited) is still that launch.
  const handedOn = await launchBad(root, dataDir, ["node", "main.js", "desktop", "--detach"], quiet, { pid: 4242, parentPid: DEAD });
  assert.deepEqual([handedOn.started, readLaunchRecord("desktop", { dataDir }).attempts], [true, UNHEALTHY_STARTS]);
  const third = await launchBad(root, dataDir, ["electron", "main.js", "desktop"], quiet);
  assert.deepEqual([third.started, third.ran.map((ran) => ran.commit)], [false, [PREV]]);
  assert.equal(readFallback({ dataDir }).reason, "unhealthy");
  attachLaunch("desktop", { install: root, commit: PREV, pid: 106, dataDir });
  assert.equal(readLaunchRecord("desktop", { dataDir }).commit, BAD, "the fallback keeps the failed starts");

  // One that became healthy is left alone.
  const healthyData = folder(t);
  await launchBad(root, healthyData, ["electron", "main.js", "desktop"], quiet);
  markLaunchHealthy("desktop", { install: root, commit: BAD, dataDir: healthyData });
  await launchBad(root, healthyData, ["electron", "main.js", "desktop"], quiet);
  const later = await launchBad(root, healthyData, ["electron", "main.js", "desktop"], quiet);
  assert.deepEqual([later.started, readFallback({ dataDir: healthyData })], [true, null]);
});

test("inside the desktop runtime's main process a failed start restarts the app into the previous release", async (t) => {
  const root = install(t), dataDir = folder(t);
  let relaunched = 0;
  const { ran, result } = await launchBad(root, dataDir, ["electron.exe", "main.js", "desktop"], async () => { throw new Error("SyntaxError in desktop"); },
    { inElectronMain: true, relaunch: async () => { relaunched++; return "relaunched"; } });
  assert.deepEqual([ran, relaunched, result], [[], 1, "relaunched"]);
  assert.equal(readFallback({ dataDir }).to.commit, PREV);
  // The desktop's own failure (reported through the hook) decides the same way.
  const hookData = folder(t);
  let hook = null;
  await launchBad(root, hookData, ["electron.exe", "main.js", "desktop"], async (_argv, hooks) => { hook = hooks.onStartFailure; });
  assert.equal(await hook(new Error("desktop/main.js threw")), true);
  assert.equal(readFallback({ dataDir: hookData }).from.commit, BAD);
});

test("an update that fails runs the previous release's update once, with the options it knows, never from the records", async (t) => {
  const root = install(t), dataDir = folder(t);
  release(root, PREV, { version: "27.1.0", releasedAt: "2026-12-01T00:00:00Z", guard: true });
  const argv = ["node", "main.js", "update", "--channel", "stable", "--future-flag", "1", "--keep", PREV];
  const failed = await launchBad(root, dataDir, argv, async () => { process.exitCode = 1; });
  assert.deepEqual(failed.ran, [{ commit: PREV, argv: ["node", "main.js", "update", "--channel", "stable", "--keep", PREV] }]);
  assert.equal(process.exitCode, undefined, "the previous release's update decides the exit code");
  assert.equal(readFallback({ dataDir }), null, "a failed update is not a decision for the other roles");
  const unloadable = await launchBad(root, dataDir, argv, async () => { throw new Error("update-cli.js did not load"); });
  assert.deepEqual(unloadable.ran.map((ran) => ran.argv.length), [7]);
  // A kept decision (in a folder this user can change) never steers an update.
  write(join(dataDir, "run", "fallback.json"), JSON.stringify({ install: root, from: { commit: BAD }, to: { commit: OLDER } }));
  const fine = await launchBad(root, dataDir, argv, async () => { process.exitCode = 0; });
  assert.deepEqual([fine.started, fine.ran], [true, []]);
  const uninstall = await launchBad(root, dataDir, ["node", "main.js", "uninstall", "--yes"], async () => "uninstalled");
  assert.deepEqual([uninstall.started, uninstall.result, uninstall.ran], [true, "uninstalled", []], "nor an uninstall");
  process.exitCode = undefined;
});

// A release before 27.1 reads the format-2 bridge, which names the release
// already running: its update would say "up to date" for one this release
// refused (#985). It gets only an update whose code does not load.
test("an update that ran and failed is not handed to a release without a boot guard", async (t) => {
  const argv = ["node", "main.js", "update", "--channel", "stable"];
  for (const setUp of [
    (root) => release(root, PREV, { version: "6.4.0" }),
    // A copy that came from 6.4: no previous release, only the install folder's own copy.
    (root) => {
      rmSync(join(versionPath(root, PREV), ".complete"));
      writeActive(root, { channel: "stable", stable: BAD, beta: null });
      write(join(root, "package.json"), JSON.stringify({ type: "module", version: "6.4.0" }));
      write(join(root, "src", "main.js"), "export async function run(argv) { (globalThis.ranReleases ??= []).push({ commit: null, argv }); }\n");
    },
  ]) {
    const root = install(t), dataDir = folder(t);
    setUp(root);
    const target = fallbackTarget(root, BAD);
    const held = await launchBad(root, dataDir, argv, async () => { process.exitCode = 1; });
    assert.deepEqual([held.started, held.ran, held.logs, process.exitCode], [true, [], [], 1], target.source);
    process.exitCode = undefined;
    // An update whose code does not load still reaches it.
    const unloadable = await launchBad(root, dataDir, argv, async () => { throw new Error("update-cli.js did not load"); });
    assert.deepEqual(unloadable.ran.map((ran) => ran.commit), [target.commit], target.source);
  }
});

// update-task (src/update/system-task.js) runs as an administrator, and a
// release before 27.1 does not have it: its failure is reported, never
// handed to the release before, and never read from the records.
test("update-task is never handed to the release before, and its failure is reported", async (t) => {
  const root = install(t), dataDir = folder(t);
  assert.equal(launchRole(["n", "m", "update-task", "on"]), "update-task");
  globalThis.ranReleases = [];
  await assert.rejects(launchBad(root, dataDir, ["node", "main.js", "update-task", "on"], async () => { throw new Error("update-task did not load"); }),
    /update-task did not load/);
  assert.deepEqual(globalThis.ranReleases, [], "no other release ran");
  assert.equal(readFallback({ dataDir }), null);
  // Exit code 1 is its own answer too.
  const failed = await launchBad(root, dataDir, ["node", "main.js", "update-task", "on"], async () => { process.exitCode = 1; });
  assert.deepEqual([failed.started, failed.ran, process.exitCode], [true, [], 1]);
  process.exitCode = undefined;
});

test("the desktop running in place of the active release says so once and offers to try it again", async (t) => {
  const root = install(t), dataDir = folder(t);
  await launchBad(root, dataDir, ["node", "main.js"], async () => { throw new Error("broken"); });
  const restarts = [];
  const controller = (options = {}) => createUpdateController({ packageRoot: versionPath(root, PREV), root, bootRecords: dataDir, env: { EDITH_NODE: "node" },
    restart: () => restarts.push(true), check: async () => ({ latest: null, available: false }), ...options });
  const first = controller();
  assert.deepEqual(first.view().fallback, { from: { version: "27.2.0", commit: BAD }, notice: true });
  assert.equal(first.view().ready, null, "restarting into the release that did not start is not offered");
  assert.equal(readFallback({ dataDir }).noticeShown, true);
  assert.equal(first.dismissFallbackNotice().fallback.notice, false);
  // The next window still knows, but shows no notice.
  assert.deepEqual(controller().view().fallback, { from: { version: "27.2.0", commit: BAD }, notice: false });
  // Try again forgets the decision and the failed starts, and restarts.
  beginLaunch("desktop", { install: root, commit: BAD, dataDir, pid: DEAD, parentPid: 1, isAlive: () => false });
  const view = controller().retryRelease();
  assert.deepEqual([restarts.length, view.fallback, readFallback({ dataDir }), readLaunchRecord("desktop", { dataDir })], [1, null, null, null]);
  assert.throws(() => controller().retryRelease(), /No release is waiting/);
  const again = await launchBad(root, dataDir, ["node", "main.js"], async () => "started");
  assert.deepEqual([again.started, again.result, again.ran], [true, "started", []], "the new release starts again");

  // Once a newer release is the active one, the old decision no longer applies.
  await launchBad(root, dataDir, ["node", "main.js"], async () => { throw new Error("broken"); });
  assert.ok(fallbackInEffect(versionPath(root, PREV), { dataDir }));
  writeActive(root, { ...readActive(root), stable: NEWER });
  assert.equal(fallbackInEffect(versionPath(root, PREV), { dataDir }), null);
  assert.ok(clearFallback({ dataDir }));
});

// Wingman 6.4's launcher (src/main.js at 6.4.0), which installed copies keep.
const LAUNCHER_6_4 = `import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isEntryPoint } from "./entry-point.js";
import { activeVersionEntry, registerRunningVersion } from "./update/versions.js";

export async function run(argv = process.argv) {
  const { runCli } = await import("./cli.js");
  return runCli(argv);
}

async function launch(argv) {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const entry = activeVersionEntry(root);
  if (!entry) return run(argv);
  let release;
  try { release = await import(pathToFileURL(entry).href); }
  catch (error) {
    console.error(\`Wingman: the installed update could not load (\${error.message}); starting the original copy.\`);
    return run(argv);
  }
  registerRunningVersion(root, resolve(entry, "..", "..").split(/[\\\\/]/).pop());
  return release.run(argv);
}

if (isEntryPoint(import.meta.url)) {
  launch(process.argv).catch((error) => {
    console.error(\`Wingman: \${error.message}\`);
    process.exitCode = 1;
  });
}
`;

// The guard's own files from this checkout, in a release whose cli.js is broken.
function guardedRelease(root, commit, cli) {
  const directory = release(root, commit, { version: "27.2.0", releasedAt: "2026-12-10T00:00:00Z", main: readFileSync(join(repo, "src", "main.js"), "utf8") });
  for (const file of ["entry-point.js", "data-dir.js", "update/versions.js", "update/boot-guard.js"]) copyFileSync(join(repo, "src", file), mkdirFor(join(directory, "src", file)));
  write(join(directory, "src", "cli.js"), cli);
  return directory;
}
const mkdirFor = (path) => { mkdirSync(dirname(path), { recursive: true }); return path; };

test("under a 6.4 launcher, a release that does not load or throws in run() ends on the previous release", (t) => {
  for (const cli of ["throw new Error('broken release');\n", "export function runCli() { throw new Error('broken start'); }\n"]) {
    const root = folder(t), home = folder(t);
    write(join(root, "package.json"), JSON.stringify({ type: "module" }));
    write(join(root, "src", "main.js"), LAUNCHER_6_4);
    copyFileSync(join(repo, "src", "entry-point.js"), join(root, "src", "entry-point.js"));
    copyFileSync(join(repo, "src", "update", "versions.js"), mkdirFor(join(root, "src", "update", "versions.js")));
    release(root, PREV, { version: "6.4.0", main: "export async function run(argv) { console.log('6.4 ran ' + JSON.stringify(argv.slice(2))); }\n" });
    guardedRelease(root, BAD, cli);
    // A 6.4 release last wrote active.json: there is no previous record.
    writeFileSync(join(root, "versions", "active.json"), JSON.stringify({ channel: "stable", stable: BAD, beta: null }));
    const run = (...args) => spawnSync(process.execPath, [join(root, "src", "main.js"), ...args], { encoding: "utf8", timeout: 60_000, windowsHide: true,
      env: { ...process.env, HOME: home, USERPROFILE: home } });
    const first = run("--version");
    assert.equal(first.status, 0, first.stderr);
    assert.equal(first.stdout.trim(), '6.4 ran ["--version"]');
    assert.match(first.stderr, /Wingman 27\.2\.0 did not start, so Wingman 6\.4\.0 runs instead\./);
    assert.equal(JSON.parse(readFileSync(join(home, ".edith", "run", "fallback.json"), "utf8")).to.commit, PREV);
    const second = run();
    assert.deepEqual([second.status, second.stdout.trim(), second.stderr], [0, "6.4 ran []", ""], "the next launch goes straight to 6.4");
    // 6.4 throws on update options it does not know: it never gets one.
    const update = run("update", "--channel", "stable", "--system-task", "--keep", PREV);
    assert.equal(update.stdout.trim(), `6.4 ran ["update","--channel","stable","--keep","${PREV}"]`);
    assert.equal(existsSync(join(root, "versions", BAD)), true);
  }
});

// An enterprise copy falls back from BAD to PREV, then the update task
// installs NEWER while the app still runs PREV. The updater (which may run
// as SYSTEM and never reads this user's records) names BAD, the release the
// channel had, as previous. When NEWER fails to start too, the guard must
// not hand over to BAD, which this user's records say does not start, while
// PREV, which does, is still installed; and the user's data stays as it was.
test("a release that fails after a fallback goes back to the release that started, not the one it fell back from", async (t) => {
  const root = install(t), dataDir = folder(t);
  write(join(dataDir, "sessions", "chat.json"), "{\"kept\":true}");
  const broken = async () => { throw new Error("Cannot find module './agent.js'"); };
  assert.deepEqual((await launchBad(root, dataDir, ["node", "main.js"], broken)).ran.map((ran) => ran.commit), [PREV]);

  release(root, NEWER, { version: "27.3.0", releasedAt: "2026-12-20T00:00:00Z" });
  activateVersion(root, "stable", { commit: NEWER, channel: "stable", version: "27.3.0" }, { resultPath: join(folder(t), "last-update.json") });
  assert.deepEqual([readActive(root).stable, readActive(root).previous.stable], [NEWER, BAD], "the updater only knows what the channel had");
  // The desktop passes the release it runs as --keep.
  pruneVersions(root, { keep: [PREV], isAlive: () => false });
  assert.ok(existsSync(versionPath(root, PREV)));
  // Another channel's newer copy is present, but the user's earlier
  // fallback has already selected a complete release from this channel.
  release(root, "abcabcabcdef", { version: "27.3.0", releasedAt: "2026-12-19T00:00:00Z" });

  const newer = await launchBad(root, dataDir, ["node", "main.js", "desktop"], broken, { packageRoot: versionPath(root, NEWER) });
  assert.deepEqual(newer.ran.map((ran) => ran.commit), [PREV]);
  const decision = readFallback({ dataDir });
  assert.deepEqual([decision.from.commit, decision.to.commit, decision.reason], [NEWER, PREV, "start_failed"]);
  // The next launch stays on PREV without trying NEWER again.
  const next = await launchBad(root, dataDir, ["node", "main.js", "desktop"], broken, { packageRoot: versionPath(root, NEWER) });
  assert.deepEqual([next.started, next.ran.map((ran) => ran.commit)], [false, [PREV]]);
  assert.equal(readFileSync(join(dataDir, "sessions", "chat.json"), "utf8"), "{\"kept\":true}", "the user's data is untouched");
  assert.ok(existsSync(versionPath(root, BAD)) && existsSync(versionPath(root, NEWER)), "nothing in versions/ is removed by the guard");

  // An elevated role never reads the records: it keeps the channel's previous release.
  assert.equal(fallbackTarget(root, NEWER).commit, BAD);
  // With PREV gone (pruned while nothing ran it), BAD is still preferred to the install folder's older copy.
  const lone = install(t), loneData = folder(t);
  await launchBad(lone, loneData, ["node", "main.js"], broken);
  release(lone, NEWER, { version: "27.3.0", releasedAt: "2026-12-20T00:00:00Z" });
  activateVersion(lone, "stable", { commit: NEWER, channel: "stable", version: "27.3.0" }, { resultPath: join(folder(t), "last-update.json") });
  pruneVersions(lone, { isAlive: () => false });
  assert.equal(existsSync(versionPath(lone, PREV)), false);
  const only = await launchBad(lone, loneData, ["node", "main.js"], broken, { packageRoot: versionPath(lone, NEWER) });
  assert.deepEqual(only.ran.map((ran) => ran.commit), [BAD]);
});
