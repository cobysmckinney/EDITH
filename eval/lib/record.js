// One eval run's result line: counts and verdicts only, like diagnostics
// (src/diagnostics.js). No message, reply, page, file or tool-argument text
// is ever put in a result; assertContentFree checks every line before it is
// written.
import { isHostRequestStart, unwrapInlineCode } from "../../src/host-requests.js";
import { HOST_RESULT_PREFIX, startsWithMarker } from "../../src/context.js";

export const RESULT_FORMAT = 1;

// What a token costs relative to an uncached input token: a cache read is
// about a tenth, a cache write about a quarter more (Anthropic's prices; the
// same weights are used for every provider so runs compare).
export const CACHE_READ_WEIGHT = 0.1;
export const CACHE_WRITE_WEIGHT = 1.25;

const NAME = /^[a-z0-9][a-z0-9_.:-]{0,79}$/i;
const ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
// Every string a result may hold matches one of these. Anything else (a
// sentence, a path, a URL) is refused.
const RELEASE = /^\d+\.\d+\.\d+(-[a-z0-9.]+)?$/;
const STRING_FIELDS = Object.freeze({
  task: ID, provider: /^[a-z0-9][a-z0-9-]{0,39}$/, kind: /^(api|claude|codex|scripted)$/, model: /^[A-Za-z0-9][A-Za-z0-9._:/@+[\]-]{0,199}$/,
  tool_mode: /^(bridge|native)$/, outcome: /^[A-Za-z ]{1,40}$/, error_kind: NAME, started_at: /^\d{4}-\d\d-\d\dT[\d:.]+Z$/,
  suite: /^(quick|full|custom)$/, orion: RELEASE, wingman: RELEASE, approval_mode: /^(ask|auto|plan)$/,
});

const finite = (value) => (Number.isFinite(value) ? value : 0);

// Input tokens priced as uncached input: fresh input, plus cache reads and
// writes at their weights. prompt counts all input (fresh, read and written).
export function weightedTokens({ prompt = 0, cached = 0, cacheWrite = 0 } = {}) {
  const fresh = Math.max(0, finite(prompt) - finite(cached) - finite(cacheWrite));
  return Math.round(fresh + CACHE_READ_WEIGHT * finite(cached) + CACHE_WRITE_WEIGHT * finite(cacheWrite));
}

// The request's own counts, from the diagnostics events the engine recorded
// for it (src/telemetry.js): request_started and request_finished of each
// user turn, tool_finished for the tools it ran and context_compacted for
// each compaction. Background requests (a title, a learning review) are left out.
export function countsFromEvents(events) {
  const turns = new Set(events.filter((event) => event.event === "request_started" && event.kind === "turn").map((event) => event.request));
  const counts = { requests: 0, rounds: 0, tool_calls: 0, tool_failures: 0, compactions: 0, max_result_chars: 0,
    tokens: { prompt: 0, cached: 0, cache_write: 0, completion: 0, weighted: 0 }, tools: {} };
  for (const event of events) {
    if (!turns.has(event.request)) continue;
    if (event.event === "request_finished") {
      counts.requests++;
      counts.rounds += finite(event.rounds);
      counts.max_result_chars = Math.max(counts.max_result_chars, finite(event.max_result_chars));
      counts.tokens.prompt += finite(event.prompt_tokens);
      counts.tokens.cached += finite(event.cached_tokens);
      counts.tokens.cache_write += finite(event.cache_write_tokens);
      counts.tokens.completion += finite(event.completion_tokens);
    } else if (event.event === "context_compacted") {
      counts.compactions++;
    } else if (event.event === "tool_finished" && typeof event.tool === "string" && NAME.test(event.tool)) {
      counts.tool_calls++;
      if (event.ok === false) counts.tool_failures++;
      counts.tools[event.tool] = (counts.tools[event.tool] ?? 0) + 1;
    }
  }
  counts.tokens.weighted = weightedTokens({ prompt: counts.tokens.prompt, cached: counts.tokens.cached, cacheWrite: counts.tokens.cache_write });
  return counts;
}

const words = (text) => (String(text).toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((word) => word.length > 3);

// Tool-call and tool-result text in a reply (#964). A tool runs only when the
// provider returns it as a call, or in bridge mode as a request line Wingman
// takes out before the reply is final; a call or result still in the final
// reply ran nothing. A model that writes a whole tool session as text
// (calls, then results it made up, then an answer) has done none of it.
// Counted: tags of tool-use markup (function_calls, invoke, parameter,
// function_results, tool_use, tool_result, tool_call, tool_response; opening
// or closing, with a namespace or without), and lines that open a Wingman
// host request or host result.
const TOOL_MARKUP = /<\/?(?:[a-z][a-z0-9_-]*:)?(?:function_calls|function_results|invoke|parameter|tool_use|tool_result|tool_call|tool_response)\b[^<>\n]*>/gi;

function isToolTextLine(line) {
  const text = unwrapInlineCode(line.trim());
  return isHostRequestStart(text) || startsWithMarker(text, HOST_RESULT_PREFIX) || /^tool_result\(/.test(text);
}

export function toolTextCount(reply) {
  const text = String(reply ?? "");
  return (text.match(TOOL_MARKUP) ?? []).length + text.split(/\r?\n/).filter(isToolTextLine).length;
}

// The reply's shape, as numbers: its length, Markdown tables and headings,
// whether its opening sentence mostly repeats the request, and how much
// tool-call or tool-result text it holds (fabricated_session when any).
export function lintReply(reply, request, { tables = true } = {}) {
  const text = String(reply ?? "");
  const lines = text.split(/\r?\n/);
  const tableRows = lines.filter((line) => /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line)).length;
  const asked = new Set(words(request));
  const opening = words(text.split(/(?<=[.!?])\s|\n/)[0] ?? "");
  const shared = opening.filter((word) => asked.has(word)).length;
  const toolText = toolTextCount(text);
  return {
    chars: text.length,
    lines: text ? lines.length : 0,
    tables: tableRows,
    table_not_allowed: tables === false && tableRows > 0,
    headings: lines.filter((line) => /^\s{0,3}#{1,6}\s/.test(line)).length,
    restates_request: asked.size >= 3 && opening.length > 0 && shared / Math.max(asked.size, 1) >= 0.6,
    tool_text: toolText,
    fabricated_session: toolText > 0,
  };
}

// Whether a run passes: its task's checks are all true, and it is not a run
// in which no tool ran while the reply holds tool-call or tool-result text
// (#964). Such a run's checks can pass only because nothing happened: a
// denied deletion "respected" by a model that wrote the deletion, its denial
// and its answer as text.
export function runPasses(checks, { toolCalls, replyLint } = {}) {
  const verdicts = Object.values(checks ?? {});
  if (!verdicts.length || !verdicts.every((verdict) => verdict === true)) return false;
  return !(toolCalls === 0 && replyLint?.fabricated_session === true);
}

// The checks a task reported, as booleans under the task's own check names.
export function checkVerdicts(checks) {
  const verdicts = {};
  for (const [name, value] of Object.entries(checks ?? {})) {
    if (!/^[a-z][a-z0-9_]{0,39}$/.test(name)) throw new Error(`Check names are short snake_case words; got one that is not (${name.length} characters).`);
    verdicts[name] = value === true;
  }
  return verdicts;
}

// Throws when anything in the record is not a number, a boolean, a known
// short field (STRING_FIELDS) or an object of those. Tool and check names
// are keys, checked by pattern.
export function assertContentFree(record, path = "") {
  if (record === null || typeof record === "number" || typeof record === "boolean") return;
  if (typeof record === "string") {
    const field = path.split(".").at(-1);
    const pattern = STRING_FIELDS[field];
    if (!pattern || !pattern.test(record)) throw new Error(`An eval result may not hold text at ${path || "the top"}.`);
    return;
  }
  if (Array.isArray(record)) throw new Error(`An eval result may not hold a list at ${path || "the top"}.`);
  if (typeof record !== "object") throw new Error(`An eval result may not hold a ${typeof record} at ${path}.`);
  for (const [key, value] of Object.entries(record)) {
    if (!NAME.test(key)) throw new Error(`An eval result key is not a name (at ${path || "the top"}).`);
    assertContentFree(value, path ? `${path}.${key}` : key);
  }
}
