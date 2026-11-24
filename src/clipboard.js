import { runCuaOperation } from "./computer/cua.js";

export const READ_CLIPBOARD_TOOL_NAME = "read_clipboard";
export const WRITE_CLIPBOARD_TOOL_NAME = "write_clipboard";
const MAX_CLIPBOARD_CHARS = 4_000;
// Below the 60,000-character tool result budget, including JSON escaping.
const MAX_CLIPBOARD_READ_CHARS = 25_000;

export async function readClipboardTool(_args = {}, context = {}) {
  const result = await runCuaOperation("clipboard_read", {}, context.signal);
  if (result.error) return { error: result.error, ...(result.outcome_unknown ? { outcome_unknown: true } : {}) };
  const text = result.data?.text ?? result.data?.content?.text;
  if (typeof text !== "string") return { error: "Cua did not return text clipboard content.", outcome_unknown: false };
  if (text.length <= MAX_CLIPBOARD_READ_CHARS) return { text };
  return { text: text.slice(0, MAX_CLIPBOARD_READ_CHARS), truncated: true, total_chars: text.length,
    note: `Clipboard text has ${text.length.toLocaleString("en-US")} characters; only the first ${MAX_CLIPBOARD_READ_CHARS.toLocaleString("en-US")} are returned.` };
}

export async function writeClipboardTool(args = {}, context = {}) {
  if (typeof args.text !== "string") return { error: "write_clipboard needs text as a string." };
  if (args.text.length > MAX_CLIPBOARD_CHARS) return { error: `write_clipboard text is too long (limit ${MAX_CLIPBOARD_CHARS} characters).` };
  const result = await runCuaOperation("clipboard_write", { text: args.text }, context.signal);
  if (result.error) return { error: result.error, ...(result.outcome_unknown ? { outcome_unknown: true } : {}) };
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
