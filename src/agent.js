// Public entry for the Wingman agent. createAgent wires the agent modules in
// src/agent/ around one shared context object (src/agent/agent-state.js):
//   recovery.js         session snapshots and crash-recovery checkpoints
//   host-posts.js       messages the host places in an idle conversation
//   settings.js         extensions, AGENTS.md guidance, model/tool-mode changes
//   tool-groups.js      on-demand tool groups loaded in this conversation
//   tool-dispatch.js    approval, dispatch and outcome recording for tool calls
//   context-budget.js   the request budget from the model's context window
//   request-builder.js  a frame's requests: messages, memory index, compaction
//   turn-loop.js        the engine's model-round loop over a frame
//   root-frame.js       the conversation's own (root) frame and its policy
//   subagents.js        delegate_task: child frames of the same engine
//   quota-pause.js      pause a task on a usage limit; continue it at the reset
//   modes.js            approval modes (ask, auto, plan) and propose_plan
//   ask-user.js         ask_user: a question to the user within the task
//   continuation.js     a plain message continues an unfinished task
//   command-handlers.js the longer slash-command handlers
//   request.js          one request's lifecycle (deadline, errors, checkpoint)
//   commands.js         the slash-command table and submit()
//   lifecycle.js        start, cancel, new conversation, quit
//   directory.js        the chat's working folder (src/workspace.js)
//   computer-lease.js   computer/clipboard calls and Cua authorization across agents
//   learning-hook.js    finished-request events for the learning loop (src/learning/)
//   side-question.js    /btw: a side question answered beside the running task
//   history-view.js     what a resumed conversation shows
// Command names, help and picker text live in command-catalog.js.
import { registerComputerUser } from "./agent/computer-lease.js";
import { onIncidentSaved } from "./incidents.js";
import { setDebugStateProvider } from "./debug.js";
import { interactiveSetup } from "./agent/setup.js";
import { createAgentContext } from "./agent/agent-state.js";
import { installDirectory } from "./agent/directory.js";
import { installRecovery } from "./agent/recovery.js";
import { installHostPosts } from "./agent/host-posts.js";
// The CSV batch ledger is a feature module; pathHasSymlink stays exported here.
import { pathHasSymlink } from "./features/batch-ledger.js";
import { installSettings, normalizeMaxToolRounds } from "./agent/settings.js";
import { installToolGroups } from "./agent/tool-groups.js";
import { installToolDispatch, toolLocation, groupToolBatches, summarizeToolResult } from "./agent/tool-dispatch.js";
import { installContextBudget } from "./agent/context-budget.js";
import { installRequestBuilder } from "./agent/request-builder.js";
import { installTurnLoop } from "./agent/turn-loop.js";
import { installRootFrame } from "./agent/root-frame.js";
import { installContextReport } from "./agent/context-report.js";
import { installSubagents } from "./agent/subagents.js";
import { installQuotaPause } from "./agent/quota-pause.js";
import { installModes } from "./agent/modes.js";
import { installAskUser } from "./agent/ask-user.js";
import { installContinuation } from "./agent/continuation.js";
import { installCommandHandlers } from "./agent/command-handlers.js";
import { installRequests } from "./agent/request.js";
import { installCommands } from "./agent/commands.js";
import { installLifecycle } from "./agent/lifecycle.js";
import { installLearningHook } from "./agent/learning-hook.js";
import { installSideQuestion } from "./agent/side-question.js";
import { assertAgentContract } from "./agent/agent-contract.js";
import { runFeatureAction } from "./features/index.js";

export { interactiveSetup, pathHasSymlink, normalizeMaxToolRounds, toolLocation, groupToolBatches, summarizeToolResult };

// The agent modules, by the name AGENT_CONTRACT lists their functions under
// (src/agent/agent-contract.js). Each installs its shared functions onto
// ctx; they reach one another through ctx only when they run, so the order
// is the documented one, not a requirement.
export const AGENT_MODULES = Object.freeze([
  ["directory", installDirectory],
  ["recovery", installRecovery],
  ["host-posts", installHostPosts],
  ["settings", installSettings],
  ["tool-groups", installToolGroups],
  ["tool-dispatch", installToolDispatch],
  ["learning-hook", installLearningHook],
  ["context-budget", installContextBudget],
  ["request-builder", installRequestBuilder],
  ["turn-loop", installTurnLoop],
  ["root-frame", installRootFrame],
  ["context-report", installContextReport],
  ["subagents", installSubagents],
  ["quota-pause", installQuotaPause],
  ["modes", installModes],
  ["ask-user", installAskUser],
  ["continuation", installContinuation],
  ["command-handlers", installCommandHandlers],
  ["request", installRequests],
  ["side-question", installSideQuestion],
  ["commands", installCommands],
  ["lifecycle", installLifecycle],
].map(([name, install]) => Object.freeze({ name, install })));

// Content-free agent state for debug packs (counts and timings only).
function debugState(ctx) {
  const { dependencies, telemetry } = ctx;
  return telemetry.snapshot({
    headless: Boolean(dependencies.headless),
    busy: ctx.operation !== null, tool_mode: ctx.toolMode, messages: ctx.conversation.length,
    skills: ctx.userSkills.length, custom_tools: ctx.userTools.filter((tool) => !tool.error).length,
    custom_tool_errors: ctx.userTools.filter((tool) => tool.error).length,
  });
}

// A lone agent (REPL, scheduled job) owns its process's debug state and
// incident notices. Hosts running several agents in one process (desktop
// chats) pass processHooks: false and aggregate these themselves.
function connectDiagnostics(ctx) {
  const { ui } = ctx;
  setDebugStateProvider(() => debugState(ctx));
  // Saved quietly: a line in Activity, never a dialog or conversation message.
  onIncidentSaved((path) => ui.activity(`Debug pack saved automatically: ${path}`, "error"));
}

// dependencies (all optional; tests and hosts override them):
//   executeLlmCall, fetchAvailableModels, loadCustomTools, saveRecovery,
//   runtimeSessions, excludeTools, headless  - see src/agent/agent-state.js
//   scheduledJob            the scheduled task or bot an unattended run is for:
//                           its recovery checkpoints are marked with it, so
//                           History treats them like the run's saved session
//   processHooks: false     do not claim process-wide debug/incident hooks
//   computerSession         { reset(), shutdown() } for the shared Cua session
//   otherWorkActive()       true while another agent in this process is working;
//                           global model/provider/tool-mode changes are refused
//   onSettingsChanged()     called after this agent changed global settings
export function createAgent(ui, dependencies = {}) {
  const ctx = createAgentContext(ui, dependencies);
  for (const { install } of AGENT_MODULES) install(ctx);
  // A module left out, or a function renamed on one side, fails here.
  assertAgentContract(ctx);
  // Cua authorization reaches this agent's serial approval prompt while it
  // holds the computer lease (src/agent/computer-lease.js).
  ctx.unregisterComputerUser = registerComputerUser(ctx);
  if (dependencies.processHooks !== false) connectDiagnostics(ctx);

  ui.onSubmit = ctx.submit;
  ui.onCancel = ctx.cancel;
  ui.onExit = ctx.quit;

  return {
    submit: ctx.submit,
    cancel: ctx.cancel,
    quit: ctx.quit,
    // Unattended runs, before quit(): waits up to timeoutMs for background
    // work that quitting would cancel (the learning review). Resolves whether
    // it finished in time.
    settleBackground: (timeoutMs) => ctx.settleBackground(timeoutMs),
    newConversation: ctx.newConversation,
    get conversation() { return ctx.conversation; },
    get toolMode() { return ctx.toolMode; },
    // ask | auto | plan for this chat; setApprovalMode returns "" or an error.
    get approvalMode() { return ctx.currentMode(); },
    setApprovalMode: (mode) => ctx.setApprovalMode(mode),
    useProvider: ctx.useProvider,
    // This chat's own provider and model (desktop), and the current choice.
    useChatModel: ctx.useChatModel,
    get selection() { return ctx.selection ? { ...ctx.selection } : null; },
    // The folder this chat works in, or null for the directory Wingman was
    // started from. setDirectory(path | null) throws when the folder cannot
    // be used or the chat is working (src/agent/directory.js).
    get directory() { return ctx.workspace.directory; },
    setDirectory: (value) => ctx.setDirectory(value),
    get busy() { return ctx.operation !== null; },
    get ready() { return ctx.ready; },
    get closed() { return ctx.closed; },
    get recoveryId() { return ctx.recoveryId; },
    // The saved session this conversation reopens from (src/agent/recovery.js).
    get reopenSessionId() { return ctx.reopenSessionId(); },
    get conversationId() { return ctx.conversationId; },
    sessionSnapshot() { return ctx.sessionState(); },
    usageSnapshot() { return { turn: ctx.usage.turn, session: ctx.usage.session }; },
    // The context meter (src/agent/context-report.js): numbers only.
    contextSnapshot: () => ctx.inWorkspace(() => ctx.contextReport()),
    debugState: () => debugState(ctx),
    syncSettings: ctx.syncSettings,
    persistConversation: ctx.persistConversation,
    // The name the user gave this conversation (null: none) and whether
    // History keeps it; updateConversation({ title, kept }) changes either and
    // saves the idle conversation (src/agent/recovery.js).
    get conversationTitle() { return ctx.conversationTitle; },
    get kept() { return ctx.conversationKept === true; },
    updateConversation: (changes) => ctx.updateConversation(changes),
    // Places a message in the idle conversation for the user to read
    // ({ label, note, text }, src/agent/host-posts.js). false while busy.
    postMessage: (post) => ctx.postMessage(post),
    // Stops the /btw side question in flight (its panel was closed). With an
    // id, only that question. Returns whether one was stopped.
    cancelSideQuestion: (id) => ctx.cancelSideQuestion(id),
    // Ends this chat's elevated (Administrator) session, if any.
    // (Only the Windows admin pack has one; elsewhere nothing is running.)
    closeAdminSession: async () => (await runFeatureAction(ctx.featureStates, "closeAdminSession")) ?? { closed: false },
    // A named feature action on this chat's feature state (`actions` in
    // src/features/index.js), e.g. binding the chat to a bot. undefined when
    // no loaded feature declares it.
    featureAction: (action, ...args) => runFeatureAction(ctx.featureStates, action, ...args),
    start: ctx.start,
  };
}
