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

// Command-safety findings as plain, bounded strings: { category, label, reason }.
const MAX_RISK_FINDINGS = 20;
const riskText = (value, limit) => (typeof value === 'string' ? value.slice(0, limit) : '');
export function riskFindings(risk) {
  if (!Array.isArray(risk?.findings)) return [];
  return risk.findings.slice(0, MAX_RISK_FINDINGS).filter((finding) => finding && typeof finding === 'object')
    .map((finding) => ({ category: riskText(finding.category, 40), label: riskText(finding.label, 200), reason: riskText(finding.reason, 500) }))
    .filter((finding) => finding.label || finding.reason);
}

function describeApproval(tool) {
  try { return tool?.name ? describeTool({ name: String(tool.name), args: tool.args ?? {} }) : ''; }
  catch { return String(tool?.name ?? ''); }
}

const LEARNED_KINDS = new Set(['skill', 'memory', 'merge', 'archive', 'curator']);
export function learnedNotice(notice, id) {
  const text = (value, limit) => (typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f]+/g, ' ').slice(0, limit) : '');
  return {
    id, kind: LEARNED_KINDS.has(notice.kind) ? notice.kind : 'skill', status: notice.status === 'queued' ? 'queued' : 'applied',
    action: text(notice.action, 20), name: text(notice.name, 64), version: Number.isSafeInteger(notice.version) ? notice.version : null,
    suggestionId: text(notice.suggestionId, 40) || null, text: text(notice.text, 300),
  };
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
    // The prompt carries the formatted label (which leads with any risk
    // warning), the tool name, a short description, and the command-safety
    // findings as data so the renderer can show them as a warning.
    // elevated: true (run_shell_elevated) adds `elevated: true` to the prompt
    // so the card shows "Runs as Administrator"; such prompts never offer
    // "Always allow".
    async confirmTool(tool, { signal, allowAlways = false, risk, elevated = false } = {}) {
      if (signal?.aborted) return false;
      const cancel = () => ui.cancelModal();
      signal?.addEventListener('abort', cancel, { once: true });
      try {
        const findings = riskFindings(risk ?? tool?.risk);
        const admin = elevated === true || tool?.elevated === true;
        if (admin) allowAlways = false;
        const answer = await request('confirm', { title: admin ? 'Run as Administrator?' : 'Allow this action?', label: formatToolApproval(tool), allowAlways,
          tool: String(tool?.name ?? ''), description: describeApproval(tool), ...(findings.length ? { risk: { findings } } : {}),
          ...(admin ? { elevated: true } : {}) });
        return answer === 'approve' ? true : answer === 'always' && allowAlways ? 'always' : false;
      } finally { signal?.removeEventListener('abort', cancel); }
    },
    // This chat's elevated (Administrator) session started or ended.
    adminSession({ active } = {}) { emit('admin-session', { active: active === true }); },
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
    // A notice from the background learning loop: plain, bounded fields only.
    learned(notice = {}) { emit('learned', { notice: learnedNotice(notice, ++serial) }); },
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
