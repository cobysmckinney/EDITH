import { runtimeKind } from "./model-runtimes/common.js";
import { existsSync, readFileSync, lstatSync } from "node:fs";
import { randomUUID, createHash } from "node:crypto";
import { join } from "node:path";
import { sameFile } from "./paths.js";
import {
  saveSession, listSessions, loadSession, deleteSession, makeSessionId,
  saveRecovery, releaseRecovery, assertRecoveryAvailable, pruneRecoverySessions,
} from "./sessions.js";
import {
  CONFIG_PATH, AGENTS_PATH, LEGACY_NOTES_PATH, SKILLS_DIR, TOOLS_DIR,
  DEFAULT_MAX_TOOL_ROUNDS, HARD_MAX_TOOL_ROUNDS, README_PATH,
  SKILL_NAME_PATTERN, SHELL_TOOL_NAME, SHELL_DESCRIPTION, DEFAULT_SHELL_TIMEOUT_MS, MAX_SHELL_TIMEOUT_MS, MAX_SHELL_OUTPUT_CHARS, MAX_PARALLEL_TOOLS
} from "./constants.js";
import { TOOL_DEFINITIONS, providerToolDefinitions, isReadOnlyTool } from "./tool-definitions.js";
import {
  loadConfig, readSavedConfig, saveConfig, readAgentsContext, readWorkspaceGuidance, saveGuidance,
  normalizeConfigValue, normalizeToolMode, guidanceSharingEnabled, ensureExtensionDirs,
  readTunables
} from "./config.js";
import { fitRequestHistory, compactHistory, renderTranscript, SUMMARY_INSTRUCTIONS, SUMMARY_PREFIX, PROTOCOL_ERROR_PREFIX, CLIENT_NOTE_PREFIX } from "./context.js";
import { boundToolResult, toolOperationKey, toolResultFingerprint, awaitWithSignal } from "./tool-results.js";
import { fetchAvailableModels, changeModel, executeLlmCall } from "./api.js";
import { readBuiltInSkills, readUserSkills, loadCustomTools } from "./extensions.js";
import { TOOL_REGISTRY } from "./tools.js";
import { collectCsvBatch } from './document-extraction.js';
import { resolveAbsPath, canonicalPath } from './paths.js';
import { isAbsolute } from 'node:path';
import { createBatch, resumeBatch, interpretBatch, accountBatch, reconcileBatchEffect } from './batch-accounting.js';
import { buildRequestMessages, prepareToolCalls, looksLikeDetachedToolRefusal, BridgeProtocolError, toolResultMessage, mergeConsecutiveUserMessages } from "./protocol.js";
import { createResponseView, createThinkingView } from "./ui-helpers.js";
import { imageMessageForComputerResult } from "./vision.js";
import { MAX_IMAGE_BYTES } from "./image-format.js";
import { resetCuaSession, shutdownCua, setCuaAuthorizationPrompt } from "./computer/cua.js";
import { createTelemetry } from "./telemetry.js";
import { recordDiagnostic } from "./diagnostics.js";
import { loadApprovalRules, decideApproval, addApprovalRule, alwaysAllowRule, describeRule } from "./approvals.js";
import { reportIncident, onIncidentSaved } from "./incidents.js";
import { setDebugStateProvider, collectDebugPack, saveDebugPack, listDebugPacks } from "./debug.js";
import { createAgentToolHandlers, planSummary } from "./agent-tools.js";
import { memoryIndexText } from "./memory.js";
import { updateActiveProvider } from "./providers.js";
import { createTaskEvidence, taskOutcome, TaskEvidenceCapacityError } from "./task-evidence.js";
import { workflowCandidate, rerunWorkflowFixture } from "./workflow-candidate.js";
import { createUsageTracker, formatUsage, ledgerTotals } from "./usage.js";
import { runDelegateTask } from "./delegate.js";
import { readJobs, findJob, removeJob, setJobEnabled, updateJobs, describeJob } from "./schedule.js";
import { schedulerStatus } from "./scheduler.js";
import { storeAttachmentFromPath, describeAttachments, attachmentRecord, imagePartsFor, MAX_ATTACHMENTS } from "./attachments.js";
import { LOG_DIR, DEBUG_DIR, APPROVALS_PATH } from "./constants.js";

const HELP_TEXT = `EDITH COMMANDS

/task
  Show active task ID, objective, and unresolved action IDs. Ordinary messages
  start a new task without inheriting earlier obligations.
/continue <task-id> <message>
  Explicitly link a follow-up to the active task and its obligations.
/update <task-id> <message>
  Correct the running task before its next action or final answer; prior effects cannot be undone.
/scope-drop <action-id>
  Remove an action from completion scope, retaining its historical outcome
  and unknown-effect retry protection.
/new
  Clear local conversation context and return to the EDITH splash screen.
  Saved configuration, AGENTS.md, selected model, and workspace files remain.

/save
  Save the idle conversation privately in ~/.edith/sessions.
/sessions [delete <id> [<id> ...]]
  List manual saves and recovery checkpoints, or delete a saved record.
/resume <id> [--here]
  Restore idle history without running saved operations. --here explicitly accepts
  a different workspace; current endpoint/model stay unchanged. Inspect uncertain
  tool outcomes before continuing. Tool mode is restored for this conversation.
  Automatic atomic recovery is on by default at tool/turn boundaries; newest 10
  inactive recovery records are retained, plus live/unknown-owner records.
  Set RECOVERY_ENABLED=0 in ~/.edith/config to disable future checkpoints.

/settings
  Open Settings. Change API URL, API key, model, tool mode, and AGENTS.md.

/models [filter]
  Fetch models from the configured endpoint and pick one by number.

/model [model-id]
  Show or change the active model.

/skills [list|show <name>|run <name> <task>|path]
  Browse built-in and personal workflows, read one, or start a task with it.
  Includes computer use, ticket triage, research, inbox triage, data entry,
  and troubleshooting. Personal workflows live in ~/.edith/skills.

/author-skill <name> [description]
  Teach EDITH a new reusable skill by describing the task in conversation
  instead of recording one. EDITH interviews you with follow-up questions
  (and may explore a live application or website itself with the computer
  tool) until it understands the task, then writes
  ~/.edith/skills/<name>.md. Keep answering normally; there is no separate
  stop step.

/save-workflow
  Preview a generalized file-update candidate only when the current task has
  host-verified read-back receipts. Rerun a synthetic changed-input fixture;
  review required, nothing is installed or field-verified.

DOCUMENTS AND BATCHES
  extract_document/read_document_excerpt read bounded text/CSV/TSV, PDF text
  layers, and strict DOCX/XLSX/PPTX subsets with source locations and warnings.
  Handles are process-local; OCR is unavailable and unsupported content is
  partial or refused. PDF worker time/V8 limits do not cap total process RSS.
  batch_begin/interpret/read/report account for at most 100 exact CSV IDs,
  20 per page. Optional edit_file batch_link applies only to exact file
  destinations under normal approval and read-back; proposals are not writes.

/agents [status|edit|on|off|path]
  Inspect or manage the current workspace AGENTS.md.
  /notes remains as a compatibility alias and points here.

/tools [status|bridge|native|test]
  Inspect/change the host protocol or run a read-only connection test.
  Bridge mode asks the EDITH client for local operations using machine-readable text;
  it does not require the provider to attach filesystem functions to the model.
  Built-in tools include run_shell, which executes PowerShell on Windows or
  bash on Unix with your own privileges, and computer for graphical tasks.
  Computer and clipboard actions use the Cua SDK. Exact window handles come
  from list_windows and expire when the conversation changes. Read-only
  capability_profile, find_window_control, prepare_window_fill and
  read_window_table refuse incomplete/ambiguous window observations; stable
  snapshot IDs are required for table pages. Fill preparation is not a write
  authorization or atomic fill-if-empty proof. Browser binding may refuse for
  consent; no second graphical backend or automatic foreground fallback.
  Custom user tools located in ~/.edith/tools (*.js) are automatically loaded.

/activity
  Toggle diagnostic detail and show recent activity. Off by default.

/schedule [list | pause <id> | resume <id> | run <id> | remove <id>]
  Manage scheduled tasks. Ask EDITH in plain words to schedule one. Tasks run
  while EDITH is open, or headless with npm start scheduler. Each run is saved
  as a session, logged in ~/.edith/schedule-runs and announced by notification.
  A stale owner lock blocks scheduling until orphaned children/effects are
  inspected and the lock is manually cleared; a claimed slot is not replayed.
  /schedule lists, pauses, resumes, runs or removes jobs.
/attach <path> | /attach clear
  Attach a file to your next message. Text files are included directly, images
  are shown to the model, and every file is copied into ~/.edith/attachments.
  In the desktop app, use the paperclip, drag files in, or paste an image.

/usage
  Token counts (and cost estimates when PRICE_* is set) for the last request,
  this conversation, today and recent days. Totals are kept in ~/.edith/usage.json.

/debug [save]
  List debug packs saved in ~/.edith/debug, or take a snapshot now. EDITH saves
  one automatically whenever a request, tool or the app itself fails.

/status
  Show the current action, elapsed time, model, and tool mode.

/thinking
  Show or hide model reasoning (THINKING blocks). Hidden by default.

/stop
  Cancel the active request.

/docs
  Open the documentation reader (README manual page).

/help
  Show this help.

/bye  /exit  /quit
  Exit EDITH. Ctrl+C stops a request, or quits when idle.
  Ctrl+D on an empty prompt quits too.

KEYS

Enter              Send (an empty line is ignored)
Ctrl+C             Stop a request, or quit when idle
Ctrl+D             Quit from an empty prompt

EXTENSIBILITY (~/.edith)

~/.edith/skills/  Store .md/.txt skill files (e.g. refactor.md) to add reusable domain knowledge.
~/.edith/tools/   Store .js/.mjs tool modules exporting default { name, description, parameters, execute }.

CONFIG TUNING

MAX_TOOL_ROUNDS=N  Maximum host tool rounds per request (default ${DEFAULT_MAX_TOOL_ROUNDS},
                   hard cap ${HARD_MAX_TOOL_ROUNDS}). Raise for long agentic sessions.
                   Edit ~/.edith/config directly; it is re-read on every request.

PROJECT GUIDANCE

EDITH reads ${AGENTS_PATH} before each request when AGENTS is enabled. This is
project guidance, not a replacement system prompt. The provider's own identity,
policy, and formatting instructions remain in force. EDITH describes its local
client operations as the user-operated local file/code environment available to that prompt.

The old ${LEGACY_NOTES_PATH} file is preserved but no longer injected automatically.
If it exists and AGENTS.md does not, Settings offers an import action.

The API key is stored in plaintext in ${CONFIG_PATH}.`;

const REQUEST_DEADLINE_MS = 30 * 60 * 1000;

export function normalizeMaxToolRounds(value) {
  if (value === undefined || value === null || value === "") {
    return DEFAULT_MAX_TOOL_ROUNDS;
  }

  const numeric = typeof value === "string" ? Number(value.trim()) : value;
  if (!Number.isInteger(numeric) || numeric < 1) {
    throw new Error(
      `MAX_TOOL_ROUNDS must be a whole number of at least 1 (got ${JSON.stringify(value)}).`
    );
  }

  return Math.min(numeric, HARD_MAX_TOOL_ROUNDS);
}

export function toolLocation(args = {}) {
  if (args.path || args.filename) return args.path || args.filename;
  if (typeof args.command === "string") {
    const firstLine = args.command.split(/\r?\n/, 1)[0].trim();
    return firstLine.length > 120 ? `${firstLine.slice(0, 117)}...` : firstLine;
  }
  return "";
}

// Groups consecutive read-only calls (read_file, search_files, ...) into
// runs of up to MAX_PARALLEL_TOOLS so the dispatch loop can await them
// together; any mutating call stays in its own single-item batch and keeps
// strict turn order relative to its neighbors.
export function groupToolBatches(tools, definitions) {
  const batches = [];
  let i = 0;
  while (i < tools.length) {
    let j = i + 1;
    if (tools[i].name !== "computer" && isReadOnlyTool(tools[i].name, definitions, tools[i].args)) {
      while (j < tools.length && j - i < MAX_PARALLEL_TOOLS && tools[j].name !== "computer" && isReadOnlyTool(tools[j].name, definitions, tools[j].args)) j++;
    }
    batches.push(tools.slice(i, j).map((tool, offset) => ({ tool, index: i + offset })));
    i = j;
  }
  return batches;
}

export function summarizeToolResult(result = {}) {
  result ??= {};
  if (result.error) return result.error;
  if (result.action) return result.action;
  if (Array.isArray(result.files)) return `${result.files.length} entries`;
  if (typeof result.exit_code === "number") {
    const status = result.exit_code === 0 ? "exit 0" : `exit ${result.exit_code}`;
    const firstLine = String(result.stdout || result.stderr || "")
      .split(/\r?\n/)
      .find((line) => line.trim());
    return firstLine ? `${status} | ${firstLine.trim().slice(0, 160)}` : status;
  }
  return "Completed";
}

const MAX_PROTOCOL_RETRIES = 3;

const yieldToEventLoop = () => new Promise((resolve) => setImmediate(resolve));

function isToolFailure(result) {
  return Boolean(result?.error || (typeof result?.exit_code === "number" && result.exit_code !== 0));
}

// Observations that normally include a screenshot, so a missing image is
// worth reporting.
function expectsObservationImage(operation, args = {}) {
  if (operation === "get_desktop_state" || operation === "zoom") return true;
  if (operation === "get_window_state") return args.include_screenshot !== false;
  if (operation === "get_browser_state") return args.include_screenshot === true;
  return false;
}

export async function interactiveSetup(ui) {
  const saved = readSavedConfig();
  const config = {};
  const kind = runtimeKind(process.env.MODEL_RUNTIME || saved.MODEL_RUNTIME || ((saved.API_URL || process.env.API_URL || !ui.pickSetting) ? 'api' : await ui.pickSetting([
    { key: 'api', label: 'API endpoint and key' },
    { key: 'codex', label: 'Codex — existing ChatGPT sign-in' },
    { key: 'claude', label: 'Claude Code — existing sign-in' },
  ])) || 'api');
  if (kind !== 'api') {
    let model = process.env.MODEL?.trim() || saved.MODEL || '';
    if (!model) {
      ui.setState('Checking local sign-in and models', true);
      try {
        const models = await fetchAvailableModels(null, '', '', 15000, kind);
        if (models.length) model = await ui.pickModel(models, models.length) || '';
      } catch (error) { ui.activity(error.message); }
    }
    while (!model) {
      const answer = (await ui.ask('Model ID (use Codex model IDs or Claude aliases such as sonnet)', false)).trim();
      try { model = normalizeConfigValue('MODEL', answer); } catch (error) { ui.message('SETUP', error.message); }
    }
    const values = { MODEL_RUNTIME: kind, MODEL: model, TOOL_MODE: 'bridge' };
    saveConfig(values); Object.assign(process.env, values);
    return values;
  }
  config.MODEL_RUNTIME = 'api';

  let defaultUrl = process.env.API_URL?.trim() || saved.API_URL || "https://api.openai.com/v1";
  let url = "";
  while (!url) {
    const answer = (await ui.ask(
      `API base URL (without /chat/completions) [default: ${defaultUrl}]`,
      false,
      { title: "EDITH Setup (1/3)", initial: defaultUrl }
    )).trim() || defaultUrl;
    try {
      url = normalizeConfigValue("API_URL", answer);
    } catch (err) {
      ui.message("SETUP", err.message);
    }
  }
  config.API_URL = url;
  process.env.API_URL = url;

  const environmentKey = process.env.API_KEY?.trim() || "";
  let apiKey = environmentKey || saved.API_KEY || "";
  while (!apiKey) {
    const answer = (await ui.ask(
      "API key (masked here; saved in plaintext on disk)",
      true,
      { title: "EDITH Setup (2/3)" }
    )).trim();
    if (!answer) {
      ui.message("SETUP", "API key cannot be empty.");
      continue;
    }
    try {
      apiKey = normalizeConfigValue("API_KEY", answer);
    } catch (err) {
      ui.message("SETUP", err.message);
    }
  }
  config.API_KEY = apiKey;
  process.env.API_KEY = apiKey;

  let model = process.env.MODEL?.trim() || saved.MODEL || "";
  if (!model) {
    ui.setState("Fetching models for setup", true);
    try {
      const models = await fetchAvailableModels(null, config.API_URL, config.API_KEY, 8000);
      if (models && models.length > 0) {
        const selected = await ui.pickModel(models, models.length);
        if (selected) {
          model = selected;
        }
      }
    } catch (err) {
      ui.activity(`Auto model listing notice: ${err.message}`);
    }
  }

  while (!model) {
    const answer = (await ui.ask(
      "Model identifier (e.g. gpt-4o, claude-3-5-sonnet, gemini-2.5-flash)",
      false,
      { title: "EDITH Setup (3/3)", initial: saved.MODEL || "" }
    )).trim();
    if (!answer) {
      ui.message("SETUP", "Model cannot be empty.");
      continue;
    }
    try {
      model = normalizeConfigValue("MODEL", answer);
    } catch (err) {
      ui.message("SETUP", err.message);
    }
  }
  config.MODEL = model;
  process.env.MODEL = model;

  config.TOOL_MODE = normalizeToolMode(process.env.TOOL_MODE?.trim() || saved.TOOL_MODE || "bridge");

  // An environment-supplied key stays in the environment, never on disk.
  const { API_KEY: _key, ...persisted } = config;
  saveConfig(environmentKey ? persisted : config);
  Object.assign(process.env, config);
  ui.activity(`Configuration configured & saved to ${CONFIG_PATH}`);
  return config;
}

export function createAgent(ui, dependencies = {}) {
  setCuaAuthorizationPrompt(async (summary, signal) => {
    if (typeof ui.confirmTool !== "function") return false;
    const answer = await awaitWithSignal(ui.confirmTool({ name: "Cua authorization", args: { summary } }, { signal, allowAlways: false }), signal);
    return answer === true || answer === "always";
  });
  const callApi = dependencies.executeLlmCall ?? executeLlmCall;
  const getModels = dependencies.fetchAvailableModels ?? fetchAvailableModels;

  let conversation = [];
  let generation = 0;
  let operation = null;
  let ready = false;
  let closed = false;
  let quitPromise;
  let guidanceEnabled = true;
  let guidanceText = "";
  let requestNumber = 0;
  let toolMode = "bridge";
  let maxToolRounds = DEFAULT_MAX_TOOL_ROUNDS;
  const recoveryOwner = randomUUID();
  let recoveryId = `recovery-${makeSessionId()}`;
  let conversationId = makeSessionId();
  let resumeNotice = "";
  let skillAuthoringName = "";

  let userSkills = [];
  let userTools = [];
  let combinedToolDefinitions = [...TOOL_DEFINITIONS];
  let combinedToolRegistry = { ...TOOL_REGISTRY };
  // Conversation state outside the message history: the visible plan and
  // the workflows the model loaded with use_skill for the current task.
  let plan = [];
  let taskWorkspace = null;
  const activeSkills = new Set();
  let queuedImages = [];
  // Files staged with /attach for the next message.
  let stagedAttachments = [];
  const agentToolHandlers = createAgentToolHandlers({
    setPlan(next) { plan = next; if (taskWorkspace?.taskId === activeTaskEvidence?.taskId) taskWorkspace.plan = next; ui.setPlan?.(plan); },
    findSkill: (name) => userSkills.find((skill) => skill.name.toLowerCase() === String(name ?? "").toLowerCase()),
    activateSkill: (name) => {
      activeSkills.add(name);
      if (taskWorkspace?.taskId === activeTaskEvidence?.taskId) {
        taskWorkspace.methods = [...taskWorkspace.methods.filter(method => method.name !== name),
          { name, input: { name }, receipt: 'skill_loaded' }].slice(-20);
      }
    },
    queueImage: (message) => { queuedImages.push(message); },
    delegate: (args, context) => runDelegate(args, context),
  });
  const telemetry = createTelemetry();
  const usage = createUsageTracker();
  const publishUsage = () => ui.setUsage?.({ turn: usage.turn, session: usage.session, text: formatUsage(usage.turn), sessionText: formatUsage(usage.session) });
  const toolStarts = new WeakMap();
  const actionIds = new WeakMap();
  const batchLinks = new WeakMap();
  const batchLinkErrors = new WeakMap();
  let activeTaskEvidence = null;
  let taskBatch = null;
  let latestTaskUpdate = null;
  const batchInput = (args, context) => {
    if (!activeTaskEvidence) throw new Error('No active task for batch.');
    if (!args || Object.keys(args).some(key => !['path', 'id_column', 'method_version', 'parameters', 'revision', 'results', 'max_items', 'start'].includes(key))) throw new Error('Invalid batch arguments.');
    if (typeof args.parameters !== 'string' || args.parameters.length > 12000) throw new Error('Invalid batch parameters.');
    const parameters = JSON.parse(args.parameters);
    if (!parameters || typeof parameters !== 'object' || Array.isArray(parameters) ||
        ['source_sha256', 'source_path_sha256', 'id_column'].some(key => Object.hasOwn(parameters, key))) throw new Error('Invalid batch parameters.');
    const { source, sha } = collectCsvBatch(args, context);
    return { taskId: activeTaskEvidence.taskId, methodVersion: args.method_version,
      parameters: { ...parameters, source_sha256: sha,
        source_path_sha256: createHash('sha256').update(resolveAbsPath(args.path)).digest('hex'), id_column: args.id_column }, source };
  };
  const batchLink = (tool, context, actionId = null) => {
    if (tool.name !== 'edit_file' || tool.args.batch_link === undefined) return null;
    if (typeof tool.args.batch_link !== 'string' || tool.args.batch_link.length > 16000 || !taskBatch) throw new Error('Invalid batch link.');
    const link = JSON.parse(tool.args.batch_link);
    if (!link || Object.keys(link).sort().join(',') !== 'id_column,method_version,parameters,path,revision,row_id' ||
        link.revision !== taskBatch.inputRevision || !taskBatch.batchId) throw new Error('Invalid batch link or revision.');
    const parameters = JSON.parse(link.parameters);
    const column = parameters?.output_path_column;
    if (typeof column !== 'string' || !column || column === link.id_column) throw new Error('Batch output column is not fixed.');
    const { row_id, revision: sourceRevision, ...sourceArgs } = link;
    resumeBatch(taskBatch, batchInput(sourceArgs, context));
    const { header, source } = collectCsvBatch(sourceArgs, context);
    const index = header.indexOf(column);
    if (index < 0) throw new Error('Batch output column missing.');
    const destinations = source.map(item => JSON.parse(item.content)[index]);
    if (destinations.some(path => typeof path !== 'string' || !isAbsolute(path) || path.length > 4096 ||
        /[\x00-\x1f\x7f]/.test(path)) || new Set(destinations.map(canonicalPath)).size !== destinations.length) {
      throw new Error('Batch output destinations must be absolute and unique.');
    }

    const row = taskBatch.rows.find(item => item.id === link.row_id);
    const cell = source.find(item => item.id === link.row_id);
    if (row?.decision !== 'propose' || row.effect && row.effect.actionId !== actionId && row.effect.state !== 'not_executed' || !cell) throw new Error('Batch row already acted upon or not proposed.');
    const destination = JSON.parse(cell.content)[index];
    if (typeof destination !== 'string' || !isAbsolute(destination) || destination.length > 4096 ||
        /[\x00-\x1f\x7f]/.test(destination) || canonicalPath(destination) !== canonicalPath(resolveAbsPath(tool.args.path))) {
      throw new Error('Batch destination does not match the immutable source row.');
    }
    // Reject aliases for this action before reserving its ID. Other rows may
    // have invalid destinations without blocking an independent valid row.
    if (canonicalPath(destination) !== resolveAbsPath(destination)) throw new Error('Batch destination contains a symlink.');
    try {
      const stats = lstatSync(destination);
      if (stats.isSymbolicLink() || stats.isFile() && stats.nlink !== 1) throw new Error('Batch destination is aliased.');
    } catch (err) { if (err.code !== 'ENOENT') throw err; }
    // Bind the exact canonical destination before an action ID is reserved.
    return { rowId: row.id, target: canonicalPath(destination), source: link };
  };
  const batchStatus = state => ({ batch_id: state.batchId, revision: state.inputRevision, task_id: state.taskId,
    method_version: state.methodVersion, counts: accountBatch(state),
    next_ids: state.rows.filter(row => row.decision === 'untouched').slice(0, 20).map(row => row.id),
    rows: state.rows.slice(0, 20).map(row => ({ id: row.id, decision: row.decision, ...(row.label ? { label: row.label } : {}),
      ...(row.effect ? { effect_state: row.effect.state } : {}) })),
    rows_total: state.rows.length, rows_has_more: state.rows.length > 20 });
  const batchHandlers = {
    batch_begin(args, context) {
      try {
        if (args.revision !== undefined || args.results !== undefined || args.max_items !== undefined || args.start !== undefined) throw new Error('Invalid batch begin arguments.');
        const input = batchInput(args, context);
        const next = taskBatch ? resumeBatch(taskBatch, input) : createBatch(input);
        context.signal.throwIfAborted();
        taskBatch = next;
        return { action: 'batch_started', ...batchStatus(next) };
      } catch { return { error: 'Batch source or task mismatch; no state changed. Inspect the exact source and method.' }; }
    },
    batch_report(args, context) {
      try {
        if (args.results !== undefined || args.max_items !== undefined || args.start !== undefined || !taskBatch || args.revision !== taskBatch.inputRevision) throw new Error('Batch revision mismatch.');
        resumeBatch(taskBatch, batchInput(args, context));
        context.signal.throwIfAborted();
        return { action: 'batch_reported', ...batchStatus(taskBatch) };
      } catch { return { error: 'Batch source, revision, method or parameters mismatch; no state changed.' }; }
    },
    batch_read(args, context) {
      try {
        if (!taskBatch || args.revision !== taskBatch.inputRevision || !Number.isInteger(args.start) ||
            args.start < 1 || args.start > taskBatch.rows.length + 1 || args.results !== undefined || args.max_items !== undefined) throw new Error('Invalid batch read.');
        resumeBatch(taskBatch, batchInput(args, context));
        context.signal.throwIfAborted();
        return { action: 'batch_read_state', batch_id: taskBatch.batchId, revision: taskBatch.inputRevision,
          counts: accountBatch(taskBatch), start: args.start, total: taskBatch.rows.length,
          rows: taskBatch.rows.slice(args.start - 1, args.start - 1 + 20).map(row => ({ id: row.id, decision: row.decision,
            ...(row.label ? { label: row.label } : {}), ...(row.effect ? { effect_state: row.effect.state } : {}) })), has_more: args.start - 1 + 20 < taskBatch.rows.length };
      } catch { return { error: 'Batch source, revision, method, parameters or page mismatch; no state changed.' }; }
    },
    batch_interpret(args, context) {
      try {
        if (args.start !== undefined || !taskBatch || args.revision !== taskBatch.inputRevision) throw new Error('Batch revision mismatch.');
        resumeBatch(taskBatch, batchInput(args, context));
        if (!Number.isInteger(args.max_items) || args.max_items < 1 || args.max_items > 20) throw new Error('Invalid interpretation window.');
        const ids = taskBatch.rows.filter(row => row.decision === 'untouched').slice(0, args.max_items).map(row => row.id);
        const next = interpretBatch(taskBatch, ids, { results: args.results });
        context.signal.throwIfAborted();
        taskBatch = next;
        return { action: 'batch_interpreted', ...batchStatus(next) };
      } catch { return { error: 'Batch interpretation invalid or source/revision/method/parameters mismatch; no state changed.' }; }
    },
  };
  // Headless agents run in their own process (scheduled jobs), so every
  // agent owns its process's debug state.
  setDebugStateProvider(() => telemetry.snapshot({
    headless: Boolean(dependencies.headless),
    busy: operation !== null, tool_mode: toolMode, messages: conversation.length,
    skills: userSkills.length, custom_tools: userTools.filter((tool) => !tool.error).length,
    custom_tool_errors: userTools.filter((tool) => tool.error).length,
  }));
  // Saved quietly: a line in Activity, never a dialog or conversation message.
  onIncidentSaved((path) => ui.activity(`Debug pack saved automatically: ${path}`));

  async function refreshExtensions(current) {
    ensureExtensionDirs();
    const skills = [...readBuiltInSkills(), ...readUserSkills()];
    const tools = await (dependencies.loadCustomTools ?? loadCustomTools)();
    if (current) checkCurrent(current);
    if (closed) return;
    userSkills = skills;
    userTools = tools;
    // Scheduled runs without computer permission never see those tools.
    const excluded = new Set(dependencies.excludeTools ?? []);
    combinedToolDefinitions = [
      ...TOOL_DEFINITIONS,
      ...userTools.filter((t) => !t.error).map((t) => t.definition),
    ].filter((definition) => !excluded.has(definition.function.name));
    combinedToolRegistry = { ...TOOL_REGISTRY, ...agentToolHandlers, ...batchHandlers };
    for (const tool of userTools) {
      if (!tool.error) {
        combinedToolRegistry[tool.name] = tool.execute;
      }
    }
  }

  function isCurrent(current) {
    return (
      !closed &&
      operation === current &&
      current.generation === generation
    );
  }

  function checkCurrent(current) {
    current.controller.signal.throwIfAborted();
    if (!isCurrent(current)) {
      throw new DOMException("Conversation was replaced.", "AbortError");
    }
  }

  function display(title, text) {
    if (ui.viewMode === "splash") {
      return ui.notice(title, text);
    }
    return ui.message(title.toUpperCase(), text);
  }

  function releaseCheckpoint() {
    try { releaseRecovery(recoveryId, recoveryOwner); }
    catch (err) { ui.activity(`Recovery release failed: ${err.message}`); }
  }

  function sessionState(messages = conversation) {
    return { messages, model: process.env.MODEL || "", toolMode, conversationId, plan, activeSkills: [...activeSkills],
      taskEvidence: activeTaskEvidence?.snapshot() ?? null, taskUpdate: latestTaskUpdate, taskWorkspace, taskBatch };
  }

  function restoreTaskState(saved = {}) {
    activeTaskEvidence = saved.taskEvidence ? createTaskEvidence(saved.taskEvidence.taskId, saved.taskEvidence) : null;
    taskBatch = saved.taskBatch?.taskId === activeTaskEvidence?.taskId ? saved.taskBatch : null;
    taskWorkspace = saved.taskWorkspace?.taskId === activeTaskEvidence?.taskId ? saved.taskWorkspace : null;
    plan = taskWorkspace?.plan ?? (activeTaskEvidence ? [] : (Array.isArray(saved.plan) ? saved.plan : []));
    activeSkills.clear();
    for (const name of taskWorkspace?.methods.map(method => method.name) ?? (activeTaskEvidence ? [] : (saved.activeSkills ?? []))) activeSkills.add(name);
    queuedImages = [];
    latestTaskUpdate = saved.taskUpdate ?? null;
    ui.setPlan?.(plan);
  }

  function checkpoint(tunables, messages = conversation) {
    if (!tunables.recoveryEnabled) return true;
    try {
      (dependencies.saveRecovery ?? saveRecovery)(sessionState(messages), recoveryId, recoveryOwner);
      return true;
    } catch (err) {
      ui.message("RECOVERY ERROR", `${err.message}\nRecovery was not saved. Mutating operations require a successful pre-dispatch checkpoint while recovery is enabled.`);
      ui.activity(`Recovery checkpoint failed: ${err.message}`);
      reportIncident("recovery_checkpoint_failed", { error: err, phase: "checkpoint" });
      return false;
    }
  }

  // Snapshot-only uncertainty: pending operations are never presented as known
  // not-executed after a crash that might have happened during their dispatch.
  function checkpointTools(tunables, history, tools, resultStart, nextIndex, mode) {
    const snapshot = history.slice();
    for (let index = nextIndex; index < tools.length; index++) {
      snapshot[resultStart + index] = toolResultMessage(tools[index], {
        error: "Recovery boundary: execution outcome unconfirmed. This operation may or may not have run. Inspect state before retrying; do not replay saved requests.",
        outcome_unknown: true,
      }, mode);
    }
    return checkpoint(tunables, snapshot);
  }

  async function sessionCommand(command, argument) {
    if (operation) return display("Sessions", "A request is active. Use /stop and wait for completion before saving, resuming or managing sessions.");
    try {
      if (command === "/save") {
        if (argument) throw new Error("Usage: /save");
        const saved = saveSession(sessionState());
        return display("Sessions", `Saved ${saved.id}\n${saved.file}`);
      }
      if (command === "/sessions") {
        const parts = argument.split(/\s+/);
        if (parts[0] === "delete" && parts.length >= 2) {
          const ids = parts.slice(1);
          // Check every record first so a conversation is never half deleted.
          for (const id of ids) assertRecoveryAvailable(loadSession(id), recoveryOwner);
          for (const id of ids) deleteSession(id, recoveryOwner);
          return display("Sessions", `Deleted ${ids.join(", ")}. Future turns may create new recovery checkpoints.`);
        }
        if (argument) throw new Error("Usage: /sessions [delete <id> [<id> ...]]");
        const entries = listSessions();
        return display("Sessions", entries.length ? entries.map((entry) =>
          `${entry.id}${entry.recovery ? " [recovery]" : ""}\n  ${entry.title} | ${entry.model} | ${entry.toolMode}\n  ${entry.workspace} | ${entry.messageCount} messages`).join("\n\n") + "\n\n/resume <id> | /sessions delete <id>" : "No saved sessions. Use /save after a turn.");
      }
      const parts = argument.split(/\s+/);
      if (!parts[0] || parts.length > 2 || (parts.length === 2 && parts[1] !== "--here")) throw new Error("Usage: /resume <id> [--here]");
      const saved = loadSession(parts[0]);
      const mismatch = !saved.workspace || !sameFile(saved.workspace, process.cwd());
      if (mismatch && parts[1] !== "--here") {
        throw new Error(`Saved workspace: ${saved.workspace || "unknown"}\nCurrent workspace: ${process.cwd()}\nNothing changed. To explicitly continue in this workspace: /resume ${saved.id} --here`);
      }
      assertRecoveryAvailable(saved, recoveryOwner);
      const restored = saved.summary
        ? [{ role: "user", content: `${SUMMARY_PREFIX}\n${saved.summary}` }, ...saved.messages] : saved.messages;
      const nextRecoveryId = `recovery-${makeSessionId()}`;
      if (readTunables().tunables.recoveryEnabled) {
        (dependencies.saveRecovery ?? saveRecovery)({ messages: restored, model: process.env.MODEL || "", toolMode: saved.toolMode,
          conversationId: saved.conversationId, plan: saved.plan, activeSkills: saved.activeSkills,
          taskEvidence: saved.taskEvidence, taskUpdate: saved.taskUpdate, taskWorkspace: saved.taskWorkspace, taskBatch: saved.taskBatch }, nextRecoveryId, recoveryOwner);
      }
      await resetCuaSession();
      releaseCheckpoint();
      generation++;
      conversation = restored;
      restoreTaskState(saved);
      skillAuthoringName = "";
      conversationId = saved.conversationId;
      recoveryId = nextRecoveryId;
      requestNumber = 0;
      toolMode = saved.toolMode;
      resumeNotice = "History was resumed, not executed. Saved host requests/results are historical; never replay them automatically. Unconfirmed/interrupted operations may already have had side effects. Inspect current state before retrying." +
        (mismatch ? ` Saved workspace was ${saved.workspace || "unknown"}; user explicitly chose current workspace ${process.cwd()}. Old paths/results may not apply.` : "");
      ui.reset();
      ui.enterConversation();
      ui.setMeta({ guidanceEnabled, toolMode });
      for (const message of conversation) {
        ui.message(message.role === "user" ? "HISTORY" : message.role === "tool" ? "TOOL HISTORY" : "EDITH", message.content || (message.tool_calls ? "[Historical native tool requests; not executed]" : ""));
      }
      ui.message("SESSION", `Resumed ${saved.id}. No saved requests or tools were executed.\nTool mode: ${toolMode} (in memory only). Current model remains ${process.env.MODEL}; saved model: ${saved.model || "unknown"}. Endpoint/key unchanged.\n${resumeNotice}`);
      ui.setState("Ready");
      ui.focusInput();
    } catch (err) { return display("Sessions", err.message); }
  }

  function scheduleCommand(argument) {
    const [action = "list", id] = argument.split(/\s+/).filter(Boolean);
    try {
      if (action === "list") {
        const jobs = readJobs();
        const status = schedulerStatus();
        const runner = status.running ? `Scheduler running (pid ${status.pid}${status.self ? ", this window" : ""}).`
          : "No scheduler is running; tasks run while EDITH is open or `npm start scheduler` runs.";
        return display("Schedule", `${jobs.length ? jobs.map(describeJob).join("\n\n") : "No scheduled tasks. Ask EDITH to schedule one, e.g. \"every weekday at 8, summarize my unread email\"."}\n\n${runner}\n/schedule pause|resume|run|remove <id>`);
      }
      if (!id) throw new Error("Usage: /schedule [list | pause <id> | resume <id> | run <id> | remove <id>]");
      if (action === "remove") return display("Schedule", `Removed ${removeJob(id).name}.`);
      if (action === "pause") return display("Schedule", `Paused ${setJobEnabled(id, false).name}.`);
      if (action === "resume") return display("Schedule", `Resumed ${setJobEnabled(id, true).name}.`);
      if (action === "run") {
        const job = findJob(id);
        if (!job) throw new Error(`No scheduled task with id ${id}.`);
        updateJobs((jobs) => jobs.map((entry) => entry.id === id ? { ...entry, enabled: true, next_run_at: new Date().toISOString() } : entry));
        return display("Schedule", `${job.name} is queued and starts within a minute${schedulerStatus().running ? "" : " once a scheduler is running"}.`);
      }
      throw new Error("Usage: /schedule [list | pause <id> | resume <id> | run <id> | remove <id>]");
    } catch (err) { return display("Schedule", err.message); }
  }

  function usageCommand() {
    const line = (label, total) => `${label.padEnd(14)}${total.requests ? `${formatUsage(total)} · ${total.requests} requests` : "no usage recorded"}`;
    const prices = readTunables().tunables.prices;
    const notes = [];
    if (usage.session.requests === 0 && usage.turn.requests === 0) notes.push("No token counts yet. If replies have finished, the endpoint may not report usage; set STREAM_USAGE=1 in ~/.edith/config if it supports stream_options.");
    notes.push(Number.isFinite(prices.input) && Number.isFinite(prices.output)
      ? "Costs are estimates from the PRICE_* settings."
      : "Set PRICE_INPUT_PER_MTOK and PRICE_OUTPUT_PER_MTOK (USD per million tokens) in ~/.edith/config for cost estimates.");
    if (usage.charsPerToken) notes.push(`Measured ${usage.charsPerToken.toFixed(2)} characters per token.`);
    return display("Usage", [
      line("Last request", usage.turn), line("Conversation", usage.session),
      line("Today", ledgerTotals(1)), line("Last 7 days", ledgerTotals(7)), line("Last 30 days", ledgerTotals(30)),
      "", ...notes,
    ].join("\n"));
  }

  // delegate_task: a read-only helper with its own context. Its tool calls
  // show in Activity; only its report enters the conversation.
  async function runDelegate(args, context) {
    const tunables = operation?.tunables ?? readTunables().tunables;
    const label = String(args.task ?? "").replace(/\s+/g, " ").slice(0, 80);
    ui.activity(`Helper started: ${label}`);
    const result = await runDelegateTask(args, { ...context, budget: operation?.helperBudget }, {
      callApi, mode: toolMode, tunables, registry: combinedToolRegistry, definitions: combinedToolDefinitions,
      onActivity: (text) => ui.activity(`Helper (${label.slice(0, 40)}): ${text}`),
      onUsage: (reported) => { if (usage.record(reported, { prices: tunables.prices, model: process.env.MODEL })) publishUsage(); },
    });
    ui.activity(`Helper finished: ${label}${result.error ? ` (${result.error})` : ` after ${result.rounds} rounds, ${result.tool_calls} tool calls`}`);
    return result;
  }

  async function debugCommand(argument) {
    if (argument === "save") {
      const path = saveDebugPack(await collectDebugPack());
      return display("Debug", `Debug pack saved:\n${path}`);
    }
    if (argument) return display("Debug", "Usage: /debug [save]");
    const packs = listDebugPacks().slice(0, 10);
    const listing = packs.length
      ? packs.map((pack) => `${pack.modified}  ${pack.trigger}${pack.kind ? ` (${pack.kind})` : ""}\n  ${pack.path}`).join("\n")
      : "No debug packs yet. EDITH saves one automatically whenever something goes wrong.";
    return display("Debug", `${listing}\n\nDebug packs: ${DEBUG_DIR}\nEvent log: ${LOG_DIR}\n/debug save takes a snapshot now.`);
  }

  function quit() {
    if (quitPromise) return quitPromise;
    releaseCheckpoint();
    closed = true;
    operation?.controller.abort(new DOMException("EDITH is closing.", "AbortError"));
    quitPromise = shutdownCua();
    ui.close();
    return quitPromise;
  }

  async function newConversation() {
    skillAuthoringName = "";
    releaseCheckpoint();
    recoveryId = `recovery-${makeSessionId()}`;
    conversationId = makeSessionId();
    resumeNotice = "";
    generation++;
    const old = operation;
    operation = null;
    conversation = [];
    restoreTaskState();
    usage.reset();
    publishUsage();
    requestNumber = 0;
    old?.controller.abort(new DOMException("Conversation reset via /new.", "AbortError"));
    ui.reset();
    ui.setMeta({ guidanceEnabled, toolMode });
    ui.setState("Ready");
    ui.focusInput();
    await resetCuaSession();
  }

  function cancel(quitWhenIdle = false, source = "/stop") {
    if (operation) {
      if (operation.controller.signal.aborted) return;
      operation.cancelSource = source;
      if (operation.pendingUpdate && latestTaskUpdate?.status === 'received') {
        latestTaskUpdate = { ...latestTaskUpdate, status: 'cancelled' };
        operation.pendingUpdate = null;
        checkpoint(operation.tunables ?? readTunables().tunables);
      }
      operation.controller.abort(new DOMException(`Cancelled via ${source}.`, "AbortError"));
      ui.cancelModal();
      ui.setState("Stopping", true);
      ui.activity(`Request #${operation.id}: cancellation requested via ${source}`);
    } else if (quitWhenIdle) {
      quit();
    }
  }

  function refreshGuidance() {
    const guidance = readAgentsContext();
    guidanceText = guidance.text;
    for (const warning of guidance.warnings) ui.activity(`Guidance warning: ${warning}`);
    guidanceEnabled = guidanceSharingEnabled();
    ui.setMeta({ guidanceEnabled, toolMode });
  }

  // Re-read each request so editing ~/.edith/config takes effect without a restart.
  function refreshLimits() {
    try {
      maxToolRounds = normalizeMaxToolRounds(readSavedConfig().MAX_TOOL_ROUNDS);
      return "";
    } catch (err) {
      maxToolRounds = DEFAULT_MAX_TOOL_ROUNDS;
      return err.message;
    }
  }

  function updateConfigValue(key, value) {
    if (key === 'TOOL_MODE' && process.env.MODEL_RUNTIME && process.env.MODEL_RUNTIME !== 'api' && normalizeToolMode(value) !== 'bridge') {
      throw new Error('Local sign-in providers use EDITH’s text bridge.');
    }
    const normalized =
      key === "TOOL_MODE"
        ? normalizeToolMode(value)
        : normalizeConfigValue(key, value);

    saveConfig({ [key]: normalized });
    process.env[key] = normalized;

    if (key === "TOOL_MODE") {
      toolMode = normalized;
    }

    ui.setMeta({ guidanceEnabled, toolMode });
    ui.activity(`${key} updated in ${CONFIG_PATH}`);
    return normalized;
  }

  async function editAgents() {
    refreshGuidance();
    const original = readWorkspaceGuidance();
    const saved = await ui.editGuidance(original, (draft) => saveGuidance(draft, original));
    if (saved !== null) {
      refreshGuidance();
      ui.activity(`AGENTS.md saved (${saved.length} characters; ${guidanceEnabled ? "enabled" : "disabled"})`);
    }
  }

  async function agentsCommand(argument) {
    const command = (argument || "status").toLowerCase();
    if (!["status", "edit", "on", "off", "path"].includes(command)) {
      return display("AGENTS", "Usage: /agents [status|edit|on|off|path]");
    }
    if (command === "edit") return editAgents();
    if (command === "on" || command === "off") {
      saveConfig({ AGENTS_ENABLED: command === "on" ? "1" : "0" });
      refreshGuidance();
      return display("AGENTS", `AGENTS.md sharing ${command.toUpperCase()}. This applies to subsequent requests.`);
    }
    if (command === "path") return display("AGENTS", AGENTS_PATH);
    refreshGuidance();
    return display(
      "AGENTS",
      `Path: ${AGENTS_PATH}\n` +
      `Exists: ${existsSync(AGENTS_PATH) ? "yes" : "no"}\n` +
      `Included with requests: ${guidanceEnabled ? "yes" : "no"}\n` +
      `Characters: ${guidanceText.length}`,
    );
  }

  async function settingsCommand() {
    if (operation) {
      return display("Settings", "A request is active. Stop it or wait for completion before changing connection settings.");
    }

    while (!closed) {
      refreshGuidance();
      const legacyImportAvailable = existsSync(LEGACY_NOTES_PATH) && !existsSync(AGENTS_PATH);
      const items = [
        { key: "api_url", label: `API endpoint    ${process.env.API_URL}` },
        { key: "api_key", label: "API key         configured (hidden)" },
        { key: "model", label: `Model           ${process.env.MODEL}` },
        { key: "model_pick", label: "Select Model    (Browse from /models endpoint)" },
        { key: "tool_mode", label: `Tool mode       ${toolMode}` },
        { key: "agents_edit", label: `Edit AGENTS.md   ${existsSync(AGENTS_PATH) ? "existing file" : "create file"}` },
        { key: "agents_toggle", label: `Use AGENTS.md    ${guidanceEnabled ? "ON" : "OFF"}` },
        { key: "agents_path", label: `AGENTS.md path  ${AGENTS_PATH}` },
      ];
      if (legacyImportAvailable) {
        items.push({ key: "legacy_import", label: "Import legacy ~/.edith/notes.md into AGENTS.md" });
      }
      items.push({ key: "close", label: "Close settings" });

      const choice = await ui.pickSetting(items);
      if (!choice || choice === "close") return;

      try {
        if (choice === "api_url") {
          const value = await ui.ask("API base URL (without /chat/completions)", false, {
            title: "Settings: API endpoint",
            initial: process.env.API_URL,
          });
          updateConfigValue("API_URL", value.trim());
        } else if (choice === "api_key") {
          const value = await ui.ask("API key", true, {
            title: "Settings: API key",
            initial: process.env.API_KEY,
          });
          updateConfigValue("API_KEY", value.trim());
        } else if (choice === "model") {
          const value = await ui.ask("Model ID", false, {
            title: "Settings: model",
            initial: process.env.MODEL,
          });
          updateConfigValue("MODEL", value.trim());
        } else if (choice === "model_pick") {
          ui.setState("Fetching models", true);
          try {
            const models = await fetchAvailableModels(null);
            const selected = await ui.pickModel(models, models.length);
            if (selected) {
              selectModel(selected);
            }
          } catch (err) {
            await ui.notice("Models error", err.message);
          } finally {
            ui.setState("Ready");
          }
        } else if (choice === "tool_mode") {
          const next = toolMode === "native" ? "bridge" : "native";
          updateConfigValue("TOOL_MODE", next);
        } else if (choice === "agents_edit") {
          await editAgents();
        } else if (choice === "agents_toggle") {
          saveConfig({ AGENTS_ENABLED: guidanceEnabled ? "0" : "1" });
          refreshGuidance();
        } else if (choice === "agents_path") {
          await ui.notice("AGENTS.md", `Current workspace guidance file:\n\n${AGENTS_PATH}\n\nEDITH reads this file before every request when AGENTS is enabled.`);
        } else if (choice === "legacy_import") {
          const legacy = readFileSync(LEGACY_NOTES_PATH, "utf8");
          if (existsSync(AGENTS_PATH)) {
            throw new Error("AGENTS.md was created before the import completed. Nothing was overwritten.");
          }
          saveGuidance(legacy, "");
          refreshGuidance();
          await ui.notice("Legacy notes imported", `Copied ${LEGACY_NOTES_PATH}\ninto\n${AGENTS_PATH}\n\nThe legacy file was left unchanged.`);
        }
      } catch (err) {
        if (err?.message !== "Cancelled.") {
          await ui.notice("Settings error", err.message);
        }
      }
    }
  }

  function selectModel(id) {
    const model = changeModel(id);
    try { updateActiveProvider({ model }); } catch (err) { ui.activity(`Provider list not updated: ${err.message}`); }
    ui.setMeta({ guidanceEnabled, toolMode });
    ui.activity(`Model changed to ${model}`);
    if (ui.viewMode === "conversation") {
      ui.message("SYSTEM", `Active model: ${model}`);
    }
  }

  // Switches endpoint, key, model and tool mode together (a saved provider).
  // The config file is updated too, since scheduled runs read it.
  function useProvider({ name, apiUrl, apiKey, model, toolMode: mode, kind = 'api' }) {
    if (operation) throw new Error("Finish or stop the current task first.");
    runtimeKind(kind);
    const values = {
      MODEL_RUNTIME: kind,
      ...(kind === 'api' ? { API_URL: normalizeConfigValue('API_URL', apiUrl), API_KEY: normalizeConfigValue('API_KEY', apiKey) } : { API_URL: '', API_KEY: '' }),
      MODEL: normalizeConfigValue('MODEL', model), TOOL_MODE: kind === 'api' ? normalizeToolMode(mode) : 'bridge',
    };
    saveConfig(values);
    Object.assign(process.env, values);
    toolMode = values.TOOL_MODE;
    ui.setMeta({ guidanceEnabled, toolMode });
    ui.activity(`Now using ${values.MODEL} via ${name} (${toolMode} tool mode)`);
  }

  function toolsStatusText() {
    const builtInNames = TOOL_DEFINITIONS.map((tool) => tool.function.name).join(", ");
    const customActive = userTools.filter((t) => !t.error).map((t) => t.name);
    const customErrors = userTools.filter((t) => t.error).map((t) => `${t.filename} (${t.error})`);
    return (
      `Mode: ${toolMode}\n` +
      `Built-in tools: ${builtInNames}\n` +
      `Shell (${SHELL_TOOL_NAME}): ${SHELL_DESCRIPTION}. ` +
      `Timeout ${DEFAULT_SHELL_TIMEOUT_MS / 1000}s default, ${MAX_SHELL_TIMEOUT_MS / 1000}s max; ` +
      `output truncated at ${MAX_SHELL_OUTPUT_CHARS.toLocaleString()} characters per stream.\n` +
      `Computer (computer): Cua SDK only; use status, list_windows and exact handles.\n` +
      `Custom tools (~/.edith/tools): ${customActive.length ? customActive.join(", ") : "none installed"}\n` +
      `Tool rounds per request: ${maxToolRounds} (MAX_TOOL_ROUNDS in ${CONFIG_PATH}; default ${DEFAULT_MAX_TOOL_ROUNDS}, cap ${HARD_MAX_TOOL_ROUNDS})\n` +
      (customErrors.length ? `Tool load errors: ${customErrors.join("; ")}\n` : "") +
      `Skills (built in, plus ~/.edith/skills): ${userSkills.length ? userSkills.map((s) => s.name).join(", ") : "none installed"}\n\n` +
      "EDITH sends no competing system/developer prompt. Runtime environment, skills, " +
      "and AGENTS.md are supplied as user-level context.\n\n" +
      "Bridge mode (recommended for this gateway): the model emits machine-readable " +
      "edith: tool_name({JSON}) requests, and EDITH executes them locally.\n\n" +
      "Native mode: EDITH sends OpenAI-style tools/tool_choice and expects tool_calls.\n\n" +
      "/tools bridge | /tools native | /tools test | /skills"
    );
  }

  async function listModels(filter, current) {
    const models = await getModels(current.controller.signal);
    checkCurrent(current);
    const matching = models.filter((id) => id.toLowerCase().includes(filter.toLowerCase()));
    if (!matching.length) {
      return display("Models", models.length ? `No models matched "${filter}".` : "The endpoint returned an empty model list.");
    }
    ui.setState("Select model", true);
    const selected = await ui.pickModel(matching, models.length);
    checkCurrent(current);
    if (selected !== null) {
      selectModel(selected);
    }
  }

  async function testTools(current) {
    const mode = toolMode;
    const history = [{
      role: "user",
      content: "Check the EDITH tool connection: request list_files with path '.' exactly once. This is a read-only integration test. Do not request any other function or path.",
    }];
    const tunables = readRequestTunables();
    const definitions = TOOL_DEFINITIONS.filter((tool) => tool.function.name === "list_files");
    const options = apiOptions(current, tunables);
    if (mode === "native") {
      options.tools = providerToolDefinitions(definitions);
      options.toolChoice = { type: "function", function: { name: "list_files" } };
    }
    const probeMessages = () => {
      const build = (items) => buildRequestMessages(items, mode, "", false, [], definitions,
        { "Tool approval": tunables.confirmTools ? "required" : "autonomous (no host confirmation)" });
      const compaction = fitRequestHistory(history, build, options.tools, tunables.maxContextChars, tunables.keepRecentMessages);
      if (compaction) history.splice(0, history.length, ...compaction.history);
      return build(history);
    };
    const reply = await callApi(probeMessages(), () => {}, current.controller.signal, options);
    checkCurrent(current);
    const calls = prepareToolCalls(reply, mode);
    if (calls.length !== 1 || calls[0].name !== "list_files" || calls[0].args.path !== ".") {
      return display("Tool check", "The endpoint did not return the requested list_files('.') call. Nothing executed.\n\n" + (reply.text ? `Reply:\n${reply.text.slice(0, 1200)}\n\n` : "") + "This cannot distinguish a gateway that dropped the tool definition from a model that declined it.");
    }
    const result = await dispatchTool(calls[0], current, { confirmTools: false });
    checkCurrent(current);
    if (result.error) {
      throw new Error(`Tool invocation received, but the local listing failed: ${result.error}`);
    }
    history.push(reply.message, toolResultMessage(calls[0], result, mode));
    ui.activity("Tool check: list_files ran. Checking tool-result round trip.");
    const continuationOptions = mode === "native" ? { ...options, toolChoice: "none" } : options;
    if (mode === "bridge") {
      history.push({
        role: "user",
        content: "The EDITH host bridge test is complete. Briefly acknowledge the result; request no further host operations.",
      });
    }
    const answer = await callApi(probeMessages(), () => {}, current.controller.signal, continuationOptions);
    checkCurrent(current);
    if (prepareToolCalls(answer, mode).length || !answer.text.trim()) {
      throw new Error("The listing worked, but the tool-result round trip did not return final text.");
    }
    return display("Tool check", `Passed (${mode}). The endpoint requested list_files, EDITH listed ${result.files.length} entries, and the endpoint accepted the result.\n\nReply:\n${answer.text.slice(0, 1200)}`);
  }

  async function authorSkillCommand(argument, current) {
    // Presence and the name pattern are validated synchronously in submit()
    // before this ever runs.
    const trimmed = argument.trim();
    const spaceIndex = trimmed.search(/\s/);
    const name = spaceIndex === -1 ? trimmed : trimmed.slice(0, spaceIndex);
    skillAuthoringName = name;
    const description = spaceIndex === -1 ? "" : trimmed.slice(spaceIndex + 1).trim();

    if (ui.viewMode === "splash") ui.enterConversation();
    const skillPath = join(SKILLS_DIR, `${name}.md`);

    const seedMessage =
      `I want to teach EDITH a new reusable skill named "${name}", to be saved at ${skillPath}.` +
      (description ? ` Here is my first description of the task:\n\n${description}\n\n` : "\n\n") +
      "Interview me conversationally before writing anything: ask focused follow-up questions, " +
      "a couple at a time, about the exact goal, the concrete steps, which applications or " +
      "websites are involved, decision points and edge cases, what must be confirmed with me " +
      "before acting (anything irreversible), and what should vary between runs (parameters) " +
      "versus stay fixed. If the task involves a website or application, you may use the " +
      "computer tool yourself to look around read-only (list_windows, get_window_state, " +
      "get_browser_state) and ground your questions in what you actually see rather than only in " +
      "my description - do not take any state-changing action without asking first. Do not write " +
      "the skill file until you are confident you understand the whole task and I've confirmed it. " +
      "When ready, write a generalized, step-by-step skill (not a one-time transcript) in the same " +
      "structure as EDITH's built-in workflows: a title, a first paragraph saying what it does " +
      "(EDITH shows it in the skill index), then When to use (with Don't use for), Before starting " +
      "(inputs and what I authorize), a numbered Procedure where each step ends with how to tell " +
      "it is done, Pitfalls, Report, and Verification. Name EDITH's real tools, keep it under " +
      `about 5,000 characters, and save it with save_skill for the name ${name}, then show ` +
      "me the result and ask if it looks right.";

    await runTurn(seedMessage, current);
  }

  function readRequestTunables() {
    const { tunables, warnings } = readTunables();
    if (tunables.contextTokens) tunables.maxContextChars = usage.contextChars(tunables.contextTokens);
    for (const warning of warnings) {
      ui.activity(`Configuration warning: ${warning}`);
      ui.message("SYSTEM", warning);
    }
    const notice = refreshLimits();
    if (notice) ui.message("SYSTEM", `Ignoring invalid MAX_TOOL_ROUNDS: ${notice}`);
    return tunables;
  }

  function apiOptions(current, tunables) {
    const active = () => isCurrent(current) && !current.controller.signal.aborted;
    return {
      mode: toolMode,
      tuning: tunables,
      timeoutMs: tunables.requestTimeoutMs,
      retries: tunables.requestRetries,
      onUsage: (usage) => { if (active()) ui.activity(`Usage: ${JSON.stringify(usage)}`); },
      onRetry: ({ attempt, maxRetries, delay, reason }) => {
        if (active()) ui.activity(`Retry ${attempt}/${maxRetries} in ${delay}ms: ${reason}`);
      },
    };
  }

  async function dispatchTool(tool, current, tunables, onDispatch = () => {}) {
    checkCurrent(current);
    const proposalRevision = current.steeringRevision;
    const context = { signal: current.controller.signal, requestId: current.id, generation: current.generation,
      authorizedSkillName: skillAuthoringName };
    const approvalRules = loadApprovalRules();
    for (const warning of approvalRules.warnings) ui.activity(warning);
    const definition = combinedToolDefinitions.find((candidate) => candidate.function?.name === tool.name);
    const { decision, source } = decideApproval(tool, {
      readOnly: isReadOnlyTool(tool.name, combinedToolDefinitions, tool.args), confirmTools: tunables.confirmTools,
      confirmToolsSkip: tunables.confirmToolsSkip, approval: definition?.approval, rules: approvalRules.rules,
    });
    if (decision !== "allow" || source === "rule") recordDiagnostic("approval", { tool: tool.name, decision, source });
    if (decision === "deny") {
      return { error: `Blocked by an approval rule in ${APPROVALS_PATH}; nothing executed. Do not retry; ask the user if this is needed.`, denied: true };
    }
    if (decision === "ask") {
      ui.setState(`Approval: ${tool.name}`, true);
      if (typeof ui.confirmTool !== "function") throw new Error("Tool approval UI is unavailable; nothing executed.");
      const approved = await awaitWithSignal(ui.confirmTool(tool, { ...context, allowAlways: tool.name !== "save_skill" }), context.signal);
      checkCurrent(current);
      if (approved === "always") {
        try {
          const rule = addApprovalRule(alwaysAllowRule(tool));
          ui.activity(`Approval rule added to ${APPROVALS_PATH}: ${describeRule(rule)}`);
        } catch (err) { ui.message("SYSTEM", `The approval was applied once, but the rule was not saved: ${err.message}`); }
      } else if (approved !== true) {
        return { error: "User denied this operation; nothing executed. Do not retry without new user direction.", denied: true };
      }
    }
    checkCurrent(current);
    if (current.steeringRevision !== proposalRevision || current.pendingUpdate) {
      return { error: 'Not executed: task update received before dispatch; pending proposal rejected.', not_executed: true, blocked_by_update: true };
    }
    const handler = combinedToolRegistry[tool.name];
    if (typeof handler !== "function") throw new Error(`Tool handler for ${tool.name} is not implemented.`);
    const result = await awaitWithSignal(Promise.resolve().then(() => {
      checkCurrent(current);
      if (current.steeringRevision !== proposalRevision || current.pendingUpdate) {
        return { error: 'Not executed: task update received before dispatch; pending proposal rejected.', not_executed: true, blocked_by_update: true };
      }
      if (tool.args.batch_link !== undefined) {
        try {
          const link = batchLink(tool, context, actionIds.get(tool));
          if (link.target !== batchLinks.get(tool)?.target) throw new Error('Batch destination drift.');
        } catch {
          return { error: 'Not executed: batch source, row or destination changed during approval.', not_executed: true };
        }
      }
      onDispatch();
      return handler(tool.args, context);
    }), context.signal);
    if (tool.name === "save_skill" && result?.action === "skill_saved") skillAuthoringName = "";
    return result;
  }

  async function runTurn(text, current, attachments = [], linkedTaskId = null) {
    // Only an explicit host-validated link carries obligations across turns.
    // New tasks retain conversation history, but never inherit prior effects.
    if (!linkedTaskId) {
      activeTaskEvidence = createTaskEvidence(randomUUID(), null, text);
      taskBatch = null;
      taskWorkspace = { taskId: activeTaskEvidence.taskId, plan: [], methods: [] };
      plan = [];
      activeSkills.clear();
      ui.setPlan?.(plan);
    }
    if (linkedTaskId && !taskWorkspace) taskWorkspace = { taskId: linkedTaskId, plan: [], methods: [] };
    if (!linkedTaskId) latestTaskUpdate = null;
    const turn = {
      current,
      history: conversation,
      mode: toolMode,
      signal: current.controller.signal,
      tunables: readRequestTunables(),
      failures: new Map(),
      repeatedResults: new Map(),
      pendingImages: [],
      currentImages: imagePartsFor(attachments),
      taskEvidence: activeTaskEvidence,
      failureStop: "",
      protocolRetries: 0,
      ranTools: false,
      clarifiedAccess: false,
      verificationFollowUp: false,
      observedSinceMutation: false,
    };
    current.tunables = turn.tunables;

    if (ui.viewMode === "splash") {
      ui.enterConversation();
    }

    if (!linkedTaskId) activeSkills.clear();
    turn.history.push({ role: "user", content: text + describeAttachments(attachments), sent_at: new Date().toISOString(),
      ...(attachments.length ? { attachments: attachments.map(attachmentRecord) } : {}) });
    ui.message("YOU", attachments.length ? `${text}\n\n${attachments.map((attachment) => `📎 ${attachment.name}`).join("\n")}` : text);
    ui.follow();
    // A received correction restored from a checkpoint is user direction, not
    // a saved model proposal. Apply it only on an explicitly linked turn.
    if (linkedTaskId && latestTaskUpdate?.taskId === linkedTaskId && latestTaskUpdate.status === 'received') {
      current.pendingUpdate = { ...latestTaskUpdate };
      applyPendingUpdate(current, turn);
    }

    for (let round = 0; round <= maxToolRounds; round++) {
      checkCurrent(current);
      const view = createResponseView(ui, turn.mode === "bridge");
      const thinking = createThinkingView(ui);
      let committed = false;
      let reply;

      try {
        ui.setState("Waiting for response", true);
        const { messages, providerTools, textChars } = await buildTurnRequest(turn);
        const requestedAt = Date.now();
        reply = await requestReply(turn, messages, providerTools, view, thinking);
        if (usage.record(reply.usage, { prices: turn.tunables.prices, requestChars: textChars, model: process.env.MODEL })) publishUsage();
        turn.pendingImages = [];

        checkCurrent(current);
        if (applyPendingUpdate(current, turn)) {
          view.discard();
          if (round === maxToolRounds) throw new Error('Task update applied, but the tool-round budget is exhausted. Continue with /continue before further action.');
          continue;
        }
        const tools = prepareToolCalls(reply, turn.mode, combinedToolDefinitions);
        telemetry.replyReceived({ round, durationMs: Date.now() - requestedAt, chars: reply.text.length, toolCalls: tools.length, usage: reply.usage });
        if (tools.length && round === maxToolRounds) throw toolRoundLimitError();
        // All helpers in this parent round share one finite dispatch budget.
        current.helperBudget = { remainingRounds: Math.min(6, maxToolRounds - round), remainingCalls: 12 };
        if (tools.length) await yieldToEventLoop();
        checkCurrent(current);
        if (applyPendingUpdate(current, turn)) {
          view.discard();
          continue;
        }
        view.finish(reply.text, tools.length > 0);
        turn.history.push(reply.message);
        committed = true;
        turn.protocolRetries = 0;

        if (!tools.length) {
          if (clarifyLocalAccess(turn, reply, round)) continue;
          if (!turn.verificationFollowUp && !turn.observedSinceMutation && round < maxToolRounds - 1 &&
              turn.taskEvidence.unresolved().length > 0 &&
              turn.taskEvidence.unresolved().every(action => action.state === 'submitted')) {
            turn.verificationFollowUp = true;
            turn.history.push({ role: 'user', content: `${CLIENT_NOTE_PREFIX}\nHost evidence has an unverified submitted action. You have one bounded follow-up within this request's remaining tool rounds. Use read-only operations to check an exact target and expected result where possible; do not submit, repeat, or modify anything. If verification is unavailable, report the gap honestly.` });
            continue;
          }
          reportFinalReply(turn, reply);
          return;
        }
        turn.ranTools = true;
        if (thinking.started) {
          ui.activity("Reasoning trace received (/thinking shows reasoning)");
        }
        await runToolCalls(turn, tools);
        if (applyPendingUpdate(current, turn) && round === maxToolRounds) {
          throw new Error('Task update applied, but the tool-round budget is exhausted. Continue with /continue before further action.');
        }
        if (turn.failureStop) throw new Error(turn.failureStop);
        checkCurrent(current);
      } catch (err) {
        if (err instanceof BridgeProtocolError && turn.mode === "bridge" && isCurrent(current) && !committed && reply) {
          if (retryAfterProtocolError(turn, err, reply, round)) continue;
          err = round >= maxToolRounds
            ? toolRoundLimitError()
            : new Error(
                `${err.message}\nStopped after ${MAX_PROTOCOL_RETRIES} consecutive malformed host requests. ` +
                "Send another message to continue.",
              );
        }
        if (!committed && isCurrent(current)) {
          view.discard();
        }
        throw err;
      }
    }
  }

  function applyPendingUpdate(current, turn) {
    if (!current.pendingUpdate || !isCurrent(current) || current.controller.signal.aborted) return false;
    const update = current.pendingUpdate;
    const prior = latestTaskUpdate;
    current.pendingUpdate = null;
    latestTaskUpdate = { taskId: update.taskId, text: update.text, status: 'applied' };
    turn.history.push({ role: 'user', content: update.text, sent_at: new Date().toISOString() });
    if (!checkpoint(turn.tunables)) {
      turn.history.pop();
      latestTaskUpdate = prior;
      current.pendingUpdate = update;
      throw new Error('Task update application was not saved. No revised proposal was requested; restore recovery storage before continuing.');
    }
    update.status = 'applied';
    current.lastUpdate = update;
    ui.message('YOU', update.text);
    ui.message('SYSTEM', `Task ${update.taskId} update applied. Already-dispatched effects cannot be undone; pending proposals require a fresh model response.`);
    return true;
  }

  function toolRoundLimitError() {
    return new Error(
      `Stopped after ${maxToolRounds} tool rounds (MAX_TOOL_ROUNDS in ${CONFIG_PATH}). ` +
      "Send another message to continue.",
    );
  }

  // Refreshes extensions and guidance, compacts history to the request budget,
  // and builds the outgoing messages. A pending screenshot is dropped, rather
  // than failing the request, when the complete request would not fit with it.
  async function buildTurnRequest(turn) {
    const { current, history, mode, tunables } = turn;
    await refreshExtensions(current);
    checkCurrent(current);
    refreshGuidance();
    const categories = { "Tool approval": tunables.confirmTools ? "required" : "autonomous (no host confirmation)",
      ...(resumeNotice ? { "Resumed history": resumeNotice } : {}),
      ...(latestTaskUpdate?.taskId === activeTaskEvidence?.taskId && latestTaskUpdate.status === 'applied'
        ? { 'Task correction (continuation note)': `An update was applied. Current correction: ${latestTaskUpdate.text.slice(0, 500)}${latestTaskUpdate.text.length > 500 ? ' [note abbreviated; consult saved task history before acting]' : ''}. Do not replay earlier proposed actions.` }
        : {}) };
    let includeImage = turn.pendingImages.length > 0;
    categories.Memory = "Saved memories about the user (read one with memory_search):\n" + memoryIndexText();
    const turnState = { now: new Date(), plan, activeSkills: [...activeSkills], currentImages: turn.currentImages };
    const buildMessages = (items) => {
      // Correction metadata is host-owned. A compacted summary may omit or
      // paraphrase it; reserve the exact text in the budget and reattach only
      // when its user message is no longer in the request history.
      const correction = latestTaskUpdate?.taskId === activeTaskEvidence?.taskId && latestTaskUpdate.status === 'applied'
        ? latestTaskUpdate.text : null;
      const protectedItems = correction && !items.some(item => item.role === 'user' && item.content === correction)
        ? [...items, { role: 'user', content: correction }] : items;
      const messages = buildRequestMessages(protectedItems, mode, guidanceText, guidanceEnabled, userSkills, combinedToolDefinitions, categories, tunables.promptCaching, turnState);
      if (!includeImage) return messages;
      // In bridge mode a screenshot joins the final user message instead of
      // following it, keeping roles alternating.
      const withImages = [...messages, ...turn.pendingImages];
      return mode === "bridge" ? mergeConsecutiveUserMessages(withImages) : withImages;
    };
    const providerTools = providerToolDefinitions(combinedToolDefinitions);
    const summarize = tunables.compaction === "model" ? (dropped) => summarizeForCompaction(turn, dropped) : null;
    const fit = () => compactHistory(history, buildMessages, mode === "native" ? providerTools : null,
      tunables.maxContextChars, tunables.keepRecentMessages, summarize);
    let compaction;
    try {
      compaction = await fit();
    } catch (error) {
      if (!includeImage || error?.name === "AbortError") throw error;
      includeImage = false;
      ui.activity("Screenshot omitted because the complete request exceeded MAX_CONTEXT_CHARS; text results remain available.");
      compaction = await fit();
    }
    checkCurrent(current);
    if (compaction) {
      history.splice(0, history.length, ...compaction.history);
      if (compaction.summaryError) ui.activity(`Model summary failed; used the deterministic record instead: ${compaction.summaryError.message}`);
      ui.activity(`Context compacted (${compaction.mode} summary): ${compaction.dropCount} messages; ${compaction.charsBefore} -> ${compaction.charsAfter} characters`);
      telemetry.compacted({ kind: compaction.mode, dropped: compaction.dropCount, chars_before: compaction.charsBefore, chars_after: compaction.charsAfter });
    }
    const messages = buildMessages(history);
    // Images inflate characters without matching tokens, so only text-only
    // requests calibrate the characters-per-token ratio.
    const textChars = includeImage ? null : JSON.stringify({ messages, ...(mode === "native" ? { tools: providerTools } : {}) }).length;
    return { messages, providerTools, textChars };
  }

  // Asks the model to summarize turns that are about to be dropped. No tools
  // are offered and nothing is shown in the conversation.
  async function summarizeForCompaction(turn, dropped) {
    ui.setState("Summarizing earlier conversation", true);
    const reply = await callApi([{ role: "user", content: SUMMARY_INSTRUCTIONS + renderTranscript(dropped) }], () => {}, turn.signal,
      { ...apiOptions(turn.current, turn.tunables), mode: "bridge", tools: [] });
    checkCurrent(turn.current);
    if (usage.record(reply.usage, { prices: turn.tunables.prices, model: process.env.MODEL })) publishUsage();
    ui.setState("Waiting for response", true);
    return reply.text;
  }

  // Streams one model reply into the response and reasoning views. Deltas that
  // arrive after the request was replaced or cancelled are ignored.
  function requestReply(turn, messages, providerTools, view, thinking) {
    const { current, signal } = turn;
    let receivedText = false;
    const accept = (state) => {
      if (!isCurrent(current) || signal.aborted) return false;
      if (!receivedText) {
        ui.setState(state, true);
        receivedText = true;
      }
      return true;
    };
    return callApi(messages, (delta) => {
      if (accept("Streaming")) view.write(delta);
    }, signal, {
      ...apiOptions(current, turn.tunables),
      mode: turn.mode,
      tools: providerTools,
      onReasoning: (delta) => {
        if (accept("Thinking")) thinking.write(delta);
      },
    });
  }

  // Warnings for a final (tool-free) reply: unverified changes, and signs that
  // a gateway is hiding native tool declarations from the model.
  function reportFinalReply(turn, reply) {
    const unresolved = turn.taskEvidence.unresolved();
    if (unresolved.length) {
      turn.current.needsVerification = true;
      turn.current.evidenceOutcome = taskOutcome(turn.taskEvidence);
      ui.message("SYSTEM", turn.current.evidenceOutcome === 'Unknown'
        ? "An action's effect is unknown. Inspect its target before retrying; do not automatically resubmit it."
        : turn.current.evidenceOutcome === 'Blocked'
          ? "An action failed or was not executed. Later successful calls do not resolve it."
          : "A state-changing action has no verified postcondition. An inspection alone does not verify its expected value; check the result before relying on completion.");
    }
    if (turn.mode !== "native") return;
    if (looksLikeDetachedToolRefusal(reply.text)) {
      ui.message("SYSTEM", "This gateway appears to be hiding EDITH's API-level tool declarations from the model. Switch to /tools bridge.");
    }
    if (/^(?:edith|tool):/i.test(reply.text.trimStart())) {
      ui.message("SYSTEM", "The endpoint printed an EDITH host request instead of returning a native tool call. Nothing executed in native mode. Use /tools bridge.");
    }
  }

  // A bridge-mode model sometimes declines because it runs in the cloud,
  // before any operation has run. Once per turn, EDITH explains that it
  // performs the operations itself and lets the model answer again.
  function clarifyLocalAccess(turn, reply, round) {
    if (turn.mode !== "bridge" || turn.clarifiedAccess || turn.ranTools || round >= maxToolRounds) return false;
    if (!looksLikeDetachedToolRefusal(reply.text)) return false;
    turn.clarifiedAccess = true;
    turn.history.push({
      role: "user",
      content:
        `${CLIENT_NOTE_PREFIX}\n` +
        "You do not need access to the user's computer. EDITH is running on it now and " +
        "performs host operations for you: reply with edith: NAME({JSON}) lines and EDITH " +
        "returns each result as an EDITH HOST RESULT. Continue the user's request that way. " +
        "If the request needs nothing from the user's computer, answer it directly.",
    });
    ui.activity("The model said it has no local access; EDITH explained that it runs host operations and asked again.");
    return true;
  }

  // Feeds a malformed bridge request back to the model for correction.
  // Returns false once the retry budget or the tool-round limit is used up.
  function retryAfterProtocolError(turn, err, reply, round) {
    turn.protocolRetries++;
    if (turn.protocolRetries > MAX_PROTOCOL_RETRIES || round >= maxToolRounds) return false;
    // Not discarded: the malformed reply and a corrective note are saved to
    // history, so any prose already shown for it is accurate, not incomplete.
    turn.history.push(reply.message);
    turn.history.push({
      role: "user",
      content:
        `${PROTOCOL_ERROR_PREFIX}\n` +
        `${err.message}\n\n` +
        "Nothing executed. Resend corrected host requests: one edith: NAME({JSON}) " +
        "line per operation, using only listed operations, with no other text.",
    });
    ui.activity(`Bridge protocol error, retrying (${turn.protocolRetries}/${MAX_PROTOCOL_RETRIES}): ${err.message}`);
    return true;
  }

  // Runs a reply's tool calls in batches (read-only calls together, each
  // mutating call alone) and records every result in history as it lands.
  async function runToolCalls(turn, tools) {
    const { current, history, mode, signal, tunables } = turn;
    // Reserve a result for every accepted native call before awaiting any
    // work. Cancellation/reset can never leave an orphaned call group.
    const resultStart = history.length;
    for (const tool of tools) history.push(toolResultMessage(tool,
      { error: "Not executed: request stopped before this operation ran.", not_executed: true }, mode));
    turn.failureStop = "";
    let sequenceFailure = "";
    for (const batch of groupToolBatches(tools, combinedToolDefinitions)) {
      if (!isCurrent(current) || signal.aborted || turn.failureStop) break;
      if (current.pendingUpdate) {
        for (const { tool, index } of batch) history[resultStart + index] = toolResultMessage(tool,
          { error: 'Not executed: task update received; proposal rejected.', not_executed: true }, mode);
        continue;
      }
      // A failed state-changing step ends the sequence: later steps were
      // planned on the assumption that it succeeded.
      if (sequenceFailure) {
        for (const { tool, index } of batch) {
          history[resultStart + index] = toolResultMessage(tool, { error: `Not executed: an earlier operation in this reply (${sequenceFailure}) failed.`, not_executed: true }, mode);
        }
        continue;
      }
      const last = batch[batch.length - 1].index;
      const results = await dispatchBatch(turn, batch, tools, resultStart);
      // A replaced conversation owns no UI/history writes, even if an
      // extension ignores the signal and completes after /new or quit.
      if (!isCurrent(current)) break;
      for (const [i, { tool, index }] of batch.entries()) {
        const result = boundToolResult(results[i]);
        recordToolOutcome(turn, tool, result);
        history[resultStart + index] = toolResultMessage(tool, withRepeatNote(turn, tool, result), mode);
        if (isToolFailure(result) && !result.blocked_by_verification && !isReadOnlyTool(tool.name, combinedToolDefinitions, tool.args)) sequenceFailure ||= tool.name;
      }
      checkpointTools(tunables, history, tools, resultStart, last + 1, mode);
      if (last < tools.length - 1) await yieldToEventLoop();
    }
  }

  // Marks the batch in flight, checkpoints once, then runs every call in it.
  // Errors become results so one failing call cannot drop its neighbours'.
  async function dispatchBatch(turn, batch, tools, resultStart) {
    const { current, history, mode, signal, tunables } = turn;
    ui.setState(batch.length === 1 ? `Tool: ${batch[0].tool.name}` : `Tools (${batch.length})`, true);
    for (const { tool, index } of batch) {
      if (tool.name === 'edit_file' && tool.args.batch_link !== undefined) {
        try {
          const link = batchLink(tool, { signal });
          batchLinks.set(tool, link);
        } catch {
          batchLinkErrors.set(tool, true);
        }
      }
      if (!batchLinkErrors.has(tool) && !turn.verificationFollowUp && tool.name !== 'save_skill' && !isReadOnlyTool(tool.name, combinedToolDefinitions, tool.args)) {
        const unknown = turn.taskEvidence.unknownFor(tool.name, tool.args);
        const action = unknown ? null : turn.taskEvidence.begin(tool.name, tool.args);
        actionIds.set(tool, unknown ? `blocked:${unknown.id}` : action.id);
        const link = batchLinks.get(tool);
        if (link && action) {
          if (action.target !== link.target) throw new Error('Batch action target drift before dispatch.');
          taskBatch = reconcileBatchEffect(taskBatch, link.rowId, action);
        }
      }
      toolStarts.set(tool, Date.now());
      telemetry.toolStarted(tool);
      ui.toolStarted?.(tool);
      ui.activity(`${tool.name}\n${toolLocation(tool.args)}`);
      history[resultStart + index] = toolResultMessage(tool, { error: "Operation interrupted while awaiting completion; outcome unknown. Inspect state before retrying.", interrupted: true }, mode);
    }
    // One boundary checkpoint covers the whole batch: on a crash mid-batch
    // every call in flight is correctly reported as outcome-unknown, since
    // running them concurrently means none can be assumed to have finished.
    const persisted = checkpointTools(tunables, history, tools, resultStart, batch[0].index, mode);
    return Promise.all(batch.map(async ({ tool }) => {
      let dispatched = false;
      try {
        if (batchLinkErrors.has(tool)) return { error: 'Not executed: invalid batch row, changed source or destination; no action dispatched.', not_executed: true, blocked_by_batch: true };
        if (turn.verificationFollowUp && !isReadOnlyTool(tool.name, combinedToolDefinitions, tool.args)) {
          return { error: 'Not executed: verification follow-up permits read-only calls only.', not_executed: true, blocked_by_verification: true };
        }
        if (current.pendingUpdate) return { error: 'Not executed: task update received; proposal rejected.', not_executed: true, blocked_by_update: true };
        if (actionIds.get(tool)?.startsWith('blocked:')) {
          return { error: 'Not executed: earlier matching action has an unknown effect. Inspect its target before retrying.',
            not_executed: true, blocked_by_unknown: true };
        }
        if (!persisted && !isReadOnlyTool(tool.name, combinedToolDefinitions, tool.args)) {
          return { error: "Not executed: pre-dispatch recovery checkpoint failed. Fix session storage or explicitly set RECOVERY_ENABLED=0 before retrying.", not_executed: true };
        }
        return await dispatchTool(tool, current, tunables, () => { dispatched = true; });
      } catch (err) {
        if (signal.aborted) {
          return dispatched
            ? { error: "Cancelled while awaiting operation. It may have partially completed; inspect state before retrying.", cancelled: true }
            : { error: "Cancelled before operation dispatch; nothing executed.", not_executed: true };
        }
        reportIncident("tool_exception", { error: err, phase: tool.name });
        return { error: err.message };
      }
    }));
  }

  // Reports one result, then updates the turn's loop detection, pending
  // screenshot and outstanding-verification state.
  function recordToolOutcome(turn, tool, result) {
    telemetry.toolFinished(tool, result, Date.now() - (toolStarts.get(tool) ?? Date.now()));
    if (!turn.signal.aborted) {
      const location = toolLocation(tool.args);
      const summary = summarizeToolResult(result);
      if (ui.toolFinished) ui.toolFinished(tool, result);
      else ui.message("TOOL", `${tool.name}${location ? `: ${location}` : ""}\n${summary}`);
      ui.activity(summary);
    }
    const failed = isToolFailure(result);
    detectRepetition(turn, tool, result, failed);
    if (tool.name === "computer") queueObservationImage(turn, tool, result);
    if (queuedImages.length) {
      turn.pendingImages.push(...queuedImages);
      queuedImages = [];
    }
    trackVerification(turn, tool, result);
    if (isReadOnlyTool(tool.name, combinedToolDefinitions, tool.args)) turn.observedSinceMutation = true;
    else if (!result.blocked_by_verification) turn.observedSinceMutation = false;
  }

  // Stops the turn after three identical failing calls, or three identical
  // calls that keep returning the same result.
  function detectRepetition(turn, tool, result, failed) {
    const key = toolOperationKey(tool);
    const count = failed ? (turn.failures.get(key) ?? 0) + 1 : 0;
    turn.failures.set(key, count);
    if (count >= 3) turn.failureStop = `Stopped after 3 identical failing ${tool.name} operations. Inspect the error and change the arguments or resolve the underlying problem before continuing.`;
    const observed = toolResultFingerprint(result);
    const previous = turn.repeatedResults.get(key);
    const repeats = !failed && previous?.observed === observed ? previous.count + 1 : 1;
    turn.repeatedResults.set(key, { observed, count: repeats });
    if (repeats >= 3) turn.failureStop = `Stopped after 3 identical ${tool.name} operations returned the same result. Inspect progress before trying again.`;
  }

  // A read-only call that returns the same result a second time usually
  // means the model lost track of what it already read. The note gives it a
  // chance to move on before the third repeat stops the turn.
  function withRepeatNote(turn, tool, result) {
    if (isToolFailure(result) || !isReadOnlyTool(tool.name, combinedToolDefinitions, tool.args)) return result;
    if ((turn.repeatedResults.get(toolOperationKey(tool))?.count ?? 0) < 2) return result;
    return { ...result, edith_note: "This exact call already returned this same result earlier in this request, and nothing has changed. " +
      "Use the earlier result instead of repeating the call; a third identical call stops the request." };
  }

  // Screenshots are sent with the next model request only, never stored.
  function queueObservationImage(turn, tool, result) {
    const image = imageMessageForComputerResult(tool.args.operation, result);
    if (image) {
      turn.pendingImages.push(image);
    } else if (result.ok && expectsObservationImage(tool.args.operation, tool.args.arguments)) {
      ui.activity(`A Cua observation image was unavailable or exceeded the ${MAX_IMAGE_BYTES / 1_000_000} MB image limit; only structured/text results were sent to the model.`);
    }
  }

  // Host receipts and target-bound observations remain distinct from a
  // verified postcondition; graphical inspection alone proves no expected value.
  function trackVerification(turn, tool, result) {
    // A successful custom tool or shell exit only proves dispatch, never a
    // target postcondition. Exclusive skill installation checks itself.
    if (tool.name !== "save_skill" && !result.blocked_by_unknown && !result.blocked_by_verification && !result.blocked_by_batch) {
      turn.taskEvidence.record(tool.name, tool.args, result,
        isReadOnlyTool(tool.name, combinedToolDefinitions, tool.args) ? "read-only" : "mutating", actionIds.get(tool));
      if (taskBatch) for (const row of taskBatch.rows) {
        const action = turn.taskEvidence.actions.find(item => item.id === row.effect?.actionId);
        if (action) taskBatch = reconcileBatchEffect(taskBatch, row.id, action);
      }
    }
  }

  function attachCommand(argument) {
    if (!argument) {
      return display("Attach", stagedAttachments.length
        ? `Attached to your next message:\n${stagedAttachments.map((attachment) => `- ${attachment.name} (${attachment.kind})`).join("\n")}\n/attach clear removes them.`
        : "Usage: /attach <path>  Attach a file to your next message. /attach clear removes staged files.");
    }
    if (argument === "clear") {
      stagedAttachments = [];
      return display("Attach", "Staged attachments removed.");
    }
    if (stagedAttachments.length >= MAX_ATTACHMENTS) return display("Attach", `At most ${MAX_ATTACHMENTS} attachments per message.`);
    try {
      const attachment = storeAttachmentFromPath(argument.replace(/^(["'])(.*)\1$/, "$2"));
      stagedAttachments.push(attachment);
      return display("Attach", `${attachment.name} will be attached to your next message.`);
    } catch (err) { return display("Attach", err.message); }
  }

  // options.attachments: files already stored by storeAttachment*.
  async function submit(raw, options = {}) {
    const offered = Array.isArray(options.attachments) ? options.attachments : [];
    const input = raw.trim() || (offered.length ? "Please look at the attached files." : "");
    if (!input || closed) return;

    const isCommand = input.startsWith("/");
    const separator = input.search(/\s/);
    const command = (separator < 0 ? input : input.slice(0, separator)).toLowerCase();
    const argument = separator < 0 ? "" : input.slice(separator).trim();

    if (isCommand && ["/bye", "/exit", "/quit"].includes(command)) {
      return quit();
    }
    if (command === "/stop") {
      return cancel(false, "/stop");
    }
    if (!ready) return;

    if (command === '/update') {
      const match = /^(\S+)\s+([\s\S]+)$/.exec(argument);
      if (!operation || !activeTaskEvidence || !match || match[1] !== activeTaskEvidence.taskId ||
          !match[2].trim() || match[2].length > 50000 || operation.controller.signal.aborted) {
        return display('Task', 'Update requires a running task, its exact ID, and a message of at most 50000 characters. Nothing queued.');
      }
      const previousUpdate = latestTaskUpdate;
      const previousPending = operation.pendingUpdate;
      const previousRevision = operation.steeringRevision;
      operation.steeringRevision = (previousRevision ?? 0) + 1;
      operation.pendingUpdate = { taskId: match[1], text: match[2], status: 'received' };
      latestTaskUpdate = { taskId: match[1], text: match[2], status: 'received' };
      if (!checkpoint(operation.tunables ?? readTunables().tunables)) {
        operation.pendingUpdate = previousPending;
        operation.steeringRevision = previousRevision;
        latestTaskUpdate = previousUpdate;
        return display('Task', 'Update was not saved; nothing queued.');
      }
      return display('Task', `Task ${match[1]} update received; awaiting application before another action or final reply. Already-dispatched effects cannot be undone.`);
    }

    if (command === "/new") {
      if (argument) return display("New", "Usage: /new");
      return newConversation();
    }
    if (command === "/task") {
      if (argument) return display("Task", "Usage: /task");
      const task = activeTaskEvidence;
      return display("Task", task ? `Active task: ${task.taskId}\nObjective: ${task.objective ?? '(legacy task; objective not recorded)'}\nUpdate: ${latestTaskUpdate?.taskId === task.taskId ? latestTaskUpdate.status : 'none'}\nUnresolved: ${task.unresolved().map(action => `${action.id} (${action.state})`).join(', ') || 'none'}\nUse /update ${task.taskId} <message> during a run; /continue ${task.taskId} <message> after it; a normal message starts a new task.` : "No active task. A normal message starts one.");
    }
    if (command === "/save-workflow") {
      if (argument) return display("Workflow candidate", "Usage: /save-workflow");
      if (operation) return display("Workflow candidate", "Wait for the active task to finish before reviewing its evidence.");
      const candidate = workflowCandidate(activeTaskEvidence, [...readBuiltInSkills(), ...readUserSkills()]);
      if (candidate) {
        let tested = null;
        try { tested = rerunWorkflowFixture(candidate); } catch { /* Never promote an untested candidate. */ }
        return ui.notice("Workflow candidate — Review required", `${tested?.content ?? candidate.content}\n\n${tested ? 'fixture-tested: synthetic changed-input file write/read-back passed; not field-verified.' : 'proposed: changed-input fixture did not pass; not field-verified.'} Not installed. Review and adapt for real inputs; to save later, explicitly /author-skill and approve save_skill.`);
      }
      return display("Workflow candidate", "No eligible host-verified file workflow to propose, or a matching skill already exists. Nothing installed.");
    }
    if (command === "/scope-drop") {
      if (operation) return display("Busy", "Stop the current request before changing scope.");
      const previous = activeTaskEvidence?.snapshot();
      if (!activeTaskEvidence?.exclude(argument)) return display("Scope", "Unknown, verified, or already excluded action ID in the active task. Nothing changed.");
      if (!checkpoint(readTunables().tunables)) {
        activeTaskEvidence = createTaskEvidence(previous.taskId, previous);
        return display("Scope", "Scope change was not saved; the action remains an obligation.");
      }
      return display("Scope", `Action ${argument} removed from this task's completion obligations. Its historical outcome remains recorded; unknown effects still block automatic retry.`);
    }
    let linkedTaskId = null;
    let taskInput = input;
    if (command === "/continue") {
      const match = /^(\S+)\s+([\s\S]+)$/.exec(argument);
      if (!match || !activeTaskEvidence || match[1] !== activeTaskEvidence.taskId) {
        return display("Task", `Specify the active task ID and follow-up text: /continue ${activeTaskEvidence?.taskId ?? '<task-id>'} <message>. Nothing executed.`);
      }
      linkedTaskId = match[1];
      taskInput = match[2];
      if (taskInput.length > 50000) return display("Task", "Follow-up message exceeds the 50000-character limit; nothing executed.");
    }
    if (["/save", "/sessions", "/resume"].includes(command)) return sessionCommand(command, argument);
    if (command === "/help") return ui.notice("EDITH help", HELP_TEXT);
    if (command === "/docs") {
      try {
        const docContent = existsSync(README_PATH)
          ? readFileSync(README_PATH, "utf8")
          : "Documentation file (README) not found in the workspace.";
        return ui.notice("EDITH Manual", docContent);
      } catch (err) {
        return display("Docs", `Failed to load manual: ${err.message}`);
      }
    }
    if (command === "/debug") return debugCommand(argument.toLowerCase());
    if (command === "/usage") return usageCommand();
    if (command === "/attach") return attachCommand(argument);
    if (command === "/schedule") return scheduleCommand(argument);
    if (command === "/activity") {
      return ui.toggleActivity();
    }
    if (command === "/status") return ui.showStatus?.();
    if (command === "/thinking") {
      if (ui.viewMode === "splash") {
        return ui.notice(
          "Reasoning",
          "Model reasoning appears as THINKING blocks once a conversation starts.\n\n" +
          "It is hidden by default. Use /thinking to show or hide it."
        );
      }
      return ui.toggleCollapsed();
    }
    if (command === "/skills") {
      await refreshExtensions();
      const arg = (argument || "list").toLowerCase();
      if (arg === "path") return display("Skills Path", `Built-in skills ship with EDITH. User skills: ${SKILLS_DIR}`);
      if (arg.startsWith("run ")) {
        if (operation) return display("Busy", "Stop the current request before starting a workflow.");
        const [, name, task] = /^run\s+(\S+)\s*([\s\S]*)$/i.exec(argument) || [];
        const skill = userSkills.find((s) => s.name.toLowerCase() === name?.toLowerCase());
        if (!skill) return display("Skills", `Unknown workflow: ${name || ""}. Use /skills to list workflows.`);
        if (!task?.trim()) return display("Skills", `Usage: /skills run ${skill.name} <task>\n${skill.example || "Describe the outcome and application or files to use."}`);
        return submit(`Use the ${skill.name} skill for this task:\n${task.trim()}`);
      }
      if (!userSkills.length) {
        return display("Skills", `No skills available.\n\nAdd .md or .txt files to ~/.edith/skills/ to define domain skills and workflows.`);
      }
      if (argument && arg !== "list") {
        const name = arg.replace(/^show\s+/, "");
        const matched = userSkills.find((s) => s.name.toLowerCase() === name || s.filename.toLowerCase() === name);
        if (matched) return ui.notice(`Skill: ${matched.name}`, matched.content);
        return display("Skills", `Skill not found: ${argument}. Available: ${userSkills.map(s => s.name).join(", ")}`);
      }
      const listing = userSkills.map((s) => `  ${s.name}${s.builtIn ? "  [built-in]" : "  [personal]"}\n    ${s.description || "Your custom workflow."}`).join("\n\n");
      return display("Workflows", `${listing}\n\n/skills show <name>             Read the workflow\n/skills run <name> <task>        Start a workflow\n\nPersonal skills: ${SKILLS_DIR}`);
    }
    if (command === "/settings") return settingsCommand();
    if (command === "/agents" || command === "/notes") {
      try {
        return await agentsCommand(argument);
      } catch (err) {
        return display("AGENTS", err.message);
      }
    }
    if (command === "/model" && !argument) {
      return display("Model", `Active model: ${process.env.MODEL}\n/model <id> switches; /models opens the picker.`);
    }
    if (command === "/tools") {
      const arg = argument.toLowerCase();
      if (!argument || arg === "status") return display("Tools", toolsStatusText());
      if (!["native", "bridge", "text", "test"].includes(arg)) {
        return display("Tools", "Usage: /tools [bridge|native|test|status]");
      }
    }
    if (command === "/author-skill") {
      const skillName = argument.trim().split(/\s+/)[0];
      if (!skillName) return display("Author skill", "Usage: /author-skill <name> [description]");
      if (!SKILL_NAME_PATTERN.test(skillName)) {
        return display("Author skill", "Skill name must be 1-64 characters: letters, digits, underscore or dash, starting with a letter or digit.");
      }
      if (readBuiltInSkills().some((skill) => skill.name.toLowerCase() === skillName.toLowerCase())) {
        return display("Author skill", "That name belongs to a built-in skill. Choose a different name.");
      }
    }
    if (isCommand && !["/model", "/models", "/tools", "/author-skill", "/continue"].includes(command)) {
      return display("Error", `Unknown command: ${command}. Type /help.`);
    }
    if (operation) {
      display("Busy", "A request is active. Use /stop to cancel it or /new to start fresh.");
      if (!isCommand) ui.restoreInput(raw);
      return;
    }
    if (command === "/model") {
      try { selectModel(argument); } catch (err) { display("Model", err.message); }
      return;
    }
    if (command === "/tools" && argument.toLowerCase() !== "test") {
      try {
        updateConfigValue("TOOL_MODE", argument);
        try { updateActiveProvider({ toolMode }); } catch (err) { ui.activity(`Provider list not updated: ${err.message}`); }
        return display("Tools", `Tool mode: ${toolMode}. Saved to ${CONFIG_PATH}.`);
      } catch (err) { return display("Tools", err.message); }
    }

    if (!isCommand && taskInput.length > 50000) {
      return display("Task", "Objective exceeds the 50000-character task metadata limit. Split the request into smaller explicitly linked steps; nothing was sent or executed.");
    }

    const controller = new AbortController();
    const current = {
      controller,
      generation,
      id: ++requestNumber,
      cancelSource: null,
      startedAt: Date.now(),
    };
    operation = current;
    const deadlineTimer = setTimeout(() => controller.abort(new DOMException(
      "The request exceeded its 30-minute deadline; inspect any in-flight action before retrying.", "TimeoutError")), REQUEST_DEADLINE_MS);
    deadlineTimer.unref?.();
    ui.beginRun?.();
    let outcome = "Finished";
    let failure;
    const requestKind = command === "/models" ? "models" : command === "/tools" ? "tool_test" : command === "/author-skill" ? "author_skill" : "turn";
    telemetry.requestStarted(current.id, toolMode, requestKind);
    usage.startTurn();
    ui.activity(`Request #${current.id} started: ${process.env.MODEL} | tools=${toolMode}`);
    ui.setState(
      command === "/models" ? "Fetching models" :
      command === "/tools" ? "Testing tools" :
      command === "/author-skill" ? "Authoring skill" :
      "Thinking",
      true
    );

    try {
      if (command === "/models") {
        await listModels(argument, current);
      } else if (command === "/tools") {
        await testTools(current);
      } else if (command === "/author-skill") {
        await authorSkillCommand(argument, current);
      } else {
        const attachments = [...stagedAttachments, ...offered].slice(0, MAX_ATTACHMENTS);
        stagedAttachments = [];
        await runTurn(taskInput, current, attachments, linkedTaskId);
      }
      if (isCurrent(current)) {
        if (!isCommand || command === '/continue') outcome = current.needsVerification ? current.evidenceOutcome : taskOutcome(activeTaskEvidence);
        ui.activity(`Request #${current.id} completed in ${((Date.now() - current.startedAt) / 1000).toFixed(1)}s`);
      }
    } catch (err) {
      outcome = controller.signal.aborted ? "Stopped" : err instanceof TaskEvidenceCapacityError && activeTaskEvidence
        ? taskOutcome(activeTaskEvidence) : "Needs attention";
      failure = err;
      if (isCurrent(current)) {
        const cancelled = controller.signal.aborted && current.cancelSource !== null;
        if (!cancelled) reportIncident("request_failed", { error: err, phase: requestKind });
        const detail = cancelled
          ? `Request cancelled via ${current.cancelSource}.`
          : err.name === "TimeoutError"
            ? "The request exceeded its timeout."
            : err.name === "AbortError"
              ? "The connection was interrupted."
              : err.message;
        if (ui.viewMode === "splash") {
          await ui.notice(cancelled ? "Cancelled" : "Request error", detail);
        } else {
          ui.message(cancelled ? "CANCELLED" : "ERROR", detail + (isCommand ? "" : "\nIncomplete replies are not saved or executed. Earlier completed edits are not undone."));
        }
        ui.activity(`Request #${current.id}: ${detail}`);
      }
    } finally {
      clearTimeout(deadlineTimer);
      telemetry.requestFinished(outcome, failure);
      if (isCurrent(current)) {
        if (!isCommand || command === "/author-skill") checkpoint(current.tunables ?? readTunables().tunables);
        operation = null;
        ui.setState("Ready");
        ui.endRun?.(outcome);
        ui.focusInput();
      }
    }
  }

  ui.onSubmit = submit;
  ui.onCancel = cancel;
  ui.onExit = quit;

  return {
    submit,
    cancel,
    quit,
    newConversation,
    get conversation() { return conversation; },
    get toolMode() { return toolMode; },
    useProvider,
    get busy() { return operation !== null; },
    sessionSnapshot() { return sessionState(); },
    usageSnapshot() { return { turn: usage.turn, session: usage.session }; },

    async start() {
      const saved = readSavedConfig();
      const configured = (key) => process.env[key]?.trim() || saved[key];
      const kind = runtimeKind(configured('MODEL_RUNTIME') || 'api');
      if (!configured('MODEL') || (kind === 'api' && (!configured('API_KEY') || !configured('API_URL')))) {
        await interactiveSetup(ui);
      } else {
        await loadConfig(ui);
      }

      if (closed) return;
      toolMode = normalizeToolMode(process.env.TOOL_MODE);
      const limitProblem = refreshLimits();
      await refreshExtensions();
      if (closed) return;
      refreshGuidance();
      ready = true;

      ui.setMeta({ guidanceEnabled, toolMode, skillCount: userSkills.length });
      ui.activity(`Workspace\n${process.cwd()}`);
      ui.activity(`Configuration\n${CONFIG_PATH}`);
      try { pruneRecoverySessions(); } catch (err) { ui.activity(`Recovery cleanup failed: ${err.message}`); }
      ui.activity(`Sessions: /save, /sessions, /resume. Automatic recovery ${readTunables().tunables.recoveryEnabled ? "enabled" : "disabled"} (RECOVERY_ENABLED).`);
      ui.activity(`Skills\n${SKILLS_DIR} (${userSkills.length} active)`);
      ui.activity(`Tools\n${TOOLS_DIR} (${userTools.filter(t => !t.error).length} active)`);
      ui.activity(`AGENTS.md\n${AGENTS_PATH}`);
      ui.activity(`Tool rounds\n${maxToolRounds} max per request`);
      if (limitProblem) ui.activity(`MAX_TOOL_ROUNDS ignored: ${limitProblem}`);
      ui.setState("Ready");
      ui.showSplash();
      ui.focusInput();
    },
  };
}
