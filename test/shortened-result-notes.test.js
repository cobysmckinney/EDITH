// #785: a shortened earlier result told the model to "repeat the call",
// including for run_shell and other actions, inviting a duplicate side
// effect. A read says to read again; an action says not to repeat it and
// keeps its exit code and full output path.
import test from "node:test";
import assert from "node:assert/strict";
import { leanResults, shortenEarlierResults, shrinkToolResults } from "../src/context.js";
import { toolResultMessage } from "../src/protocol.js";
import { readOnlyCheck } from "../src/tool-definitions.js";

const readOnly = readOnlyCheck();
const READ_AGAIN = /Re-read or page it if you need it again\./;
const ACTION = /This was an action; do not repeat it; inspect the current state if you need more\./;

const shell = { id: "call_shell", name: "run_shell", args: { command: "Get-ChildItem -Recurse C:\\data" } };
const read = { id: "call_read", name: "read_file", args: { path: "notes.txt" } };
const shellResult = { exit_code: 1, stdout: "line\n".repeat(3_000), stderr: "", full_output_path: "C:\\Users\\u\\.edith\\output\\run-1.txt" };
const readResult = { path: "notes.txt", content: "text ".repeat(3_000) };

const assistant = (tool) => ({ role: "assistant", content: null,
  tool_calls: [{ id: tool.id, type: "function", function: { name: tool.name, arguments: JSON.stringify(tool.args) } }] });

// One earlier task with a shell call and a read, then the current request.
function history(mode) {
  const calls = mode === "native"
    ? [assistant(shell), toolResultMessage(shell, shellResult, mode), assistant(read), toolResultMessage(read, readResult, mode)]
    : [{ role: "assistant", content: "edith: run_shell(...)" }, toolResultMessage(shell, shellResult, mode),
      { role: "assistant", content: "edith: read_file(...)" }, toolResultMessage(read, readResult, mode)];
  return [{ role: "user", content: "earlier task" }, ...calls, { role: "assistant", content: "Done." }, { role: "user", content: "now" }];
}

for (const mode of ["native", "bridge"]) {
  test(`${mode}: shortening an action preserves the warning that the saved output is incomplete`, () => {
    const items = history(mode);
    items[2] = toolResultMessage(shell, { ...shellResult, full_output_truncated: true }, mode);
    const note = shortenEarlierResults(items, items.length - 1, 2_000, readOnly)[2].content;
    assert.match(note, /"full_output_truncated":true/);
    assert.match(note, ACTION);
  });

  test(`${mode}: earlier results sent shortened say to re-read a read and not to repeat an action`, () => {
    const items = history(mode);
    const lean = shortenEarlierResults(items, items.length - 1, 2_000, readOnly);
    const shellNote = lean[2].content;
    const readNote = lean[4].content;
    assert.match(shellNote, ACTION);
    assert.doesNotMatch(shellNote, /Repeat the call|repeat the operation/i);
    assert.match(shellNote, /Kept from it: \{"exit_code":1,"full_output_path":"C:\\\\Users\\\\u\\\\.edith\\\\output\\\\run-1.txt"\}/);
    assert.match(readNote, READ_AGAIN);
    assert.doesNotMatch(readNote, /action/);
    // The request builder's own path gives the same notes.
    assert.deepEqual(leanResults(items, items.length - 1, { oldResultChars: 2_000 }, readOnly), lean);
  });

  test(`${mode}: results truncated to fit the budget say the same`, () => {
    const items = history(mode).slice(0, 5);
    items.push({ role: "assistant", content: "next" });
    const shrunk = shrinkToolResults(items, 1, (list, share = 1) => JSON.stringify(list).length <= 5_000 * share, readOnly);
    assert.ok(shrunk && shrunk.shortened === 2);
    const [shellNote, readNote] = [shrunk.items[2].content, shrunk.items[4].content];
    assert.match(shellNote, ACTION);
    assert.match(readNote, READ_AGAIN);
    if (mode === "native") {
      const truncated = JSON.parse(shellNote);
      assert.equal(truncated.orion_truncated, true);
      assert.equal(truncated.exit_code, 1);
      assert.equal(truncated.full_output_path, shellResult.full_output_path);
      assert.equal(JSON.parse(readNote).exit_code, undefined);
    } else {
      assert.match(shellNote, /Kept from it: \{"exit_code":1,/);
    }
  });
}

test("without a read-only check, or for a result whose call is unknown, the note is the action one", () => {
  const items = history("native");
  const lean = shortenEarlierResults(items, items.length - 1, 2_000);
  assert.match(lean[4].content, ACTION);
  const orphan = [{ role: "tool", tool_call_id: "missing", content: JSON.stringify(readResult) }, { role: "user", content: "now" }];
  assert.match(shortenEarlierResults(orphan, 1, 2_000, readOnly)[0].content, ACTION);
});
