import { recordDiagnostic } from '../diagnostics.js';
import { formatToolApproval } from '../ui-helpers.js';
import { effectView, reasonView } from '../approval-wording.js';
import { compactLine, describeTool } from '../repl-style.js';
import { DESKTOP_COMMAND_DETAILS } from '../agent/command-catalog.js';
import { isToolFailure } from '../tool-results.js';
import { toolStepLabel, toolStepSummary, toolStepDetail } from '../tool-presentation.js';
import { createProgressThrottle, cleanProgressText } from './step-progress.js';
import { MAX_SIDE_QUESTION_CHARS } from '../agent/side-question.js';
import { MAX_QUESTION_CHARS, MAX_ASK_OPTIONS } from '../agent/ask-user.js';
import { activityFields } from './activity-event.js';
import { createFileRecord } from './turn-files.js';
import { isArtifactType } from '../artifacts/kinds.js';
import { ARTIFACT_ID } from '../artifacts/store.js';
import { configWarningList } from './config-warnings.js';

// A subagent's report counts as a failed step when it failed or was stopped.
function stepFailed(result) {
  return isToolFailure(result) || (result?.action === 'agent_report' && ['failed', 'stopped'].includes(result.status));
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

// run_remote targets as plain, bounded data: { count, hosts, reasons }.
const MAX_TARGET_HOSTS = 100;
function approvalTargets(targets) {
  if (!targets || typeof targets !== 'object' || !Array.isArray(targets.hosts)) return null;
  const hosts = targets.hosts.slice(0, MAX_TARGET_HOSTS).filter((host) => host && typeof host.name === 'string')
    .map((host) => ({ name: riskText(host.name, 80), production: host.production === true, read_only: host.read_only === true,
      ...(host.destination ? { destination: riskText(host.destination, 350) } : {}) }));
  const count = Number.isSafeInteger(targets.count) && targets.count >= hosts.length ? targets.count : hosts.length;
  const reasons = (Array.isArray(targets.reasons) ? targets.reasons : []).slice(0, 5).map((reason) => riskText(reason, 300)).filter(Boolean);
  return { count, hosts, reasons };
}

// The credential prompt's answer must be exactly { username, password }
// strings; the password is never echoed back to the renderer.
function credentialAnswer(value) {
  if (value === null) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const keys = Object.keys(value);
  if (keys.length !== 2 || typeof value.username !== 'string' || typeof value.password !== 'string') return undefined;
  if (value.username.length > 256 || value.password.length > 1024) return undefined;
  return { username: value.username, password: value.password };
}

// Tools that get no step row (#742): the plan has its own panel.
export const STEPLESS_TOOLS = new Set(['update_plan']);
const MAX_STEP_TARGET = 2_000;

// A step row's label and the full target its details show (#742). A file or
// folder shows by its name ("Reading · notes.md"), never a clipped path; the
// whole path is in the step's details.
export function stepLabel(tool) {
  try {
    const args = tool?.args && typeof tool.args === 'object' ? tool.args : {};
    const { label, target } = toolStepLabel({ name: String(tool?.name ?? ''), args });
    const clean = compactLine(target, MAX_STEP_TARGET);
    if (!clean) return { label };
    const isPath = [args.path, args.filename].some((value) => typeof value === 'string' && value && value === target);
    const shown = isPath ? fileName(clean) : compactLine(clean, 65);
    return { label: `${label} · ${shown}`, ...(shown !== clean ? { target: clean } : {}) };
  } catch { return { label: String(tool?.name ?? 'Tool') }; }
}

// The last part of a path, or the path itself when it has none ("C:\\").
function fileName(path) {
  const parts = path.split(/[\\/]+/).filter(Boolean);
  const last = parts.at(-1) ?? '';
  return parts.length > 1 && last && !/^[A-Za-z]:$/.test(last) ? last : path;
}

// An unknown context window as the renderer is told about it: plain, bounded fields.
function windowNotice(value) {
  if (!value || typeof value !== 'object' || typeof value.providerId !== 'string' || typeof value.model !== 'string') return null;
  return { providerId: value.providerId.slice(0, 200), provider: String(value.provider ?? '').slice(0, 200), model: value.model.slice(0, 200),
    assumedTokens: Number.isSafeInteger(value.assumedTokens) ? value.assumedTokens : null };
}

function describeApproval(tool) {
  try { return tool?.name ? describeTool({ name: String(tool.name), args: tool.args ?? {} }) : ''; }
  catch { return String(tool?.name ?? ''); }
}

// notebook: a bot's notebook, updated from its chat (name is the bot's id).
const LEARNED_KINDS = new Set(['skill', 'memory', 'merge', 'archive', 'curator', 'notebook']);
export function learnedNotice(notice, id) {
  const text = (value, limit) => (typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f]+/g, ' ').slice(0, limit) : '');
  return {
    id, kind: LEARNED_KINDS.has(notice.kind) ? notice.kind : 'skill', status: notice.status === 'queued' ? 'queued' : 'applied',
    action: text(notice.action, 20), name: text(notice.name, 64), version: Number.isSafeInteger(notice.version) ? notice.version : null,
    suggestionId: text(notice.suggestionId, 40) || null, text: text(notice.text, 300),
  };
}

// An artifact as the renderer is told about it: plain, bounded fields. The
// file's path is not among them.
export function artifactNotice(view) {
  if (!view || typeof view.id !== 'string' || !ARTIFACT_ID.test(view.id) || !isArtifactType(view.kind)) return null;
  const text = (value, limit) => (typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f]+/g, ' ').slice(0, limit) : '');
  const count = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : 0);
  return { id: view.id, kind: view.kind, title: text(view.title, 120), name: text(view.name, 200), bytes: count(view.bytes),
    version: Math.max(1, count(view.version)), updatedAt: count(view.updatedAt) };
}

export const APPEND_FLUSH_MS = 16;
const FOLLOW_UP_STATES = new Set(['queued', 'applied', 'cancelled']);
const SIDE_PHASES = new Set(['start', 'delta', 'done', 'error']);

// The agent's UI contract, independent of Electron so lifecycle and approval
// behavior can be exercised without a window or a live model.
export function createDesktopUI(send, onClose = () => {}) {
  let closed = false, viewMode = 'splash', serial = 0, pending = null, meta = null;
  let phase = 'Starting', collapsed = true;
  // The settings-file problems last sent (ui.configWarnings), as JSON.
  let sentConfigWarnings = '[]';
  // Streamed tokens are batched into at most one IPC message per entry every
  // APPEND_FLUSH_MS. Any other event flushes them first, so order is kept.
  let appendBuffer = new Map(), appendTimer = null;
  // The streamed text of a side answer (/btw), batched the same way.
  let sideBuffer = null;
  // Files the replies of this chat wrote (src/desktop/turn-files.js).
  const files = createFileRecord();
  const flushAppends = () => {
    clearTimeout(appendTimer); appendTimer = null;
    const batch = appendBuffer, side = sideBuffer;
    appendBuffer = new Map(); sideBuffer = null;
    if (closed) return;
    for (const [id, text] of batch) send({ type: 'append', id, text });
    if (side) send({ type: 'side', id: side.id, phase: 'delta', text: side.text });
  };
  // Each tool call is a step with its own id, so concurrent calls in a batch
  // finish on the right row. A subagent's calls name their parent step (the
  // delegate_task call) and the subagent, so the renderer can nest them.
  const steps = new WeakMap();
  const startStep = (tool, nested) => {
    const step = { id: ++serial, startedAt: Date.now() };
    steps.set(tool, step);
    const parent = nested?.parent ? steps.get(nested.parent) : null;
    emit('step-start', { id: step.id, ...stepLabel(tool), ...(parent ? { parent: parent.id } : {}),
      ...(tool.botId ? { speaker: tool.botId } : {}),
      ...(nested?.agent ? { agent: String(nested.agent).slice(0, 40) } : {}) });
    return step;
  };
  const emit = (type, data = {}) => { flushAppends(); if (!closed) send({ type, ...data }); };
  // A running step's output, for the user only: throttled per step and
  // bounded, never recorded in diagnostics or the model's history.
  const progress = createProgressThrottle((id, text) => {
    const clean = cleanProgressText(text);
    if (clean) emit('step-progress', { id, text: clean });
  });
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
    get prompting() { return pending !== null; },
    // First-run setup happens in Settings, AI model (the provider form with
    // its service presets and connection check), not in prompt cards.
    setupInSettings: true,
    // meta.model is this chat's own model when it has one.
    setMeta(value) { meta = value; emit('meta', { meta, model: value?.model || process.env.MODEL || '' }); },
    setState(value, running = false) { phase = value; emit('state', { phase, busy: running }); },
    beginRun() { files.startRun(); emit('run-start'); },
    setUsage(usage) { emit('usage', { text: usage.text || '', sessionText: usage.sessionText || '' }); },
    setPlan(plan) { emit('plan', { plan: plan.map(({ text, status }) => ({ text, status })) }); },
    // The chat's model does not report its context window (#742): the model
    // picker marks it and Settings, AI model lists it. null: the window is known.
    contextWindow(unknown) { emit('context-window', { unknown: windowNotice(unknown) }); },
    // The problems in the settings file as each request reads them (#756):
    // Settings lists them and the sidebar marks Settings. Sent when they
    // change; never posted in the chat.
    configWarnings(warnings) {
      const list = configWarningList(warnings);
      const key = JSON.stringify(list);
      if (key === sentConfigWarnings) return;
      sentConfigWarnings = key;
      emit('config-warnings', { warnings: list });
    },
    // done: the model marked the work finished (src/agent/mark-done.js); the
    // chat manager may move the chat to Done once the user has seen it.
    endRun(outcome, { done = false } = {}) {
      // The files this reply wrote, shown under it with "Show in folder".
      const written = files.finishRun();
      if (written.files.length) emit('turn-files', written);
      emit('finished', { outcome, ...(done === true ? { done: true } : {}) });
    },
    // The path behind a file id of a 'turn-files' event, or null.
    recordedFile: (id) => files.pathOf(id),
    // options.retry: a failed chat turn that "Try again" can repeat (/continue).
    message(role, text, options = {}) {
      const entry = { id: ++serial, role: String(role), text: String(text), ...(options?.retry === true ? { retry: true } : {}) };
      if (/ERROR/.test(entry.role)) recordDiagnostic('ui_error', { error: entry.text });
      // A copy: append() grows the returned entry, and a stored 'message'
      // event (the replay buffer) must keep the text it was sent with, or a
      // rebuilt view shows streamed text twice (#394).
      emit('message', { entry: { ...entry } });
      return entry;
    },
    append(entry, text) { entry.text += text; queueAppend(entry.id, String(text)); },
    flush: flushAppends,
    activity(text, level) { emit('activity', activityFields(text, level)); },
    toggleActivity() { emit('activity-visible'); },
    toggleCollapsed() { collapsed = !collapsed; emit('reasoning-visible', { visible: !collapsed }); },
    // "Show reasoning in replies" (the Activity drawer): this flag is the one
    // owner, so /thinking and a reload agree with the box (#502).
    setReasoningVisible(visible) { collapsed = !visible; emit('reasoning-visible', { visible }); return visible; },
    enterConversation() { viewMode = 'conversation'; },
    showSplash() { viewMode = 'splash'; },
    showStatus() { ui.message('STATUS', `${phase}\n${meta?.model || process.env.MODEL || 'No model configured'}`); },
    follow() { emit('follow'); },
    focusInput() { emit('focus'); },
    restoreInput(text) { emit('restore-input', { text }); },
    // A follow-up sent while a task runs: 'queued' until the model reads it
    // ('applied'), or 'cancelled' when the task stops first. next: a note
    // the user handed back with a browser tab while the chat was idle, sent
    // with their next message (src/desktop/chats.js handBackNote).
    followUp({ status, text, next = false } = {}) {
      if (!FOLLOW_UP_STATES.has(status)) return;
      emit('follow-up', { status, text: String(text ?? ''), ...(next === true ? { next: true } : {}) });
    },
    // The answer to a side question (/btw), shown beside the conversation:
    // { id, type: 'start' (question) | 'delta' (text) | 'done' | 'error' (text) }.
    sideAnswer({ id, type, question, text } = {}) {
      if (closed || !Number.isSafeInteger(id) || !SIDE_PHASES.has(type)) return;
      if (type === 'delta') {
        if (typeof text !== 'string' || !text) return;
        if (sideBuffer && sideBuffer.id !== id) flushAppends();
        sideBuffer = { id, text: (sideBuffer?.text ?? '') + text };
        appendTimer ??= setTimeout(flushAppends, APPEND_FLUSH_MS);
        return;
      }
      emit('side', { id, phase: type, ...(type === 'start' ? { question: String(question ?? '').slice(0, MAX_SIDE_QUESTION_CHARS) } : {}),
        ...(type === 'error' ? { text: String(text ?? '').slice(0, 1000) } : {}) });
    },
    reset() { ui.cancelModal(); viewMode = 'splash'; collapsed = true; files.clear(); emit('reset'); },
    notice(title, text) { ui.message(title, text); return Promise.resolve(false); },
    // /help and /docs [topic]: the desktop shows its Help page instead of
    // posting the manual into the conversation. topic: a name from the
    // Help topic list, or null for the index.
    // query: words to search for when no topic matched them.
    openHelp(topic = null, query = '') {
      emit('open-help', { topic: typeof topic === 'string' && /^[a-z0-9-]{1,64}$/.test(topic) ? topic : null,
        query: typeof query === 'string' ? query.slice(0, 100) : '' });
      return Promise.resolve(false);
    },
    // /schedule: the desktop shows the Bots page's Upcoming view, where the
    // scheduled tasks and bots are listed by their next run.
    openSchedule() {
      emit('open-schedule', {});
      return Promise.resolve(false);
    },
    cancelModal() {
      if (!pending) return;
      const current = pending; pending = null;
      emit('dismiss-prompt', { id: current.id });
      current.resolve(null);
    },
    answer(id, value) {
      if (!pending || pending.id !== id || pending.event.kind === 'credential' || !(value === null || typeof value === 'string')) return false;
      const current = pending; pending = null;
      emit('dismiss-prompt', { id });
      current.resolve(value);
      return true;
    },
    // Answers a 'credential' prompt only: { username, password } or null.
    answerCredential(id, value) {
      const answer = credentialAnswer(value);
      if (!pending || pending.id !== id || pending.event.kind !== 'credential' || answer === undefined) return false;
      const current = pending; pending = null;
      emit('dismiss-prompt', { id });
      current.resolve(answer);
      return true;
    },
    // A secure credential prompt for a remote host. The event carries only
    // the host and a title; the answer goes to the main process and is
    // never sent back to the renderer or the model. Resolves
    // { username, password } or null.
    async requestCredential({ host, address, signal } = {}) {
      if (signal?.aborted) return null;
      const cancel = () => ui.cancelModal();
      signal?.addEventListener('abort', cancel, { once: true });
      try {
        return await request('credential', { title: 'Credential for remote host', host: String(host ?? '').slice(0, 80),
          address: String(address ?? '').slice(0, 253),
          label: 'Orion stores it encrypted for your Windows account (DPAPI). The model only sees the credential name.' });
      } finally { signal?.removeEventListener('abort', cancel); }
    },
    async ask(label, secret = false, options = {}) {
      const answer = await request('input', { label, secret, title: options.title || 'Settings', initial: secret ? '' : options.initial || '' });
      if (answer === null) throw new Error(options.cancelMessage || 'Cancelled.');
      return answer || options.initial || '';
    },
    // ask_user (src/agent/ask-user.js): a question card with its choices and
    // a line for a typed answer. Resolves the answer text, or null when the
    // card was dismissed (or the task stopped).
    async askUser({ question, options = [], signal } = {}) {
      if (signal?.aborted) return null;
      const cancel = () => ui.cancelModal();
      signal?.addEventListener('abort', cancel, { once: true });
      try {
        const items = (Array.isArray(options) ? options : []).slice(0, MAX_ASK_OPTIONS).map(label => ({ key: String(label).slice(0, 200), label: String(label).slice(0, 200) }));
        return await request('question', { title: 'Orion asks', label: String(question ?? '').slice(0, MAX_QUESTION_CHARS), items });
      } finally { signal?.removeEventListener('abort', cancel); }
    },
    // The unfinished task the next plain message continues ({ objective,
    // outcome }), or null: the chip over the message box.
    setContinuation(value) {
      const continuation = value && typeof value.objective === 'string'
        ? { objective: value.objective.slice(0, 200), outcome: String(value.outcome ?? '').slice(0, 40) } : null;
      emit('continuation', { continuation });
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
    // "Always allow". targets (run_remote) lists the target hosts.
    // agent: the subagent asking, shown on the card.
    // plan: a plan-mode proposal (propose_plan); the card shows the plan.
    // alwaysScope: what "Always allow" saves, shown with it; alwaysUnavailable:
    // why it is not offered for this call.
    async confirmTool(tool, { signal, allowAlways = false, alwaysScope, alwaysUnavailable, risk, elevated = false, targets, agent, plan = false } = {}) {
      if (signal?.aborted) return false;
      const cancel = () => ui.cancelModal();
      signal?.addEventListener('abort', cancel, { once: true });
      try {
        const findings = riskFindings(risk ?? tool?.risk);
        const admin = elevated === true || tool?.elevated === true;
        if (admin) allowAlways = false;
        const hosts = approvalTargets(targets ?? tool?.targets);
        // What the call will do (built by Orion's code) and the model's
        // reason, each as bounded plain data (src/approval-wording.js).
        const effect = effectView(tool?.effect);
        const reason = effect ? reasonView(tool?.reason) : '';
        const answer = await request('confirm', { title: admin ? 'Run as Administrator?' : 'Allow this action?', label: formatToolApproval(tool), allowAlways,
          tool: String(tool?.name ?? ''), description: describeApproval(tool), ...(findings.length ? { risk: { findings } } : {}),
          ...(effect ? { effect } : {}), ...(reason ? { reason } : {}),
          ...(tool?.reviewRequired === true ? { reviewRequired: true } : {}),
          ...(admin ? { elevated: true } : {}), ...(hosts ? { targets: hosts } : {}),
          ...(allowAlways && typeof alwaysScope === 'string' && alwaysScope ? { alwaysScope: alwaysScope.slice(0, 2_000) } : {}),
          ...(!allowAlways && !admin && typeof alwaysUnavailable === 'string' && alwaysUnavailable ? { alwaysUnavailable: alwaysUnavailable.slice(0, 500) } : {}),
          ...(typeof (agent ?? tool?.agent) === 'string' ? { agent: String(agent ?? tool.agent).slice(0, 40) } : {}),
          ...(plan === true ? { plan: true, title: 'Approve this plan?', planText: String(tool?.approval_text ?? '').slice(0, 20_000) } : {}) });
        return answer === 'approve' ? true : answer === 'always' && allowAlways ? 'always' : false;
      } finally { signal?.removeEventListener('abort', cancel); }
    },
    // This chat's elevated (Administrator) session started or ended.
    adminSession({ active } = {}) { emit('admin-session', { active: active === true }); },
    // nested: { parent, agent } for a subagent's call. It never replaces the
    // chat's own status line.
    toolStarted(tool, nested) {
      if (STEPLESS_TOOLS.has(tool?.name)) return;
      startStep(tool, nested);
      if (!nested) ui.setState(stepLabel(tool).label, true);
    },
    toolFinished(tool, result, nested) {
      const failed = stepFailed(result);
      files.add(result);
      if (STEPLESS_TOOLS.has(tool?.name)) {
        for (const warning of result?.warnings || []) ui.activity(warning, 'warning');
        return;
      }
      const step = steps.get(tool) ?? startStep(tool, nested);
      steps.delete(tool);
      progress.drop(step.id);
      emit('step-finish', { id: step.id, ok: !failed, summary: toolStepSummary(tool, result, failed),
        detail: toolStepDetail(tool, result), duration_ms: Date.now() - step.startedAt });
      for (const warning of result?.warnings || []) ui.activity(warning, 'warning');
    },
    // Output a running tool produced so far: a chunk to append to its row.
    // Ignored once the step has finished.
    toolProgress(tool, text) {
      const step = steps.get(tool);
      if (!step || closed || typeof text !== 'string' || !text) return;
      progress.push(step.id, text);
    },
    // A document this chat created or showed (create_artifact, show_artifact).
    // show: bring it into view; card: add its card to the reply in progress.
    artifact(view = {}, { show = true, card = true } = {}) {
      const artifact = artifactNotice(view);
      if (artifact) emit('artifact', { artifact, show: show === true, card: card === true });
    },
    // A notice from the background learning loop: plain, bounded fields only.
    learned(notice = {}) { emit('learned', { notice: learnedNotice(notice, ++serial) }); },
    initialize() { emit('initialize', { commands: DESKTOP_COMMAND_DETAILS }); },
    close() { if (closed) return; ui.cancelModal(); flushAppends(); progress.clear(); closed = true; onClose(); },
  };
  return ui;
}
