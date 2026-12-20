// Windows event log triage: Get-WinEvent with -FilterHashtable (filtered in
// the event log service, not in PowerShell), then grouping and message
// normalization in Node. Read-only. Used by the event_log_query tool and the
// event_errors health check.
import { runPowerShellJson } from "./powershell-json.js";
import { isLocalHostName } from "./hosts.js";
import { listMemories } from "./memory.js";
import { redactText } from "./learning/redact.js";

export const LEVELS = { critical: 1, error: 2, warning: 3, information: 4 };
const LEVEL_NAMES = { 0: "information", 1: "critical", 2: "error", 3: "warning", 4: "information", 5: "verbose" };
const LEVEL_RANK = { critical: 4, error: 3, warning: 2, information: 1, verbose: 0 };
export const DEFAULT_MAX_EVENTS = 2_000;
export const MAX_EVENTS_CAP = 20_000;
const DEFAULT_SINCE_HOURS = 24;
const MAX_SINCE_HOURS = 24 * 366;
const MESSAGE_CHARS = 300;
const DEFAULT_TOP = 25;
const MAX_TOP = 100;
const MAX_FILTER_ITEMS = 20;
const GROUP_BY = ["provider_id", "provider", "id", "none"];
const LOG_NAME_PATTERN = /^[\w .\-/%]{1,256}$/;

function levelName(level) {
  return LEVEL_NAMES[Number(level)] ?? "information";
}

// Collapses the variable parts of an event message (GUIDs, numbers, hex,
// addresses, times, SIDs, quoted values) so similar messages group together.
export function normalizeMessage(message, limit = MESSAGE_CHARS) {
  const text = String(message ?? "")
    .replace(/\{?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\}?/gi, "<guid>")
    .replace(/\bS-1-\d+(?:-\d+)+\b/g, "<sid>")
    .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?/g, "<time>")
    .replace(/\b\d{1,2}\/\d{1,2}\/\d{2,4}\b/g, "<date>")
    .replace(/\b\d{1,2}:\d{2}(?::\d{2})?(?:\s?[AP]M)?\b/gi, "<time>")
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g, "<ip>")
    .replace(/\b0x[0-9a-f]+\b/gi, "<hex>")
    .replace(/\b[0-9a-f]{16,}\b/gi, "<hex>")
    .replace(/\b\d+(?:[.,]\d+)*\b/g, "<n>")
    .replace(/\s+/g, " ")
    .trim();
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

function groupKey(event, groupBy) {
  if (groupBy === "provider") return event.provider;
  if (groupBy === "id") return String(event.id);
  if (groupBy === "none") return `${event.record_id}\0${event.log ?? ""}`;
  return `${event.provider}/${event.id}`;
}

// A memory scope slug for fixes recorded against one provider/id, e.g.
// "event-microsoft-windows-kernel-power-41". memory_save scopes are
// lowercase slugs, so "event:<Provider>/<Id>" is spelled this way.
export function eventMemoryScope(provider, id) {
  const slug = String(provider ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  const suffix = `-${Number.isSafeInteger(Number(id)) ? Number(id) : "x"}`;
  return `event-${slug}`.slice(0, 64 - suffix.length).replace(/-+$/, "") + suffix;
}

// Groups events into { groups, totals }. Groups are sorted by count, then by
// most recent; each carries a representative (most common) normalized message.
export function groupEvents(events, { groupBy = "provider_id", top = DEFAULT_TOP } = {}) {
  const groups = new Map();
  const byLevel = {};
  let first = null;
  let last = null;
  for (const event of events) {
    const level = levelName(event.level);
    byLevel[level] = (byLevel[level] ?? 0) + 1;
    if (event.time && (!first || event.time < first)) first = event.time;
    if (event.time && (!last || event.time > last)) last = event.time;
    const key = groupKey(event, groupBy);
    let group = groups.get(key);
    if (!group) {
      group = { provider: event.provider, id: event.id, log: event.log, level, count: 0, first: event.time, last: event.time, messages: new Map(), providers: new Set(), ids: new Set() };
      groups.set(key, group);
    }
    group.count++;
    if (LEVEL_RANK[level] > LEVEL_RANK[group.level]) group.level = level;
    if (event.time && event.time < group.first) group.first = event.time;
    if (event.time && event.time > group.last) group.last = event.time;
    group.providers.add(event.provider);
    group.ids.add(event.id);
    const normalized = normalizeMessage(event.message);
    group.messages.set(normalized, (group.messages.get(normalized) ?? 0) + 1);
  }
  const all = [...groups.values()].map((group) => {
    const [message] = [...group.messages.entries()].sort((a, b) => b[1] - a[1])[0] ?? [""];
    const entry = { count: group.count, level: group.level, first: group.first, last: group.last, message, variants: group.messages.size };
    if (groupBy !== "id") entry.provider = group.provider; else entry.providers = [...group.providers].slice(0, 5);
    if (groupBy !== "provider") entry.id = group.id; else entry.ids = [...group.ids].slice(0, 10);
    if (group.log) entry.log = group.log;
    return entry;
  }).sort((a, b) => b.count - a.count || String(b.last).localeCompare(String(a.last)));
  const limit = Math.min(MAX_TOP, Math.max(1, Number.isSafeInteger(top) ? top : DEFAULT_TOP));
  return {
    groups: all.slice(0, limit),
    totals: { events: events.length, groups: all.length, groups_shown: Math.min(limit, all.length), by_level: byLevel, first, last },
  };
}

// Fixes previously saved with memory_save under the group's scope. Read-only.
export function knownFixesFor(groups, memories = listMemories()) {
  const wanted = new Map();
  for (const group of groups) {
    if (group.provider && group.id !== undefined) wanted.set(eventMemoryScope(group.provider, group.id), `${group.provider}/${group.id}`);
  }
  const fixes = [];
  for (const memory of memories) {
    if (memory.status !== "active" || !wanted.has(memory.application)) continue;
    fixes.push({ event: wanted.get(memory.application), memory: memory.name, description: redactText(memory.description),
      preview: redactText(memory.content).replace(/\s+/g, " ").slice(0, 300) });
  }
  return fixes.slice(0, 20);
}

function stringList(value, name) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_FILTER_ITEMS || value.some((item) => typeof item !== "string" || !item.trim() || item.length > 256)) {
    throw new Error(`${name} must be a list of at most ${MAX_FILTER_ITEMS} names.`);
  }
  return value.map((item) => item.trim());
}

const isLocalComputer = (computer) => computer === undefined || computer === null || computer === "" || isLocalHostName(computer);

function parseTime(value, name) {
  const time = Date.parse(value);
  if (typeof value !== "string" || Number.isNaN(time)) throw new Error(`${name} must be an ISO date/time.`);
  return new Date(time);
}

// Validates tool arguments into a query. Throws with a model-facing message.
export function normalizeQuery(args = {}) {
  if (typeof args.log !== "string" || !LOG_NAME_PATTERN.test(args.log.trim())) {
    throw new Error('log is required, e.g. "System", "Application", "Security" or "Microsoft-Windows-TaskScheduler/Operational".');
  }
  if (!isLocalComputer(args.computer)) throw new Error("Only the local computer is supported for now (computer: \"localhost\").");
  const levels = args.levels === undefined ? [] : args.levels;
  if (!Array.isArray(levels) || levels.some((level) => !Object.hasOwn(LEVELS, level))) {
    throw new Error("levels must list any of critical, error, warning, information.");
  }
  const eventIds = args.event_ids === undefined ? [] : args.event_ids;
  if (!Array.isArray(eventIds) || eventIds.length > MAX_FILTER_ITEMS || eventIds.some((id) => !Number.isSafeInteger(id) || id < 0 || id > 65535)) {
    throw new Error(`event_ids must be at most ${MAX_FILTER_ITEMS} integers 0-65535.`);
  }
  let start;
  let end = null;
  if (args.start !== undefined || args.end !== undefined) {
    if (args.end !== undefined) end = parseTime(args.end, "end");
    start = args.start !== undefined ? parseTime(args.start, "start") : new Date(end.getTime() - DEFAULT_SINCE_HOURS * 3_600_000);
    if (end && end <= start) throw new Error("end must be after start.");
  } else {
    const hours = args.since_hours === undefined ? DEFAULT_SINCE_HOURS : Number(args.since_hours);
    if (!Number.isFinite(hours) || hours <= 0 || hours > MAX_SINCE_HOURS) throw new Error(`since_hours must be between 0 and ${MAX_SINCE_HOURS}.`);
    start = new Date(Date.now() - hours * 3_600_000);
  }
  const maxEvents = args.max_events === undefined ? DEFAULT_MAX_EVENTS : args.max_events;
  if (!Number.isSafeInteger(maxEvents) || maxEvents < 1 || maxEvents > MAX_EVENTS_CAP) throw new Error(`max_events must be 1-${MAX_EVENTS_CAP}.`);
  const groupBy = args.group_by ?? "provider_id";
  if (!GROUP_BY.includes(groupBy)) throw new Error(`group_by must be one of ${GROUP_BY.join(", ")}.`);
  if (args.contains !== undefined && (typeof args.contains !== "string" || args.contains.length > 500)) throw new Error("contains must be text up to 500 characters.");
  const levelNumbers = [...new Set(levels.flatMap((level) => level === "information" ? [0, 4] : [LEVELS[level]]))];
  return {
    logs: [args.log.trim()], levels: levelNumbers, providers: stringList(args.providers, "providers"), eventIds,
    start: start.toISOString(), end: end ? end.toISOString() : null, maxEvents, groupBy,
    contains: args.contains?.trim() || "", top: args.top,
  };
}

// Writes one JSON object per event to events.jsonl. JavaScriptSerializer is
// much faster than ConvertTo-Json in Windows PowerShell 5.1. PowerShell 7
// uses ConvertTo-Json: there the assembly loads but serializing fails
// (System.Web is .NET Framework only). The time window arrives as epoch
// milliseconds, never as date text, which PowerShell editions read
// differently.
const QUERY_SCRIPT = String.raw`
$filter = @{ LogName = [string[]]@($params.logs); StartTime = [DateTimeOffset]::FromUnixTimeMilliseconds([long]$params.start_ms).LocalDateTime }
if ($null -ne $params.end_ms) { $filter.EndTime = [DateTimeOffset]::FromUnixTimeMilliseconds([long]$params.end_ms).LocalDateTime }
if (@($params.levels).Count -gt 0) { $filter.Level = [int[]]@($params.levels) }
if (@($params.providers).Count -gt 0) { $filter.ProviderName = [string[]]@($params.providers) }
if (@($params.eventIds).Count -gt 0) { $filter.Id = [int[]]@($params.eventIds) }
$path = Join-Path $EdithDir 'events.jsonl'
$writer = New-Object System.IO.StreamWriter($path, $false, (New-Object System.Text.UTF8Encoding $false))
$serializer = $null
if ($PSVersionTable.PSEdition -ne 'Core') { try { Add-Type -AssemblyName System.Web.Extensions; $serializer = New-Object System.Web.Script.Serialization.JavaScriptSerializer; $serializer.MaxJsonLength = 16777216 } catch { $serializer = $null } }
$count = 0
$status = 'ok'
$detail = ''
try {
  Get-WinEvent -FilterHashtable $filter -MaxEvents ([int]$params.maxEvents) -ErrorAction Stop | ForEach-Object {
    $message = $_.Message
    if (-not $message) { $message = (@($_.Properties | ForEach-Object { [string]$_.Value }) -join ' | ') }
    $row = @{ time = $_.TimeCreated.ToUniversalTime().ToString('o'); level = [int]$_.Level; provider = [string]$_.ProviderName; id = [int]$_.Id; record_id = [long]$_.RecordId; log = [string]$_.LogName; message = [string]$message }
    if ($serializer) { $writer.WriteLine($serializer.Serialize($row)) } else { $writer.WriteLine((ConvertTo-Json -InputObject $row -Compress)) }
    $count++
  }
} catch {
  $id = [string]$_.FullyQualifiedErrorId
  $text = $_.Exception.Message
  if ($id -like 'NoMatchingEventsFound*' -or $text -match 'No events were found') { $status = 'empty' }
  elseif ($_.Exception -is [System.UnauthorizedAccessException] -or $text -match 'unauthorized operation|Access is denied') { $status = 'denied'; $detail = $text }
  elseif ($id -like 'NoMatchingLogsFound*' -or $text -match 'There is not an event log') { $status = 'no_log'; $detail = $text }
  else { $status = 'error'; $detail = $text }
} finally { $writer.Close() }
# -FilterHashtable reports "no events" for a log the user may not read
# (Security without elevation), so an empty result is probed directly.
if ($status -eq 'empty' -or ($status -eq 'ok' -and $count -eq 0)) {
  foreach ($log in @($params.logs)) {
    try { Get-WinEvent -LogName $log -MaxEvents 1 -ErrorAction Stop | Out-Null }
    catch {
      if ($_.Exception -is [System.UnauthorizedAccessException] -or $_.Exception.Message -match 'unauthorized operation|Access is denied') { $status = 'denied'; $detail = $_.Exception.Message; break }
    }
  }
}
Write-EdithResult @{ status = $status; detail = $detail; count = $count }
`;

function parseEventLines(text) {
  const events = [];
  for (const line of String(text ?? "").split(/\r?\n/)) {
    if (!line.trim()) continue;
    let event;
    try { event = JSON.parse(line); } catch { return null; }
    if (!Number.isInteger(event?.id) || !Number.isInteger(event.level) || !Number.isInteger(event.record_id) ||
        typeof event.provider !== "string" || typeof event.log !== "string" || typeof event.time !== "string" ||
        typeof event.message !== "string") return null;
    events.push(event);
  }
  return events;
}

function timeoutFor(maxEvents) {
  return Math.min(300_000, 60_000 + maxEvents * 10);
}

// The QUERY_SCRIPT parameters of a validated query.
export function eventQueryParams(query) {
  return {
    logs: query.logs, start_ms: Date.parse(query.start), end_ms: query.end ? Date.parse(query.end) : null,
    levels: query.levels, providers: query.providers, eventIds: query.eventIds, maxEvents: query.maxEvents,
  };
}

// Runs a validated query. Resolves { events, truncated, status } or { error, needs_admin? }.
export async function fetchEvents(query, { signal, run, remote } = {}) {
  if (process.platform !== "win32" && !run) return { error: "Windows event logs are only available on Windows." };
  const result = await runPowerShellJson(QUERY_SCRIPT, {
    params: eventQueryParams(query),
    timeoutMs: timeoutFor(query.maxEvents), signal, files: ["events.jsonl"], ...(run ? { run } : {}), ...(remote ? { remote } : {}),
  });
  if (result.error) return { error: result.error, outcome_unknown: result.outcome_unknown };
  const value = result.value ?? {};
  if (value.__error) return { error: value.__error, needs_admin: Boolean(value.__denied) || undefined };
  if (value.status === "denied") {
    return { error: `Reading the ${query.logs.join(", ")} log needs administrator rights. Run Orion as administrator (elevated) to read it.`, needs_admin: true };
  }
  if (value.status === "no_log") return { error: `No event log named ${query.logs.join(", ")} on this computer. Use event_log_list to find log names.` };
  if (value.status === "error") return { error: value.detail || "Get-WinEvent failed." };
  // A missing or partly transferred file must never produce a healthy
  // event_errors report. The collector counts the lines it wrote.
  const text = result.files["events.jsonl"];
  const events = parseEventLines(text);
  if (!events || events.length !== value.count || !["ok", "empty"].includes(value.status) ||
      (value.status === "ok" && text == null) ||
      (value.status === "empty" && events.length)) {
    return { error: "The Windows event log result was incomplete or unreadable. Try a shorter time range or fewer events." };
  }
  return { events, truncated: events.length >= query.maxEvents, status: value.status };
}

function eventFileText(events) {
  return events.map(({ time, level, provider, id, record_id, log, message }) =>
    JSON.stringify({ time, level: levelName(level), provider, id, record_id, log, message })).join("\n") + (events.length ? "\n" : "");
}

// The full event_log_query result. writeOutput is writeOutputFile (injected for tests).
export async function queryEventLog(args = {}, { signal, run, writeOutput, memories, remote } = {}) {
  let query;
  try { query = normalizeQuery(args); } catch (error) { return { error: error.message }; }
  const fetched = await fetchEvents(query, { signal, run, remote });
  if (fetched.error) return { error: fetched.error, ...(fetched.needs_admin ? { needs_admin: true } : {}), ...(fetched.outcome_unknown ? { outcome_unknown: true } : {}) };
  let events = fetched.events;
  const fetchedCount = events.length;
  if (query.contains) {
    const needle = query.contains.toLowerCase();
    events = events.filter((event) => String(event.message ?? "").toLowerCase().includes(needle));
  }
  const { groups, totals } = groupEvents(events, { groupBy: query.groupBy, top: query.top });
  const result = {
    log: query.logs.join(", "), since: query.start, until: query.end ?? new Date().toISOString(),
    fetched: fetchedCount, matched: totals.events, groups_total: totals.groups, groups_shown: totals.groups_shown,
    by_level: totals.by_level, first: totals.first, last: totals.last, truncated: fetched.truncated,
    ...(fetched.truncated ? { note: `Stopped at max_events (${query.maxEvents}); newest events first. Narrow the filter or raise max_events for a complete count.` } : {}),
    ...(query.contains ? { contains_filter: `applied after fetch; ${events.length} of ${fetchedCount} matched` } : {}),
    groups: query.groupBy === "provider_id" ? groups.map((group) => ({ ...group, memory_scope: eventMemoryScope(group.provider, group.id) })) : groups,
  };
  if (query.groupBy === "provider_id" || query.groupBy === "none") {
    try {
      const fixes = knownFixesFor(groups, memories ?? listMemories());
      if (fixes.length) result.known_fixes = fixes;
    } catch { /* memory is optional here */ }
  }
  if (writeOutput && events.length) {
    try { result.full_output_path = writeOutput({ kind: "event-log", text: eventFileText(events), extension: "jsonl" }).path; }
    catch (error) { result.full_output_error = error.message; }
  }
  return result;
}

const LIST_SCRIPT = String.raw`
$pattern = if ($params.filter) { [string]$params.filter } else { '*' }
$logs = @(Get-WinEvent -ListLog $pattern -ErrorAction SilentlyContinue | ForEach-Object {
  @{ name = [string]$_.LogName; records = $_.RecordCount; enabled = [bool]$_.IsEnabled; size_bytes = [long]$_.FileSize; mode = [string]$_.LogMode;
     last_write = if ($_.LastWriteTime) { $_.LastWriteTime.ToUniversalTime().ToString('o') } else { $null } }
})
Write-EdithResult @{ logs = $logs }
`;

const LIST_LIMIT = 300;

export async function listEventLogs(args = {}, { signal, run } = {}) {
  const filter = args.filter === undefined ? "*" : args.filter;
  if (typeof filter !== "string" || !/^[\w .\-/%*?]{1,256}$/.test(filter)) return { error: "filter must be a log name or wildcard pattern like *TaskScheduler*." };
  if (process.platform !== "win32" && !run) return { error: "Windows event logs are only available on Windows." };
  const result = await runPowerShellJson(LIST_SCRIPT, { params: { filter }, timeoutMs: 60_000, signal, ...(run ? { run } : {}) });
  if (result.error) return { error: result.error };
  if (result.value?.__error) return { error: result.value.__error };
  const raw = result.value?.logs;
  const logs = (Array.isArray(raw) ? raw : raw ? [raw] : [])
    .map((log) => ({ ...log, records: Number.isFinite(log.records) ? log.records : null }))
    .sort((a, b) => (b.records ?? 0) - (a.records ?? 0) || a.name.localeCompare(b.name));
  return {
    filter, count: logs.length, with_records: logs.filter((log) => log.records > 0).length,
    logs: logs.slice(0, LIST_LIMIT),
    ...(logs.length > LIST_LIMIT ? { note: `Showing the ${LIST_LIMIT} logs with the most records; use filter to narrow.` } : {}),
  };
}
