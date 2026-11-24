// One user turn: the model-round loop, request building and compaction,
// protocol-error recovery, task updates applied mid-turn, and the final
// reply's warnings. Tool calls in each reply go to tool-dispatch.js.
import { randomUUID } from "node:crypto";
import { CONFIG_PATH } from "../constants.js";
import { readTunables } from "../config.js";
import { compactHistory, measureRequest, renderTranscript, SUMMARY_INSTRUCTIONS, PROTOCOL_ERROR_PREFIX, CLIENT_NOTE_PREFIX } from "../context.js";
import { buildRequestMessages, prepareToolCalls, looksLikeDetachedToolRefusal, BridgeProtocolError, toolResultMessage, mergeConsecutiveUserMessages, stripStoredReasoning } from "../protocol.js";
import { createResponseView, createThinkingView } from "../ui-helpers.js";
import { memoryIndexText } from "../memory.js";
import { featureContextCategories } from "../features/index.js";
import { createTaskEvidence, taskOutcome, isVerifiable } from "../task-evidence.js";
import { runDelegateTask } from "../delegate.js";
import { describeAttachments, attachmentRecord, imagePartsFor } from "../attachments.js";
import { yieldToEventLoop } from "./tool-dispatch.js";
import { featureTurnNotes } from "../features/index.js";

const MAX_PROTOCOL_RETRIES = 3;

export function installTurnLoop(ctx) {
  const { ui, callApi, runtimeSessions, activeSkills, telemetry, usage, publishUsage, checkCurrent, isCurrent } = ctx;

  // delegate_task: a read-only helper with its own context. Its tool calls
  // show in Activity; only its report enters the conversation.
  async function runDelegate(args, context) {
    const tunables = ctx.operation?.tunables ?? readTunables().tunables;
    const label = String(args.task ?? "").replace(/\s+/g, " ").slice(0, 80);
    ui.activity(`Helper started: ${label}`);
    // Each helper gets its own budget, capped by the parent's remaining rounds.
    const result = await runDelegateTask(args, { ...context, maxRounds: ctx.operation?.helperRounds }, {
      callApi, mode: ctx.toolMode, tunables, registry: ctx.combinedToolRegistry, definitions: ctx.combinedToolDefinitions, runtimeSession: runtimeSessions,
      onActivity: (text) => ui.activity(`Helper (${label.slice(0, 40)}): ${text}`),
      onUsage: (reported) => { if (usage.record(reported, { prices: tunables.prices, model: ctx.currentModel() })) publishUsage(); },
    });
    ui.activity(`Helper finished: ${label}${result.error ? ` (${result.error})` : ` after ${result.rounds} rounds, ${result.tool_calls} tool calls`}`);
    return result;
  }

  function readRequestTunables() {
    const { tunables, warnings } = readTunables();
    if (tunables.contextTokens) tunables.maxContextChars = usage.contextChars(tunables.contextTokens);
    for (const warning of warnings) {
      ui.activity(`Configuration warning: ${warning}`);
      ui.message("SYSTEM", warning);
    }
    const notice = ctx.refreshLimits();
    if (notice) ui.message("SYSTEM", `Ignoring invalid MAX_TOOL_ROUNDS: ${notice}`);
    return tunables;
  }

  function apiOptions(current, tunables) {
    const active = () => isCurrent(current) && !current.controller.signal.aborted;
    return {
      mode: ctx.toolMode,
      tuning: tunables,
      timeoutMs: tunables.requestTimeoutMs,
      retries: tunables.requestRetries,
      runtimeSession: runtimeSessions,
      // A balanced request keeps its model rounds on one provider.
      affinity: current,
      onUsage: (usage) => { if (active()) ui.activity(`Usage: ${JSON.stringify(usage)}`); },
      onRetry: ({ attempt, maxRetries, delay, reason }) => {
        if (active()) ui.activity(attempt ? `Retry ${attempt}/${maxRetries} in ${delay}ms: ${reason}` : `Waiting ${Math.ceil(delay / 1000)}s: ${reason}`);
      },
      // Routing notes from the balancer (a slow provider, a second one asked).
      onNotice: (text) => { if (active()) ui.activity(text); },
    };
  }

  async function runTurn(text, current, attachments = [], linkedTaskId = null) {
    // Only an explicit host-validated link carries obligations across turns.
    // New tasks retain conversation history, but never inherit prior effects.
    if (!linkedTaskId) {
      ctx.activeTaskEvidence = createTaskEvidence(randomUUID(), null, text);
      ctx.taskBatch = null;
      ctx.taskWorkspace = { taskId: ctx.activeTaskEvidence.taskId, plan: [], methods: [] };
      ctx.plan = [];
      activeSkills.clear();
      ui.setPlan?.(ctx.plan);
    }
    if (linkedTaskId && !ctx.taskWorkspace) ctx.taskWorkspace = { taskId: linkedTaskId, plan: [], methods: [] };
    if (!linkedTaskId) ctx.latestTaskUpdate = null;
    const turn = {
      current,
      history: ctx.conversation,
      mode: ctx.toolMode,
      signal: current.controller.signal,
      tunables: readRequestTunables(),
      repeat: null,
      pendingImages: [],
      currentImages: imagePartsFor(attachments),
      taskEvidence: ctx.activeTaskEvidence,
      failureStop: "",
      protocolRetries: 0,
      ranTools: false,
      clarifiedAccess: false,
      verificationFollowUp: false,
      observedSinceMutation: false,
      // For the learning loop (src/agent/learning-hook.js): what was asked
      // and which tools ran, kept in memory for this request only.
      userText: text,
      toolLog: [],
      historyStart: ctx.conversation.length,
    };
    current.tunables = turn.tunables;
    current.turn = turn;

    if (ui.viewMode === "splash") {
      ui.enterConversation();
    }

    turn.history.push({ role: "user", content: text + describeAttachments(attachments), sent_at: new Date().toISOString(),
      ...(attachments.length ? { attachments: attachments.map(attachmentRecord) } : {}) });
    ui.message("YOU", attachments.length ? `${text}\n\n${attachments.map((attachment) => `📎 ${attachment.name}`).join("\n")}` : text);
    ui.follow();
    // A received correction restored from a checkpoint is user direction, not
    // a saved model proposal. Apply it only on an explicitly linked turn.
    if (linkedTaskId && ctx.latestTaskUpdate?.taskId === linkedTaskId && ctx.latestTaskUpdate.status === 'received') {
      current.pendingUpdate = { ...ctx.latestTaskUpdate };
      applyPendingUpdate(current, turn);
    }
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
  // (load_tools), so buildTurnRequest takes them from ctx.requestTools().
  async function refreshTurnContext(turn) {
    await ctx.refreshExtensions(turn.current);
    checkCurrent(turn.current);
    ctx.refreshGuidance();
  }

  async function runRounds(turn) {
    const { current } = turn;
    for (let round = 0; round <= ctx.maxToolRounds; round++) {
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
        if (usage.record(reply.usage, { prices: turn.tunables.prices, requestChars: textChars, model: ctx.currentModel() })) publishUsage();
        turn.pendingImages = [];

        checkCurrent(current);
        if (applyPendingUpdate(current, turn)) {
          view.discard();
          if (round === ctx.maxToolRounds) throw new Error('Task update applied, but the tool-round budget is exhausted. Continue with /continue before further action.');
          continue;
        }
        const tools = prepareToolCalls(reply, turn.mode, ctx.combinedToolDefinitions, { collectInvalid: turn.mode === "native" });
        telemetry.replyReceived({ round, durationMs: Date.now() - requestedAt, chars: reply.text.length, toolCalls: tools.length, usage: reply.usage });
        if (tools.length && round === ctx.maxToolRounds) throw toolRoundLimitError();
        current.helperRounds = ctx.maxToolRounds - round;
        if (tools.length) await yieldToEventLoop();
        checkCurrent(current);
        if (applyPendingUpdate(current, turn)) {
          view.discard();
          continue;
        }
        view.finish(reply.text, tools.length > 0);
        turn.history.push(reply.message);
        committed = true;
        if (tools.some((tool) => tool.invalid)) {
          answerInvalidNativeCalls(turn, tools, round);
          continue;
        }
        turn.protocolRetries = 0;

        if (!tools.length) {
          if (clarifyLocalAccess(turn, reply, round)) continue;
          if (needsVerificationFollowUp(turn, round)) {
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
        await ctx.runToolCalls(turn, tools);
        if (applyPendingUpdate(current, turn) && round === ctx.maxToolRounds) {
          throw new Error('Task update applied, but the tool-round budget is exhausted. Continue with /continue before further action.');
        }
        if (turn.failureStop) throw new Error(turn.failureStop);
        checkCurrent(current);
      } catch (err) {
        if (err instanceof BridgeProtocolError && turn.mode === "bridge" && isCurrent(current) && !committed && reply) {
          if (retryAfterProtocolError(turn, err, reply, round)) continue;
          err = round >= ctx.maxToolRounds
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

  // One read-only follow-up round when every unresolved action was submitted
  // and at least one of them can actually be verified by a host check (a file
  // write with a revision, or a Cua action with expect). Shell commands,
  // memory_save, notify and custom tools have no verification path.
  function needsVerificationFollowUp(turn, round) {
    if (turn.verificationFollowUp || turn.observedSinceMutation || round >= ctx.maxToolRounds - 1) return false;
    const unresolved = turn.taskEvidence.unresolved();
    return unresolved.length > 0 && unresolved.every((action) => action.state === 'submitted') && unresolved.some(isVerifiable);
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
    if (round >= ctx.maxToolRounds) throw toolRoundLimitError();
    if (turn.protocolRetries > MAX_PROTOCOL_RETRIES) {
      throw new Error(`${problem}\nStopped after ${MAX_PROTOCOL_RETRIES} consecutive malformed tool calls. Send another message to continue.`);
    }
    ui.activity(`Malformed tool call, asking for a correction (${turn.protocolRetries}/${MAX_PROTOCOL_RETRIES}): ${problem}`);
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
    ui.message('YOU', update.text);
    ui.message('SYSTEM', `Task ${update.taskId} update applied. Already-dispatched effects cannot be undone; pending proposals require a fresh model response.`);
    return true;
  }

  function toolRoundLimitError() {
    return new Error(
      `Stopped after ${ctx.maxToolRounds} tool rounds (MAX_TOOL_ROUNDS in ${CONFIG_PATH}). ` +
      "Send another message to continue.",
    );
  }

  // Compacts history to the request budget and builds the outgoing messages,
  // measuring each request once. Images count as a fixed allowance, never as
  // their base64 length. A pending screenshot is added only when it fits;
  // history is never compacted to make room for one.
  async function buildTurnRequest(turn) {
    const { current, history, mode, tunables } = turn;
    const categories = { "Tool approval": tunables.confirmTools ? "required" : "autonomous (no host confirmation)",
      ...(ctx.resumeNotice ? { "Resumed history": ctx.resumeNotice } : {}),
      ...(ctx.latestTaskUpdate?.taskId === ctx.activeTaskEvidence?.taskId && ctx.latestTaskUpdate.status === 'applied'
        ? { 'Task correction (continuation note)': `An update was applied. Current correction: ${ctx.latestTaskUpdate.text.slice(0, 500)}${ctx.latestTaskUpdate.text.length > 500 ? ' [note abbreviated; consult saved task history before acting]' : ''}. Do not replay earlier proposed actions.` }
        : {}) };
    categories.Memory = "Saved memories about the user (read one with memory_search):\n" + memoryIndexText();
    if (!turn.notes) turn.notes = featureTurnNotes(ctx.featureStates);
    Object.assign(categories, turn.notes);
    Object.assign(categories, featureContextCategories());
    const turnState = { now: new Date(), plan: ctx.plan, activeSkills: [...activeSkills], currentImages: turn.currentImages,
      toolGroups: ctx.getActiveToolGroups() };
    const buildMessages = (items) => {
      // Correction metadata is host-owned. A compacted summary may omit or
      // paraphrase it; reserve the exact text in the budget and reattach only
      // when its user message is no longer in the request history.
      const correction = ctx.latestTaskUpdate?.taskId === ctx.activeTaskEvidence?.taskId && ctx.latestTaskUpdate.status === 'applied'
        ? ctx.latestTaskUpdate.text : null;
      const protectedItems = correction && !items.some(item => item.role === 'user' && item.content === correction)
        ? [...items, { role: 'user', content: correction }] : items;
      return buildRequestMessages(protectedItems, mode, ctx.guidanceText, ctx.guidanceEnabled, ctx.userSkills, ctx.combinedToolDefinitions, categories, tunables.promptCaching, turnState);
    };
    // Loaded tool groups can change between rounds, so this is per request.
    const providerTools = ctx.requestTools().provider;
    const measuredTools = mode === "native" ? providerTools : null;
    let messages = buildMessages(history);
    let measured = measureRequest(messages, measuredTools);
    if (measured.chars > tunables.maxContextChars) {
      const summarize = tunables.compaction === "model" ? (dropped) => summarizeForCompaction(turn, dropped) : null;
      const compaction = await compactHistory(history, buildMessages, measuredTools, tunables.maxContextChars, tunables.keepRecentMessages, summarize);
      checkCurrent(current);
      if (compaction) applyCompaction(history, compaction);
      messages = buildMessages(history);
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
        ui.activity("Screenshot omitted because the complete request exceeded MAX_CONTEXT_CHARS; text results remain available.");
      }
    }
    // Images cost tokens unrelated to their characters, so only text-only
    // requests calibrate the characters-per-token ratio.
    return { messages, providerTools, textChars: images ? null : measured.chars };
  }

  function applyCompaction(history, compaction) {
    history.splice(0, history.length, ...compaction.history);
    if (compaction.summaryError) ui.activity(`Model summary failed; used the deterministic record instead: ${compaction.summaryError.message}`);
    if (compaction.shortened) ui.activity(`Shortened ${compaction.shortened} earlier tool results in the current task to fit MAX_CONTEXT_CHARS.`);
    if (compaction.dropCount) ui.activity(`Context compacted (${compaction.mode} summary): ${compaction.dropCount} messages; ${compaction.charsBefore} -> ${compaction.charsAfter} characters`);
    telemetry.compacted({ kind: compaction.mode, dropped: compaction.dropCount, chars_before: compaction.charsBefore, chars_after: compaction.charsAfter });
  }

  // Asks the model to summarize turns that are about to be dropped. No tools
  // are offered and nothing is shown in the conversation.
  async function summarizeForCompaction(turn, dropped) {
    ui.setState("Summarizing earlier conversation", true);
    const reply = await callApi([{ role: "user", content: SUMMARY_INSTRUCTIONS + renderTranscript(dropped) }], () => {}, turn.signal,
      { ...apiOptions(turn.current, turn.tunables), mode: "bridge", tools: [] });
    checkCurrent(turn.current);
    if (usage.record(reply.usage, { prices: turn.tunables.prices, model: ctx.currentModel() })) publishUsage();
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
    }).then((reply) => {
      // Balanced requests name the provider that answered.
      if (reply?.provider && isCurrent(current)) ui.activity(`Answered by ${reply.provider}`);
      return reply;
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
    if (turn.mode !== "bridge" || turn.clarifiedAccess || turn.ranTools || round >= ctx.maxToolRounds) return false;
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
    if (turn.protocolRetries > MAX_PROTOCOL_RETRIES || round >= ctx.maxToolRounds) return false;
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

  Object.assign(ctx, { readRequestTunables, apiOptions, runDelegate, runTurn, refreshTurnContext, runRounds, needsVerificationFollowUp, answerInvalidNativeCalls, applyPendingUpdate, toolRoundLimitError, buildTurnRequest, applyCompaction, summarizeForCompaction, requestReply, reportFinalReply, clarifyLocalAccess, retryAfterProtocolError });
}
