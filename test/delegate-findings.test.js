import test from 'node:test';
import assert from 'node:assert/strict';
import { runDelegateTask } from '../src/delegate.js';
import { TOOL_DEFINITIONS } from '../src/tool-definitions.js';
import { finishReply } from '../src/api.js';

const call = (...names) => finishReply({ role: 'assistant', content: null, tool_calls: names.map((name, i) => ({ id: `id-${i}`, type: 'function', function: { name, arguments: JSON.stringify({ filename: `${name}.txt` }) } })) }, 'tool_calls');
const final = (body) => finishReply({ role: 'assistant', content: JSON.stringify(body) }, 'stop');
const finding = (value, refs = ['read_file.txt']) => ({ key: 'launch', value, refs });
const body = (findings, extra = {}) => ({ status: 'complete', findings, gaps: [], artifacts: [], ...extra });
function run(replies, { signal, budget, registry = { read_file: async () => ({ content: 'March 4' }) } } = {}) {
  let index = 0;
  return runDelegateTask({ task: 'Find launch' }, { signal, budget }, {
    callApi: async () => replies[index++], mode: 'native',
    tunables: { maxContextChars: 400_000, requestTimeoutMs: 1000, requestRetries: 0 },
    registry, definitions: TOOL_DEFINITIONS,
  });
}

test('helper reports structured exact source refs and host-limited verification, not prose', async () => {
  const result = await run([call('read_file'), final(body([finding('March 4')]))]);
  assert.equal(result.status, 'complete');
  assert.deepEqual(result.findings, [finding('March 4')]);
  assert.equal(result.source_verification, 'tool_result_only');
  assert.equal(result.report, undefined);
});

test('omitted or invented refs cannot complete a helper finding', async () => {
  const result = await run([call('read_file'), final(body([finding('March 4', []), finding('March 5', ['unseen.txt'])]))]);
  assert.equal(result.status, 'partial');
  assert.equal(result.findings.length, 0);
  assert.match(result.gaps.join(' '), /reference/i);
});

test('conflicting values for one finding key force partial with both visible', async () => {
  const result = await run([call('read_file'), final(body([finding('March 4'), finding('March 5')]))]);
  assert.equal(result.status, 'partial');
  assert.equal(result.findings.length, 2);
  assert.match(result.gaps.join(' '), /conflict/i);
});

test('model cannot promote tool observation to independent source verification', async () => {
  const result = await run([call('read_file'), final(body([finding('March 4')], { source_verification: 'field-verified' }))]);
  assert.equal(result.status, 'partial');
  assert.equal(result.source_verification, 'tool_result_only');
});

test('shared parent budget stops oversized parallel material before dispatch', async () => {
  let calls = 0;
  const result = await run([call('read_file', 'read_file', 'read_file', 'read_file')], {
    budget: { remainingRounds: 3, remainingCalls: 3 }, registry: { read_file: () => { calls++; return { content: 'x' }; } },
  });
  assert.equal(calls, 0);
  assert.equal(result.status, 'partial');
  assert.equal(result.tool_calls, 0);
});

test('helper respects cancellation while tool is pending and discards late results', async () => {
  const controller = new AbortController();
  let release;
  const pending = run([call('read_file'), final(body([finding('March 4')]))], {
    signal: controller.signal, registry: { read_file: () => new Promise(resolve => { release = resolve; }) },
  });
  while (!release) await new Promise(resolve => setImmediate(resolve));
  controller.abort(); release({ content: 'March 4' });
  await assert.rejects(pending, /abort/i);
});

test('redirected web content is citeable only by the final URL', async () => {
  const fetch = finishReply({ role: 'assistant', content: null, tool_calls: [{ id: 'web-1', type: 'function', function: { name: 'web_fetch', arguments: JSON.stringify({ url: 'https://start.example/' }) } }] }, 'tool_calls');
  const registry = { web_fetch: () => ({ content: 'Launch', final_url: 'https://final.example/' }) };
  const wrong = await run([fetch, final(body([finding('Launch', ['https://start.example/'])]))], { registry });
  assert.equal(wrong.status, 'partial');
  const right = await run([fetch, final(body([finding('Launch', ['https://final.example/'])]))], { registry });
  assert.equal(right.status, 'complete');
});

test('oversized tool material is withheld and cannot be cited', async () => {
  const result = await run([call('read_file'), final(body([finding('Launch')]))], {
    registry: { read_file: () => ({ content: 'X'.repeat(9000) }) },
  });
  assert.equal(result.status, 'partial');
  assert.equal(result.findings.length, 0);
});

test('failed source retrieval cannot be cited as observed evidence', async () => {
  const result = await run([call('read_file'), final(body([finding('March 4')]))], { registry: { read_file: () => ({ error: 'not found' }) } });
  assert.equal(result.status, 'partial');
  assert.equal(result.findings.length, 0);
});
