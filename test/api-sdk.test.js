import test, { beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { executeLlmCall, fetchAvailableModels, fetchModelListing, streamDeadline } from '../src/api.js';
import { readTunables } from '../src/config.js';
import { createBalancer } from '../src/load-balancer.js';

let previousFetch, previousEnv;
beforeEach(() => {
  previousFetch = globalThis.fetch;
  previousEnv = { ...process.env };
  Object.assign(process.env, { API_URL: 'https://sdk-fixture.invalid/v1', API_KEY: 'fixture-key', MODEL: 'fixture-model', TOOL_MODE: 'native' });
});
afterEach(() => {
  globalThis.fetch = previousFetch;
  for (const key of Object.keys(process.env)) if (!(key in previousEnv)) delete process.env[key];
  Object.assign(process.env, previousEnv);
});
const chunk = (delta, finish_reason = null) => ({ choices: [{ index: 0, delta, finish_reason }] });
function sse(events, { done = true } = {}) {
  const text = events.map(event => `data: ${JSON.stringify(event)}\r\n\r\n`).join('') + (done ? 'data: [DONE]\r\n\r\n' : '');
  // Split inside both UTF-8 characters and SSE/JSON framing; the SDK decodes it.
  const bytes = new TextEncoder().encode(text);
  return new Response(new ReadableStream({ start(controller) {
    for (let offset = 0; offset < bytes.length; offset += 3) controller.enqueue(bytes.slice(offset, offset + 3));
    controller.close();
  } }), { headers: { 'content-type': 'text/event-stream' } });
}
const options = { mode: 'native', retries: 0, timeoutMs: 1000 };

test('official SDK sends native tools and assembles streamed text, metadata, tool arguments and usage', async () => {
  const texts = [], reasoning = [], usages = [];
  globalThis.fetch = async (url, request) => {
    assert.equal(String(url), 'https://sdk-fixture.invalid/v1/chat/completions');
    const headers = new Headers(request.headers);
    assert.equal(headers.get('authorization'), 'Bearer fixture-key');
    assert.match(headers.get('user-agent'), /OpenAI/);
    const body = JSON.parse(request.body);
    assert.equal(body.model, 'fixture-model'); assert.equal(body.stream, true);
    assert.ok(body.tools.length); assert.ok(body.tools.every(tool => !('effect' in tool)));
    return sse([
      chunk({ role: 'assistant', reasoning_content: 'Checking ', content: 'Café ', extra_content: { provider: { signature: 'keep' } } }),
      chunk({ content: 'ready', reasoning_content: 'controls' }),
      chunk({ tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'computer', arguments: '{"action":' } }] }),
      chunk({ tool_calls: [{ index: 0, function: { arguments: '"observe"}' }, extra_content: { signature: 'tool-proof' } }] }, 'tool_calls'),
      { choices: [], usage: { total_tokens: 42 } },
    ]);
  };
  const reply = await executeLlmCall([], text => texts.push(text), undefined, { ...options, onReasoning: text => reasoning.push(text), onUsage: usage => usages.push(usage) });
  assert.equal(reply.text, 'Café ready'); assert.equal(texts.join(''), reply.text);
  assert.equal(reasoning.join(''), 'Checking controls');
  assert.equal(reply.message.tool_calls[0].function.arguments, '{"action":"observe"}');
  assert.equal(reply.message.tool_calls[0].extra_content.signature, 'tool-proof');
  assert.equal(reply.message.extra_content.provider.signature, 'keep');
  assert.equal(reply.usage.total_tokens, 42); assert.equal(usages.length, 1);
});

test('streamed OpenRouter reasoning is shown and its reasoning_details blocks are assembled whole', async () => {
  const reasoning = [];
  globalThis.fetch = async () => sse([
    chunk({ role: 'assistant', reasoning: 'Plan: ', reasoning_details: [{ type: 'reasoning.text', text: 'Plan: ', format: 'unknown', index: 0 }] }),
    chunk({ reasoning: 'read config', reasoning_details: [{ type: 'reasoning.text', text: 'read config', index: 0 }] }),
    chunk({ reasoning_details: [{ type: 'reasoning.encrypted', data: 'abc', index: 1 }] }),
    chunk({ reasoning_details: [{ type: 'reasoning.encrypted', data: 'def', index: 1 }] }),
    chunk({ tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'list_files', arguments: '{"path":"."}' } }] }, 'tool_calls'),
  ]);
  const reply = await executeLlmCall([], () => {}, undefined, { ...options, onReasoning: text => reasoning.push(text) });
  assert.equal(reasoning.join(''), 'Plan: read config');
  assert.deepEqual(reply.message.reasoning_details, [
    { type: 'reasoning.text', text: 'Plan: read config', format: 'unknown', index: 0 },
    { type: 'reasoning.encrypted', data: 'abcdef', index: 1 },
  ]);
  assert.equal(reply.message.reasoning, undefined, 'readable reasoning is shown, not stored');
});

test('compatible JSON gateway replies still use one SDK request', async () => {
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return Response.json({ choices: [{ message: { role: 'assistant', content: 'JSON response' }, finish_reason: 'stop' }] });
  };
  assert.equal((await executeLlmCall([], () => {}, undefined, options)).text, 'JSON response');
  assert.equal(calls, 1);
});

test('without a saved STREAM_USAGE, token counts are asked of the endpoint the request goes to, not by the default endpoint', async () => {
  const asked = [];
  globalThis.fetch = async (url, request) => {
    asked.push([new URL(url).host, JSON.parse(request.body).stream_options?.include_usage ?? false]);
    return sse([chunk({ content: 'ok' }, 'stop')]);
  };
  const send = (tuning, extra = {}) => executeLlmCall([], () => {}, undefined, { ...options, mode: 'bridge', tuning, ...extra });
  const openai = { id: 'o', name: 'OpenAI', apiUrl: 'https://api.openai.com/v1', apiKey: 'o-key', model: 'gpt', toolMode: 'bridge' };
  const gateway = { id: 'g', name: 'Gateway', apiUrl: 'https://gateway.invalid/v1', apiKey: 'g-key', model: 'm', toolMode: 'bridge' };

  // The default endpoint is a gateway; one chat uses its own OpenAI provider.
  const gatewayDefault = readTunables({}).tunables;
  assert.deepEqual([gatewayDefault.streamUsage, gatewayDefault.streamUsageAuto], [false, true]);
  await send(gatewayDefault);
  await send(gatewayDefault, { endpoint: openai });
  // The default endpoint is OpenAI; requests to a gateway (a chat's own provider, a balanced route).
  process.env.API_URL = 'https://api.openai.com/v1';
  const openaiDefault = readTunables({}).tunables;
  assert.deepEqual([openaiDefault.streamUsage, openaiDefault.streamUsageAuto], [true, true], 'Settings still shows the default endpoint');
  await send(openaiDefault);
  await send(openaiDefault, { endpoint: gateway });
  await send(openaiDefault, { routes: [gateway], balancer: createBalancer() });
  // A saved STREAM_USAGE is the user's choice for every endpoint.
  await send(readTunables({ STREAM_USAGE: '1' }).tunables, { endpoint: gateway });
  await send(readTunables({ STREAM_USAGE: '0' }).tunables, { endpoint: openai });

  assert.deepEqual(asked, [
    ['sdk-fixture.invalid', false], ['api.openai.com', true],
    ['api.openai.com', true], ['gateway.invalid', false], ['gateway.invalid', false],
    ['gateway.invalid', true], ['api.openai.com', false],
  ]);
});

// An API_URL that points at a web page (an Open WebUI root without the API path).
// A real local server: only a network body rejects when it is cancelled after an abort.
test('a 200 answer that is neither SSE nor JSON is reported as that, not as an interrupted connection', async (t) => {
  const { createServer } = await import('node:http');
  const page = createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(`<!doctype html><title>Open WebUI</title>${'<p>page</p>'.repeat(20_000)}`);
  });
  await new Promise((done) => page.listen(0, '127.0.0.1', done));
  t.after(() => page.close());
  process.env.API_URL = `http://127.0.0.1:${page.address().port}/v1`;
  await assert.rejects(executeLlmCall([], () => {}, undefined, options), (error) => {
    assert.match(error.message, /Expected an SSE or JSON response, received text\/html/);
    assert.notEqual(error.name, 'AbortError');
    return true;
  });
});

test('the SDK transports a screenshot as a bounded image message', async () => {
  const image = { role: 'user', content: [
    { type: 'text', text: 'Inspect this capture.' },
    { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=', detail: 'high' } },
  ] };
  globalThis.fetch = async (_url, request) => {
    const body = JSON.parse(request.body);
    assert.deepEqual(body.messages, [image]);
    return Response.json({ choices: [{ message: { role: 'assistant', content: 'Seen' }, finish_reason: 'stop' }] });
  };
  assert.equal((await executeLlmCall([image], () => {}, undefined, options)).text, 'Seen');
});

test('truncated streamed tools and output limits are rejected', async () => {
  globalThis.fetch = async () => sse([chunk({ tool_calls: [{ index: 0, id: 'call_1', function: { name: 'computer', arguments: '{"action":"click"}' } }] })]);
  await assert.rejects(executeLlmCall([], () => {}, undefined, options), /before the reply was complete/);
  globalThis.fetch = async () => sse([chunk({ content: 'Incomplete' }, 'length')]);
  await assert.rejects(executeLlmCall([], () => {}, undefined, options), /output limit/);
  globalThis.fetch = async () => sse([chunk({ content: 'Partial' })], { done: false });
  await assert.rejects(executeLlmCall([], () => {}, undefined, options), /before the reply was complete/);
});

test('HTTP retries have one budget and auth failures do not retry', async () => {
  let calls = 0; const retries = [];
  globalThis.fetch = async () => {
    calls++;
    if (calls < 3) return Response.json({ error: { message: 'Busy' } }, { status: 429, headers: { 'retry-after': '0' } });
    return sse([chunk({ content: 'Ready' }, 'stop')]);
  };
  const reply = await executeLlmCall([], () => {}, undefined, { ...options, retries: 2, onRetry: retry => retries.push(retry) });
  assert.equal(reply.text, 'Ready'); assert.equal(calls, 3); assert.equal(retries.length, 2);
  calls = 0;
  globalThis.fetch = async () => { calls++; return Response.json({ error: { message: 'Invalid key' } }, { status: 401 }); };
  await assert.rejects(executeLlmCall([], () => {}, undefined, { ...options, retries: 3 }), /401/);
  assert.equal(calls, 1);
});

test('stream failure after visible text never replays the request', async () => {
  let calls = 0; let visible = '';
  globalThis.fetch = async () => { calls++; return sse([chunk({ content: 'Partial' }), { error: { message: 'stream broke' } }]); };
  await assert.rejects(executeLlmCall([], text => { visible += text; }, undefined, { ...options, retries: 3 }), /stream broke/);
  assert.equal(calls, 1); assert.equal(visible, 'Partial');
});

function waitingResponse(signal) {
  return new Response(new ReadableStream({ start(controller) {
    const fail = () => controller.error(signal.reason);
    if (signal.aborted) fail(); else signal.addEventListener('abort', fail, { once: true });
  } }), { headers: { 'content-type': 'text/event-stream' } });
}

test('cancellation and full-stream timeout propagate through the SDK', async () => {
  const controller = new AbortController();
  globalThis.fetch = async (_url, request) => {
    setTimeout(() => controller.abort(new DOMException('Stop requested', 'AbortError')), 10);
    return waitingResponse(request.signal);
  };
  await assert.rejects(executeLlmCall([], () => {}, controller.signal, options), error => error.name === 'AbortError');
  globalThis.fetch = async (_url, request) => waitingResponse(request.signal);
  // AbortSignal.timeout is unref'ed; keep a test-owned timer alive during the wait.
  const keepAlive = setTimeout(() => {}, 1000);
  try { await assert.rejects(executeLlmCall([], () => {}, undefined, { ...options, timeoutMs: 30 }), error => error.name === 'TimeoutError'); }
  finally { clearTimeout(keepAlive); }
});

test('model discovery uses SDK auth and the explicit setup endpoint; changes are not cached', async () => {
  const seen = [];
  globalThis.fetch = async (url, request) => {
    seen.push([String(url), new Headers(request.headers).get('authorization')]);
    return Response.json({ data: [{ id: 'z' }, { id: 'a' }, { id: 'a' }] });
  };
  assert.deepEqual(await fetchAvailableModels(undefined, 'https://setup.invalid/v1', 'setup-key'), ['a', 'z']);
  process.env.API_URL = 'https://changed.invalid/v1'; process.env.API_KEY = 'changed-key';
  await fetchAvailableModels();
  assert.deepEqual(seen, [['https://setup.invalid/v1/models', 'Bearer setup-key'], ['https://changed.invalid/v1/models', 'Bearer changed-key']]);
  globalThis.fetch = async () => Response.json({ error: { message: 'Not supported' } }, { status: 404 });
  await assert.rejects(fetchAvailableModels(), /\/model <model-id>/);
});

test('only the Anthropic catalog gets the version and expanded page, still through the SDK', async () => {
  const seen = [];
  globalThis.fetch = async (url, request) => {
    const headers = new Headers(request.headers);
    seen.push([String(url), headers.get('anthropic-version'), headers.get('authorization'), request.redirect]);
    return Response.json({ data: [{ id: 'claude-test' }] });
  };
  const api = 'https://api.anthropic.com/v1';
  assert.deepEqual(await fetchAvailableModels(undefined, api, 'test-key'), ['claude-test']);
  assert.deepEqual(await fetchModelListing(api + '/', 'test-key'), [{ id: 'claude-test' }]);
  await fetchAvailableModels(undefined, 'https://api.anthropic.com.example.org/v1', 'other-key');
  const expected = [api + '/models?limit=1000', '2026-10-21', 'Bearer test-key', 'error'];
  assert.deepEqual(seen.slice(0, 2), [expected, expected]);
  assert.deepEqual(seen[2].slice(0, 3), ['https://api.anthropic.com.example.org/v1/models', null, 'Bearer other-key']);
});

// 8. The idle timeout restarts on progress; the overall cap still applies.
test("stream deadline restarts on each chunk and still has an overall cap", async () => {
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  // Real timers: chunks come 40ms apart against a 200ms idle timeout, leaving
  // room for a busy machine (CI, or the full suite) to delay a timer.
  const active = streamDeadline(undefined, 200, 10_000);
  for (let i = 0; i < 8; i++) { await wait(40); active.touch(); }
  assert.equal(active.signal.aborted, false, "steady progress keeps the request alive past the idle timeout");
  await wait(400);
  assert.equal(active.signal.aborted, true);
  assert.equal(active.signal.reason.name, "TimeoutError");
  active.dispose();
  const capped = streamDeadline(undefined, 200, 300);
  for (let i = 0; i < 10; i++) { await wait(40); capped.touch(); }
  assert.equal(capped.signal.aborted, true);
  capped.dispose();
  const user = new AbortController();
  const cancelled = streamDeadline(user.signal, 10_000);
  user.abort(new Error("user stop"));
  assert.equal(cancelled.signal.reason.message, "user stop");
  cancelled.dispose();
});

// Sends the events, then drops the connection the way fetch reports it.
function resetSse(events) {
  const bytes = new TextEncoder().encode(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''));
  return new Response(new ReadableStream({ start(controller) {
    controller.enqueue(bytes);
    setTimeout(() => controller.error(new TypeError('terminated')), 5);
  } }), { headers: { 'content-type': 'text/event-stream' } });
}
const partialCall = chunk({ tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'computer', arguments: '{"act' } }] });

test('a connection reset after the response opened, before anything was shown, is retried', async () => {
  let calls = 0; const retries = [];
  globalThis.fetch = async () => (++calls === 1 ? resetSse([partialCall]) : sse([chunk({ content: 'ok' }, 'stop')]));
  const reply = await executeLlmCall([], () => {}, undefined, { ...options, retries: 1, onRetry: retry => retries.push(retry) });
  assert.equal(reply.text, 'ok'); assert.equal(calls, 2);
  assert.equal(retries[0].reason, 'Connection error');
  // Within the budget only; once it is spent the failure is a failed connection, not the bare word "terminated".
  calls = 0;
  globalThis.fetch = async () => { calls++; return resetSse([partialCall]); };
  await assert.rejects(executeLlmCall([], () => {}, undefined, { ...options, retries: 1 }), error => error.message !== 'terminated' && error.cause?.cause?.message === 'terminated');
  assert.equal(calls, 2);
  // After visible text it is never replayed.
  calls = 0;
  globalThis.fetch = async () => { calls++; return resetSse([chunk({ content: 'Partial' })]); };
  await assert.rejects(executeLlmCall([], () => {}, undefined, { ...options, retries: 3 }));
  assert.equal(calls, 1);
});

test('a provider that drops its stream is rested and the next provider answers', async () => {
  const routes = [
    { id: 'a', name: 'A', apiUrl: 'https://a.invalid/v1', apiKey: 'a-key', model: 'm1' },
    { id: 'b', name: 'B', apiUrl: 'https://b.invalid/v1', apiKey: 'b-key', model: 'm1' },
  ];
  const balancer = createBalancer();
  balancer.responded(routes[0], 1); // A looks fast, so it is asked first
  const hosts = [];
  globalThis.fetch = async (url) => { hosts.push(new URL(url).host); return hosts.length === 1 ? resetSse([partialCall]) : sse([chunk({ content: 'From B' }, 'stop')]); };
  const reply = await executeLlmCall([], () => {}, undefined, { ...options, mode: 'bridge', retries: 1, routes, balancer });
  assert.equal(reply.text, 'From B'); assert.deepEqual(hosts, ['a.invalid', 'b.invalid']);
  assert.equal(balancer.snapshot().a.strikes, 1);
  assert.equal(balancer.isAvailable(routes[0]), false, 'A rests after the reset');
});

// #777: until the first output the reply may take idleMs (a reasoning model
// thinks first); once it streams, a pause may last gapMs. A chunk with only
// the role does not count as output. Silence is reported every noticeMs.
test("stream deadline: a long wait for the first output, a short one between chunks, and silence notices", async () => {
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const notices = [];
  const thinking = streamDeadline(undefined, 600, 10_000, { gapMs: 150, noticeMs: 100, onSilence: (ms) => notices.push(ms) });
  thinking.touch(false); // a role-only chunk
  await wait(350);
  assert.equal(thinking.signal.aborted, false, "before the first output the long limit applies");
  assert.ok(notices.length >= 2 && notices[0] === 100 && notices[1] === 200, `silence reported: ${notices}`);
  thinking.touch(true);
  assert.equal(notices.at(-1), null, "heard from again");
  await wait(400);
  assert.equal(thinking.signal.aborted, true, "a stalled stream ends at the between-chunk limit");
  assert.match(thinking.signal.reason.message, /The model sent nothing for/);
  const afterAbort = notices.length;
  await wait(150);
  assert.equal(notices.length, afterAbort, "no notices after the reply ended");
  thinking.dispose();
});

function stallingResponse(signal, events) {
  const bytes = new TextEncoder().encode(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''));
  return new Response(new ReadableStream({ start(controller) {
    controller.enqueue(bytes);
    const fail = () => controller.error(signal.reason);
    if (signal.aborted) fail(); else signal.addEventListener('abort', fail, { once: true });
  } }), { headers: { 'content-type': 'text/event-stream' } });
}

test('a provider that stops sending is named on the status line after 30 s and fails at the 90 s between-chunk limit, without a retry', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0; const silences = [], retries = []; let text = '';
  globalThis.fetch = async (_url, request) => { calls++; return stallingResponse(request.signal, [chunk({ role: 'assistant', content: 'Working on it' })]); };
  const failure = executeLlmCall([], delta => { text += delta; }, undefined,
    { ...options, timeoutMs: 300_000, retries: 1, onSilence: silence => silences.push(silence), onRetry: retry => retries.push(retry) })
    .then(() => null, error => error);
  // Let the response open and the first chunk arrive.
  for (let i = 0; i < 50 && !text; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(text, 'Working on it');
  t.mock.timers.tick(30_000);
  assert.deepEqual(silences, [{ provider: 'sdk-fixture.invalid', seconds: 30 }]);
  t.mock.timers.tick(30_000);
  assert.deepEqual(silences.at(-1), { provider: 'sdk-fixture.invalid', seconds: 60 });
  t.mock.timers.tick(30_000);
  const error = await failure;
  assert.equal(error?.name, 'TimeoutError');
  assert.match(error.message, /sent nothing for 90 seconds/);
  assert.equal(calls, 1, 'one request: a stall is not retried');
  assert.deepEqual(retries, []);
});

test('a connection failure still uses the one retry budget, and only it', async () => {
  let calls = 0; const retries = [];
  globalThis.fetch = async () => { calls++; throw new TypeError('fetch failed'); };
  await assert.rejects(executeLlmCall([], () => {}, undefined, { ...options, retries: 1, onRetry: retry => retries.push(retry), onSilence: () => {} }));
  assert.equal(calls, 2, 'the first try and the one retry');
  assert.equal(retries.length, 1);
  assert.equal(retries[0].reason, 'Connection error');
});
