import { runtimeInput, runtimeKind } from './common.js';
import { codexModels, codexReply } from './codex.js';
import { claudeModels, claudeReply } from './claude.js';
import { recordDiagnostic } from '../diagnostics.js';

export async function localModels(kind, signal) {
  return runtimeKind(kind) === 'codex' ? codexModels(signal) : claudeModels(signal);
}

export async function localReply(kind, messages, onText, signal, options) {
  if ([options.tuning?.temperature, options.tuning?.topP, options.tuning?.maxTokens].some(value => value != null)) {
    throw new Error('Local sign-in runtimes do not support EDITH temperature, top-p, or max-token overrides. Clear those settings to continue.');
  }
  if (options.mode !== 'bridge') throw new Error('Local sign-in providers use EDITH’s text bridge. Select /tools bridge.');
  const provider = runtimeKind(kind), started = Date.now();
  recordDiagnostic('runtime_request', { provider, phase: 'start' });
  try {
    const run = provider === 'codex' ? codexReply : claudeReply;
    const result = await run(runtimeInput(messages), { model: process.env.MODEL, signal, onText,
      onReasoning: options.onReasoning ?? (() => {}), tuning: options.tuning });
    signal.throwIfAborted();
    recordDiagnostic('runtime_request', { provider, phase: 'complete', duration_ms: Date.now() - started });
    return result;
  } catch (error) {
    recordDiagnostic('runtime_request', { provider, phase: 'failed', error, duration_ms: Date.now() - started });
    if (signal.aborted) throw signal.reason;
    throw error;
  }
}
