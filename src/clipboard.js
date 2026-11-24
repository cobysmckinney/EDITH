import { runCuaOperation } from "./computer/cua.js";

export const READ_CLIPBOARD_TOOL_NAME = "read_clipboard";
export const WRITE_CLIPBOARD_TOOL_NAME = "write_clipboard";
const MAX_CLIPBOARD_CHARS = 4_000;

export async function readClipboardTool(_args = {}, context = {}) {
  const result = await runCuaOperation("clipboard_read", {}, context.signal);
  if (result.error) return { error: result.error, ...(result.outcome_unknown ? { outcome_unknown: true } : {}) };
  const text = result.data?.text ?? result.data?.content?.text;
  if (typeof text !== "string") return { error: "Cua did not return text clipboard content.", outcome_unknown: false };
  return { text };
}

export async function writeClipboardTool(args = {}, context = {}) {
  if (typeof args.text !== "string") return { error: "write_clipboard needs text as a string." };
  if (args.text.length > MAX_CLIPBOARD_CHARS) return { error: `write_clipboard text is too long (limit ${MAX_CLIPBOARD_CHARS} characters).` };
  const result = await runCuaOperation("clipboard_write", { text: args.text }, context.signal);
  if (result.error) return { error: result.error, ...(result.outcome_unknown ? { outcome_unknown: true } : {}) };
  return { ok: true, bytes_written: Buffer.byteLength(args.text, "utf8") };
}

export const CLIPBOARD_TOOL_DEFINITIONS = [
  { effect: "read-only", type: "function", function: { name: READ_CLIPBOARD_TOOL_NAME,
    description: "Read text from the clipboard through Cua.",
    parameters: { type: "object", properties: {}, additionalProperties: false } } },
  { effect: "mutating", type: "function", function: { name: WRITE_CLIPBOARD_TOOL_NAME,
    description: "Replace text on the clipboard through Cua.",
    parameters: { type: "object", properties: { text: { type: "string", maxLength: MAX_CLIPBOARD_CHARS } },
      required: ["text"], additionalProperties: false } } },
];
