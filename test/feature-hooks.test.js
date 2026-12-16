// Generic feature hooks (src/features/index.js) as the CSV batch ledger uses
// them: parameters on a built-in definition, per-task session fields, and
// dispatch hooks that leave unrelated calls alone.
import test from "node:test";
import assert from "node:assert/strict";
import {
  createFeatureStates, prepareFeatureCall, bindFeatureCall, checkFeatureCall,
  validateFeatureSessionFields, featureSessionFields, restoreFeatureSessionFields, pickFeatureSessionFields,
} from "../src/features/index.js";
import { TOOL_DEFINITIONS, isReadOnlyTool } from "../src/tool-definitions.js";
import { toolGroupOf } from "../src/toolsets.js";
import { createBatch } from "../src/features/batch-accounting.js";

const ledger = (taskId) => createBatch({ taskId, methodVersion: "m1", parameters: { a: "b" }, source: [{ id: "r1", content: "x" }] });

test("the batch ledger adds batch_link to edit_file and keeps its read-only tools in the batch group", () => {
  const editFile = TOOL_DEFINITIONS.find((definition) => definition.function.name === "edit_file");
  assert.equal(editFile.function.parameters.properties.batch_link.type, "string");
  assert(!editFile.function.parameters.required?.includes("batch_link"));
  for (const name of ["batch_begin", "batch_interpret", "batch_read", "batch_report"]) {
    assert.equal(toolGroupOf(name), "batch");
    assert(isReadOnlyTool(name));
  }
});

test("dispatch hooks ignore calls without a batch link", () => {
  const states = createFeatureStates("agent-test");
  const tool = { name: "edit_file", args: { path: "/tmp/x", old_str: "", new_str: "y" } };
  const prepared = prepareFeatureCall(states, tool, { taskId: "t1" });
  assert.equal(prepared.refused, undefined);
  assert.equal(bindFeatureCall(states, tool, prepared.claims, { id: "t1:1", target: "/tmp/x" }, { taskId: "t1" }), null);
  assert.equal(checkFeatureCall(states, tool, prepared.claims, { taskId: "t1", actionId: "t1:1" }), null);
});

test("a batch link without a ledger is refused before evidence, and again before the handler", () => {
  const states = createFeatureStates("agent-test");
  const tool = { name: "edit_file", args: { path: "/tmp/x", old_str: "", new_str: "y", batch_link: "{}" } };
  const prepared = prepareFeatureCall(states, tool, { taskId: "t1" });
  assert.equal(prepared.refused.not_executed, true);
  assert.equal(prepared.refused.blocked_by_batch, true);
  const other = { name: "write_note", args: { batch_link: "{}" } };
  assert.equal(checkFeatureCall(states, other, {}, { taskId: "t1" }).not_executed, true);
});

test("the ledger is saved as taskBatch, validated against the task and restored only for its task", () => {
  const states = createFeatureStates("agent-test");
  // botChat: the bots feature's field (the bot a chat is bound to).
  // artifacts: the artifacts feature's field (the documents a conversation made).
  const empty = { taskBatch: null, botChat: null, artifacts: null, ...(process.platform === "win32" ? { remoteTarget: null } : {}) };
  assert.deepEqual(featureSessionFields(states), empty);
  const saved = ledger("t1");
  assert.equal(validateFeatureSessionFields({ taskBatch: saved }, "t1").taskBatch.inputRevision, saved.inputRevision);
  assert.deepEqual(validateFeatureSessionFields({}, "t1"), empty);
  assert.throws(() => validateFeatureSessionFields({ taskBatch: saved }, "t2"), /task/i);
  assert.throws(() => validateFeatureSessionFields({ taskBatch: { ...saved, cursor: 3 } }, "t1"), /cursor/);
  restoreFeatureSessionFields(states, { taskBatch: saved }, "t1");
  assert.equal(featureSessionFields(states).taskBatch, saved);
  assert.deepEqual(pickFeatureSessionFields({ taskBatch: saved, other: 1 }), { taskBatch: saved, botChat: undefined, artifacts: undefined,
    ...(process.platform === "win32" ? { remoteTarget: undefined } : {}) });
  restoreFeatureSessionFields(states, { taskBatch: saved }, "t2");
  assert.equal(featureSessionFields(states).taskBatch, null);
});
