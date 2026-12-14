// The clipboard tools use Electron's clipboard, handed over by the desktop
// app's main process (#828). Elsewhere they report that they are unavailable;
// the agent leaves them out of its toolset there (test/toolsets.test.js).
import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import { useClipboard, clipboardAvailable, readClipboardTool, writeClipboardTool, MAX_CLIPBOARD_READ_CHARS } from "../src/clipboard.js";

function fakeClipboard(initial = "") {
  const board = { text: initial, writes: 0 };
  return { board, clipboard: { readText: () => board.text, writeText: (text) => { board.text = text; board.writes++; } } };
}
afterEach(() => useClipboard(null));

test("without Electron's clipboard the tools say so and change nothing", async () => {
  assert.equal(clipboardAvailable(), false);
  assert.match((await readClipboardTool()).error, /only available in the Wingman desktop app/);
  assert.match((await writeClipboardTool({ text: "x" })).error, /only available in the Wingman desktop app/);
  // Something that is not a clipboard is not taken.
  useClipboard({ readText: () => "x" });
  assert.equal(clipboardAvailable(), false);
});

test("reads and writes go through the clipboard it was given", async () => {
  const { board, clipboard } = fakeClipboard("hello");
  useClipboard(clipboard);
  assert.equal(clipboardAvailable(), true);
  assert.deepEqual(await readClipboardTool(), { text: "hello" });
  assert.deepEqual(await writeClipboardTool({ text: "héllo" }), { ok: true, bytes_written: 6 });
  assert.equal(board.text, "héllo");
  useClipboard(null);
  assert.equal(clipboardAvailable(), false);
});

test("a write is checked before the clipboard is touched; a long read is cut with its length", async () => {
  const { board, clipboard } = fakeClipboard("x".repeat(MAX_CLIPBOARD_READ_CHARS + 5));
  useClipboard(clipboard);
  assert.match((await writeClipboardTool({})).error, /needs text as a string/);
  assert.match((await writeClipboardTool({ text: "y".repeat(4_001) })).error, /too long/);
  assert.equal(board.writes, 0);
  const read = await readClipboardTool();
  assert.equal(read.text.length, MAX_CLIPBOARD_READ_CHARS);
  assert.equal(read.truncated, true);
  assert.equal(read.total_chars, MAX_CLIPBOARD_READ_CHARS + 5);
});

test("a clipboard that fails reports the failure instead of throwing", async () => {
  useClipboard({ readText: () => { throw new Error("busy"); }, writeText: () => { throw new Error("locked"); } });
  assert.match((await readClipboardTool()).error, /could not be read: busy/);
  assert.match((await writeClipboardTool({ text: "x" })).error, /could not be written: locked/);
});
