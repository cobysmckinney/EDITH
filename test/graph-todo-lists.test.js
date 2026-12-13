// Writes to a To Do list that is shared, or that someone else owns, always
// ask (#920): src/graph/todo-lists.js asks Graph about the list before a
// routine To Do write is approved. No network: the lookup is a stand-in.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A home of its own: the feature's modules never touch the user's data folder.
const home = mkdtempSync(join(tmpdir(), "wingman-todo-lists-"));
const originalEnv = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
process.env.HOME = home; process.env.USERPROFILE = home;
test.after(() => {
  for (const [key, value] of Object.entries(originalEnv)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  rmSync(home, { recursive: true, force: true });
});
const { SHARED_LIST, UNCHECKED_LIST, todoListReason, todoListsWritten } = await import("../src/graph/todo-lists.js");
const { createGraphFeature } = await import("../src/features/msgraph.js");
const { createGraphConnection } = await import("../src/graph/connection.js");
const { graphApprovalDetail } = await import("../src/graph/approval.js");

// Lists as Graph describes them (todoTaskList: isOwner, isShared).
const LISTS = {
  Mine: { isOwner: true, isShared: false },
  MineShared: { isOwner: true, isShared: true },
  Theirs: { isOwner: false, isShared: true },
};

function fakeLookup(lists = LISTS) {
  const asked = [];
  const lookup = async (args) => {
    asked.push(args);
    const id = decodeURIComponent(args.path.split("/").pop());
    return lists[id] ? { status: 200, data: { id, ...lists[id] } } : { error: "Microsoft Graph answered 404 ErrorItemNotFound.", status: 404 };
  };
  return { lookup, asked };
}

const featureWith = (lookup) => createGraphFeature({
  connection: createGraphConnection({ session: { status: () => ({}) }, notify: async () => ({ ok: true }) }), lookup,
});

test("the lists a To Do write changes are read from its path and from every request of a $batch", () => {
  assert.deepEqual(todoListsWritten({ method: "POST", path: "/me/todo/lists/L1/tasks" }), ["L1"]);
  assert.deepEqual(todoListsWritten({ method: "PATCH", path: "/v1.0/me/todo/lists/L1/tasks/T1/checklistItems/C" }), ["L1"]);
  assert.deepEqual(todoListsWritten({ method: "PATCH", path: "/me/todo/lists/L2" }), ["L2"], "renaming a list");
  assert.deepEqual(todoListsWritten({ method: "POST", path: "/me/todo/lists('L3')/tasks" }), ["L3"]);
  assert.deepEqual(todoListsWritten({ method: "POST", path: "/me/todo/lists(L4)/tasks" }), ["L4"]);
  assert.deepEqual(todoListsWritten({ method: "POST", path: "/me/todo/lists(id='L5')/tasks" }), [null], "a key Wingman cannot read");
  // A new list is the user's own; reads and other areas change no list.
  assert.deepEqual(todoListsWritten({ method: "POST", path: "/me/todo/lists" }), []);
  assert.deepEqual(todoListsWritten({ method: "GET", path: "/me/todo/lists/L1/tasks" }), []);
  assert.deepEqual(todoListsWritten({ method: "PATCH", path: "/me/messages/A" }), []);
  const batch = { method: "POST", path: "/$batch", body: { requests: [
    { id: "1", method: "POST", url: "/me/todo/lists/L1/tasks", body: {} },
    { id: "2", method: "PATCH", url: "/me/todo/lists/L1/tasks/T", body: {} },
    { id: "3", method: "GET", url: "/me/todo/lists/L9/tasks" },
    { id: "4", method: "POST", url: "/me/todo/lists/L2/tasks", body: {} },
  ] } };
  assert.deepEqual(todoListsWritten(batch), ["L1", "L2"]);
});

test("only a list the user owns that is not shared stays routine", async () => {
  const { lookup, asked } = fakeLookup();
  assert.equal(await todoListReason({ method: "POST", path: "/me/todo/lists/Mine/tasks", body: { title: "x" } }, { lookup }), null);
  assert.deepEqual(asked.map((args) => [args.method, args.path, args.query]), [["GET", "/me/todo/lists/Mine", { $select: "isOwner,isShared" }]]);
  assert.equal(await todoListReason({ method: "POST", path: "/me/todo/lists/MineShared/tasks" }, { lookup }), SHARED_LIST, "the user's own list, shared with others");
  assert.equal(await todoListReason({ method: "PATCH", path: "/me/todo/lists/Theirs/tasks/T" }, { lookup }), SHARED_LIST, "someone else's list");
  // A list that cannot be checked counts as shared.
  assert.equal(await todoListReason({ method: "POST", path: "/me/todo/lists/Gone/tasks" }, { lookup }), UNCHECKED_LIST);
  assert.equal(await todoListReason({ method: "POST", path: "/me/todo/lists/Mine/tasks" }, { lookup: async () => { throw new Error("offline"); } }), UNCHECKED_LIST);
  assert.equal(await todoListReason({ method: "POST", path: "/me/todo/lists/Mine/tasks" }, { lookup: async () => ({ status: 200, data: { isOwner: true } }) }), UNCHECKED_LIST,
    "a reply without isShared is not proof");
  assert.equal(await todoListReason({ method: "POST", path: "/me/todo/lists/Mine/tasks" }), UNCHECKED_LIST, "no lookup at all");
  assert.equal(await todoListReason({ method: "POST", path: "/me/todo/lists(id='Mine')/tasks" }, { lookup }), UNCHECKED_LIST);
  // One shared list in a $batch is enough.
  const batch = { method: "POST", path: "/$batch", body: { requests: [
    { id: "1", method: "POST", url: "/me/todo/lists/Mine/tasks", body: {} },
    { id: "2", method: "POST", url: "/me/todo/lists/Theirs/tasks", body: {} },
  ] } };
  assert.equal(await todoListReason(batch, { lookup }), SHARED_LIST);
  // Nothing is looked up for a request that changes no list.
  const quiet = fakeLookup();
  assert.equal(await todoListReason({ method: "POST", path: "/me/todo/lists" }, quiet), null);
  assert.equal(await todoListReason({ method: "PATCH", path: "/me/messages/A", body: {} }, quiet), null);
  assert.equal(quiet.asked.length, 0);
});

test("a write to a shared To Do list always asks, and an unattended run is refused it", async () => {
  const { lookup, asked } = fakeLookup();
  const feature = featureWith(lookup);
  const assess = feature.assess.graph_request;
  // The user's own list: routine, follows the approval mode.
  assert.equal(await assess({ method: "POST", path: "/me/todo/lists/Mine/tasks", body: { title: "Call back" } }), null);
  assert.equal(await assess({ method: "POST", path: "/me/todo/lists/Mine/tasks", body: { title: "Call back" } }, { headless: true }), null);
  // Shared or someone else's: always asks.
  for (const list of ["MineShared", "Theirs", "Gone"]) {
    const args = { method: "PATCH", path: `/me/todo/lists/${list}/tasks/T1`, body: { status: "completed" } };
    const assessment = await assess(args);
    assert.deepEqual(assessment, { policy: { reasons: [list === "Gone" ? UNCHECKED_LIST : SHARED_LIST] } }, list);
    const refused = (await assess(args, { headless: true })).blocked;
    assert.equal(refused.not_executed, true);
    assert.equal(refused.denied, true);
    assert.match(refused.error, /To Do list[\s\S]*no one to approve it/);
  }
  // Reads and other writes never look a list up.
  const before = asked.length;
  assert.equal(await assess({ method: "GET", path: "/me/todo/lists/Theirs/tasks" }), null);
  assert.equal(await assess({ method: "PATCH", path: "/me/messages/A", body: { isRead: true } }), null);
  assert.deepEqual((await assess({ method: "DELETE", path: "/me/todo/lists/Mine/tasks/T" })).policy.reasons, ["deletes an item"]);
  assert.equal(asked.length, before);
  // The handler checks again before sending: an unattended write to a shared list never reaches Graph.
  const result = await feature.handlers.graph_request({ method: "POST", path: "/me/todo/lists/Theirs/tasks", body: { title: "x" } }, { headless: () => true });
  assert.equal(result.not_executed, true);
  assert.match(result.error, /shared with other people/);
});

test("the approval says why a write to a shared To Do list asks", async () => {
  const { lookup } = fakeLookup();
  const shared = await graphApprovalDetail({ method: "POST", path: "/me/todo/lists/Theirs/tasks", body: { title: "Call back" } }, { lookup });
  assert.match(shared.approval_text, new RegExp(`Always asks: ${SHARED_LIST}`));
  assert.equal(shared.effect.where, "Your To Do lists");
  const own = await graphApprovalDetail({ method: "POST", path: "/me/todo/lists/Mine/tasks", body: { title: "Call back" } }, { lookup });
  assert.doesNotMatch(own.approval_text, /Always asks/);
});
