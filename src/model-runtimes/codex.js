import { readEnv } from '../env-names.js';
import { codexCommand } from './executable.js';
import { spawn } from 'node:child_process';
import { MAX_RESPONSE_CHARS } from '../constants.js';
import { runtimeEnvironment, orAborted } from './common.js';

// JSON-RPC over the official local app-server protocol, never HTTP with copied
// OAuth tokens. A fresh ephemeral thread keeps Orion history authoritative.
// resolveCommand is a test seam; production resolves the real executable.
export function createCodexClient(signal, { spawnProcess = spawn, resolveCommand = codexCommand } = {}) {
  signal?.throwIfAborted();
  const command = resolveCommand(readEnv(process.env, 'CODEX_PATH') || 'codex');
  const child = spawnProcess(command.file, command.args, {
    stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: runtimeEnvironment('codex'),
  });
  const pending = new Map();
  const listeners = new Set();
  let nextId = 0, buffer = '', failure = null, closed = false;
  function fail(error) {
    if (failure) return;
    failure = error;
    for (const entry of pending.values()) entry.reject(error);
    pending.clear();
    for (const listener of listeners) listener(null, error);
    // A broken protocol has already failed every turn. It cannot carry an
    // interrupt, so release the server even if no further request is made.
    if (!closed && child.exitCode === null) close();
  }
  function send(message) {
    if (failure) throw failure;
    child.stdin.write(JSON.stringify(message) + '\n');
  }
  function receive(message) {
    if (failure) return;
    if (message.method && message.id != null) {
      // Runtime-side approvals and tools must never bypass Orion's dispatcher.
      send({ id: message.id, error: { code: -32601, message: 'Use Orion host operations.' } });
      fail(new Error('Codex requested a runtime tool or approval. No Orion operation was executed.'));
    } else if (message.id != null) {
      const entry = pending.get(message.id);
      if (!entry) return;
      pending.delete(message.id);
      if (message.error) entry.reject(new Error(`Codex request failed (${message.error.code ?? 'protocol error'}). Check Codex sign-in and model access.`));
      else entry.resolve(message.result);
    } else if (message.method) {
      for (const listener of listeners) listener(message);
    }
  }
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    try {
      buffer += chunk;
      let end;
      while ((end = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
        if (line.length > MAX_RESPONSE_CHARS * 2) throw new Error('Codex event exceeds the size limit.');
        if (line.trim()) receive(JSON.parse(line));
      }
      if (buffer.length > MAX_RESPONSE_CHARS * 2) throw new Error('Codex event exceeds the size limit.');
    } catch { fail(new Error('Invalid or oversized Codex protocol event.')); }
  });
  // Drain, but never expose stderr: it may contain account or conversation data.
  child.stderr.resume();
  child.stdin.on('error', () => fail(new Error('Codex disconnected. The reply is incomplete.')));
  child.on('error', () => fail(new Error('Cannot start Codex. Install the Codex CLI, or set ORION_CODEX_PATH to its executable.')));
  child.on('exit', () => { if (!closed) fail(new Error('Codex exited before completing the request.')); });
  const abort = () => terminate(signal.reason);
  function terminate(reason) { fail(reason); close(); }
  signal?.addEventListener('abort', abort, { once: true });
  function close() {
    if (closed) return;
    closed = true;
    signal?.removeEventListener('abort', abort);
    fail(new Error('Codex connection closed.'));
    child.stdin.end();
    child.kill();
    const timer = setTimeout(() => { if (child.exitCode === null) child.kill('SIGKILL'); }, 1000);
    timer.unref();
    child.once('exit', () => clearTimeout(timer));
  }
  return {
    request(method, params = {}) {
      if (failure) return Promise.reject(failure);
      const id = ++nextId;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        try { send({ id, method, params }); } catch (error) { pending.delete(id); reject(error); }
      });
    },
    notify: (method, params = {}) => send({ method, params }),
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    get usable() { return !failure && !closed; },
    terminate,
    close,
  };
}

async function initialize(client) {
  await client.request('initialize', { clientInfo: { name: 'orion', version: '1.0.0' } });
  client.notify('initialized');
  const result = await client.request('account/read', { refreshToken: false });
  if (result?.account?.type !== 'chatgpt') throw new Error('Codex needs a ChatGPT sign-in. Run codex login, then try again.');
}

export async function codexModels(signal, dependencies) {
  const client = createCodexClient(signal, dependencies);
  try {
    await initialize(client);
    const models = []; let cursor = null;
    for (let page = 0; page < 10; page++) {
      const result = await client.request('model/list', { cursor, limit: 100 });
      if (!Array.isArray(result?.data)) throw new Error('Invalid Codex model list.');
      for (const entry of result.data) if (typeof entry.model === 'string') models.push(entry.model);
      cursor = result.nextCursor;
      if (!cursor) return [...new Set(models)];
    }
    throw new Error('Codex model listing exceeded the page limit.');
  } finally { client.close(); }
}

// One app-server process per agent: starting Codex for each model request
// costs seconds. Every request still uses a fresh ephemeral thread, so Orion
// history stays authoritative. The process is shared by every request of the
// agent that runs at once (parallel subagents, the learning call), so a
// cancelled or timed-out request terminates it only when no other request is
// using it; otherwise that request alone fails and its turn is interrupted.
// A failed or closed process is replaced on the next request, and a process
// is recycled after a bounded number of threads.
const MAX_THREADS_PER_PROCESS = 50;
export function createCodexSession(dependencies = {}) {
  let client = null, ready = null, threads = 0, closed = false;
  const running = new Set();
  function current() {
    if (closed) throw new Error('Codex session closed.');
    if (!client?.usable || (threads >= MAX_THREADS_PER_PROCESS && running.size === 0)) {
      client?.close();
      const next = createCodexClient(null, dependencies);
      client = next; threads = 0;
      ready = initialize(next);
      ready.catch(() => next.close());
    }
    return { client, ready };
  }
  return {
    async run(signal, work) {
      signal?.throwIfAborted();
      const { client: owned, ready: initialized } = current();
      const request = { client: owned, stopping: false };
      // Aborts when only this request is to stop and the process carries on.
      const stopped = new AbortController();
      const abort = () => {
        request.stopping = true;
        // Requests being stopped do not count: when all of them are
        // cancelled together, the last one still terminates the process.
        const shared = [...running].some(other => other.client === owned && !other.stopping);
        if (shared) stopped.abort(signal.reason);
        else owned.terminate(signal.reason);
      };
      signal?.addEventListener('abort', abort, { once: true });
      running.add(request); threads++;
      try {
        await orAborted(initialized, stopped.signal);
        signal?.throwIfAborted();
        return await work(owned, stopped.signal);
      } finally { running.delete(request); signal?.removeEventListener('abort', abort); }
    },
    close() { closed = true; client?.close(); client = null; },
    get process() { return client; },
  };
}

export async function codexReply(input, options, dependencies = {}) {
  if (dependencies.session) return dependencies.session.run(options.signal, (client, stopped) => threadReply(client, input, options, stopped));
  const client = createCodexClient(options.signal, dependencies);
  try {
    await initialize(client);
    return await threadReply(client, input, options);
  } finally { client.close(); }
}

// Asks the process to stop one turn that other requests' process outlives,
// so the model does not keep generating a reply nobody reads. The turn's id
// comes with the answer to turn/start, which may still be on its way.
function interruptTurn(client, threadId, turnStart) {
  turnStart.then(result => {
    const turnId = result?.turn?.id;
    if (typeof turnId === 'string' && client.usable) return client.request('turn/interrupt', { threadId, turnId });
  }).catch(() => {});
}

// stopped: a signal that ends this reply alone on a process that stays up
// (see createCodexSession). Without one, the caller terminates the process.
async function threadReply(client, input, { model, onText, onReasoning, tuning }, stopped) {
  let unsubscribe, threadId, turnStart = null;
  let terminal = false, rejected = false;
  const step = promise => orAborted(promise, stopped);
  try {
    const { config: inherited = {} } = await step(client.request('config/read', { includeLayers: false }));
    const config = { web_search: 'disabled', project_doc_max_bytes: 0, developer_instructions: '', notify: [],
      tools: { update_plan: { enabled: false }, experimental_request_user_input: { enabled: false } },
      features: Object.fromEntries(['shell_tool', 'unified_exec', 'apply_patch_freeform', 'apps', 'connectors',
        'plugins', 'hooks', 'codex_hooks', 'plugin_hooks', 'computer_use', 'browser_use', 'in_app_browser',
        'image_generation', 'js_repl', 'code_mode', 'code_mode_only', 'multi_agent', 'collab', 'memory_tool',
        'view_image', 'tool_search', 'skill_search', 'search_tool', 'browser_use_external', 'multi_agent_v2', 'goals', 'chronicle', 'memories', 'remote_control', 'remote_plugin', 'imagegenext', 'shell_snapshot', 'shell_snapshot_v2'].map(key => [key, false])),
    };
    // Map overrides are merged by Codex; disabling each inherited MCP entry is
    // necessary. Passing an empty map alone would leave those servers enabled.
    config.mcp_servers = Object.fromEntries(Object.keys(inherited.mcp_servers ?? {}).map(name => [name, { enabled: false }]));
    const result = await step(client.request('thread/start', { model, modelProvider: 'openai',
      baseInstructions: input.instructions, developerInstructions: '', config,
      sandbox: 'read-only', approvalPolicy: 'never', ephemeral: true }));
    threadId = result?.thread?.id;
    if (!threadId) throw new Error('Codex did not create a thread.');
    let text = '', size = 0, usage = null;
    const completion = new Promise((resolve, reject) => {
      unsubscribe = client.subscribe((event, error) => {
        if (error) return reject(error);
        const p = event.params;
        if (p?.threadId !== threadId || terminal) return;
        if (event.method === 'turn/completed') terminal = true;
        if (rejected) return; // More deltas can arrive in the same read.
        try {
          if (event.method === 'item/agentMessage/delta' || event.method === 'item/reasoning/summaryTextDelta') {
            if (typeof p.delta !== 'string') throw new Error('Invalid Codex text delta.');
            size += p.delta.length;
            if (size > MAX_RESPONSE_CHARS) throw new Error('Codex reply exceeds the size limit.');
            if (event.method === 'item/agentMessage/delta') { text += p.delta; onText(p.delta); }
            else onReasoning(p.delta);
          }
          if (event.method === 'thread/tokenUsage/updated' && p.tokenUsage?.last) {
            const last = p.tokenUsage.last;
            usage = { prompt_tokens: last.inputTokens, completion_tokens: last.outputTokens,
              prompt_tokens_details: { cached_tokens: last.cachedInputTokens ?? 0 },
              completion_tokens_details: { reasoning_tokens: last.reasoningOutputTokens ?? 0 } };
          }
          if (event.method === 'turn/completed') {
            if (p.turn?.status !== 'completed') {
              // Codex reports an exhausted plan as a usage-limit turn error.
              const detail = (() => { try { return JSON.stringify(p.turn?.error ?? ''); } catch { return ''; } })();
              if (/usage[_ ]?limit|limit[_ ]?exceeded|quota/i.test(detail)) {
                throw Object.assign(new Error('Codex reached its usage limit for this sign-in.'), { usageLimit: true });
              }
              throw new Error('Codex did not complete the reply. Check sign-in, quota, and model access.');
            }
            resolve({ text, usage });
          }
        } catch (failure) { rejected = true; reject(failure); }
      });
    });
    turnStart = client.request('turn/start', { threadId,
      input: [{ type: 'text', text: input.text }, ...input.images.map(url => ({ type: 'image', url }))],
      ...(tuning?.reasoningEffort ? { effort: tuning.reasoningEffort } : {}) });
    // Events can precede the start acknowledgement. A bad stream must fail
    // promptly even when the id needed to interrupt it has not arrived yet.
    const [, reply] = await step(Promise.all([turnStart, completion]));
    return reply;
  } finally {
    unsubscribe?.();
    if (!terminal && turnStart && client.usable) interruptTurn(client, threadId, turnStart);
  }
}
