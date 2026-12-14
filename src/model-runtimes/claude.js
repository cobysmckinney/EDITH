import { MAX_RESPONSE_CHARS, REASONING_EFFORTS, CLAUDE_REASONING_EFFORTS } from '../constants.js';
import { runtimeEnvironment, orAborted } from './common.js';
import { warmExecutable } from './executable.js';
import { requireClaudeCode } from './claude-code.js';
import { recordDiagnostic } from '../diagnostics.js';

const SDK_PACKAGE = '@anthropic-ai/claude-agent-sdk';

// The Claude Agent SDK, without its bundled Claude Code (#811). Missing only
// when its optional install failed.
async function loadSdkQuery() {
  try { return (await import(SDK_PACKAGE)).query; }
  catch (error) {
    if (error?.code !== 'ERR_MODULE_NOT_FOUND') throw error;
    throw new Error('Wingman\'s Claude Agent SDK is not installed, so it cannot use Claude Code. Update Wingman, or choose another provider.', { cause: error });
  }
}

// The SDK spawns Claude Code on the calling thread. Its first launch after an
// install or a scanner update would freeze the window for seconds (see
// warmExecutable), so on Windows that launch happens on a worker thread first.
async function prepareExecutable(executable, signal) {
  if (process.platform === 'win32') await orAborted(warmExecutable(executable), signal);
}

// dependencies: { query, executable } in tests; otherwise the SDK and the
// user's own Claude Code (claude-code.js), with a message people can act on
// when it is not installed.
async function openQuery(prompt, signal, extra = {}, dependencies = {}) {
  signal?.throwIfAborted();
  const executable = dependencies.executable ?? requireClaudeCode();
  const query = dependencies.query ?? await loadSdkQuery();
  if (!dependencies.query) await prepareExecutable(executable, signal);
  signal?.throwIfAborted();
  const controller = new AbortController();
  const abort = () => controller.abort(signal.reason);
  signal?.addEventListener('abort', abort, { once: true });
  let session;
  try {
    session = query({ prompt, options: {
      abortController: controller, env: runtimeEnvironment('claude'),
      // The user's Claude Code may be older than this SDK: an empty server
      // list on its command line works on every version, and holds nothing.
      pathToClaudeCodeExecutable: executable, mcpServersDelivery: 'argv',
      tools: [], settingSources: [], strictMcpConfig: true, mcpServers: {},
      persistSession: false, includePartialMessages: true, maxTurns: 1,
      permissionMode: 'dontAsk', canUseTool: async () => ({ behavior: 'deny', message: 'Use Wingman host operations.' }),
      settings: { disableAllHooks: true }, stderr: () => {}, ...extra,
    } });
  } catch (error) { signal?.removeEventListener('abort', abort); throw error; }
  return { session, close() { signal?.removeEventListener('abort', abort); session.close(); } };
}

export async function claudeModels(signal, dependencies) {
  // An empty streaming input permits the SDK control handshake/model discovery
  // without sending a billable user prompt.
  let release;
  async function* emptyInput() { await new Promise(resolve => { release = resolve; }); }
  const { session, close } = await openQuery(emptyInput(), signal, {}, dependencies);
  try { return (await session.supportedModels()).map(model => model.value); }
  finally { release?.(); close(); }
}

function imagePart(url) {
  const match = /^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/=\r\n]+)$/.exec(url);
  if (match) return { type: 'image', source: { type: 'base64', media_type: match[1], data: match[2] } };
  if (/^https:\/\//.test(url)) return { type: 'image', source: { type: 'url', url } };
  throw new Error('Claude requires a PNG, JPEG, GIF, or WebP attachment, or an HTTPS image URL.');
}

// The REASONING_EFFORT setting as Claude Code's effort (minimal runs as low).
export function claudeEffort(setting) {
  if (!setting) return null;
  if (!Object.hasOwn(CLAUDE_REASONING_EFFORTS, setting)) throw new Error(`Claude does not support that reasoning effort. Choose ${REASONING_EFFORTS.join(', ')}.`);
  return CLAUDE_REASONING_EFFORTS[setting];
}

// A cache breakpoint at the end of the history the next request repeats
// (runtimeInput's `cache` block, #790). Claude Code marks only its system
// prompt and the last message, so without it each request reads back the
// system prompt alone. Its breakpoints last an hour, and the API refuses a
// shorter one before them, so this one lasts an hour too. A runtime that
// refuses it anyway (another lifetime, too many breakpoints) is sent
// requests without it for the rest of the process.
const HISTORY_BREAKPOINT = Object.freeze({ type: 'ephemeral', ttl: '1h' });
const breakpointState = { refused: false };

const errorText = event => (Array.isArray(event.message?.content) ? event.message.content : [])
  .map(part => typeof part?.text === 'string' ? part.text : '').join(' ');

function claudeContent(input, marked) {
  const blocks = input.blocks ?? [{ text: input.text }];
  return [...blocks.map(block => ({ type: 'text', text: block.text, ...(marked && block.cache ? { cache_control: HISTORY_BREAKPOINT } : {}) })),
    ...input.images.map(imagePart)];
}

export async function claudeReply(input, options, dependencies = {}) {
  const state = dependencies.breakpointState ?? breakpointState;
  const marked = !state.refused && Boolean(input.blocks?.some(block => block.cache));
  try {
    return await claudeAttempt(input, options, dependencies, marked);
  } catch (error) {
    // The SDK may also end the stream with the API's error as its message.
    if (!marked || !(error?.breakpointRefused || /cache_control/.test(String(error?.message ?? '')))) throw error;
    state.refused = true;
    recordDiagnostic('runtime_cache_breakpoint', { provider: 'claude', phase: 'refused' });
    return claudeAttempt(input, options, dependencies, false);
  }
}

async function claudeAttempt(input, { model, signal, onText, onReasoning, tuning }, dependencies, marked) {
  const effort = claudeEffort(tuning?.reasoningEffort);
  const content = claudeContent(input, marked);
  async function* prompt() { yield { type: 'user', message: { role: 'user', content }, parent_tool_use_id: null, session_id: '' }; }
  const { session, close } = await openQuery(prompt(), signal, { model, systemPrompt: input.instructions, ...(effort ? { effort } : {}) }, dependencies);
  let text = '', size = 0, result = null;
  try {
    for await (const event of session) {
      signal?.throwIfAborted();
      if (event.type === 'assistant' && event.error) {
        // rate_limit and billing_error mean the plan's usage is used up.
        if (['rate_limit', 'billing_error'].includes(event.error)) {
          throw Object.assign(new Error(`Claude Code reached its usage limit (${event.error}).`), { usageLimit: true });
        }
        if (marked && /cache_control/.test(errorText(event))) {
          throw Object.assign(new Error('Claude Code refused the history cache breakpoint.'), { breakpointRefused: true });
        }
        throw new Error(`Claude request failed (${event.error}). Check claude auth status and model access.`);
      }
      if (event.type === 'stream_event' && event.event?.type === 'content_block_delta') {
        const delta = event.event.delta;
        const value = delta.type === 'text_delta' ? delta.text : delta.type === 'thinking_delta' ? delta.thinking : '';
        if (typeof value !== 'string') throw new Error('Invalid Claude stream text.');
        size += value.length;
        if (size > MAX_RESPONSE_CHARS) throw new Error('Claude reply exceeds the size limit.');
        if (delta.type === 'text_delta') { text += value; onText(value); }
        else if (value) onReasoning(value);
      }
      if (event.type === 'result') {
        if (event.is_error || event.subtype !== 'success' ||
            (event.stop_reason && !['end_turn', 'stop_sequence'].includes(event.stop_reason))) {
          if (event.is_error && /usage limit|limit reached/i.test(String(event.result ?? ''))) {
            throw Object.assign(new Error('Claude Code reached its usage limit.'), { usageLimit: true });
          }
          if (event.is_error && marked && /cache_control/.test(String(event.result ?? ''))) {
            throw Object.assign(new Error('Claude Code refused the history cache breakpoint.'), { breakpointRefused: true });
          }
          throw new Error('Claude did not complete the reply. Check sign-in, quota, and model access.');
        }
        if (typeof event.result !== 'string' || event.result.length > MAX_RESPONSE_CHARS) throw new Error('Invalid Claude result.');
        if (text && text !== event.result) throw new Error('Claude final reply differs from its streamed text. Nothing executed.');
        if (!text) { text = event.result; onText(text); }
        const usage = event.usage;
        const cached = usage?.cache_read_input_tokens ?? 0;
        const written = usage?.cache_creation_input_tokens ?? 0;
        // prompt_tokens stays the whole input (fresh, read from the cache and
        // written to it); reads and writes are also reported on their own, so
        // "nothing cached" and "written every round, never read" differ.
        result = { text, usage: usage ? {
          prompt_tokens: (usage.input_tokens ?? 0) + cached + written,
          completion_tokens: usage.output_tokens ?? 0,
          prompt_tokens_details: { cached_tokens: cached, cache_write_tokens: written },
        } : null };
      }
    }
    if (!result) throw new Error('Claude exited without a complete reply. Nothing executed.');
    return result;
  } finally { close(); }
}
