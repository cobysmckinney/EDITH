// Feature module: recurring health checks with baselines (core in ../health.js).
import {
  runHealthChecks, readBaseline, saveBaseline, diffResults, defineCustomCheck, healthCatalog, normalizeHealthJobOptions,
  runScheduledHealth, selectChecks, DEFAULT_THRESHOLDS, NOTIFY_POLICIES, BASELINE_PATH, baselinePathFor, hostBaselineNames,
  normalizeHostEntries, LOCAL_HOST, MAX_JOB_HOST_ENTRIES, editionChangeNote,
} from "../health.js";
import { addJob } from "../schedule.js";
import { remoteTargets, assessRemoteCommand, connectScript } from "../remote.js";
import { mapLimit } from "../map-limit.js";
import { toolDefinition } from "./tool-definition.js";
import { resolveTargets, readHosts, isLocalHostName } from "../hosts.js";
import { checkRemoteCall } from "../remote-approval.js";
import { DATA_DIR_LABEL } from "../data-dir.js";

const CHECKS_PARAM = { type: "array", items: { type: "string" }, maxItems: 50, description: "Check names from health_check_list. Default: all built-in and custom checks." };
const THRESHOLDS_PARAM = {
  type: "object", additionalProperties: false,
  description: "Optional threshold overrides; anything omitted uses the defaults listed by health_check_list.",
  properties: Object.fromEntries(Object.keys(DEFAULT_THRESHOLDS).map((key) => [key, { type: "number", minimum: 0 }])),
};

const definition = toolDefinition;

const definitions = [
  definition("health_check_run",
    "Run read-only health checks on this Windows machine and return status (ok/warn/fail/error/skipped), metrics and a message per check: disk space, memory/page file, CPU, uptime and pending reboot, last Windows Update, stopped automatic services, expiring certificates, critical/error events, time sync, local Administrators members, firewall, Defender, BitLocker, AD replication (domain controllers only), physical disk health, plus custom checks. Checks that need administrator rights are skipped with needs_admin. By default also reports changes against the saved baseline.",
    { checks: CHECKS_PARAM, compare_baseline: { type: "boolean", description: "Compare with the baseline saved by health_baseline for this machine or each host (default true)." }, thresholds: THRESHOLDS_PARAM,
      host: { type: "string", description: "Run the same read-only checks on an inventory host (WinRM) or every host with tag:<tag>; results per host. Default this machine. Custom checks follow run_remote's rules there: production hosts ask the user first." } }),
  definition("health_baseline",
    `Run health checks and save the results as the known-good baseline (${DATA_DIR_LABEL}/health/baseline.json; with host, one per inventory host in ${DATA_DIR_LABEL}/health/baselines). Later runs report drift against it: new failures, recoveries, admin group membership changes, newly stopped services, certificates newly in the expiry window. With checks, only those entries are updated.`,
    { checks: CHECKS_PARAM, thresholds: THRESHOLDS_PARAM,
      host: { type: "string", description: "Save the baseline of an inventory host (WinRM), or of every host with tag:<tag>. Default this machine." } }),
  definition("health_check_define",
    "Define or replace a custom read-only health check: a PowerShell command plus an expectation. The command is parsed: one the safety classifier flags, or that uses a cmdlet or program not known to be read-only, .NET write methods or file redirection, is refused. Optionally schedule it right away.",
    {
      name: { type: "string", description: "Lowercase name, e.g. sql-service or backup-age." },
      command: { type: "string", maxLength: 4000, description: "Read-only PowerShell, e.g. (Get-Service MSSQLSERVER).Status, or ... | ConvertTo-Json for json_path checks." },
      expect: {
        type: "object", additionalProperties: false, description: "All given conditions must hold; default exit_code 0.",
        properties: {
          exit_code: { type: "integer", description: "Expected exit code ($LASTEXITCODE; 1 if the command threw)." },
          match: { type: "string", description: "Case-insensitive regular expression the output must match." },
          json_path: { type: "string", description: "Path into JSON output, e.g. Status or items[0].Count." },
          op: { type: "string", enum: ["eq", "ne", "gt", "gte", "lt", "lte", "contains", "exists", "not_exists"] },
          value: { type: "string", description: "Comparison value (numbers compare numerically)." },
          severity: { type: "string", enum: ["warn", "fail"], description: "Status when the expectation fails (default fail)." },
        },
      },
      description: { type: "string", maxLength: 200 },
      schedule: { type: "string", description: "Optional: also schedule this check (same formats as schedule_task), notifying on changes." },
    }, ["name", "command"]),
  definition("health_check_list", "List available health checks (built-in and custom), the default thresholds, and whether a baseline exists."),
  definition("health_schedule",
    "Schedule recurring health checks. They run directly in Wingman's scheduler with no model and no API cost, save a report and history, and show a notification per the notify policy: changes (default; only when something changed since the previous run), failures (any check failed) or always. Confirm the schedule with the user first.",
    {
      schedule: { type: "string", description: "Local time. Cron \"minute hour day month weekday\" (\"0 7 * * *\" = daily 7:00), \"every 4h\", or \"at 2026-09-26 09:00\"." },
      checks: CHECKS_PARAM,
      notify: { type: "string", enum: NOTIFY_POLICIES, description: "When to show a notification (default changes)." },
      name: { type: "string", description: "Name shown in the schedule and notifications (default \"Health check\")." },
      thresholds: THRESHOLDS_PARAM,
      hosts: { type: "array", items: { type: "string" }, maxItems: MAX_JOB_HOST_ENTRIES,
        description: "Inventory hosts to check over WinRM: names and/or tag:<tag> (tags resolve at each run). Default this machine. Each host is compared with its own previous run and baseline; one report covers them all." },
    }, ["schedule"]),
];
// Subagents never change Wingman's baselines, checks or schedules (src/features/index.js).
for (const entry of definitions) if (["health_baseline", "health_check_define", "health_schedule"].includes(entry.function.name)) entry.subagents = false;

function describeOptions({ checks, notify, hosts }) {
  return `Health checks (${checks ? checks.join(", ") : "all checks"})${hosts ? ` on ${hosts.join(", ")}` : ""}; notify on ${notify}. Runs directly without a model.`;
}

// The hosts a scheduled job names, resolved now: this machine, inventory
// hosts with their WinRM connection, or an error row. Each entry resolves on
// its own, so a host removed from the inventory or an empty tag is one
// failed row and the other hosts still run. `inventory` replaces hosts.json
// (tests).
export function healthJobTargets(entries, { inventory } = {}) {
  const targets = [];
  const add = (target) => { if (!targets.some((known) => known.name === target.name)) targets.push(target); };
  let hosts = inventory;
  for (const entry of entries ?? []) {
    if (isLocalHostName(entry)) { add({ name: LOCAL_HOST }); continue; }
    let matched;
    try { hosts ??= readHosts(); matched = resolveTargets([entry], hosts); }
    catch (error) { add({ name: entry, error: error.message }); continue; }
    for (const host of matched) {
      try { add({ name: host.name, remote: { name: host.name, connect: connectScript(host) } }); }
      catch (error) { add({ name: host.name, error: error.message }); }
    }
  }
  return targets;
}

// The entries a health_schedule call gives, checked against the inventory
// now (an unknown name or a tag no host has is refused); tags still resolve
// again at every run.
function checkedHostEntries(hosts) {
  if (hosts === undefined) return undefined;
  const entries = normalizeHostEntries(hosts);
  const remote = entries.filter((entry) => !isLocalHostName(entry));
  if (remote.length) resolveTargets(remote);
  return entries;
}

function scheduleHealth({ name, schedule, checks, notify, thresholds, hosts }) {
  const health = normalizeHealthJobOptions({ checks, notify, thresholds, hosts: checkedHostEntries(hosts) });
  const job = addJob({ name: typeof name === "string" && name.trim() ? name : "Health check", schedule, prompt: describeOptions(health), kind: "health", health });
  return { id: job.id, name: job.name, schedule: job.schedule, next_run_at: job.next_run_at, checks: health.checks ?? "all", notify: health.notify,
    ...(health.hosts ? { hosts: health.hosts } : {}) };
}

// The comparison of a run with the baseline saved at `path`, for a result.
function baselineComparison(run, path) {
  let baseline;
  try { baseline = readBaseline(path); } catch (error) { return { error: error.message }; }
  if (!baseline) return null;
  const note = editionChangeNote(baseline, run);
  return { created_at: baseline.created_at, ...(note ? { note } : {}),
    changes: diffResults(baseline.checks, run.results).map(({ check, type, message, added, removed }) => ({ check, type, message, added, removed })) };
}

// health_check_run on inventory hosts: the same checks run remotely
// (Invoke-Command), a few hosts at a time, one result per host, each
// compared with that host's own baseline when one is saved.
export async function healthOnHosts(targets, args, { signal, runChecks = runHealthChecks, baselineDir } = {}) {
  const results = await mapLimit(targets, 4, async (target) => {
    if (target.error) return { host: target.name, error: target.error };
    try {
      const run = await runChecks({ checks: args.checks, thresholds: args.thresholds, signal, ...(target.remote ? { remote: target.remote } : {}) });
      const baseline = args.compare_baseline === false ? null : baselineComparison(run, baselinePathFor(target.remote ? target.name : LOCAL_HOST, baselineDir ? { directory: baselineDir } : {}));
      return { host: target.name, ...run, ...(baseline ? { baseline } : {}) };
    } catch (error) { return { host: target.name, error: error.message }; }
  });
  return { hosts: results.length, results };
}

const refusal = (error) => ({ blocked: { error, not_executed: true } });

// Approval-time check of health_check_run with `host` (null for this
// machine). A custom check is a command someone defined, so on inventory
// hosts it gets run_remote's policies: a read-only host and an unattended run
// refuse one that is not read-only, and production hosts and a large fan-out
// always ask. Built-in checks are Wingman's own fixed read-only scripts and run
// without a prompt, like host_facts and event_log_query.
// `hosts`, `customChecks` and `parse` replace the inventory, checks.json and
// PowerShell's parser (tests).
// health_baseline takes `host` the same way, and health_schedule `hosts` (a
// list): scheduling checks on production hosts asks like running them does.
async function assessHealthInventory(args = {}, { headless = false, signal, hosts, customChecks, parse } = {}) {
  const entries = (args.hosts !== undefined ? [].concat(args.hosts) : [args.host])
    .filter((entry) => entry !== undefined && entry !== null && entry !== "" && !isLocalHostName(entry));
  if (!entries.length) return null;
  let inventory, names, custom;
  try {
    inventory = hosts ?? readHosts();
    // Checks only run on WinRM hosts; the others report an error per host.
    names = resolveTargets(entries, inventory).filter((host) => host.transport === "winrm").map((host) => host.name);
    custom = selectChecks(args.checks, customChecks).custom;
  } catch (error) { return refusal(`Not executed: ${error.message}`); }
  if (!names.length || !custom.length) return null;
  let combined = null;
  for (const check of custom) {
    const assessment = await assessRemoteCommand({ hosts: names, command: check.command }, { headless, signal, hosts: inventory, ...(parse ? { parse } : {}) });
    if (assessment.blocked) {
      return refusal(`${String(assessment.blocked.error).replace(/this command is/g, `the custom check ${check.name} is`)} Name the checks to run with checks, or correct ${check.name} with health_check_define.`);
    }
    combined = combined ? { ...combined, findings: [...combined.findings, ...assessment.findings] } : assessment;
  }
  return combined;
}

export function assessHealthRun(args = {}, options = {}, executing = false) {
  if (!args.host || isLocalHostName(args.host)) return assessHealthInventory(args, options);
  return checkRemoteCall(args, [args.host], assessHealthInventory, options, { executing });
}

async function healthCheckRun(args = {}, { signal, headless } = {}) {
  // Defense in depth: the dispatcher already assessed this call.
  const assessment = await assessHealthRun(args, { headless: headless?.() === true, signal }, true);
  if (assessment?.blocked) return assessment.blocked;
  if (args.host !== undefined) {
    let targets;
    try { targets = remoteTargets(args.host, assessment?.hosts); } catch (error) { return { error: error.message }; }
    if (targets.length !== 1 || targets[0].remote || targets[0].error) return healthOnHosts(targets, args, { signal });
  }
  let run;
  try { run = await runHealthChecks({ checks: args.checks, thresholds: args.thresholds, signal }); }
  catch (error) { return { error: error.message }; }
  const result = { ...run };
  if (args.compare_baseline !== false) {
    let baseline = null;
    try { baseline = readBaseline(); } catch (error) { result.baseline = { error: error.message }; }
    if (baseline) result.baseline = { created_at: baseline.created_at, changes: diffResults(baseline.checks, run.results).map(({ check, type, message, added, removed }) => ({ check, type, message, added, removed })) };
    else if (!result.baseline) result.baseline = { note: "No baseline saved yet; health_baseline records one for drift detection." };
  }
  return result;
}

// Saves one computer's run as its baseline (at `path`). Checks that could
// not run are left out, so they keep what the baseline had.
function savedBaselineResult(run, path) {
  const usable = run.results.filter((result) => result.status !== "error");
  if (!usable.length) return { error: "No check produced a usable result; the baseline was not changed.", results: run.results };
  const baseline = saveBaseline({ ...run, results: usable }, path);
  return { action: "baseline_saved", path, created_at: baseline.created_at, summary: run.summary, checks: usable.map((result) => `${result.name}: ${result.status}`),
    ...(usable.length < run.results.length ? { not_saved: run.results.filter((result) => result.status === "error").map((result) => `${result.name}: ${result.message}`) } : {}) };
}

// health_baseline with host: each host's baseline is its own file.
export async function hostBaselines(targets, args, { signal, runChecks = runHealthChecks, baselineDir } = {}) {
  const results = await mapLimit(targets, 4, async (target) => {
    if (target.error) return { host: target.name, error: target.error };
    try {
      const run = await runChecks({ checks: args.checks, thresholds: args.thresholds, signal, ...(target.remote ? { remote: target.remote } : {}) });
      return { host: target.name, ...savedBaselineResult(run, baselinePathFor(target.remote ? target.name : LOCAL_HOST, baselineDir ? { directory: baselineDir } : {})) };
    } catch (error) { return { host: target.name, error: error.message }; }
  });
  const saved = results.filter((result) => result.action === "baseline_saved").length;
  return { action: saved ? "baselines_saved" : "baselines_not_saved", saved, hosts: results.length, results };
}

async function healthBaseline(args = {}, { signal, headless } = {}) {
  // Defense in depth, as for health_check_run.
  const assessment = await assessHealthRun(args, { headless: headless?.() === true, signal }, true);
  if (assessment?.blocked) return assessment.blocked;
  if (args.host !== undefined) {
    let targets;
    try { targets = remoteTargets(args.host, assessment?.hosts); } catch (error) { return { error: error.message }; }
    if (targets.length !== 1 || targets[0].remote || targets[0].error) return hostBaselines(targets, args, { signal });
  }
  try {
    const run = await runHealthChecks({ checks: args.checks, thresholds: args.thresholds, signal });
    return savedBaselineResult(run, BASELINE_PATH);
  } catch (error) { return { error: error.message }; }
}

async function healthCheckDefine(args = {}, { signal } = {}) {
  try {
    const { check, replaced } = await defineCustomCheck({ name: args.name, command: args.command, expect: args.expect, description: args.description }, undefined, { signal });
    const result = { action: replaced ? "check_replaced" : "check_defined", name: check.name, expect: check.expect };
    if (args.schedule !== undefined) {
      // The check is already saved; a bad schedule must not report it as failed.
      try { result.scheduled = scheduleHealth({ name: `Health: ${check.name}`, schedule: args.schedule, checks: [check.name], notify: "changes" }); }
      catch (error) { result.schedule_error = `The check was saved but not scheduled: ${error.message}`; }
    }
    return result;
  } catch (error) { return { error: error.message }; }
}

function healthCheckList() {
  let baseline = null;
  try { baseline = readBaseline(); } catch {}
  const hostBaselineList = hostBaselineNames();
  return { checks: healthCatalog(), thresholds: DEFAULT_THRESHOLDS, baseline: baseline ? { created_at: baseline.created_at, checks: Object.keys(baseline.checks) } : null,
    ...(hostBaselineList.length ? { host_baselines: hostBaselineList } : {}) };
}

function healthSchedule(args = {}) {
  try { return { action: "health_scheduled", ...scheduleHealth(args), note: "Runs while Wingman is open or `npm start scheduler` is running; no model is used." }; }
  catch (error) { return { error: error.message }; }
}

// Scheduled health jobs (kind "health") run their checks in the scheduler
// directly: no agent, no model request (see jobKinds in ./index.js). A job
// with hosts reaches them over WinRM with the inventory's stored
// credentials; its checks are the same read-only ones (custom checks are
// tested again as read-only when they run).
async function runHealthJob(job, { writeOutput } = {}) {
  const { outcome, markdown, notify, health } = await runScheduledHealth(job, { writeOutput, resolveHosts: (entries) => healthJobTargets(entries) });
  const counts = Object.entries(health.summary).filter(([, count]) => count).map(([status, count]) => `${count} ${status}`).join(", ");
  return { outcome, reply: markdown, notify, summary: [counts, ...health.change_lines].join("\n"), result: { health } };
}

// The bounded, display-only part of a health job result kept on the job
// (the Schedule page shows it). The result comes from the job process.
export function healthJobSummary(health) {
  if (!health || typeof health !== "object") return null;
  const summary = {};
  for (const status of ["ok", "warn", "fail", "error", "skipped"]) summary[status] = Number.isSafeInteger(health.summary?.[status]) ? health.summary[status] : 0;
  return { at: typeof health.at === "string" ? health.at : null, summary, changes: Number.isSafeInteger(health.changes) ? health.changes : 0,
    change_lines: Array.isArray(health.change_lines) ? health.change_lines.filter((line) => typeof line === "string").slice(0, 5).map((line) => line.slice(0, 200)) : [],
    report_path: typeof health.report_path === "string" ? health.report_path : null,
    ...(Number.isSafeInteger(health.hosts?.total) ? { hosts: { total: health.hosts.total, unreachable: Number.isSafeInteger(health.hosts.unreachable) ? health.hosts.unreachable : 0 } } : {}) };
}

// A health job's options as the desktop Schedule page shows them.
function healthOptionsView(options) {
  const value = options && typeof options === "object" ? options : {};
  return { checks: Array.isArray(value.checks) ? value.checks.filter((name) => typeof name === "string") : null,
    notify: ["changes", "always", "failures"].includes(value.notify) ? value.notify : "changes",
    ...(Array.isArray(value.hosts) ? { hosts: value.hosts.filter((name) => typeof name === "string").slice(0, 50) } : {}) };
}

export default {
  name: "health",
  present: {
    health_check_run: { label: "Running health checks" }, health_baseline: { label: "Saving health baseline" },
    health_check_define: { label: "Defining health check" }, health_check_list: { label: "Listing health checks" },
    health_schedule: { label: "Scheduling health checks" },
  },
  platforms: ["win32"],
  definitions,
  readOnly: ["health_check_run", "health_check_list"],
  group: {
    id: "health",
    title: "Health checks and monitoring",
    summary: "Load for questions about this machine's health (disk, memory, updates, reboot, services, certificates, " +
      "Defender, BitLocker), to record a known-good baseline, define custom checks, or schedule monitoring.",
  },
  handlers: {
    health_check_run: healthCheckRun,
    health_baseline: healthBaseline,
    health_check_define: healthCheckDefine,
    health_check_list: healthCheckList,
    health_schedule: healthSchedule,
  },
  assess: { health_check_run: assessHealthRun, health_baseline: assessHealthRun, health_schedule: assessHealthRun },
  jobKinds: {
    health: {
      label: "Health check",
      evidence: "health check job (no model; results from read-only checks)",
      run: runHealthJob,
      keep: (result) => ({ last_health: healthJobSummary(result?.health) }),
      listed: (job) => (job.last_health ? { last_health: { summary: job.last_health.summary, changes: job.last_health.changes } } : {}),
      view: (job) => ({ health: healthOptionsView(job.health), lastHealth: job.last_health ?? null }),
    },
  },
  guidance: "System health: use health_check_run for questions about this machine's health (disk, memory, updates, reboot, services, certificates, events, time, firewall, Defender, BitLocker, disks); offer health_baseline to record a known-good state and health_schedule for ongoing monitoring (runs without a model).",
};
