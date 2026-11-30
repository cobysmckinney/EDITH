// Per-agent metadata for the event log and debug packs: what the agent is
// doing, which tools ran and how long they took. Metadata only; never
// arguments, results or conversation text.
import { recordDiagnostic } from "./diagnostics.js";
import { isToolFailure } from "./tool-results.js";
import { CUA_OPERATIONS } from "./computer/operations.js";
import { BROWSER_OPERATIONS } from "./browser/operations.js";

const TIMELINE_LIMIT = 40;

// A tool's operation is recorded before the tool validates its arguments, and
// the model can put any text there (a URL, a path). Only an operation the tool
// is known to have is recorded; anything else is "other".
const KNOWN_OPERATIONS = new Map([["computer", new Set(CUA_OPERATIONS)], ["browser", new Set(BROWSER_OPERATIONS)]]);

export function toolAction(tool) {
  const operation = tool?.args?.operation;
  if (operation === undefined) return undefined;
  return KNOWN_OPERATIONS.get(tool.name)?.has(operation) ? operation : "other";
}

export function createTelemetry() {
  const timeline = [];
  let request = null;
  let compactions = 0;

  return {
    requestStarted(id, mode, kind = "turn") {
      request = { id, mode, kind, startedAt: Date.now(), rounds: 0, toolCalls: 0, failures: 0 };
      recordDiagnostic("request_started", { request: id, mode, kind });
    },

    replyReceived({ round, durationMs, chars, toolCalls, usage }) {
      if (request) request.rounds = round + 1;
      recordDiagnostic("model_reply", {
        request: request?.id, round, duration_ms: durationMs, chars, tool_calls: toolCalls,
        prompt_tokens: usage?.prompt_tokens, completion_tokens: usage?.completion_tokens,
        cached_tokens: usage?.prompt_tokens_details?.cached_tokens,
        reasoning_tokens: usage?.completion_tokens_details?.reasoning_tokens,
      });
    },

    toolStarted(tool) {
      recordDiagnostic("tool_started", { request: request?.id, tool: tool.name, action: toolAction(tool) });
    },

    toolFinished(tool, result, durationMs) {
      const ok = !isToolFailure(result);
      const failure = ok ? undefined : result?.error || `Exit ${result?.exit_code}: ${result?.stderr || "command failed"}`;
      const entry = recordDiagnostic("tool_finished", {
        request: request?.id, tool: tool.name, action: toolAction(tool), source: result?.source, ok,
        error: failure, duration_ms: durationMs, exit_code: result?.exit_code,
        result_chars: JSON.stringify(result ?? null)?.length,
      });
      for (const warning of result?.warnings || []) recordDiagnostic("tool_warning", { tool: tool.name, error: warning });
      if (request) {
        request.toolCalls++;
        if (!ok) request.failures++;
      }
      timeline.push({ at: entry.at, request: request?.id, tool: entry.tool, action: entry.action, ok, duration_ms: durationMs, failure: entry.failure });
      if (timeline.length > TIMELINE_LIMIT) timeline.shift();
    },

    compacted(details) {
      compactions++;
      recordDiagnostic("context_compacted", { request: request?.id, ...details });
    },

    requestFinished(outcome, error) {
      if (!request) return;
      recordDiagnostic("request_finished", {
        request: request.id, outcome: outcome.replace(/\s+/g, "_").toLowerCase(), duration_ms: Date.now() - request.startedAt,
        rounds: request.rounds, tool_calls: request.toolCalls, count: request.failures, error,
      });
      request = null;
    },

    snapshot(extra = {}) {
      return {
        active_request: request ? { id: request.id, mode: request.mode, kind: request.kind, elapsed_ms: Date.now() - request.startedAt,
          rounds: request.rounds, tool_calls: request.toolCalls, failures: request.failures } : null,
        compactions,
        tool_timeline: timeline.map((item) => ({ ...item })),
        ...extra,
      };
    },
  };
}
