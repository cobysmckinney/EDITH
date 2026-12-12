// "Wingman closed unexpectedly" (#774): the boot guard's launch record says
// whether the last run ended cleanly, the desktop reports an unclean end
// once (one incident pack, one notice), and crash dumps stay on this
// computer, ten kept, listed in packs by name and size only.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixtureHome, temporaryFolder } from "./helpers/fixture-home.js";

const fixture = fixtureHome("unclean-exit", { env: { EDITH_LOG: "1", WINGMAN_HOME: "" } });
const { beginLaunch, closeLaunch, launchRecordPath, launchRelease, noteLaunchAlive, readLaunchRecord, takeUncleanExit } =
  await import("../src/update/boot-guard.js");
const { CRASH_REPORTER_OPTIONS, MAX_CRASH_DUMPS, listCrashDumps, pruneCrashDumps, startCrashDumps } = await import("../src/crash-dumps.js");
const { lastEventNames, reportUncleanExit, uptimeMs } = await import("../src/desktop/unclean-exit.js");
const { buildDebugPack, describeDebugPack, readDebugPackFile } = await import("../src/debug.js");
const { CRASH_DIR, DEBUG_DIR } = await import("../src/constants.js");
const { uncleanExitDetail, uncleanExitHeadline } = await import("../src/desktop/renderer/unclean-exit-view.js");

const INSTALL = join(fixture.root, "install");
const DEAD = 999_999_991, LIVE = 999_999_992;
const alive = (pid) => pid === LIVE;
const launch = (dataDir, pid, options = {}) => beginLaunch("desktop", { install: INSTALL, version: "27.1.0", pid, parentPid: 1, dataDir,
  isAlive: alive, now: new Date("2026-12-11T13:40:00Z"), ...options });
const own = (dataDir, pid) => ({ install: INSTALL, pid, dataDir });

test("a run that never quit cleanly is kept in the next launch's record and taken once", (t) => {
  const dataDir = temporaryFolder("wingman-unclean-", t);
  assert.equal(launch(dataDir, DEAD).uncleanExit, null, "the first launch has nothing before it");
  noteLaunchAlive("desktop", { ...own(dataDir, DEAD), run: "0a1b2c3d", now: new Date("2026-12-11T14:02:00Z") });
  // That process is killed: nothing says it closed. The next launch finds it.
  const next = launch(dataDir, 4242, { now: new Date("2026-12-11T14:05:00Z") });
  assert.deepEqual(next.uncleanExit, { started: "2026-12-11T13:40:00.000Z", seenAt: "2026-12-11T14:02:00.000Z", version: "27.1.0", healthy: false, run: "0a1b2c3d" });
  assert.equal(next.closedAt, null);
  // Only the record's own process takes it, and only once.
  assert.equal(takeUncleanExit("desktop", own(dataDir, 5555)), null);
  assert.equal(takeUncleanExit("desktop", own(dataDir, 4242)).seenAt, "2026-12-11T14:02:00.000Z");
  assert.equal(takeUncleanExit("desktop", own(dataDir, 4242)), null);
  assert.equal(readLaunchRecord("desktop", { dataDir }).uncleanExit, null);
});

test("a clean quit, a live process and a record from before the notice are never reported", (t) => {
  const dataDir = temporaryFolder("wingman-unclean-", t);
  launch(dataDir, DEAD);
  assert.equal(closeLaunch("desktop", own(dataDir, 77)), null, "another process cannot close it");
  assert.equal(readLaunchRecord("desktop", { dataDir }).closedAt, null);
  assert.ok(Date.parse(closeLaunch("desktop", own(dataDir, DEAD)).closedAt));
  assert.equal(launch(dataDir, 4242).uncleanExit, null, "closed cleanly");
  // A shutdown that was cancelled after it closed the record: still alive, so open again.
  closeLaunch("desktop", own(dataDir, 4242));
  assert.equal(noteLaunchAlive("desktop", own(dataDir, 4242)).closedAt, null);

  // Another release still running (an update started while chats finish) is not an unclean end.
  const running = temporaryFolder("wingman-unclean-", t);
  launch(running, LIVE, { install: join(fixture.root, "older") });
  assert.equal(launch(running, 4242).uncleanExit, null);

  // A record written before 27.1's notice has no closedAt: not judged.
  const older = temporaryFolder("wingman-unclean-", t);
  mkdirSync(join(older, "run"), { recursive: true });
  writeFileSync(launchRecordPath("desktop", older), JSON.stringify({ role: "desktop", install: INSTALL, commit: null, pid: DEAD,
    started: "2026-12-10T10:00:00Z", attempts: 1, healthy: true, healthyAt: "2026-12-10T10:00:31Z" }));
  assert.equal(readLaunchRecord("desktop", { dataDir: older }).closedAt, undefined);
  assert.equal(launch(older, 4242).uncleanExit, null);
});

// The tray host (#775, #776): a second sign-in start (--hidden) while it
// runs, and its idle restart into a staged update (updates.restart(), whose
// quit closes the record), are never an unclean end.
test("the tray host's second hidden start and its idle restart into an update are never reported", (t) => {
  const dataDir = temporaryFolder("wingman-unclean-", t);
  launch(dataDir, LIVE);
  // Another `desktop --hidden` start of the same release while the host runs leaves its record alone.
  const second = launch(dataDir, 4242);
  assert.equal(second.pid, LIVE);
  assert.equal(second.uncleanExit, null);
  // The idle restart starts the staged release while the host is still quitting...
  const updated = launch(dataDir, 4343, { commit: "cccccccccccc", now: new Date("2026-12-11T15:00:00Z") });
  assert.equal(updated.uncleanExit, null, "the host is still alive");
  // ...and the host's own clean quit afterwards does not close the new release's record.
  assert.equal(closeLaunch("desktop", own(dataDir, LIVE)), null);
  assert.equal(readLaunchRecord("desktop", { dataDir }).closedAt, null);

  // The host had already quit (its record closed) when the new release started.
  const quitFirst = temporaryFolder("wingman-unclean-", t);
  launch(quitFirst, DEAD);
  closeLaunch("desktop", own(quitFirst, DEAD));
  assert.equal(launch(quitFirst, 4444, { commit: "cccccccccccc" }).uncleanExit, null);
});

test("the record's release that the boot guard fell back from is not reported as the last run", (t) => {
  const dataDir = temporaryFolder("wingman-unclean-", t);
  const commit = "bbbbbbbbbbbb";
  beginLaunch("desktop", { install: INSTALL, commit, pid: DEAD, parentPid: 1, dataDir, isAlive: alive });
  writeFileSync(join(dataDir, "run", "fallback.json"), JSON.stringify({ install: INSTALL, from: { commit, version: "27.2.0" },
    to: { commit: "aaaaaaaaaaaa", version: "27.1.0" }, reason: "unhealthy", role: "desktop", at: "2026-12-11T10:00:00Z", noticeShown: true }));
  assert.equal(launch(dataDir, 4242, { commit: "aaaaaaaaaaaa" }).uncleanExit, null);
});

test("a launcher's hand-on to its own child keeps what it found", (t) => {
  const dataDir = temporaryFolder("wingman-unclean-", t);
  launch(dataDir, DEAD);
  launch(dataDir, 600);
  const child = launch(dataDir, 601, { parentPid: 600 });
  assert.equal(child.pid, 601);
  assert.equal(child.uncleanExit.started, "2026-12-11T13:40:00.000Z");
});

test("a copy that is not a versioned release records its desktop launches, and only those", async (t) => {
  const dataDir = temporaryFolder("wingman-unclean-", t);
  const packageRoot = join(fixture.root, "checkout");
  mkdirSync(packageRoot, { recursive: true });
  const started = [];
  const start = async (argv) => { started.push(argv[2]); };
  await launchRelease(["node", "main.js", "scheduler"], { packageRoot, dataDir, start, pid: DEAD, parentPid: 1, isAlive: alive });
  assert.equal(readLaunchRecord("desktop", { dataDir }), null);
  await launchRelease(["electron", "main.js", "desktop"], { packageRoot, dataDir, start, pid: DEAD, parentPid: 1, isAlive: alive });
  const record = readLaunchRecord("desktop", { dataDir });
  assert.deepEqual([record.commit, record.pid, record.closedAt, started], [null, DEAD, null, ["scheduler", "desktop"]]);
  await launchRelease(["electron", "main.js", "desktop"], { packageRoot, dataDir, start, pid: 4242, parentPid: 1, isAlive: alive });
  assert.ok(readLaunchRecord("desktop", { dataDir }).uncleanExit, "the killed one before it is found");
});

test("the desktop reports an unclean end once, with names and times only, and words the notice", () => {
  const previous = { started: "2026-12-11T13:40:00.000Z", seenAt: "2026-12-11T14:02:00.000Z", version: "27.1.0", healthy: true, run: "0a1b2c3d" };
  assert.equal(uptimeMs(previous), 22 * 60_000);
  const events = [{ run: "0a1b2c3d", event: "tool_started" }, { run: "ffffffff", event: "other_run" },
    ...Array.from({ length: 12 }, (_, index) => ({ run: "0a1b2c3d", event: `step_${index}` }))];
  assert.deepEqual(lastEventNames("0a1b2c3d", events), Array.from({ length: 10 }, (_, index) => `step_${index + 2}`));
  assert.deepEqual(lastEventNames(null, events), []);

  const recorded = [], reported = [];
  const notice = reportUncleanExit(previous, { restored: true, events: () => events,
    record: (event, fields) => recorded.push({ event, fields }),
    report: (kind, fields) => { reported.push({ kind, fields }); return join("somewhere", "wingman-debug-x-incident-previous_run_unclean.txt"); },
    packs: () => { throw new Error("not needed"); } });
  assert.deepEqual(notice, { at: "2026-12-11T14:02:00.000Z", pack: "wingman-debug-x-incident-previous_run_unclean.txt", restored: true });
  assert.deepEqual(recorded.map((entry) => [entry.event, entry.fields.duration_ms, entry.fields.outcome]), [["previous_run_unclean", 22 * 60_000, "started"]]);
  assert.deepEqual(reported.map((entry) => entry.kind), ["previous_run_unclean"]);
  assert.equal(reported[0].fields.previousRun.lastEvents.length, 10);

  // A pack that was not saved (throttled, log off): Details opens the newest one, if any.
  const unsaved = reportUncleanExit(previous, { events: () => [], record: () => {}, report: () => null, packs: () => [{ name: "newest.txt" }] });
  assert.deepEqual([unsaved.pack, unsaved.restored], ["newest.txt", false]);

  const today = new Date(2026, 11, 11, 18, 0);
  const at = new Date(2026, 11, 11, 14, 2);
  assert.match(uncleanExitHeadline({ at: at.toISOString() }, today), /^Wingman closed unexpectedly at .*2.*\.$/);
  assert.doesNotMatch(uncleanExitHeadline({ at: at.toISOString() }, today), / on /);
  assert.match(uncleanExitHeadline({ at: at.toISOString() }, new Date(2026, 11, 13)), /^Wingman closed unexpectedly on .+ at .+\.$/);
  assert.equal(uncleanExitHeadline({ at: "never" }), "Wingman closed unexpectedly.");
  assert.equal(uncleanExitDetail({ restored: true }), "Your chats were restored.");
  assert.equal(uncleanExitDetail({ restored: false }), "");
});

test("the incident pack keeps the run's facts and dump names and sizes, never anything else", () => {
  mkdirSync(join(CRASH_DIR, "reports"), { recursive: true });
  writeFileSync(join(CRASH_DIR, "reports", "0b3c5d7e-1111-2222-3333-444455556666.dmp"), Buffer.alloc(2048, 7));
  const pack = buildDebugPack({ incident: { kind: "previous_run_unclean", phase: "desktop", previousRun: {
    started: "2026-12-11T13:40:00.000Z", seenAt: "2026-12-11T14:02:00.000Z", version: "27.1.0", healthy: false, run: "0a1b2c3d",
    lastEvents: ["tool_started", "C:\\Users\\someone\\secret.txt", "main_stall"], install: "C:\\Program Files\\Wingman", message: "private" } } });
  assert.deepEqual(pack.previous_run, { started: "2026-12-11T13:40:00.000Z", last_seen: "2026-12-11T14:02:00.000Z", uptime_s: 1320,
    version: "27.1.0", healthy: false, run: "0a1b2c3d", last_events: ["tool_started", "main_stall"] });
  assert.deepEqual(pack.crash_dumps.map(({ name, bytes }) => ({ name, bytes })), [{ name: "0b3c5d7e-1111-2222-3333-444455556666.dmp", bytes: 2048 }]);
  assert.deepEqual(Object.keys(pack.crash_dumps[0]).sort(), ["at", "bytes", "name"]);
  const text = JSON.stringify(pack);
  assert.doesNotMatch(text, /secret|Program Files|private/);
  assert.ok(!text.includes(Buffer.alloc(8, 7).toString("base64")), "never a dump's bytes");
  const described = describeDebugPack(pack);
  assert.match(described, /Last run: {2}started \S+, last seen \S+ \(up 1320 s\), Wingman 27\.1\.0, had not finished starting, run 0a1b2c3d; last events: tool_started, main_stall/);
  assert.match(described, /Crashes: {3}1 in the data folder \(0b3c5d7e-1111-2222-3333-444455556666\.dmp 2 kB\); kept on this computer, never in a pack/);
});

test("a real report saves one incident pack that reads back", () => {
  const packs = () => { try { return readdirSync(DEBUG_DIR); } catch { return []; } };
  const before = packs().length;
  const notice = reportUncleanExit({ started: "2026-12-11T13:40:00.000Z", seenAt: "2026-12-11T13:41:00.000Z", version: null, healthy: false, run: null },
    { events: () => [] });
  const saved = packs().filter((name) => name.endsWith("incident-previous_run_unclean.txt"));
  assert.equal(saved.length, 1);
  assert.equal(notice.pack, saved[0]);
  assert.equal(packs().length, before + 1);
  assert.equal(readDebugPackFile(join(DEBUG_DIR, saved[0])).previous_run.uptime_s, 60);
});

test("crash dumps are local only: ten kept, the reporter never uploads, nothing reaches the network", (t) => {
  const directory = temporaryFolder("wingman-crashes-", t);
  mkdirSync(join(directory, "reports"));
  mkdirSync(join(directory, "new"));
  writeFileSync(join(directory, "new", "being-written.dmp"), "x");
  for (let index = 0; index < MAX_CRASH_DUMPS + 1; index++) {
    const path = join(directory, "reports", `dump-${String(index).padStart(2, "0")}.dmp`);
    writeFileSync(path, "x".repeat(index + 1));
    writeFileSync(path.replace(/\.dmp$/, ".meta"), "m");
    const at = new Date(Date.UTC(2026, 11, 1, 0, index));
    utimesSync(path, at, at);
  }
  assert.equal(listCrashDumps(directory).length, MAX_CRASH_DUMPS);
  assert.equal(listCrashDumps(directory)[0].name, "dump-10.dmp", "newest first");
  // The eleventh dump removes the oldest, with its note; one being written is left alone.
  assert.equal(pruneCrashDumps(directory), 1);
  const kept = readdirSync(join(directory, "reports"));
  assert.ok(!kept.includes("dump-00.dmp") && !kept.includes("dump-00.meta"));
  assert.ok(kept.includes("dump-01.dmp") && kept.includes("dump-10.dmp"));
  assert.deepEqual(readdirSync(join(directory, "new")), ["being-written.dmp"]);

  // The reporter: the dump folder is set first, uploads are off and there is no address to send to.
  const calls = [];
  const fetches = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (...args) => { fetches.push(args); throw new Error("no network in this test"); };
  try {
    const started = startCrashDumps({ directory: join(directory, "fresh"),
      app: { setPath: (name, value) => calls.push(["setPath", name, value]) },
      crashReporter: { start: (options) => calls.push(["start", options]) } });
    assert.equal(started, true);
  } finally { globalThis.fetch = realFetch; }
  assert.deepEqual(calls, [["setPath", "crashDumps", join(directory, "fresh")], ["start", { uploadToServer: false }]]);
  assert.deepEqual(CRASH_REPORTER_OPTIONS, { uploadToServer: false });
  assert.equal(fetches.length, 0);
  const failed = [];
  assert.equal(startCrashDumps({ directory, app: { setPath() {} }, crashReporter: { start() { throw new Error("unsupported"); } }, record: (error) => failed.push(error) }), false);
  assert.equal(failed.length, 1);
  // Neither module can send anything: no network module, no fetch, no address.
  for (const file of ["src/crash-dumps.js", "src/desktop/unclean-exit.js"]) {
    const source = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
    assert.doesNotMatch(source, /node:(?:http|https|net|tls|dgram)|from ['"](?:http|https|net)['"]|\bfetch\(|submitURL|https?:\/\//, file);
  }
});
