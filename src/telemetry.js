// Per-agent metadata for the event log and debug packs: what the agent is
// doing, which tools ran and how long they took. Metadata only; never
// arguments, results or conversation text.
import { recordDiagnostic } from "./diagnostics.js";
import { isToolFailure } from "./tool-results.js";
import { cacheWriteTokens, normalizeUsage } from "./usage.js";
import { CUA_OPERATIONS } from "./computer/operations.js";
import { BROWSER_OPERATIONS } from "./browser/operations.js";

const TIMELINE_LIMIT = 40;

// A tool's operation is recorded before the tool validates its arguments, and
// the model can put any text there (a URL, a path). Only an operation the tool
// is known to have is recorded; anything else is "other".
const KNOWN_OPERATIONS = new Map([["computer", new Set(CUA_OPERATIONS)], ["browser", new Set(BROWSER_OPERATIONS)]]);

function toolAction(tool) {
  const operation = tool?.args?.operation;
  if (operation === undefined) return undefined;
  return KNOWN_OPERATIONS.get(tool.name)?.has(operation) ? operation : "other";
}

// A request's token totals across all of its replies (its subagents'
// included): counts only. A reply without usage adds nothing.
const NO_TOKENS = Object.freeze({ prompt: 0, cached: 0, cacheWrite: 0, completion: 0 });

function addTokens(totals, usage) {
  const counts = normalizeUsage(usage);
  if (!counts) return;
  totals.prompt += counts.input;
  totals.cached += counts.cached;
  totals.cacheWrite += cacheWriteTokens(usage) ?? 0;
  totals.completion += counts.output;
}

export function createTelemetry() {
  const timeline = [];
  let request = null;
  let compactions = 0;

  return {
    requestStarted(id, mode, kind = "turn") {
      request = { id, mode, kind, startedAt: Date.now(), rounds: 0, toolCalls: 0, failures: 0, tokens: { ...NO_TOKENS }, maxResultChars: 0 };
      recordDiagnostic("request_started", { request: id, mode, kind });
    },

    replyReceived({ round, durationMs, chars, toolCalls, usage }) {
      if (request) {
        request.rounds = round + 1;
        addTokens(request.tokens, usage);
      }
      recordDiagnostic("model_reply", {
        request: request?.id, round, duration_ms: durationMs, chars, tool_calls: toolCalls,
        prompt_tokens: usage?.prompt_tokens, completion_tokens: usage?.completion_tokens,
        cached_tokens: usage?.prompt_tokens_details?.cached_tokens,
        cache_write_tokens: cacheWriteTokens(usage),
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
        request.maxResultChars = Math.max(request.maxResultChars, entry.result_chars ?? 0);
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
        prompt_tokens: request.tokens.prompt, cached_tokens: request.tokens.cached,
        cache_write_tokens: request.tokens.cacheWrite, completion_tokens: request.tokens.completion,
        max_result_chars: request.maxResultChars,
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
