// The engine's model-round loop.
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
//   checkpointTools(), taskEvidence     recovery and effects (a subagent's own record, kept with the root's);
//                                       checkpointTools resolves whether the save worked
// The user's turn is the root frame (src/agent/root-frame.js). A subagent is
// a child frame running this same loop inside a delegate_task call
// (src/agent/subagents.js), so every rule here applies to both. Requests are
// built by src/agent/request-builder.js, their budget by
// src/agent/context-budget.js.
import { CONFIG_PATH } from "../constants.js";
import { PROTOCOL_ERROR_PREFIX } from "../context.js";
import { prepareToolCalls, BridgeProtocolError, toolResultMessage, storableAssistantMessage } from "../protocol.js";
import { yieldToEventLoop } from "./tool-dispatch.js";
import { adoptStatedLimit } from "./context-budget.js";

const MAX_PROTOCOL_RETRIES = 3;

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
  const { ui, callApi, runtimeSessions, telemetry, usage, publishUsage, isCurrent } = ctx;
  const checkTurn = (turn) => ctx.checkTurn(turn);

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

  // ---------------------------------------------------------- the loop --

  // The frame's own work (building requests, model replies) counts against
  // the request's deadline (src/agent/request.js); while its tool calls run,
  // they count instead (src/agent/tool-dispatch.js).
  async function runRounds(turn) {
    const deadline = turn.current.deadline;
    let release = deadline?.work();
    const work = {
      pause() { release?.(); release = null; },
      resume() { release ??= deadline?.work(); },
    };
    try { return await runFrameRounds(turn, work); } finally { work.pause(); }
  }

  async function runFrameRounds(turn, work) {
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
        // frame's policy asks for a wrap-up instead of more tool calls. A
        // child frame shares its parent's deadline, so its first reply can
        // already be the last one.
        if ((round > 0 || turn.depth > 0) &&!turn.lastRoundOptions && (round === turn.maxRounds() || current.deadline?.expired)) {
          turn.finalRound = round === turn.maxRounds() ? "rounds" : "deadline";
          if (turn.finalRound === "deadline") sink.activity(`The request used its ${current.deadline.minutes}-minute time budget (REQUEST_DEADLINE_MS); asking for a wrap-up.`, "warning");
          turn.lastRoundOptions = policy.onLastRound?.(turn, turn.finalRound) ?? {};
        }
        let request = await ctx.buildTurnRequest(turn);
        const requestedAt = Date.now();
        try {
          reply = await requestReply(turn, request.messages, request.providerTools, view, thinking);
        } catch (error) {
          // A provider that refuses Wingman's system or developer message
          // gets the instructions as user text: built again, sent once more.
          if (!ctx.adoptUserInstructions(turn, error, request.messages, turn.apiOverrides?.selection ?? ctx.selection)) throw error;
          checkTurn(turn);
          request = await ctx.buildTurnRequest(turn);
          reply = await requestReply(turn, request.messages, request.providerTools, view, thinking);
        }
        recordReplyUsage(turn, reply, request.textChars);
        turn.onReply?.(reply);

        checkTurn(turn);
        if (policy.interrupt?.(turn, round, "reply")) {
          view.discard();
          continue;
        }
        const tools = prepareToolCalls(reply, turn.mode, turn.toolset.definitions, { collectInvalid: turn.mode === "native" });
        // A frame may fix the arguments its calls run with (a subagent's
        // one-off run_shell) before anything judges or records them.
        policy.prepareCalls?.(turn, tools);
        telemetry.replyReceived({ round, durationMs: Date.now() - requestedAt, chars: reply.text.length, toolCalls: tools.length, usage: reply.usage });
        if (tools.length && (round === turn.maxRounds() || turn.finalRound) && !policy.acceptsLastCalls?.(tools, turn, reply)) {
          throw turn.finalRound === "deadline" ? budgetError(turn) : policy.roundLimitError(turn);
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
        // A frame may take some calls itself (a subagent's submit_report,
        // the root's mark_done with its final reply).
        const handled = policy.onCalls?.(turn, tools, round, reply);
        if (handled?.done) return handled.value;
        if (handled?.continue) continue;
        turn.ranTools = true;
        // The prose that came with these calls: an approval quotes it as the
        // model's own reason, apart from what the call will do (tool-dispatch.js).
        turn.roundText = typeof reply.text === "string" ? reply.text : "";
        if (thinking.started) {
          sink.activity("Reasoning trace received (/thinking shows reasoning)", "detail");
        }
        work.pause();
        try { await ctx.runToolCalls(turn, tools); } finally { work.resume(); }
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
    ctx.recordPromptTokens(turn, recorded);
    publishUsage();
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
    if (turn.finalRound === "deadline") throw budgetError(turn);
    if (round >= turn.maxRounds()) throw turn.policy.roundLimitError(turn);
    if (turn.protocolRetries > MAX_PROTOCOL_RETRIES) {
      throw new Error(`${problem}\nStopped after ${MAX_PROTOCOL_RETRIES} consecutive malformed tool calls. Send another message to continue.`);
    }
    turn.sink.activity(`Malformed tool call, asking for a correction (${turn.protocolRetries}/${MAX_PROTOCOL_RETRIES}): ${problem}`, "warning");
  }

  // The wrap-up after the time budget still asked for tools. A frame may
  // name its own error (policy.deadlineError: a subagent's ends it stopped).
  function budgetError(turn) {
    return turn.policy.deadlineError?.(turn) ?? deadlineError(turn.current);
  }

  function deadlineError(current) {
    return new Error(`Stopped: the request used its ${current.deadline?.minutes ?? ""}-minute time budget (REQUEST_DEADLINE_MS in ${CONFIG_PATH}) ` +
      "and the model still asked for tools instead of wrapping up. Nothing more ran. Send a message to continue this task.");
  }

  // Streams one model reply into the frame's response and reasoning views.
  // Deltas that arrive after the request was replaced or cancelled are ignored.
  function requestReply(turn, messages, providerTools, view, thinking) {
    const { current, signal, sink } = turn;
    let receivedText = false;
    // What the status line says while the reply is heard from.
    let phase = "Waiting for response";
    let warned = false;
    const accept = (state) => {
      if (!isCurrent(current) || signal.aborted) return false;
      if (!receivedText) {
        sink.setState(state, true);
        phase = state;
        receivedText = true;
      }
      return true;
    };
    // A provider that sends nothing: the live status line says so, and says
    // what it said before once the provider is heard from again (#777).
    const silent = (silence) => {
      if (!isCurrent(current) || signal.aborted) return;
      if (!silence) { sink.setState(phase, true); return; }
      const text = `No response from ${silence.provider} for ${silence.seconds} s`;
      sink.setState(text, true);
      if (!warned) sink.activity(text, "warning");
      warned = true;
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
      onSilence: silent,
      onReasoning: (delta) => {
        if (accept("Thinking")) thinking.write(delta);
      },
    }).then((reply) => {
      // Balanced requests name the provider that answered.
      if (reply?.provider && isCurrent(current)) sink.activity(`Answered by ${reply.provider}`);
      return reply;
    }, (error) => { throw adoptStatedLimit(error); });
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
        "Nothing executed. Resend corrected host requests: one wingman: NAME({JSON}) " +
        "line per operation, using only listed operations, with no other text.",
    });
    turn.sink.activity(`Bridge protocol error, retrying (${turn.protocolRetries}/${MAX_PROTOCOL_RETRIES}): ${err.message}`, "warning");
    return true;
  }

  return { apiOptions, runRounds };
}
