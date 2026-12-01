import { runCuaOperation, MAX_CLIPBOARD_TEXT_CHARS as MAX_CLIPBOARD_READ_CHARS } from "./computer/cua.js";
import { outcomeUnknown } from "./tool-results.js";

// A failed Cua call, saying so when it may have taken effect.
const failure = (result) => (result.outcome_unknown ? outcomeUnknown(result.error) : { error: result.error });

export const READ_CLIPBOARD_TOOL_NAME = "read_clipboard";
export const WRITE_CLIPBOARD_TOOL_NAME = "write_clipboard";
const MAX_CLIPBOARD_CHARS = 4_000;

export async function readClipboardTool(_args = {}, context = {}) {
  const result = await runCuaOperation("clipboard_read", {}, context.signal);
  if (result.error) return failure(result);
  const holder = typeof result.data?.text === "string" ? result.data : result.data?.content;
  const text = holder?.text;
  if (typeof text !== "string") {
    // complete: false means the result was too large to carry, not empty.
    return { error: result.complete === false ? "The clipboard content is too large to return." : "Cua did not return text clipboard content.", outcome_unknown: false };
  }
  // The Cua runner has already cut long text to MAX_CLIPBOARD_READ_CHARS;
  // total_chars is the full length.
  const total = Number.isSafeInteger(holder.total_chars) ? holder.total_chars : text.length;
  if (total <= text.length) return { text };
  return { text, truncated: true, total_chars: total,
    note: `Clipboard text has ${total.toLocaleString("en-US")} characters; only the first ${MAX_CLIPBOARD_READ_CHARS.toLocaleString("en-US")} are returned.` };
}

export async function writeClipboardTool(args = {}, context = {}) {
  if (typeof args.text !== "string") return { error: "write_clipboard needs text as a string." };
  if (args.text.length > MAX_CLIPBOARD_CHARS) return { error: `write_clipboard text is too long (limit ${MAX_CLIPBOARD_CHARS} characters).` };
  const result = await runCuaOperation("clipboard_write", { text: args.text }, context.signal);
  if (result.error) return failure(result);
  return { ok: true, bytes_written: Buffer.byteLength(args.text, "utf8") };
}

export const CLIPBOARD_TOOL_DEFINITIONS = [
  { type: "function", function: { name: READ_CLIPBOARD_TOOL_NAME,
    description: "Read text from the clipboard through Cua.",
    parameters: { type: "object", properties: {}, additionalProperties: false } } },
  { type: "function", function: { name: WRITE_CLIPBOARD_TOOL_NAME,
    description: "Replace text on the clipboard through Cua.",
    parameters: { type: "object", properties: { text: { type: "string", maxLength: MAX_CLIPBOARD_CHARS } },
      required: ["text"], additionalProperties: false } } },
];
