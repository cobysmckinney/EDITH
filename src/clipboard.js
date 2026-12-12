// The clipboard tools. They use Electron's clipboard, which only the desktop
// app's main process has: src/desktop/main.js hands it over with
// useClipboard. A process without it (the terminal, a scheduled run) leaves
// the tools out of its toolset (src/agent/settings.js), so they are absent
// there rather than broken. Text only.

export const READ_CLIPBOARD_TOOL_NAME = "read_clipboard";
export const WRITE_CLIPBOARD_TOOL_NAME = "write_clipboard";
export const CLIPBOARD_TOOL_NAMES = Object.freeze([READ_CLIPBOARD_TOOL_NAME, WRITE_CLIPBOARD_TOOL_NAME]);
const MAX_CLIPBOARD_CHARS = 4_000;
// The most clipboard text a read returns; total_chars says how long it was.
export const MAX_CLIPBOARD_READ_CHARS = 25_000;

let clipboard = null;

// electronClipboard: Electron's clipboard module ({ readText, writeText }),
// or null to take it away again.
export function useClipboard(electronClipboard) {
  clipboard = typeof electronClipboard?.readText === "function" && typeof electronClipboard?.writeText === "function"
    ? electronClipboard : null;
}

export const clipboardAvailable = () => clipboard !== null;

const UNAVAILABLE = "The clipboard is only available in the Wingman desktop app.";

export async function readClipboardTool() {
  if (!clipboard) return { error: UNAVAILABLE };
  let text;
  try { text = clipboard.readText(); } catch (error) { return { error: `The clipboard could not be read: ${error.message}` }; }
  if (typeof text !== "string") return { error: "The clipboard has no text." };
  if (text.length <= MAX_CLIPBOARD_READ_CHARS) return { text };
  return { text: text.slice(0, MAX_CLIPBOARD_READ_CHARS), truncated: true, total_chars: text.length,
    note: `Clipboard text has ${text.length.toLocaleString("en-US")} characters; only the first ${MAX_CLIPBOARD_READ_CHARS.toLocaleString("en-US")} are returned.` };
}

export async function writeClipboardTool(args = {}) {
  if (typeof args.text !== "string") return { error: "write_clipboard needs text as a string." };
  if (args.text.length > MAX_CLIPBOARD_CHARS) return { error: `write_clipboard text is too long (limit ${MAX_CLIPBOARD_CHARS} characters).` };
  if (!clipboard) return { error: UNAVAILABLE };
  try { clipboard.writeText(args.text); } catch (error) { return { error: `The clipboard could not be written: ${error.message}` }; }
  return { ok: true, bytes_written: Buffer.byteLength(args.text, "utf8") };
}

export const CLIPBOARD_TOOL_DEFINITIONS = [
  { type: "function", function: { name: READ_CLIPBOARD_TOOL_NAME,
    description: "Read text from the clipboard.",
    parameters: { type: "object", properties: {}, additionalProperties: false } } },
  { type: "function", function: { name: WRITE_CLIPBOARD_TOOL_NAME,
    description: "Replace text on the clipboard.",
    parameters: { type: "object", properties: { text: { type: "string", maxLength: MAX_CLIPBOARD_CHARS } },
      required: ["text"], additionalProperties: false } } },
];
