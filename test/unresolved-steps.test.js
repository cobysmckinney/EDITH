// Unresolved steps (#794): before its answer the model is shown what the
// task left unresolved, from Orion's own record of the task's changes,
// never from the model's words. A clean task's requests carry nothing extra.
import { askBefore } from "./helpers/approval-rules.js";
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { fixtureHome } from "./helpers/fixture-home.js";

const harness = fixtureHome("unresolved-steps", { workspace: true });
for (const [key, value] of Object.entries({ API_URL: "https://fixture.invalid/v1", API_KEY: "fixture-not-a-secret", MODEL: "fixture", TOOL_MODE: "native" })) process.env[key] = value;
const { CONFIG_PATH, CONFIG_DIR } = await import("../src/constants.js");
const { createAgent } = await import("../src/agent.js");
const { finishReply } = await import("../src/api.js");
const { final } = await import("./helpers/model-replies.js");
const { createTaskEvidence } = await import("../src/task-evidence.js");
const { unresolvedStepNotes, UNRESOLVED_TITLE } = await import("../src/agent/unresolved-steps.js");
mkdirSync(CONFIG_DIR, { recursive: true });
beforeEach(() => {
  writeFileSync(CONFIG_PATH, `API_URL=https://fixture.invalid/v1\nAPI_KEY=fixture-not-a-secret\nMODEL=fixture\nTOOL_MODE=${process.env.TOOL_MODE}\n`);
});

function mockUi(denied = new Set()) {
  const ui = { viewMode: "splash" };
  for (const name of ["setMeta", "setState", "focusInput", "activity", "follow", "append", "cancelModal", "notice", "close", "showSplash", "reset"]) ui[name] = () => {};
  ui.message = () => ({});
  ui.enterConversation = () => { ui.viewMode = "conversation"; };
  ui.confirmTool = async (tool) => !denied.has(tool.name);
  return ui;
}
const custom = (name, execute) => ({ name, execute, definition: { type: "function", effect: "mutating",
  function: { name, description: "Fixture operation", parameters: { type: "object", properties: {}, additionalProperties: false } } } });
function calls(mode, entries) {
  if (mode === "bridge") return final(entries.map(([, name]) => `orion: ${name}({})`).join("\n"));
  return finishReply({ role: "assistant", content: null, tool_calls: entries.map(([id, name]) => ({ id, type: "function", function: { name, arguments: "{}" } })) }, "tool_calls");
}
const requestText = (messages) => JSON.stringify(messages);

for (const mode of ["native", "bridge"]) {
  test(`${mode}: a denied call and an outcome-unknown call are listed before the answer; a clean task lists nothing`, async () => {
    process.env.TOOL_MODE = mode;
    writeFileSync(CONFIG_PATH, `API_URL=https://fixture.invalid/v1\nAPI_KEY=fixture-not-a-secret\nMODEL=fixture\nTOOL_MODE=${mode}\n`);
    await askBefore("submit_form", "remove_record");
    // A clean task first. Then one call per reply: a failed call stops the
    // rest of its reply before they begin.
    const replies = [
      final("Hello."),
      calls(mode, [["call_sub", "submit_form"]]),
      calls(mode, [["call_del", "remove_record"]]),
      final("Done: the record is removed and the form is submitted."),
    ];
    const sent = [];
    const api = async (messages) => { sent.push(requestText(messages)); return replies[sent.length - 1]; };
    const tools = [custom("remove_record", () => ({ ok: true })), custom("submit_form", () => ({ error: "The connection dropped.", outcome_unknown: true }))];
    const agent = harness.quitAfter(createAgent(mockUi(new Set(["remove_record"])), { executeLlmCall: api, loadCustomTools: async () => tools }));
    await agent.start();
    await agent.submit("Say hello.");
    await agent.submit("Remove the old record and submit the form.");
    assert.equal(sent.length, 4);
    // A clean task lists nothing, and neither does a task before its calls ran.
    assert.ok(!sent[0].includes(UNRESOLVED_TITLE));
    assert.ok(!sent[1].includes(UNRESOLVED_TITLE));
    assert.match(sent[2], /submit_form: effect unknown/);
    // The request for the answer lists both, from the host's record.
    const tail = sent[3].slice(sent[3].lastIndexOf("ORION TURN CONTEXT"));
    assert.ok(tail.includes(UNRESOLVED_TITLE), tail);
    assert.match(tail, /remove_record: denied, nothing ran/);
    assert.match(tail, /submit_form: effect unknown/);
    // Call ids are the model's own only in native mode.
    assert.equal(tail.includes("call_del remove_record"), mode === "native");
    assert.equal(tail.includes("call_sub submit_form"), mode === "native");
  });
}

test("the list follows the host's record: a retried failure drops out, and it stays bounded", () => {
  const evidence = createTaskEvidence("task-1");
  evidence.record("run_shell", { command: "build" }, { exit_code: 1, stderr: "x" }, "mutating", null, "call_1");
  assert.match(unresolvedStepNotes(evidence)[0], /call_1 run_shell: failed \(exit 1\)/);
  // The command was fixed and ran: the failure no longer holds the task open.
  evidence.record("run_shell", { command: "build --fixed" }, { exit_code: 0 }, "mutating", null, "call_2");
  assert.deepEqual(unresolvedStepNotes(evidence), []);
  // Many open actions: a few are listed, the rest counted.
  for (let index = 0; index < 12; index++) evidence.record(`tool_${index}`, {}, { error: "no", not_executed: true }, "mutating", null, `call_${index + 10}`);
  const [note] = unresolvedStepNotes(evidence, { plan: [{ text: "a", status: "done" }, { text: "b", status: "pending" }] });
  assert.equal(note.match(/^- call_/gm).length, 5);
  assert.match(note, /- and 7 more/);
  assert.match(note, /Plan steps not marked done: 1\./);
  assert.ok(note.length < 800, `${note.length} characters`);
  // Restored from a saved record, the call notes are gone; the actions are still listed by their state.
  const restored = createTaskEvidence("task-1", evidence.snapshot());
  assert.match(unresolvedStepNotes(restored)[0], /- tool_0: did not run/);
  assert.ok(!JSON.stringify(evidence.snapshot()).includes("call_1"), "call ids are never saved");
});
