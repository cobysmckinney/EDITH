import { MAX_RESPONSE_CHARS } from '../constants.js';
import { runtimeEnvironment } from './common.js';

async function openQuery(prompt, signal, extra = {}, dependencies = {}) {
  signal?.throwIfAborted();
  const query = dependencies.query ?? (await import('@anthropic-ai/claude-agent-sdk')).query;
  signal?.throwIfAborted();
  const controller = new AbortController();
  const abort = () => controller.abort(signal.reason);
  signal?.addEventListener('abort', abort, { once: true });
  let session;
  try {
    session = query({ prompt, options: {
      abortController: controller, env: runtimeEnvironment('claude'),
      ...(process.env.EDITH_CLAUDE_PATH ? { pathToClaudeCodeExecutable: process.env.EDITH_CLAUDE_PATH } : {}),
      tools: [], settingSources: [], strictMcpConfig: true, mcpServers: {},
      persistSession: false, includePartialMessages: true, maxTurns: 1,
      permissionMode: 'dontAsk', canUseTool: async () => ({ behavior: 'deny', message: 'Use EDITH host operations.' }),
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

export async function claudeReply(input, { model, signal, onText, onReasoning, tuning }, dependencies) {
  const effort = tuning?.reasoningEffort;
  if (effort && !['low', 'medium', 'high', 'xhigh', 'max'].includes(effort)) throw new Error('Claude does not support that reasoning effort. Choose low, medium, high, xhigh, or max.');
  const content = [{ type: 'text', text: input.text }, ...input.images.map(imagePart)];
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
          throw new Error('Claude did not complete the reply. Check sign-in, quota, and model access.');
        }
        if (typeof event.result !== 'string' || event.result.length > MAX_RESPONSE_CHARS) throw new Error('Invalid Claude result.');
        if (text && text !== event.result) throw new Error('Claude final reply differs from its streamed text. Nothing executed.');
        if (!text) { text = event.result; onText(text); }
        const usage = event.usage;
        const cached = usage?.cache_read_input_tokens ?? 0;
        result = { text, usage: usage ? {
          prompt_tokens: (usage.input_tokens ?? 0) + cached + (usage.cache_creation_input_tokens ?? 0),
          completion_tokens: usage.output_tokens ?? 0,
          prompt_tokens_details: { cached_tokens: cached },
        } : null };
      }
    }
    if (!result) throw new Error('Claude exited without a complete reply. Nothing executed.');
    return result;
  } finally { close(); }
}
