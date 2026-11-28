// The agent context contract: what `ctx` must hold once createAgent
// (src/agent.js) has installed every agent module.
//
// ctx starts as createAgentContext (src/agent/agent-state.js): the agent's
// mutable state, its long-lived services and a few core helpers. Each module
// in src/agent/ then installs the functions it shares with the others onto
// it. AGENT_CONTRACT names those functions by the module that provides them.
// createAgent checks it before the agent is used, so a module that is not
// installed, or a function renamed on one side only, stops Wingman at startup
// instead of silently switching off what it does (approval modes, the quota
// pause, the learning loop, ...). Callers therefore call these functions
// directly, never with optional chaining; `?.` is kept for optional UI
// methods and for state that may be absent.
//
// Install order: a module reads only agent-state's services and helpers
// while it installs; it reaches the other modules' functions through ctx
// when it runs. So the order of installation is not significant, and a
// module may call any function listed here.

/**
 * The agent context shared by the modules in src/agent/.
 *
 * @typedef {object} AgentContext
 * @property {object} ui              the host UI (desktop chat, REPL, scheduler run)
 * @property {object} dependencies    what createAgent was given (src/agent.js)
 * @property {object[]} conversation  the chat's message history
 * @property {object|null} operation  the request in flight, or null
 * @property {number} generation      bumped when the conversation is replaced
 * @property {"bridge"|"native"} toolMode
 * @property {number} maxToolRounds
 * @property {object|null} selection  this chat's own { providerId, model }, or null
 * @property {object} featureStates   this chat's feature-module state (src/features/)
 * The rest of the state is listed, with comments, in initialState
 * (src/agent/agent-state.js). Every name in AGENT_CONTRACT is a function on
 * an AgentContext.
 */

// Function names by providing module (src/agent/<module>.js; "agent-state"
// is createAgentContext). createAgent adds unregisterComputerUser itself,
// after this check.
export const AGENT_CONTRACT = Object.freeze({
  "agent-state": ["callApi", "getModels", "publishUsage", "promptSerially", "confirmSerially", "isCurrent", "checkCurrent", "isHeadless", "display", "followUp"],
  directory: ["inWorkspace", "setDirectory", "restoreDirectory", "takeDirectoryNote"],
  recovery: ["persistConversation", "updateConversation", "noteConversationSaved", "reopenSessionId", "releaseCheckpoint", "sessionState",
    "restoreTaskState", "checkpoint", "checkpointAsync", "checkpointTools"],
  "host-posts": ["postMessage"],
  settings: ["refreshExtensions", "refreshSubagents", "refreshGuidance", "refreshLimits", "newConfigWarnings", "settingsChanged", "updateConfigValue", "updateEndpoint", "endpointNeedsKey",
    "editAgents", "setToolMode", "selectModel", "useProvider", "useChatModel", "currentModel", "syncSettings", "selectedProvider"],
  "tool-groups": ["rootToolset", "getActiveToolGroups", "setToolGroups", "activateToolGroups", "requestTools", "loadToolsHandler", "autoActivateToolGroups"],
  "tool-dispatch": ["checkTurn", "dispatchTool", "runToolCalls", "dispatchBatch", "recordToolOutcome", "detectRepetition", "withRepeatNote",
    "queueObservationImage", "trackVerification"],
  "learning-hook": ["requestFinished", "recordToolCall", "learningCallModel", "learningEvent"],
  "context-budget": ["readRequestTunables", "contextEndpoints", "applyContextBudget", "refreshContextBudget"],
  "request-builder": ["buildTurnRequest", "rootRequestContext", "compactRootHistory", "applyCompaction", "summarizeForCompaction"],
  "turn-loop": ["apiOptions", "runRounds", "answerInvalidNativeCalls", "requestReply", "retryAfterProtocolError"],
  "root-frame": ["createRootTurn", "runTurn", "refreshTurnContext", "needsVerificationFollowUp", "applyPendingUpdate", "toolRoundLimitError",
    "reportFinalReply", "clarifyLocalAccess"],
  "context-report": ["recordContextRequest", "recordPromptTokens", "noteCompaction", "contextReport", "contextCommand"],
  subagents: ["runSubagent", "createChildTurn"],
  "quota-pause": ["pauseForQuota", "cancelPendingResume", "pauseNotice"],
  modes: ["stopForegroundUpdates", "currentMode", "confirmTools", "setApprovalMode", "admitInMode", "proposePlan", "modeDefinitions", "publishMeta", "modeNote"],
  "ask-user": ["askUser"],
  continuation: ["continuableTaskId", "noteTaskOutcome", "closeOpenTask", "restoreOpenTask", "publishContinuation"],
  "command-handlers": ["sessionCommand", "schedulerRunnerText", "scheduleListText", "scheduleCommand", "usageCommand", "configCommand", "debugCommand", "agentsCommand",
    "settingsCommand", "toolsStatusText", "listModels", "testTools", "authorSkillCommand", "learningSource", "learnCommand", "attachCommand"],
  request: ["refuseWhenBusy", "startRequest"],
  "side-question": ["btwCommand", "cancelSideQuestion"],
  commands: ["submit"],
  lifecycle: ["quit", "settleBackground", "newConversation", "cancel", "start"],
});

export const REQUIRED_CTX_FUNCTIONS = Object.freeze(Object.values(AGENT_CONTRACT).flat());

// The contract's functions this context lacks, in contract order.
export function missingContextFunctions(ctx) {
  return REQUIRED_CTX_FUNCTIONS.filter((name) => typeof ctx?.[name] !== "function");
}

// Throws, naming every missing function, unless ctx is complete.
export function assertAgentContract(ctx) {
  const missing = missingContextFunctions(ctx);
  if (missing.length) {
    throw new Error(`The Wingman agent is incomplete: ctx is missing ${missing.join(", ")}. ` +
      "Install the module that provides each (src/agent/agent-contract.js).");
  }
  return ctx;
}
