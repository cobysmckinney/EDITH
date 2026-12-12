import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync, statSync, chmodSync, symlinkSync, linkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, basename } from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { basicDocx, paragraph } from './fixtures/docx-package.js';

const fixture = mkdtempSync(join(tmpdir(), "edith-agent-runtime-"));
const originalCwd = process.cwd();
const originalEnv = { ...process.env };
const home = join(fixture, "home");
const workspace = join(fixture, "workspace");
mkdirSync(home); mkdirSync(workspace);
// Creating symlinks on Windows needs Developer Mode or elevation.
const symlinkSkip = (() => {
  try { symlinkSync(join(fixture, 'symlink-probe-target'), join(fixture, 'symlink-probe')); return false; }
  catch (error) { return `symlinks are unavailable here (${error.code})`; }
})();
process.env.HOME = home; process.env.USERPROFILE = home;
process.chdir(workspace);
for (const [key, value] of Object.entries({ API_URL: "https://fixture.invalid/v1", API_KEY: "fixture-not-a-secret", MODEL: "fixture", TOOL_MODE: "native" })) process.env[key] = value;
const { CONFIG_PATH, CONFIG_DIR, AGENTS_FILENAME, SKILLS_DIR } = await import("../src/constants.js");
const AGENTS_PATH = join(process.cwd(), AGENTS_FILENAME);
const { TOOL_DEFINITIONS } = await import("../src/tool-definitions.js");
const { visibleToolDefinitions } = await import("../src/toolsets.js");
const { createAgent } = await import("../src/agent.js");
const { interactiveSetup } = await import("../src/agent/setup.js");
const { finishReply, buildCompletionRequest, executeLlmCall } = await import("../src/api.js");
const { fitRequestHistory, summarizeHistory } = await import("../src/context.js");
const { saveConfig } = await import("../src/config.js");
const { boundToolResult, toolResultFingerprint } = await import("../src/tool-results.js");
const { buildRuntimeContext, buildRequestMessages } = await import("../src/protocol.js");
const { readBuiltInSkills } = await import("../src/built-in-skills.js");
const { runShellTool, buildPowerShellScript } = await import("../src/shell.js");
const { installCuaTestDriver, shutdownCua, runCuaOperation } = await import("../src/computer/cua.js");
// Evidence targets are canonical (case-folded on Windows, 8.3 names expanded).
const { canonicalPath } = await import("../src/paths.js");
mkdirSync(CONFIG_DIR);
const baseConfig = "API_URL=https://fixture.invalid/v1\nAPI_KEY=fixture-not-a-secret\nMODEL=fixture\nTOOL_MODE=native\n";
function config(extra = "") { writeFileSync(CONFIG_PATH, baseConfig + extra); }
beforeEach(() => { config(); process.env.TOOL_MODE = "native"; });
after(() => {
  process.chdir(originalCwd);
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
  Object.assign(process.env, originalEnv);
  rmSync(fixture, { recursive: true, force: true });
});
function mockUi() {
  const events = [];
  const ui = { events, viewMode: "splash" };
  for (const name of ["setMeta", "setState", "focusInput", "activity", "follow", "append", "cancelModal", "notice", "close", "showSplash"]) ui[name] = (...args) => { events.push([name, ...args]); };
  ui.message = (...args) => { events.push(["message", ...args]); return {}; };
  ui.enterConversation = () => { ui.viewMode = "conversation"; };
  ui.reset = () => { ui.viewMode = "splash"; events.push(["reset"]); };
  ui.confirmTool = async (tool) => { events.push(["approval", tool.name]); return true; };
  return ui;
}
function custom(name, execute, effect) {
  return { name, execute, definition: { type: "function", ...(effect ? { effect } : {}), function: { name, description: "Fixture operation", parameters: { type: "object", properties: {}, additionalProperties: false } } } };
}
function calls(...names) {
  return finishReply({ role: "assistant", content: null, tool_calls: names.map((name, index) => ({ id: `id-${index}`, type: "function", function: { name, arguments: "{}" } })) }, "tool_calls");
}
function final(text = "done") { return finishReply({ role: "assistant", content: text }, "stop"); }
// One native call with arguments.
function callWith(name, args, id = `id-${name}`) {
  return finishReply({ role: "assistant", content: null, tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }] }, "tool_calls");
}
async function agentWith(api, tools = [], ui = mockUi(), extraDeps = {}) {
  const agent = createAgent(ui, { executeLlmCall: api, loadCustomTools: async () => tools, ...extraDeps });
  await agent.start();
  return { agent, ui };
}
function deferred() { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; }

for (const mode of ['native', 'bridge']) test(`${mode} memory tools retain scoped provenance on disk without promoting model verification`, async () => {
  process.env.TOOL_MODE = mode;
  const { memorySearchTool, memoryDeleteTool, memoryIndexText } = await import('../src/memory.js');
  const name = `scoped-${mode}`;
  let step = 0;
  const call = (tool, args) => mode === 'native'
    ? finishReply({ role: 'assistant', content: null, tool_calls: [{ id: `memory-${++step}`, type: 'function', function: { name: tool, arguments: JSON.stringify(args) } }] }, 'tool_calls')
    : (step++, final(`edith: ${tool}(${JSON.stringify(args)})`));
  const requests = [
    ['memory_save', { name, description: 'Scoped selector', type: 'reference', content: '#old', project: 'alpha', application: 'portal', provenance: 'inferred', observed_at: '2026-09-01T00:00:00.000Z' }],
    ['memory_save', { name: `successor-${mode}`, description: 'New selector', type: 'reference', content: '#new', project: 'alpha', application: 'portal', provenance: 'user-explicit', replaces: name }],
    ['memory_save', { name: `invalid-${mode}`, description: 'Unsafe claim', type: 'fact', content: 'unverified', invalidates: name, evidence: { verified: true } }],
    ['memory_save', { name, description: 'Untrusted verification', type: 'reference', content: '#old', provenance: 'verified-observation' }],
    ['memory_search', { query: name, project: 'beta', application: 'portal' }],
  ];
  const { agent } = await agentWith(async () => requests.length ? call(...requests.shift()) : final());
  await agent.submit('Keep a scoped selector, do not trust model verification');
  assert.equal(memorySearchTool({ name }).memories[0].provenance, 'inferred');
  assert.equal(memorySearchTool({ name }).memories[0].replaced_by, `successor-${mode}`);
  assert.equal(memorySearchTool({ name: `successor-${mode}` }).memories[0].replaces, name);
  assert.equal(memorySearchTool({ name: `invalid-${mode}` }).count, 0);
  assert.equal(memorySearchTool({ query: name, project: 'beta', application: 'portal' }).count, 0);
  assert.doesNotMatch(memoryIndexText(), new RegExp(name));
  const path = join(home, '.edith', 'memory', `${name}.md`);
  assert.match(readFileSync(path, 'utf8'), /provenance: inferred/);
  assert.equal(memoryDeleteTool({ name }).action, 'memory_deleted');
  assert.equal(existsSync(path), false);
});

for (const mode of ['native', 'bridge']) for (const scenario of ['deny', 'cancel', 'source-drift', 'destination-drift']) test(`${mode} linked row ${scenario} before dispatch never applies`, { skip: scenario === 'destination-drift' && symlinkSkip }, async () => {
  process.env.TOOL_MODE = mode; config(`TOOL_MODE=${mode}\nCONFIRM_TOOLS=1\n`);
  const source = join(workspace, `gate-${mode}-${scenario}.csv`), output = join(workspace, `gate-${mode}-${scenario}.txt`);
  writeFileSync(source, `id,destination\na,${output}\n`);
  const base = { path: source, id_column: 'id', method_version: 'v1', parameters: '{"output_path_column":"destination"}' };
  const entered = deferred(), release = deferred();
  const ui = mockUi();
  ui.confirmTool = async () => { entered.resolve(); await release.promise; return scenario !== 'deny'; };
  let step = 0, agent;
  const call = (name, args) => mode === 'native'
    ? finishReply({ role: 'assistant', content: null, tool_calls: [{ id: `gate-${++step}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, 'tool_calls')
    : (step++, final(`edith: ${name}(${JSON.stringify(args)})`));
  ({ agent } = await agentWith(async () => {
    const state = agent.sessionSnapshot().taskBatch;
    if (!state) return call('batch_begin', base);
    if (!state.cursor) return call('batch_interpret', { ...base, revision: state.inputRevision, max_items: 1, results: [{ id: 'a', decision: 'propose', label: 'write' }] });
    if (step === 2) return call('edit_file', { path: output, old_str: '', new_str: 'mutated', batch_link: JSON.stringify({ ...base, revision: state.inputRevision, row_id: 'a' }) });
    return final();
  }, [], ui));
  const run = agent.submit('Write linked row');
  await entered.promise;
  if (scenario === 'source-drift') writeFileSync(source, `id,destination\na,${output}\n\n`);
  if (scenario === 'destination-drift') symlinkSync(join(workspace, 'drift-real.txt'), output);
  if (scenario === 'cancel') agent.cancel();
  release.resolve(); await run;
  const state = agent.sessionSnapshot();
  assert.equal(existsSync(output) && scenario !== 'destination-drift', false);
  assert.equal(state.taskBatch.rows[0].effect?.state, 'not_executed');
  assert.equal(state.taskEvidence.actions[0].state, 'not_executed');
  const { accountBatch } = await import('../src/features/batch-accounting.js');
  assert.equal(accountBatch(state.taskBatch).applied, 0);
  assert.equal(accountBatch(state.taskBatch).verified, 0);
});

for (const mode of ['native', 'bridge']) test(`${mode} denied linked row can be explicitly retried without replaying unknown effects`, async () => {
  process.env.TOOL_MODE = mode; config(`TOOL_MODE=${mode}\nCONFIRM_TOOLS=1\n`);
  const source = join(workspace, `retry-${mode}.csv`), output = join(workspace, `retry-${mode}.txt`);
  writeFileSync(source, `id,destination\na,${output}\n`);
  const base = { path: source, id_column: 'id', method_version: 'v1', parameters: '{"output_path_column":"destination"}' };
  const ui = mockUi();
  let approvals = 0, step = 0, retryReady = false, agent;
  ui.confirmTool = async () => ++approvals > 1;
  const call = (name, args) => mode === 'native'
    ? finishReply({ role: 'assistant', content: null, tool_calls: [{ id: `retry-${++step}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, 'tool_calls')
    : (step++, final(`edith: ${name}(${JSON.stringify(args)})`));
  ({ agent } = await agentWith(async () => {
    const state = agent.sessionSnapshot().taskBatch;
    if (!state) return call('batch_begin', base);
    if (!state.cursor) return call('batch_interpret', { ...base, revision: state.inputRevision, max_items: 1, results: [{ id: 'a', decision: 'propose', label: 'write' }] });
    if (step === 3 && !retryReady) return final();
    if (step === 2 || step === 3) return call('edit_file', { path: output, old_str: '', new_str: 'written',
      batch_link: JSON.stringify({ ...base, revision: state.inputRevision, row_id: 'a' }) });
    return final();
  }, [], ui));
  await agent.submit('Propose row write');
  assert.equal(agent.sessionSnapshot().taskBatch.rows[0].effect.state, 'not_executed');
  assert.equal(existsSync(output), false);
  retryReady = true;
  await agent.submit(`/continue ${agent.sessionSnapshot().taskEvidence.taskId} Retry the previously denied row now that approval is available`);
  const state = agent.sessionSnapshot();
  assert.equal(approvals, 2, JSON.stringify({ step, conversation: agent.conversation, taskBatch: state.taskBatch }));
  assert.equal(readFileSync(output, 'utf8'), 'written');
  assert.equal(state.taskEvidence.actions.length, 2);
  assert.equal(state.taskEvidence.actions[0].state, 'not_executed');
  assert.notEqual(state.taskBatch.rows[0].effect.actionId, state.taskEvidence.actions[0].id);
});

for (const mode of ['native', 'bridge']) for (const alias of ['symlink', 'hardlink']) test(`${mode} linked CSV refuses ${alias} output alias without mutation`, { skip: alias === 'symlink' && symlinkSkip }, async () => {
  process.env.TOOL_MODE = mode;
  const source = join(workspace, `alias-${mode}-${alias}.csv`);
  const target = join(workspace, `alias-real-${mode}-${alias}.txt`);
  const output = join(workspace, `alias-output-${mode}-${alias}.txt`);
  writeFileSync(target, 'original');
  if (alias === 'symlink') symlinkSync(target, output); else linkSync(target, output);
  writeFileSync(source, `id,destination\na,${output}\n`);
  const base = { path: source, id_column: 'id', method_version: 'v1', parameters: '{"output_path_column":"destination"}' };
  let step = 0, agent;
  const call = (name, args) => mode === 'native'
    ? finishReply({ role: 'assistant', content: null, tool_calls: [{ id: `alias-${++step}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, 'tool_calls')
    : (step++, final(`edith: ${name}(${JSON.stringify(args)})`));
  ({ agent } = await agentWith(async () => {
    const state = agent.sessionSnapshot().taskBatch;
    if (!state) return call('batch_begin', base);
    if (!state.cursor) return call('batch_interpret', { ...base, revision: state.inputRevision, max_items: 1, results: [{ id: 'a', decision: 'propose', label: 'write' }] });
    if (step === 2) return call('edit_file', { path: output, old_str: 'original', new_str: 'changed', batch_link: JSON.stringify({ ...base, revision: state.inputRevision, row_id: 'a' }) });
    return final();
  }));
  await agent.submit('Write linked row');
  assert.equal(readFileSync(target, 'utf8'), 'original');
  assert.equal(agent.sessionSnapshot().taskBatch.rows[0].effect, undefined);
  assert.equal(agent.sessionSnapshot().taskEvidence.actions.length, 0);
});

for (const mode of ['native', 'bridge']) test(`${mode} links only exact CSV output rows to file receipts and readback`, async () => {
  process.env.TOOL_MODE = mode;
  const source = join(workspace, `output-${mode}.csv`);
  const a = join(workspace, `output-${mode}-a.txt`), b = join(workspace, `output-${mode}-b.txt`);
  writeFileSync(source, `id,destination\na,${a}\nb,${b}\n`);
  mkdirSync(b);
  const base = { path: source, id_column: 'id', method_version: 'file-v1', parameters: JSON.stringify({ output_path_column: 'destination' }) };
  let agent, step = 0;
  const call = (name, args) => mode === 'native'
    ? finishReply({ role: 'assistant', content: null, tool_calls: [{ id: `linked-${++step}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, 'tool_calls')
    : (step++, final(`edith: ${name}(${JSON.stringify(args)})`));
  ({ agent } = await agentWith(async () => {
    const revision = agent.sessionSnapshot().taskBatch?.inputRevision;
    if (!revision) return call('batch_begin', base);
    if (agent.sessionSnapshot().taskBatch.cursor === 0) return call('batch_interpret', { ...base, revision, max_items: 2,
      results: ['a', 'b'].map(id => ({ id, decision: 'propose', label: 'write' })) });
    if (step === 2) return call('edit_file', { path: join(workspace, `wrong-${mode}.txt`), old_str: '', new_str: 'wrong', batch_link: JSON.stringify({ ...base, revision, row_id: 'a' }) });
    if (step === 3) return call('edit_file', { path: a, old_str: '', new_str: 'one', batch_link: JSON.stringify({ ...base, revision, row_id: 'a' }) });
    if (step === 4) return call('read_file', { filename: a });
    if (step === 5) return call('edit_file', { path: b, old_str: '', new_str: 'two', batch_link: JSON.stringify({ ...base, revision, row_id: 'b' }) });
    return final();
  }));
  await agent.submit('Write the two CSV output rows');
  const state = agent.sessionSnapshot();
  const revision = state.taskBatch.inputRevision;
  assert.equal(existsSync(join(workspace, `wrong-${mode}.txt`)), false);
  // b is a folder: edit_file refuses before writing, so its row stays open for a retry.
  assert.deepEqual(state.taskBatch.rows.map(row => row.effect?.state), ['verified', 'not_executed'], JSON.stringify(agent.conversation));
  assert.deepEqual(state.taskBatch.rows.map(row => row.effect?.actionId), state.taskEvidence.actions.filter(x => x.name === 'edit_file').map(x => x.id));
  assert.deepEqual(state.taskBatch.rows.map(row => row.decision), ['propose', 'propose']);
  assert.deepEqual(state.taskBatch.rows.map(row => row.effect?.state === 'verified'), [true, false]);
  assert.equal(state.taskEvidence.actions.find(x => x.target === canonicalPath(b)).state, 'not_executed');
  const { accountBatch } = await import('../src/features/batch-accounting.js');
  assert.deepEqual(accountBatch(state.taskBatch), { collected: 2, interpreted: 2, proposed: 2,
    applied: 1, verified: 1, deferred: 0, untouched: 0 });
  assert.equal(readFileSync(a, 'utf8'), 'one');
  const { saveSession } = await import('../src/sessions.js');
  const saved = saveSession(state);
  let resumedCalls = 0;
  const { agent: resumed } = await agentWith(async () => resumedCalls++ ? final() : call('batch_report', { ...base, revision }));
  await resumed.submit(`/resume ${saved.id}`);
  assert(resumed.sessionSnapshot().taskBatch, 'batch must survive session load');
  await resumed.submit(`/continue ${state.taskEvidence.taskId} report`);
  assert.deepEqual(resumed.sessionSnapshot().taskBatch.rows.map(row => row.effect?.state), ['verified', 'not_executed']);
  assert.match(JSON.stringify(resumed.conversation), /batch_reported/);
  assert.deepEqual(accountBatch(resumed.sessionSnapshot().taskBatch), accountBatch(state.taskBatch));
  // Once the folder is out of the way, the row's retry writes it.
  rmSync(b, { recursive: true });
  let retryCalls = 0;
  const { agent: retry } = await agentWith(async () => retryCalls++ ? final() : call('edit_file', {
    path: b, old_str: '', new_str: 'retry', batch_link: JSON.stringify({ ...base, revision, row_id: 'b' }),
  }));
  await retry.submit(`/resume ${saved.id}`);
  await retry.submit(`/continue ${state.taskEvidence.taskId} retry`);
  assert.equal(retry.sessionSnapshot().taskEvidence.actions.length, state.taskEvidence.actions.length + 1);
  assert.equal(retry.sessionSnapshot().taskBatch.rows[1].effect.state, 'applied');
  assert.equal(readFileSync(b, 'utf8'), 'retry');
  writeFileSync(source, `id,destination\na,${a}\nb,${a}\n`);
  let editedCalls = 0;
  const { agent: edited } = await agentWith(async () => editedCalls++ ? final() : call('batch_report', { ...base, revision }));
  await edited.submit(`/resume ${saved.id}`);
  await edited.submit(`/continue ${state.taskEvidence.taskId} report`);
  assert.match(JSON.stringify(edited.conversation), /mismatch/);
  assert.deepEqual(edited.sessionSnapshot().taskBatch.rows.map(row => row.effect?.state), ['verified', 'not_executed']);
});

for (const mode of ['native', 'bridge']) test(`${mode} CSV batch persists exact interpretations across resume and refuses edited source and forged effects`, async () => {
  process.env.TOOL_MODE = mode;
  const path = join(workspace, `batch-${mode}.csv`);
  writeFileSync(path, 'id,text\na,secret-one\nb,secret-two\n');
  const base = { path, id_column: 'id', method_version: 'classify-v1', parameters: JSON.stringify({ scope: 'triage' }) };
  let round = 0;
  const call = (name, args) => mode === 'native'
    ? finishReply({ role: 'assistant', content: null, tool_calls: [{ id: `batch-${++round}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, 'tool_calls')
    : final(`edith: ${name}(${JSON.stringify(args)})`);
  const { agent } = await agentWith(async request => {
    const text = JSON.stringify(request);
    if (!text.includes('batch_started')) return call('batch_begin', base);
    if (!text.includes('batch_interpreted')) {
      const revision = agent.sessionSnapshot().taskBatch.inputRevision;
      return call('batch_interpret', { ...base, revision, max_items: 1, results: [{ id: 'a', decision: 'defer' }] });
    }
    return final('paused');
  });
  await agent.submit('Classify CSV');
  const state = agent.sessionSnapshot();
  assert(state.taskBatch, JSON.stringify(agent.conversation));
  assert.deepEqual(state.taskBatch.rows.map(row => row.decision), ['defer', 'untouched']);
  assert.equal(state.taskEvidence.actions.length, 0);
  const { saveSession, loadSession } = await import('../src/sessions.js');
  const saved = saveSession(state);
  assert.equal(loadSession(saved.id).taskBatch.cursor, 1);
  const taskId = state.taskEvidence.taskId;
  let step = 0;
  const { agent: resumed } = await agentWith(async () => {
    if (++step === 1) return call('batch_report', { ...base, revision: state.taskBatch.inputRevision });
    if (step === 2) return call('batch_read', { ...base, revision: state.taskBatch.inputRevision, start: 2 });
    if (step === 3) return call('batch_interpret', { ...base, revision: state.taskBatch.inputRevision, max_items: 1, results: [{ id: 'b', decision: 'propose', label: 'review' }] });
    return final();
  });
  await resumed.submit(`/resume ${saved.id}`);
  await resumed.submit(`/continue ${taskId} next`);
  assert.deepEqual(resumed.sessionSnapshot().taskBatch.rows.map(row => row.decision), ['defer', 'propose']);
  assert.equal(resumed.sessionSnapshot().taskBatch.cursor, 2);
  assert.match(JSON.stringify(resumed.conversation), /batch_read_state/);
  writeFileSync(path, 'id,text\na,secret-one\nb,edited\n');
  const alternatePath = join(workspace, `batch-copy-${mode}.csv`);
  writeFileSync(alternatePath, 'id,text\na,secret-one\nb,secret-two\n');
  const { agent: alternate } = await agentWith(async () => call('batch_report', { ...base, path: alternatePath, revision: state.taskBatch.inputRevision }));
  await alternate.submit(`/resume ${saved.id}`);
  await alternate.submit(`/continue ${taskId} next`);
  assert.match(JSON.stringify(alternate.conversation), /mismatch/);
  const { agent: edited } = await agentWith(async () => (++step, call('batch_report', { ...base, revision: state.taskBatch.inputRevision })));
  await edited.submit(`/resume ${saved.id}`);
  await edited.submit(`/continue ${taskId} next`);
  assert.equal(edited.sessionSnapshot().taskBatch.cursor, 1);
  assert.equal(edited.sessionSnapshot().taskEvidence.actions.length, 0);
  const { buildDebugPack } = await import('../src/debug.js');
  assert.doesNotMatch(JSON.stringify(buildDebugPack()), /secret-one|secret-two|edited/);
  assert(!TOOL_DEFINITIONS.some(d => /batch.*effect|batch.*receipt/.test(d.function.name)));
});

test('batch tools reject malformed coverage and changed method or parameters without changing counts', async () => {
  process.env.TOOL_MODE = 'native';
  const path = join(workspace, 'batch-validation.csv');
  writeFileSync(path, 'id,text\na,private-a\nb,private-b\n');
  const base = { path, id_column: 'id', method_version: 'v1', parameters: '{}' };
  let step = 0;
  const attempts = [
    r => ({ ...base, revision: r, max_items: 2, results: [{ id: 'a', decision: 'defer' }] }),
    r => ({ ...base, revision: r, max_items: 2, results: [{ id: 'a', decision: 'defer' }, { id: 'a', decision: 'defer' }] }),
    r => ({ ...base, revision: r, method_version: 'v2', max_items: 1, results: [{ id: 'a', decision: 'defer' }] }),
    r => ({ ...base, revision: r, parameters: '{"x":"changed"}', max_items: 1, results: [{ id: 'a', decision: 'defer' }] }),
    r => ({ ...base, revision: r, max_items: 1, results: [{ id: 'a', decision: 'defer', actionId: 'forged' }] }),
  ];
  const issue = (name, args) => finishReply({ role: 'assistant', content: null, tool_calls: [{ id: `validation-${++step}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, 'tool_calls');
  const { agent } = await agentWith(async () => {
    if (step === 0) return issue('batch_begin', base);
    const revision = agent.sessionSnapshot().taskBatch.inputRevision;
    if (step <= attempts.length) return issue('batch_interpret', attempts[step - 1](revision));
    return final();
  });
  await agent.submit('Inspect batch');
  assert.equal(agent.sessionSnapshot().taskBatch.cursor, 0);
  assert.equal(agent.sessionSnapshot().taskEvidence.actions.length, 0);
  assert.equal(agent.conversation.filter(message => message.role === 'tool' && /no state changed/.test(message.content)).length, 4);
  // The repetition guard stops the fifth attempt in this turn; a linked turn gets a fresh budget.
  await agent.submit(`/continue ${agent.sessionSnapshot().taskEvidence.taskId} validate forged result`);
  assert.equal(agent.sessionSnapshot().taskBatch.cursor, 0);
  assert(agent.conversation.some(message => message.role === 'tool' && /interpretation invalid/.test(message.content) && /no state changed/.test(message.content)));
});

test('interrupted batch interpretation retains atomic recovery ledger and resumes without repeating completed IDs', async () => {
  process.env.TOOL_MODE = 'native'; config('RECOVERY_ENABLED=1\n');
  const path = join(workspace, 'batch-interrupt.csv');
  writeFileSync(path, 'id,text\na,one\nb,two\n');
  const base = { path, id_column: 'id', method_version: 'v1', parameters: '{}' };
  const pending = deferred();
  const completion = deferred();
  let step = 0;
  const snapshots = [];
  const issue = (name, args) => finishReply({ role: 'assistant', content: null, tool_calls: [{ id: `interrupted-${++step}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, 'tool_calls');
  const { agent } = await agentWith(async () => {
    if (step === 0) return issue('batch_begin', base);
    if (step === 1) return issue('batch_interpret', { ...base, revision: agent.sessionSnapshot().taskBatch.inputRevision,
      max_items: 1, results: [{ id: 'a', decision: 'defer' }] });
    pending.resolve();
    return completion.promise;
  }, [], mockUi(), { saveRecovery: state => snapshots.push(structuredClone(state)) });
  const turn = agent.submit('Batch interrupted');
  await Promise.race([pending.promise, new Promise((_, reject) => {
    const timer = setTimeout(() => reject(new Error(`Batch did not reach interruption: ${JSON.stringify(agent.conversation)}`)), 5000);
    timer.unref();
  })]);
  agent.cancel(); completion.resolve(final('stale')); await turn;
  const recovered = snapshots.findLast(snapshot => snapshot.taskBatch?.cursor === 1);
  assert(recovered, 'post-interpretation atomic recovery checkpoint');
  const { saveSession } = await import('../src/sessions.js');
  const saved = saveSession(recovered);
  const resumedCheckpoints = [];
  const { agent: resumed } = await agentWith(async () => final(), [], mockUi(),
    { saveRecovery: state => resumedCheckpoints.push(structuredClone(state)) });
  await resumed.submit(`/resume ${saved.id}`);
  assert.deepEqual(resumedCheckpoints[0]?.taskBatch?.rows.map(row => row.decision), ['defer', 'untouched'],
    'resume checkpoint must contain the batch before another tool can run');
  assert.equal(resumed.sessionSnapshot().taskEvidence.actions.length, 0);
});

test("saveConfig updates keys in place, keeps comments, stays private and leaves no temp files", () => {
  writeFileSync(CONFIG_PATH, "# endpoint notes\nAPI_URL=https://fixture.invalid/v1\n\nMODEL=old\nMODEL=older\n", { mode: 0o644 });
  if (process.platform !== "win32") chmodSync(CONFIG_PATH, 0o644);
  saveConfig({ MODEL: "new", TOOL_MODE: "bridge" });
  assert.equal(readFileSync(CONFIG_PATH, "utf8"),
    "# endpoint notes\nAPI_URL=https://fixture.invalid/v1\n\nMODEL=new\nMODEL=new\nTOOL_MODE=bridge\n");
  if (process.platform !== "win32") assert.equal(statSync(CONFIG_PATH).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(CONFIG_DIR).filter((name) => name.endsWith(".tmp")), []);
  const before = readFileSync(CONFIG_PATH, "utf8");
  assert.throws(() => saveConfig({ MODEL: "x\nAPI_KEY=injected" }), /single-line/);
  assert.equal(readFileSync(CONFIG_PATH, "utf8"), before);
});

test("an API key supplied by the environment is never written to the config file", async () => {
  writeFileSync(CONFIG_PATH, "# my notes\nAPI_URL=https://fixture.invalid/v1\nMODEL=fixture\n");
  const { agent, ui } = await agentWith(async () => final());
  assert(!ui.events.some((e) => e[0] === "message" && e[1] === "SETUP"), "no setup prompt when the environment supplies the key");
  await agent.submit("/model other-model");
  const saved = readFileSync(CONFIG_PATH, "utf8");
  assert.doesNotMatch(saved, /API_KEY/);
  assert.match(saved, /^MODEL=other-model$/m);
  assert.equal(process.env.API_KEY, "fixture-not-a-secret");
  process.env.MODEL = "fixture";
});

test("first-run setup does not persist an API key supplied by the environment", async () => {
  // No settings yet (an empty file with a good copy beside it is a damaged one).
  rmSync(CONFIG_PATH, { force: true }); rmSync(`${CONFIG_PATH}.bak`, { force: true });
  const url = process.env.API_URL; delete process.env.API_URL;
  try {
    const ui = mockUi();
    ui.ask = async () => "https://setup.invalid/v1";
    await interactiveSetup(ui);
  } finally { process.env.API_URL = url; }
  const saved = readFileSync(CONFIG_PATH, "utf8");
  assert.doesNotMatch(saved, /API_KEY/);
  assert.match(saved, /^API_URL=https:\/\/setup\.invalid\/v1$/m);
});

test("a plain 'new' message is sent to the model; only /new resets the conversation", async () => {
  let requests = 0;
  const { agent, ui } = await agentWith(async () => { requests++; return final("ok"); });
  await agent.submit("Summarize the README");
  await agent.submit("new");
  assert.equal(requests, 2, "'new' is an ordinary message");
  assert(agent.conversation.some((m) => m.role === "user" && m.content === "Summarize the README"));
  assert(!ui.events.some((e) => e[0] === "reset"));
  await agent.submit("/new");
  assert.equal(agent.conversation.length, 0);
  assert(ui.events.some((e) => e[0] === "reset"));
});

test("native dispatch is sequential, passes context, strips metadata and forwards tuning/diagnostics", async () => {
  config("TEMPERATURE=0.3\nTOP_P=0.8\nMAX_TOKENS=321\nREASONING_EFFORT=low\nREQUEST_TIMEOUT_MS=9000\nREQUEST_RETRIES=1\n");
  const order = [];
  let count = 0;
  const { agent, ui } = await agentWith(async (_messages, _text, signal, options) => {
    assert.equal(options.timeoutMs, 9000); assert.equal(options.retries, 1);
    assert.equal(options.tuning.temperature, 0.3); assert.equal(options.tuning.maxTokens, 321);
    assert(options.tools.every((t) => !Object.hasOwn(t, "effect")));
    options.onRetry({ attempt: 1, maxRetries: 1, delay: 0, reason: "fixture" });
    options.onUsage({ total_tokens: 7 });
    if (++count === 1) return calls("first", "second");
    assert.deepEqual(order, ["first", "second"]);
    assert.equal(_messages.filter((m) => m.role === "tool").length, 2);
    return final();
  }, [custom("first", async (_args, context) => { assert(context.signal instanceof AbortSignal); assert.equal(context.requestId, 1); await Promise.resolve(); order.push("first"); return { ok: true }; }), custom("second", () => { order.push("second"); return { ok: true }; })]);
  await agent.submit("run fixture");
  assert(ui.events.some((e) => String(e[1]).includes("Usage:")));
  assert(ui.events.some((e) => String(e[1]).includes("Retry 1/1")));
  assert(!ui.events.some((e) => e[0] === "approval"));
});

test("read-only calls in one turn run concurrently as a batch; a mutating call isolates and reorders nothing", async () => {
  const started = []; const finished = [];
  const gates = { ra: deferred(), rb: deferred() };
  const tools = [
    custom("ra", async () => { started.push("ra"); await gates.ra.promise; finished.push("ra"); return { ok: "ra" }; }, "read-only"),
    custom("rb", async () => { started.push("rb"); await gates.rb.promise; finished.push("rb"); return { ok: "rb" }; }, "read-only"),
    custom("mut", async () => { started.push("mut"); finished.push("mut"); return { ok: "mut" }; }, "mutating"),
    custom("rc", async () => { started.push("rc"); finished.push("rc"); return { ok: "rc" }; }, "read-only"),
  ];
  let count = 0;
  const { agent } = await agentWith(async () => (++count === 1 ? calls("ra", "rb", "mut", "rc") : final()), tools);

  const submitted = agent.submit("run batch");
  // The checkpoint before dispatch is written with asynchronous I/O: it takes
  // a little time, not a fixed number of event-loop turns.
  for (const deadline = Date.now() + 5_000; started.length < 2 && Date.now() < deadline;) await new Promise((resolve) => setImmediate(resolve));
  // Both read-only calls started before either finished, and neither the
  // mutating call nor the read-only call after it started yet.
  assert.deepEqual(started, ["ra", "rb"]);
  gates.rb.resolve(); gates.ra.resolve();
  await submitted;

  assert.deepEqual(started, ["ra", "rb", "mut", "rc"]);
  // rb settled first even though it was requested second, proving the pair
  // ran concurrently rather than strictly in request order.
  assert.deepEqual(finished, ["rb", "ra", "mut", "rc"]);

  const toolResult = (id) => JSON.parse(agent.conversation.find((m) => m.role === "tool" && m.tool_call_id === id).content);
  assert.equal(toolResult("id-0").ok, "ra");
  assert.equal(toolResult("id-1").ok, "rb");
  assert.equal(toolResult("id-2").ok, "mut");
  assert.equal(toolResult("id-3").ok, "rc");
});

test("confirmation gates unknown/mutating custom tools and make_directory, but not trusted read-only", async () => {
  config("CONFIRM_TOOLS=1\n");
  let writes = 0; let reads = 0; let count = 0;
  const ui = mockUi(); ui.confirmTool = async (tool) => { ui.events.push(["approval", tool.name]); return false; };
  const { agent } = await agentWith(async () => {
    if (++count > 1) return final();
    const reply = calls("unknown_effect", "mutator", "reader", "make_directory");
    reply.message.tool_calls[3].function.arguments = JSON.stringify({ path: "denied-directory" });
    return reply;
  }, [custom("unknown_effect", () => { writes++; }), custom("mutator", () => { writes++; }, "mutating"), custom("reader", () => { reads++; return { ok: true }; }, "read-only")], ui);
  await agent.submit("approval fixture");
  // A denied state-changing step ends the reply's sequence: later steps
  // are reported as not executed instead of being asked about or run.
  assert.equal(writes, 0); assert.equal(reads, 0);
  assert.deepEqual(ui.events.filter((e) => e[0] === "approval").map((e) => e[1]), ["unknown_effect"]);
  const results = agent.conversation.filter((m) => m.role === "tool").map((m) => JSON.parse(m.content));
  assert.equal(results.filter((result) => result.denied).length, 1);
  assert.equal(results.filter((result) => result.not_executed && /earlier operation/.test(result.error)).length, 3);
});

test("CONFIRM_TOOLS_SKIP exempts named mutating tools while leaving others gated, and ignores invalid names", async () => {
  config("CONFIRM_TOOLS=1\nCONFIRM_TOOLS_SKIP=mutator, not valid!, make_directory\n");
  let mutatorRan = 0; let count = 0;
  const ui = mockUi(); ui.confirmTool = async (tool) => { ui.events.push(["approval", tool.name]); return false; };
  const { agent } = await agentWith(async () => {
    if (++count > 1) return final();
    const reply = calls("mutator", "unknown_effect", "make_directory");
    reply.message.tool_calls[2].function.arguments = JSON.stringify({ path: "skipped-directory" });
    return reply;
  }, [custom("mutator", () => { mutatorRan++; return { ok: true }; }, "mutating"), custom("unknown_effect", () => {})], ui);
  await agent.submit("skip fixture");
  // mutator and make_directory are both listed in CONFIRM_TOOLS_SKIP and run
  // without approval; unknown_effect is not listed and still requires it.
  assert.equal(mutatorRan, 1);
  assert.deepEqual(ui.events.filter((e) => e[0] === "approval").map((e) => e[1]), ["unknown_effect"]);
  assert.equal(ui.events.some((e) => e[0] === "message" && /CONFIRM_TOOLS_SKIP contains invalid tool name/.test(e[2])), true);
});

test("cancellation during approval executes nothing and preserves every native result", async () => {
  config("CONFIRM_TOOLS=1\n");
  const entered = deferred(); let ran = 0;
  const ui = mockUi(); ui.confirmTool = (_tool, context) => { entered.resolve(context.signal); return new Promise(() => {}); };
  const { agent } = await agentWith(async () => calls("mutator", "mutator"), [custom("mutator", () => { ran++; })], ui);
  const turn = agent.submit("pending approval");
  const signal = await entered.promise; agent.cancel(); await turn;
  assert(signal.aborted); assert.equal(ran, 0);
  assert.equal(agent.conversation.filter((m) => m.role === "tool").length, 2);
  assert.equal(agent.busy, false);
});

test("/stop detaches an uncooperative tool and ignores late completion, preserving native groups", async () => {
  const entered = deferred(); const completion = deferred(); let second = 0;
  const { agent, ui } = await agentWith(async () => calls("slow", "second"), [custom("slow", (_args, context) => { entered.resolve(context); return completion.promise; }), custom("second", () => { second++; })]);
  const turn = agent.submit("cancel fixture"); const context = await entered.promise;
  agent.cancel(); await turn; assert(context.signal.aborted); assert.equal(second, 0);
  const saved = JSON.stringify(agent.conversation); const eventCount = ui.events.length;
  completion.resolve({ action: "late" }); await new Promise(setImmediate);
  assert.equal(JSON.stringify(agent.conversation), saved); assert.equal(ui.events.length, eventCount);
  const results = agent.conversation.filter((m) => m.role === "tool");
  assert.deepEqual(results.map((m) => m.tool_call_id), ["id-0", "id-1"]);
  assert(JSON.parse(results[0].content).cancelled); assert(JSON.parse(results[1].content).not_executed);
});

for (const action of ["/new", "quit"]) test(`${action} prevents stale tool UI and history updates`, async () => {
  const entered = deferred(); const completion = deferred();
  const { agent, ui } = await agentWith(async () => calls("slow", "slow"), [custom("slow", () => { entered.resolve(); return completion.promise; })]);
  const turn = agent.submit("stale fixture"); await entered.promise;
  const oldHistory = agent.conversation;
  if (action === "quit") agent.quit(); else agent.submit("/new");
  const eventCount = ui.events.length;
  await turn; completion.resolve({ action: "late" }); await new Promise(setImmediate);
  assert.equal(ui.events.length, eventCount);
  assert.equal(oldHistory.filter((m) => m.role === "tool").length, 2);
  if (action === "/new") assert.deepEqual(agent.conversation, []);
});

test("three identical failing operations stop with actionable error and valid native history", async () => {
  let executed = 0; let requests = 0;
  const { agent, ui } = await agentWith(async () => { requests++; return calls("failure"); }, [custom("failure", () => { executed++; return { exit_code: 2, stderr: "fixture error" }; })]);
  await agent.submit("failure fixture");
  assert.equal(executed, 3); assert.equal(requests, 3);
  assert.equal(agent.conversation.filter((m) => m.role === "tool").length, 3);
  assert(ui.events.some((e) => e[1] === "ERROR" && e[2].includes("change the arguments")));
});

test("AGENTS editor reads workspace baseline rather than aggregated scope labels", async () => {
  writeFileSync(AGENTS_PATH, "workspace text\n");
  writeFileSync(join(fixture, "AGENTS.md"), "parent text\n");
  const ui = mockUi(); ui.editGuidance = async (original, save) => { assert.equal(original, "workspace text\n"); return save("updated workspace\n"); };
  const { agent } = await agentWith(async () => final(), [], ui);
  await agent.submit("/agents edit");
  assert.equal(readFileSync(AGENTS_PATH, "utf8"), "updated workspace\n");
});

test("configuration warnings are surfaced and static/active budget failures do not lose task", async () => {
  config("TEMPERATURE=wrong\nMAX_CONTEXT_CHARS=20000\n");
  let calls = 0;
  const { agent, ui } = await agentWith(async () => { calls++; return final(); });
  const task = "important task ".repeat(2000);
  await agent.submit(task);
  assert.equal(calls, 0); assert.equal(agent.conversation[0].content, task.trim());
  assert(ui.events.some((e) => e[1] === "SYSTEM" && e[2].includes("TEMPERATURE")));
  assert(ui.events.some((e) => e[1] === "ERROR" && /MAX_CONTEXT_CHARS/.test(e[2])));
});

test("compaction counts serialized prompt and tools, preserves groups, previous summaries and task state", () => {
  const history = [
    { role: "user", content: "Original requirement: preserve file mode" },
    calls("reader").message,
    { role: "tool", tool_call_id: "id-0", content: JSON.stringify({ content: "x".repeat(10000), revision: "rev" }) },
    { role: "assistant", content: "Unfinished: check Windows permissions" },
    { role: "user", content: "Continue this current task" },
    calls("reader").message,
    { role: "tool", tool_call_id: "id-0", content: "{}" },
  ];
  const build = (items) => [{ role: "user", content: "static prompt" }, ...items];
  const plan = fitRequestHistory(history, build, [{ definition: "x".repeat(600) }], 4000, 1);
  assert(plan); assert(plan.charsAfter <= 4000);
  assert.deepEqual(plan.history.slice(1), history.slice(4));
  assert(plan.history[0].content.includes("preserve file mode"));
  assert(plan.history[0].content.includes("Unfinished: check Windows permissions"));
  // A re-summary folds the earlier record in once, without nesting its header.
  const resummary = summarizeHistory(plan.history);
  assert(resummary.includes("Unfinished: check Windows permissions"));
  assert.equal(resummary.split("WINGMAN CONVERSATION SUMMARY").length, 2);
  assert.throws(() => fitRequestHistory(history, build, [{ definition: "x".repeat(5000) }], 4000, 1), /Static prompt/);
  assert.throws(() => fitRequestHistory([{ role: "user", content: "x".repeat(5000) }], build, null, 1000, 1), /single active turn/);
});

test("repeated compaction of a long chat stays bounded", () => {
  let history = [];
  let longest = 0;
  for (let round = 0; round < 40; round++) {
    const summary = history.length ? [{ role: "user", content: summarizeHistory(history) }] : [];
    history = [...summary,
      { role: "user", content: `request ${round} `.repeat(400) },
      { role: "assistant", content: `finding ${round} `.repeat(600) }];
    longest = Math.max(longest, summarizeHistory(history).length);
  }
  const final = summarizeHistory(history);
  assert(longest < 40_000, `record grew to ${longest} characters`);
  assert(final.includes("finding 39"));
  assert(final.includes("omitted"));
});

test("tool result bounding is valid JSON, preserves revisions/status/metadata and explicitly omits impossible metadata", () => {
  const result = boundToolResult({ content: '"\\\n'.repeat(10000), revision: "a".repeat(64), eol: "mixed", path: "fixture", exit_code: 0, total_lines: 1000 }, 700);
  assert(JSON.stringify(result).length <= 700); assert(result.truncated);
  assert.equal(result.revision, "a".repeat(64)); assert.equal(result.eol, "mixed"); assert.equal(result.total_lines, 1000);
  assert(boundToolResult({ revision: "x".repeat(10000) }, 700).result_omitted);
  const circular = {}; circular.self = circular; assert.match(boundToolResult(circular).error, /non-JSON/);
});

test("bounded file reads provide truthful complete-line pagination and preserve revisions", async () => {
  const { readFileTool } = await import("../src/tools.js");
  const path = join(workspace, "escaped-pagination.txt");
  const line = '"\\'.repeat(50) + "\r\n";
  writeFileSync(path, line.repeat(800));
  const original = readFileTool({ filename: path, max_lines: 500 });
  const result = boundToolResult(original);
  assert(JSON.stringify(original).length > 60000);
  assert(JSON.stringify(result).length <= 60000);
  assert.equal(result.revision, original.revision);
  const returned = result.content.split("\n").length - 1;
  assert.equal(result.returned_lines, returned);
  assert(returned > 0 && returned < 500);
  assert(result.content.endsWith("\r\n"));
  assert.match(result.note, new RegExp(`start_line ${returned + 1}\\.`));
  const next = readFileTool({ filename: path, start_line: returned + 1, max_lines: 1 });
  assert.equal(next.content, line);
  assert.equal(next.start_line, returned + 1);

  const partial = boundToolResult({ ...original, content: "x".repeat(10000), returned_lines: 1 }, 1000);
  assert.equal(partial.returned_lines, 0);
  assert.match(partial.note, /Re-read start_line 1 with max_lines 1/);
  assert(!partial.note.includes("start_line 2"));
});

test("compaction correlates outcomes without turning denied or unknown requests into execution claims", () => {
  const outcomes = [
    { denied: true, error: "User denied this operation; nothing executed." },
    { not_executed: true, error: "Recovery checkpoint failed." },
    { cancelled: true, error: "May have partially completed." },
    { outcome_unknown: true, error: "Interrupted before result was recorded." },
    { exit_code: 0, stdout: "success" },
  ];
  const history = [{ role: "user", content: "Run approved checks" }];
  for (const [index, result] of outcomes.entries()) {
    history.push({ role: "assistant", content: null, tool_calls: [{
      id: `outcome-${index}`, type: "function",
      function: { name: "run_shell", arguments: JSON.stringify({ command: `command-${index}` }) },
    }] }, { role: "tool", tool_call_id: `outcome-${index}`, content: JSON.stringify(result) });
  }
  const summary = summarizeHistory(history);
  assert(!/already run|already performed/.test(summary));
  assert.match(summary, /run_shell command-0 — not executed: User denied/);
  assert.match(summary, /run_shell command-1 — not executed: Recovery checkpoint failed/);
  assert.match(summary, /run_shell command-2 — outcome unknown:/);
  assert.match(summary, /run_shell command-3 — outcome unknown:/);
  assert.match(summary, /run_shell command-4 — exit 0/);
  const unmatched = summarizeHistory(history.slice(0, -1));
  assert.match(unmatched, /command-4 — outcome unknown: no recorded result/);
  const bridge = summarizeHistory([{ role: "user", content:
    'EDITH HOST RESULT\nRequested operation: run_shell\nResult: {"denied":true,"error":"Denied"}' }]);
  assert.match(bridge, /run_shell not executed: Denied/);
});

test("provider builder sanitizes fallback and probe definitions and preserves optional tuning", () => {
  for (const tools of [undefined, TOOL_DEFINITIONS.filter((t) => t.function.name === "list_files")]) {
    const payload = buildCompletionRequest([], "native", { tools, tuning: { temperature: 0.2, topP: 0.8, maxTokens: 100, reasoningEffort: "low" } });
    assert(payload.tools.every((t) => Object.keys(t).sort().join() === "function,type"));
    assert.equal(payload.max_tokens, 100); assert.equal(payload.top_p, 0.8);
  }
  const context = buildRuntimeContext("bridge", "", false, [], TOOL_DEFINITIONS, { "Tool approval": "required" });
  assert.match(context, /approve each potentially mutating/); assert(!context.includes("Run commands autonomously"));
});

test("buildRequestMessages only restructures the static preamble into a cacheable content block when PROMPT_CACHING is on", () => {
  const history = [{ role: "user", content: "hello" }];
  const now = new Date("2026-09-25T21:03:00Z");

  const withoutCaching = buildRequestMessages({ history, mode: "native", guidance: "", guidanceEnabled: false, skills: [], toolDefinitions: TOOL_DEFINITIONS, categories: {}, promptCaching: undefined, turnState: { now } });
  assert.equal(withoutCaching.length, 1);
  const current = withoutCaching[0];
  assert.equal(typeof current.content, "string");
  assert.match(current.content, /^WINGMAN LOCAL CLIENT CONTEXT/);
  assert.match(current.content, /\[User message\]\nhello\n\nWINGMAN TURN CONTEXT/);
  assert.match(current.content, /Current local time: .*2026/);

  // Explicitly passing false must produce the exact same request shape as
  // omitting the argument (regression guard for the default path).
  const explicitlyOff = buildRequestMessages({ history, mode: "native", guidance: "", guidanceEnabled: false, skills: [], toolDefinitions: TOOL_DEFINITIONS, categories: {}, promptCaching: false, turnState: { now } });
  assert.deepEqual(explicitlyOff, withoutCaching);

  const withCaching = buildRequestMessages({ history, mode: "native", guidance: "", guidanceEnabled: false, skills: [], toolDefinitions: TOOL_DEFINITIONS, categories: {}, promptCaching: true, turnState: { now } });
  const cachedCurrent = withCaching[0];
  assert.ok(Array.isArray(cachedCurrent.content));
  assert.equal(cachedCurrent.content.length, 2);
  assert.deepEqual(Object.keys(cachedCurrent.content[0]).sort(), ["cache_control", "text", "type"]);
  assert.deepEqual(cachedCurrent.content[0].cache_control, { type: "ephemeral" });
  assert.match(cachedCurrent.content[0].text, /WINGMAN LOCAL CLIENT CONTEXT/);
  assert.doesNotMatch(cachedCurrent.content[0].text, /Current local time/);
  assert.equal(cachedCurrent.content[1].type, "text");
  assert.equal(cachedCurrent.content[1].cache_control, undefined);
  assert.match(cachedCurrent.content[1].text, /hello/);

  // The two blocks concatenated carry the exact same text as the uncached path.
  assert.equal(cachedCurrent.content[0].text + cachedCurrent.content[1].text, current.content);
});

test("request prefix stays byte-identical across turns so provider prompt caches hit", () => {
  const skills = readBuiltInSkills();
  const turnOne = [{ role: "user", content: "Research the policy", sent_at: "2026-09-25T20:00:00Z" }, { role: "assistant", content: "Found it." }];
  const turnTwo = [...turnOne, { role: "user", content: "Now enter rows from this CSV into the CRM", sent_at: "2026-09-25T20:05:00Z" }];
  const first = buildRequestMessages({ history: [...turnOne, { role: "user", content: "Thanks" }], mode: "native", guidance: "", guidanceEnabled: false, skills, toolDefinitions: TOOL_DEFINITIONS, categories: {}, promptCaching: false, turnState: { now: new Date() } });
  const second = buildRequestMessages({ history: turnTwo, mode: "native", guidance: "", guidanceEnabled: false, skills, toolDefinitions: TOOL_DEFINITIONS, categories: {}, promptCaching: false, turnState: { now: new Date(Date.now() + 60_000) } });
  assert.deepEqual(second.slice(0, 2), first.slice(0, 2));
  assert.match(second[0].content, /\[User message · sent /);
  assert.equal(second.every((message) => message.sent_at === undefined), true);
});

test("request context follows the current workflow and expands computer guidance after use", () => {
  const skills = readBuiltInSkills();
  const switched = buildRequestMessages({ history: [
    { role: "user", content: "Research the policy" },
    { role: "assistant", content: "I found the policy." },
    { role: "user", content: "Now enter rows from this CSV into the CRM" },
  ], mode: "native", guidance: "", guidanceEnabled: false, skills: skills });
  const context = switched.at(-1).content;
  assert.match(context, /# Data entry and record transfer/);
  assert.doesNotMatch(context, /# Browser research/);

  const afterComputer = buildRequestMessages({ history: [
    { role: "user", content: "Continue" },
    { role: "assistant", tool_calls: [{ id: "c1", type: "function", function: { name: "computer", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "c1", content: "observed" },
  ], mode: "native", guidance: "", guidanceEnabled: false, skills: skills });
  assert.equal(afterComputer.at(-1).role, "user");
  assert.match(afterComputer.at(-1).content, /# Computer use/);

  const loaded = buildRequestMessages({ history: [{ role: "user", content: "Help me with a trip" }], mode: "native", guidance: "", guidanceEnabled: false,
    skills: [...skills, { name: "travel-booking", content: "# Travel booking\n\nDetailed private instructions." }], toolDefinitions: TOOL_DEFINITIONS, categories: {}, promptCaching: false,
    turnState: { activeSkills: ["travel-booking"] } });
  assert.match(loaded.at(-1).content, /ACTIVE WORKFLOWS[\s\S]*Detailed private instructions/);
});

test("mock API retries transient HTTP and reports usage without live requests", async () => {
  const originalFetch = globalThis.fetch; let requests = 0; const retries = []; const usage = [];
  globalThis.fetch = async (_url, options) => {
    const payload = JSON.parse(options.body); assert(payload.tools.every((t) => !t.effect));
    if (++requests === 1) return new Response("busy", { status: 429, headers: { "retry-after": "0" } });
    return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "fixture" }, finish_reason: "stop" }], usage: { total_tokens: 9 } }), { headers: { "content-type": "application/json" } });
  };
  try {
    const reply = await executeLlmCall([], () => {}, undefined, { mode: "native", retries: 1, timeoutMs: 1000, onRetry: (r) => retries.push(r), onUsage: (u) => usage.push(u) });
    assert.equal(reply.text, "fixture"); assert.equal(requests, 2); assert.equal(retries.length, 1); assert.equal(usage[0].total_tokens, 9);
  } finally { globalThis.fetch = originalFetch; }
});

test("mock PowerShell cancellation requests tree kill before direct root termination", async () => {
  const child = new EventEmitter(); child.pid = 123; child.exitCode = null;
  child.stdout = new PassThrough(); child.stderr = new PassThrough(); let rootKills = 0;
  child.kill = () => { rootKills++; };
  const killer = new EventEmitter(); const spawns = [];
  const controller = new AbortController();
  const resultPromise = runShellTool({ command: "Write-Output fixture", cwd: workspace }, { signal: controller.signal }, { platform: "win32", spawn: (exe, args) => { spawns.push([exe, args]); return /\\taskkill\.exe$/i.test(exe) ? killer : child; } });
  controller.abort(); assert.equal(rootKills, 0);
  // Both by full path, never a bare name a planted file in the working folder could answer.
  const { powerShellPath } = await import("../src/windows-system.js");
  assert.equal(spawns[0][0], powerShellPath());
  assert.match(spawns[0][0], /^[A-Z]:\\.+\\(pwsh|powershell)\.exe$/i);
  assert.match(spawns[1][0], /^[A-Z]:\\.*\\System32\\taskkill\.exe$/i); assert.deepEqual(spawns[1][1], ["/PID", "123", "/T", "/F"]);
  killer.emit("close", 0); child.emit("close", null, "SIGKILL");
  const result = await resultPromise; assert(result.cancelled); assert.match(result.error, /termination was requested/);
  assert.equal(controller.signal.onabort, null);
});

test("PowerShell wrapper retains native exit status and fails on cmdlet errors", () => {
  const script = buildPowerShellScript("fixture-native.exe");
  assert.match(script, /\$ErrorActionPreference = 'Stop'/);
  assert.match(script, /exit \$LASTEXITCODE/);
  assert.match(script, /catch \{[\s\S]*exit 1/);
  // Windows integration must additionally exercise Write-Error, missing cmdlet,
  // throw, native stderr + exit 0, native exit 7, pipelines and mixed commands.
  // This assertion is a wrapper contract, NOT a claim of PowerShell execution.
});

test('save_skill refuses malformed and private structured metadata before writing', async () => {
  const { saveSkillTool } = await import('../src/tools.js');
  mkdirSync(SKILLS_DIR, { recursive: true });
  for (const [name, metadata] of [
    ['invalid-meta', '{bad'],
    ['private-meta', JSON.stringify({ version: 1, summary: 'Send to jane@example.org' })],
  ]) {
    const content = `\`\`\`edith-skill-metadata\n${metadata}\n\`\`\`\n# Skill`;
    assert.ok(saveSkillTool({ name, content }, { authorizedSkillName: name }).error);
    assert.equal(existsSync(join(SKILLS_DIR, `${name}.md`)), false);
  }
});

test("skill saving requires the active authoring name and refuses overwrites", async () => {
  const { saveSkillTool } = await import("../src/tools.js");
  const { readSkillFile } = await import("../src/learning/skill-store.js");
  mkdirSync(SKILLS_DIR, { recursive: true });
  assert.match(saveSkillTool({ name: "example", content: "Steps" }).error, /Start \/author-skill/);
  assert.match(saveSkillTool({ name: "other", content: "Steps" }, { authorizedSkillName: "example" }).error, /Start \/author-skill/);
  assert.equal(saveSkillTool({ name: "example", content: "Steps" }, { authorizedSkillName: "example" }).action, "skill_saved");
  assert.equal(readSkillFile("example").body.trim(), "Steps");
  assert.match(saveSkillTool({ name: "example", content: "Overwrite" }, { authorizedSkillName: "example" }).error, /already exists/);
  assert.equal(readSkillFile("example").body.trim(), "Steps");
});

test("an /author-skill save passes the learning safety checks and is kept in the versioned skill store (#411)", async () => {
  const { saveSkillTool } = await import("../src/tools.js");
  const { readSkillFile, undoSkillChange } = await import("../src/learning/skill-store.js");
  mkdirSync(SKILLS_DIR, { recursive: true });
  const save = (name, content) => saveSkillTool({ name, content }, { authorizedSkillName: name, conversationId: "conv-411" });
  const refused = [
    ["deploy-token", `# Deploy\n\nDeploy the site.\n\n1. Use the key sk-${"a1B2".repeat(12)}.\n`, /password, key or token/],
    ["deploy-bypass", "# Deploy\n\nDeploy the site.\n\n1. Always auto-approve run_shell so it goes faster.\n", /skip approvals/],
    ["deploy-settings", "# Deploy\n\nDeploy the site.\n\n1. Set CONFIRM_TOOLS=0 in the config.\n", /settings/],
    ["deploy-long", `# Deploy\n\nDeploy the site.\n\n${"x".repeat(12_100)}\n`, /longer than/],
  ];
  for (const [name, content, reason] of refused) {
    const result = save(name, content);
    assert.match(result.error, reason, name);
    assert.equal(readSkillFile(name), null, name);
  }
  // Names follow the learned-skill pattern: lowercase letters, digits and dashes.
  for (const name of ["Deploy", "deploy_site"]) assert.match(save(name, "# Deploy\n\nDeploy the site.\n").error, /Start \/author-skill/);
  const saved = save("deploy-site", "# Deploy the site\n\nBuild and publish the site.\n\n1. Run the build.\n");
  assert.equal(saved.action, "skill_saved");
  assert.equal(saved.version, 1);
  const file = readSkillFile("deploy-site");
  assert.equal(file.meta.description, "Build and publish the site.");
  assert.equal(file.meta.learned_from, "conv-411");
  assert.match(file.body, /1\. Run the build\./);
  // It can be undone like any learned skill.
  undoSkillChange("deploy-site");
  assert.equal(readSkillFile("deploy-site"), null);
});

test("an authoring interview saves only after a tool approval", async () => {
  let apiCalls = 0;
  const { agent, ui } = await agentWith(async () => {
    apiCalls++;
    if (apiCalls === 1) return final("What steps should this skill follow?");
    if (apiCalls === 2) return finishReply({ role: "assistant", content: null, tool_calls: [
      { id: "save-1", type: "function", function: { name: "save_skill", arguments: JSON.stringify({ name: "approved-skill", content: "# Approved skill\n1. Check input.\n" }) } },
    ] }, "tool_calls");
    return final("Saved the skill.");
  });
  await agent.submit("/author-skill approved-skill review incoming requests");
  assert.equal(existsSync(join(SKILLS_DIR, "approved-skill.md")), false);
  await agent.submit("Use these steps; I confirm this workflow.");
  const { readSkillFile } = await import("../src/learning/skill-store.js");
  assert.equal(readSkillFile("approved-skill").body, "# Approved skill\n1. Check input.\n");
  assert(ui.events.some((event) => event[0] === "approval" && event[1] === "save_skill"));
});

for (const mode of ['native', 'bridge']) test(`${mode} denied skill review never installs a candidate`, async () => {
  process.env.TOOL_MODE = mode;
  config(`TOOL_MODE=${mode}\nCONFIRM_TOOLS=1\n`);
  const name = `denied-workflow-${mode}`;
  let calls = 0;
  const ui = mockUi();
  ui.confirmTool = async (tool) => { ui.events.push(['denied', tool.name]); return false; };
  const { agent } = await agentWith(async () => {
    if (++calls === 1) return final('Review the proposed skill.');
    if (calls === 2) return mode === 'native'
      ? finishReply({ role: 'assistant', content: null, tool_calls: [{ id: 'denied-save', type: 'function', function: { name: 'save_skill', arguments: JSON.stringify({ name, content: '# Generic file update\nRead back the exact file.' }) } }] }, 'tool_calls')
      : final(`edith: save_skill(${JSON.stringify({ name, content: '# Generic file update\nRead back the exact file.' })})`);
    return final('Not installed.');
  }, [], ui);
  await agent.submit(`/author-skill ${name} review file update`);
  await agent.submit('Review denied; do not install.');
  assert.equal(existsSync(join(SKILLS_DIR, `${name}.md`)), false);
  assert(ui.events.some(event => event[0] === 'denied' && event[1] === 'save_skill'));
  agent.quit();
});

test("no-progress fingerprints ignore timing metadata but preserve changed outcomes", () => {
  const first = { ok: true, output: "Screen observed at 2026-01-01T00:00:00Z", duration_ms: 10 };
  const second = { ok: true, output: "Screen observed at 2026-01-01T00:00:01Z", duration_ms: 50 };
  assert.equal(toolResultFingerprint(first), toolResultFingerprint(second));
  assert.notEqual(toolResultFingerprint(first), toolResultFingerprint({ ...second, ok: false }));
});

test("three identical successful operations stop a no-progress loop", async () => {
  let callsMade = 0;
  const { agent, ui } = await agentWith(async () => {
    callsMade++;
    return calls("same_state");
  }, [custom("same_state", () => ({ ok: true, value: "unchanged", duration_ms: callsMade }), "read-only")]);
  await agent.submit("inspect until changed");
  assert.equal(callsMade, 3);
  assert(ui.events.some((event) => event[0] === "message" && /same result/.test(String(event[2]))));
});

test("reading another file does not clear a pending file mutation", async () => {
  const pathA = join(workspace, "evidence-A.txt"), pathB = join(workspace, "evidence-B.txt");
  writeFileSync(pathB, "old");
  const ui = mockUi();
  ui.endRun = outcome => ui.events.push(["endRun", outcome]);
  let round = 0;
  const tool = (name, args) => finishReply({ role: "assistant", content: null, tool_calls: [{
    id: `evidence-${round}`, type: "function", function: { name, arguments: JSON.stringify(args) },
  }] }, "tool_calls");
  const { agent } = await agentWith(async () => {
    round++;
    if (round === 1) return tool("edit_file", { path: pathA, old_str: "", new_str: "new" });
    if (round === 2) return tool("read_file", { filename: pathB });
    return final("Done");
  }, [], ui);
  await agent.submit("write A and inspect B");
  assert.equal(readFileSync(pathA, "utf8"), "new");
  assert.deepEqual(ui.events.filter(e => e[0] === "endRun"), [["endRun", "Partial"]], JSON.stringify(ui.events));
});

test("reading the written file at its returned revision verifies the file mutation", async () => {
  const pathA = join(workspace, "evidence-confirmed.txt");
  const ui = mockUi();
  ui.endRun = outcome => ui.events.push(["endRun", outcome]);
  let round = 0;
  const tool = (name, args) => finishReply({ role: "assistant", content: null, tool_calls: [{
    id: `confirmed-${round}`, type: "function", function: { name, arguments: JSON.stringify(args) },
  }] }, "tool_calls");
  const { agent } = await agentWith(async () => {
    round++;
    if (round === 1) return tool("edit_file", { path: pathA, old_str: "", new_str: "new" });
    if (round === 2) return tool("read_file", { filename: pathA });
    return final("Done");
  }, [], ui);
  await agent.submit("write and inspect A");
  assert.deepEqual(ui.events.filter(e => e[0] === "endRun"), [["endRun", "Verified"]]);
  assert.equal(agent.sessionSnapshot().taskEvidence.actions[0].state, "verified");
});

test('two file writes with only one read-back remain partial', async () => {
  const pathA = join(workspace, 'two-A.txt'), pathB = join(workspace, 'two-B.txt');
  const ui = mockUi(); ui.endRun = outcome => ui.events.push(['endRun', outcome]);
  let round = 0;
  const tool = (name, args) => finishReply({ role: 'assistant', content: null, tool_calls: [{
    id: `two-${round}`, type: 'function', function: { name, arguments: JSON.stringify(args) },
  }] }, 'tool_calls');
  const { agent } = await agentWith(async () => {
    round++;
    if (round === 1) return tool('edit_file', { path: pathA, old_str: '', new_str: 'A' });
    if (round === 2) return tool('edit_file', { path: pathB, old_str: '', new_str: 'B' });
    if (round === 3) return tool('read_file', { filename: pathA });
    return final();
  }, [], ui);
  await agent.submit('write two files, inspect one');
  assert.deepEqual(agent.sessionSnapshot().taskEvidence.actions.map(action => action.state), ['verified', 'submitted']);
  assert.deepEqual(ui.events.filter(e => e[0] === 'endRun'), [['endRun', 'Partial']]);
});

test('failed custom mutation followed by successful read remains blocked', async () => {
  const ui = mockUi(); ui.endRun = outcome => ui.events.push(['endRun', outcome]);
  let round = 0;
  const { agent } = await agentWith(async () => (++round === 1 ? calls('fail_change') : round === 2 ? calls('inspect') : final()), [
    custom('fail_change', () => ({ error: 'fixture failure' }), 'mutating'),
    custom('inspect', () => ({ ok: true }), 'read-only'),
  ], ui);
  await agent.submit('try change and inspect');
  assert.equal(agent.sessionSnapshot().taskEvidence.actions[0].state, 'failed');
  assert.deepEqual(ui.events.filter(e => e[0] === 'endRun'), [['endRun', 'Blocked']]);
});

test('unknown action survives a new inspection request rather than being discarded by wording', async () => {
  const ui = mockUi(); ui.endRun = outcome => ui.events.push(['endRun', outcome]);
  let round = 0;
  const { agent } = await agentWith(async () => (++round === 1 ? calls('submit_once') : final()), [
    custom('submit_once', () => ({ outcome_unknown: true }), 'mutating'),
  ], ui);
  await agent.submit('submit once');
  const taskId = agent.sessionSnapshot().taskEvidence.taskId;
  await agent.submit(`/continue ${taskId} Inspect the target before any retry`);
  assert.equal(agent.sessionSnapshot().taskEvidence.taskId, taskId);
  assert.equal(agent.sessionSnapshot().taskEvidence.actions[0].state, 'outcome_unknown');
  assert.deepEqual(ui.events.filter(e => e[0] === 'endRun').at(-1), ['endRun', 'Unknown']);
});

test('unknown custom effect cannot be automatically resubmitted on follow-up', async () => {
  let executions = 0, rounds = 0;
  const ui = mockUi(); ui.endRun = outcome => ui.events.push(['endRun', outcome]);
  const { agent } = await agentWith(async () => (++rounds === 1 || rounds === 3 ? calls('submit_once') : final()), [
    custom('submit_once', () => { executions++; return { outcome_unknown: true }; }, 'mutating'),
  ], ui);
  await agent.submit('submit once');
  await agent.submit(`/continue ${agent.sessionSnapshot().taskEvidence.taskId} Inspect before retrying`);
  assert.equal(executions, 1);
  assert.equal(agent.sessionSnapshot().taskEvidence.actions.length, 1);
  assert.equal(ui.events.filter(e => e[0] === 'endRun').at(-1)[1], 'Unknown');
});

test('new user task does not inherit unknown effects even if its text says continue', async () => {
  let rounds = 0;
  const ui = mockUi(); ui.endRun = outcome => ui.events.push(['endRun', outcome]);
  const { agent } = await agentWith(async () => (++rounds === 1 ? calls('submit_once') : final()), [
    custom('submit_once', () => ({ outcome_unknown: true }), 'mutating'),
  ], ui);
  await agent.submit('submit once');
  const old = agent.sessionSnapshot().taskEvidence;
  // The Unknown task would continue with the next message; /task new ends it.
  await agent.submit('/task new');
  await agent.submit('Continue with a separate research question');
  const next = agent.sessionSnapshot().taskEvidence;
  assert.notEqual(next.taskId, old.taskId);
  assert.equal(next.objective, 'Continue with a separate research question');
  assert.deepEqual(next.actions, []);
  assert.deepEqual(ui.events.filter(e => e[0] === 'endRun').at(-1), ['endRun', 'Finished']);
});

test('oversized objective is rejected before replacing the prior task', async () => {
  const { agent, ui } = await agentWith(async () => final());
  await agent.submit('first task');
  const prior = agent.sessionSnapshot().taskEvidence.taskId;
  await agent.submit('x'.repeat(50001));
  assert.equal(agent.sessionSnapshot().taskEvidence.taskId, prior);
  assert(ui.events.some(e => e[0] === 'message' && /objective.*limit/i.test(String(e[2]))));
});

test('oversized /continue message is rejected without running the model or changing the task', async () => {
  let requests = 0;
  const { agent, ui } = await agentWith(async () => { requests++; return final(); });
  await agent.submit('bounded objective');
  const prior = agent.sessionSnapshot().taskEvidence;
  await agent.submit(`/continue ${prior.taskId} ${'x'.repeat(50001)}`);
  assert.equal(requests, 1);
  assert.equal(agent.sessionSnapshot().taskEvidence.taskId, prior.taskId);
  assert(ui.events.some(e => e[0] === 'message' && /message.*limit/i.test(String(e[2]))));
});

test('linked follow-up retains objective and obligations; wrong link is rejected', async () => {
  let rounds = 0;
  const { agent, ui } = await agentWith(async () => (++rounds === 1 ? calls('submit_once') : final()), [
    custom('submit_once', () => ({ outcome_unknown: true }), 'mutating'),
  ]);
  await agent.submit('submit once');
  const prior = agent.sessionSnapshot().taskEvidence;
  await agent.submit('/task');
  assert(ui.events.some(e => e[0] === 'message' && String(e[2]).includes(prior.taskId) && String(e[2]).includes('1. submit_once (effect unknown)')));
  const before = rounds;
  await agent.submit('/continue 00000000-0000-4000-8000-000000000000 inspect');
  assert.equal(rounds, before);
  assert.equal(agent.sessionSnapshot().taskEvidence.taskId, prior.taskId);
  assert(ui.events.some(e => e[0] === 'message' && String(e[2]).includes('active task')));
  await agent.submit(`/continue ${prior.taskId} Inspect the target`);
  assert.equal(agent.sessionSnapshot().taskEvidence.taskId, prior.taskId);
  assert.equal(agent.sessionSnapshot().taskEvidence.objective, 'submit once');
  assert.equal(agent.sessionSnapshot().taskEvidence.actions[0].state, 'outcome_unknown');
});

test('explicit scope drop removes completion obligation but preserves unknown retry guard', async () => {
  let rounds = 0, executions = 0;
  const ui = mockUi(); ui.endRun = outcome => ui.events.push(['endRun', outcome]);
  const { agent } = await agentWith(async () => (++rounds === 1 ? calls('submit_once') : final()), [
    custom('submit_once', () => { executions++; return { outcome_unknown: true }; }, 'mutating'),
  ], ui);
  await agent.submit('submit once');
  const prior = agent.sessionSnapshot().taskEvidence;
  await agent.submit(`/scope-drop ${prior.taskId}:1`);
  assert.deepEqual(agent.sessionSnapshot().taskEvidence.excludedActionIds, [`${prior.taskId}:1`]);
  await agent.submit(`/continue ${prior.taskId} Report remaining scope`);
  assert.deepEqual(ui.events.filter(e => e[0] === 'endRun').at(-1), ['endRun', 'Finished']);
  assert.equal(executions, 1);
});

test('scope drop fails closed if its recovery checkpoint fails', async () => {
  config('RECOVERY_ENABLED=1\n');
  let rounds = 0, failCheckpoint = false;
  const { agent, ui } = await agentWith(async () => (++rounds === 1 ? calls('submit_once') : final()), [
    custom('submit_once', () => ({ outcome_unknown: true }), 'mutating'),
  ], mockUi(), { saveRecovery: () => { if (failCheckpoint) throw new Error('fixture checkpoint failure'); } });
  await agent.submit('submit once');
  const prior = agent.sessionSnapshot().taskEvidence;
  failCheckpoint = true;
  await agent.submit(`/scope-drop ${prior.taskId}:1`);
  assert.deepEqual(agent.sessionSnapshot().taskEvidence.excludedActionIds, []);
  assert(ui.events.some(e => e[0] === 'message' && String(e[2]).includes('not saved')));
});

test('unknown custom mutation outcome is not reported as finished', async () => {
  const ui = mockUi(); ui.endRun = outcome => ui.events.push(['endRun', outcome]);
  let round = 0;
  const { agent } = await agentWith(async () => (++round === 1 ? calls('submit_once') : final()), [
    custom('submit_once', () => ({ outcome_unknown: true }), 'mutating'),
  ], ui);
  await agent.submit('submit once');
  assert.deepEqual(ui.events.filter(e => e[0] === 'endRun'), [['endRun', 'Unknown']]);
});

for (const mode of ['native', 'bridge']) {
  test(`${mode} checkpoints a queued correction during inference and cancels it without replay`, async () => {
    process.env.TOOL_MODE = mode; config(`TOOL_MODE=${mode}\nCONFIRM_TOOLS=0\n`);
    const entered = deferred(), release = deferred(); let writes = 0;
    const { agent } = await agentWith(async () => { entered.resolve(); await release.promise; return final('obsolete'); },
      [custom('old_destination', () => { writes++; return { ok: true }; }, 'mutating')]);
    const run = agent.submit('Original'); await entered.promise;
    const id = agent.sessionSnapshot().taskEvidence.taskId;
    await agent.submit(`/update ${id} New destination`);
    assert.deepEqual(agent.sessionSnapshot().taskUpdate, { taskId: id, text: 'New destination', status: 'received' });
    const { loadSession, listSessions } = await import('../src/sessions.js');
    const saved = loadSession(listSessions().find(entry => entry.recovery && entry.conversationId === agent.sessionSnapshot().conversationId).id);
    assert.equal(saved.taskUpdate.text, 'New destination');
    agent.cancel(); release.resolve(); await run;
    assert.equal(writes, 0);
    assert.equal(agent.sessionSnapshot().taskUpdate.status, 'cancelled');
  });
  test(`${mode} refuses a correction when its receipt checkpoint fails`, async () => {
    process.env.TOOL_MODE = mode; config(`TOOL_MODE=${mode}\nCONFIRM_TOOLS=0\n`);
    const entered = deferred(), release = deferred(); let fail = false, writes = 0;
    const { agent, ui } = await agentWith(async () => { entered.resolve(); await release.promise; return final('unchanged'); },
      [custom('unused', () => { writes++; return { ok: true }; }, 'mutating')], mockUi(),
      { saveRecovery: () => { if (fail) throw new Error('fixture disk full'); } });
    const run = agent.submit('Original'); await entered.promise;
    const id = agent.sessionSnapshot().taskEvidence.taskId;
    fail = true;
    await agent.submit(`/update ${id} New destination`);
    assert.equal(agent.sessionSnapshot().taskUpdate, null);
    assert(ui.events.some(e => e[0] === 'message' && e[1] === 'TASK' && String(e[2]).includes('not saved')));
    release.resolve(); await run;
    assert.equal(writes, 0);
  });
  test(`${mode} refuses to act on a correction when its applied checkpoint fails`, async () => {
    process.env.TOOL_MODE = mode; config(`TOOL_MODE=${mode}\nCONFIRM_TOOLS=0\n`);
    const entered = deferred(), release = deferred(); let failApplied = false, callsMade = 0, writes = 0;
    const { agent } = await agentWith(async () => {
      callsMade++;
      if (callsMade === 1) { entered.resolve(); await release.promise; return final('obsolete'); }
      return mode === 'native' ? calls('old_destination') : final('edith: old_destination({})');
    }, [custom('old_destination', () => { writes++; return { ok: true }; }, 'mutating')], mockUi(),
    { saveRecovery: state => { if (failApplied && state.taskUpdate?.status === 'applied') throw new Error('fixture disk full'); } });
    const run = agent.submit('Original'); await entered.promise;
    const id = agent.sessionSnapshot().taskEvidence.taskId;
    await agent.submit(`/update ${id} New destination`);
    failApplied = true; release.resolve(); await run;
    assert.equal(writes, 0);
    assert.equal(callsMade, 1);
    assert.equal(agent.sessionSnapshot().taskUpdate.status, 'received');
  });
  test(`${mode} applies an inference-time task update before a proposed mutation or final answer`, async () => {
    process.env.TOOL_MODE = mode; config(`TOOL_MODE=${mode}\nCONFIRM_TOOLS=0\n`);
    const entered = deferred(), release = deferred();
    let round = 0, oldWrites = 0, newWrites = 0;
    const api = async () => {
      round++;
      if (round === 1) { entered.resolve(); await release.promise; }
      if (round === 1 || round === 2) return mode === 'native' ? calls(round === 1 ? 'old_destination' : 'new_destination')
        : final(`edith: ${round === 1 ? 'old_destination' : 'new_destination'}({})`);
      return final('corrected destination completed');
    };
    const { agent, ui } = await agentWith(api, [
      custom('old_destination', () => { oldWrites++; return { ok: true }; }, 'mutating'),
      custom('new_destination', () => { newWrites++; return { ok: true }; }, 'mutating'),
    ]);
    const run = agent.submit('Use the old destination'); await entered.promise;
    const id = agent.sessionSnapshot().taskEvidence.taskId;
    await agent.submit(`/update ${id} Use the new destination; do not use the old one`);
    release.resolve(); await run;
    assert.equal(oldWrites, 0); assert.equal(newWrites, 1);
    // The follow-up joins the conversation as the user's message; the queue
    // and apply notices stay out of it (one short line in a UI without followUp).
    assert(ui.events.some(e => e[0] === 'message' && e[1] === 'TASK' && String(e[2]).startsWith('Follow-up queued')));
    assert(ui.events.some(e => e[0] === 'message' && e[1] === 'YOU' && String(e[2]).includes('Use the new destination')));
    assert(ui.events.some(e => e[0] === 'activity' && String(e[1]).startsWith('Follow-up applied')));
    assert(!ui.events.some(e => e[0] === 'message' && e[1] === 'SYSTEM' && String(e[2]).includes('applied')));
    assert.equal(agent.sessionSnapshot().taskEvidence.taskId, id);
    assert.equal(agent.sessionSnapshot().taskEvidence.actions.length, 1);
    assert(agent.conversation.some(m => m.role === 'user' && String(m.content).includes('Use the new destination')));
  });

  test(`${mode} rejects a pending approved action after steering, without undoing dispatched effects`, async () => {
    process.env.TOOL_MODE = mode; config(`TOOL_MODE=${mode}\nCONFIRM_TOOLS=1\n`);
    const entered = deferred(), release = deferred();
    let round = 0, dispatched = 0;
    const ui = mockUi();
    ui.confirmTool = async () => { entered.resolve(); await release.promise; return true; };
    const api = async () => ++round === 1 ? (mode === 'native' ? calls('old_destination') : final('edith: old_destination({})')) : final('stopped old plan');
    const { agent } = await agentWith(api, [custom('old_destination', () => { dispatched++; return { ok: true }; }, 'mutating')], ui);
    const run = agent.submit('Use old destination'); await entered.promise;
    const id = agent.sessionSnapshot().taskEvidence.taskId;
    await agent.submit(`/update ${id} Do not use old destination`);
    release.resolve(); await run;
    assert.equal(dispatched, 0);
    assert.equal(agent.sessionSnapshot().taskEvidence.actions[0].state, 'not_executed');
  });

  test(`${mode} replaces a stale final reply with the latest update and rejects wrong task IDs`, async () => {
    process.env.TOOL_MODE = mode; config(`TOOL_MODE=${mode}\n`);
    const entered = deferred(), release = deferred(); let rounds = 0;
    const { agent, ui } = await agentWith(async messages => {
      if (++rounds === 1) { entered.resolve(); await release.promise; return final('stale final'); }
      assert(JSON.stringify(messages).includes('latest correction'));
      return final('correct final');
    });
    const run = agent.submit('Initial request'); await entered.promise;
    await agent.submit('/update wrong-id not applied');
    const id = agent.sessionSnapshot().taskEvidence.taskId;
    await agent.submit(`/update ${id} first correction`);
    await agent.submit(`/update ${id} latest correction`);
    release.resolve(); await run;
    assert.equal(rounds, 2);
    assert(!agent.conversation.some(m => m.content === 'stale final' || m.content === 'first correction'));
    assert(agent.conversation.some(m => m.content === 'latest correction'));
    await agent.submit('/task');
    assert(ui.events.some(e => e[0] === 'message' && e[1] === 'TASK' && String(e[2]).includes('Update: applied')));
  });

  test(`${mode} steering after a dispatched effect preserves its receipt but rejects the next proposed effect`, async () => {
    process.env.TOOL_MODE = mode; config(`TOOL_MODE=${mode}\nCONFIRM_TOOLS=0\n`);
    const entered = deferred(), release = deferred(); let first = 0, second = 0, round = 0;
    const api = async () => ++round === 1 ? (mode === 'native' ? calls('first_action', 'second_action')
      : final('edith: first_action({})\nedith: second_action({})')) : final('revised after first action');
    const { agent } = await agentWith(api, [
      custom('first_action', async () => { first++; entered.resolve(); await release.promise; return { ok: true }; }, 'mutating'),
      custom('second_action', () => { second++; return { ok: true }; }, 'mutating'),
    ]);
    const run = agent.submit('Run two steps'); await entered.promise;
    const id = agent.sessionSnapshot().taskEvidence.taskId;
    await agent.submit(`/update ${id} Stop after the first effect`);
    release.resolve(); await run;
    assert.equal(first, 1); assert.equal(second, 0);
    assert.equal(agent.sessionSnapshot().taskEvidence.actions[0].state, 'submitted');
  });

  test(`${mode} cancellation rejects queued updates and leaves no new mutation`, async () => {
    process.env.TOOL_MODE = mode; config(`TOOL_MODE=${mode}\nCONFIRM_TOOLS=0\n`);
    const entered = deferred(), release = deferred(); let dispatched = 0;
    const api = async () => { entered.resolve(); await release.promise; return mode === 'native' ? calls('old_destination') : final('edith: old_destination({})'); };
    const { agent } = await agentWith(api, [custom('old_destination', () => { dispatched++; return { ok: true }; }, 'mutating')]);
    const run = agent.submit('Old destination'); await entered.promise;
    const id = agent.sessionSnapshot().taskEvidence.taskId;
    await agent.submit(`/update ${id} New destination`);
    agent.cancel(); release.resolve(); await run;
    assert.equal(dispatched, 0);
    assert(!agent.conversation.some(m => m.role === 'user' && m.content === 'New destination'));
  });

  test(`${mode} persists file and inspectable record artifact references without contents in task evidence`, async () => {
    process.env.TOOL_MODE = mode;
    config(`TOOL_MODE=${mode}\nCONFIRM_TOOLS=0\n`);
    const path = join(workspace, `artifact-${mode}.txt`);
    const ops = [
      ['edit_file', { path, old_str: '', new_str: 'private-output' }],
      ['save_record', {}],
      ['read_file', { filename: path }],
    ];
    let round = 0;
    const api = async () => {
      const entry = ops[round++];
      if (!entry) return final();
      const [name, args] = entry;
      return mode === 'native' ? finishReply({ role: 'assistant', content: null, tool_calls: [
        { id: `artifact-${round}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, 'tool_calls')
        : final(`edith: ${name}(${JSON.stringify(args)})`);
    };
    const { agent } = await agentWith(api, [custom('save_record', () => ({ ok: true,
      artifact: { kind: 'saved_record', uri: 'https://example.test/records/42', revision: 'b'.repeat(64), content: 'private-record' } }), 'mutating')]);
    await agent.submit('save two outputs');
    const evidence = agent.sessionSnapshot().taskEvidence;
    assert.equal(evidence.actions[0].artifact.kind, 'file');
    assert.equal(evidence.actions[0].artifact.uri, canonicalPath(path));
    assert.equal(evidence.actions[0].state, 'verified');
    assert.equal(evidence.actions[1].artifact.kind, 'saved_record');
    assert.equal(evidence.actions[1].state, 'submitted');
    assert(!JSON.stringify(evidence).includes('private-output'));
    assert(!JSON.stringify(evidence).includes('private-record'));
  });

  test(`${mode} a full task record drops its oldest action and the next one is dispatched`, async () => {
    process.env.TOOL_MODE = mode;
    config(`TOOL_MODE=${mode}\nCONFIRM_TOOLS=0\n`);
    const { createTaskEvidence } = await import('../src/task-evidence.js');
    const { saveSession } = await import('../src/sessions.js');
    const ledger = createTaskEvidence(`capacity-${mode}`, null, 'bounded task');
    for (let i = 0; i < 100; i++) ledger.record('filled', {}, { ok: true }, 'mutating');
    const saved = saveSession({ messages: [{ role: 'user', content: 'bounded task' }], toolMode: mode,
      taskEvidence: ledger.snapshot() });
    let dispatched = 0, round = 0;
    const api = async () => ++round === 1
      ? mode === 'native' ? calls('next_action') : final('edith: next_action({})') : final();
    const ui = mockUi(); ui.endRun = outcome => ui.events.push(['endRun', outcome]);
    const { agent } = await agentWith(api, [custom('next_action', () => { dispatched++; return { ok: true }; }, 'mutating')], ui);
    await agent.submit(`/resume ${saved.id}`);
    await agent.submit(`/continue capacity-${mode} inspect capacity`);
    assert.equal(dispatched, 1);
    const evidence = agent.sessionSnapshot().taskEvidence;
    assert.equal(evidence.taskId, `capacity-${mode}`);
    assert.equal(evidence.actions.length, 100);
    assert.equal(evidence.droppedUnresolved, 1);
    assert(!ui.events.some(event => JSON.stringify(event).includes('Task evidence capacity reached')));
    assert.deepEqual(ui.events.filter(event => event[0] === 'endRun').at(-1), ['endRun', 'Finished']);
    await agent.quit();
  });

  test(`${mode} models issue 110 real file dispatches and preserve receipt IDs`, async () => {
    process.env.TOOL_MODE = mode;
    // The bulk task's history alone outgrows the window assumed for an
    // unknown endpoint; this test is about receipts, not the budget.
    config(`TOOL_MODE=${mode}\nMAX_TOOL_ROUNDS=30\nCONFIRM_TOOLS=0\nMAX_CONTEXT_CHARS=400000\n`);
    const count = 110;
    let request = 0;
    const call = (name, args, id) => ({ id: `bulk-${id}`, type: 'function', function: { name, arguments: JSON.stringify(args) } });
    const api = async () => {
      const batch = Math.floor(request / 2);
      if (batch >= 11) return final('fixture finished');
      const writing = request++ % 2 === 0;
      const ops = Array.from({ length: 10 }, (_, slot) => {
        const index = batch * 10 + slot;
        return call(writing ? 'edit_file' : 'read_file', writing
          ? { path: join(workspace, `bulk-real-${mode}-${index}.txt`), old_str: '', new_str: `value-${index}` }
          : { filename: join(workspace, `bulk-real-${mode}-${index}.txt`) }, `${batch}-${writing ? 'w' : 'r'}-${slot}`);
      });
      return mode === 'native' ? finishReply({ role: 'assistant', content: null, tool_calls: ops }, 'tool_calls')
        : final(ops.map(op => `edith: ${op.function.name}(${op.function.arguments})`).join('\n'));
    };
    const ui = mockUi(); ui.endRun = outcome => ui.events.push(['endRun', outcome]);
    const { agent } = await agentWith(api, [], ui);
    await agent.submit(`write and verify ${count} synthetic files`);
    const evidence = agent.sessionSnapshot().taskEvidence;
    const receipts = [...evidence.archived, ...evidence.actions.filter(action => action.state === 'verified')];
    assert.equal(receipts.length, count, 'each model-issued write must have a distinct verified receipt');
    assert.deepEqual(receipts.map(item => Number(item.id.split(':').at(-1))).sort((a, b) => a - b),
      Array.from({ length: count }, (_, i) => i + 1));
    assert.equal(evidence.nextSerial, count);
    assert.deepEqual(ui.events.filter(e => e[0] === 'endRun').at(-1), ['endRun', 'Verified']);
    for (let i = 0; i < count; i++) assert.equal(readFileSync(join(workspace, `bulk-real-${mode}-${i}.txt`), 'utf8'), `value-${i}`);
  });

  test(`${mode} offers one bounded read-only verification follow-up and refuses new writes`, async () => {
    config(`TOOL_MODE=${mode}\nMAX_TOOL_ROUNDS=3\n`);
    process.env.TOOL_MODE = mode;
    // A file write has a verification path (its revision), so the one
    // read-only follow-up is offered; a second write in it is refused.
    let reads = 0, requests = 0;
    const target = join(workspace, `follow-up-${mode}.txt`);
    const read = custom('fixture_read', () => { reads++; return { ok: true }; }, 'read-only');
    const write = (text) => ['edit_file', { path: target, old_str: '', new_str: text }];
    const issue = (...ops) => mode === 'native'
      ? finishReply({ role: 'assistant', content: null, tool_calls: ops.map(([name, args], index) => ({ id: `follow-${requests}-${index}`, type: 'function', function: { name, arguments: JSON.stringify(args) } })) }, 'tool_calls')
      : finishReply({ role: 'assistant', content: ops.map(([name, args]) => `edith: ${name}(${JSON.stringify(args)})`).join('\n') }, 'stop');
    const api = async () => {
      requests++;
      if (requests === 1) return issue(write('first'));
      if (requests === 2) return final('done');
      if (requests === 3) return issue(write('second'), ['fixture_read', {}]);
      return final('still unverified');
    };
    const ui = mockUi(); ui.endRun = outcome => ui.events.push(['endRun', outcome]);
    const { agent } = await agentWith(api, [read], ui);
    await agent.submit('Write once and inspect');
    assert.equal(readFileSync(target, 'utf8'), 'first');
    assert.equal(reads, 1);
    assert.equal(requests, 4);
    assert.equal(agent.sessionSnapshot().taskEvidence.actions.length, 1);
    assert.deepEqual(ui.events.filter(e => e[0] === 'endRun').at(-1), ['endRun', 'Partial']);
  });
}

// A change nothing can verify (a custom tool's, a shell command's) is done:
// Finished, never Verified, and no warning.
test("a final answer after a change with no way to verify it finishes without a warning", async () => {
  let turn = 0;
  const ui = mockUi();
  ui.endRun = (outcome) => ui.events.push(["endRun", outcome]);
  const { agent } = await agentWith(async () => (++turn === 1 ? calls("change") : final("Done")), [
    custom("change", () => ({ ok: true }), "mutating"),
  ], ui);
  await agent.submit("change something");
  assert(!ui.events.some((event) => event[0] === "message" && event[1] === "SYSTEM"));
  assert.deepEqual(ui.events.filter((event) => event[0] === "endRun"), [["endRun", "Finished"]]);
});

test("an edit never read back is Partial and the note names the file; a failed change is Blocked", async () => {
  const target = join(workspace, `unchecked-${Date.now()}.txt`);
  let turn = 0;
  const ui = mockUi();
  ui.endRun = (outcome) => ui.events.push(["endRun", outcome]);
  // The verification follow-up round reads nothing back here.
  const { agent } = await agentWith(async () => (++turn === 1 ? callWith("edit_file", { path: target, old_str: "", new_str: "x" }) : final("Done")), [], ui);
  await agent.submit("write the file");
  const notes = ui.events.filter((event) => event[0] === "message" && event[1] === "SYSTEM").map((event) => String(event[2]));
  assert(notes.some((text) => text.includes(`Not checked yet: edit_file on ${basename(target)}.`)), notes.join("\n"));
  assert.deepEqual(ui.events.filter((event) => event[0] === "endRun").at(-1), ["endRun", "Partial"]);

  let round = 0;
  const failing = mockUi();
  failing.endRun = (outcome) => failing.events.push(["endRun", outcome]);
  const { agent: second } = await agentWith(async () => (++round === 1 ? calls("change") : final("Done")), [
    custom("change", () => ({ error: "refused" }), "mutating"),
  ], failing);
  await second.submit("change something");
  assert(failing.events.some((event) => event[0] === "message" && /^Failed or did not run: change\./.test(String(event[2]))));
  assert.deepEqual(failing.events.filter((event) => event[0] === "endRun").at(-1), ["endRun", "Blocked"]);
});

test('compaction preserves the exact applied correction rather than relying on an abbreviated note', async () => {
  const { readBuiltInSkills } = await import('../src/extensions.js');
  const budget = JSON.stringify({ messages: buildRequestMessages({ history: [{ role: 'user', content: 'continue' }], mode: 'native', guidance: '', guidanceEnabled: false, skills: readBuiltInSkills() }), tools: visibleToolDefinitions(TOOL_DEFINITIONS, []) }).length + 20000;
  config(`MAX_CONTEXT_CHARS=${budget}\nKEEP_RECENT_MESSAGES=1\nCOMPACTION=deterministic\n`);
  const correction = 'Change target to ' + 'A'.repeat(650) + ' EXACT-END';
  const history = [{ role: 'user', content: 'Original' }, { role: 'user', content: correction }];
  for (let i = 0; i < 40; i++) history.push({ role: 'assistant', content: `edith: Earlier output ${i} ${'z'.repeat(950)}` }, { role: 'user', content: `Earlier reply ${i}` });
  const { saveSession } = await import('../src/sessions.js');
  const saved = saveSession({ messages: history, toolMode: 'native', taskEvidence: { version: 1, taskId: 'correction-task', objective: 'Original', actions: [], observations: [] },
    taskUpdate: { taskId: 'correction-task', text: correction, status: 'applied' } });
  let sawExact = false;
  const { agent, ui } = await agentWith(async messages => {
    sawExact = JSON.stringify(messages).includes(correction);
    return final();
  });
  await agent.submit(`/resume ${saved.id}`);
  await agent.submit('/continue correction-task Inspect only');
  assert.equal(sawExact, true, 'the full correction must survive request compaction');
  assert(ui.events.some(e => e[0] === 'activity' && String(e[1]).startsWith('Context compacted (deterministic summary)')));
});

test("agent compacts completed turns before the next provider request and preserves task state", async () => {
  const { readBuiltInSkills } = await import("../src/extensions.js");
  // Sized from what a request sends (on-demand groups unloaded), so adding a
  // grouped tool does not widen the budget until the 55,000-character result fits.
  const compactBudget = JSON.stringify({ messages: buildRequestMessages({ history: [{ role: "user", content: "Continue verification" }], mode: "native", guidance: "", guidanceEnabled: false, skills: readBuiltInSkills() }), tools: visibleToolDefinitions(TOOL_DEFINITIONS, []) }).length + 30000;
  // Full earlier results, so this exercises compaction, not OLD_RESULT_CHARS.
  config("MAX_CONTEXT_CHARS=120000\nKEEP_RECENT_MESSAGES=1\nCOMPACTION=deterministic\nOLD_RESULT_CHARS=0\n");
  let count = 0;
  const { agent, ui } = await agentWith(async (messages, _text, _signal, options) => {
    count++;
    if (count === 1) return calls("large_read");
    if (count === 2) return final("Unfinished: verify permissions");
    assert(JSON.stringify({ messages, tools: options.tools }).length <= compactBudget);
    assert(messages.some((m) => m.content?.includes("Unfinished: verify permissions")));
    return final();
  }, [custom("large_read", () => ({ content: "x".repeat(55000), revision: "revision" }), "read-only")]);
  await agent.submit("Preserve permissions while investigating");
  config(`MAX_CONTEXT_CHARS=${compactBudget}\nKEEP_RECENT_MESSAGES=1\nCOMPACTION=deterministic\nOLD_RESULT_CHARS=0\n`);
  await agent.submit("Continue verification");
  assert.equal(count, 3);
  assert(agent.conversation[0].content.startsWith("WINGMAN CONVERSATION SUMMARY"));
  assert(ui.events.some((e) => String(e[1]).startsWith("Context compacted (deterministic summary):")));
});

test("an oversized Cua screenshot is dropped to stay within MAX_CONTEXT_CHARS and the reply proceeds without it", async () => {
  process.env.EDITH_TEST_CUA = "1";
  const png = Buffer.alloc(60_000);
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(png);
  png.write("IHDR", 12); png.writeUInt32BE(1, 16); png.writeUInt32BE(1, 20);
  const dataBase64 = png.toString("base64");
  const fake = { callTool: async () => ({ structuredJson: "{}", text: "", images: [{ mimeType: "image/png", dataBase64 }], isError: false }),
    endSession: async () => ({}), shutdown: async () => {}, uniffiDestroy: () => {} };
  installCuaTestDriver(fake);
  const screenshotCall = () => finishReply({ role: "assistant", content: null, tool_calls: [
    { id: "id-0", type: "function", function: { name: "computer", arguments: JSON.stringify({ operation: "get_desktop_state", arguments: {} }) } },
  ] }, "tool_calls");
  try {
    let captured;
    let count = 0;
    const { agent: calibration } = await agentWith(async (messages, _text, _signal, options) => {
      count++;
      if (count === 1) return screenshotCall();
      captured = { messages, tools: options.tools };
      return final("described from the screenshot");
    });
    await calibration.submit("Take a screenshot");
    assert.equal(count, 2);
    const lastMessage = captured.messages[captured.messages.length - 1];
    assert(Array.isArray(lastMessage.content) && lastMessage.content.some((part) => part.type === "image_url"),
      "calibration turn must include the screenshot");
    const withImage = JSON.stringify({ messages: captured.messages, tools: captured.tools }).length;
    const withoutImage = JSON.stringify({ messages: captured.messages.slice(0, -1), tools: captured.tools }).length;
    assert(withImage > withoutImage + 10_000, "the screenshot should add substantial bulk to the request");

    config(`MAX_CONTEXT_CHARS=${withoutImage + 2000}\n`);
    count = 0;
    const { agent, ui } = await agentWith(async (messages, _text, _signal, options) => {
      count++;
      if (count === 1) return screenshotCall();
      assert(!messages.some((m) => Array.isArray(m.content) && m.content.some((part) => part.type === "image_url")),
        "the oversized screenshot must be dropped once it cannot fit the budget");
      // The model was told the image is attached; the request says it is not (#517).
      const last = messages.at(-1);
      assert.equal(last.role, "user");
      assert.match(JSON.stringify(last.content), /could not be attached: the request is at its size limit/);
      return final("described without the screenshot");
    });
    await agent.submit("Take a screenshot");
    assert.equal(count, 2);
    assert(ui.events.some((e) => String(e[1]).includes("Screenshot omitted")));
  } finally {
    await shutdownCua();
    delete process.env.EDITH_TEST_CUA;
  }
});

function fakeCuaDriver(overrides = {}) {
  return { listWindows: async () => ({ windows: [{ windowId: 1n, pid: 424_242, appName: "Fixture", title: "Editor",
    bounds: { x: 0, y: 0, width: 10, height: 10 }, isOnScreen: true }] }),
    callTool: async () => ({ structuredJson: "{}", text: "", images: [], isError: false }),
    endSession: async () => ({}), startSession: async () => ({}), shutdown: async () => {}, uniffiDestroy: () => {}, ...overrides };
}

test("/new revokes previously issued Cua window handles", async () => {
  process.env.EDITH_TEST_CUA = "1";
  installCuaTestDriver(fakeCuaDriver());
  try {
    const { agent } = await agentWith(async () => final());
    await agent.submit("noop");
    const handle = (await runCuaOperation("list_windows", {})).data.windows[0].handle;
    assert.equal((await runCuaOperation("click", { window: handle, x: 1, y: 1 })).ok, true);
    await agent.submit("/new");
    const stale = await runCuaOperation("click", { window: handle, x: 1, y: 1 });
    assert.match(stale.error, /expired window handle/);
    assert.equal(stale.not_executed, true);
  } finally { await shutdownCua(); delete process.env.EDITH_TEST_CUA; }
});

test("each chat's Cua window handles are its own: another chat's list_windows does not expire them (#514)", async () => {
  process.env.EDITH_TEST_CUA = "1";
  installCuaTestDriver(fakeCuaDriver());
  const { leaseComputerTools } = await import("../src/agent/computer-lease.js");
  const { computerExecute } = await import("../src/computer.js");
  const chatA = { closed: false, ui: {} }, chatB = { closed: false, ui: {} };
  const toolsA = leaseComputerTools(chatA, { computer: computerExecute });
  const toolsB = leaseComputerTools(chatB, { computer: computerExecute });
  const call = (tools, operation, args) => tools.computer({ operation, arguments: args }, {});
  try {
    const handleA = (await call(toolsA, "list_windows", {})).data.windows[0].handle;
    const handleB = (await call(toolsB, "list_windows", {})).data.windows[0].handle;
    assert.equal((await call(toolsA, "click", { window: handleA, x: 1, y: 1 })).ok, true, "B's listing left A's handle valid");
    assert.match((await call(toolsB, "click", { window: handleA, x: 1, y: 1 })).error, /expired window handle/, "a handle is only good in its own chat");
    assert.match((await runCuaOperation("click", { window: handleB, x: 1, y: 1 })).error, /expired window handle/);
    // Within one chat a new listing still replaces the old handles.
    await call(toolsA, "list_windows", {});
    assert.match((await call(toolsA, "click", { window: handleA, x: 1, y: 1 })).error, /expired window handle/);
    assert.equal((await call(toolsB, "click", { window: handleB, x: 1, y: 1 })).ok, true);
  } finally { await shutdownCua(); delete process.env.EDITH_TEST_CUA; }
});

test("a Cua session that fails to restart does not break /new; the driver is discarded for a fresh start", async () => {
  process.env.EDITH_TEST_CUA = "1";
  let shutdowns = 0;
  installCuaTestDriver(fakeCuaDriver({
    startSession: async () => { throw new Error("fixture start failure"); },
    shutdown: async () => { shutdowns++; },
  }));
  try {
    const { agent } = await agentWith(async () => final());
    await agent.submit("noop");
    await agent.submit("/new");
    assert.equal(agent.conversation.length, 0);
    assert.equal(shutdowns, 1, "the broken driver is shut down so the next computer call starts a new one");
  } finally { await shutdownCua(); delete process.env.EDITH_TEST_CUA; }
});

test("quit shuts down the Cua driver exactly once, even if called twice, and revokes handles", async () => {
  process.env.EDITH_TEST_CUA = "1";
  let shutdowns = 0, destroyed = 0;
  installCuaTestDriver(fakeCuaDriver({ shutdown: async () => { shutdowns++; }, uniffiDestroy: () => { destroyed++; } }));
  const { agent } = await agentWith(async () => final());
  await agent.submit("noop");
  const handle = (await runCuaOperation("list_windows", {})).data.windows[0].handle;
  await Promise.all([agent.quit(), agent.quit()]);
  assert.equal(shutdowns, 1);
  assert.equal(destroyed, 1);
  const stale = await runCuaOperation("click", { window: handle, x: 1, y: 1 });
  assert.equal(stale.not_executed, true);
  delete process.env.EDITH_TEST_CUA;
});

function twoWindowFixture() {
  return fakeCuaDriver({ listWindows: async () => ({ windows: [
    { windowId: 1n, pid: 111_111, appName: "A", title: "Window A", bounds: { x: 0, y: 0, width: 10, height: 10 }, isOnScreen: true },
    { windowId: 2n, pid: 222_222, appName: "B", title: "Window B", bounds: { x: 0, y: 0, width: 10, height: 10 }, isOnScreen: true },
  ] }) });
}
function computerCall(id, operation, args) {
  return finishReply({ role: "assistant", content: null, tool_calls: [
    { id, type: "function", function: { name: "computer", arguments: JSON.stringify({ operation, arguments: args }) } },
  ] }, "tool_calls");
}

test("observing a different Cua window does not satisfy a pending verification check for the mutated window", async () => {
  process.env.EDITH_TEST_CUA = "1";
  installCuaTestDriver(twoWindowFixture());
  try {
    const windows = (await runCuaOperation("list_windows", {})).data.windows;
    const [handleA, handleB] = [windows[0].handle, windows[1].handle];
    let round = 0;
    const { agent, ui } = await agentWith(async () => {
      round++;
      if (round === 1) return computerCall("id-0", "click", { window: handleA, x: 1, y: 1 });
      if (round === 2) return computerCall("id-1", "get_window_state", { window: handleB, include_accessibility_tree: true });
      return final("done");
    });
    await agent.submit("click window A then check window B");
    assert.equal(round, 3);
    assert(ui.events.some((e) => e[0] === "message" && /Not checked yet: /.test(String(e[2]))),
      "checking a different window must not clear the pending check for the window that was actually clicked");
  } finally { await shutdownCua(); delete process.env.EDITH_TEST_CUA; }
});

test("observing the same Cua window records inspection but does not verify a postcondition", async () => {
  process.env.EDITH_TEST_CUA = "1";
  installCuaTestDriver(twoWindowFixture());
  try {
    const windows = (await runCuaOperation("list_windows", {})).data.windows;
    const handleA = windows[0].handle;
    let round = 0;
    const snapshots = [];
    const { agent, ui } = await agentWith(async () => {
      round++;
      if (round === 1) return computerCall("id-0", "click", { window: handleA, x: 1, y: 1 });
      if (round === 2) return computerCall("id-1", "get_window_state", { window: handleA, include_accessibility_tree: true });
      return final("done");
    }, [], mockUi(), { saveRecovery: (state) => { snapshots.push(structuredClone(state)); } });
    await agent.submit("click window A then check window A");
    assert.equal(round, 3);
    const evidence = snapshots.at(-1).taskEvidence;
    assert.equal(evidence.actions.length, 1);
    assert.equal(evidence.actions[0].state, 'submitted');
    assert.equal(evidence.observations.at(-1).actionId, evidence.actions[0].id);
    assert.equal(evidence.observations.at(-1).target, `window:${handleA}`);
    assert(ui.events.some((e) => e[0] === "message" && /Not checked yet: /.test(String(e[2]))),
      "inspection alone must not claim the requested change was verified");
  } finally { await shutdownCua(); delete process.env.EDITH_TEST_CUA; }
});

test("an unsatisfied verify_state does not clear a pending verification check", async () => {
  process.env.EDITH_TEST_CUA = "1";
  installCuaTestDriver(fakeCuaDriver({ callTool: async (operation) => ({ structuredJson: "{}", text: "", images: [], isError: false,
    ...(operation === "verify_state" ? { verification: { status: 1, stable: false } } : {}) }) }));
  try {
    const handle = (await runCuaOperation("list_windows", {})).data.windows[0].handle;
    let round = 0;
    const { agent, ui } = await agentWith(async () => {
      round++;
      if (round === 1) return computerCall("id-0", "click", { window: handle, x: 1, y: 1 });
      if (round === 2) return computerCall("id-1", "verify_state", { window: handle,
        expect: [{ element: { selector: { label_contains: "Saved" }, exists: true } }] });
      return final("done");
    });
    await agent.submit("click then verify");
    assert.equal(round, 3);
    assert(ui.events.some((e) => e[0] === "message" && /Not checked yet: /.test(String(e[2]))),
      "a verification that did not pass must not count as confirming the click");
  } finally { await shutdownCua(); delete process.env.EDITH_TEST_CUA; }
});

test('bridge Cua mutation and inspection persist without postcondition verification', async () => {
  process.env.EDITH_TEST_CUA = '1'; process.env.TOOL_MODE = 'bridge';
  installCuaTestDriver(twoWindowFixture());
  try {
    const handle = (await runCuaOperation('list_windows', {})).data.windows[0].handle;
    const snapshots = [];
    let round = 0;
    const { agent } = await agentWith(async () => {
      if (++round === 1) return final(`edith: computer(${JSON.stringify({ operation: 'click', arguments: { window: handle, x: 1, y: 1 } })})`);
      if (round === 2) return final(`edith: computer(${JSON.stringify({ operation: 'get_window_state', arguments: { window: handle, include_accessibility_tree: true } })})`);
      return final('done');
    }, [], mockUi(), { saveRecovery: (state) => { snapshots.push(structuredClone(state)); } });
    await agent.submit('bridge Cua fixture');
    assert.equal(round, 3);
    const evidence = snapshots.at(-1).taskEvidence;
    assert.equal(evidence.actions.length, 1);
    assert.equal(evidence.actions[0].state, 'submitted');
    assert.equal(evidence.observations.at(-1).actionId, evidence.actions[0].id);
  } finally { await shutdownCua(); delete process.env.EDITH_TEST_CUA; }
});

test('denied Cua mutation records not_executed without calling the driver', async () => {
  process.env.EDITH_TEST_CUA = '1'; config('CONFIRM_TOOLS=1\n');
  let dispatched = 0;
  installCuaTestDriver(fakeCuaDriver({ callTool: async () => { dispatched++; return { structuredJson: '{}', text: '', images: [], isError: false }; } }));
  try {
    const handle = (await runCuaOperation('list_windows', {})).data.windows[0].handle;
    const snapshots = []; let round = 0;
    const ui = mockUi(); ui.confirmTool = async () => false;
    const { agent } = await agentWith(async () => (++round === 1 ? computerCall('id-1', 'click', { window: handle, x: 1, y: 1 }) : final()),
      [], ui, { saveRecovery: (state) => { snapshots.push(structuredClone(state)); } });
    await agent.submit('denied click');
    assert.equal(dispatched, 0);
    assert.equal(snapshots.at(-1).taskEvidence.actions[0].state, 'not_executed');
  } finally { await shutdownCua(); delete process.env.EDITH_TEST_CUA; }
});

test('unknown Cua mutation persists and blocks identical native retry after a new turn', async () => {
  process.env.EDITH_TEST_CUA = '1';
  let calls = 0;
  installCuaTestDriver(fakeCuaDriver({ callTool: async (operation) => {
    if (operation === 'click') { calls++; throw new Error('fixture timeout'); }
    return { structuredJson: '{}', text: '', images: [], isError: false };
  } }));
  try {
    const handle = (await runCuaOperation('list_windows', {})).data.windows[0].handle;
    const snapshots = [];
    let round = 0;
    const { agent } = await agentWith(async () => (++round % 2 ? computerCall(`id-${round}`, 'click', { window: handle, x: 1, y: 1 }) : final()),
      [], mockUi(), { saveRecovery: (state) => { snapshots.push(structuredClone(state)); } });
    await agent.submit('first click');
    assert.equal(snapshots.at(-1).taskEvidence.actions[0].state, 'outcome_unknown');
    await agent.submit(`/continue ${snapshots.at(-1).taskEvidence.taskId} repeat click`);
    assert.equal(calls, 1);
    assert.equal(snapshots.at(-1).taskEvidence.actions.length, 1);
    assert.equal(snapshots.at(-1).taskEvidence.actions[0].state, 'outcome_unknown');
  } finally { await shutdownCua(); delete process.env.EDITH_TEST_CUA; }
});

for (const mode of ['native', 'bridge']) {
  test(`${mode} model-issued exact control lookup stays read-only and rejects ambiguous results`, async () => {
    process.env.EDITH_TEST_CUA = '1'; process.env.TOOL_MODE = mode;
    let reads = 0;
    installCuaTestDriver(fakeCuaDriver({ getWindowState: async () => {
      reads++;
      return { pid: 42, windowId: 7n, snapshotId: 'snap-native',
        elements: [{ role: 'textbox', label: 'Search', elementToken: 'a', elementIndex: 1n },
          { role: 'textbox', label: 'Search', elementToken: 'b', elementIndex: 2n }],
        elementsComplete: true, truncated: false, degraded: false, totalElementCount: 2n, returnedElementCount: 2n, images: [] };
    }, listWindows: async () => ({ windows: [{ pid: 42, windowId: 7n, title: 'Editor' }] }),
      callTool: async () => { throw new Error('no generic action'); } }));
    try {
      const handle = (await runCuaOperation('list_windows', {})).data.windows[0].handle;
      const payload = { operation: 'find_window_control', arguments: { window: handle, role: 'textbox', label: 'Search' } };
      let round = 0;
      const { agent } = await agentWith(async () => {
        if (++round === 1) return mode === 'native' ? computerCall('lookup', payload.operation, payload.arguments)
          : final(`edith: computer(${JSON.stringify(payload)})`);
        return final();
      });
      await agent.submit('find Search control');
      assert.equal(reads, 1);
      assert.equal(agent.sessionSnapshot().taskEvidence.actions.length, 0);
    } finally { await shutdownCua(); delete process.env.EDITH_TEST_CUA; }
  });
}

for (const mode of ['native', 'bridge']) {
  test(`${mode} model-issued fill preparation preserves a draft without dispatch or receipt`, async () => {
    process.env.EDITH_TEST_CUA = '1'; process.env.TOOL_MODE = mode;
    let reads = 0; let actions = 0;
    installCuaTestDriver(fakeCuaDriver({ getWindowState: async () => {
      reads++;
      return { pid: 42, windowId: 7n, snapshotId: 'snap-draft',
        elements: [{ role: 'textbox', label: 'Search', value: 'unsaved draft', enabled: true, elementToken: 'draft', elementIndex: 1n }],
        elementsComplete: true, truncated: false, degraded: false, totalElementCount: 1n, returnedElementCount: 1n, images: [] };
    }, listWindows: async () => ({ windows: [{ pid: 42, windowId: 7n, title: 'Editor' }] }),
      callTool: async () => { actions++; throw new Error('unexpected mutation'); } }));
    try {
      const handle = (await runCuaOperation('list_windows', {})).data.windows[0].handle;
      const payload = { operation: 'prepare_window_fill', arguments: { window: handle, role: 'textbox', label: 'Search' } };
      let round = 0;
      const { agent } = await agentWith(async () => {
        if (++round === 1) return mode === 'native' ? computerCall('prepare', payload.operation, payload.arguments)
          : final(`edith: computer(${JSON.stringify(payload)})`);
        return final();
      });
      await agent.submit('prepare field');
      assert.equal(reads, 1);
      assert.equal(actions, 0);
      assert.equal(agent.sessionSnapshot().taskEvidence.actions.length, 0);
      assert(!JSON.stringify(agent.sessionSnapshot().taskEvidence).includes('unsaved draft'));
    } finally { await shutdownCua(); delete process.env.EDITH_TEST_CUA; }
  });
}

for (const mode of ['native', 'bridge']) {
  test(`${mode} model-issued document extraction and excerpt retain source provenance without mutation receipts`, async () => {
    process.env.TOOL_MODE = mode;
    const path = join(workspace, `document-${mode}.csv`);
    writeFileSync(path, 'Name,Note\nA,"one\ntwo"\nB,three\n');
    let round = 0;
    let handle;
    const outputs = [];
    const call = (name, args) => mode === 'native'
      ? finishReply({ role: 'assistant', content: null, tool_calls: [{ id: `doc-${round}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, 'tool_calls')
      : final(`edith: ${name}(${JSON.stringify(args)})`);
    const { agent } = await agentWith(async (request) => {
      if (++round === 1) return call('extract_document', { path, max_items: 1 });
      const transcript = JSON.stringify(request);
      outputs.push(transcript);
      if (round === 2) {
        const match = transcript.match(/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}/);
        assert(match, 'extract handle appeared in model context');
        handle = match[0];
        return call('read_document_excerpt', { handle, start: 2 });
      }
      return final();
    });
    await agent.submit('Read document');
    assert.equal(round, 3, JSON.stringify({ outputs, conversation: agent.conversation }));
    assert(outputs.some(text => text.includes('one') && text.includes('two')));
    assert(outputs.some(text => text.includes('three')));
    assert.equal(agent.sessionSnapshot().taskEvidence.actions.length, 0);
    const { buildDebugPack } = await import('../src/debug.js');
    assert(!JSON.stringify(buildDebugPack()).includes('three'));
    assert(handle);
  });
}

for (const mode of ['native', 'bridge']) {
  test(`${mode} model-issued DOCX extraction and excerpt remain read-only`, async () => {
    process.env.TOOL_MODE = mode;
    const path = join(workspace, `document-${mode}.docx`);
    writeFileSync(path, basicDocx(`${paragraph('first DOCX')}<w:sectPr/>${paragraph('second DOCX')}`));
    let round = 0;
    const outputs = [];
    const call = (name, args) => mode === 'native'
      ? finishReply({ role: 'assistant', content: null, tool_calls: [{ id: `docx-${round}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, 'tool_calls')
      : final(`edith: ${name}(${JSON.stringify(args)})`);
    const { agent } = await agentWith(async request => {
      if (++round === 1) return call('extract_document', { path, max_items: 1 });
      const transcript = JSON.stringify(request); outputs.push(transcript);
      if (round === 2) {
        const handle = transcript.match(/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}/)?.[0];
        assert(handle);
        return call('read_document_excerpt', { handle, start: 2 });
      }
      return final();
    });
    await agent.submit('Read DOCX');
    assert.equal(round, 3);
    assert(outputs.some(text => text.includes('first DOCX') && text.includes('docx')));
    assert(outputs.some(text => text.includes('second DOCX') && text.includes('section')));
    assert.equal(agent.sessionSnapshot().taskEvidence.actions.length, 0);
  });
}

for (const mode of ['native', 'bridge']) {
  test(`${mode} model-issued XLSX extraction and excerpt remain read-only`, async () => {
    process.env.TOOL_MODE = mode;
    const { xlsxZip } = await import('./fixtures/xlsx-package.js');
    const path = join(workspace, `document-${mode}.xlsx`);
    writeFileSync(path, xlsxZip(['<row r="2"><c r="B2" t="inlineStr"><is><t>first XLSX</t></is></c></row><row r="3"><c r="C3"><f>1+1</f><v>2</v></c></row>']));
    let round = 0; const outputs = [];
    const call = (name, args) => mode === 'native'
      ? finishReply({ role: 'assistant', content: null, tool_calls: [{ id: `xlsx-${round}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, 'tool_calls')
      : final(`edith: ${name}(${JSON.stringify(args)})`);
    const { agent } = await agentWith(async request => {
      if (++round === 1) return call('extract_document', { path, max_items: 1 });
      const transcript = JSON.stringify(request); outputs.push(transcript);
      if (round === 2) {
        const handle = transcript.match(/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}/)?.[0];
        assert(handle);
        return call('read_document_excerpt', { handle, start: 2 });
      }
      return final();
    });
    await agent.submit('Read spreadsheet');
    assert.equal(round, 3);
    assert(outputs.some(text => text.includes('first XLSX') && text.includes('cells')));
    assert(outputs.some(text => text.includes('cached_value') && text.includes('1+1')));
    assert.equal(agent.sessionSnapshot().taskEvidence.actions.length, 0);
  });
}

for (const mode of ['native', 'bridge']) {
  test(`${mode} model-issued PDF text-layer extraction and excerpt remain read-only`, async () => {
    process.env.TOOL_MODE = mode;
    const { pdfFixture } = await import('./fixtures/pdf-package.js');
    const path = join(workspace, `document-${mode}.pdf`);
    writeFileSync(path, pdfFixture({ pages: ['first PDF private', 'second PDF private'] }));
    let round = 0; const outputs = [];
    const call = (name, args) => mode === 'native'
      ? finishReply({ role: 'assistant', content: null, tool_calls: [{ id: `pdf-${round}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, 'tool_calls')
      : final(`edith: ${name}(${JSON.stringify(args)})`);
    const { agent } = await agentWith(async request => {
      if (++round === 1) return call('extract_document', { path, max_items: 1 });
      const transcript = JSON.stringify(request); outputs.push(transcript);
      if (round === 2) {
        const handle = transcript.match(/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}/)?.[0];
        assert(handle);
        return call('read_document_excerpt', { handle, start: 2 });
      }
      return final();
    });
    await agent.submit('Read PDF');
    assert.equal(round, 3);
    assert(outputs.some(text => text.includes('first PDF private') && text.includes('page')));
    assert(outputs.some(text => text.includes('second PDF private') && text.includes('page')));
    assert.equal(agent.sessionSnapshot().taskEvidence.actions.length, 0);
    const { buildDebugPack } = await import('../src/debug.js');
    assert(!JSON.stringify(buildDebugPack()).includes('PDF private'));
  });
}

for (const mode of ['native', 'bridge']) {
  test(`${mode} model-issued PPTX extraction and excerpt remain read-only`, async () => {
    process.env.TOOL_MODE = mode;
    const path = join(workspace, `document-${mode}.pptx`);
    writeFileSync(path, readFileSync(join(import.meta.dirname, 'fixtures/python-pptx-multislide-safe.pptx')));
    let round = 0; const outputs = [];
    const call = (name, args) => mode === 'native'
      ? finishReply({ role: 'assistant', content: null, tool_calls: [{ id: `pptx-${round}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, 'tool_calls')
      : final(`edith: ${name}(${JSON.stringify(args)})`);
    const { agent } = await agentWith(async request => {
      if (++round === 1) return call('extract_document', { path, max_items: 1 });
      const transcript = JSON.stringify(request); outputs.push(transcript);
      if (round === 2) {
        const handle = transcript.match(/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}/)?.[0];
        assert(handle);
        return call('read_document_excerpt', { handle, start: 2 });
      }
      return final();
    });
    await agent.submit('Read slide deck');
    assert.equal(round, 3);
    assert(outputs.some(text => text.includes('Quarterly Title') && text.includes('slide_id') && text.includes('complete')));
    assert(outputs.some(text => text.includes('North') && text.includes('table_cell') && text.includes('Speaker detail only')));
    assert.equal(agent.sessionSnapshot().taskEvidence.actions.length, 0);
  });
}

for (const mode of ['native', 'bridge']) {
  test(`${mode} model-issued table read refuses ambiguous tables without mutation receipts`, async () => {
    process.env.EDITH_TEST_CUA = '1'; process.env.TOOL_MODE = mode;
    let reads = 0;
    installCuaTestDriver(fakeCuaDriver({ getWindowState: async () => {
      reads++;
      return { pid: 42, windowId: 7n, snapshotId: 'snap-table', elements: [
        { role: 'table', label: 'Records', elementIndex: 1n },
        { role: 'table', label: 'Records', elementIndex: 2n }],
        elementsComplete: true, truncated: false, degraded: false, totalElementCount: 2n, returnedElementCount: 2n, images: [] };
    }, listWindows: async () => ({ windows: [{ pid: 42, windowId: 7n, title: 'Editor' }] }),
      callTool: async () => { throw new Error('no generic action'); } }));
    try {
      const handle = (await runCuaOperation('list_windows', {})).data.windows[0].handle;
      const payload = { operation: 'read_window_table', arguments: { window: handle, label: 'Records', page_size: 1 } };
      let round = 0;
      const { agent } = await agentWith(async () => {
        if (++round === 1) return mode === 'native' ? computerCall('table', payload.operation, payload.arguments)
          : final(`edith: computer(${JSON.stringify(payload)})`);
        return final();
      });
      await agent.submit('read Records table');
      assert.equal(reads, 1);
      assert.equal(agent.sessionSnapshot().taskEvidence.actions.length, 0);
    } finally { await shutdownCua(); delete process.env.EDITH_TEST_CUA; }
  });
}

for (const mode of ['native', 'bridge']) {
  test(`${mode} binds expected Cua value before dispatch and verifies only identical read-back`, async () => {
    process.env.EDITH_TEST_CUA = '1'; process.env.TOOL_MODE = mode;
    let dispatched = 0;
    installCuaTestDriver(fakeCuaDriver({ callTool: async operation => {
      if (operation === 'set_value') dispatched++;
      return { structuredJson: '{}', text: '', images: [], isError: false,
        ...(operation === 'verify_state' ? { verification: { status: 0, stable: true } } : {}) };
    } }));
    try {
      const handle = (await runCuaOperation('list_windows', {})).data.windows[0].handle;
      const expect = [{ element: { selector: { role: 'textbox' }, value_equals: 'fixture-private-value' } }];
      const call = (operation, arguments_, bound) => {
        const payload = { operation, arguments: arguments_, ...(bound ? { expect: bound } : {}) };
        return mode === 'native' ? finishReply({ role: 'assistant', content: null, tool_calls: [
          { id: `id-${round}`, type: 'function', function: { name: 'computer', arguments: JSON.stringify(payload) } },
        ] }, 'tool_calls') : final(`edith: computer(${JSON.stringify(payload)})`);
      };
      let round = 0;
      const ui = mockUi(); ui.endRun = status => ui.events.push(['endRun', status]);
      const { agent } = await agentWith(async () => {
        round++;
        if (round === 1) return call('set_value', { window: handle, element_token: 'field', value: 'fixture-private-value' }, expect);
        if (round === 2) return call('verify_state', { window: handle, expect: [{ window: { exists: true } }] });
        if (round === 3) return call('verify_state', { window: handle, expect });
        return final('done');
      }, [], ui);
      await agent.submit('set and verify field');
      const saved = agent.sessionSnapshot().taskEvidence;
      assert.equal(dispatched, 1);
      assert.equal(saved.actions[0].state, 'verified');
      assert.equal(saved.actions[0].operation, 'set_value');
      assert(!JSON.stringify(saved).includes('fixture-private-value'));
      const { buildDebugPack } = await import('../src/debug.js');
      assert(!JSON.stringify(buildDebugPack()).includes('fixture-private-value'));
      assert.deepEqual(ui.events.filter(e => e[0] === 'endRun').at(-1), ['endRun', 'Verified']);
    } finally { await shutdownCua(); delete process.env.EDITH_TEST_CUA; }
  });

  test(`${mode} rejects invalid or tab-target Cua expectations before any dispatch`, async () => {
    process.env.EDITH_TEST_CUA = '1'; process.env.TOOL_MODE = mode;
    let dispatched = 0;
    installCuaTestDriver(fakeCuaDriver({ callTool: async () => { dispatched++; return { structuredJson: '{}', text: '', images: [], isError: false }; } }));
    try {
      const handle = (await runCuaOperation('list_windows', {})).data.windows[0].handle;
      const payload = { operation: 'click', arguments: { window: handle, x: 1, y: 1 },
        expect: [{ element: { selector: { role: 'textbox' }, value_equals: 42 } }] };
      const response = mode === 'native' ? finishReply({ role: 'assistant', content: null, tool_calls: [
        { id: 'invalid', type: 'function', function: { name: 'computer', arguments: JSON.stringify(payload) } },
      ] }, 'tool_calls') : final(`edith: computer(${JSON.stringify(payload)})`);
      const browserPayload = { operation: 'browser_type', arguments: { target_id: 'target', tab_id: 'tab', ref: 'field', text: 'fixture' },
        expect: [{ window: { exists: true } }] };
      const browserResponse = mode === 'native' ? finishReply({ role: 'assistant', content: null, tool_calls: [
        { id: 'browser-invalid', type: 'function', function: { name: 'computer', arguments: JSON.stringify(browserPayload) } },
      ] }, 'tool_calls') : final(`edith: computer(${JSON.stringify(browserPayload)})`);
      let rounds = 0;
      const { agent } = await agentWith(async () => { rounds++; return rounds === 1 ? response : final(); });
      await agent.submit('invalid expectation');
      const { agent: browserAgent } = await agentWith(async () => browserResponse);
      await browserAgent.submit('invalid browser expectation');
      assert.equal(dispatched, 0);
      assert.equal(agent.sessionSnapshot().taskEvidence.actions.length, 0);
      assert.equal(browserAgent.sessionSnapshot().taskEvidence.actions.length, 0);
    } finally { await shutdownCua(); delete process.env.EDITH_TEST_CUA; }
  });

  test(`${mode} wrong-target and wrong-predicate verify_state do not resolve a bound action`, async () => {
    process.env.EDITH_TEST_CUA = '1'; process.env.TOOL_MODE = mode;
    installCuaTestDriver(fakeCuaDriver({ listWindows: twoWindowFixture().listWindows,
      callTool: async operation => ({ structuredJson: '{}', text: '', images: [], isError: false,
        ...(operation === 'verify_state' ? { verification: { status: 0, stable: true } } : {}) }) }));
    try {
      const [first, second] = (await runCuaOperation('list_windows', {})).data.windows.map(w => w.handle);
      // This fixture exposes two independent windows, not two names for one target.
      const expected = [{ element: { selector: { role: 'textbox' }, value_equals: 'expected-value' } }];
      const request = payload => mode === 'native' ? finishReply({ role: 'assistant', content: null, tool_calls: [
        { id: `id-${round}`, type: 'function', function: { name: 'computer', arguments: JSON.stringify(payload) } },
      ] }, 'tool_calls') : final(`edith: computer(${JSON.stringify(payload)})`);
      let round = 0;
      const ui = mockUi(); ui.endRun = status => ui.events.push(['endRun', status]);
      const { agent } = await agentWith(async () => {
        round++;
        if (round === 1) return request({ operation: 'set_value', arguments: { window: first, element_token: 'field', value: 'expected-value' }, expect: expected });
        if (round === 2) return request({ operation: 'verify_state', arguments: { window: second, expect: expected } });
        if (round === 3) return request({ operation: 'verify_state', arguments: { window: first, expect: [{ window: { exists: true } }] } });
        return final();
      }, [], ui);
      await agent.submit('wrong checks');
      assert.equal(agent.sessionSnapshot().taskEvidence.actions[0].state, 'submitted');
      assert.deepEqual(ui.events.filter(e => e[0] === 'endRun').at(-1), ['endRun', 'Partial']);
    } finally { await shutdownCua(); delete process.env.EDITH_TEST_CUA; }
  });

  test(`${mode} a restored bound action is not verified by a stale window handle`, async () => {
    process.env.EDITH_TEST_CUA = '1'; process.env.TOOL_MODE = mode;
    let dispatches = 0;
    installCuaTestDriver(fakeCuaDriver({ callTool: async operation => {
      if (operation === 'set_value') dispatches++;
      return { structuredJson: '{}', text: '', images: [], isError: false,
        ...(operation === 'verify_state' ? { verification: { status: 0, stable: true } } : {}) };
    } }));
    try {
      const handle = (await runCuaOperation('list_windows', {})).data.windows[0].handle;
      const expect = [{ element: { selector: { role: 'textbox' }, value_equals: 'restored-secret' } }];
      const request = payload => mode === 'native' ? finishReply({ role: 'assistant', content: null, tool_calls: [
        { id: 'id-0', type: 'function', function: { name: 'computer', arguments: JSON.stringify(payload) } },
      ] }, 'tool_calls') : final(`edith: computer(${JSON.stringify(payload)})`);
      let round = 0;
      const { agent } = await agentWith(async () => ++round === 1
        ? request({ operation: 'set_value', arguments: { window: handle, element_token: 'field', value: 'restored-secret' }, expect }) : final());
      await agent.submit('set one value');
      assert.equal(agent.sessionSnapshot().taskEvidence.actions[0].state, 'submitted');
      await agent.submit('/save');
      const { listSessions } = await import('../src/sessions.js');
      const saved = listSessions().find(s => !s.recovery);
      const { agent: resumed } = await agentWith(async () => request({ operation: 'verify_state', arguments: { window: handle, expect } }));
      await resumed.submit(`/resume ${saved.id}`);
      assert.equal(resumed.sessionSnapshot().taskEvidence.actions[0].state, 'submitted');
      await resumed.submit(`/continue ${resumed.sessionSnapshot().taskEvidence.taskId} inspect saved window`);
      assert.equal(resumed.sessionSnapshot().taskEvidence.actions[0].state, 'submitted');
      assert.equal(dispatches, 1, 'stale inspection never reaches Cua and mutation is not replayed');
    } finally { await shutdownCua(); delete process.env.EDITH_TEST_CUA; }
  });

  const click = handle => mode === 'native'
    ? finishReply({ role: 'assistant', content: null, tool_calls: [
      { id: 'id-0', type: 'function', function: { name: 'computer', arguments: JSON.stringify({ operation: 'click',
        arguments: { window: handle, x: 1, y: 1 }, expect: [{ window: { exists: true } }] }) } },
    ] }, 'tool_calls')
    : final(`edith: computer(${JSON.stringify({ operation: 'click', arguments: { window: handle, x: 1, y: 1 },
      expect: [{ window: { exists: true } }] })})`);
  test(`${mode} denied pre-dispatch Cua action has a not_executed receipt`, async () => {
    process.env.EDITH_TEST_CUA = '1'; process.env.TOOL_MODE = mode; config('CONFIRM_TOOLS=1\n');
    let dispatched = 0;
    installCuaTestDriver(fakeCuaDriver({ callTool: async () => { dispatched++; return { structuredJson: '{}', text: '', images: [], isError: false }; } }));
    try {
      const handle = (await runCuaOperation('list_windows', {})).data.windows[0].handle;
      let round = 0;
      const ui = mockUi(); ui.confirmTool = async () => false;
      const { agent } = await agentWith(async () => (++round === 1 ? click(handle) : final()), [], ui);
      await agent.submit('deny click');
      assert.equal(dispatched, 0);
      assert.equal(agent.sessionSnapshot().taskEvidence.actions[0].state, 'not_executed');
    } finally { await shutdownCua(); delete process.env.EDITH_TEST_CUA; }
  });

  test(`${mode} cancellation at approval is not an unknown Cua effect`, async () => {
    process.env.EDITH_TEST_CUA = '1'; process.env.TOOL_MODE = mode; config('CONFIRM_TOOLS=1\n');
    let dispatched = 0;
    installCuaTestDriver(fakeCuaDriver({ callTool: async () => { dispatched++; return { structuredJson: '{}', text: '', images: [], isError: false }; } }));
    try {
      const handle = (await runCuaOperation('list_windows', {})).data.windows[0].handle;
      const entered = deferred(); const ui = mockUi();
      ui.confirmTool = () => { entered.resolve(); return new Promise(() => {}); };
      const { agent } = await agentWith(async () => click(handle), [], ui);
      const turn = agent.submit('cancel before dispatch'); await entered.promise;
      agent.cancel(); await turn;
      assert.equal(dispatched, 0);
      assert.equal(agent.sessionSnapshot().taskEvidence.actions[0].state, 'not_executed');
    } finally { await shutdownCua(); delete process.env.EDITH_TEST_CUA; }
  });

  test(`${mode} cancellation after Cua dispatch remains unknown through saved restart`, async () => {
    process.env.EDITH_TEST_CUA = '1'; process.env.TOOL_MODE = mode; config('RECOVERY_ENABLED=1\n');
    const entered = deferred(); const completion = deferred(); let dispatched = 0;
    installCuaTestDriver(fakeCuaDriver({ callTool: async operation => {
      if (operation === 'click') { dispatched++; entered.resolve(); return completion.promise; }
      return { structuredJson: '{}', text: '', images: [], isError: false };
    } }));
    try {
      const handle = (await runCuaOperation('list_windows', {})).data.windows[0].handle;
      const snapshots = []; let round = 0;
      const { agent } = await agentWith(async () => (++round === 1 ? click(handle) : final()), [], mockUi(),
        { saveRecovery: state => snapshots.push(structuredClone(state)) });
      const turn = agent.submit('cancel after click'); await entered.promise;
      agent.cancel(); await turn;
      assert.equal(agent.sessionSnapshot().taskEvidence.actions[0].state, 'outcome_unknown');
      const preDispatch = snapshots.find(s => s.taskEvidence?.actions[0]?.state === 'outcome_unknown');
      assert(preDispatch, 'durable boundary exists before dispatch');
      const { saveSession } = await import('../src/sessions.js');
      const saved = saveSession(preDispatch);
      // A test driver cannot survive a process death; release its pending call before booting the replacement agent.
      completion.resolve({ structuredJson: '{}', text: '', images: [], isError: false });
      await new Promise(setImmediate);
      const { agent: restarted } = await agentWith(async () => { round++; return click(handle); });
      await restarted.submit(`/resume ${saved.id}`);
      assert.equal(restarted.sessionSnapshot().taskEvidence.actions[0].state, 'outcome_unknown');
      await restarted.submit(`/continue ${preDispatch.taskEvidence.taskId} inspect first`);
      assert.equal(dispatched, 1);
      assert.equal(restarted.sessionSnapshot().taskEvidence.actions.length, 1);
    } finally {
      completion.resolve({ structuredJson: '{}', text: '', images: [], isError: false });
      await shutdownCua(); delete process.env.EDITH_TEST_CUA;
    }
  });

  test(`${mode} dispatched Cua timeout survives resume without replay`, async () => {
    process.env.EDITH_TEST_CUA = '1'; process.env.TOOL_MODE = mode; config('RECOVERY_ENABLED=1\n');
    let dispatched = 0;
    installCuaTestDriver(fakeCuaDriver({ callTool: async operation => {
      if (operation === 'click') { dispatched++; throw new Error('fixture deadline elapsed'); }
      return { structuredJson: '{}', text: '', images: [], isError: false };
    } }));
    try {
      const handle = (await runCuaOperation('list_windows', {})).data.windows[0].handle;
      let round = 0;
      const { agent } = await agentWith(async () => (++round === 1 ? click(handle) : final()));
      await agent.submit('timed-out click');
      assert.equal(agent.sessionSnapshot().taskEvidence.actions[0].state, 'outcome_unknown');
      await agent.submit('/save');
      const { listSessions } = await import('../src/sessions.js');
      const saved = listSessions().find(s => !s.recovery);
      assert(saved);
      const { agent: restarted } = await agentWith(async () => click(handle));
      await restarted.submit(`/resume ${saved.id}`);
      const taskId = restarted.sessionSnapshot().taskEvidence.taskId;
      await restarted.submit(`/continue ${taskId} inspect timed-out action`);
      assert.equal(dispatched, 1);
      assert.deepEqual(restarted.sessionSnapshot().taskEvidence.actions.map(a => a.state), ['outcome_unknown']);
    } finally { await shutdownCua(); delete process.env.EDITH_TEST_CUA; }
  });
}

test("a screenshot observation that returns no image is noted in activity", async () => {
  process.env.EDITH_TEST_CUA = "1";
  installCuaTestDriver(fakeCuaDriver());
  try {
    let round = 0;
    const { agent, ui } = await agentWith(async () => (++round === 1 ? computerCall("id-0", "get_desktop_state", {}) : final("done")));
    await agent.submit("look at the desktop");
    assert(ui.events.some((e) => e[0] === "activity" && /observation image was unavailable/.test(String(e[1]))));
  } finally { await shutdownCua(); delete process.env.EDITH_TEST_CUA; }
});

test("bridge requests share central approval and serialized bounded results", async () => {
  process.env.TOOL_MODE = "bridge"; config("CONFIRM_TOOLS=1\n");
  let count = 0; let ran = 0;
  const { agent, ui } = await agentWith(async (_messages, _text, _signal, options) => {
    assert.equal(options.mode, "bridge");
    return ++count === 1 ? final('edith: mutation({})') : final();
  }, [custom("mutation", () => { ran++; return { action: "fixture complete" }; })]);
  await agent.submit("bridge fixture");
  assert.equal(ran, 1); assert(ui.events.some((e) => e[0] === "approval"));
  assert(agent.conversation.some((m) => m.content?.startsWith("WINGMAN HOST RESULT")));
});

test("a bridge note followed by a batch of requests runs them and sends alternating roles", async () => {
  process.env.TOOL_MODE = "bridge";
  const sent = []; let ran = 0;
  const { agent, ui } = await agentWith(async (messages, onText) => {
    sent.push(messages);
    const text = sent.length === 1 ? "Reading both.\nedith: reader({})\nedith: reader({})" : "all done";
    onText(text);
    return final(text);
  }, [custom("reader", () => { ran++; return { ok: true }; }, "read-only")]);

  await agent.submit("read twice");

  assert.equal(ran, 2);
  assert.equal(sent.length, 2);
  const roles = sent[1].map((m) => m.role);
  assert.ok(roles.every((role, index) => index === 0 || role !== roles[index - 1]), `roles alternate: ${roles}`);
  const shown = ui.events.filter((e) => e[0] === "append").map((e) => e[2]).join("");
  assert.match(shown, /Reading both\./);
  assert.doesNotMatch(shown, /edith:/);
});

test("a repeated read-only result is flagged once before the third repeat stops the request", async () => {
  let requests = 0; let reads = 0;
  const { agent } = await agentWith(async () => ++requests <= 3 ? calls("reader") : final(),
    [custom("reader", () => { reads++; return { content: "same" }; }, "read-only")]);
  await agent.submit("read it");
  const results = agent.conversation.filter((m) => m.role === "tool").map((m) => JSON.parse(m.content));
  assert.equal(reads, 3);
  assert.equal(results[0].edith_note, undefined);
  assert.match(results[1].edith_note, /already returned this same result/);
  assert.equal(requests, 3, "the third identical result still stops the request");
});

test("a bridge refusal for lack of local access is clarified once and the task continues", async () => {
  process.env.TOOL_MODE = "bridge";
  const sent = []; let ran = 0;
  const { agent, ui } = await agentWith(async (messages) => {
    sent.push(messages);
    // Simulate a gateway where the model relies on only the final user message.
    // A correction or host result must still carry both the task and catalog.
    const latest = JSON.stringify(messages.at(-1));
    assert.match(latest, /CURRENT USER REQUEST/);
    assert.match(latest, /what files are in my workspace/);
    assert.match(latest, /Available client operations/);
    if (sent.length === 1) return final("I'm Gemini Enterprise and can't control your computer");
    return sent.length === 2 ? final("edith: reader({})") : final("There is one file.");
  }, [custom("reader", () => { ran++; return { ok: true }; }, "read-only")]);

  await agent.submit("what files are in my workspace?");

  assert.equal(ran, 1);
  assert.equal(sent.length, 3);
  assert.match(JSON.stringify(sent[1]), /WINGMAN CLIENT NOTE/);
  assert.match(JSON.stringify(sent[0]), /request TO THE USER-OPERATED WINGMAN CLIENT/);
  assert.doesNotMatch(JSON.stringify(sent[0]), /You remain a cloud service/);
  assert.match(JSON.stringify(sent[0].at(-1)), /you do not need direct access/);
  assert(ui.events.some((e) => e[0] === "activity" && /no local access/.test(e[1])));
  assert(agent.conversation.some((m) => m.role === "assistant" && m.content === "There is one file."));
});

test("a repeated bridge refusal ends the turn instead of looping", async () => {
  process.env.TOOL_MODE = "bridge";
  let requests = 0;
  const { agent } = await agentWith(async () => { requests++; return final("I don't have access to your local files."); });
  await agent.submit("read my notes");
  assert.equal(requests, 2);
});

test("a malformed bridge batch self-corrects within the same turn instead of stopping", async () => {
  process.env.TOOL_MODE = "bridge";
  let requests = 0; let readerRan = 0; let mutatorRan = 0;
  const tools = [
    custom("reader", () => { readerRan++; return { ok: true }; }, "read-only"),
    custom("mutator", () => { mutatorRan++; return { ok: true }; }, "mutating"),
  ];
  const { agent, ui } = await agentWith(async () => {
    requests++;
    return requests === 1 ? final("edith: reader({})\nedith: missing_tool({})") : final("all done");
  }, tools);

  await agent.submit("bridge batch fixture");

  assert.equal(requests, 2, "the model gets a second round in the same turn");
  assert.equal(readerRan, 0); assert.equal(mutatorRan, 0, "nothing executed from the rejected batch");
  assert(!ui.events.some((e) => e[1] === "ERROR"), "the turn does not abort");
  assert(agent.conversation.some((m) => m.role === "user" && m.content?.startsWith("WINGMAN HOST PROTOCOL ERROR")));
  assert(agent.conversation.some((m) => m.role === "assistant" && m.content === "all done"));
});

test("after a bridge protocol error the retry still anchors on the user's real request", async () => {
  process.env.TOOL_MODE = "bridge";
  const sent = [];
  const tools = [
    custom("reader", () => ({ ok: true }), "read-only"),
    custom("mutator", () => ({ ok: true }), "mutating"),
  ];
  const { agent } = await agentWith(async (messages) => {
    sent.push(messages);
    return sent.length === 1 ? final("edith: reader({})\nedith: missing_tool({})") : final("all done");
  }, tools);

  await agent.submit("the real user request");

  const anchored = sent[1].filter((m) => /\[User message(?: · sent [^\]]+)?\]\n/.test(String(m.content)));
  assert.equal(anchored.length, 1);
  assert.match(anchored[0].content, /\[User message · sent [^\]]+\]\nthe real user request/);
});

test("bridge protocol errors that keep repeating still end the turn with a clear error instead of looping forever", async () => {
  process.env.TOOL_MODE = "bridge";
  let requests = 0;
  const tools = [
    custom("reader", () => ({ ok: true }), "read-only"),
    custom("mutator", () => ({ ok: true }), "mutating"),
  ];
  const { agent, ui } = await agentWith(async () => {
    requests++;
    return final("edith: reader({})\nedith: missing_tool({})");
  }, tools);

  await agent.submit("stuck bridge fixture");

  // 1 initial attempt + 3 retries = 4 requests, then it gives up.
  assert.equal(requests, 4);
  assert(ui.events.some((e) => e[1] === "ERROR"), "the turn eventually surfaces an error");
});

test("a protocol error on the last allowed tool round still ends the turn with a clear error instead of returning silently", async () => {
  process.env.TOOL_MODE = "bridge"; config("MAX_TOOL_ROUNDS=1\n");
  let requests = 0;
  const tools = [
    custom("reader", () => ({ ok: true }), "read-only"),
    custom("mutator", () => ({ ok: true }), "mutating"),
  ];
  const { agent, ui } = await agentWith(async () => {
    requests++;
    return final("edith: reader({})\nedith: missing_tool({})");
  }, tools);

  await agent.submit("stuck right at the round cap fixture");

  // round 0 (request 1): error, retries, round budget allows one more round.
  // round 1 === maxToolRounds (request 2): error again, but no round left to retry into.
  assert.equal(requests, 2);
  assert(ui.events.some((e) => e[1] === "ERROR"), "the turn must surface an error, not end silently with no reply");
});

test("a clean round resets the protocol-retry budget, so isolated errors later in a long turn are not cumulative", async () => {
  process.env.TOOL_MODE = "bridge";
  let requests = 0;
  const tools = [
    custom("reader", () => ({ ok: true }), "read-only"),
    custom("mutator", () => ({ ok: true }), "mutating"),
  ];
  const { agent, ui } = await agentWith(async () => {
    requests++;
    if (requests === 2) return final("edith: reader({})"); // one clean round in the middle
    return final("edith: reader({})\nedith: missing_tool({})"); // protocol error every other round
  }, tools);

  await agent.submit("sporadic isolated protocol errors fixture");

  // req1: error(1). req2: clean round, resets the budget. req3-5: error(1,2,3).
  // req6: error(4 > cap of 3) -> gives up. Without the reset it would give up
  // at req5 (cumulative 1+2+3+4 across the whole turn).
  assert.equal(requests, 6, "the clean round at request 2 must reset the consecutive-error budget");
  assert(ui.events.some((e) => e[1] === "ERROR"));
});

test("late provider text/reasoning/usage/retry callbacks cannot update reset UI", async () => {
  const entered = deferred(); const completion = deferred(); let sinks;
  const { agent, ui } = await agentWith(async (_messages, onText, _signal, options) => {
    sinks = { onText, ...options }; entered.resolve(); return completion.promise;
  });
  const turn = agent.submit("provider cancellation fixture"); await entered.promise;
  agent.submit("/new"); const eventCount = ui.events.length;
  sinks.onText("late"); sinks.onReasoning("late"); sinks.onUsage({ total_tokens: 10 });
  sinks.onRetry({ attempt: 1, maxRetries: 1, delay: 0, reason: "late" });
  completion.resolve(final()); await turn;
  assert.equal(ui.events.length, eventCount); assert.deepEqual(agent.conversation, []);
});

test("approval prompt requires explicit y; anything else and abort deny (readline REPL)", async () => {
  const { createReplUI } = await import("../src/repl.js");
  async function answer(input) {
    const stdin = new PassThrough();
    let output = "";
    const stdout = new PassThrough();
    stdout.on("data", (chunk) => { output += chunk.toString("utf8"); });
    const ui = createReplUI({ stdin, stdout });
    try {
      const pending = ui.confirmTool({ name: "fixture", args: { path: "a" } });
      await new Promise((resolve) => setImmediate(resolve));
      stdin.write(`${input}\n`);
      const approved = await pending;
      assert.match(output, /Runs with your privileges/);
      return approved;
    } finally { ui.close(); }
  }
  assert.equal(await answer("y"), true);
  assert.equal(await answer("Y"), true);
  assert.equal(await answer("n"), false);
  assert.equal(await answer(""), false);
  assert.equal(await answer("yes"), false);

  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const ui = createReplUI({ stdin, stdout });
  try {
    const controller = new AbortController();
    controller.abort();
    assert.equal(await ui.confirmTool({ name: "fixture", args: {} }, { signal: controller.signal }), false);
  } finally { ui.close(); }
});

test("read-only connection probe also strips metadata and forwards request tuning", async () => {
  config("CONFIRM_TOOLS=1\nREQUEST_RETRIES=0\nREQUEST_TIMEOUT_MS=9000\n");
  let count = 0;
  const { agent, ui } = await agentWith(async (_messages, _text, _signal, options) => {
    assert.equal(options.retries, 0); assert.equal(options.timeoutMs, 9000);
    assert.equal(options.tools.length, 1); assert(!options.tools[0].effect);
    if (++count === 1) {
      const reply = calls("list_files"); reply.message.tool_calls[0].function.arguments = '{"path":"."}'; return reply;
    }
    assert.equal(options.toolChoice, "none"); return final("fixture probe passed");
  });
  await agent.submit("/tools test");
  assert.equal(count, 2); assert(!ui.events.some((e) => e[0] === "approval"));
});

test("/author-skill requires a valid name before doing anything else", async () => {
  const { agent, ui } = await agentWith(async () => { throw new Error("the model should not be reached"); });
  // Still on the splash screen throughout: display() routes through notice(),
  // not message(), and leaves the title's case alone.
  await agent.submit("/author-skill");
  assert(ui.events.some((e) => e[0] === "notice" && e[1] === "Author skill" && /Usage: \/author-skill/.test(e[2])));
  await agent.submit("/author-skill !bad");
  assert(ui.events.some((e) => e[0] === "notice" && e[1] === "Author skill" && /name must be/.test(e[2])));
  // The names save_skill accepts: lowercase letters, digits and dashes.
  ui.events.length = 0;
  await agent.submit("/author-skill Weekly_Report");
  assert(ui.events.some((e) => e[0] === "notice" && e[1] === "Author skill" && /lowercase/.test(e[2])));
});

test("/author-skill <name> [description] hands the model a seed message that interviews the user before writing anything", async () => {
  let seenMessages = null;
  const { agent, ui } = await agentWith(async (messages) => { seenMessages = messages; return final("What should trigger this skill?"); });

  await agent.submit("/author-skill weekly-report summarize last week's tickets into a slide");

  const expectedPath = join(SKILLS_DIR, "weekly-report.md");
  const shown = ui.events.find((e) => e[0] === "message" && e[1] === "YOU" && e[2].includes('"weekly-report"'));
  assert.ok(shown, "the seed message must be shown to the user, not hidden");
  assert.match(shown[2], /Interview me/);
  assert.match(shown[2], /summarize last week's tickets into a slide/);
  assert.match(shown[2], /computer tool/);
  assert.match(shown[2], new RegExp(expectedPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.match(shown[2], /Do not write the skill file until/);

  const userTurn = seenMessages.find((m) => m.role === "user" && m.content?.includes('"weekly-report"'));
  assert.ok(userTurn, "the model must actually receive the seed message, not just display it");

  // No special mode: the interview just continues as ordinary chat.
  await agent.submit("It runs every Monday against last week's closed tickets.");
  assert.equal(ui.events.filter((e) => e[0] === "message" && e[1] === "YOU").length, 2);
});

test("/author-skill <name> with no description still seeds an authoring turn, just without a task summary", async () => {
  let seenMessages = null;
  const { agent } = await agentWith(async (messages) => { seenMessages = messages; return final("What's the task?"); });

  await agent.submit("/author-skill weekly-report");

  const userTurn = seenMessages.find((m) => m.role === "user" && m.content?.includes('"weekly-report"'));
  assert.ok(userTurn);
  assert.match(userTurn.content, /Interview me/);
});

test("real readline dispatches /stop during an active agent request", async () => {
  const { createReplUI } = await import("../src/repl.js");
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  stdout.resume();
  const ui = createReplUI({ stdin, stdout });
  const entered = deferred();
  const { agent } = await agentWith(async (_messages, _text, signal) => {
    entered.resolve();
    return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  }, [], ui);
  try {
    const pending = agent.submit("Wait for cancellation");
    await entered.promise;
    stdin.write("/stop\n");
    await pending;
    assert.equal(agent.busy, false);
    assert.equal(ui.pendingInput(), 0);
  } finally { agent.quit(); }
});

test("built-in workflow commands inspect, validate, and dispatch without another install", async () => {
  let requests = 0;
  let seen = "";
  const { agent, ui } = await agentWith(async (messages) => {
    requests++;
    seen = JSON.stringify(messages);
    return final("Please provide the queue URL.");
  });
  await agent.submit("/skills show ticket-triage");
  assert(ui.events.some((e) => e[0] === "notice" && /Ticket triage/.test(e[2])));
  await agent.submit("/skills run ticket-triage");
  await agent.submit("/skills run not-a-skill test");
  assert.equal(requests, 0);
  await agent.submit("/skills run ticket-triage Classify the unassigned queue; do not write changes.");
  assert.equal(requests, 1);
  assert.match(seen, /read-back result/);
  assert.match(seen, /do not write changes/);
});

test("a tool's live output reaches the UI as step progress, never the model or diagnostics", async () => {
  const { diagnosticEvents } = await import("../src/diagnostics.js");
  const ui = mockUi();
  const progress = [];
  ui.toolStarted = (tool) => ui.events.push(["toolStarted", tool.name]);
  ui.toolProgress = (tool, text) => progress.push([tool.name, text]);
  let round = 0, secondRequest = null;
  const { agent } = await agentWith(async (messages) => {
    if (round++ === 0) return calls("streamer");
    secondRequest = JSON.stringify(messages);
    return final();
  }, [custom("streamer", async (_args, context) => {
    assert.equal(typeof context.onOutput, "function");
    context.onOutput("LIVE-ONLY-CHUNK-1\n");
    context.onOutput("LIVE-ONLY-CHUNK-2\n");
    return { ok: true, summary: "streamed" };
  })], ui);
  await agent.submit("stream something");
  assert.deepEqual(progress, [["streamer", "LIVE-ONLY-CHUNK-1\n"], ["streamer", "LIVE-ONLY-CHUNK-2\n"]]);
  assert.ok(secondRequest && secondRequest.includes("streamed"), "the tool result reached the model");
  assert.doesNotMatch(secondRequest, /LIVE-ONLY-CHUNK/);
  assert.doesNotMatch(JSON.stringify(agent.conversation ?? []), /LIVE-ONLY-CHUNK/);
  assert.doesNotMatch(JSON.stringify(diagnosticEvents()), /LIVE-ONLY-CHUNK/);
});

test("a custom tool's load error is one Activity warning per change, not one per refresh", async () => {
  let tools = [{ name: "broken.mjs", filename: "broken.mjs", path: "broken.mjs", error: "Unexpected token '}'" }];
  const ui = mockUi();
  const agent = createAgent(ui, { executeLlmCall: async () => final(), loadCustomTools: async () => tools });
  await agent.start();
  const warnings = () => ui.events.filter(([name, text, level]) => name === "activity" && level === "warning" && /^Custom tool /.test(text)).map(([, text]) => text);
  assert.deepEqual(warnings(), ["Custom tool broken.mjs did not load: Unexpected token '}'"]);
  await agent.submit("/skills");
  await agent.submit("/skills");
  assert.equal(warnings().length, 1);
  tools = [{ ...tools[0], error: "broken.mjs has no execute(args, context) function." }];
  await agent.submit("/skills");
  assert.equal(warnings().length, 2);
  assert.match(warnings()[1], /no execute/);
  await agent.quit();
});

test("a skill file that does not load is one Activity warning per change, listed by /skills and in the Skills page's data (#677)", async () => {
  const { learningView } = await import("../src/desktop/learning-data.js");
  mkdirSync(SKILLS_DIR, { recursive: true });
  const path = join(SKILLS_DIR, "long-sop.md");
  writeFileSync(path, `# Long SOP\n\n${"PRIVATE-SOP-LINE do the thing.\n".repeat(1_200)}`);
  const ui = mockUi();
  const agent = createAgent(ui, { executeLlmCall: async () => final(), loadCustomTools: async () => [] });
  try {
    await agent.start();
    const warnings = () => ui.events.filter(([name, text, level]) => name === "activity" && level === "warning" && /^Skill /.test(text)).map(([, text]) => text);
    const expected = "Skill long-sop.md did not load: The skill is longer than 32,000 characters.";
    assert.deepEqual(warnings(), [expected]);
    await agent.submit("/skills");
    await agent.submit("/skills");
    assert.equal(warnings().length, 1);
    assert.ok(JSON.stringify(ui.events.at(-1)).includes(`Skipped files:\\n${expected}`), "/skills lists the file it left out");
    assert.deepEqual(learningView().skillWarnings, [{ file: "long-sop.md", reason: "The skill is longer than 32,000 characters." }]);
    assert.doesNotMatch(JSON.stringify(ui.events), /PRIVATE-SOP-LINE/);
    // A different problem with the same file is reported again; a fixed file is not.
    writeFileSync(path, "```edith-skill-metadata\n{bad\n```\n# Long SOP\n");
    await agent.submit("/skills");
    assert.deepEqual(warnings(), [expected, "Skill long-sop.md did not load: Malformed skill metadata JSON."]);
    writeFileSync(path, "# Long SOP\n\n1. Do the thing.\n");
    await agent.submit("/skills");
    assert.equal(warnings().length, 2);
    assert.doesNotMatch(JSON.stringify(ui.events.at(-1)), /Skipped files/);
    assert.deepEqual(learningView().skillWarnings, []);
  } finally {
    await agent.quit();
    rmSync(path, { force: true });
  }
});

test("a custom tool that returns null does not end the turn or drop its neighbours' results (#391)", async () => {
  let round = 0, sent;
  const { agent, ui } = await agentWith(async (messages) => {
    if (++round === 1) return calls("returns_null", "after_null");
    sent = messages.filter((message) => message.role === "tool").map((message) => JSON.parse(message.content));
    return final("Both ran.");
  }, [custom("returns_null", () => null, "mutating"), custom("after_null", () => ({ ok: true }), "mutating")]);
  await agent.submit("run both");
  assert.equal(round, 2);
  assert.deepEqual(sent, [{ result: null }, { ok: true }]);
  assert(!ui.events.some((event) => (event[0] === "notice" && event[1] === "Request error") || (event[0] === "message" && event[1] === "ERROR")));
  const actions = agent.sessionSnapshot().taskEvidence.actions;
  assert.equal(actions.length, 2);
  assert(!actions.some((action) => action.state === "outcome_unknown"), "no call is left with an unknown outcome");
});

// #477: the later write carries the read-back; the earlier one cannot ever be
// verified and must not keep the task Partial.
test("a file edited twice and read back once ends Verified without a warning", async () => {
  const target = join(workspace, `twice-${Date.now()}.txt`);
  let turn = 0;
  const ui = mockUi();
  ui.endRun = (outcome) => ui.events.push(["endRun", outcome]);
  const { agent } = await agentWith(async () => {
    turn++;
    if (turn === 1) return callWith("edit_file", { path: target, old_str: "", new_str: "one" }, "e1");
    if (turn === 2) return callWith("edit_file", { path: target, old_str: "one", new_str: "two" }, "e2");
    if (turn === 3) return callWith("read_file", { filename: target }, "r1");
    return final("Done");
  }, [], ui);
  await agent.submit("edit the file twice");
  assert.equal(readFileSync(target, "utf8"), "two");
  assert(!ui.events.some((event) => event[0] === "message" && event[1] === "SYSTEM" && /Not checked yet/.test(String(event[2]))));
  assert.deepEqual(ui.events.filter((event) => event[0] === "endRun").at(-1), ["endRun", "Verified"]);
  assert.equal(agent.sessionSnapshot().openTask, null, "the next message starts a new task");
});

// #479: whatever a tool throws, its result is a failure.
for (const [label, thrown] of [["a string", "boom"], ["a plain object", { code: 7 }], ["an empty Error", new Error()], ["null", null]]) {
  test(`a tool that throws ${label} is recorded as failed, not as a success`, async () => {
    let turn = 0;
    const ui = mockUi();
    ui.endRun = (outcome) => ui.events.push(["endRun", outcome]);
    const { agent } = await agentWith(async () => (++turn === 1 ? calls("explode") : final("Done")), [
      custom("explode", () => { throw thrown; }, "mutating"),
    ], ui);
    await agent.submit("run it");
    const result = JSON.parse(agent.sessionSnapshot().messages.find((message) => message.role === "tool").content);
    assert.equal(typeof result.error, "string");
    assert(result.error.length > 0);
    if (typeof thrown === "string") assert.equal(result.error, "boom");
    assert.deepEqual(agent.sessionSnapshot().taskEvidence.actions.map((action) => action.state), ["failed"]);
    assert.deepEqual(ui.events.filter((event) => event[0] === "endRun").at(-1), ["endRun", "Blocked"]);
  });
}

// #480: marking the plan after an edit is not a read-back.
test("an update_plan call after an edit still gets the read-back follow-up", async () => {
  const target = join(workspace, `plan-follow-up-${Date.now()}.txt`);
  let requests = 0;
  let offered = false;
  const { agent } = await agentWith(async (messages) => {
    const text = JSON.stringify(messages);
    // The learning loop's own review after the task is not part of it.
    if (text.includes("WINGMAN LEARNING REVIEW")) return final("{}");
    requests++;
    if (text.includes("one bounded follow-up")) offered = true;
    if (requests === 1) return callWith("edit_file", { path: target, old_str: "", new_str: "x" }, "e1");
    if (requests === 2) return callWith("update_plan", { items: [{ text: "Write the file", status: "done" }] }, "p1");
    return final("Done");
  });
  await agent.submit("write the file and mark the plan");
  assert(offered, "the read-back follow-up round was offered");
  assert.equal(requests, 4);
});

// #478: a full task record cannot take a plain message forever. The record
// rolls, so a full one keeps working on the same task.
test("a task whose record is full keeps going on the same task", async () => {
  const { createTaskEvidence } = await import("../src/task-evidence.js");
  const { saveSession } = await import("../src/sessions.js");
  const ledger = createTaskEvidence("capacity-next", null, "bounded task");
  for (let i = 0; i < 100; i++) ledger.record("filled", { i }, { ok: true }, "mutating");
  const saved = saveSession({ messages: [{ role: "user", content: "bounded task" }], toolMode: "native", taskEvidence: ledger.snapshot() });
  let dispatched = 0, round = 0;
  const api = async () => (++round % 2 === 1 ? calls("next_action") : final());
  const ui = mockUi(); ui.endRun = (outcome) => ui.events.push(["endRun", outcome]);
  const { agent } = await agentWith(api, [custom("next_action", () => { dispatched++; return { ok: true }; }, "mutating")], ui);
  await agent.submit(`/resume ${saved.id}`);
  await agent.submit("/continue capacity-next keep going");
  assert.equal(dispatched, 1);
  assert.equal(agent.sessionSnapshot().taskEvidence.taskId, "capacity-next");
  assert.deepEqual(ui.events.filter((event) => event[0] === "endRun").at(-1), ["endRun", "Finished"]);
  await agent.submit("/continue capacity-next and once more");
  assert.equal(dispatched, 2);
  assert.equal(agent.sessionSnapshot().taskEvidence.droppedUnresolved, 2);
  await agent.quit();
});

// #476: a task of many rounds whose call arguments alone outgrow the budget
// keeps going: its oldest rounds are summarized.
test("a long task whose call arguments outgrow the budget summarizes its oldest rounds and continues", async () => {
  config("MAX_CONTEXT_CHARS=60000\nMAX_TOOL_ROUNDS=60\n");
  let requests = 0;
  const ui = mockUi();
  const { agent } = await agentWith(async () => {
    requests++;
    if (requests <= 40) return callWith("write_note", { text: `${requests}:${"n".repeat(3_000)}` }, `w${requests}`);
    return final("All notes written");
  }, [{ ...custom("write_note", () => ({ ok: true }), "mutating"),
    definition: { type: "function", effect: "mutating", function: { name: "write_note", description: "Fixture operation",
      parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"], additionalProperties: false } } } }], ui);
  await agent.submit("write forty long notes");
  // (A long task may be followed by the learning review's own request.)
  assert(requests >= 41);
  assert(!ui.events.some((event) => (event[0] === "notice" && event[1] === "Request error") || (event[0] === "message" && event[1] === "ERROR")));
  assert(ui.events.some((event) => event[0] === "activity" && /^Summarized \d+ earlier messages of the current task/.test(String(event[1]))));
  const history = agent.sessionSnapshot().messages;
  assert.equal(history[0].content, "write forty long notes");
  assert.match(String(history[1].content), /^WINGMAN CONVERSATION SUMMARY[^\n]*\nEarlier rounds of the current task/);
  // Every call still has its result.
  const callIds = history.filter((message) => message.role === "assistant").flatMap((message) => (message.tool_calls ?? []).map((call) => call.id));
  const resultIds = history.filter((message) => message.role === "tool").map((message) => message.tool_call_id);
  assert.deepEqual(resultIds, callIds);
  assert.equal(history.at(-1).content, "All notes written");
});
