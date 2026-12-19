// Health checks on inventory hosts: per-host baselines, scheduled jobs with
// hosts (model-free, one report with a section per host, an unreachable
// host as one failed row) and the tools that set them up. Nothing here
// reaches a remote host: the checks are stand-ins and the inventories are
// lists in memory or a hosts.json in a temp home.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTree } from "./helpers/fixture-home.js";

const windows = process.platform === "win32";
const root = mkdtempSync(join(tmpdir(), "edith-health-hosts-"));
const home = join(root, "home");
mkdirSync(home, { recursive: true });
const realEnv = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
process.env.HOME = home; process.env.USERPROFILE = home;
const health = await import("../src/health.js");
const schedule = await import("../src/schedule.js");
const scheduler = await import("../src/scheduler.js");
const hosts = await import("../src/hosts.js");
const { CONFIG_DIR } = await import("../src/constants.js");
const healthModule = await import("../src/features/health.js");
const feature = healthModule.default;
const view = await import("../src/desktop/renderer/schedule-view.js");
const { disposeScriptCheck } = await import("../src/script-check.js");
const restoreEnv = () => {
  for (const [key, value] of Object.entries(realEnv)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
};
restoreEnv();

after(() => {
  disposeScriptCheck();
  removeTree(root);
});

// A run as runHealthChecks returns it, per host: { check: status } plus
// optional items (members, stopped services...).
function fakeRun(byHost) {
  const calls = [];
  const run = async ({ remote } = {}) => {
    const host = remote?.name ?? "localhost";
    calls.push(host);
    const spec = typeof byHost === "function" ? byHost(host) : byHost[host];
    if (spec instanceof Error) throw spec;
    const results = Object.entries(spec ?? { uptime_reboot: "ok" }).map(([name, value]) => {
      const { status, items } = typeof value === "string" ? { status: value } : value;
      return { name, status, message: `${name} ${status}`, metrics: {}, ...(items ? { items } : {}) };
    });
    return { at: new Date().toISOString(), computer: host, is_admin: true, summary: health.summarize(results), results };
  };
  return { run, calls };
}

const target = (name) => ({ name, remote: { name, connect: "$__connect = @{}" } });

// ---- options, paths and history ------------------------------------------

test("job options take hosts as lowercase names and tags; jobs without hosts are unchanged", () => {
  assert.deepEqual(health.normalizeHealthJobOptions({ notify: "changes" }), { checks: null, notify: "changes" }, "no hosts key for a local job");
  assert.deepEqual(health.normalizeHealthJobOptions({ hosts: [" Web01 ", "tag:PROD", "web01"] }).hosts, ["web01", "tag:prod"]);
  for (const bad of [[], "web01", [""], ["tag:"], [7], Array.from({ length: health.MAX_JOB_HOST_ENTRIES + 1 }, (_, index) => `h${index}`)]) {
    assert.throws(() => health.normalizeHealthJobOptions({ hosts: bad }), /hosts must list/, JSON.stringify(bad));
  }
});

test("each inventory host has its own baseline file; this machine keeps baseline.json", () => {
  assert.equal(health.baselinePathFor(), health.BASELINE_PATH);
  assert.equal(health.baselinePathFor("localhost"), health.BASELINE_PATH);
  assert.equal(health.baselinePathFor("Web01"), join(health.HOST_BASELINES_DIR, "web01.json"));
  for (const bad of ["../x", "a/b", "a b", "", "x".repeat(64)]) assert.throws(() => health.baselinePathFor(bad), /Invalid host name/, bad);
  const directory = join(root, "baselines-list");
  mkdirSync(directory, { recursive: true });
  for (const name of ["web01.json", "db02.json", "localhost.json", "notes.txt", "Bad Name.json"]) writeFileSync(join(directory, name), "{}");
  assert.deepEqual(health.hostBaselineNames(directory), ["db02", "web01"]);
  assert.deepEqual(health.hostBaselineNames(join(root, "missing")), []);
});

test("history runs are told apart by host, and older entries without a host stay the local job's", () => {
  const directory = join(root, "history-hosts");
  health.appendHistory({ at: "1", job_id: "j", results: {} }, { directory });
  health.appendHistory({ at: "2", job_id: "j", host: "web01", results: {} }, { directory });
  health.appendHistory({ at: "3", job_id: "j", host: "web01", error: "unreachable" }, { directory });
  assert.equal(health.lastHistoryRun("j", { directory }).at, "1");
  assert.equal(health.lastHistoryRun("j", { directory, host: "web01" }).at, "3");
  assert.equal(health.lastHistoryRun("j", { directory, host: "web01", withResults: true }).at, "2");
  assert.equal(health.lastHistoryRun("j", { directory, host: "db02" }), null);
});

// ---- the scheduled runner --------------------------------------------------

test("a job with hosts reports per host, compares each with its own baseline and previous run, and an unreachable host is one row", async () => {
  const historyDir = join(root, "history-job-hosts");
  const baselineDir = join(root, "baselines-job");
  const localBaselinePath = join(root, "local-baseline.json");
  const job = { id: "hosts1", name: "Prod health", kind: "health", health: health.normalizeHealthJobOptions({ hosts: ["tag:prod", "db02"] }) };
  // web01 has a baseline with one member of the local Administrators group.
  health.saveBaseline({ at: "2026-11-01T00:00:00Z", computer: "web01", results: [{ name: "local_admins", status: "ok", message: "1 member", items: ["CORP\\admin"] }] },
    health.baselinePathFor("web01", { directory: baselineDir }));
  let resolved = [target("web01"), target("web02"), { name: "db02", error: "unknown host db02. Use host_list to see names and tags." }];
  const resolveHosts = async (entries) => { assert.deepEqual(entries, ["tag:prod", "db02"]); return resolved; };
  const reports = [];
  const writeOutput = ({ text }) => { reports.push(text); return { path: join(root, `hosts-report-${reports.length}.md`) }; };
  const options = { resolveHosts, writeOutput, historyDir, baselineDir, baselinePath: localBaselinePath };

  // web02's WinRM connection is refused: every check fails to run.
  const first = fakeRun({
    web01: { local_admins: { status: "ok", items: ["CORP\\admin", "CORP\\intruder"] }, disk_space: "ok" },
    web02: { local_admins: "error", disk_space: "error" },
  });
  const one = await health.runScheduledHealth(job, { ...options, runChecks: first.run });
  assert.deepEqual(first.calls.sort(), ["web01", "web02"]);
  assert.equal(one.outcome, "Finished");
  assert.deepEqual(one.sections.map((section) => section.host), ["web01", "web02", "db02"], "in the job's order");
  assert.equal(one.sections[0].reference, "baseline (2026-11-01T00:00:00Z)");
  assert.match(one.sections[1].error, /local_admins error/);
  assert.deepEqual(one.health.hosts, { total: 3, unreachable: 2 });
  assert.deepEqual(one.health.summary, { ok: 2, warn: 0, fail: 0, error: 2, skipped: 0 });
  const lines = one.changes.map((change) => change.message);
  assert.ok(lines.some((line) => /^web01: local_admins: .*CORP\\intruder/.test(line)), lines.join("\n"));
  assert.ok(lines.includes("db02: could not be checked (unknown host db02. Use host_list to see names and tags.)"));
  assert.ok(lines.some((line) => line.startsWith("web02: could not be checked")));
  assert.match(one.notify, /change\(s\): web01: local_admins/);
  assert.equal(one.health.report_path, join(root, "hosts-report-1.md"));
  assert.match(reports[0], /^# Health check: Prod health\n/);
  assert.match(reports[0], /- Hosts: 3 \(2 could not be checked\)/);
  assert.match(reports[0], /## web01\n\n- Computer: web01[\s\S]*### Changes\n\n- local_admins: /);
  assert.match(reports[0], /## db02\n\n- Could not be checked: unknown host db02/);
  // History: one entry per host, in a folder of the host's own.
  const recorded = (host) => {
    const directory = health.hostHistoryDir(host, historyDir);
    return readdirSync(directory).flatMap((name) => JSON.parse(readFileSync(join(directory, name), "utf8")).runs);
  };
  assert.deepEqual(["web01", "web02", "db02"].map((host) => recorded(host).map((run) => [run.host, Boolean(run.results), Boolean(run.error)])),
    [[["web01", true, false]], [["web02", false, true]], [["db02", false, true]]]);
  assert.deepEqual(readdirSync(historyDir), ["hosts"], "the day files other jobs share are untouched");
  assert.equal(health.hostHistoryDir("web01", historyDir), join(historyDir, "hosts", "web01"));
  assert.equal(health.hostHistoryDir("tag:empty", historyDir), join(historyDir, "hosts", "_tag-empty"), "no host name starts with _");
  assert.equal(health.hostHistoryDir("../../x", historyDir), join(historyDir, "hosts", "_-x"));

  // Nothing changed, and the hosts that were down are still down: no notification.
  const same = await health.runScheduledHealth(job, { ...options, runChecks: first.run });
  assert.equal(same.changes.length, 0, same.changes.map((change) => change.message).join("\n"));
  assert.equal(same.notify, null);
  assert.match(same.sections[0].reference, /^previous run/);

  // web02 answers again and db02 is back in the inventory.
  resolved = [target("web01"), target("web02"), target("db02")];
  const third = await health.runScheduledHealth(job, { ...options, runChecks: fakeRun({
    web01: { local_admins: { status: "ok", items: ["CORP\\admin", "CORP\\intruder"] }, disk_space: "fail" },
    web02: { local_admins: "ok", disk_space: "ok" },
    db02: { disk_space: "warn" },
  }).run });
  const thirdLines = third.changes.map((change) => change.message);
  assert.ok(thirdLines.includes("web01: disk_space: ok → fail (disk_space fail)"), thirdLines.join("\n"));
  assert.ok(thirdLines.includes("web02: could be checked again"));
  assert.ok(thirdLines.includes("db02: could be checked again"));
  assert.ok(thirdLines.includes("db02: disk_space: warn (disk_space warn)"), "a host checked for the first time reports its problems");
  assert.equal(third.sections[2].reference, "nothing (first run)");
  assert.ok(third.sections[0].baselineChanges.some((change) => change.message.includes("CORP\\intruder")), "drift from the baseline is listed beside the previous run's changes");
  assert.deepEqual(third.health.hosts, { total: 3, unreachable: 0 });
});

test("a job whose hosts all fail needs attention, and notify: failures counts an unreachable host", async () => {
  const historyDir = join(root, "history-all-down");
  const job = { id: "down1", name: "Down", kind: "health", health: health.normalizeHealthJobOptions({ hosts: ["web01"], notify: "failures" }) };
  const options = { historyDir, baselineDir: join(root, "none"), baselinePath: join(root, "none.json"),
    resolveHosts: () => [target("web01")], runChecks: fakeRun({ web01: new Error("WinRM cannot complete the operation") }).run };
  const down = await health.runScheduledHealth(job, options);
  assert.equal(down.outcome, "Needs attention");
  const emptyTag = await health.runScheduledHealth({ ...job, id: "down3" }, { ...options, resolveHosts: () => [{ name: "tag:empty", error: "no host has tag:empty" }] });
  assert.match(emptyTag.notify, /tag:empty: could not be checked \(no host has tag:empty\)/, "an entry that names no host is a row too");
  assert.match(down.notify, /web01: could not be checked \(WinRM cannot complete the operation\)/);
  const again = await health.runScheduledHealth(job, options);
  assert.ok(again.notify, "still down: a failures policy keeps notifying");
  const quiet = await health.runScheduledHealth({ ...job, id: "down2", health: { ...job.health, notify: "changes" } }, options);
  assert.ok(quiet.notify, "first run: the outage is a change");
  assert.equal((await health.runScheduledHealth({ ...job, id: "down2", health: { ...job.health, notify: "changes" } }, options)).notify, null);
});

test("a job checks at most MAX_JOB_HOSTS hosts and says which it left out", async () => {
  const many = Array.from({ length: health.MAX_JOB_HOSTS + 2 }, (_, index) => target(`h${index}`));
  const checks = fakeRun(() => ({ uptime_reboot: "ok" }));
  const result = await health.runScheduledHealth({ id: "many", name: "Many", kind: "health", health: { hosts: ["tag:all"], notify: "changes" } },
    { historyDir: join(root, "history-many"), baselineDir: join(root, "none"), resolveHosts: () => many, runChecks: checks.run });
  assert.equal(checks.calls.length, health.MAX_JOB_HOSTS);
  assert.equal(result.sections.length, health.MAX_JOB_HOSTS + 2);
  assert.match(result.sections.at(-1).error, /at most 30 hosts; split the hosts between jobs/);
  assert.deepEqual(result.health.hosts, { total: health.MAX_JOB_HOSTS + 2, unreachable: 2 });
});

test("a job with hosts without a way to reach them fails clearly instead of checking this machine", async () => {
  await assert.rejects(health.runScheduledHealth({ id: "x", name: "X", health: { hosts: ["web01"] } }, { historyDir: join(root, "history-x") }), /not available here/);
});

// ---- the feature: targets, assessment, tools, job kind ---------------------

const winHost = (name, extra = {}) => hosts.normalizeHost({ name, address: `${name}.corp.example`, ...extra });
const inventory = [winHost("web01", { tags: ["prod"] }), winHost("web02", { tags: ["prod"], production: true, auth: "credential" }),
  hosts.normalizeHost({ name: "lin01", address: "lin01.corp.example", transport: "ssh", tags: ["prod"] })];

test("a job's hosts resolve one entry at a time: this machine, WinRM hosts, and an error row for anything else", () => {
  const targets = healthModule.healthJobTargets(["localhost", "tag:prod", "web01", "gone01", "tag:empty"], { inventory });
  assert.deepEqual(targets.map((entry) => entry.name), ["localhost", "web01", "web02", "lin01", "gone01", "tag:empty"]);
  assert.equal(targets[0].remote, undefined, "this machine runs locally");
  assert.match(targets[1].remote.connect, /ComputerName = 'web01\.corp\.example'/);
  assert.match(targets[2].remote.connect, /Import-Clixml/, "stored credentials come from the inventory's DPAPI store");
  assert.ok(!JSON.stringify(targets).includes("password"));
  assert.match(targets[3].error, /lin01 uses ssh; this needs a WinRM \(Windows\) host/);
  assert.match(targets[4].error, /unknown host gone01/);
  assert.match(targets[5].error, /no host has tag:empty/);
});

test("scheduling or baselining hosts gets health_check_run's assessment of the hosts", async () => {
  const reading = { name: "svc", command: "(Get-Service Spooler).Status", expect: { match: "Running" } };
  const parse = async () => ({ available: true, ok: true, commands: [{ name: "Get-Service", resolved: "Get-Service", elements: [{ kind: "argument", value: "Spooler", constant: true }] }], dynamic: [] });
  const assess = (args) => healthModule.assessHealthRun(args, { hosts: inventory, customChecks: [reading], parse });
  assert.equal(await assess({ hosts: ["localhost"], checks: ["svc"] }), null);
  assert.equal(await assess({ hosts: ["web01"], checks: ["uptime_reboot"] }), null, "built-in checks only: no prompt is forced");
  const production = await assess({ hosts: ["tag:prod"], checks: ["svc"] });
  assert.ok(production.policy.reasons.some((reason) => /production host.*web02/.test(reason)), "a production host asks first");
  assert.match((await assess({ hosts: ["nope"] })).blocked.error, /unknown host nope/);
  assert.equal(feature.assess.health_schedule, healthModule.assessHealthRun);
  assert.equal(feature.assess.health_baseline, healthModule.assessHealthRun);
});

test("health_schedule with hosts creates a model-free health job; unknown hosts are refused when scheduling", () => {
  mkdirSync(CONFIG_DIR, { recursive: true });
  process.env.HOME = home; process.env.USERPROFILE = home;
  try {
    for (const entry of inventory) hosts.addHost(entry);
    const scheduled = feature.handlers.health_schedule({ schedule: "every 4h", hosts: ["tag:prod", "WEB01"], name: "Prod watch" });
    assert.equal(scheduled.action, "health_scheduled", scheduled.error);
    assert.deepEqual(scheduled.hosts, ["tag:prod", "web01"]);
    const job = schedule.findJob(scheduled.id);
    assert.equal(job.kind, "health");
    assert.deepEqual(job.health.hosts, ["tag:prod", "web01"]);
    assert.match(job.prompt, /on tag:prod, web01; notify on changes\. Runs directly without a model\./);
    assert.match(feature.handlers.health_schedule({ schedule: "every 4h", hosts: ["web09"] }).error, /unknown host web09/);
    assert.match(feature.handlers.health_schedule({ schedule: "every 4h", hosts: ["tag:none"] }).error, /no host has tag:none/);
    const local = feature.handlers.health_schedule({ schedule: "every 4h" });
    assert.equal(schedule.findJob(local.id).health.hosts, undefined, "a local job is stored as before");
    const definition = feature.definitions.find((entry) => entry.function.name === "health_schedule").function;
    assert.equal(definition.parameters.properties.hosts.type, "array");
    assert.ok(feature.definitions.find((entry) => entry.function.name === "health_baseline").function.parameters.properties.host);
  } finally { restoreEnv(); }
});

test("a baseline saved for one host is what health_check_run on that host compares with", async () => {
  const baselineDir = join(root, "baselines-tool");
  const before = fakeRun({ web01: { local_admins: { status: "ok", items: ["CORP\\admin"] }, disk_space: "ok", time_sync: "error" } });
  const saved = await healthModule.hostBaselines([target("web01"), { name: "gone01", error: "unknown host gone01" }], { checks: ["local_admins"] }, { runChecks: before.run, baselineDir });
  assert.equal(saved.action, "baselines_saved");
  assert.equal(saved.saved, 1);
  assert.equal(saved.results[0].path, join(baselineDir, "web01.json"));
  assert.deepEqual(saved.results[0].not_saved, ["time_sync: time_sync error"], "a check that could not run is not part of the baseline");
  assert.deepEqual(saved.results[1], { host: "gone01", error: "unknown host gone01" });
  assert.equal(health.readBaseline(join(baselineDir, "web01.json")).computer, "web01");
  assert.equal(existsSync(health.BASELINE_PATH), false, "this machine's baseline is untouched");

  const after = fakeRun({ web01: { local_admins: { status: "ok", items: ["CORP\\admin", "CORP\\new"] }, disk_space: "fail" }, web02: { disk_space: "ok" } });
  const checked = await healthModule.healthOnHosts([target("web01"), target("web02")], {}, { runChecks: after.run, baselineDir });
  const [web01, web02] = checked.results;
  assert.match(web01.baseline.created_at, /^\d{4}-/);
  assert.ok(web01.baseline.changes.some((change) => change.check === "local_admins" && change.added?.includes("CORP\\new")), JSON.stringify(web01.baseline.changes));
  assert.ok(web01.baseline.changes.some((change) => change.check === "disk_space" && change.type === "new_failure"));
  assert.equal(web02.baseline, undefined, "a host without a baseline is not compared");
  assert.equal(checked.note, undefined);
  const unrequested = await healthModule.healthOnHosts([target("web01")], { compare_baseline: false }, { runChecks: after.run, baselineDir });
  assert.equal(unrequested.results[0].baseline, undefined);
  const none = await healthModule.hostBaselines([target("web03")], {}, { runChecks: fakeRun({ web03: { disk_space: "error" } }).run, baselineDir });
  assert.equal(none.action, "baselines_not_saved");
  assert.match(none.results[0].error, /No check produced a usable result/);
});

test("health_check_list names the hosts that have a baseline", () => {
  health.saveBaseline({ at: "2026-11-02T00:00:00Z", computer: "web01", results: [{ name: "uptime_reboot", status: "ok", message: "ok" }] }, health.baselinePathFor("web01"));
  assert.deepEqual(feature.handlers.health_check_list().host_baselines, ["web01"]);
});

test("the Schedule page keeps and shows a job's hosts", () => {
  const kept = healthModule.healthJobSummary({ at: "a", summary: { ok: 1 }, changes: 0, change_lines: [], report_path: null, hosts: { total: 3, unreachable: 1 } });
  assert.deepEqual(kept.hosts, { total: 3, unreachable: 1 });
  assert.equal(healthModule.healthJobSummary({ summary: {} }).hosts, undefined);
  assert.match(view.healthOptionsText({ kind: "health", health: { checks: null, notify: "changes", hosts: ["tag:prod", "db02"] } }),
    /^Checks: all checks\. Hosts: tag:prod, db02\. Notifies when something changes\./);
  assert.match(view.healthOptionsText({ kind: "health", health: { checks: null, notify: "changes" } }), /^Checks: all checks\. Notifies/);
});

test("a job with hosts runs in the scheduler with no model: this machine and an unknown host", { skip: !windows && "the Windows admin pack is loaded only on Windows", timeout: 240_000 }, async () => {
  process.env.HOME = home; process.env.USERPROFILE = home;
  let job;
  try {
    // Scheduling refuses an unknown host, so this job is written as a
    // hosts.json edit would leave it: a host that has since been removed.
    job = schedule.addJob({ name: "Hosts smoke", schedule: "every 1h", prompt: "Health checks on localhost, removed01", kind: "health",
      health: health.normalizeHealthJobOptions({ checks: ["uptime_reboot"], notify: "always", hosts: ["localhost", "removed01"] }), workspace: root });
  } finally { restoreEnv(); }
  let agentRequested = false;
  const notifications = [];
  const result = await scheduler.runJobHere(job.id, {
    createAgent: () => { agentRequested = true; throw new Error("health jobs must not create an agent"); },
    notify: async (message) => { notifications.push(message); },
  });
  assert.equal(agentRequested, false);
  assert.equal(result.sessionId, null);
  assert.equal(result.outcome, "Finished", result.error);
  assert.deepEqual(result.health.hosts, { total: 2, unreachable: 1 });
  assert.equal(notifications.length, 1);
  const record = readFileSync(result.runRecord, "utf8");
  assert.match(record, /## localhost/);
  assert.match(record, /## removed01\n\n- Could not be checked: unknown host removed01/);
  assert.ok(existsSync(result.health.report_path));
});
