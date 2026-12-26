// The conversation's own frame: the user's turn, run by the engine's loop
// (src/agent/turn-loop.js) like any other frame.
//   createRootTurn(current)   the root frame: the chat's history, toolset,
//                             sink (the chat UI) and policy
//   runTurn(text, current)    one user message, from history to final reply
//   applyPendingUpdate(...)   a follow-up sent while the task runs
// The root policy decides what happens at the loop's decision points: task
// updates, the bridge access clarification, the one verification follow-up,
// the last-round wrap-up, a final reply that marks the work done and the
// final reply's warnings.
import { randomUUID } from "node:crypto";
import { CONFIG_PATH, MAX_SESSION_BYTES, MAX_SESSION_MESSAGES } from "../constants.js";
import { CLIENT_NOTE_PREFIX } from "../context.js";
import { looksLikeDetachedToolRefusal, stripStoredReasoning } from "../protocol.js";
import { createResponseView, createThinkingView } from "../ui-helpers.js";
import { isHostRequestStart } from "../host-requests.js";
import { createTaskEvidence, taskOutcome, isVerifiable, openActions, describeActions } from "../task-evidence.js";
import { attachmentRecord, imagePartsFor } from "../attachments.js";
import { applyFeatureMessage, featureRequiredGroups, restoreFeatureSessionFields } from "../features/index.js";
import { isContinuation } from "../built-in-skills.js";
import { DELEGATE_TOOL_NAME } from "./tool-dispatch.js";
import { frameState } from "./turn-loop.js";
import { startBotBoard } from "./bot-board.js";
import { endsTurnWithDone, withoutDoneCalls } from "./mark-done.js";

// The final reply's note on what is still open, naming each action by tool
// and target (never its arguments).
export function openActionsNotice(outcome, open) {
  const pick = (states) => open.filter((action) => states.includes(action.state));
  if (outcome === "Unknown") {
    return `Effect unknown: ${describeActions(pick(["outcome_unknown"]))}. Look at it before trying again; Orion will not repeat it automatically.`;
  }
  if (outcome === "Blocked") {
    return `Failed or did not run: ${describeActions(pick(["failed", "not_executed"]))}. Later steps that succeeded do not make up for it.`;
  }
  return `Not checked yet: ${describeActions(open)}. Read the result back before relying on it.`;
}

// What a saved session may hold (src/sessions.js). The root frame compacts
// before its history gets there (frame.storage).
const SESSION_LIMITS = Object.freeze({ maxBytes: MAX_SESSION_BYTES, maxMessages: MAX_SESSION_MESSAGES });

export function installRootFrame(ctx) {
  const { ui, activeSkills, isCurrent } = ctx;

  // The conversation's sink: the chat UI itself.
  function rootSink() {
    return {
      activity: (text, level) => ui.activity(text, level),
      setState: (text, busy) => ui.setState(text, busy),
      message: (role, text) => ui.message(role, text),
      toolStarted: (tool) => ui.toolStarted?.(tool),
      toolProgress: (tool, text) => ui.toolProgress?.(tool, text),
      toolFinished: (tool, result) => ui.toolFinished?.(tool, result),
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
      sink: rootSink(),
      taskEvidence: ctx.activeTaskEvidence,
      maxRounds: () => ctx.maxToolRounds,
      // A delegation that did not end with a complete report, for whatever
      // reason, leaves the task at best Partial (src/agent/request.js).
      onToolOutcome(tool, result) {
        if (tool.name === DELEGATE_TOOL_NAME && result?.status !== "complete") current.helpersPartial = true;
      },
      checkpointTools: (history, tools, resultStart, nextIndex) => ctx.checkpointTools(history, tools, resultStart, nextIndex, mode),
      views: { response: () => createResponseView(ui, mode === "bridge"), thinking: () => createThinkingView(ui) },
      requestContext: () => ctx.rootRequestContext(turn),
      compact: (buildMessages, measuredTools) => ctx.compactRootHistory(turn, buildMessages, measuredTools),
      // The conversation is what sessions and recovery checkpoints save.
      storage: SESSION_LIMITS,
      policy: rootPolicy,
    };
    return turn;
  }

  async function runTurn(text, current, { attachments, attachmentText, accepted, board }, linkedTaskId = null) {
    // Only an explicit host-validated link carries obligations across turns.
    // New tasks retain conversation history, but never inherit prior effects.
    if (!linkedTaskId) {
      ctx.activeTaskEvidence = createTaskEvidence(randomUUID(), null, text);
      restoreFeatureSessionFields(ctx.featureStates, {}, ctx.activeTaskEvidence.taskId);
      // An unmistakable continuation ("continue", "next batch") keeps the
      // workflows loaded for the task it continues (#792).
      const carried = isContinuation(text) ? [...activeSkills] : [];
      ctx.taskWorkspace = { taskId: ctx.activeTaskEvidence.taskId, plan: [],
        methods: carried.map((name) => ({ name, input: { name }, receipt: "skill_loaded" })) };
      ctx.plan = [];
      activeSkills.clear();
      for (const name of carried) activeSkills.add(name);
      ui.setPlan?.(ctx.plan);
    }
    applyFeatureMessage(ctx.featureStates, ctx.activeTaskEvidence.taskId, text);
    if (linkedTaskId && !ctx.taskWorkspace) ctx.taskWorkspace = { taskId: linkedTaskId, plan: [], methods: [] };
    if (!linkedTaskId) ctx.latestTaskUpdate = null;
    // Until the request ends (src/agent/continuation.js) the task counts as
    // unfinished, so a checkpoint taken meanwhile reopens it that way after
    // Orion exits mid-task.
    ctx.openTask = { taskId: ctx.activeTaskEvidence.taskId, outcome: "Needs attention" };
    current.tunables = ctx.readRequestTunables();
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

    turn.history.push({ role: "user", content: text + attachmentText, sent_at: new Date().toISOString(),
      ...(attachments.length ? { attachments: attachments.map(attachmentRecord) } : {}) });
    accepted();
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
    // or for this message (a website task: the browser's tools). The message
    // records them: where the catalog is cached, their tools are sent after
    // it (src/protocol.js, deliveries).
    const required = turn.toolset.activateGroups(featureRequiredGroups(ctx.featureStates, { userText: text }));
    if (required.length) turn.userMessage.tool_groups = required;
    try {
      await refreshTurnContext(turn);
      if (board) {
        await startBotBoard(ctx, turn, board);
        // Apply corrections received while guests were working before
        // asking the lead for its first reply.
        applyPendingUpdate(current, turn);
      }
      await ctx.runRounds(turn);
    } finally {
      // Earlier turns never send reasoning again (see mapHistoryMessage), so
      // history, sessions and recovery files need not keep it.
      if (isCurrent(current)) stripStoredReasoning(ctx.conversation);
    }
  }

  // Extensions do not change within a turn. They are read once
  // per turn rather than once per model round. Provider tool definitions can
  // (load_tools), so buildTurnRequest asks the toolset on every request.
  async function refreshTurnContext(turn) {
    await ctx.refreshExtensions(turn.current);
    ctx.checkCurrent(turn.current);
    await ctx.refreshContextBudget(turn);
  }

  // The conversation's decision points: task updates, the bridge access
  // clarification, the verification follow-up and the final reply's warnings.
  const rootPolicy = {
    interrupt: applyRoundUpdate,
    afterTools: applyRoundUpdate,
    // A final reply that also marks the work done (mark_done and nothing
    // else, with text): the call is taken off the stored reply and the round
    // ends the turn like any final reply, so the signal costs no extra round.
    // The last allowed reply may carry it too: a wrap-up that marks the
    // work done is that reply, not a tool call past the limit (#911).
    acceptsLastCalls: (tools, turn, reply) => endsTurnWithDone(tools, reply, turn.mode),
    onCalls(turn, tools, round, reply) {
      if (!endsTurnWithDone(tools, reply, turn.mode)) return null;
      turn.history[turn.history.length - 1] = withoutDoneCalls(turn.history.at(-1), turn.mode);
      ctx.signalDone();
      const next = rootPolicy.onFinal(turn, reply, round);
      return next?.continue ? { continue: true } : { done: true, value: next?.value };
    },
    onFinal(turn, reply, round) {
      if (clarifyLocalAccess(turn, reply, round)) return { continue: true };
      if (needsVerificationFollowUp(turn, round)) {
        turn.verificationFollowUp = true;
        turn.history.push({ role: 'user', content: `${CLIENT_NOTE_PREFIX}\nHost evidence has an unverified submitted action. You have one bounded follow-up within this request's remaining tool rounds. Use read-only operations to check an exact target and expected result where possible; do not submit, repeat, or modify anything. If verification is unavailable, report the gap honestly. This verification phase ends if the user revises the task.` });
        return { continue: true };
      }
      reportFinalReply(turn, reply);
      return { done: true };
    },
    // The last allowed reply (the round limit, or the time budget used up):
    // ask for a wrap-up instead of more tool calls, so the work so far
    // reaches the user instead of a bare limit error.
    onLastRound(turn, reason = "rounds") {
      // The limit, not the model, ended the work: the request ends Partial
      // at best, so a plain message continues the task (src/agent/request.js).
      turn.current.cutShort = reason;
      const limit = reason === "deadline" ? "This request has used its time budget (REQUEST_DEADLINE_MS)."
        : "This is the last reply allowed for this request (MAX_TOOL_ROUNDS).";
      turn.history.push({ role: "user", content: `${CLIENT_NOTE_PREFIX}
${limit} Do not request any tools. Tell the user what was done and found, and what remains; a plain message from them continues this task.` });
      return turn.mode === "native" ? { toolChoice: "none" } : {};
    },
    roundLimitError: () => toolRoundLimitError(),
  };

  // One read-only follow-up round when every unresolved action was submitted
  // and at least one of them can actually be verified by a host check (a file
  // write with a revision). Shell commands,
  // memory_save, notify and custom tools have no verification path.
  function needsVerificationFollowUp(turn, round) {
    if (turn.verificationFollowUp || turn.observedSinceMutation || turn.finalRound || round >= ctx.maxToolRounds - 1) return false;
    const open = openActions(turn.taskEvidence);
    return open.length > 0 && open.every((action) => action.state === 'submitted') && open.some(isVerifiable);
  }

  function applyPendingUpdate(current, turn) {
    if (!current.pendingUpdate || !isCurrent(current) || current.controller.signal.aborted) return false;
    const update = current.pendingUpdate;
    applyFeatureMessage(ctx.featureStates, update.taskId, update.text);
    const prior = ctx.latestTaskUpdate;
    current.pendingUpdate = null;
    ctx.latestTaskUpdate = { taskId: update.taskId, text: update.text, status: 'applied' };
    turn.history.push({ role: 'user', content: update.text, sent_at: new Date().toISOString() });
    if (!ctx.checkpoint()) {
      turn.history.pop();
      ctx.latestTaskUpdate = prior;
      current.pendingUpdate = update;
      throw new Error('Task update application was not saved. No revised proposal was requested; restore recovery storage before continuing.');
    }
    update.status = 'applied';
    current.lastUpdate = update;
    // A saved user revision supersedes the previous answer and its
    // read-only check. Keep the evidence, approvals and remaining budget.
    ctx.dropDoneSignal();
    turn.verificationFollowUp = false;
    if (turn.boardNote) {
      turn.boardNote = () => "The bot board closed when the user updated the request. No new invitations were sent.";
      turn.toolset = ctx.rootToolset();
    }
    // The follow-up joins the conversation as the user's message; the rest is
    // diagnostic detail.
    ctx.followUp('applied', update.text);
    ui.message('YOU', update.text);
    ui.activity(`Follow-up applied to task ${update.taskId}. Effects already dispatched are not undone; pending proposals need a fresh reply.`);
    return true;
  }

  // Save the update before discarding an outdated reply. A follow-up in
  // the wrap-up must not buy a new model request after either limit.
  function applyRoundUpdate(turn, round) {
    if (!applyPendingUpdate(turn.current, turn)) return false;
    if (turn.finalRound === "deadline") {
      throw new Error("Task update applied, but the request used its time budget (REQUEST_DEADLINE_MS). Send a message to continue this task.");
    }
    if (round >= ctx.maxToolRounds) {
      throw new Error("Task update applied, but the tool-round budget is exhausted. Send a message to continue this task.");
    }
    return true;
  }

  function toolRoundLimitError() {
    return new Error(
      `Stopped after ${ctx.maxToolRounds} tool rounds (MAX_TOOL_ROUNDS in ${CONFIG_PATH}). ` +
      "Send another message to continue.",
    );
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
      ui.message("SYSTEM", "This gateway appears to be hiding Orion's API-level tool declarations from the model. Switch to /tools bridge.");
    }
    // "orion:" counts only as a whole request (isHostRequestStart): a reply
    // may open with "Orion:" as prose.
    if (/^(?:edith|tool):/i.test(reply.text.trimStart()) || isHostRequestStart(reply.text.trimStart().split(/\r?\n/, 1)[0])) {
      ui.message("SYSTEM", "The endpoint printed an Orion host request instead of returning a native tool call. Nothing executed in native mode. Use /tools bridge.");
    }
  }

  // A bridge-mode model sometimes declines because it runs in the cloud,
  // before any operation has run. Once per run, Orion explains that it
  // performs the operations itself and lets the model answer again.
  // Subagents use it too (src/agent/subagents.js).
  function clarifyLocalAccess(turn, reply, round) {
    if (turn.mode !== "bridge" || turn.clarifiedAccess || turn.ranTools || turn.finalRound || round >= turn.maxRounds()) return false;
    if (!looksLikeDetachedToolRefusal(reply.text)) return false;
    turn.clarifiedAccess = true;
    turn.history.push({
      role: "user",
      content:
        `${CLIENT_NOTE_PREFIX}\n` +
        "You do not need access to the user's computer. Orion is running on it now and " +
        "performs host operations for you: reply with orion: NAME({JSON}) lines and Orion " +
        "returns each result as an ORION HOST RESULT. Continue the user's request that way. " +
        "If the request needs nothing from the user's computer, answer it directly.",
    });
    turn.sink.activity("The model said it has no local access; Orion explained that it runs host operations and asked again.", "warning");
    return true;
  }

  return { createRootTurn, runTurn, clarifyLocalAccess };
}
