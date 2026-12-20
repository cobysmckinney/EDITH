// Recurring health checks: a catalog of read-only Windows checks that return
// structured results, user-defined custom checks, a saved baseline, a
// bounded run history and the change detection used by scheduled "health"
// jobs. Nothing here calls a model; scheduled health jobs run these checks
// directly in the job's child process.
//
// Each check result: { name, status, message, metrics, items? }
//   status: ok | warn | fail | error | skipped
//   "skipped" means the check could not apply here: it needs administrator
//   rights (needs_admin: true), the feature is absent, or not a domain
//   controller. Skipped is never a failure.
//   items: stable identities (members, stopped services, expiring certs...)
//   compared against the baseline/previous run to report drift.
import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { hostname } from "node:os";
import { CONFIG_DIR } from "./constants.js";
import { defineStore, jsonObjectParser, readJsonOr } from "./core/store.js";
import { HOST_NAME_PATTERN } from "./hosts.js";
import { mapLimit } from "./map-limit.js";
import { runPowerShellJson } from "./powershell-json.js";
import { fetchEvents, groupEvents } from "./windows-events.js";
import { readOnlyCommandProblem, powerShellReadOnlyProblem } from "./read-only-commands.js";
import { PS_IS_ADMIN, pendingRebootReasons, LOCAL_ADMIN_MEMBERS } from "./windows-probes.js";

export const HEALTH_DIR = join(CONFIG_DIR, "health");
export const BASELINE_PATH = join(HEALTH_DIR, "baseline.json");
const CUSTOM_CHECKS_PATH = join(HEALTH_DIR, "checks.json");
export const HISTORY_DIR = join(HEALTH_DIR, "history");
// Baselines of inventory hosts, one file per host (this machine keeps BASELINE_PATH).
export const HOST_BASELINES_DIR = join(HEALTH_DIR, "baselines");
const HISTORY_RETENTION_DAYS = 90;
export const LOCAL_HOST = "localhost";
// Inventory host names (src/hosts.js HOST_NAME_PATTERN).
// A job lists at most this many entries (names or tag:<tag>)...
export const MAX_JOB_HOST_ENTRIES = 50;
// ...and checks at most this many hosts, a few at a time, so a run with
// slow or unreachable hosts (each batch may take BATCH_TIMEOUT_MS) still
// finishes well inside the scheduler's job timeout (35 minutes at least).
export const MAX_JOB_HOSTS = 30;
const HOST_CONCURRENCY = 5;
const MAX_RUNS_PER_HISTORY_FILE = 500;
const MAX_ITEMS = 50;
const MAX_CUSTOM_CHECKS = 50;
const MAX_COMMAND_CHARS = 4_000;
const BATCH_TIMEOUT_MS = 180_000;
const CUSTOM_TIMEOUT_MS = 30_000;
// Starting the custom checks' process (and connecting, on a host).
const CUSTOM_BATCH_BASE_MS = 30_000;
const CUSTOM_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,47}$/;
export const NOTIFY_POLICIES = ["changes", "always", "failures"];
export const STATUSES = ["ok", "warn", "fail", "error", "skipped"];

export const DEFAULT_THRESHOLDS = Object.freeze({
  disk_warn_pct: 15, disk_fail_pct: 5, disk_warn_gb: 10, disk_fail_gb: 2,
  memory_warn_pct: 90, memory_fail_pct: 97, commit_warn_pct: 90, commit_fail_pct: 97,
  pagefile_warn_pct: 80, pagefile_fail_pct: 95, cpu_warn_pct: 90, cpu_fail_pct: 98,
  uptime_warn_days: 60, update_warn_days: 35, update_fail_days: 60,
  cert_warn_days: 30, cert_fail_days: 7, event_hours: 24, event_error_warn: 50,
  time_sync_warn_hours: 192, defender_sig_warn_days: 3, defender_sig_fail_days: 7,
});

// Services set to Automatic that are routinely stopped (updaters and
// on-demand services). Delayed and trigger-start services are excluded too.
const SERVICE_NOISE = ["gupdate", "gupdatem", "GoogleUpdaterService*", "GoogleUpdaterInternalService*", "edgeupdate", "edgeupdatem",
  "MicrosoftEdgeElevationService", "sppsvc", "RemoteRegistry", "MapsBroker", "TrustedInstaller", "clr_optimization_*", "WbioSrvc",
  "tiledatamodelsvc", "CDPSvc", "BITS", "wuauserv", "UsoSvc", "WaaSMedicSvc", "dbupdate", "dbupdatem", "AdobeARMservice", "DoSvc", "SysMain", "ShellHWDetection"];

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const asArray = (value) => (value === undefined || value === null ? [] : Array.isArray(value) ? value : [value]);
const round = (value, places = 1) => Math.round(value * 10 ** places) / 10 ** places;
const GIB = 1024 ** 3;
const DAY_MS = 86_400_000;
const worst = (statuses) => (statuses.includes("fail") ? "fail" : statuses.includes("warn") ? "warn" : "ok");
const daysSince = (iso, now) => (iso && !Number.isNaN(Date.parse(iso)) ? (now - Date.parse(iso)) / DAY_MS : null);
const missing = (message) => ({ status: "error", message, metrics: {} });
const measured = (value) => Number.isFinite(value) || (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value)));

function wildcardMatch(pattern, value) {
  const regex = new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`, "i");
  return regex.test(value);
}

export function resolveThresholds(overrides = {}) {
  const thresholds = { ...DEFAULT_THRESHOLDS };
  if (overrides === undefined || overrides === null) return thresholds;
  if (typeof overrides !== "object" || Array.isArray(overrides)) throw new Error("thresholds must be an object.");
  for (const [key, value] of Object.entries(overrides)) {
    if (!Object.hasOwn(DEFAULT_THRESHOLDS, key)) throw new Error(`Unknown threshold ${key}.`);
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) throw new Error(`Threshold ${key} must be a nonnegative number.`);
    thresholds[key] = value;
  }
  return thresholds;
}

// ---------------------------------------------------------------------------
// Evaluation of raw check data (pure; tested with injected data)
// ---------------------------------------------------------------------------

function volumeStatus(volume, t) {
  const sizeGb = volume.size / GIB;
  const freeGb = volume.free / GIB;
  const pct = volume.size > 0 ? (volume.free / volume.size) * 100 : 100;
  // GB floors only apply to volumes big enough for them to be meaningful.
  const below = (pctLimit, gbLimit) => pct < pctLimit || (sizeGb >= gbLimit * 4 && freeGb < gbLimit);
  const status = below(t.disk_fail_pct, t.disk_fail_gb) ? "fail" : below(t.disk_warn_pct, t.disk_warn_gb) ? "warn" : "ok";
  return { drive: volume.drive, free_pct: round(pct), free_gb: round(freeGb), size_gb: round(sizeGb), status };
}

export function evaluateDiskSpace(data, t) {
  const fixed = asArray(data?.volumes).filter((volume) => Number(volume.size) > 0);
  if (fixed.some(volume => !measured(volume.free))) return missing("A fixed volume did not report its free space.");
  const volumes = fixed.map((volume) => volumeStatus(volume, t));
  if (!volumes.length) return { status: "error", message: "No fixed volumes were reported.", metrics: {} };
  const status = worst(volumes.map((volume) => volume.status));
  const flagged = volumes.filter((volume) => volume.status !== "ok");
  const message = (flagged.length ? flagged : volumes).map((volume) => `${volume.drive} ${volume.free_pct}% free (${volume.free_gb} GB)`).join(", ");
  return { status, message, metrics: { volumes } };
}

export function evaluateMemory(data, t) {
  const total = Number(data?.total_kb);
  if (!Number.isFinite(total) || total <= 0 || !measured(data?.free_kb)) return missing("Memory totals were not reported.");
  const usedPct = round(((total - Number(data.free_kb)) / total) * 100);
  const commitTotal = Number(data.commit_total_kb);
  if (commitTotal > 0 && !measured(data.commit_free_kb)) return missing("Available commit was not reported.");
  const commitPct = commitTotal > 0 ? round(((commitTotal - Number(data.commit_free_kb)) / commitTotal) * 100) : null;
  const pagefiles = asArray(data.pagefiles).map((file) => ({ name: file.name, used_pct: file.allocated_mb > 0 ? round((file.used_mb / file.allocated_mb) * 100) : 0, allocated_mb: file.allocated_mb }));
  const pagefilePct = pagefiles.length ? Math.max(...pagefiles.map((file) => file.used_pct)) : null;
  const level = (value, warn, fail) => (value === null ? "ok" : value >= fail ? "fail" : value >= warn ? "warn" : "ok");
  const status = worst([level(usedPct, t.memory_warn_pct, t.memory_fail_pct), level(commitPct, t.commit_warn_pct, t.commit_fail_pct),
    level(pagefilePct, t.pagefile_warn_pct, t.pagefile_fail_pct)]);
  const parts = [`memory ${usedPct}% used of ${round(total / 1024 / 1024)} GB`];
  if (commitPct !== null) parts.push(`commit ${commitPct}%`);
  if (pagefilePct !== null) parts.push(`page file ${pagefilePct}%`);
  return { status, message: parts.join(", "), metrics: { used_pct: usedPct, total_gb: round(total / 1024 / 1024), commit_pct: commitPct, pagefile_pct: pagefilePct, pagefiles } };
}

export function evaluateCpu(data, t) {
  const samples = asArray(data?.samples).filter(measured).map(Number);
  if (!samples.length) return { status: "error", message: "No CPU load samples were reported.", metrics: {} };
  const average = round(samples.reduce((sum, value) => sum + value, 0) / samples.length);
  const status = average >= t.cpu_fail_pct ? "fail" : average >= t.cpu_warn_pct ? "warn" : "ok";
  return { status, message: `CPU ${average}% average over ${samples.length} samples`, metrics: { load_pct: average, samples, logical_processors: data.logical ?? null } };
}

export function evaluateUptime(data, t, now = Date.now()) {
  const days = daysSince(data?.last_boot, now);
  if (days === null) return { status: "error", message: "Last boot time was not reported.", metrics: {} };
  const pending = asArray(data.pending).map(String);
  const status = pending.length || days > t.uptime_warn_days ? "warn" : "ok";
  const message = `up ${round(days)} days${pending.length ? `; reboot pending (${pending.join(", ")})` : ""}`;
  return { status, message, metrics: { uptime_days: round(days), last_boot: data.last_boot, reboot_pending: pending.length > 0, pending_reasons: pending }, items: pending.map((reason) => `reboot pending: ${reason}`) };
}

export function evaluateWindowsUpdate(data, t, now = Date.now()) {
  // last_any includes definition updates, even when the hotfix fallback
  // could not find a qualifying installation.
  const last = data?.last_quality;
  const days = daysSince(last, now);
  if (days === null) return { status: "warn", message: "No successful Windows Update installation other than definition updates was found.",
    metrics: { source: data?.source ?? null, last_any: data?.last_any ?? null } };
  const status = days > t.update_fail_days ? "fail" : days > t.update_warn_days ? "warn" : "ok";
  return { status, message: `last update installed ${round(days, 0)} days ago (${last.slice(0, 10)})`, metrics: { last_install: last, days_since: round(days), source: data.source ?? null, last_any: data.last_any ?? null } };
}

export function evaluateServices(data, t, now, { noise = SERVICE_NOISE } = {}) {
  if (data?.services == null) return missing("The list of stopped services was not reported.");
  const all = asArray(data?.services);
  const stopped = all.filter((service) => !service.delayed && !service.trigger && !noise.some((pattern) => wildcardMatch(pattern, String(service.name))));
  const status = stopped.length ? "warn" : "ok";
  const names = stopped.map((service) => service.name).sort();
  const message = stopped.length ? `${stopped.length} automatic service(s) not running: ${stopped.slice(0, 8).map((service) => `${service.display || service.name} (${service.state})`).join(", ")}` : "all automatic services are running";
  return { status, message, metrics: { stopped: stopped.length, ignored: all.length - stopped.length }, items: names };
}

export function evaluateCertificates(data, t, now = Date.now()) {
  if (data?.certs == null) return missing("The certificate list was not reported.");
  const reported = asArray(data.certs);
  const certs = reported.map((cert) => ({ ...cert, days_left: (Date.parse(cert?.not_after) - now) / DAY_MS })).filter((cert) => Number.isFinite(cert.days_left));
  const unreadable = reported.length - certs.length;
  const truncated = data.total > reported.length;
  const expiring = certs.filter((cert) => cert.days_left >= 0 && cert.days_left <= t.cert_warn_days).sort((a, b) => a.days_left - b.days_left);
  const expired = certs.filter((cert) => cert.days_left < 0);
  // A certificate does not recover by expiring: for cert_warn_days after its
  // end it is a failure that only renewal or removal clears. Older ones
  // (stores keep them for years) are only counted (#653).
  const lapsed = expired.filter((cert) => cert.days_left >= -t.cert_warn_days).sort((a, b) => b.days_left - a.days_left);
  const older = expired.length - lapsed.length;
  const status = lapsed.length || expiring.some((cert) => cert.days_left <= t.cert_fail_days) ? "fail" : expiring.length || unreadable || truncated ? "warn" : "ok";
  const label = (cert) => `${String(cert.subject || "(no subject)").slice(0, 120)} [${String(cert.thumbprint).slice(0, 8)}] ${cert.store} expires ${String(cert.not_after).slice(0, 10)}`;
  const parts = [];
  if (lapsed.length) parts.push(`${lapsed.length} certificate(s) expired in the last ${t.cert_warn_days} days: ${lapsed.slice(0, 5).map((cert) => `${cert.subject} ${Math.floor(-cert.days_left)}d ago`).join("; ")}`);
  if (expiring.length) parts.push(`${expiring.length} certificate(s) expire within ${t.cert_warn_days} days: ${expiring.slice(0, 5).map((cert) => `${cert.subject} in ${Math.floor(cert.days_left)}d`).join("; ")}`);
  if (truncated) parts.push(`checked ${reported.length} of ${data.total} certificates, prioritizing dates nearest today`);
  if (unreadable) parts.push(`${unreadable} expiry date(s) could not be read`);
  if (!parts.length) parts.push(`no certificates expire within ${t.cert_warn_days} days`);
  if (older) parts.push(`${older} expired more than ${t.cert_warn_days} days ago`);
  return { status, message: parts.join("; "),
    metrics: { checked: certs.length, expiring: expiring.length, expired: expired.length, recently_expired: lapsed.length, expiring_certs: expiring.slice(0, 20).map(label),
      ...(truncated ? { truncated, total: data.total } : {}), ...(unreadable ? { unreadable } : {}) },
    // A partial inventory cannot establish that a certificate disappeared.
    ...(truncated || unreadable ? {} : { items: [...lapsed, ...expiring].map(label) }) };
}

function evaluateEventErrors(data, t) {
  const groups = asArray(data?.groups);
  const critical = Number(data?.by_level?.critical ?? 0);
  const errors = Number(data?.by_level?.error ?? 0);
  const status = critical > 0 || errors >= t.event_error_warn ? "warn" : "ok";
  const top = groups.slice(0, 10).map((group) => ({ log: group.log, provider: group.provider, id: group.id, level: group.level, count: group.count, message: String(group.message ?? "").slice(0, 160) }));
  return { status, message: `${critical} critical and ${errors} error events in System/Application in the last ${t.event_hours}h${data?.truncated ? " (sample limit reached)" : ""}`,
    metrics: { critical, errors, groups: groups.length, top }, items: groups.filter((group) => group.level === "critical").map((group) => `${group.log}: ${group.provider}/${group.id}`) };
}

export function evaluateTimeSync(data, t, now = Date.now()) {
  const text = String(data?.text ?? "");
  if (!measured(data?.exit) || !text.trim()) return missing("Windows Time did not report a status.");
  if (Number(data?.exit) !== 0) {
    if (/access is denied|0x80070005/i.test(text)) return { status: "skipped", needs_admin: true, message: "needs admin to query time sync status", metrics: {} };
    // Workstations often run W32Time trigger-start, so "not running" is a warning.
    if (/0x80070426|not been started/i.test(text)) return { status: "warn", message: "Windows Time service is not running", metrics: { service_running: false } };
    return { status: "fail", message: `w32tm failed: ${text.trim().slice(0, 200)}`, metrics: {} };
  }
  // w32tm prints its labels in the display language. Without the English
  // ones nothing here can be read, which is not a sign of a sync problem.
  if (!/Source:|Last Successful Sync Time:/i.test(text)) {
    return { status: "ok", message: "Windows Time answered, but its status could not be read (w32tm output is not in English)", metrics: { readable: false } };
  }
  const source = /Source:\s*(.+)/i.exec(text)?.[1]?.trim() ?? "unknown";
  const stratum = Number(/Stratum:\s*(\d+)/i.exec(text)?.[1] ?? NaN);
  const days = daysSince(data.last_sync, now);
  const hours = days === null ? null : days * 24;
  const freeRunning = /Local CMOS Clock|Free-running System Clock/i.test(source);
  const status = freeRunning || hours === null || hours > t.time_sync_warn_hours ? "warn" : "ok";
  const synced = hours === null ? "never synced (or unreadable)" : `last sync ${round(hours)}h ago`;
  return { status, message: `time source ${source}; ${synced}`, metrics: { source, stratum: Number.isFinite(stratum) ? stratum : null, last_sync: data.last_sync ?? null, hours_since_sync: hours === null ? null : round(hours) } };
}

function evaluateLocalAdmins(data) {
  if (data?.members == null) return missing("Local Administrators membership was not reported.");
  const members = asArray(data?.members).map(String).sort((a, b) => a.localeCompare(b));
  return { status: "ok", message: `${members.length} member(s) in local Administrators: ${members.slice(0, 10).join(", ")}`, metrics: { count: members.length }, items: members };
}

export function evaluateFirewall(data) {
  const profiles = asArray(data?.profiles).map((profile) => ({ ...profile, enabled: profile.enabled === true || String(profile.enabled).toLowerCase() === "true" }));
  if (!profiles.length) return { status: "error", message: "No firewall profiles were reported.", metrics: {} };
  const off = profiles.filter((profile) => !profile.enabled);
  return { status: off.length ? "fail" : "ok", message: off.length ? `firewall off for ${off.map((profile) => profile.name).join(", ")}` : "firewall on for all profiles",
    metrics: { profiles }, items: profiles.map((profile) => `${profile.name}: ${profile.enabled ? "on" : "off"}, inbound ${profile.inbound}`) };
}

export function evaluateDefender(data, t) {
  if (/passive/i.test(String(data?.running_mode ?? ""))) return { status: "ok", message: "Microsoft Defender is in passive mode (another antivirus is primary)", metrics: { running_mode: data.running_mode } };
  // Defender reports 4294967295 (no signatures, or Defender is not the active
  // antivirus) as "unknown"; the script sends that as null. Number(null) is 0.
  const reported = data?.signature_age_days;
  const age = reported === null || reported === undefined || Number(reported) >= 4_294_967_295 ? NaN : Number(reported);
  const problems = [];
  if (!data?.antivirus) problems.push("antivirus disabled");
  if (!data?.realtime) problems.push("real-time protection off");
  const sigStatus = !Number.isFinite(age) ? "warn" : age > t.defender_sig_fail_days ? "fail" : age > t.defender_sig_warn_days ? "warn" : "ok";
  const status = problems.length ? "fail" : sigStatus;
  return { status, message: `${problems.length ? problems.join(", ") : "antivirus and real-time protection on"}; signatures ${Number.isFinite(age) ? `${age} day(s) old` : "age unknown"}`,
    metrics: { antivirus: Boolean(data?.antivirus), realtime: Boolean(data?.realtime), signature_age_days: Number.isFinite(age) ? age : null, signature_updated: data?.signature_updated ?? null, tamper_protected: data?.tamper ?? null },
    items: problems };
}

export function evaluateBitLocker(data) {
  if (data?.volumes == null) return missing("The BitLocker volume list was not reported.");
  const volumes = asArray(data?.volumes);
  if (!volumes.length) return { status: "ok", message: "no BitLocker volumes reported", metrics: { volumes: [] } };
  const osOff = volumes.filter((volume) => /operatingsystem/i.test(volume.type) && !/^on$/i.test(String(volume.protection)));
  return { status: osOff.length ? "warn" : "ok", message: volumes.map((volume) => `${volume.mount} protection ${volume.protection} (${volume.status})`).join(", "),
    metrics: { volumes }, items: volumes.map((volume) => `${volume.mount}: ${volume.protection}`) };
}

// repadmin /replsummary rows: "DC01   15m:02s   0 /  5    0"
export function evaluateAdReplication(data) {
  const text = String(data?.text ?? "");
  const rows = [];
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*(\S+)\s+(.+?)\s+(\d+)\s*\/\s*(\d+)\s+(\d+)\s*(.*)$/.exec(line);
    if (match) rows.push({ dc: match[1], largest_delta: match[2].trim(), fails: Number(match[3]), total: Number(match[4]), pct: Number(match[5]), error: match[6].trim() });
  }
  const failing = rows.filter((row) => row.fails > 0);
  const operational = /operational errors/i.test(text);
  if (!failing.length && !operational) {
    if (!rows.length) return missing("repadmin returned no readable replication rows.");
    if (Number(data?.exit) !== 0 || data.truncated) return missing("repadmin returned an incomplete replication summary.");
  }
  const status = failing.length || operational ? "fail" : "ok";
  return { status, message: failing.length ? `replication failures on ${[...new Set(failing.map((row) => row.dc))].join(", ")}` : operational ? "repadmin reported operational errors" : `replication healthy across ${rows.length} row(s)`,
    metrics: { rows: rows.slice(0, 50), failing: failing.length }, items: [...new Set(failing.map((row) => `${row.dc} failing`))] };
}

export function evaluateDiskHealth(data) {
  const disks = asArray(data?.disks);
  if (!disks.length) return { status: "error", message: "No physical disks were reported.", metrics: {} };
  const statusOf = (disk) => (/unhealthy/i.test(disk.health) ? "fail" : !/^healthy$/i.test(disk.health) || !/^ok$/i.test(String(disk.operational || "OK")) ? "warn" : "ok");
  const status = worst(disks.map(statusOf));
  return { status, message: disks.map((disk) => `${disk.name}: ${disk.health}${/^ok$/i.test(String(disk.operational)) ? "" : ` (${disk.operational})`}`).join(", "),
    metrics: { disks: disks.map(({ name, health, operational, media }) => ({ name, health, operational, media })) }, items: disks.map((disk) => `${disk.name}: ${disk.health}`) };
}

// ---------------------------------------------------------------------------
// Catalog: PowerShell data collection per check. Scripts see $isAdmin and
// return one hashtable; thresholds are applied here, by the evaluate functions.
// ---------------------------------------------------------------------------

const DOMAIN_ROLE = "[int](Get-CimInstance Win32_ComputerSystem).DomainRole";
// The reasons uptime_reboot has always reported (stored in history and
// baselines), one per source of the shared probe.
const PENDING_REBOOT_LABELS = { component_based_servicing: "component_based_servicing", windows_update: "windows_update", pending_file_rename: "pending_file_rename" };
const iso = (expression) => `$(if (${expression}) { ([datetime](${expression})).ToUniversalTime().ToString('o') } else { $null })`;

export const BUILTIN_CHECKS = [
  { name: "disk_space", description: "Free space on each fixed volume (percent and GB thresholds).", evaluate: evaluateDiskSpace,
    script: `@{ volumes = @(Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' | ForEach-Object { @{ drive = [string]$_.DeviceID; label = [string]$_.VolumeName; size = [double]$_.Size; free = [double]$_.FreeSpace } }) }` },
  { name: "memory", description: "Physical memory, commit charge and page file usage.", evaluate: evaluateMemory,
    script: `$os = Get-CimInstance Win32_OperatingSystem
$pf = @(Get-CimInstance Win32_PageFileUsage -ErrorAction SilentlyContinue | ForEach-Object { @{ name = [string]$_.Name; allocated_mb = [double]$_.AllocatedBaseSize; used_mb = [double]$_.CurrentUsage } })
@{ total_kb = [double]$os.TotalVisibleMemorySize; free_kb = [double]$os.FreePhysicalMemory; commit_total_kb = [double]$os.TotalVirtualMemorySize; commit_free_kb = [double]$os.FreeVirtualMemory; pagefiles = $pf }` },
  { name: "cpu", description: "CPU load sampled over about two seconds.", evaluate: evaluateCpu,
    script: `$samples = @(1..3 | ForEach-Object {
  if ($_ -gt 1) { Start-Sleep -Milliseconds 700 }
  $load = (Get-CimInstance Win32_Processor | Measure-Object -Property LoadPercentage -Average).Average
  if ($null -ne $load) { [double]$load }
})
@{ samples = $samples; logical = [int](Get-CimInstance Win32_ComputerSystem).NumberOfLogicalProcessors }` },
  { name: "uptime_reboot", description: "Uptime and pending reboot (CBS, Windows Update, PendingFileRenameOperations).", evaluate: evaluateUptime,
    script: `$os = Get-CimInstance Win32_OperatingSystem
$pending = ${pendingRebootReasons(PENDING_REBOOT_LABELS)}
@{ last_boot = ${iso("$os.LastBootUpTime")}; pending = $pending }` },
  { name: "windows_update", description: "Last successful Windows Update installation (excluding Defender definitions) and days since.", evaluate: evaluateWindowsUpdate,
    script: `$any = $null; $quality = $null; $source = ''
try {
  $searcher = (New-Object -ComObject Microsoft.Update.Session).CreateUpdateSearcher()
  $total = $searcher.GetTotalHistoryCount()
  if ($total -gt 0) {
    foreach ($entry in $searcher.QueryHistory(0, [Math]::Min($total, 300))) {
      if ($entry.Operation -ne 1 -or ($entry.ResultCode -ne 2 -and $entry.ResultCode -ne 3)) { continue }
      $date = [datetime]::SpecifyKind($entry.Date, 'Utc')
      if (-not $any -or $date -gt $any) { $any = $date }
      if ($entry.Title -notmatch 'Security Intelligence Update|Definition Update|KB2267602|Antimalware') { if (-not $quality -or $date -gt $quality) { $quality = $date } }
    }
    $source = 'windows_update_history'
  }
} catch {}
if (-not $quality) {
  $hotfix = Get-HotFix -ErrorAction SilentlyContinue | Where-Object { $_.InstalledOn } | Sort-Object InstalledOn -Descending | Select-Object -First 1
  if ($hotfix) { $quality = $hotfix.InstalledOn.ToUniversalTime(); $source = 'hotfix' }
}
@{ last_any = $(if ($any) { $any.ToString('o') } else { $null }); last_quality = $(if ($quality) { $quality.ToString('o') } else { $null }); source = $source }` },
  { name: "services", description: "Automatic services that are not running (excluding delayed, trigger-start and known on-demand services).", evaluate: evaluateServices,
    script: `@{ services = @(Get-CimInstance Win32_Service -Filter "StartMode='Auto' AND State<>'Running'" | ForEach-Object {
  $key = 'HKLM:\\SYSTEM\\CurrentControlSet\\Services\\' + $_.Name
  $delayed = [bool]$_.DelayedAutoStart
  if (-not $delayed) { $delayed = ((Get-ItemProperty $key -Name DelayedAutostart -ErrorAction SilentlyContinue).DelayedAutostart -eq 1) }
  @{ name = [string]$_.Name; display = [string]$_.DisplayName; state = [string]$_.State; delayed = $delayed; trigger = (Test-Path ($key + '\\TriggerInfo')); exit_code = [int]$_.ExitCode }
}) }` },
  { name: "certificates", description: "Certificates in LocalMachine\\My and CurrentUser\\My that expire within the warning window, or expired less than that long ago.", evaluate: evaluateCertificates,
    script: `$total = 0
$now = [datetime]::UtcNow
$certs = @(foreach ($store in 'Cert:\\LocalMachine\\My', 'Cert:\\CurrentUser\\My') {
  $found = @(Get-ChildItem -LiteralPath $store -ErrorAction Stop)
  $total += $found.Count
  if ($found.Count -gt 200) {
    $found = $found | Sort-Object { [Math]::Abs(($_.NotAfter.ToUniversalTime() - $now).TotalSeconds) } | Select-Object -First 200
  }
  $found | ForEach-Object { @{ store = $store.Substring(5); subject = [string]$_.Subject; thumbprint = [string]$_.Thumbprint; not_after = $_.NotAfter.ToUniversalTime().ToString('o'); has_key = [bool]$_.HasPrivateKey } }
})
@{ certs = $certs; total = $total }` },
  { name: "event_errors", description: "Critical and error events in System and Application over the last event_hours, grouped by provider and id.", evaluate: evaluateEventErrors, run: runEventErrors },
  { name: "time_sync", description: "Windows Time sync status (w32tm /query /status).", evaluate: evaluateTimeSync,
    script: `$ErrorActionPreference = 'Continue'
$text = (& w32tm.exe /query /status 2>&1 | Out-String)
$code = $LASTEXITCODE
$last = $null
if ($text -match 'Last Successful Sync Time:\\s*(.+)') { try { $last = ([datetime]::Parse($matches[1].Trim())).ToUniversalTime().ToString('o') } catch {} }
@{ exit = $code; text = $text.Substring(0, [Math]::Min($text.Length, 4000)); last_sync = $last }` },
  { name: "local_admins", description: "Members of the local Administrators group (for drift detection).", evaluate: evaluateLocalAdmins,
    script: `if (${DOMAIN_ROLE} -ge 4) { @{ not_applicable = 'Domain controllers have no local Administrators group; check Domain Admins instead.' } } else {
  @{ members = ${LOCAL_ADMIN_MEMBERS} }
}` },
  // ActiveStore is the state in effect, Group Policy included; the cmdlet's
  // default (PersistentStore) is the local setting a GPO may override (#683).
  { name: "firewall", description: "Windows Firewall profile state.", evaluate: evaluateFirewall,
    script: `@{ profiles = @(Get-NetFirewallProfile -PolicyStore ActiveStore | ForEach-Object { @{ name = [string]$_.Name; enabled = [string]$_.Enabled; inbound = [string]$_.DefaultInboundAction; outbound = [string]$_.DefaultOutboundAction } }) }` },
  { name: "defender", description: "Microsoft Defender antivirus, real-time protection and signature age.", evaluate: evaluateDefender,
    script: `if (-not (Get-Command Get-MpComputerStatus -ErrorAction SilentlyContinue)) { @{ not_applicable = 'Microsoft Defender cmdlets are not available.' } } else {
  try { $s = Get-MpComputerStatus -ErrorAction Stop } catch { if ($_.Exception.Message -match '0x800106ba|service') { return @{ not_applicable = 'Microsoft Defender is not running (another antivirus may be active).' } }; throw }
  @{ antivirus = [bool]$s.AntivirusEnabled; realtime = [bool]$s.RealTimeProtectionEnabled; signature_age_days = $(if ([double]$s.AntivirusSignatureAge -ge 4294967295) { $null } else { [double]$s.AntivirusSignatureAge }); signature_updated = ${iso("$s.AntivirusSignatureLastUpdated")}; tamper = $s.IsTamperProtected; running_mode = [string]$s.AMRunningMode }
}` },
  { name: "bitlocker", description: "BitLocker protection per volume (needs administrator rights).", evaluate: evaluateBitLocker,
    script: `if (-not $isAdmin) { @{ needs_admin = $true } }
elseif (-not (Get-Command Get-BitLockerVolume -ErrorAction SilentlyContinue)) { @{ not_applicable = 'BitLocker is not available on this system.' } }
else { @{ volumes = @(Get-BitLockerVolume | ForEach-Object { @{ mount = [string]$_.MountPoint; type = [string]$_.VolumeType; protection = [string]$_.ProtectionStatus; status = [string]$_.VolumeStatus; percent = [double]$_.EncryptionPercentage } }) } }` },
  { name: "ad_replication", description: "Active Directory replication (repadmin /replsummary), only on domain controllers.", evaluate: evaluateAdReplication,
    script: `if (${DOMAIN_ROLE} -lt 4) { @{ not_applicable = 'Not a domain controller.' } }
elseif (-not (Get-Command repadmin.exe -ErrorAction SilentlyContinue)) { @{ not_applicable = 'repadmin is not installed.' } }
else { $ErrorActionPreference = 'Continue'; $text = (& repadmin.exe /replsummary 2>&1 | Out-String); @{ exit = $LASTEXITCODE; truncated = ($text.Length -gt 20000); text = $text.Substring(0, [Math]::Min($text.Length, 20000)) } }` },
  { name: "disk_health", description: "Physical disk health (Get-PhysicalDisk HealthStatus).", evaluate: evaluateDiskHealth,
    script: `if (-not (Get-Command Get-PhysicalDisk -ErrorAction SilentlyContinue)) { @{ not_applicable = 'Storage cmdlets are not available.' } } else {
  @{ disks = @(Get-PhysicalDisk | ForEach-Object { @{ name = [string]$_.FriendlyName; health = [string]$_.HealthStatus; operational = [string](@($_.OperationalStatus) -join ','); media = [string]$_.MediaType } }) }
}` },
];

// Labels for item drift: what an added or removed item means for each check.
const DRIFT_LABELS = {
  local_admins: ["member added", "member removed"],
  services: ["newly stopped", "running again (or no longer automatic)"],
  certificates: ["newly within expiry window", "left the window (renewed, removed or long expired)"],
  firewall: ["profile changed to", "profile changed from"],
  event_errors: ["new critical event source", "critical event source gone"],
  uptime_reboot: ["new reboot reason", "reboot reason cleared"],
};

const BUILTIN_NAMES = new Set(BUILTIN_CHECKS.map((check) => check.name));

async function runEventErrors({ thresholds, signal, run, remote }) {
  const fetched = await fetchEvents({ logs: ["System", "Application"], levels: [1, 2], providers: [], eventIds: [],
    start: new Date(Date.now() - thresholds.event_hours * 3_600_000).toISOString(), end: null, maxEvents: 5_000 }, { signal, run, remote });
  if (fetched.error) return fetched.needs_admin ? { needs_admin: true } : { error: fetched.error };
  const { groups, totals } = groupEvents(fetched.events, { groupBy: "provider_id", top: 50 });
  return { data: { groups, by_level: totals.by_level, truncated: fetched.truncated } };
}

// ---------------------------------------------------------------------------
// Custom checks
// ---------------------------------------------------------------------------

const CUSTOM_SUFFIX = "Health checks must be read-only.";

// The test of a custom check's command as text: null, or the reason it is
// refused. The safety classifier's risky flag always refuses. On its own this
// misses aliases and native programs; customCheckProblem is the whole test.
export function customCommandProblem(command) {
  if (typeof command !== "string" || !command.trim()) return "command is required.";
  if (command.length > MAX_COMMAND_CHARS) return `command must be at most ${MAX_COMMAND_CHARS} characters.`;
  return readOnlyCommandProblem(command, CUSTOM_SUFFIX);
}

// Returns null when the command is acceptable as a read-only check, or the
// reason it is refused: the text test, then the commands PowerShell's own
// parser finds in it (aliases resolved, native programs checked), exactly as
// run_remote tests a command for a read-only host. A command that cannot be
// parsed is refused. `parse` replaces parsePowerShell (tests).
export async function customCheckProblem(command, { parse, signal } = {}) {
  return customCommandProblem(command) ?? powerShellReadOnlyProblem(command, { suffix: CUSTOM_SUFFIX, ...(parse ? { parse } : {}), signal });
}

const OPS = ["eq", "ne", "gt", "gte", "lt", "lte", "contains", "exists", "not_exists"];

export function normalizeExpect(expect) {
  if (expect === undefined || expect === null) return { exit_code: 0 };
  if (typeof expect !== "object" || Array.isArray(expect)) throw new Error("expect must be an object.");
  const allowed = new Set(["exit_code", "match", "json_path", "op", "value", "severity"]);
  for (const key of Object.keys(expect)) if (!allowed.has(key)) throw new Error(`Unknown expect field ${key}.`);
  const result = {};
  if (expect.exit_code !== undefined) {
    if (!Number.isSafeInteger(expect.exit_code)) throw new Error("expect.exit_code must be an integer.");
    result.exit_code = expect.exit_code;
  }
  if (expect.match !== undefined) {
    if (typeof expect.match !== "string" || !expect.match || expect.match.length > 500) throw new Error("expect.match must be a regular expression up to 500 characters.");
    try { new RegExp(expect.match, "i"); } catch { throw new Error("expect.match is not a valid regular expression."); }
    result.match = expect.match;
  }
  if (expect.json_path !== undefined) {
    if (typeof expect.json_path !== "string" || !/^[\w$.[\]-]{1,200}$/.test(expect.json_path)) throw new Error("expect.json_path must be a path like status or items[0].count.");
    const op = expect.op ?? (expect.value === undefined ? "exists" : "eq");
    if (!OPS.includes(op)) throw new Error(`expect.op must be one of ${OPS.join(", ")}.`);
    if (!["exists", "not_exists"].includes(op) && expect.value === undefined) throw new Error(`expect.value is required for op ${op}.`);
    result.json_path = expect.json_path; result.op = op;
    if (expect.value !== undefined) result.value = String(expect.value);
  } else if (expect.op !== undefined || expect.value !== undefined) throw new Error("expect.op and expect.value need expect.json_path.");
  if (expect.severity !== undefined && !["warn", "fail"].includes(expect.severity)) throw new Error('expect.severity must be "warn" or "fail".');
  if (expect.severity) result.severity = expect.severity;
  if (result.exit_code === undefined && result.match === undefined && result.json_path === undefined) result.exit_code = 0;
  return result;
}

function jsonPathValue(value, path) {
  let current = value;
  for (const part of path.replace(/\[(\d+)\]/g, ".$1").split(".").filter(Boolean)) {
    if (current === null || typeof current !== "object" || !Object.hasOwn(current, Array.isArray(current) ? Number(part) : part)) return undefined;
    current = current[Array.isArray(current) ? Number(part) : part];
  }
  return current;
}

function compare(actual, op, expected) {
  if (op === "exists") return actual !== undefined && actual !== null;
  if (op === "not_exists") return actual === undefined || actual === null;
  if (actual === undefined) return false;
  const number = Number(expected);
  const numeric = typeof actual === "number" || (typeof actual === "string" && actual.trim() !== "" && !Number.isNaN(Number(actual)));
  if (op === "contains") return Array.isArray(actual) ? actual.some((item) => String(item) === expected) : String(actual).toLowerCase().includes(expected.toLowerCase());
  if (["gt", "gte", "lt", "lte"].includes(op)) {
    if (!numeric || Number.isNaN(number)) return false;
    const value = Number(actual);
    return op === "gt" ? value > number : op === "gte" ? value >= number : op === "lt" ? value < number : value <= number;
  }
  const equal = numeric && !Number.isNaN(number) && expected.trim() !== "" ? Number(actual) === number : String(actual).toLowerCase() === expected.toLowerCase();
  return op === "eq" ? equal : !equal;
}

// Pure: { exit_code, output } against an expectation.
export function evaluateExpectation(expect, { exit_code: exitCode, output = "" }) {
  const failures = [];
  const metrics = { exit_code: exitCode };
  if (expect.exit_code !== undefined && exitCode !== expect.exit_code) failures.push(`exit code ${exitCode}, expected ${expect.exit_code}`);
  if (expect.match !== undefined && !new RegExp(expect.match, "i").test(output)) failures.push(`output does not match /${expect.match}/`);
  if (expect.json_path !== undefined) {
    let parsed;
    try { parsed = JSON.parse(String(output).trim()); } catch { failures.push("output is not JSON"); }
    if (parsed !== undefined) {
      const actual = jsonPathValue(parsed, expect.json_path);
      metrics.value = actual === undefined ? null : typeof actual === "object" ? JSON.stringify(actual).slice(0, 200) : actual;
      if (!compare(actual, expect.op, expect.value ?? "")) failures.push(`${expect.json_path} is ${actual === undefined ? "missing" : JSON.stringify(actual).slice(0, 100)}, expected ${expect.op}${expect.value !== undefined ? ` ${expect.value}` : ""}`);
    }
  }
  const preview = String(output).trim().replace(/\s+/g, " ").slice(0, 200);
  if (failures.length) return { status: expect.severity ?? "fail", message: failures.join("; "), metrics: { ...metrics, output: preview } };
  return { status: "ok", message: preview ? `passed: ${preview}` : "passed", metrics };
}

// The health files through the store layer (src/core/store.js): changed under
// their lock, and a damaged one set aside. Custom checks and baselines are
// the user's own choices and keep a last good copy to restore; a day's
// history is a record, read as empty once set aside.
const parseObject = jsonObjectParser("Not a health record.");

const checksStore = (path) => defineStore({ name: "health-checks", path, parse: parseObject, empty: () => ({ checks: [] }) });
const baselineStore = (path) => defineStore({ name: "health-baseline", path, parse: parseObject, empty: () => null });
const historyStore = (path) => defineStore({ name: "health-history", path, kind: "record", parse: parseObject, empty: () => ({ runs: [] }) });
const validChecks = (data) => asArray(data?.checks).filter((check) => check && CUSTOM_NAME_PATTERN.test(check.name) && typeof check.command === "string");

export function readCustomChecks(path = CUSTOM_CHECKS_PATH) {
  return validChecks(checksStore(path).read());
}

export async function defineCustomCheck({ name, command, expect, description } = {}, path = CUSTOM_CHECKS_PATH, { parse, signal } = {}) {
  if (typeof name !== "string" || !CUSTOM_NAME_PATTERN.test(name)) throw new Error("name must be lowercase letters, digits, - or _ (1-48 characters).");
  if (BUILTIN_NAMES.has(name)) throw new Error(`${name} is a built-in check; pick another name.`);
  const problem = await customCheckProblem(command, { parse, signal });
  if (problem) throw new Error(problem);
  const normalized = normalizeExpect(expect);
  if (description !== undefined && (typeof description !== "string" || description.length > 200)) throw new Error("description must be up to 200 characters.");
  let check, existing;
  checksStore(path).update((data) => {
    const checks = validChecks(data);
    existing = checks.find((entry) => entry.name === name);
    if (!existing && checks.length >= MAX_CUSTOM_CHECKS) throw new Error(`At most ${MAX_CUSTOM_CHECKS} custom checks.`);
    check = { name, command: command.trim(), expect: normalized, description: description?.trim() || undefined,
      created_at: existing?.created_at ?? new Date().toISOString(), updated_at: new Date().toISOString() };
    return { ...data, checks: [...checks.filter((entry) => entry.name !== name), check] };
  });
  return { check, replaced: Boolean(existing) };
}

// Every custom check of a run in one PowerShell process (and, on a host, one
// connection). Each command runs in its own runspace, so one check's
// variables, `exit` or hang cannot reach the next: it is stopped after
// $params.timeout_ms. Output is the command's output followed by its errors,
// as plain text on every edition (runPowerShellJson turns PowerShell 7's
// ANSI colours off, PS_PLAIN_TEXT).
const CUSTOM_BATCH_SCRIPT = String.raw`
$results = @{}
foreach ($check in @($params.checks)) {
  $text = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([string]$check.command))
  $ps = [powershell]::Create()
  $entry = @{}
  try {
    [void]$ps.AddScript('$global:LASTEXITCODE = 0' + [Environment]::NewLine + $text + [Environment]::NewLine + '$global:EdithCheckEnd = [int]$LASTEXITCODE')
    $async = $ps.BeginInvoke()
    if (-not $async.AsyncWaitHandle.WaitOne([int]$params.timeout_ms)) {
      [void]$ps.BeginStop($null, $null)
      $entry = @{ error = 'Timed out after ' + [int]([int]$params.timeout_ms / 1000) + ' s; the check was stopped.' }
      $ps = $null
    } else {
      $failed = $false
      try { $out = @($ps.EndInvoke($async)) } catch { $failed = $true; $out = @([string]$_.Exception.InnerException.Message) }
      $output = (($out | Out-String -Width 4096) + ((@($ps.Streams.Error) | ForEach-Object { $_.ToString() }) -join [Environment]::NewLine))
      $end = $ps.Runspace.SessionStateProxy.GetVariable('EdithCheckEnd')
      if (-not $failed -and $null -eq $end) { $entry = @{ error = 'The command ended with exit before it finished; custom checks report through their output or the exit code of their last native command.' } }
      else {
        $code = if ($failed) { 1 } else { [int]$end }
        $entry = @{ exit_code = $code; output = $output.Substring(0, [Math]::Min($output.Length, 100000)) }
      }
    }
  } catch { $entry = @{ error = $_.Exception.Message } } finally { if ($ps) { $ps.Dispose() } }
  $results[[string]$check.name] = $entry
}
Write-EdithResult @{ checks = $results }
`;

// The custom checks that may run and the results of those that may not.
// checks.json can be edited by hand, so each command is tested again here.
async function prepareCustomChecks(checks, { signal, parse }) {
  const runnable = [];
  const refused = new Map();
  for (const check of checks) {
    const problem = await customCheckProblem(check.command, { parse, signal });
    if (problem) { refused.set(check.name, problem); continue; }
    try { runnable.push({ check, expect: normalizeExpect(check.expect) }); } catch (error) { refused.set(check.name, error.message); }
  }
  return { runnable, refused };
}

async function runCustomChecks(checks, { signal, run, remote, parse }) {
  const { runnable, refused } = await prepareCustomChecks(checks, { signal, parse });
  const error = (check, message) => ({ name: check.name, custom: true, status: "error", message, metrics: {} });
  let batch = { value: { checks: {} } };
  if (runnable.length) {
    const params = { timeout_ms: CUSTOM_TIMEOUT_MS, checks: runnable.map(({ check }) => ({ name: check.name, command: Buffer.from(check.command, "utf8").toString("base64") })) };
    batch = await runPowerShellJson(CUSTOM_BATCH_SCRIPT, { params, timeoutMs: CUSTOM_BATCH_BASE_MS + runnable.length * (CUSTOM_TIMEOUT_MS + 5_000), signal, ...(run ? { run } : {}), ...(remote ? { remote } : {}) });
  }
  const batchError = batch.error ?? batch.value?.__error;
  const byName = new Map(runnable.map((entry) => [entry.check.name, entry]));
  return checks.map((check) => {
    if (refused.has(check.name)) return error(check, refused.get(check.name));
    if (batchError) return error(check, batchError);
    const raw = batch.value?.checks?.[check.name];
    if (!raw) return error(check, "The check produced no result.");
    if (raw.error) return error(check, String(raw.error));
    return { name: check.name, custom: true, ...evaluateExpectation(byName.get(check.name).expect, { exit_code: Number(raw.exit_code), output: String(raw.output ?? "") }) };
  });
}

// ---------------------------------------------------------------------------
// Running checks
// ---------------------------------------------------------------------------

// Wraps raw check output into a result, mapping admin and applicability.
export function finishCheck(check, raw, { isAdmin, thresholds, now = Date.now() }) {
  const base = { name: check.name };
  if (!raw) return { ...base, status: "error", message: "The check produced no result.", metrics: {} };
  if (raw.error) {
    if (raw.denied && !isAdmin) return { ...base, status: "skipped", needs_admin: true, message: "needs admin", metrics: {} };
    return { ...base, status: "error", message: String(raw.error).slice(0, 300), metrics: {} };
  }
  if (raw.needs_admin || raw.data?.needs_admin) return { ...base, status: "skipped", needs_admin: true, message: "needs admin", metrics: {} };
  if (raw.data?.not_applicable) return { ...base, status: "skipped", message: String(raw.data.not_applicable), metrics: {} };
  try {
    const result = check.evaluate(raw.data, thresholds, now);
    if (result.items) result.items = result.items.slice(0, MAX_ITEMS);
    return { ...base, ...result };
  } catch (error) {
    return { ...base, status: "error", message: `Could not evaluate: ${error.message}`, metrics: {} };
  }
}

function batchScript(checks) {
  const blocks = checks.map((check) => [
    `try { $results['${check.name}'] = @{ data = (& {`,
    check.script,
    "}) } } catch {",
    `  $results['${check.name}'] = @{ error = $_.Exception.Message; denied = (($_.Exception -is [System.UnauthorizedAccessException]) -or ($_.Exception.Message -match 'access is denied|0x80070005|requires elevation|administrator')) }`,
    "}",
  ].join("\n"));
  return [
    `$isAdmin = ${PS_IS_ADMIN}`,
    "$results = @{}",
    ...blocks,
    "Write-EdithResult @{ is_admin = $isAdmin; ps_edition = [string]$PSVersionTable.PSEdition; checks = $results }",
  ].join("\n");
}

export function healthCatalog(customChecks = safeCustomChecks()) {
  return [
    ...BUILTIN_CHECKS.map((check) => ({ name: check.name, description: check.description, builtin: true })),
    ...customChecks.map((check) => ({ name: check.name, description: check.description ?? "", builtin: false, command: check.command, expect: check.expect })),
  ];
}

function safeCustomChecks() {
  try { return readCustomChecks(); } catch { return []; }
}

// Validates a check name list against the catalog. undefined = all checks.
export function selectChecks(names, customChecks = safeCustomChecks()) {
  const customNames = new Set(customChecks.map((check) => check.name));
  if (names === undefined || names === null) return { builtin: BUILTIN_CHECKS, custom: customChecks };
  if (!Array.isArray(names) || !names.length || names.some((name) => typeof name !== "string")) throw new Error("checks must be a nonempty list of check names.");
  const unknown = names.filter((name) => !BUILTIN_NAMES.has(name) && !customNames.has(name));
  if (unknown.length) throw new Error(`Unknown check(s): ${unknown.join(", ")}. Available: ${[...BUILTIN_NAMES, ...customNames].join(", ")}.`);
  const wanted = new Set(names);
  return { builtin: BUILTIN_CHECKS.filter((check) => wanted.has(check.name)), custom: customChecks.filter((check) => wanted.has(check.name)) };
}

export function summarize(results) {
  const summary = Object.fromEntries(STATUSES.map((status) => [status, 0]));
  for (const result of results) summary[result.status] = (summary[result.status] ?? 0) + 1;
  return summary;
}

// Runs checks: built-ins share one PowerShell process, custom checks share
// another (at the same time), and the event check runs in its own. `run` replaces runPowerShellScript and
// `parse` parsePowerShell (tests).
export async function runHealthChecks({ checks, thresholds: overrides, signal, run, customChecks, platform = process.platform, remote, parse } = {}) {
  const thresholds = resolveThresholds(overrides);
  const selected = selectChecks(checks, customChecks);
  const at = new Date().toISOString();
  const base = { at, computer: remote?.name ?? hostname() };
  if (platform !== "win32" && !run) {
    const results = [...selected.builtin, ...selected.custom].map((check) => ({ name: check.name, status: "skipped", message: "Windows only", metrics: {} }));
    return { ...base, is_admin: null, summary: summarize(results), results };
  }
  const scripted = selected.builtin.filter((check) => check.script);
  const runners = selected.builtin.filter((check) => check.run);
  const options = { ...(run ? { run } : {}), ...(remote ? { remote } : {}) };
  const batch = scripted.length
    ? runPowerShellJson(batchScript(scripted), { timeoutMs: BATCH_TIMEOUT_MS, signal, ...options })
    : Promise.resolve({ value: { checks: {} } });
  const ran = Promise.all(runners.map((check) => check.run({ thresholds, signal, run, remote }).catch((error) => ({ error: error.message }))));
  const customRun = selected.custom.length ? runCustomChecks(selected.custom, { signal, run, remote, parse }) : Promise.resolve([]);
  const [batchResult, runResults, custom] = await Promise.all([batch, ran, customRun]);
  const isAdmin = typeof batchResult.value?.is_admin === "boolean" ? batchResult.value.is_admin : null;
  // The PowerShell edition that ran the checks ("Core" or "Desktop"), kept
  // with a baseline: output read by another edition may differ for that alone.
  const psEdition = typeof batchResult.value?.ps_edition === "string" && batchResult.value.ps_edition ? batchResult.value.ps_edition.slice(0, 20) : undefined;
  const batchError = batchResult.error ?? batchResult.value?.__error;
  const now = Date.now();
  const byName = new Map();
  for (const check of scripted) {
    const raw = batchError ? { error: `Health check run failed: ${batchError}` } : batchResult.value?.checks?.[check.name];
    byName.set(check.name, finishCheck(check, raw, { isAdmin, thresholds, now }));
  }
  runners.forEach((check, index) => byName.set(check.name, finishCheck(check, runResults[index], { isAdmin, thresholds, now })));
  const results = [...selected.builtin.map((check) => byName.get(check.name)), ...custom];
  return { ...base, is_admin: isAdmin, ...(psEdition ? { ps_edition: psEdition } : {}), summary: summarize(results), results };
}

// ---------------------------------------------------------------------------
// Baseline and change detection (pure diff)
// ---------------------------------------------------------------------------

const SEVERITY = { ok: 0, warn: 1, fail: 2 };

function compactResult(result) {
  const compact = { status: result.status, message: String(result.message ?? "").slice(0, 300) };
  if (result.items) compact.items = result.items.slice(0, MAX_ITEMS);
  if (result.metrics && Object.keys(result.metrics).length) compact.metrics = result.metrics;
  if (result.needs_admin) compact.needs_admin = true;
  return compact;
}

function compactResults(results) {
  return Object.fromEntries(results.map((result) => [result.name, compactResult(result)]));
}

// Reference and current are { name: { status, message, items? } } maps (or
// arrays of results). Returns a list of changes; only differences appear.
export function diffResults(reference, current) {
  const before = Array.isArray(reference) ? compactResults(reference) : reference ?? {};
  const after = Array.isArray(current) ? compactResults(current) : current ?? {};
  const changes = [];
  for (const [name, now] of Object.entries(after)) {
    const was = before[name];
    const describe = (type, text) => changes.push({ check: name, type, from: was?.status ?? null, to: now.status, message: `${name}: ${text}` });
    // A check that was skipped last time says nothing about its state then:
    // a problem it reports now is new, as for a check with no reference (#653).
    if (!was || was.status === "skipped") {
      if (now.status === "warn" || now.status === "fail") describe("new_failure", `${now.status} (${now.message})`);
      else if (now.status === "error") describe("check_error", `could not run (${now.message})`);
    } else if (was.status !== now.status && now.status !== "skipped") {
      if (now.status === "error") describe("check_error", `${was.status} → error (${now.message})`);
      else if (was.status === "error") describe(now.status === "ok" ? "recovered" : "new_failure", `error → ${now.status} (${now.message})`);
      else if (SEVERITY[now.status] > SEVERITY[was.status]) describe(was.status === "ok" ? "new_failure" : "worsened", `${was.status} → ${now.status} (${now.message})`);
      else describe(now.status === "ok" ? "recovered" : "improved", `${was.status} → ${now.status} (${now.message})`);
    }
    if (was && Array.isArray(was.items) && Array.isArray(now.items) && !["error", "skipped"].includes(now.status) && !["error", "skipped"].includes(was.status)) {
      const old = new Set(was.items);
      const fresh = new Set(now.items);
      const added = now.items.filter((item) => !old.has(item));
      const removed = was.items.filter((item) => !fresh.has(item));
      if (added.length || removed.length) {
        const [addLabel, removeLabel] = DRIFT_LABELS[name] ?? ["added", "removed"];
        const parts = [];
        if (added.length) parts.push(`${addLabel}: ${added.slice(0, 5).join("; ")}${added.length > 5 ? ` (+${added.length - 5} more)` : ""}`);
        if (removed.length) parts.push(`${removeLabel}: ${removed.slice(0, 5).join("; ")}${removed.length > 5 ? ` (+${removed.length - 5} more)` : ""}`);
        changes.push({ check: name, type: "drift", added, removed, message: `${name}: ${parts.join("; ")}` });
      }
    }
  }
  return changes;
}

// A note when a run and its baseline were taken by different PowerShell
// editions (Windows PowerShell 5.1, PowerShell 7), or null.
export function editionChangeNote(baseline, run) {
  const from = baseline?.ps_edition, to = run?.ps_edition;
  if (!from || !to || from === to) return null;
  const name = (edition) => (edition === "Core" ? "PowerShell 7" : "Windows PowerShell 5.1");
  return `The baseline was taken in ${name(from)} and this run in ${name(to)}; a difference, especially in a custom check's output, may come from that alone.`;
}

const usableBaseline = (data) => (data && data.checks && typeof data.checks === "object" ? data : null);

export function readBaseline(path = BASELINE_PATH) {
  return usableBaseline(baselineStore(path).read());
}

// Where a host's baseline is kept: this machine (LOCAL_HOST) keeps the
// original baseline.json, an inventory host baselines/<host>.json.
export function baselinePathFor(host = LOCAL_HOST, { directory = HOST_BASELINES_DIR, localPath = BASELINE_PATH } = {}) {
  const key = String(host ?? LOCAL_HOST).trim().toLowerCase();
  if (key === LOCAL_HOST) return localPath;
  if (!HOST_NAME_PATTERN.test(key)) throw new Error(`Invalid host name ${String(host).slice(0, 80)}.`);
  return join(directory, `${key}.json`);
}

// The inventory hosts that have a saved baseline.
export function hostBaselineNames(directory = HOST_BASELINES_DIR) {
  try {
    return readdirSync(directory).filter((name) => name.endsWith(".json")).map((name) => name.slice(0, -5))
      .filter((name) => HOST_NAME_PATTERN.test(name) && name !== LOCAL_HOST).sort();
  } catch { return []; }
}

// Saves results as the baseline. A partial run updates only those checks.
export function saveBaseline(run, path = BASELINE_PATH) {
  return baselineStore(path).update((stored) => {
    const checks = { ...(usableBaseline(stored)?.checks ?? {}), ...compactResults(run.results) };
    return { created_at: run.at, updated_at: new Date().toISOString(), computer: run.computer, ...(run.ps_edition ? { ps_edition: run.ps_edition } : {}), checks };
  });
}

// ---------------------------------------------------------------------------
// History: ~/.edith/health/history/<YYYY-MM-DD>.json, pruned after 90 days
// ---------------------------------------------------------------------------

function localDate(date) {
  const pad = (value) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function historyFiles(directory) {
  try { return readdirSync(directory).filter((name) => /^\d{4}-\d{2}-\d{2}\.json$/.test(name)).sort(); } catch { return []; }
}

export function pruneHistory({ directory = HISTORY_DIR, now = new Date(), days = HISTORY_RETENTION_DAYS } = {}) {
  const cutoff = localDate(new Date(now.getTime() - days * DAY_MS));
  const removed = [];
  for (const name of historyFiles(directory)) {
    if (name.slice(0, 10) < cutoff) { rmSync(join(directory, name), { force: true }); removed.push(name); }
  }
  return removed;
}

export function appendHistory(entry, { directory = HISTORY_DIR, now = new Date() } = {}) {
  const path = join(directory, `${localDate(now)}.json`);
  historyStore(path).update((data) => ({ ...data, runs: [...asArray(data.runs), entry].slice(-MAX_RUNS_PER_HISTORY_FILE) }));
  pruneHistory({ directory, now });
  return path;
}

// The job's newest run. host: the newest run on that host of a job with
// hosts (entries of a job without hosts have no host). withResults skips
// runs where the host could not be checked.
export function lastHistoryRun(jobId, { directory = HISTORY_DIR, maxFiles = 100, host, withResults = false } = {}) {
  const matches = (run) => run?.job_id === jobId && (host === undefined ? run.host === undefined : run.host === host)
    && (!withResults || (run.results && typeof run.results === "object"));
  for (const name of historyFiles(directory).reverse().slice(0, maxFiles)) {
    const match = asArray(readJsonOr(join(directory, name), null)?.runs).filter(matches).at(-1);
    if (match) return match;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Scheduled health jobs
// ---------------------------------------------------------------------------

// A job's hosts as stored: lowercase names and tag:<tag> entries, without
// repeats. Whether they exist is checked when the job is scheduled; tags
// resolve again at every run.
export function normalizeHostEntries(hosts) {
  if (!Array.isArray(hosts) || !hosts.length || hosts.length > MAX_JOB_HOST_ENTRIES) {
    throw new Error(`hosts must list 1-${MAX_JOB_HOST_ENTRIES} host names or tag:<tag> entries.`);
  }
  const entries = [];
  for (const raw of hosts) {
    const entry = typeof raw === "string" ? raw.trim().toLowerCase() : "";
    if (!entry || entry.length > 255 || entry === "tag:") throw new Error("hosts must list host names or tag:<tag> entries.");
    if (!entries.includes(entry)) entries.push(entry);
  }
  return entries;
}

export function normalizeHealthJobOptions({ checks, notify = "changes", thresholds, hosts } = {}) {
  if (!NOTIFY_POLICIES.includes(notify)) throw new Error(`notify must be one of ${NOTIFY_POLICIES.join(", ")}.`);
  if (checks !== undefined) selectChecks(checks);
  resolveThresholds(thresholds);
  return { checks: checks ?? null, notify, ...(thresholds ? { thresholds } : {}), ...(hosts !== undefined ? { hosts: normalizeHostEntries(hosts) } : {}) };
}

export function shouldNotify(policy, { summary, changes }) {
  if (policy === "always") return true;
  if (policy === "failures") return (summary.fail ?? 0) > 0;
  return changes.length > 0;
}

function summaryLine(summary) {
  return STATUSES.filter((status) => summary[status]).map((status) => `${summary[status]} ${status}`).join(", ") || "no checks";
}

export function notificationText({ summary, changes }) {
  const head = summaryLine(summary);
  const detail = changes.length ? ` · ${changes.length} change(s): ${changes.slice(0, 3).map((change) => change.message).join("; ")}` : "";
  return `${head}${detail}`.slice(0, 480);
}

// One computer's part of a report: its facts, changes and checks, with
// section headings at `level` (## in a one-computer report).
function runReportLines({ run, changes, baselineChanges, reference }, level = "##") {
  const lines = [`- Computer: ${run.computer}`, `- Time: ${run.at}`,
    `- Administrator: ${run.is_admin === null ? "unknown" : run.is_admin ? "yes" : "no"}`, `- Summary: ${summaryLine(run.summary)}`,
    `- Compared with: ${reference}`, "", `${level} Changes`, ""];
  lines.push(...(changes.length ? changes.map((change) => `- ${change.message}`) : ["- none"]));
  if (baselineChanges) lines.push("", `${level} Differences from baseline`, "", ...(baselineChanges.length ? baselineChanges.map((change) => `- ${change.message}`) : ["- none"]));
  lines.push("", `${level} Checks`, "");
  for (const result of run.results) {
    lines.push(`- **${result.name}**: ${result.status}${result.needs_admin ? " (needs admin)" : ""}: ${result.message}`);
    if (result.metrics && Object.keys(result.metrics).length) lines.push(`  - metrics: \`${JSON.stringify(result.metrics).slice(0, 1_500)}\``);
  }
  return lines;
}

function reportMarkdown({ job, run, changes, baselineChanges, reference }) {
  const lines = [`# Health check${job ? `: ${job.name}` : ""}`, "", ...runReportLines({ run, changes, baselineChanges, reference })];
  return `${lines.join("\n")}\n`;
}

// A report of a job with hosts: a section per host, in the job's order.
function hostsReportMarkdown({ job, at, summary, sections }) {
  const unreachable = sections.filter((section) => section.error).length;
  const lines = [`# Health check${job ? `: ${job.name}` : ""}`, "", `- Time: ${at}`,
    `- Hosts: ${sections.length}${unreachable ? ` (${unreachable} could not be checked)` : ""}`, `- Summary: ${summaryLine(summary)}`];
  for (const section of sections) {
    lines.push("", `## ${section.host}`, "");
    if (section.error) lines.push(`- Could not be checked: ${section.error}`);
    else lines.push(...runReportLines(section, "###"));
  }
  return `${lines.join("\n")}\n`;
}

// Local jobs and each inventory host compare against their own history.
function compareRun(run, previous, pathForRun) {
  let baseline;
  try { baseline = readBaseline(pathForRun()); } catch { /* missing or unreadable */ }
  return {
    changes: diffResults(previous?.results ?? baseline?.checks ?? {}, run.results),
    baselineChanges: baseline && previous ? diffResults(baseline.checks, run.results) : null,
    reference: previous ? `previous run (${previous.at})` : baseline ? `baseline (${baseline.created_at})` : "nothing (first run)",
  };
}

function healthReport({ at, summary }, changes, markdown, writeOutput) {
  let reportPath = null;
  if (writeOutput) {
    try { reportPath = writeOutput({ kind: "health-report", text: markdown, extension: "md" }).path; } catch { /* keep the inline report */ }
  }
  return { at, summary, changes: changes.length, change_lines: changes.slice(0, 5).map(change => change.message.slice(0, 200)), report_path: reportPath };
}

// Runs one scheduled health job: checks, comparison with the job's previous
// run (else the baseline), report file, history entry and notify decision.
// A job with hosts runs per host instead (runScheduledHealthOnHosts); its
// resolveHosts option says how to reach them.
export async function runScheduledHealth(job, { runChecks = runHealthChecks, writeOutput, historyDir = HISTORY_DIR, baselinePath = BASELINE_PATH, now = () => new Date(), ...hostOptions } = {}) {
  const options = job.health ?? {};
  if (Array.isArray(options.hosts)) return runScheduledHealthOnHosts(job, { runChecks, writeOutput, historyDir, localBaselinePath: baselinePath, now, ...hostOptions });
  const run = await runChecks({ checks: options.checks ?? undefined, thresholds: options.thresholds });
  const previous = lastHistoryRun(job.id, { directory: historyDir });
  const { changes, baselineChanges, reference } = compareRun(run, previous, () => baselinePath);
  const markdown = reportMarkdown({ job, run, changes, baselineChanges, reference });
  const health = healthReport(run, changes, markdown, writeOutput);
  appendHistory({ at: run.at, job_id: job.id, job_name: job.name, summary: run.summary, changes: changes.map(({ check, type, message }) => ({ check, type, message })), results: compactResults(run.results) },
    { directory: historyDir, now: now() });
  const policy = options.notify ?? "changes";
  const ranAny = run.results.some((result) => result.status !== "error");
  return {
    outcome: ranAny ? "Finished" : "Needs attention", run, changes, baselineChanges, markdown, health,
    notify: shouldNotify(policy, { summary: run.summary, changes }) ? notificationText({ summary: run.summary, changes }) : null,
  };
}

// ---------------------------------------------------------------------------
// Scheduled health jobs on inventory hosts
// ---------------------------------------------------------------------------

// A host's history of a job with hosts: a folder of its own under
// history/hosts, so a job with many hosts never crowds the runs of other
// jobs out of the bounded day files. An entry that names no host (an empty
// tag, a removed host's misspelling) gets a folder starting with "_", which
// no host name can.
export function hostHistoryDir(host, historyDir = HISTORY_DIR) {
  const key = String(host ?? "").trim().toLowerCase();
  const folder = HOST_NAME_PATTERN.test(key) ? key : `_${key.replace(/[^a-z0-9_-]+/g, "-").slice(0, 60)}`;
  return join(historyDir, "hosts", folder);
}

// One host's checks. A host that cannot be reached at all (every check
// failed to run, for example WinRM refused the connection) is reported as
// not checked, like one whose target could not be resolved.
async function checkHost(target, { options, runChecks }) {
  if (target.error) return { host: target.name, error: String(target.error) };
  try {
    const run = await runChecks({ checks: options.checks ?? undefined, thresholds: options.thresholds, ...(target.remote ? { remote: target.remote } : {}) });
    if (run.results.length && run.results.every((result) => result.status === "error")) return { host: target.name, error: run.results[0].message };
    return { host: target.name, run };
  } catch (error) { return { host: target.name, error: error.message }; }
}

// What changed on one host since its previous run, else its baseline.
function compareHost(checked, { job, historyDir, baselineDir, localBaselinePath }) {
  const { host } = checked;
  const directory = hostHistoryDir(host, historyDir);
  const last = lastHistoryRun(job.id, { directory, host });
  if (checked.error) {
    const changes = last?.error ? [] : [{ check: "host", type: "host_unreachable", message: `could not be checked (${checked.error})` }];
    return { ...checked, changes };
  }
  const previous = last?.results ? last : lastHistoryRun(job.id, { directory, host, withResults: true });
  const path = () => baselinePathFor(host, { directory: baselineDir, localPath: localBaselinePath });
  const comparison = compareRun(checked.run, previous, path);
  if (last?.error) comparison.changes.unshift({ check: "host", type: "host_reachable", message: "could be checked again" });
  return { ...checked, ...comparison };
}

// Runs a scheduled health job with hosts: each host is checked (a few at a
// time), compared with its own previous run or baseline and recorded in the
// history under its name; one report has a section per host and one
// notification covers them all. A host that cannot be resolved or reached
// is one failed row and the others are still reported.
// resolveHosts(entries) returns [{ name, remote?, error? }] (the health
// feature resolves the inventory; tests pass their own).
async function runScheduledHealthOnHosts(job, {
  resolveHosts, runChecks = runHealthChecks, writeOutput, historyDir = HISTORY_DIR, baselineDir = HOST_BASELINES_DIR,
  localBaselinePath = BASELINE_PATH, now = () => new Date(),
} = {}) {
  const options = job.health ?? {};
  if (typeof resolveHosts !== "function") throw new Error("Health checks on inventory hosts are not available here.");
  const targets = (await resolveHosts(options.hosts)).map((target, index) => (index < MAX_JOB_HOSTS || target.error ? target
    : { name: target.name, error: `not checked: one health job checks at most ${MAX_JOB_HOSTS} hosts; split the hosts between jobs` }));
  const checked = await mapLimit(targets, HOST_CONCURRENCY, (target) => checkHost(target, { options, runChecks }));
  const sections = checked.map((section) => compareHost(section, { job, historyDir, baselineDir, localBaselinePath }));
  const at = now().toISOString();
  const summary = Object.fromEntries(STATUSES.map((status) => [status, 0]));
  for (const section of sections) {
    if (section.error) summary.error += 1;
    else for (const status of STATUSES) summary[status] += section.run.summary[status] ?? 0;
  }
  const changes = sections.flatMap((section) => section.changes.map((change) => ({ ...change, host: section.host, message: `${section.host}: ${change.message}` })));
  const markdown = hostsReportMarkdown({ job, at, summary, sections });
  const health = healthReport({ at, summary }, changes, markdown, writeOutput);
  for (const section of sections) {
    const entry = { at: section.run?.at ?? at, job_id: job.id, job_name: job.name, host: section.host,
      changes: section.changes.map(({ check, type, message }) => ({ check, type, message })) };
    appendHistory(section.error ? { ...entry, error: section.error.slice(0, 300) }
      : { ...entry, summary: section.run.summary, results: compactResults(section.run.results) }, { directory: hostHistoryDir(section.host, historyDir), now: now() });
  }
  const unreachable = sections.filter((section) => section.error).length;
  health.hosts = { total: sections.length, unreachable };
  const policy = options.notify ?? "changes";
  const ranAny = sections.some((section) => section.run?.results.some((result) => result.status !== "error"));
  // A host that could not be checked counts as a failure for notify: failures.
  const notify = shouldNotify(policy, { summary, changes }) || (policy === "failures" && unreachable > 0);
  return {
    outcome: ranAny ? "Finished" : "Needs attention", sections, changes, markdown, health,
    notify: notify ? notificationText({ summary, changes }) : null,
  };
}
