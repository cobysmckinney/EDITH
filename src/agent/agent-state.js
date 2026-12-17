// The agent context: one object holding the agent's mutable state, its
// long-lived services, and (once the agent modules install themselves) the
// functions those modules share. Modules read and write state through it
// rather than through closures, so each can live in its own file.
import { randomUUID } from "node:crypto";
import { makeSessionId } from "../sessions.js";
import { DEFAULT_MAX_TOOL_ROUNDS } from "../constants.js";
import { TOOL_DEFINITIONS } from "../tool-definitions.js";
import { TOOL_REGISTRY } from "../tools.js";
import { awaitWithSignal } from "../tool-results.js";
import { fetchAvailableModels, fetchModelListing } from "../api.js";
import { createWindowDetector } from "../context-window.js";
import { balancedLlmCall } from "../load-balancer.js";
import { createAgentToolHandlers } from "../agent-tools.js";
import { createTelemetry } from "../telemetry.js";
import { createUsageTracker, formatUsage } from "../usage.js";
import { createRuntimeSessions } from "../model-runtimes/index.js";
import { createFeatureStates } from "../features/index.js";
import { BUILT_IN_SUBAGENTS } from "../subagents/profiles.js";

function initialState() {
  return {
    conversation: [],
    generation: 0,
    // The request in flight ({ controller, generation, id, ... }) or null.
    operation: null,
    // This chat's own { providerId, model } (desktop chats), or null for the
    // process-wide default (terminal, scheduled runs).
    selection: null,
    // The folder this chat works in (src/agent/directory.js); a null
    // directory is the directory Wingman was started from.
    workspace: { directory: null },
    // A one-time note for the model after the folder changed mid-conversation.
    directoryNote: "",
    ready: false,
    closed: false,
    guidanceEnabled: true,
    guidanceText: "",
    requestNumber: 0,
    toolMode: "bridge",
    maxToolRounds: DEFAULT_MAX_TOOL_ROUNDS,
    recoveryId: `recovery-${makeSessionId()}`,
    // Stable id for this agent (one per desktop chat) and its feature-module state.
    agentId: `agent-${makeSessionId()}`,
    featureStates: null,
    conversationId: makeSessionId(),
    lastPostId: null,
    // The name the user gave the conversation (null: its first message) and
    // whether History keeps it (src/agent/recovery.js).
    conversationTitle: null,
    conversationKept: false,
    resumeNotice: "",
    skillAuthoringName: "",
    // The /learn task of this chat, if any: { source, taskId }. Skills are
    // saved under names the model chooses only while that task is the active
    // one (see learningSource in command-handlers.js).
    skillLearning: null,
    userSkills: [],
    userTools: [],
    combinedToolDefinitions: [...TOOL_DEFINITIONS],
    combinedToolRegistry: { ...TOOL_REGISTRY },
    // Subagent profiles (src/subagents/profiles.js), reloaded with extensions.
    subagentProfiles: [...BUILT_IN_SUBAGENTS],
    // Loaded on-demand tool groups for this conversation (src/agent/tool-groups.js).
    activeToolGroups: new Set(),
    // Conversation state outside the message history: the visible plan and
    // the task's workspace (plan and loaded workflows).
    plan: [],
    taskWorkspace: null,
    // The chat's task_notes: kept across tasks and compactions, cleared by /new.
    taskNotes: [],
    // Images queued by tools (view_image) for the next model request.
    queuedImages: [],
    // Files staged with /attach for the next message.
    stagedAttachments: [],
    activeTaskEvidence: null,
    latestTaskUpdate: null,
  };
}

// Read-only tools run concurrently and each may need approval (or ask the
// user a question, ask_user). One prompt at a time: the desktop replaces an
// open prompt (recorded as a denial) and the REPL would route an answer to
// the wrong prompt. From the call until it is answered (a prompt queued
// behind another waits on the user too) the prompt holds the request's
// deadline: time spent waiting on the user does not count, unless other work
// of the request keeps running meanwhile (src/agent/request.js).
function createSerialPrompts(ctx, ui) {
  let promptQueue = Promise.resolve();
  function promptSerially(show, { signal } = {}) {
    // Waiting on the user: a Done signal given before it no longer holds
    // (src/agent/mark-done.js).
    if (ctx.operation) ctx.operation.doneSignal = false;
    const release = ctx.operation?.deadline?.hold() ?? (() => {});
    const answer = promptQueue.then(async () => {
      signal?.throwIfAborted();
      return await show();
    });
    const settled = signal ? awaitWithSignal(answer, signal) : answer;
    promptQueue = settled.catch(() => {});
    settled.then(release, release);
    return settled;
  }
  const confirmSerially = (tool, options) => promptSerially(() => ui.confirmTool(tool, options), options);
  return { promptSerially, confirmSerially };
}

// Context windows the endpoints' model listings report, shared by every chat
// of the process (src/context-window.js).
const modelWindows = createWindowDetector({ list: fetchModelListing });

function createServices(ctx, ui, dependencies) {
  const usage = createUsageTracker();
  return {
    ui,
    dependencies,
    // Spreads requests across every saved provider of the model when
    // balancing is on; otherwise the configured endpoint, as before.
    // A subagent on its own model passes its own selection.
    callApi: dependencies.executeLlmCall ?? ((messages, onText, signal, options = {}) =>
      balancedLlmCall(messages, onText, signal, { selection: ctx.selection, ...options })),
    getModels: dependencies.fetchAvailableModels ?? fetchAvailableModels,
    // An injected model call (tests, embedding hosts) has no real endpoint to
    // list, so the budget uses the configured or assumed window instead.
    contextWindows: dependencies.contextWindows ?? (dependencies.executeLlmCall ? null : modelWindows),
    // Long-lived local runtime processes (Codex app-server), closed on quit.
    runtimeSessions: dependencies.runtimeSessions ?? createRuntimeSessions(),
    // The desktop chat this agent serves, assigned by the host (null: no
    // chat, as in the terminal or a scheduled run). It follows the chat, not
    // the conversation (/new, /resume), and tools that keep state per chat
    // (the browser's tabs) are told it with each call; no call can name another.
    chatId: typeof dependencies.chatId === "string" && dependencies.chatId ? dependencies.chatId : null,
    recoveryOwner: randomUUID(),
    // Workflows the model loaded with use_skill for the current task.
    activeSkills: new Set(),
    telemetry: createTelemetry(),
    usage,
    publishUsage: () => ui.setUsage?.({ turn: usage.turn, session: usage.session, text: formatUsage(usage.turn), sessionText: formatUsage(usage.session) }),
    // Per-tool-call bookkeeping, keyed by the call object.
    toolStarts: new WeakMap(),
    actionIds: new WeakMap(),
    // Feature dispatch hooks: claims and pre-dispatch refusals per call.
    featureClaims: new WeakMap(),
    featureRefusals: new WeakMap(),
    ...createSerialPrompts(ctx, ui),
    agentToolHandlers: createAgentHandlers(ctx, ui),
  };
}

// Host-side handlers for update_plan, use_skill and view_image. delegate_task
// is the engine's own (src/agent/subagents.js).
function createAgentHandlers(ctx, ui) {
  return createAgentToolHandlers({
    getNotes: () => ctx.taskNotes,
    setNotes(next) { ctx.taskNotes = next; },
    setPlan(next) { ctx.plan = next; if (ctx.taskWorkspace?.taskId === ctx.activeTaskEvidence?.taskId) ctx.taskWorkspace.plan = next; ui.setPlan?.(ctx.plan); },
    findSkill: (name) => ctx.userSkills.find((skill) => skill.name.toLowerCase() === String(name ?? "").toLowerCase()),
    activateSkill: (name) => {
      ctx.activeSkills.add(name);
      if (ctx.taskWorkspace?.taskId === ctx.activeTaskEvidence?.taskId) {
        ctx.taskWorkspace.methods = [...ctx.taskWorkspace.methods.filter(method => method.name !== name),
          { name, input: { name }, receipt: 'skill_loaded' }].slice(-20);
      }
    },
    queueImage: (message) => { ctx.queuedImages.push(message); },
  });
}

// Helpers every agent module uses.
function installCoreHelpers(ctx) {
  const { ui } = ctx;

  function isCurrent(current) {
    return (
      !ctx.closed &&
      ctx.operation === current &&
      current.generation === ctx.generation
    );
  }

  function checkCurrent(current) {
    current.controller.signal.throwIfAborted();
    if (!isCurrent(current)) {
      throw new DOMException("Conversation was replaced.", "AbortError");
    }
  }

  // An unattended run (scheduled job, bot run, headless host): nobody can
  // answer a prompt or a question.
  function isHeadless() {
    return ctx.dependencies?.headless === true || ui.headless === true;
  }

  function display(title, text) {
    if (ui.viewMode === "splash") {
      return ui.notice(title, text);
    }
    return ui.message(title.toUpperCase(), text);
  }

  // A follow-up sent while a task runs: "queued" until the model reads it
  // before its next step ("applied"), or "cancelled" when the task stops
  // first. A UI with a followUp method shows it in place; others get one
  // short line when it is queued.
  function followUp(status, text) {
    if (typeof ui.followUp === "function") return ui.followUp({ status, text });
    if (status === "queued") return display("Task", "Follow-up queued. Wingman reads it before its next step.");
    return undefined;
  }

  Object.assign(ctx, { isCurrent, checkCurrent, isHeadless, display, followUp });
}

export function createAgentContext(ui, dependencies = {}) {
  const ctx = initialState();
  // The conversation travels with the workspace holder, read at call time
  // (a /new changes it), so file tools know which saved results are this
  // chat's (src/paths.js).
  Object.defineProperty(ctx.workspace, "conversationId", { get: () => ctx.conversationId, enumerable: true });
  ctx.featureStates = createFeatureStates(ctx.agentId, { ui });
  Object.assign(ctx, createServices(ctx, ui, dependencies));
  installCoreHelpers(ctx);
  return ctx;
}
