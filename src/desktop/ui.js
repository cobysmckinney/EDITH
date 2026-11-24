import { recordDiagnostic } from '../diagnostics.js';
import { formatToolApproval } from '../ui-helpers.js';
import { COMMAND_DETAILS, describeTool } from '../repl-style.js';
import { toolResultDetail, isToolFailure } from '../tool-results.js';

const count = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const firstLine = (text) => String(text ?? '').split(/\r?\n/).find((line) => line.trim())?.trim().slice(0, 200) ?? '';

// One line for a step row. Failures lead with the error or stderr, since that
// is what explains them.
function stepSummary(result, failed) {
  if (failed) {
    if (result?.error) return firstLine(result.error);
    return `exit ${result.exit_code} · ${firstLine(result.stderr) || firstLine(result.stdout) || 'command failed'}`;
  }
  if (typeof result?.exit_code === 'number') return firstLine(result.stdout) || 'exit 0';
  if (Array.isArray(result?.files)) return count(result.files.length, 'entry', 'entries');
  if (Array.isArray(result?.matches)) return count(result.matches.length, 'match', 'matches');
  if (typeof result?.total_lines === 'number') return count(result.total_lines, 'line', 'lines');
  return typeof result?.action === 'string' ? result.action.replaceAll('_', ' ') : 'done';
}

export const APPEND_FLUSH_MS = 16;

// The agent's UI contract, independent of Electron so lifecycle and approval
// behavior can be exercised without a window or a live model.
export function createDesktopUI(send, onClose = () => {}) {
  let closed = false, viewMode = 'splash', serial = 0, pending = null, meta = null;
  let phase = 'Starting', busy = false, collapsed = true;
  // Streamed tokens are batched into at most one IPC message per entry every
  // APPEND_FLUSH_MS. Any other event flushes them first, so order is kept.
  let appendBuffer = new Map(), appendTimer = null;
  const flushAppends = () => {
    clearTimeout(appendTimer); appendTimer = null;
    if (!appendBuffer.size) return;
    const batch = appendBuffer; appendBuffer = new Map();
    if (!closed) for (const [id, text] of batch) send({ type: 'append', id, text });
  };
  // Each tool call is a step with its own id, so concurrent calls in a batch
  // finish on the right row.
  const steps = new WeakMap();
  const startStep = (tool) => {
    const step = { id: ++serial, startedAt: Date.now() };
    steps.set(tool, step);
    emit('step-start', { id: step.id, label: describeTool(tool) });
    return step;
  };
  const emit = (type, data = {}) => { flushAppends(); if (!closed) send({ type, ...data }); };
  const queueAppend = (id, text) => {
    if (closed) return;
    appendBuffer.set(id, (appendBuffer.get(id) ?? '') + text);
    appendTimer ??= setTimeout(flushAppends, APPEND_FLUSH_MS);
  };
  const request = (kind, fields) => {
    if (closed) return Promise.resolve(null);
    ui.cancelModal();
    return new Promise(resolve => {
      const id = ++serial;
      pending = { id, resolve, event: { id, kind, ...fields } };
      emit('prompt', pending.event);
    });
  };
  const ui = {
    get closed() { return closed; },
    get viewMode() { return viewMode; },
    get collapsed() { return collapsed; },
    get prompting() { return pending !== null; },
    setMeta(value) { meta = value; emit('meta', { meta, model: process.env.MODEL || '' }); },
    setState(value, running = false) { phase = value; busy = running; emit('state', { phase, busy }); },
    beginRun() { emit('run-start'); },
    setUsage(usage) { emit('usage', { text: usage.text || '', sessionText: usage.sessionText || '' }); },
    setPlan(plan) { emit('plan', { plan: plan.map(({ text, status }) => ({ text, status })) }); },
    endRun(outcome) { emit('finished', { outcome }); },
    message(role, text) {
      const entry = { id: ++serial, role: String(role), text: String(text) };
      if (/ERROR/.test(entry.role)) recordDiagnostic('ui_error', { error: entry.text });
      emit('message', { entry });
      return entry;
    },
    append(entry, text) { entry.text += text; queueAppend(entry.id, String(text)); },
    flush: flushAppends,
    activity(text) { emit('activity', { text: String(text) }); },
    clearActivity() { emit('clear-activity'); },
    hideActivity() { emit('activity-visible', { visible: false }); },
    toggleActivity() { emit('activity-visible'); },
    toggleCollapsed() { collapsed = !collapsed; emit('reasoning-visible', { visible: !collapsed }); },
    enterConversation() { viewMode = 'conversation'; },
    showSplash() { viewMode = 'splash'; },
    showStatus() { ui.message('STATUS', `${phase}\n${process.env.MODEL || 'No model configured'}`); },
    follow() { emit('follow'); },
    focusInput() { emit('focus'); },
    restoreInput(text) { emit('restore-input', { text }); },
    reset() { ui.cancelModal(); viewMode = 'splash'; collapsed = true; emit('reset'); },
    notice(title, text) { ui.message(title, text); return Promise.resolve(false); },
    cancelModal() {
      if (!pending) return;
      const current = pending; pending = null;
      emit('dismiss-prompt', { id: current.id });
      current.resolve(null);
    },
    answer(id, value) {
      if (!pending || pending.id !== id || !(value === null || typeof value === 'string')) return false;
      const current = pending; pending = null;
      emit('dismiss-prompt', { id });
      current.resolve(value);
      return true;
    },
    async ask(label, secret = false, options = {}) {
      const answer = await request('input', { label, secret, title: options.title || 'Settings', initial: secret ? '' : options.initial || '' });
      if (answer === null) throw new Error(options.cancelMessage || 'Cancelled.');
      return answer || options.initial || '';
    },
    pickModel(models) { return request('choice', { title: 'Choose a model', items: models.map(value => ({ key: value, label: value })) }); },
    pickSetting(items) { return request('choice', { title: 'Settings', items }); },
    async editGuidance(initial, save) {
      const value = await request('editor', { title: 'Workspace instructions', label: 'AGENTS.md', initial });
      return value === null ? null : save(value);
    },
    // Resolves true (once), "always" (and remember a rule) or false.
    async confirmTool(tool, { signal, allowAlways = false } = {}) {
      if (signal?.aborted) return false;
      const cancel = () => ui.cancelModal();
      signal?.addEventListener('abort', cancel, { once: true });
      try {
        const answer = await request('confirm', { title: 'Allow this action?', label: formatToolApproval(tool), allowAlways });
        return answer === 'approve' ? true : answer === 'always' && allowAlways ? 'always' : false;
      } finally { signal?.removeEventListener('abort', cancel); }
    },
    toolStarted(tool) {
      startStep(tool);
      ui.setState(describeTool(tool), true);
    },
    toolFinished(tool, result) {
      const failed = isToolFailure(result);
      const step = steps.get(tool) ?? startStep(tool);
      steps.delete(tool);
      emit('step-finish', { id: step.id, ok: !failed, summary: stepSummary(result, failed),
        detail: toolResultDetail(result), duration_ms: Date.now() - step.startedAt });
      for (const warning of result?.warnings || []) ui.activity(warning);
    },
    initialize() { emit('initialize', { commands: COMMAND_DETAILS }); },
    // A reloaded renderer starts empty: send it what it needs to carry on.
    replay() {
      ui.initialize();
      if (meta) emit('meta', { meta, model: process.env.MODEL || '' });
      emit('reasoning-visible', { visible: !collapsed });
      emit('state', { phase, busy });
      ui.message('SYSTEM', 'The window reloaded after a display problem. Earlier messages in this view are not shown; the conversation itself is intact.');
      // Steps and text of a run in progress belong to a turn in the new page.
      if (busy) emit('run-start');
      if (pending) emit('prompt', pending.event);
    },
    close() { if (closed) return; ui.cancelModal(); flushAppends(); closed = true; onClose(); },
  };
  return ui;
}
