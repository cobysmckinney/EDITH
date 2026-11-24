// Public entry for the EDITH agent. createAgent wires the agent modules in
// src/agent/ around one shared context object (src/agent/context.js):
//   recovery.js         session snapshots and crash-recovery checkpoints
//   batch-tools.js      batch_* tools and edit_file batch links
//   settings.js         extensions, AGENTS.md guidance, model/tool-mode changes
//   tool-dispatch.js    approval, dispatch and outcome recording for tool calls
//   turn-loop.js        model rounds, request building, compaction, task updates
//   command-handlers.js the longer slash-command handlers
//   request.js          one request's lifecycle (deadline, errors, checkpoint)
//   commands.js         the slash-command table and submit()
//   lifecycle.js        start, cancel, new conversation, quit
// Command names, help and picker text live in command-catalog.js.
import { setCuaAuthorizationPrompt } from "./computer/cua.js";
import { onIncidentSaved } from "./incidents.js";
import { setDebugStateProvider } from "./debug.js";
import { interactiveSetup } from "./agent/setup.js";
import { createAgentContext } from "./agent/context.js";
import { installRecovery } from "./agent/recovery.js";
import { installBatchTools, pathHasSymlink } from "./agent/batch-tools.js";
import { installSettings, normalizeMaxToolRounds } from "./agent/settings.js";
import { installToolDispatch, toolLocation, groupToolBatches, summarizeToolResult } from "./agent/tool-dispatch.js";
import { installTurnLoop } from "./agent/turn-loop.js";
import { installCommandHandlers } from "./agent/command-handlers.js";
import { installRequests } from "./agent/request.js";
import { installCommands } from "./agent/commands.js";
import { installLifecycle } from "./agent/lifecycle.js";

export { interactiveSetup, pathHasSymlink, normalizeMaxToolRounds, toolLocation, groupToolBatches, summarizeToolResult };

// Cua asks for authorization through the same serial approval prompt.
function connectCuaAuthorization(ctx) {
  const { ui, confirmSerially } = ctx;
  setCuaAuthorizationPrompt(async (summary, signal) => {
    if (typeof ui.confirmTool !== "function") return false;
    const answer = await confirmSerially({ name: "Cua authorization", args: { summary } }, { signal, allowAlways: false });
    return answer === true || answer === "always";
  });
}

// Headless agents run in their own process (scheduled jobs), so every
// agent owns its process's debug state.
function connectDiagnostics(ctx) {
  const { ui, dependencies, telemetry } = ctx;
  setDebugStateProvider(() => telemetry.snapshot({
    headless: Boolean(dependencies.headless),
    busy: ctx.operation !== null, tool_mode: ctx.toolMode, messages: ctx.conversation.length,
    skills: ctx.userSkills.length, custom_tools: ctx.userTools.filter((tool) => !tool.error).length,
    custom_tool_errors: ctx.userTools.filter((tool) => tool.error).length,
  }));
  // Saved quietly: a line in Activity, never a dialog or conversation message.
  onIncidentSaved((path) => ui.activity(`Debug pack saved automatically: ${path}`));
}

export function createAgent(ui, dependencies = {}) {
  const ctx = createAgentContext(ui, dependencies);
  installRecovery(ctx);
  installBatchTools(ctx);
  installSettings(ctx);
  installToolDispatch(ctx);
  installTurnLoop(ctx);
  installCommandHandlers(ctx);
  installRequests(ctx);
  installCommands(ctx);
  installLifecycle(ctx);
  connectCuaAuthorization(ctx);
  connectDiagnostics(ctx);

  ui.onSubmit = ctx.submit;
  ui.onCancel = ctx.cancel;
  ui.onExit = ctx.quit;

  return {
    submit: ctx.submit,
    cancel: ctx.cancel,
    quit: ctx.quit,
    newConversation: ctx.newConversation,
    get conversation() { return ctx.conversation; },
    get toolMode() { return ctx.toolMode; },
    useProvider: ctx.useProvider,
    get busy() { return ctx.operation !== null; },
    sessionSnapshot() { return ctx.sessionState(); },
    usageSnapshot() { return { turn: ctx.usage.turn, session: ctx.usage.session }; },
    start: ctx.start,
  };
}
