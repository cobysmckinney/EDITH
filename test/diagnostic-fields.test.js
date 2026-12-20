// Every recordDiagnostic( call passes only fields sanitizeDiagnostic keeps
// (#552): anything else is dropped silently, so the event records less than
// its call site says.
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { NAME_FIELDS, NUMBER_FIELDS, sanitizeDiagnostic } from "../src/diagnostics.js";

const SRC = join(import.meta.dirname, "..", "src");
const KEPT = new Set([...NAME_FIELDS, ...NUMBER_FIELDS, "error"]);
const NUMBERS = new Set(NUMBER_FIELDS);
// A value that is text however it turns out: a number field drops it.
const TEXT_VALUE = /^(?:["'`]|String\()|\?\s*["'`]/;

test("diagnostic identifiers never keep objects, arrays, addresses or absolute paths", () => {
  const entry = sanitizeDiagnostic("tool_started", {
    tool: { toString() { return "ok"; }, note: "private" }, kind: ["small"],
    origin: "https://private.example/name", provider: "C:/private/name", job: "/private/file",
    action: "mcp:server/tool",
  });
  assert.equal(entry.action, "mcp:server/tool");
  for (const key of ["tool", "kind", "origin", "provider", "job"]) assert.equal(Object.hasOwn(entry, key), false, key);
});

function sourceFiles(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return entry.name === "dist" || entry.name === "node_modules" ? [] : sourceFiles(path);
    return /\.(?:m?js|jsx)$/.test(entry.name) ? [path] : [];
  });
}

// The index just past the string, template or bracketed span starting at i.
function skipSpan(text, i) {
  const open = text[i];
  if (open === "'" || open === '"') {
    for (let j = i + 1; j < text.length; j++) {
      if (text[j] === "\\") j++;
      else if (text[j] === open) return j + 1;
    }
  }
  if (open === "`") {
    for (let j = i + 1; j < text.length; j++) {
      if (text[j] === "\\") j++;
      else if (text[j] === "`") return j + 1;
      else if (text[j] === "$" && text[j + 1] === "{") j = skipSpan(text, j + 1) - 1;
    }
  }
  const close = { "(": ")", "[": "]", "{": "}" }[open];
  for (let j = i + 1; j < text.length; j++) {
    if (text[j] === close) return j + 1;
    if ("'\"`([{".includes(text[j])) j = skipSpan(text, j) - 1;
  }
  return text.length;
}

// The top-level pieces of text between i and end, split on commas.
function topLevelParts(text, start, end) {
  const parts = [];
  let from = start;
  for (let j = start; j < end; j++) {
    if ("'\"`([{".includes(text[j])) j = skipSpan(text, j) - 1;
    else if (text[j] === ",") { parts.push(text.slice(from, j)); from = j + 1; }
  }
  parts.push(text.slice(from, end));
  return parts.map((part) => part.trim()).filter(Boolean);
}

// The field names of every recordDiagnostic call whose fields are an object literal.
function callSites(text) {
  const calls = [];
  for (const match of text.matchAll(/\brecordDiagnostic\(/g)) {
    const open = match.index + match[0].length - 1;
    const close = skipSpan(text, open) - 1;
    const fields = topLevelParts(text, open + 1, close)[1];
    if (!fields?.startsWith("{")) continue;
    const entries = topLevelParts(fields, 1, fields.length - 1)
      .filter((part) => !part.startsWith("..."))
      .map((part) => {
        const named = /^["']?([A-Za-z_$][\w$]*)["']?\s*(?::\s*([\s\S]*))?$/.exec(part);
        return { name: named?.[1] ?? part, value: named?.[2] ?? "" };
      });
    calls.push({ line: text.slice(0, match.index).split("\n").length, entries });
  }
  return calls;
}

test("recordDiagnostic call sites pass only fields the sanitizer keeps", () => {
  const unknown = [];
  let checked = 0;
  for (const file of sourceFiles(SRC)) {
    for (const call of callSites(readFileSync(file, "utf8"))) {
      checked++;
      for (const { name, value } of call.entries) {
        if (!KEPT.has(name)) unknown.push(`${relative(SRC, file)}:${call.line} ${name}`);
        else if (NUMBERS.has(name) && TEXT_VALUE.test(value)) unknown.push(`${relative(SRC, file)}:${call.line} ${name} given text`);
      }
    }
  }
  assert.ok(checked > 100, `found only ${checked} call sites`);
  assert.deepEqual(unknown, []);
});

test("the four events of #552 keep what their call sites pass", () => {
  assert.equal(sanitizeDiagnostic("desktop_close_choice", { outcome: "background", mode: "remembered" }).mode, "remembered");
  assert.equal(sanitizeDiagnostic("desktop_launch_failed", { kind: "EACCES", exit_code: 1260 }).kind, "EACCES");
  const saved = sanitizeDiagnostic("subagent_settings_saved", { mode: "enabled", count: 3 });
  assert.deepEqual([saved.mode, saved.count], ["enabled", 3]);
  const created = sanitizeDiagnostic("subagent_created", { mode: "read-only", kind: "list" });
  assert.deepEqual([created.mode, created.kind], ["read-only", "list"]);
});

// #784: a request's token totals, cache writes and largest result are counts,
// and the events carry no content field.
test("model_reply and request_finished carry token and cache counts, never content", async () => {
  const { createTelemetry } = await import("../src/telemetry.js");
  const { diagnosticEvents } = await import("../src/diagnostics.js");
  const telemetry = createTelemetry();
  telemetry.requestStarted(9101, "native");
  telemetry.replyReceived({ round: 0, durationMs: 5, chars: 10, toolCalls: 1, usage: {
    prompt_tokens: 1000, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 900 } } });
  telemetry.toolFinished({ name: "read_file", args: { path: "secret-notes.txt" } }, { content: "private text ".repeat(40) }, 3);
  telemetry.toolFinished({ name: "read_file", args: { path: "b.txt" } }, { content: "short" }, 3);
  telemetry.replyReceived({ round: 1, durationMs: 5, chars: 10, toolCalls: 0, usage: {
    input_tokens: 1100, output_tokens: 30, cache_read_input_tokens: 900, cache_creation_input_tokens: 50 } });
  telemetry.replyReceived({ round: 2, durationMs: 5, chars: 10, toolCalls: 0, usage: null });
  telemetry.requestFinished("done");
  const events = diagnosticEvents();
  const reply = events.findLast((event) => event.event === "model_reply" && event.round === 0);
  assert.equal(reply.cache_write_tokens, 900);
  const finished = events.findLast((event) => event.event === "request_finished");
  const counts = { prompt_tokens: 2100, cached_tokens: 900, cache_write_tokens: 950, completion_tokens: 50 };
  for (const [field, value] of Object.entries(counts)) assert.equal(finished[field], value, field);
  assert.equal(typeof finished.max_result_chars, "number");
  assert.ok(finished.max_result_chars > 500);
  const allowed = new Set(["at", "elapsed_ms", "event", ...NAME_FIELDS, ...NUMBER_FIELDS]);
  for (const event of [reply, finished]) {
    for (const [field, value] of Object.entries(event)) {
      assert.ok(allowed.has(field), `${event.event} has ${field}`);
      if (NUMBER_FIELDS.includes(field)) assert.equal(typeof value, "number", `${event.event}.${field}`);
    }
  }
  assert.ok(!JSON.stringify(events).includes("private text"));
  assert.ok(!JSON.stringify(events).includes("secret-notes"));
});
