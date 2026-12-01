// Feature module: Windows event log triage (core in ../windows-events.js;
// Wingman's own event log is the unrelated ../event-log.js).
import { queryEventLog, listEventLogs, DEFAULT_MAX_EVENTS, MAX_EVENTS_CAP } from "../windows-events.js";
import { writeOutputFile } from "../output-files.js";
import { remoteTargets } from "../remote.js";
import { mapLimit } from "../map-limit.js";

const definitions = [
  {
    type: "function",
    function: {
      name: "event_log_query",
      description: "Query a Windows event log with server-side filtering and get a grouped summary: per group count, level, first/last time, provider, id and a representative message with variable parts collapsed, plus totals. The full matching events are saved as JSON lines at full_output_path (read with read_file/search_files). Groups include memory_scope and known_fixes from memory. The Security log needs Wingman running as administrator.",
      parameters: {
        type: "object",
        properties: {
          log: { type: "string", description: "Log name: System, Application, Security, Setup, or e.g. Microsoft-Windows-TaskScheduler/Operational (see event_log_list)." },
          levels: { type: "array", items: { type: "string", enum: ["critical", "error", "warning", "information"] }, description: "Levels to include. Default: all." },
          providers: { type: "array", items: { type: "string" }, maxItems: 20, description: "Provider (source) names, e.g. Service Control Manager." },
          event_ids: { type: "array", items: { type: "integer", minimum: 0, maximum: 65535 }, maxItems: 20 },
          since_hours: { type: "number", minimum: 0, description: "Look back this many hours (default 24). Ignored when start/end are given." },
          start: { type: "string", description: "ISO start time." },
          end: { type: "string", description: "ISO end time." },
          contains: { type: "string", description: "Case-insensitive text the message must contain (applied after fetching)." },
          max_events: { type: "integer", minimum: 1, maximum: MAX_EVENTS_CAP, description: `Newest events fetched at most (default ${DEFAULT_MAX_EVENTS}).` },
          group_by: { type: "string", enum: ["provider_id", "provider", "id", "none"], description: "Default provider_id." },
          top: { type: "integer", minimum: 1, maximum: 100, description: "Groups returned (default 25)." },
          computer: { type: "string", description: "Only localhost; use host for remote computers." },
          host: { type: "string", description: "Query an inventory host (WinRM) or every host with tag:<tag> instead of this machine; results per host." },
        },
        required: ["log"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "event_log_list",
      description: "List Windows event logs with record counts and whether each is enabled.",
      parameters: {
        type: "object",
        properties: { filter: { type: "string", description: "Log name or wildcard, e.g. *TaskScheduler* or Microsoft-Windows-*. Default all." } },
        additionalProperties: false,
      },
    },
  },
];

// event_log_query, on this machine or on inventory hosts (the same query
// script runs remotely through Invoke-Command; one result per host).
async function eventLogQuery(args = {}, { signal } = {}) {
  const { host, ...query } = args;
  if (host === undefined) return queryEventLog(query, { signal, writeOutput: writeOutputFile });
  let targets;
  try { targets = remoteTargets(host); } catch (error) { return { error: error.message }; }
  if (targets.length === 1 && !targets[0].remote && !targets[0].error) return queryEventLog(query, { signal, writeOutput: writeOutputFile });
  const results = await mapLimit(targets, 4, async (target) => {
    if (target.error) return { host: target.name, error: target.error };
    return { host: target.name, ...(await queryEventLog(query, { signal, writeOutput: writeOutputFile, remote: target.remote })) };
  });
  return { hosts: results.length, results };
}

export default {
  name: "windows-events",
  present: {
    event_log_query: { label: "Reading event log", target: (args) => args.log || args.host || "" },
    event_log_list: { label: "Listing event logs" },
  },
  platforms: ["win32"],
  definitions,
  readOnly: ["event_log_query", "event_log_list"],
  group: {
    id: "eventlog",
    title: "Event-log triage",
    summary: "Load to investigate Windows event logs (errors, crashes, failed services or updates) with filtered, " +
      "grouped queries and known fixes instead of raw Get-WinEvent.",
  },
  handlers: {
    event_log_query: eventLogQuery,
    event_log_list: (args, { signal } = {}) => listEventLogs(args, { signal }),
  },
  guidance: "Event logs: use event_log_query (filtered, grouped) instead of raw Get-WinEvent. Before troubleshooting a provider/id, read its known_fixes or memory_search with application set to the group's memory_scope; after a fix is confirmed to work, memory_save it with application set to that memory_scope.",
};
