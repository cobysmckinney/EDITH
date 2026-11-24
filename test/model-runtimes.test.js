import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { createCodexClient, createCodexSession, codexModels, codexReply } from '../src/model-runtimes/codex.js';
import { claudeReply } from '../src/model-runtimes/claude.js';
import { runtimeInput, runtimeEnvironment, runtimeKind } from '../src/model-runtimes/common.js';

const input = { instructions: 'EDITH', text: 'Hello', images: [] };
// Hermetic: no installed Codex is needed; the command resolver is injected.
function fakeCodex(handler) {
  const requests = []; let child; let spawned = 0;
  return { requests, get child() { return child; }, get spawned() { return spawned; },
    resolveCommand: () => ({ file: 'codex-fixture', args: ['app-server'] }), spawnProcess(file, args, options) {
    spawned++; assert.equal(file, 'codex-fixture');
    child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.exitCode = null; child.killed = false;
    child.kill = () => { child.killed = true; child.exitCode = 0; child.emit('exit', 0); };
    const send = message => child.stdout.write(JSON.stringify(message) + '\n');
    child.stdin = new Writable({ write(chunk, encoding, callback) {
      const message = JSON.parse(String(chunk)); requests.push(message);
      queueMicrotask(() => {
        const result = handler?.(message, send);
        if (result !== undefined) send({ id: message.id, result });
        else if (message.method === 'initialize') send({ id: message.id, result: {} });
        else if (message.method === 'account/read') send({ id: message.id, result: { account: { type: 'chatgpt' } } });
        else if (message.method === 'config/read') send({ id: message.id, result: { config: { mcp_servers: { private: { enabled: true } } } } });
        else if (message.method === 'thread/start') send({ id: message.id, result: { thread: { id: handler?.threadId?.() ?? 'thread-1' } } });
      }); callback();
    } });
    assert.equal(options.stdio[0], 'pipe'); assert(!options.shell);
    return child;
  } };
}

test('local runtime environment keeps vendor auth locations and removes API key overrides', () => {
  const env = runtimeEnvironment('codex', { HOME: '/home/test', CODEX_HOME: '/codex', API_KEY: 'secret', OPENAI_API_KEY: 'secret', ANTHROPIC_API_KEY: 'secret' });
  assert.equal(env.CODEX_HOME, '/codex'); assert.equal(env.HOME, '/home/test');
  assert(!JSON.stringify(env).includes('secret'));
  assert.throws(() => runtimeKind('other'));
});

test('runtime input preserves history roles and sends actual images separately', () => {
  const result = runtimeInput([{ role: 'system', content: [{ type: 'text', text: 'EDITH' }] },
    { role: 'user', content: [{ type: 'text', text: 'Inspect' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,YQ==' } }] },
    { role: 'assistant', content: 'Earlier reply' }, { role: 'tool', tool_call_id: 'a', content: 'Result' }]);
  assert.match(result.instructions, /EDITH/);
  assert.deepEqual(result.images, ['data:image/png;base64,YQ==']);
  assert.equal(JSON.parse(result.text)[2].tool_call_id, 'a');
  assert(!result.text.includes('base64'));
});

test('Codex discovery uses the account handshake and follows pagination', async () => {
  const mock = fakeCodex(message => message.method === 'model/list'
    ? { data: [{ model: message.params.cursor ? 'second' : 'first' }], nextCursor: message.params.cursor ? null : 'next' } : undefined);
  assert.deepEqual(await codexModels(AbortSignal.timeout(1000), mock), ['first', 'second']);
  assert(mock.child.killed);
  assert.equal(mock.requests[0].method, 'initialize');
});

test('Codex rejects API-key accounts instead of silently changing billing routes', async () => {
  const mock = fakeCodex(message => message.method === 'account/read' ? { account: { type: 'apiKey' } } : undefined);
  await assert.rejects(codexModels(AbortSignal.timeout(1000), mock), /ChatGPT sign-in/);
  assert(mock.child.killed);
});

test('Codex validates completion, preserves streamed text, and disables inherited MCP tools', async () => {
  let streamed = '';
  const mock = fakeCodex((message, send) => {
    if (message.method !== 'turn/start') return;
    send({ method: 'item/agentMessage/delta', params: { threadId: 'thread-1', delta: 'Done' } });
    send({ method: 'turn/completed', params: { threadId: 'thread-1', turn: { status: 'completed' } } });
    return {};
  });
  const result = await codexReply(input, { model: 'test', signal: AbortSignal.timeout(1000), onText: text => { streamed += text; }, onReasoning() {} }, mock);
  assert.equal(result.text, 'Done'); assert.equal(streamed, 'Done'); assert(mock.child.killed);
  const config = mock.requests.find(r => r.method === 'thread/start').params;
  assert.equal(config.config.mcp_servers.private.enabled, false);
  assert.equal(config.config.features.shell_tool, false);
  assert.equal(config.sandbox, 'read-only'); assert.equal(config.ephemeral, true);
});

for (const status of ['failed', 'interrupted']) test(`Codex ${status} turns reject partial bridge requests`, async () => {
  const mock = fakeCodex((message, send) => {
    if (message.method !== 'turn/start') return;
    send({ method: 'item/agentMessage/delta', params: { threadId: 'thread-1', delta: 'partial' } });
    send({ method: 'turn/completed', params: { threadId: 'thread-1', turn: { status } } });
    return {};
  });
  await assert.rejects(codexReply(input, { signal: AbortSignal.timeout(1000), onText() {}, onReasoning() {} }, mock), /did not complete/);
  assert(mock.child.killed);
});

test('Codex cancellation rejects pending requests and terminates its owned process', async () => {
  const controller = new AbortController(); const mock = fakeCodex();
  const client = createCodexClient(controller.signal, mock);
  const pending = client.request('unanswered');
  controller.abort(new Error('Cancelled test'));
  await assert.rejects(pending, /Cancelled test/); assert(mock.child.killed);
});

test('Codex malformed protocol output fails pending requests without echoing content', async () => {
  const mock = fakeCodex(); const client = createCodexClient(AbortSignal.timeout(1000), mock);
  const pending = client.request('unanswered');
  mock.child.stdout.write('private malformed text\n');
  await assert.rejects(pending, error => /protocol event/.test(error.message) && !error.message.includes('private'));
  client.close();
});

function fakeClaude(events, inspect = () => {}) {
  let closed = false;
  return { get closed() { return closed; }, query(args) {
    inspect(args);
    const stream = (async function* () { yield* events; })();
    stream.close = () => { closed = true; };
    return stream;
  } };
}
const delta = text => ({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text } } });
const success = text => ({ type: 'result', subtype: 'success', result: text, is_error: false, stop_reason: 'end_turn', usage: { input_tokens: 2, output_tokens: 1, cache_read_input_tokens: 3 } });
const options = () => ({ model: 'test', signal: AbortSignal.timeout(1000), onText() {}, onReasoning() {} });

test('Claude SDK disables runtime tools, uses stream completion and normalizes usage', async () => {
  const mock = fakeClaude([delta('Done'), success('Done')], ({ options }) => {
    assert.deepEqual(options.tools, []); assert.deepEqual(options.settingSources, []);
    assert(options.strictMcpConfig); assert.equal(options.persistSession, false);
  });
  const result = await claudeReply(input, options(), mock);
  assert.equal(result.text, 'Done'); assert.equal(result.usage.prompt_tokens, 5); assert(mock.closed);
});
for (const [name, events] of [['truncated', [delta('Partial')]], ['mismatched', [delta('Partial'), success('Other')]],
  ['failed', [{ type: 'result', subtype: 'error_max_turns', is_error: true }]],
  ['output limit', [{ ...success('Partial'), stop_reason: 'max_tokens' }]]]) {
  test(`Claude ${name} reply cannot be committed or executed`, async () => {
    const mock = fakeClaude(events);
    await assert.rejects(claudeReply(input, options(), mock)); assert(mock.closed);
  });
}

test('Claude cancellation reaches the SDK controller and closes the query', async () => {
  const controller = new AbortController(); let closed = false, reachedSdk = false;
  const mock = { query({ options }) {
    const stream = (async function* () {
      await new Promise((resolve, reject) => options.abortController.signal.addEventListener('abort', () => {
        reachedSdk = true; reject(options.abortController.signal.reason);
      }, { once: true }));
    })();
    stream.close = () => { closed = true; };
    return stream;
  } };
  const pending = claudeReply(input, { ...options(), signal: controller.signal }, mock);
  await new Promise(resolve => setImmediate(resolve));
  controller.abort(new Error('Cancelled test'));
  await assert.rejects(pending, /Cancelled test/);
  assert(reachedSdk); assert(closed);
});

function streamingCodex() {
  let thread = 0;
  const handler = (message, send) => {
    if (message.method !== 'turn/start') return;
    const threadId = message.params.threadId;
    send({ method: 'item/agentMessage/delta', params: { threadId, delta: `reply ${threadId}` } });
    send({ method: 'turn/completed', params: { threadId, turn: { status: 'completed' } } });
    return {};
  };
  handler.threadId = () => `thread-${++thread}`;
  return fakeCodex(handler);
}
const reply = (mock, session, signal = AbortSignal.timeout(1000)) =>
  codexReply(input, { model: 'test', signal, onText() {}, onReasoning() {} }, { session });

test('Codex session reuses one app-server process with a fresh ephemeral thread per request', async () => {
  const mock = streamingCodex(); const session = createCodexSession(mock);
  assert.equal((await reply(mock, session)).text, 'reply thread-1');
  assert.equal((await reply(mock, session)).text, 'reply thread-2');
  assert.equal(mock.spawned, 1);
  assert.equal(mock.requests.filter(r => r.method === 'initialize').length, 1);
  assert.equal(mock.requests.filter(r => r.method === 'thread/start').length, 2);
  assert(mock.requests.filter(r => r.method === 'thread/start').every(r => r.params.ephemeral === true));
  assert(!mock.child.killed);
  session.close();
  assert(mock.child.killed);
});

test('Codex session cancellation terminates the owned process and the next request starts a new one', async () => {
  const mock = fakeCodex(); const session = createCodexSession(mock);
  const controller = new AbortController();
  const pending = reply(mock, session, controller.signal);
  while (!mock.requests.some(r => r.method === 'thread/start')) await new Promise(resolve => setImmediate(resolve));
  const first = mock.child;
  controller.abort(new Error('Cancelled test'));
  await assert.rejects(pending, /Cancelled test/);
  assert(first.killed);
  const next = streamingCodex(); const replacement = createCodexSession(next);
  assert.equal((await reply(next, replacement)).text, 'reply thread-1');
  replacement.close();
});

test('Codex session replaces a process that sent malformed output', async () => {
  const mock = streamingCodex(); const session = createCodexSession(mock);
  await reply(mock, session);
  const first = mock.child;
  first.stdout.write('private malformed text\n');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await reply(mock, session)).text, 'reply thread-2');
  assert.equal(mock.spawned, 2);
  assert(first.killed);
  session.close();
});
