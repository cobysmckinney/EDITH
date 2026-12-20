// The CSV batch ledger's stored source binding, results CSV and links from
// browser / graph_request calls (src/features/batch-ledger.js). Runs the real
// agent with a scripted model; the browser exists only in the desktop app,
// so its links are checked through the same feature hooks the dispatcher calls.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs, { mkdirSync, writeFileSync, readFileSync, existsSync, symlinkSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { agentFixture, baseConfig } from "./helpers/fixture-home.js";
import { approvingUi } from "./helpers/agent-ui.js";
import { askBefore } from "./helpers/approval-rules.js";

const { workspace } = agentFixture("batch-ledger");
const { CONFIG_PATH, CONFIG_DIR } = await import("../src/constants.js");
const { createAgent } = await import("../src/agent.js");
const { finishReply } = await import("../src/api.js");
const { final } = await import("./helpers/model-replies.js");
const { TOOL_DEFINITIONS, isReadOnlyTool } = await import("../src/tool-definitions.js");
const features = await import("../src/features/index.js");
const { accountBatch, validateBatch, createBatch } = await import("../src/features/batch-accounting.js");
const ledgerFeature = (await import("../src/features/batch-ledger.js")).default;
const { pathHasSymlink } = await import("../src/features/batch-ledger.js");
mkdirSync(CONFIG_DIR);
beforeEach(() => writeFileSync(CONFIG_PATH, baseConfig));

// Runs one turn whose model makes the calls `next(state)` returns, one per
// round, until it returns null. Returns the agent and every tool result.
async function scripted(next, ui = approvingUi()) {
  let step = 0, agent;
  agent = createAgent(ui, { executeLlmCall: async () => {
    const call = next(agent.sessionSnapshot().taskBatch, step);
    if (!call) return final();
    step++;
    return finishReply({ role: "assistant", content: null, tool_calls: [{ id: `call-${step}`, type: "function",
      function: { name: call[0], arguments: JSON.stringify(call[1]) } }] }, "tool_calls");
  }, loadCustomTools: async () => [] });
  await agent.start();
  await agent.submit("Work through the CSV rows");
  const results = agent.conversation.filter((message) => message.role === "tool").map((message) => JSON.parse(message.content));
  return { agent, results };
}

const csvLines = (text) => text.trim().split(/\r\n/).map((line) => line.split(","));

test("after batch_begin the other batch tools need only revision, and batch_export's CSV matches batch_report", async () => {
  const source = join(workspace, "people.csv");
  const fileA = join(workspace, "out-a.txt"), fileB = join(workspace, "out-b.txt"), fileC = join(workspace, "out-c.txt");
  writeFileSync(source, `person_id,destination\np1,${fileA}\np2,${fileB}\np3,${fileC}\n`);
  const base = { path: source, id_column: "person_id", method_version: "enter-v1", parameters: JSON.stringify({ output_path_column: "destination" }) };
  const exported = join(workspace, "results.csv");
  const { agent, results } = await scripted((ledger, step) => {
    const revision = ledger?.inputRevision;
    return [
      ["batch_begin", base],
      ["batch_interpret", { revision, max_items: 3, results: [{ id: "p1", decision: "propose", label: "enter" }, { id: "p2", decision: "propose", label: "enter" }, { id: "p3", decision: "defer" }] }],
      ["batch_read", { revision, start: 1 }],
      ["edit_file", { path: fileA, old_str: "", new_str: "one", batch_link: JSON.stringify({ revision, row_id: "p1" }) }],
      ["batch_report", { revision }],
      ["batch_export", { revision, output_path: exported }],
      ["batch_export", { revision, output_path: exported }],
      ["batch_report", { revision, path: source }],
      ["batch_export", { revision, output_path: source, overwrite: true }],
    ][step] ?? null;
  });
  const [begun, interpreted, read, edited, report, exportResult, again, partial, overSource] = results;
  assert.equal(begun.action, "batch_started");
  assert.equal(interpreted.action, "batch_interpreted", JSON.stringify(interpreted));
  assert.equal(read.action, "batch_read_state");
  assert.equal(edited.error, undefined, JSON.stringify(edited));
  assert.equal(readFileSync(fileA, "utf8"), "one");
  assert.equal(report.action, "batch_reported");
  assert.deepEqual(report.counts, { collected: 3, interpreted: 3, proposed: 2, applied: 1, verified: 0, deferred: 1, untouched: 0 });

  assert.equal(exportResult.action, "batch_exported", JSON.stringify(exportResult));
  assert.deepEqual(exportResult.counts, report.counts);
  const rows = csvLines(readFileSync(exported, "utf8"));
  assert.deepEqual(rows, [
    ["person_id", "decision", "label", "effect"],
    ["p1", "propose", "enter", "applied"],
    ["p2", "propose", "enter", ""],
    ["p3", "defer", "", ""],
  ]);
  // The file's own counts are batch_report's.
  const body = rows.slice(1);
  assert.equal(body.length, report.counts.collected);
  assert.equal(body.filter((row) => row[1] === "propose").length, report.counts.proposed);
  assert.equal(body.filter((row) => row[1] === "defer").length, report.counts.deferred);
  assert.equal(body.filter((row) => ["applied", "verified"].includes(row[3])).length, report.counts.applied);

  assert.match(again.error, /exists; pass overwrite/);
  assert.equal(again.not_executed, true);
  assert.match(partial.error, /all of path, id_column, method_version and parameters, or none/);
  assert.match(overSource.error, /not be the source CSV/);
  assert.match(readFileSync(source, "utf8"), /^person_id,destination/);
  // The ledger keeps its binding through the session, and validates it.
  const saved = agent.sessionSnapshot().taskBatch;
  assert.equal(saved.binding.idColumn, "person_id");
  assert.deepEqual(saved.binding.parameters, { output_path_column: "destination" });
  assert.equal(validateBatch(JSON.parse(JSON.stringify(saved))).binding.path, saved.binding.path);
  assert.throws(() => validateBatch({ ...saved, binding: { ...saved.binding, extra: 1 } }), /schema/);
  assert.throws(() => validateBatch({ ...saved, binding: { ...saved.binding, parameters: { Bad: "x" } } }), /schema/);
});

test("a ledger saved before the binding existed still works with the four source fields", () => {
  const source = join(workspace, "legacy.csv");
  writeFileSync(source, "id,x\nr1,a\n");
  const states = features.createFeatureStates("legacy-agent");
  const handlers = features.bindFeatureHandlers(states, "legacy-agent", { taskId: () => "task-legacy" });
  const context = { taskId: "task-legacy", signal: new AbortController().signal };
  const base = { path: source, id_column: "id", method_version: "m1", parameters: "{}" };
  const started = handlers.batch_begin(base, context);
  assert.equal(started.action, "batch_started", JSON.stringify(started));
  const { binding, ...legacy } = states["batch-ledger"].ledger;
  states["batch-ledger"].ledger = validateBatch(legacy);
  assert.match(handlers.batch_report({ revision: started.revision }, context).error, /no stored source/);
  assert.equal(handlers.batch_report({ ...base, revision: started.revision }, context).action, "batch_reported");
  // batch_begin again stores it.
  assert.equal(handlers.batch_begin(base, context).action, "batch_started");
  assert.equal(handlers.batch_report({ revision: started.revision }, context).action, "batch_reported");
});

test("batch_export is the ledger's only mutating tool; batch_link reaches edit_file, graph_request and the browser through the hooks only", () => {
  for (const name of ["batch_begin", "batch_interpret", "batch_read", "batch_report"]) assert.equal(isReadOnlyTool(name), true, name);
  assert.equal(isReadOnlyTool("batch_export"), false);
  const definition = (name) => TOOL_DEFINITIONS.find((entry) => entry.function.name === name);
  assert.deepEqual(definition("batch_report").function.parameters.required, ["revision"]);
  assert.equal(definition("graph_request").function.parameters.properties.batch_link.type, "string");
  assert.deepEqual(ledgerFeature.parameters.browser.batch_link.type, "string");
  // The tool's own code gets the call without the feature's parameter.
  const args = { method: "POST", path: "/me/messages/1/move", batch_link: "{}" };
  assert.deepEqual(features.ownToolArgs("graph_request", args), { method: "POST", path: "/me/messages/1/move" });
  assert.deepEqual(features.ownToolArgs("browser", { operation: "click", ref: "e1", batch_link: "{}" }), { operation: "click", ref: "e1" });
  const plain = { path: "/x" };
  assert.equal(features.ownToolArgs("edit_file", plain), plain);
  assert.equal(features.ownToolArgs("custom_tool", args), args, "only parameters a feature added to that tool are removed");
  // Preflight, assess and handler of one call get the same object, so what the
  // call was approved against (keyed by it) is found again.
  assert.equal(features.ownToolArgs("graph_request", args), features.ownToolArgs("graph_request", args));
  assert.notEqual(features.ownToolArgs("graph_request", { ...args }), features.ownToolArgs("graph_request", args), "another call gets its own copy");
});

// A ledger with two proposed rows, for the hook-level tests.
function proposedLedger(name) {
  const source = join(workspace, `${name}.csv`);
  writeFileSync(source, "ticket,subject\nt1,Printer\nt2,VPN\nt3,Mail\n");
  const states = features.createFeatureStates(`${name}-agent`);
  const handlers = features.bindFeatureHandlers(states, `${name}-agent`, { taskId: () => `task-${name}` });
  const context = { taskId: `task-${name}`, signal: new AbortController().signal };
  const { revision } = handlers.batch_begin({ path: source, id_column: "ticket", method_version: "triage-v1", parameters: "{}" }, context);
  const interpreted = handlers.batch_interpret({ revision, max_items: 3, results: [
    { id: "t1", decision: "propose", label: "P3 hardware" }, { id: "t2", decision: "propose", label: "P2 network" }, { id: "t3", decision: "defer" },
  ] }, context);
  assert.equal(interpreted.action, "batch_interpreted", JSON.stringify(interpreted));
  return { states, handlers, context, revision, source };
}

for (const existing of [true, false]) {
  test(`batch_export preserves a file changed or created during approval (existing: ${existing})`, async () => {
    const path = join(workspace, `approval-input-${existing}.csv`);
    const output = join(workspace, `approval-output-${existing}.csv`);
    writeFileSync(path, "id,item\na1,Printer\n");
    if (existing) writeFileSync(output, "original");
    await askBefore("batch_export");
    const ui = approvingUi();
    let request;
    ui.confirmTool = async tool => {
      if (tool.name === "batch_export") {
        request = tool;
        writeFileSync(output, "my edits");
      }
      return true;
    };
    const { agent, results } = await scripted((ledger, step) => [
      ["batch_begin", { path, id_column: "id", method_version: "list-v1", parameters: "{}" }],
      ["batch_export", { revision: ledger?.inputRevision, output_path: output, overwrite: true }],
    ][step], ui);
    await agent.quit();
    assert.ok(request, "the save was reviewed");
    assert.equal(readFileSync(output, "utf8"), "my edits");
    assert.match(request.approval_text, existing ? /replace/i : /new CSV/i);
    assert.equal(request.effect.undoable, existing ? "no" : "yes");
    assert.equal(results[1].not_executed, true);
    assert.match(results[1].error, /changed.*approval/);
  });
}

test("batch_export refuses a competing writer without reporting a partial export", async t => {
  const { handlers, revision, context } = proposedLedger("appeared");
  const output = join(workspace, "concurrent.csv");
  const conflict = t.mock.method(fs, "linkSync", () => {
    writeFileSync(output, "other writer");
    throw Object.assign(new Error("File exists"), { code: "EEXIST" });
  });
  syncBuiltinESMExports();
  let result;
  try { result = await handlers.batch_export({ revision, output_path: output }, context); }
  finally { conflict.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(result.not_executed, true);
  assert.match(result.error, /appeared/);
  assert.equal(readFileSync(output, "utf8"), "other writer");
});

test("batch_export preserves the previous file if writing the results fails", async t => {
  const { handlers, revision, context } = proposedLedger("no-space");
  const output = join(workspace, "previous.csv");
  writeFileSync(output, "previous results");
  const write = fs.writeFileSync;
  const failure = t.mock.method(fs, "writeFileSync", (fd, data, options) => {
    if (!String(data).includes("ticket,decision,label,effect")) return write(fd, data, options);
    write(fd, data.slice(0, 10), options);
    throw Object.assign(new Error("Disk full"), { code: "ENOSPC" });
  });
  syncBuiltinESMExports();
  let result;
  const args = { revision, output_path: output, overwrite: true };
  try { result = await handlers.batch_export(args, context); }
  finally { failure.mock.restore(); syncBuiltinESMExports(); }
  assert.match(result.error, /Disk full/);
  assert.equal(readFileSync(output, "utf8"), "previous results");
  assert.equal(fs.readdirSync(workspace).some(name => name.startsWith(".previous.csv.")), false);
  assert.equal((await handlers.batch_export(args, context)).action, "batch_exported");
  assert.match(readFileSync(output, "utf8"), /ticket,decision,label,effect/);
});

test("batch_export checks protected targets and missing folders before approval and in the handler", async () => {
  const { handlers, revision, context, states } = proposedLedger("protected");
  const targets = [
    [join(CONFIG_DIR, "sessions", "private.csv"), /private|user-managed/i],
    [join(workspace, "does-not-exist", "report.csv"), /folder|directory/i],
  ];
  if (process.platform === "win32") targets.push([join(workspace, "notes.txt:report.csv"), /data stream/i]);
  for (const [output_path, reason] of targets) {
    const args = { revision, output_path };
    const result = await handlers.batch_export(args, context);
    assert.equal(result.not_executed, true);
    assert.match(result.error, reason);
    assert.equal(existsSync(output_path), false);
    const before = await features.assessFeatureTool({ name: "batch_export", args }, { ...context, featureStates: states });
    assert.equal(before.blocked.not_executed, true);
    assert.match(before.blocked.error, reason);
  }
});

// What the dispatcher does around one mutating call: prepare, begin the
// task-evidence action, bind, check before the handler, record the outcome.
function linkedCall(setup, tool, actionId, outcomeState) {
  const { states, context } = setup;
  const prepared = features.prepareFeatureCall(states, tool, context);
  if (prepared.refused) return { refused: prepared.refused };
  const action = { id: actionId, name: tool.name, target: null, state: "outcome_unknown" };
  const bound = features.bindFeatureCall(states, tool, prepared.claims, action, context);
  if (bound) return { refused: bound };
  const checked = features.checkFeatureCall(states, tool, prepared.claims, { ...context, actionId });
  if (checked) return { refused: checked };
  features.notifyFeatureEvidence(states, { actions: [{ ...action, state: outcomeState }] }, context);
  return { ok: true };
}

test("a browser form submission bound to a row shows as applied, or unknown when it may not have happened", () => {
  const setup = proposedLedger("browser-rows");
  const { states, revision, context } = setup;
  const link = (rowId) => JSON.stringify({ revision, row_id: rowId });
  const submit = (rowId) => ({ name: "browser", args: { operation: "click", ref: "e12", batch_link: link(rowId) } });
  assert.deepEqual(linkedCall(setup, submit("t1"), "task-browser-rows:1", "submitted"), { ok: true });
  assert.deepEqual(linkedCall(setup, submit("t2"), "task-browser-rows:2", "outcome_unknown"), { ok: true });
  const ledger = states["batch-ledger"].ledger;
  assert.equal(ledger.rows[0].effect.state, "applied");
  assert.equal(ledger.rows[1].effect.state, "unknown");
  assert.deepEqual(accountBatch(ledger), { collected: 3, interpreted: 3, proposed: 2, applied: 1, verified: 0, deferred: 1, untouched: 0 });
  // An unknown row is never acted on again automatically, nor a deferred one.
  assert.equal(linkedCall(setup, submit("t2"), "task-browser-rows:3", "submitted").refused.blocked_by_batch, true);
  assert.equal(linkedCall(setup, submit("t3"), "task-browser-rows:4", "submitted").refused.blocked_by_batch, true);
  // A link from another revision, or on a tool that cannot carry one, does not mark anything.
  const stale = { name: "browser", args: { operation: "click", ref: "e1", batch_link: JSON.stringify({ revision: "0".repeat(64), row_id: "t1" }) } };
  assert.equal(features.prepareFeatureCall(states, stale, context).refused.not_executed, true);
  assert.equal(features.checkFeatureCall(states, { name: "run_shell", args: { command: "x", batch_link: link("t1") } }, {}, { ...context, actionId: null }).not_executed, true);
});

test("a batch_link on a call that only looks is refused before it runs", () => {
  const setup = proposedLedger("browser-look");
  const { states, revision, context } = setup;
  const look = { name: "browser", args: { operation: "snapshot", batch_link: JSON.stringify({ revision, row_id: "t1" }) } };
  const prepared = features.prepareFeatureCall(states, look, context);
  assert.equal(prepared.refused, undefined);
  // Read-only calls begin no action, so the dispatcher passes no actionId.
  const refused = features.checkFeatureCall(states, look, prepared.claims, { ...context, actionId: null });
  assert.equal(refused.not_executed, true);
  assert.match(refused.error, /only looks/);
  assert.equal(states["batch-ledger"].ledger.rows[0].effect, undefined);
});

test("the source changing after interpretation refuses a link: nothing is dispatched", () => {
  const setup = proposedLedger("drift");
  const { states, revision, context, source } = setup;
  writeFileSync(source, "ticket,subject\nt1,Printer jam\nt2,VPN\nt3,Mail\n");
  const refused = linkedCall(setup, { name: "graph_request", args: { method: "POST", path: "/me/messages/1/move", batch_link: JSON.stringify({ revision, row_id: "t1" }) } }, "task-drift:1", "submitted");
  assert.equal(refused.refused.blocked_by_batch, true);
  assert.equal(states["batch-ledger"].ledger.rows[0].effect, undefined);
});

test("a graph_request bound to a row that was not sent leaves the row free to retry", async () => {
  const source = join(workspace, "mail.csv");
  writeFileSync(source, "message,subject\nm1,Invoice\n");
  const { agent, results } = await scripted((ledger, step) => {
    const revision = ledger?.inputRevision;
    return [
      ["batch_begin", { path: source, id_column: "message", method_version: "file-v1", parameters: "{}" }],
      ["batch_interpret", { revision, max_items: 1, results: [{ id: "m1", decision: "propose", label: "file to Invoices" }] }],
      // Not signed in to Microsoft 365: the request is never sent.
      ["graph_request", { method: "POST", path: "/me/messages/m1/move", body: { destinationId: "archive" }, batch_link: JSON.stringify({ revision, row_id: "m1" }) }],
    ][step] ?? null;
  });
  const sent = results[2];
  assert.equal(sent.not_executed, true, JSON.stringify(sent));
  assert.equal(sent.blocked_by_batch, undefined, "the link was accepted; the request itself was not sent");
  const ledger = agent.sessionSnapshot().taskBatch;
  assert.equal(ledger.rows[0].effect.state, "not_executed");
  assert.equal(accountBatch(ledger).applied, 0);
  // The row ledger built by hand (no binding) is still a valid ledger.
  assert.equal(validateBatch(createBatch({ taskId: "t", methodVersion: "m", parameters: {}, source: [{ id: "a", content: "x" }] })).binding, undefined);
});

test("the data-entry skill names the batch ledger, and every built-in skill still fits the skill budget", async () => {
  const { readBuiltInSkills } = await import("../src/built-in-skills.js");
  const { buildSkillsPromptContext } = await import("../src/extensions.js");
  const skills = readBuiltInSkills();
  assert.match(skills.find((skill) => skill.name === "data-entry").content, /batch_link[\s\S]*batch_export/);
  assert.match(skills.find((skill) => skill.name === "ticket-triage").content, /batch tools/);
  assert.doesNotMatch(buildSkillsPromptContext(skills), /workflows omitted/);
});

// 22a. Symlink detection compares no strings (Windows case/8.3 names).
test("symlink detection does not flag case or short-name differences", () => {
  const path = join(workspace, "plain-output.txt");
  assert.equal(pathHasSymlink(path), false);
  if (process.platform === "win32") assert.equal(pathHasSymlink(path.toUpperCase()), false);
  const link = join(workspace, "linked-output.txt");
  try { symlinkSync(join(workspace, "real.txt"), link); } catch { return; }
  assert.equal(pathHasSymlink(link), true);
  assert.equal(existsSync(link), false);
});
