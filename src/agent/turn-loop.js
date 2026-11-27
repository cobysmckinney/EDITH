// The engine's model-round loop, and the conversation's own turn.
//
// runRounds(frame) drives one run of the model: build the request (compact
// when needed), stream the reply, parse its tool calls, recover from protocol
// errors, and hand the calls to tool-dispatch.js. It knows nothing about
// whose run it is. A frame (the `turn` object) brings:
//   history, mode, signal, tunables     the run's own conversation and limits
//   toolset                             definitions, registry, loaded groups
//   sink                                where its steps and status are shown
//   views                               how streamed text and reasoning show
//   requestContext() / compact()        how its requests are built and fit
//   storage                             the limits of a saved history (root only)
//   policy                              what happens at the run's decision points
//   checkpointTools(), taskEvidence     recovery and effects (shared with the root);
//                                       checkpointTools resolves whether the save worked
// The user's turn is the root frame (createRootTurn below). A subagent is a
// child frame running this same loop inside a delegate_task call
// (src/agent/subagents.js), so every rule here applies to both.
import { randomUUID } from "node:crypto";
import { CONFIG_PATH, MAX_SESSION_BYTES, MAX_SESSION_MESSAGES } from "../constants.js";
import { readTunables } from "../config.js";
import { compactHistory, exceedsStorage, shortenEarlierResults, workingSetBoundary, WORKING_RESULT_CHARS, measureRequest, summaryPrompt, SUMMARY_MAX_TOKENS, PROTOCOL_ERROR_PREFIX, CLIENT_NOTE_PREFIX } from "../context.js";
import { resolveContextBudget, describeContextBudget, UNKNOWN_WINDOW_TOKENS } from "../context-window.js";
import { requestPlan } from "../load-balancer.js";
import { readProviders, configuredWindow, endpointProvider, providerWindow, setProviderWindow } from "../providers.js";
import { providerLabel } from "../request-failure.js";
import { buildRequestMessages, prepareToolCalls, looksLikeDetachedToolRefusal, BridgeProtocolError, toolResultMessage, mergeConsecutiveUserMessages, stripStoredReasoning, storableAssistantMessage } from "../protocol.js";
import { createResponseView, createThinkingView } from "../ui-helpers.js";
import { memorySnapshot, memoryChangesText } from "../memory.js";
import { featureContextCategories } from "../features/index.js";
import { createTaskEvidence, taskOutcome, isVerifiable, openActions, describeActions } from "../task-evidence.js";
import { describeAttachments, attachmentRecord, imagePartsFor } from "../attachments.js";
import { yieldToEventLoop, toolLocation, summarizeToolResult } from "./tool-dispatch.js";
import { cappedTuning } from "./output-cap.js";
import { featureTurnNotes, featureRequiredGroups, restoreFeatureSessionFields } from "../features/index.js";
import { LEARN_NOTE_TITLE, learnStandards } from "../learning/from-source.js";

const MAX_PROTOCOL_RETRIES = 3;

// The final reply's note on what is still open, naming each action by tool
// and target (never its arguments).
export function openActionsNotice(outcome, open) {
  const pick = (states) => open.filter((action) => states.includes(action.state));
  if (outcome === "Unknown") {
    return `Effect unknown: ${describeActions(pick(["outcome_unknown"]))}. Look at it before trying again; EDITH will not repeat it automatically.`;
  }
  if (outcome === "Blocked") {
    return `Failed or did not run: ${describeActions(pick(["failed", "not_executed"]))}. Later steps that succeeded do not make up for it.`;
  }
  return `Not checked yet: ${describeActions(open)}. Read the result back before relying on it.`;
}

// What a saved session may hold (src/sessions.js). The root frame compacts
// before its history gets there (frame.storage).
const SESSION_LIMITS = Object.freeze({ maxBytes: MAX_SESSION_BYTES, maxMessages: MAX_SESSION_MESSAGES });
// The models whose unknown window the chat already pointed out (see
// offerWindowSetting), shared by every chat of the process.
const offeredWindows = new Set();

// Per-run state every frame starts with.
export function frameState() {
  return {
    repeat: null,
    pendingImages: [],
    failureStop: "",
    protocolRetries: 0,
    ranTools: false,
    clarifiedAccess: false,
    verificationFollowUp: false,
    observedSinceMutation: false,
  };
}

export function installTurnLoop(ctx) {
  const { ui, callApi, runtimeSessions, activeSkills, telemetry, usage, publishUsage, isCurrent } = ctx;
  const checkTurn = (turn) => ctx.checkTurn(turn);

  function readRequestTunables() {
    const { tunables, warnings } = readTunables();
    applyContextBudget(tunables);
    // Every problem in the config (MAX_TOOL_ROUNDS's too) is in warnings,
    // shown once when it appears rather than on every request.
    ctx.refreshLimits();
    for (const warning of ctx.newConfigWarnings(warnings)) {
      ui.activity(`Configuration warning: ${warning}`, "warning");
      ui.message("SYSTEM", warning);
    }
    return tunables;
  }

  // ------------------------------------------------------ context budget --

  // The endpoints this chat's next request may use (balanced routes, its own
  // provider, or the process-wide endpoint) and their runtime kind.
  //   selection: whose model (a subagent's own { providerId, model }); by
  //   default the chat's. state: the saved providers, for their windows.
  function contextEndpoints(selection = ctx.selection) {
    let plan = null;
    try { plan = requestPlan(process.env, readProviders, selection); } catch { /* the budget falls back to its default */ }
    const kind = plan?.endpoint?.kind ?? (process.env.MODEL_RUNTIME || "api");
    const endpoints = plan?.routes?.length ? plan.routes : plan?.endpoint ? [plan.endpoint]
      : [{ apiUrl: process.env.API_URL, apiKey: process.env.API_KEY, model: plan?.model ?? process.env.MODEL }];
    return { kind, endpoints, state: plan?.state ?? null };
  }

  // Sets the request budget (maxContextChars) from the model's context window
  // as currently known (src/context-window.js): the one saved for the
  // provider's model, else CONTEXT_TOKENS, else detected or assumed.
  function applyContextBudget(tunables, plan = null) {
    const target = plan ?? (ctx.contextWindows ? contextEndpoints() : { kind: process.env.MODEL_RUNTIME || "api", endpoints: [] });
    const budget = resolveContextBudget(tunables, {
      configured: target.state ? configuredWindow(target.state, target.endpoints) : null,
      detected: ctx.contextWindows?.known(target.endpoints) ?? null,
      charsPerToken: usage.charsPerToken,
      runtime: target.kind,
    });
    tunables.maxContextChars = budget.chars;
    tunables.contextBudget = budget;
    return budget;
  }

  // Before a frame's first request: asks the endpoint's model listing for the
  // window (cached; a failed listing is retried later) and notes the budget
  // in Activity (as a detail: the drawer shows it under Context) whenever it
  // changes. A subagent on its own model passes its selection: its budget
  // is that model's, not the chat's.
  async function refreshContextBudget(turn, selection = ctx.selection) {
    const { tunables } = turn;
    const plan = ctx.contextWindows ? contextEndpoints(selection) : null;
    if (plan?.kind === "api" && !tunables.contextTokens && !tunables.maxContextCharsExplicit && !configuredWindow(plan.state, plan.endpoints)) {
      await ctx.contextWindows.refresh(plan.endpoints, turn.signal);
      ctx.checkCurrent(turn.current);
    }
    const budget = plan ? applyContextBudget(tunables, plan) : tunables.contextBudget ?? applyContextBudget(tunables);
    const modelName = turn.modelName ?? ctx.currentModel();
    const note = describeContextBudget(budget, modelName);
    if (turn.depth) turn.sink.activity(note, "detail");
    else if (note !== ctx.contextBudgetNote) {
      ctx.contextBudgetNote = note;
      ui.activity(note, "detail");
    }
    if (budget.source === "unknown" && plan?.kind === "api") offerWindowSetting(plan, turn.depth > 0);
  }

  // An unknown window is assumed small. Once per model and endpoint (per
  // process), the chat says so and how to set the real one.
  function offerWindowSetting(plan, forSubagent) {
    const [endpoint] = plan.endpoints;
    if (plan.endpoints.length !== 1 || !endpoint?.model) return;
    const key = `${endpoint.apiUrl ?? ""}\n${endpoint.model}`;
    if (offeredWindows.has(key)) return;
    offeredWindows.add(key);
    const where = providerLabel({ name: endpointProvider(plan.state, endpoint)?.name ?? endpoint.name, apiUrl: endpoint.apiUrl });
    ui.message("SYSTEM", `${endpoint.model} on ${where} does not report its context window, so EDITH assumes ${UNKNOWN_WINDOW_TOKENS.toLocaleString("en-US")} tokens ` +
      "and compacts earlier conversation sooner. If the model takes more, set its window " +
      (forSubagent ? "in Settings → Models (edit the provider and choose the model)." : "with /context window <tokens> (for example /context window 131072), or in Settings → Models."));
  }

  // A request the server refused as too long, stating its limit: the limit
  // is saved for that provider's model and used from the next request on.
  // Nothing is resent, so the request's single retry budget is untouched.
  function adoptStatedLimit(error) {
    const endpoint = error?.endpoint;
    if (error?.failureKind !== "context_overflow" || !error.statedLimit || !endpoint?.model) return error;
    try {
      const provider = endpointProvider(readProviders(), endpoint);
      if (!provider || (provider.kind ?? "api") !== "api" || providerWindow(provider, endpoint.model) === error.statedLimit) return error;
      setProviderWindow(provider.id, endpoint.model, error.statedLimit);
    } catch { return error; }
    error.message = `The server reports a ${error.statedLimit.toLocaleString("en-US")}-token limit for ${endpoint.model}; EDITH now uses it. Send the message again.`;
    return error;
  }

  // sink: where retry and routing notes go (a subagent's own sink, or the UI).
  function apiOptions(current, tunables, sink = ui) {
    const active = () => isCurrent(current) && !current.controller.signal.aborted;
    return {
      mode: ctx.toolMode,
      tuning: tunables,
      timeoutMs: tunables.requestTimeoutMs,
      retries: tunables.requestRetries,
      runtimeSession: runtimeSessions,
      // A balanced request keeps its model rounds on one provider.
      affinity: current,
      onUsage: (usage) => { if (active()) sink.activity(`Usage: ${JSON.stringify(usage)}`, "detail"); },
      onRetry: ({ attempt, maxRetries, delay, reason }) => {
        if (active()) sink.activity(attempt ? `Retry ${attempt}/${maxRetries} in ${delay}ms: ${reason}` : `Waiting ${Math.ceil(delay / 1000)}s: ${reason}`, "warning");
      },
      // Routing notes from the balancer (a slow provider, a second one asked).
      onNotice: (text) => { if (active()) sink.activity(text); },
    };
  }

  // ------------------------------------------------------------ root frame --

  // The conversation's sink: the chat UI itself.
  function rootSink(signal) {
    return {
      activity: (text, level) => ui.activity(text, level),
      setState: (text, busy) => ui.setState(text, busy),
      message: (role, text) => ui.message(role, text),
      toolStarted: (tool) => ui.toolStarted?.(tool),
      toolProgress: (tool, text) => ui.toolProgress?.(tool, text),
      toolFinished(tool, result) {
        if (ui.toolFinished) return ui.toolFinished(tool, result);
        if (signal.aborted) return undefined;
        const location = toolLocation(tool.args);
        return ui.message("TOOL", `${tool.name}${location ? `: ${location}` : ""}\n${summarizeToolResult(result, tool)}`);
      },
    };
  }

  // The root frame for a request. Also used on its own by /tools test, which
  // dispatches one call outside a turn (overrides: { tunables }).
  function createRootTurn(current, overrides = {}) {
    const tunables = overrides.tunables ?? current.tunables;
    const mode = ctx.toolMode;
    const signal = current.controller.signal;
    const turn = {
      ...frameState(),
      current,
      depth: 0,
      agent: null,
      history: ctx.conversation,
      mode,
      signal,
      tunables,
      toolset: ctx.rootToolset(),
      sink: rootSink(signal),
      taskEvidence: ctx.activeTaskEvidence,
      maxRounds: () => ctx.maxToolRounds,
      checkpointTools: (history, tools, resultStart, nextIndex) => ctx.checkpointTools(turn.tunables, history, tools, resultStart, nextIndex, mode),
      views: { response: () => createResponseView(ui, mode === "bridge"), thinking: () => createThinkingView(ui) },
      requestContext: () => rootRequestContext(turn),
      compact: (buildMessages, measuredTools) => compactRootHistory(turn, buildMessages, measuredTools),
      // The conversation is what sessions and recovery checkpoints save.
      storage: SESSION_LIMITS,
      policy: rootPolicy,
      // Plan mode refuses changes before anyone is asked (src/agent/modes.js).
      admit: (tool) => ctx.admitInMode?.(tool, turn) ?? null,
    };
    return turn;
  }

  async function runTurn(text, current, attachments = [], linkedTaskId = null) {
    // Only an explicit host-validated link carries obligations across turns.
    // New tasks retain conversation history, but never inherit prior effects.
    if (!linkedTaskId) {
      ctx.activeTaskEvidence = createTaskEvidence(randomUUID(), null, text);
      restoreFeatureSessionFields(ctx.featureStates, {}, ctx.activeTaskEvidence.taskId);
      ctx.taskWorkspace = { taskId: ctx.activeTaskEvidence.taskId, plan: [], methods: [] };
      ctx.plan = [];
      activeSkills.clear();
      ui.setPlan?.(ctx.plan);
    }
    if (linkedTaskId && !ctx.taskWorkspace) ctx.taskWorkspace = { taskId: linkedTaskId, plan: [], methods: [] };
    if (!linkedTaskId) ctx.latestTaskUpdate = null;
    // Until the request ends (src/agent/continuation.js) the task counts as
    // unfinished, so a checkpoint taken meanwhile reopens it that way after
    // EDITH exits mid-task.
    ctx.openTask = { taskId: ctx.activeTaskEvidence.taskId, outcome: "Needs attention" };
    current.tunables = readRequestTunables();
    const turn = Object.assign(createRootTurn(current), {
      currentImages: imagePartsFor(attachments),
      // For the learning loop (src/agent/learning-hook.js): what was asked
      // and which tools ran, kept in memory for this request only. Subagent
      // calls are recorded here too: they are part of what the task did.
      userText: text,
      toolLog: [],
      selectedSkills: new Set(),
    });
    current.turn = turn;

    if (ui.viewMode === "splash") {
      ui.enterConversation();
    }

    turn.history.push({ role: "user", content: text + describeAttachments(attachments), sent_at: new Date().toISOString(),
      ...(attachments.length ? { attachments: attachments.map(attachmentRecord) } : {}) });
    // Where "earlier turns" end for this request: the task's first message,
    // so a continued (or automatically resumed) task keeps its own results
    // whole and only older tasks' results are shortened.
    turn.userMessage = turn.history.at(-1);
    if (!linkedTaskId || !turn.history.includes(ctx.taskStartMessage)) ctx.taskStartMessage = turn.history.at(-1);
    turn.startMessage = ctx.taskStartMessage;
    ui.message("YOU", attachments.length ? `${text}\n\n${attachments.map((attachment) => `📎 ${attachment.name}`).join("\n")}` : text);
    ui.follow();
    // A received correction restored from a checkpoint is user direction, not
    // a saved model proposal. Apply it only on an explicitly linked turn.
    if (linkedTaskId && ctx.latestTaskUpdate?.taskId === linkedTaskId && ctx.latestTaskUpdate.status === 'received') {
      current.pendingUpdate = { ...ctx.latestTaskUpdate };
      applyPendingUpdate(current, turn);
    }
    // Tool groups a feature needs for this chat (a bot's chat: the bots tools)
    // or for this message (a website task: the browser's tools).
    turn.toolset.activateGroups(featureRequiredGroups(ctx.featureStates, { userText: text }));
    try {
      await refreshTurnContext(turn);
      await runRounds(turn);
    } finally {
      // Earlier turns never send reasoning again (see mapHistoryMessage), so
      // history, sessions and recovery files need not keep it.
      if (isCurrent(current)) stripStoredReasoning(ctx.conversation);
    }
  }

  // Extensions and guidance do not change within a turn; they are read once
  // per turn rather than once per model round. Provider tool definitions can
  // (load_tools), so buildTurnRequest asks the toolset on every request.
  async function refreshTurnContext(turn) {
    await ctx.refreshExtensions(turn.current);
    ctx.checkCurrent(turn.current);
    ctx.refreshGuidance();
    await refreshContextBudget(turn);
  }

  // The conversation's decision points: task updates, the bridge access
  // clarification, the verification follow-up and the final reply's warnings.
  const rootPolicy = {
    // A task update arrived: the reply is discarded and the round repeats
    // with the update in history.
    interrupt(turn, round, stage) {
      if (!applyPendingUpdate(turn.current, turn)) return false;
      if (stage === "reply" && round === ctx.maxToolRounds) throw updateBudgetError();
      return true;
    },
    afterTools(turn, round) {
      if (applyPendingUpdate(turn.current, turn) && round === ctx.maxToolRounds) throw updateBudgetError();
    },
    onFinal(turn, reply, round) {
      if (clarifyLocalAccess(turn, reply, round)) return { continue: true };
      if (needsVerificationFollowUp(turn, round)) {
        turn.verificationFollowUp = true;
        turn.history.push({ role: 'user', content: `${CLIENT_NOTE_PREFIX}\nHost evidence has an unverified submitted action. You have one bounded follow-up within this request's remaining tool rounds. Use read-only operations to check an exact target and expected result where possible; do not submit, repeat, or modify anything. If verification is unavailable, report the gap honestly.` });
        return { continue: true };
      }
      reportFinalReply(turn, reply);
      return { done: true };
    },
    // The last allowed reply (the round limit, or the time budget used up):
    // ask for a wrap-up instead of more tool calls, so the work so far
    // reaches the user instead of a bare limit error.
    onLastRound(turn, reason = "rounds") {
      const limit = reason === "deadline" ? "This request has used its time budget (REQUEST_DEADLINE_MS)."
        : "This is the last reply allowed for this request (MAX_TOOL_ROUNDS).";
      turn.history.push({ role: "user", content: `${CLIENT_NOTE_PREFIX}
${limit} Do not request any tools. Tell the user what was done and found, and what remains; a plain message from them continues this task.` });
      return turn.mode === "native" ? { toolChoice: "none" } : {};
    },
    roundLimitError: () => toolRoundLimitError(),
  };

  // ---------------------------------------------------------- the loop --

  async function runRounds(turn) {
    const { current, policy, sink } = turn;
    for (let round = 0; round <= turn.maxRounds(); round++) {
      checkTurn(turn);
      const view = turn.views.response();
      const thinking = turn.views.thinking();
      let committed = false;
      let reply;

      try {
        sink.setState("Waiting for response", true);
        // The last reply: the round limit, or the request's time budget used
        // up (checked between rounds, so no step is cut off). Either way the
        // frame's policy asks for a wrap-up instead of more tool calls.
        if (round > 0 && !turn.lastRoundOptions && (round === turn.maxRounds() || current.deadline?.expired)) {
          turn.finalRound = round === turn.maxRounds() ? "rounds" : "deadline";
          if (turn.finalRound === "deadline") sink.activity(`The request used its ${current.deadline.minutes}-minute time budget (REQUEST_DEADLINE_MS); asking for a wrap-up.`, "warning");
          turn.lastRoundOptions = policy.onLastRound?.(turn, turn.finalRound) ?? {};
        }
        const { messages, providerTools, textChars } = await buildTurnRequest(turn);
        const requestedAt = Date.now();
        reply = await requestReply(turn, messages, providerTools, view, thinking);
        recordReplyUsage(turn, reply, textChars);
        turn.onReply?.(reply);

        checkTurn(turn);
        if (policy.interrupt?.(turn, round, "reply")) {
          view.discard();
          continue;
        }
        const tools = prepareToolCalls(reply, turn.mode, turn.toolset.definitions, { collectInvalid: turn.mode === "native" });
        telemetry.replyReceived({ round, durationMs: Date.now() - requestedAt, chars: reply.text.length, toolCalls: tools.length, usage: reply.usage });
        if (tools.length && (round === turn.maxRounds() || turn.finalRound) && !policy.acceptsLastCalls?.(tools)) {
          throw turn.finalRound === "deadline" ? deadlineError(current) : policy.roundLimitError(turn);
        }
        if (tools.length) await yieldToEventLoop();
        checkTurn(turn);
        if (policy.interrupt?.(turn, round, "calls")) {
          view.discard();
          continue;
        }
        view.finish(reply.text, tools.length > 0);
        turn.history.push(storableAssistantMessage(reply.message));
        committed = true;
        if (tools.some((tool) => tool.invalid)) {
          answerInvalidNativeCalls(turn, tools, round);
          continue;
        }
        turn.protocolRetries = 0;
        // The images sent with this request have now been answered. A reply
        // that was discarded or sent back for correction above leaves them
        // pending, so the repeated round still carries them.
        turn.pendingImages = [];

        if (!tools.length) {
          const next = await policy.onFinal(turn, reply, round);
          if (next?.continue) continue;
          return next?.value;
        }
        // A frame may take some calls itself (a subagent's submit_report).
        const handled = policy.onCalls?.(turn, tools, round);
        if (handled?.done) return handled.value;
        if (handled?.continue) continue;
        turn.ranTools = true;
        if (thinking.started) {
          sink.activity("Reasoning trace received (/thinking shows reasoning)", "detail");
        }
        await ctx.runToolCalls(turn, tools);
        policy.afterTools?.(turn, round);
        if (turn.failureStop) throw new Error(turn.failureStop);
        checkTurn(turn);
      } catch (caught) {
        let err = caught;
        if (err instanceof BridgeProtocolError && turn.mode === "bridge" && isCurrent(current) && !committed && reply) {
          if (retryAfterProtocolError(turn, err, reply, round)) continue;
          err = round >= turn.maxRounds()
            ? policy.roundLimitError(turn)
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
    return undefined;
  }

  function recordReplyUsage(turn, reply, textChars) {
    // A subagent on its own model must not calibrate the chat model's
    // characters-per-token ratio.
    const model = turn.modelName ?? ctx.currentModel();
    const recorded = usage.record(reply.usage, { prices: turn.tunables.prices, requestChars: turn.modelName ? null : textChars, model });
    if (!recorded) return;
    ctx.recordPromptTokens?.(turn, recorded);
    publishUsage();
  }

  // One read-only follow-up round when every unresolved action was submitted
  // and at least one of them can actually be verified by a host check (a file
  // write with a revision, or a Cua action with expect). Shell commands,
  // memory_save, notify and custom tools have no verification path.
  function needsVerificationFollowUp(turn, round) {
    if (turn.verificationFollowUp || turn.observedSinceMutation || turn.finalRound || round >= ctx.maxToolRounds - 1) return false;
    const open = openActions(turn.taskEvidence);
    return open.length > 0 && open.every((action) => action.state === 'submitted') && open.some(isVerifiable);
  }

  // Native calls with malformed JSON or schema violations: the reply is kept
  // and each call is answered with an error result (none run), so the model
  // can correct them within the protocol retry budget.
  function answerInvalidNativeCalls(turn, tools, round) {
    for (const tool of tools) {
      turn.history.push(toolResultMessage(tool, {
        error: tool.invalid ? `${tool.invalid} Resend a corrected call.` : "Not executed: another call in this reply was malformed. Resend it if still needed.",
        not_executed: true,
      }, turn.mode));
    }
    turn.protocolRetries++;
    const problem = tools.find((tool) => tool.invalid).invalid;
    if (turn.finalRound === "deadline") throw deadlineError(turn.current);
    if (round >= turn.maxRounds()) throw turn.policy.roundLimitError(turn);
    if (turn.protocolRetries > MAX_PROTOCOL_RETRIES) {
      throw new Error(`${problem}\nStopped after ${MAX_PROTOCOL_RETRIES} consecutive malformed tool calls. Send another message to continue.`);
    }
    turn.sink.activity(`Malformed tool call, asking for a correction (${turn.protocolRetries}/${MAX_PROTOCOL_RETRIES}): ${problem}`, "warning");
  }

  function applyPendingUpdate(current, turn) {
    if (!current.pendingUpdate || !isCurrent(current) || current.controller.signal.aborted) return false;
    const update = current.pendingUpdate;
    const prior = ctx.latestTaskUpdate;
    current.pendingUpdate = null;
    ctx.latestTaskUpdate = { taskId: update.taskId, text: update.text, status: 'applied' };
    turn.history.push({ role: 'user', content: update.text, sent_at: new Date().toISOString() });
    if (!ctx.checkpoint(turn.tunables)) {
      turn.history.pop();
      ctx.latestTaskUpdate = prior;
      current.pendingUpdate = update;
      throw new Error('Task update application was not saved. No revised proposal was requested; restore recovery storage before continuing.');
    }
    update.status = 'applied';
    current.lastUpdate = update;
    // The follow-up joins the conversation as the user's message; the rest is
    // diagnostic detail.
    ctx.followUp('applied', update.text);
    ui.message('YOU', update.text);
    ui.activity(`Follow-up applied to task ${update.taskId}. Effects already dispatched are not undone; pending proposals need a fresh reply.`);
    return true;
  }

  function updateBudgetError() {
    return new Error('Task update applied, but the tool-round budget is exhausted. Send a message to continue this task.');
  }

  // The wrap-up after the time budget still asked for tools.
  function deadlineError(current) {
    return new Error(`Stopped: the request used its ${current.deadline?.minutes ?? ""}-minute time budget (REQUEST_DEADLINE_MS in ${CONFIG_PATH}) ` +
      "and the model still asked for tools instead of wrapping up. Nothing more ran. Send a message to continue this task.");
  }

  function toolRoundLimitError() {
    return new Error(
      `Stopped after ${ctx.maxToolRounds} tool rounds (MAX_TOOL_ROUNDS in ${CONFIG_PATH}). ` +
      "Send another message to continue.",
    );
  }

  // ------------------------------------------------------------ requests --

  // The memory index for this conversation's request prefix, taken once and
  // kept until the prefix changes anyway: a new or resumed conversation (a
  // different history array) or a compaction (applyCompaction clears it).
  // Memories saved meanwhile are listed at the end of the request instead.
  function conversationMemory() {
    if (ctx.memorySnapshot?.conversation !== ctx.conversation) {
      ctx.memorySnapshot = { conversation: ctx.conversation, ...memorySnapshot() };
    }
    return { index: ctx.memorySnapshot.text, changes: memoryChangesText(ctx.memorySnapshot) };
  }

  // Notes that change from turn to turn go to the end of the request with the
  // turn context, so they never alter the long, cacheable prefix.
  function volatileNotes(turn) {
    if (!turn.notes) {
      turn.notes = featureTurnNotes(ctx.featureStates, { userText: turn.userText ?? "", skills: ctx.userSkills });
      // Said once, in the first turn after the user changed the chat's folder.
      const folderNote = ctx.takeDirectoryNote();
      if (folderNote) turn.notes["Working folder changed"] = folderNote;
    }
    const notes = { ...turn.notes };
    // A /learn task (and a /continue of it) carries its standards here, where
    // compaction of a long run cannot drop them.
    const learningSource = ctx.learningSource?.();
    if (learningSource) notes[LEARN_NOTE_TITLE] = learnStandards(learningSource);
    if (ctx.latestTaskUpdate?.taskId === ctx.activeTaskEvidence?.taskId && ctx.latestTaskUpdate.status === 'applied') {
      notes['Task correction (continuation note)'] = `An update was applied. Current correction: ${ctx.latestTaskUpdate.text.slice(0, 500)}${ctx.latestTaskUpdate.text.length > 500 ? ' [note abbreviated; consult saved task history before acting]' : ''}. Do not replay earlier proposed actions.`;
    }
    return Object.entries(notes).filter(([, text]) => text && String(text).trim()).map(([name, text]) => `\n${name.toUpperCase()}\n${text}`);
  }

  // The conversation's request inputs: the client context categories, the
  // turn state, and a builder that protects an applied task correction.
  function rootRequestContext(turn) {
    const { mode, tunables } = turn;
    const confirm = ctx.confirmTools?.(tunables) ?? tunables.confirmTools;
    const memory = conversationMemory();
    const categories = { "Tool approval": confirm ? "required" : "autonomous (no host confirmation)",
      "Approval mode": ctx.modeNote?.(tunables) ?? "",
      ...(ctx.resumeNotice ? { "Resumed history": ctx.resumeNotice } : {}) };
    categories.Memory = "Saved memories about the user (read one with memory_search):\n" + memory.index;
    Object.assign(categories, featureContextCategories());
    const notes = volatileNotes(turn);
    if (memory.changes) notes.push(`\n${memory.changes}`);
    const turnState = { now: new Date(), plan: ctx.plan, taskNotes: ctx.taskNotes, activeSkills: [...activeSkills], currentImages: turn.currentImages,
      toolGroups: turn.toolset.activeGroups(), notes,
      onSelectedSkills: (names) => { for (const name of names) turn.selectedSkills?.add(name); } };
    const build = (items) => {
      // Correction metadata is host-owned. A compacted summary may omit or
      // paraphrase it; reserve the exact text in the budget and reattach only
      // when its user message is no longer in the request history.
      const correction = ctx.latestTaskUpdate?.taskId === ctx.activeTaskEvidence?.taskId && ctx.latestTaskUpdate.status === 'applied'
        ? ctx.latestTaskUpdate.text : null;
      const protectedItems = correction && !items.some(item => item.role === 'user' && item.content === correction)
        ? [...items, { role: 'user', content: correction }] : items;
      // Earlier tasks' tool results go shortened (OLD_RESULT_CHARS), and so
      // do this task's results outside its working set. OLD_RESULT_CHARS=0
      // (send earlier results in full) turns both off.
      const taskStart = protectedItems.indexOf(turn.startMessage);
      const earlier = shortenEarlierResults(protectedItems, taskStart, tunables.oldResultChars);
      const lean = tunables.oldResultChars
        ? shortenEarlierResults(earlier, workingSetBoundary(earlier, taskStart), Math.max(tunables.oldResultChars, WORKING_RESULT_CHARS))
        : earlier;
      return buildRequestMessages(lean, mode, ctx.guidanceText, ctx.guidanceEnabled, ctx.userSkills, turn.toolset.definitions, categories, tunables.promptCaching, turnState);
    };
    return { build };
  }

  async function compactRootHistory(turn, buildMessages, measuredTools) {
    const { history, tunables } = turn;
    const summarize = tunables.compaction === "model" ? (dropped) => summarizeForCompaction(turn, dropped) : null;
    let compaction;
    try {
      compaction = await compactHistory(history, buildMessages, measuredTools, tunables.maxContextChars, tunables.keepRecentMessages, summarize, turn.storage);
    } catch (error) {
      throw explainBudget(error, tunables.contextBudget);
    }
    checkTurn(turn);
    if (compaction) applyCompaction(history, compaction);
  }

  // A budget that comes from an assumed or detected window says so, since
  // MAX_CONTEXT_CHARS alone would point at the wrong setting.
  function explainBudget(error, budget) {
    if (error?.name === "AbortError" || !budget?.tokens || budget.source === "CONTEXT_TOKENS" || budget.source === "model") return error;
    error.message += `\n${describeContextBudget(budget, ctx.currentModel())}` +
      (budget.source === "unknown" ? "" : " Set the model's window with /context window <tokens> if it is larger.");
    return error;
  }

  // Compacts history to the request budget and builds the outgoing messages,
  // measuring each request once. Images count as a fixed allowance, never as
  // their base64 length. A pending screenshot is added only when it fits;
  // history is never compacted to make room for one.
  async function buildTurnRequest(turn) {
    const { history, mode, tunables } = turn;
    const { build } = turn.requestContext();
    // Loaded tool groups can change between rounds, so this is per request.
    const providerTools = turn.toolset.requestTools().provider;
    const measuredTools = mode === "native" ? providerTools : null;
    let messages = build(history);
    let measured = measureRequest(messages, measuredTools);
    // A frame whose history is saved (turn.storage) also compacts before the
    // saved conversation reaches its own limits.
    if (measured.chars > tunables.maxContextChars || (turn.storage && exceedsStorage(history, turn.storage))) {
      await turn.compact(build, measuredTools);
      messages = build(history);
      measured = measureRequest(messages, measuredTools);
    }
    let images = measured.images;
    if (turn.pendingImages.length) {
      const extra = measureRequest(turn.pendingImages).chars;
      if (measured.chars + extra <= tunables.maxContextChars) {
        // In bridge mode a screenshot joins the final user message instead of
        // following it, keeping roles alternating.
        const withImages = [...messages, ...turn.pendingImages];
        messages = mode === "bridge" ? mergeConsecutiveUserMessages(withImages) : withImages;
        images += turn.pendingImages.length;
      } else {
        turn.sink.activity("Screenshot omitted because the complete request exceeded MAX_CONTEXT_CHARS; text results remain available.", "warning");
      }
    }
    ctx.recordContextRequest?.(turn, build, measuredTools, measured.chars);
    // Images cost tokens unrelated to their characters, so only text-only
    // requests calibrate the characters-per-token ratio.
    return { messages, providerTools, textChars: images ? null : measured.chars };
  }

  function applyCompaction(history, compaction) {
    history.splice(0, history.length, ...compaction.history);
    // The prefix changed anyway: take a fresh memory index with it.
    ctx.memorySnapshot = null;
    if (compaction.dropCount) ctx.noteCompaction?.();
    if (compaction.forStorage) ui.activity("The saved conversation was nearing its size limit, so earlier turns were compacted to keep it saving.");
    if (compaction.summaryError) ui.activity(`Model summary failed; used the deterministic record instead: ${compaction.summaryError.message}`, "warning");
    if (compaction.shortened) ui.activity(`Shortened ${compaction.shortened} earlier tool results in the current task to fit MAX_CONTEXT_CHARS.`);
    if (compaction.dropCount) ui.activity(`Context compacted (${compaction.mode} summary): ${compaction.dropCount} messages; ${compaction.charsBefore} -> ${compaction.charsAfter} characters`);
    telemetry.compacted({ kind: compaction.mode, dropped: compaction.dropCount, chars_before: compaction.charsBefore, chars_after: compaction.charsAfter });
  }

  // Asks the model to summarize turns that are about to be dropped. No tools
  // are offered and nothing is shown in the conversation. The summary's
  // length is bounded where the endpoint accepts a bound (not on the Codex
  // and Claude Code sign-in runtimes, which would refuse the request).
  async function summarizeForCompaction(turn, dropped) {
    ui.setState("Summarizing earlier conversation", true);
    const { tunables } = turn;
    const options = apiOptions(turn.current, tunables);
    const reply = await callApi([{ role: "user", content: summaryPrompt(dropped, tunables.maxContextChars) }], () => {}, turn.signal,
      { ...options, tuning: cappedTuning(options.tuning, SUMMARY_MAX_TOKENS, ctx.selection), mode: "bridge", tools: [] });
    ctx.checkCurrent(turn.current);
    if (usage.record(reply.usage, { prices: turn.tunables.prices, model: ctx.currentModel() })) publishUsage();
    ui.setState("Waiting for response", true);
    return reply.text;
  }

  // Streams one model reply into the frame's response and reasoning views.
  // Deltas that arrive after the request was replaced or cancelled are ignored.
  function requestReply(turn, messages, providerTools, view, thinking) {
    const { current, signal, sink } = turn;
    let receivedText = false;
    const accept = (state) => {
      if (!isCurrent(current) || signal.aborted) return false;
      if (!receivedText) {
        sink.setState(state, true);
        receivedText = true;
      }
      return true;
    };
    return callApi(messages, (delta) => {
      if (accept("Streaming")) view.write(delta);
    }, signal, {
      ...apiOptions(current, turn.tunables, sink),
      // A subagent keeps its rounds on one provider of its own, and may run
      // on its own model (src/agent/subagents.js).
      ...(turn.affinity ? { affinity: turn.affinity } : {}),
      ...(turn.apiOverrides ?? {}),
      ...(turn.lastRoundOptions ?? {}),
      mode: turn.mode,
      tools: providerTools,
      onReasoning: (delta) => {
        if (accept("Thinking")) thinking.write(delta);
      },
    }).then((reply) => {
      // Balanced requests name the provider that answered.
      if (reply?.provider && isCurrent(current)) sink.activity(`Answered by ${reply.provider}`);
      return reply;
    }, (error) => { throw adoptStatedLimit(error); });
  }

  // Warnings for a final (tool-free) reply: unverified changes, and signs that
  // a gateway is hiding native tool declarations from the model.
  // Changes that ran but that nothing can check (a shell command, a saved
  // memory) leave no warning: the task is Finished, not Verified.
  function reportFinalReply(turn, reply) {
    const open = openActions(turn.taskEvidence);
    if (open.length) {
      turn.current.needsVerification = true;
      const outcome = turn.current.evidenceOutcome = taskOutcome(turn.taskEvidence);
      ui.message("SYSTEM", openActionsNotice(outcome, open));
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
  // before any operation has run. Once per run, EDITH explains that it
  // performs the operations itself and lets the model answer again.
  function clarifyLocalAccess(turn, reply, round) {
    if (turn.mode !== "bridge" || turn.clarifiedAccess || turn.ranTools || turn.finalRound || round >= turn.maxRounds()) return false;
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
    turn.sink.activity("The model said it has no local access; EDITH explained that it runs host operations and asked again.", "warning");
    return true;
  }

  // Feeds a malformed bridge request back to the model for correction.
  // Returns false once the retry budget or the tool-round limit is used up.
  function retryAfterProtocolError(turn, err, reply, round) {
    turn.protocolRetries++;
    if (turn.protocolRetries > MAX_PROTOCOL_RETRIES || round >= turn.maxRounds()) return false;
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
    turn.sink.activity(`Bridge protocol error, retrying (${turn.protocolRetries}/${MAX_PROTOCOL_RETRIES}): ${err.message}`, "warning");
    return true;
  }

  Object.assign(ctx, { readRequestTunables, contextEndpoints, applyContextBudget, refreshContextBudget, apiOptions, createRootTurn, runTurn, refreshTurnContext, runRounds, needsVerificationFollowUp, answerInvalidNativeCalls, applyPendingUpdate, toolRoundLimitError, buildTurnRequest, applyCompaction, summarizeForCompaction, requestReply, reportFinalReply, clarifyLocalAccess, retryAfterProtocolError });
}
