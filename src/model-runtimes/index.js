import { runtimeInput, runtimeKind } from './common.js';
import { codexModels, codexReply, createCodexSession } from './codex.js';
import { claudeModels, claudeReply } from './claude.js';
import { recordDiagnostic } from '../diagnostics.js';

export async function localModels(kind, signal) {
  return runtimeKind(kind) === 'codex' ? codexModels(signal) : claudeModels(signal);
}

// Long-lived runtime processes owned by one agent. Only Codex is reused: the
// Claude SDK keeps one conversation per query, which would duplicate Wingman's
// authoritative history, so each Claude request still opens its own query.
export function createRuntimeSessions(dependencies = {}) {
  let codex = null;
  return {
    get codex() { return (codex ??= createCodexSession(dependencies.codex)); },
    close() { codex?.close(); codex = null; },
  };
}

export async function localReply(kind, messages, onText, signal, options) {
  if ([options.tuning?.temperature, options.tuning?.topP, options.tuning?.maxTokens].some(value => value != null)) {
    throw new Error('Local sign-in runtimes do not support Wingman temperature, top-p, or max-token overrides. Clear those settings to continue.');
  }
  if (options.mode !== 'bridge') throw new Error('Local sign-in providers use Wingman’s text bridge. Select /tools bridge.');
  const provider = runtimeKind(kind), started = Date.now();
  recordDiagnostic('runtime_request', { provider, phase: 'start' });
  try {
    const result = provider === 'codex'
      ? await codexReply(runtimeInput(messages), replyOptions(signal, onText, options), { session: options.runtimeSession?.codex })
      : await claudeReply(runtimeInput(messages), replyOptions(signal, onText, options));
    signal.throwIfAborted();
    recordDiagnostic('runtime_request', { provider, phase: 'complete', duration_ms: Date.now() - started });
    return result;
  } catch (error) {
    recordDiagnostic('runtime_request', { provider, phase: 'failed', error, duration_ms: Date.now() - started });
    if (signal.aborted) throw signal.reason;
    throw error;
  }
}

function replyOptions(signal, onText, options) {
  return { model: options.model ?? process.env.MODEL, signal, onText, onReasoning: options.onReasoning ?? (() => {}), tuning: options.tuning };
}
