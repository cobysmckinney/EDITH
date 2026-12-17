// Tool dispatch for one model reply: batching (read-only calls together,
// each mutating call alone, delegated subagents side by side), approval,
// recovery checkpoints around dispatch, and recording each outcome (task
// evidence, loop detection, screenshots).
//
// Everything here works on a frame (the `turn` object built by turn-loop.js):
// the conversation's own turn, or a subagent's run inside it. A frame brings
// its history, toolset, signal, UI sink and policy, so a subagent's calls go
// through exactly the same approval, evidence and recovery rules as Wingman's.
import { MAX_PARALLEL_TOOLS, APPROVALS_PATH } from "../constants.js";
import { machinePolicy, toolDisabled } from "../machine-policy.js";
import { isReadOnlyTool, TOOL_DEFINITIONS } from "../tool-definitions.js";
import { boundToolResult, toolResultData, toolOperationKey, toolResultFingerprint, awaitWithSignal, isToolFailure } from "../tool-results.js";
import { toolResultMessage } from "../protocol.js";
import { referenceLargeResult } from "../result-store.js";
import { toolStepSummary } from "../tool-presentation.js";
import { recordDiagnostic } from "../diagnostics.js";
import { modeName, WAITING_FOR_ANSWER, MAX_APPROVAL_LABEL } from "../approval-wording.js";
import { formatToolApproval } from "../ui-helpers.js";
import { PROPOSE_PLAN_DEFINITION } from "./modes.js";
import { loadApprovalRules, decideApproval, addApprovalRuleAsync, alwaysAllowOffer, describeRule, preflightShell, deniedEverywhere, approvalEffect, modelReason } from "../approvals.js";
import { reportIncident } from "../incidents.js";
import { toolStarted } from "../watchdog-state.js";
import { BOOKKEEPING_TOOLS } from "../task-evidence.js";
import { workspaceDirectory } from "../workspace.js";
import { featurePreflight, featureToolLocation, assessFeatureTool, prepareFeatureCall, bindFeatureCall, checkFeatureCall, notifyFeatureEvidence, featureResultImage,
  FEATURE_UNRECORDED_TOOLS, ownToolArgs } from "../features/index.js";
import { imageMessageForFile } from "../agent-tools.js";

export const DELEGATE_TOOL_NAME = "delegate_task";
// Subagents started by one reply that run at the same time.
export const MAX_PARALLEL_AGENTS = 4;

export function toolLocation(args = {}) {
  if (args.path || args.filename) return args.path || args.filename;
  if (typeof args.command === "string") {
    const firstLine = args.command.split(/\r?\n/, 1)[0].trim();
    return firstLine.length > 120 ? `${firstLine.slice(0, 117)}...` : firstLine;
  }
  return "";
}

// Calls that may share a batch: read-only calls and delegated subagents. A subagent
// that can make changes still runs beside the others: the model asked for
// them in one reply as independent work, and every change a subagent makes
// is approved, ordered and recorded inside its own run.
function runsConcurrently(tool, definitions) {
  if (tool.name === DELEGATE_TOOL_NAME) return true;
  return isReadOnlyTool(tool.name, definitions, tool.args);
}

// Groups consecutive concurrent calls into runs of up to MAX_PARALLEL_TOOLS
// (at most MAX_PARALLEL_AGENTS of them subagents) so the dispatch loop can
// await them together; any other call stays in its own single-item batch and
// keeps strict turn order relative to its neighbors.
export function groupToolBatches(tools, definitions) {
  const batches = [];
  let i = 0;
  while (i < tools.length) {
    let j = i + 1;
    if (runsConcurrently(tools[i], definitions)) {
      let agents = tools[i].name === DELEGATE_TOOL_NAME ? 1 : 0;
      while (j < tools.length && j - i < MAX_PARALLEL_TOOLS && runsConcurrently(tools[j], definitions)) {
        if (tools[j].name === DELEGATE_TOOL_NAME && ++agents > MAX_PARALLEL_AGENTS) break;
        j++;
      }
    }
    batches.push(tools.slice(i, j).map((tool, offset) => ({ tool, index: i + offset })));
    i = j;
  }
  return batches;
}

// The activity line for a finished call: its error, or the same one-line
// summary its step row shows (src/tool-presentation.js).
export function summarizeToolResult(result = {}, tool = null) {
  result ??= {};
  if (result.error) return result.error;
  return toolStepSummary(tool, result, isToolFailure(result));
}

export const yieldToEventLoop = () => new Promise((resolve) => setImmediate(resolve));

const riskCategories = (risk) => [...new Set(risk.findings.map((finding) => finding.category))].join("/").slice(0, 80);

// Scheduled runs have nobody to approve a risky command: refuse it with the
// reason and the ways forward, instead of a generic "user denied".
function headlessRiskDenial(risk) {
  return {
    error: `Not executed: this shell command was flagged as risky (${risk.findings.map((finding) => finding.label).join("; ")}) `
      + "and this unattended run has no one to approve it. Do not retry or work around it. Tell the user so they can run it "
      + "in an interactive Wingman session and choose Always allow there, which saves a rule for this exact command in this folder "
      + `to ${APPROVALS_PATH}.`,
    denied: true, risk,
  };
}

// A definition's approval ("always", "never" or none). A tool with several
// operations may compute it from the call's arguments; one that cannot be
// computed is none, so the call follows the approval mode.
function approvalOf(definition, tool) {
  const approval = definition?.approval;
  if (typeof approval !== "function") return approval;
  try { return approval(ownToolArgs(tool.name, tool.args ?? {})); } catch { return undefined; }
}

// A definition may describe its own approval: approvalDetail(args, context)
// returns { approval_text, risk?, effect? } (for example the change record
// behind an id), or nothing to keep the tool's usual approval text. context
// is the call's dispatch context. Resolves { request, detail }.
async function approvalRequest(tool, definition, risk, context) {
  const request = risk ? { ...tool, risk } : tool;
  if (typeof definition?.approvalDetail !== "function") return { request, detail: null };
  try {
    const detail = await definition.approvalDetail(ownToolArgs(tool.name, tool.args ?? {}), context);
    // No detail for this call: the tool's usual approval text.
    if (!detail) return { request, detail: null };
    const findings = [...(risk?.findings ?? []), ...(detail?.risk?.findings ?? [])];
    return { request: { ...request, approval_text: String(detail?.approval_text ?? ""), ...(findings.length ? { risk: { findings } } : {}) }, detail };
  } catch (error) {
    return { request: { ...request, approval_text: `Details unavailable: ${error.message}` }, detail: null, unavailable: true };
  }
}

// What the approval says the call will do (approvalEffect, built by code from
// the arguments and findings) and, apart from it, the model's own reason:
// the prose of the reply that made the call. Neither when the tool cannot be
// described: the approval keeps its usual text.
function plainWords(tool, request, detail, { turn, location }) {
  const effect = approvalEffect(tool, { detail, risk: request.risk, location });
  if (!effect) return {};
  const reason = modelReason(turn.roundText);
  return { effect, ...(reason ? { reason } : {}) };
}

// Tools that ask on every call (alwaysConfirm, e.g. run_shell_elevated)
// cannot run without a person to approve them.
function headlessAlwaysConfirmDenial(tool, elevated) {
  return {
    error: `Not executed: ${tool.name} needs the user's approval for every call${elevated ? " (it runs as Administrator)" : ""}, `
      + "and this unattended run has no one to approve it. Do not retry or work around it. Tell the user so they can run it "
      + "in an interactive Wingman chat.",
    denied: true, not_executed: true,
  };
}

// Subagents run nothing elevated (src/agent/subagents.js). Elevated tools are
// left out of their toolsets; this stops the single call a feature marks as
// running as Administrator (a change_* script in the chat's elevated
// session), which no toolset can leave out. Nobody is asked.
function subagentElevationDenial(tool, agent) {
  return {
    error: `Not executed: this ${tool.name} call would run as Administrator, and a subagent runs nothing elevated. Nothing was changed. `
      + `Do not retry or work around it. Finish with what you have and report this step as a gap: the ${agent.label} subagent cannot do it, `
      + "the main conversation can, with the user's approval.",
    denied: true, not_executed: true, needs_admin: true,
  };
}

// Every other call that would ask (CONFIRM_TOOLS, an "ask" rule, a tool that
// always shows what it will do first): nobody was asked, so nobody denied it.
// jobMode: the approval mode the run's own task set (src/schedule.js), or
// null when the run follows CONFIRM_TOOLS.
function headlessApprovalDenial(tool, source, jobMode = null) {
  const settable = source === "default" || source === "rule";
  const ownMode = source === "default" && jobMode === "ask";
  const why = ownMode ? `this task runs in ${modeName("ask")}` : source === "default" ? "tool approval is on (CONFIRM_TOOLS)"
    : source === "rule" ? `an approval rule in ${APPROVALS_PATH} says to ask first` : "it asks before every call";
  return {
    error: `Not executed: ${tool.name} needs the user's approval (${why}), and this unattended run has no one to approve it. `
      + "Nobody was asked. Do not retry or work around it. Tell the user so they can run it in an interactive Wingman chat"
      + `${ownMode ? `, set this task to ${modeName("auto")} on the Bots page` : ""}`
      + `${settable ? `, or allow it for unattended runs with an allow rule in ${APPROVALS_PATH}` : ""}.`,
    denied: true, not_executed: true,
  };
}

const updateRejection = () => ({ error: 'Not executed: task update received before dispatch; pending proposal rejected.', not_executed: true, blocked_by_update: true });

// A built-in or feature tool keeps itself out of the task record with
// `evidence: false` on its definition (delegate_task, save_skill,
// propose_plan, ask_user; src/features/index.js). propose_plan is named by
// its definition here: once approved the chat leaves plan mode, so it is no
// longer among the chat's definitions by the time it is recorded.
const UNRECORDED_TOOLS = new Set([...FEATURE_UNRECORDED_TOOLS, ...[...TOOL_DEFINITIONS, PROPOSE_PLAN_DEFINITION]
  .filter((definition) => definition.evidence === false).map((definition) => definition.function.name)]);
const recordsEvidence = (tool) => !UNRECORDED_TOOLS.has(tool.name);
// Whether a read-only call looks at something: a read can stand in for the
// read-back of a change, notes and questions cannot. A read-only subagent
// (researcher, verifier) counts as a look.
const observes = (tool) => tool.name === DELEGATE_TOOL_NAME || (recordsEvidence(tool) && !BOOKKEEPING_TOOLS.has(tool.name));
// A thrown value as an error message: a string, an object or an empty Error
// is still a failure.
function thrownMessage(err) {
  const message = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  return message || "The tool failed without an error message.";
}
// Non-consecutive loop detection (detectRepetition).
const CYCLE_WINDOW = 12;
const CYCLE_REPEATS = 5;

// A tool's onOutput(text) callback: forwards chunks to the frame's sink as
// step progress. A display failure never affects the tool.
export function liveOutput(sink, tool) {
  return (text) => {
    if (typeof text !== "string" || !text || typeof sink?.toolProgress !== "function") return;
    try { sink.toolProgress(tool, text); } catch { /* display only */ }
  };
}

export function installToolDispatch(ctx) {
  const managed = ctx.dependencies?.machinePolicy ?? machinePolicy();
  const { telemetry, toolStarts, actionIds, featureClaims, featureRefusals, confirmSerially, checkCurrent, isCurrent } = ctx;
  // Feature dispatch hooks (src/features/index.js) see the agent's feature
  // states and the active task.
  const hookContext = (extra) => ({ taskId: ctx.activeTaskEvidence?.taskId ?? null, ...extra });
  const isHeadless = () => ctx.isHeadless();
  const readOnly = (turn, tool) => isReadOnlyTool(tool.name, turn.toolset.definitions, tool.args);
  function inspectionKey(turn, tool) {
    const definition = turn.toolset.definitions.find(item => item.function?.name === tool.name);
    try { return definition?.inspectionKey?.(ownToolArgs(tool.name, tool.args)); }
    catch { return null; } // Invalid arguments get their usual validation result.
  }
  // Approval-file warnings are shown once, not on every call.
  const shownApprovalWarnings = new Set();
  function warnOnce(sink, warning) {
    if (shownApprovalWarnings.has(warning)) return;
    shownApprovalWarnings.add(warning);
    sink.activity(warning, "warning");
  }

  // A frame is current while its request is, and until its own signal (the
  // request's, or a subagent's linked to it) aborts.
  function checkTurn(turn) {
    checkCurrent(turn.current);
    turn.signal.throwIfAborted();
  }

  async function dispatchTool(tool, turn, onDispatch = () => {}) {
    const { current, tunables, sink, toolset } = turn;
    checkTurn(turn);
    const proposalRevision = current.steeringRevision;
    // A follow-up or a switch to Plan can supersede the proposal at any
    // wait, including the wait for the approval rules file's lock.
    const proposalRefusal = () => {
      checkTurn(turn);
      if (current.steeringRevision !== proposalRevision || current.pendingUpdate) return updateRejection();
      return ctx.admitInMode(tool, turn);
    };
    const context = { signal: turn.signal, requestId: current.id, generation: current.generation,
      authorizedSkillName: ctx.skillAuthoringName, conversationId: ctx.conversationId,
      // What a running /learn task learns from ("" otherwise): save_skill
      // then takes the skills the model names.
      learningSource: ctx.learningSource() ?? "",
      // Where relative paths start: the chat's folder, else the directory
      // Wingman was started from. Custom tools read it instead of process.cwd().
      workspace: workspaceDirectory(),
      // Live output of a long-running tool, for the user's view only: it
      // never reaches the result, history or diagnostics.
      onOutput: liveOutput(sink, tool),
      // The call comes from a subagent's frame, which runs nothing elevated.
      subagent: Boolean(turn.agent),
      // The desktop chat the call is for (src/agent/agent-state.js), or null.
      // A subagent's calls are its parent chat's.
      chatId: ctx.chatId,
      // The chat's approval mode as the call runs (ask, auto or plan): a job
      // created from the chat works in it, never in a freer one (src/schedule.js).
      approvalMode: () => ctx.currentMode(tunables) };
    // A frame's own policy (a subagent's access, budget, desktop claim) is
    // checked before anything else, so a refused call never asks the user.
    const refused = turn.admit?.(tool);
    if (refused) return refused;
    if (toolDisabled(tool.name, managed)) {
      recordDiagnostic("approval", { tool: tool.name, decision: "refused", source: "policy" });
      return { error: "Disabled by your administrator. Nothing ran.", denied: true, not_executed: true };
    }
    const approvalRules = loadApprovalRules();
    for (const warning of approvalRules.warnings) warnOnce(sink, warning);
    const definition = toolset.definitions.find((candidate) => candidate.function?.name === tool.name);
    // PowerShell commands are parsed first: a syntax error never runs, and
    // the parsed commands add precise findings to the text classifier's.
    // A deny rule still wins without a parse.
    const denied = deniedEverywhere(approvalRules.rules, tool);
    // Feature tools (script_run) can have their own preflight: validation,
    // risk findings and details for the approval text.
    // A tool with a current directory of its own (a shell session after
    // Set-Location) says where this call's relative paths start.
    const location = featureToolLocation(ctx.featureStates, tool);
    const preflight = denied ? null : await (featurePreflight(tool, { signal: context.signal }) ?? preflightShell(tool, { signal: context.signal, location }));
    checkTurn(turn);
    if (preflight?.blocked) {
      const errors = preflight.errors ?? [];
      recordDiagnostic(preflight.diagnostic ?? "command_syntax", { tool: tool.name, count: errors.length });
      return { error: preflight.message, not_executed: true,
        ...(errors.length ? { syntax_errors: errors.slice(0, 10).map(({ line, column, message }) => ({ line, column, message })) } : {}) };
    }
    // Feature checks (run_remote: target hosts, read-only hosts, production,
    // fan-out, unattended runs). A refusal never runs anything.
    const assessment = denied ? null : await assessFeatureTool(tool, { headless: isHeadless(), signal: context.signal, featureStates: ctx.featureStates });
    checkTurn(turn);
    if (assessment?.blocked) {
      recordDiagnostic("approval", { tool: tool.name, decision: "refused", source: "policy" });
      return assessment.blocked;
    }
    // The user can switch to Plan while the tool is being checked. Recheck
    // only the mode, since a child's full admission also spends a tool call.
    const modeRefusal = proposalRefusal();
    if (modeRefusal) return modeRefusal;
    // A feature assessment may mark one call as running elevated (change_*
    // through the chat's elevated session): same badge and no Always allow.
    const elevated = definition?.elevated === true || assessment?.elevated === true;
    if (elevated && turn.agent) {
      recordDiagnostic("approval", { tool: tool.name, decision: "refused", source: "subagent" });
      return subagentElevationDenial(tool, turn.agent);
    }
    const approval = approvalOf(definition, tool);
    const { decision, source, risk, policy, folder, overrides } = decideApproval(tool, {
      readOnly: readOnly(turn, tool), confirmTools: ctx.confirmTools(tunables),
      confirmToolsSkip: tunables.confirmToolsSkip, approval, rules: approvalRules.rules,
      parsedFindings: preflight?.findings, toolFindings: assessment?.findings, policy: assessment?.policy,
      alwaysConfirm: definition?.alwaysConfirm === true || managed.requireApproval.includes(tool.name),
      location, learning: Boolean(context.learningSource),
    });
    if (decision !== "allow" || source === "rule") recordDiagnostic("approval", { tool: tool.name, decision, source });
    // Categories only: the command text is a tool argument and never logged.
    if (risk) recordDiagnostic("command_risk", { tool: tool.name, decision, kind: riskCategories(risk), count: risk.findings.length });
    if (decision === "deny") {
      // Said once: a rule earlier in the list would have let this through.
      if (overrides) warnOnce(sink, `A block rule in ${APPROVALS_PATH} stopped ${tool.name} although an earlier rule there matches it: block rules apply wherever they are in the list.`);
      return { error: `Blocked by an approval rule in ${APPROVALS_PATH}; nothing executed. Do not retry; ask the user if this is needed.`, denied: true };
    }
    if (decision === "ask") {
      if (source === "always" && isHeadless()) return headlessAlwaysConfirmDenial(tool, elevated);
      if (risk && isHeadless()) return headlessRiskDenial(risk);
      // A scheduled run's own mode is its task's (src/scheduler.js sets it).
      if (isHeadless()) return headlessApprovalDenial(tool, source, ctx.dependencies?.scheduledJob ? ctx.approvalMode : null);
      if (typeof ctx.ui.confirmTool !== "function") throw new Error("Tool approval UI is unavailable; nothing executed.");
      // The UI receives the risk twice: as tool.risk (folded into the
      // approval text by formatToolApproval) and as options.risk.
      // elevated marks a call that runs as Administrator (badge, [ADMIN]);
      // targets (run_remote) lists the hosts and why the prompt is forced.
      // agent names the subagent asking, so the user knows who wants it.
      // A forced, always-ask or risky remote prompt cannot become an "always allow" rule.
      const targets = assessment?.targets;
      // A detail that never settles (a page that stopped answering) must not
      // keep /stop from ending the request.
      const reviewRequired = source === "always" || Boolean(policy) || approval === "always";
      const { request: base, detail, unavailable } = await awaitWithSignal(approvalRequest(tool, definition, risk, context), context.signal);
      const withdrawn = proposalRefusal();
      if (withdrawn) return withdrawn;
      if (reviewRequired && unavailable) {
        return { error: "Wingman could not prepare the required approval details. Nothing ran.", not_executed: true };
      }
      const request = { ...base, ...plainWords(tool, base, detail, { turn, location }), ...(preflight?.details ? { details: preflight.details } : {}),
        ...(reviewRequired ? { reviewRequired: true } : {}),
        ...(elevated ? { elevated: true } : {}), ...(targets ? { targets } : {}), ...(turn.agent ? { agent: turn.agent.label } : {}) };
      if (reviewRequired && formatToolApproval(request).length > MAX_APPROVAL_LABEL) {
        return { error: "The request is too large to show for approval. Split it into smaller requests. Nothing ran.", not_executed: true };
      }
      const allowAlways = tool.name !== "save_skill" && approval !== "always" && source !== "always"
        && !policy && !(targets && risk) && !elevated;
      // What "Always allow" saves is worked out before asking, so the prompt
      // states its scope and the rule saved is the one described. When no
      // rule can be saved the prompt says why instead of offering it.
      const offer = allowAlways ? alwaysAllowOffer(tool, { folder, location }) : null;
      const always = offer?.rule ? { allowAlways: true, alwaysScope: offer.scope }
        : { allowAlways: false, ...(offer?.unavailable ? { alwaysUnavailable: offer.unavailable } : {}) };
      sink.setState(WAITING_FOR_ANSWER, true);
      const approved = await confirmSerially(request, { ...context, ...always, ...(request.risk ? { risk: request.risk } : {}),
        ...(elevated ? { elevated: true } : {}), ...(targets ? { targets } : {}), ...(turn.agent ? { agent: turn.agent.label } : {}) });
      const superseded = proposalRefusal();
      if (superseded) return superseded;
      if (approved === "always" && offer?.rule) {
        try {
          // The desktop runs chats in its main process: the save waits for
          // another process's lock without holding up the window.
          let refusal;
          const rule = await addApprovalRuleAsync(offer.rule, APPROVALS_PATH, () => {
            refusal = proposalRefusal();
            return !refusal;
          });
          if (refusal) return refusal;
          sink.activity(`Approval rule added to ${APPROVALS_PATH}: ${describeRule(rule)}`);
          ctx.ui.message("SYSTEM", `Saved an approval rule: this prompt is skipped from now on for ${offer.scope}. `
            + `Change or remove it in Settings, Rules (${APPROVALS_PATH}).`);
        } catch (err) {
          const refusal = proposalRefusal();
          if (refusal) return refusal;
          ctx.ui.message("SYSTEM", `The approval was applied once, but the rule was not saved: ${err.message}`);
        }
      } else if (approved !== true) {
        return { error: "User denied this operation; nothing executed. Do not retry without new user direction.", denied: true };
      }
    }
    const stale = proposalRefusal();
    if (stale) return stale;
    // A subagent runs inside the calling frame, so delegation is the engine's
    // own handler rather than a registry entry.
    const handler = tool.name === DELEGATE_TOOL_NAME
      ? (args, callContext) => ctx.runSubagent(args, callContext, turn, tool)
      : toolset.registry[tool.name];
    if (typeof handler !== "function") throw new Error(`Tool handler for ${tool.name} is not implemented.`);
    const result = await awaitWithSignal(Promise.resolve().then(() => {
      const refusal = proposalRefusal();
      if (refusal) return refusal;
      // Features recheck what their claim bound before approval.
      const featureRefusal = checkFeatureCall(ctx.featureStates, tool, featureClaims.get(tool),
        hookContext({ signal: context.signal, actionId: actionIds.get(tool) ?? null }));
      if (featureRefusal) return featureRefusal;
      onDispatch();
      // The watchdog names the tool running during a stall (src/watchdog.js).
      const finished = toolStarted(tool.name);
      // Parameters a feature added (a batch_link) are its hooks', not the tool's.
      try {
        const call = Promise.resolve(handler(ownToolArgs(tool.name, tool.args), context)).finally(finished);
        // A stop or the deadline gives up on the call, not the tool: until
        // it returns, its change counts as running (src/task-evidence.js).
        const actionId = actionIds.get(tool);
        if (actionId && !/^(?:blocked|running):/.test(actionId)) turn.taskEvidence?.untilReturned?.(actionId, call);
        return call;
      } catch (error) { finished(); throw error; }
    }), context.signal);
    if (tool.name === "save_skill" && result?.action === "skill_saved") ctx.skillAuthoringName = "";
    return result;
  }

  // Runs a reply's tool calls in batches (read-only calls together, each
  // mutating call alone) and records every result in history as it lands.
  async function runToolCalls(turn, tools) {
    const { current, history, mode, signal, toolset } = turn;
    // Reserve a result for every accepted native call before awaiting any
    // work. Cancellation/reset can never leave an orphaned call group.
    const resultStart = history.length;
    for (const tool of tools) history.push(toolResultMessage(tool,
      { error: "Not executed: request stopped before this operation ran.", not_executed: true }, mode));
    turn.failureStop = "";
    // A direct call to a tool of an unloaded group loads the group.
    const loadedGroups = toolset.autoActivate(tools);
    let sequenceFailure = "";
    // Results recorded since the last checkpoint. The next batch's
    // pre-dispatch checkpoint saves them; otherwise one save after the loop.
    let unsaved = false;
    for (const batch of groupToolBatches(tools, toolset.definitions)) {
      if (!isCurrent(current) || signal.aborted || turn.failureStop) break;
      if (current.pendingUpdate) {
        for (const { tool, index } of batch) history[resultStart + index] = toolResultMessage(tool,
          { error: 'Not executed: task update received; proposal rejected.', not_executed: true }, mode);
        unsaved = true;
        continue;
      }
      // A failed state-changing step ends the sequence: later steps were
      // planned on the assumption that it succeeded.
      if (sequenceFailure) {
        for (const { tool, index } of batch) {
          history[resultStart + index] = toolResultMessage(tool, { error: `Not executed: an earlier operation in this reply (${sequenceFailure}) failed.`, not_executed: true }, mode);
        }
        unsaved = true;
        continue;
      }
      const last = batch[batch.length - 1].index;
      const results = await dispatchBatch(turn, batch, tools, resultStart);
      // A replaced conversation owns no UI/history writes, even if an
      // extension ignores the signal and completes after /new or quit.
      if (!isCurrent(current)) break;
      for (const [i, { tool, index }] of batch.entries()) {
        const { result, whole } = boundedOutcome(results[i], tool);
        recordToolOutcome(turn, tool, result);
        // What the request carries: a large result is saved in the
        // conversation's folder and sent as a preview (src/result-store.js),
        // from the whole result, not the bounded copy (#990).
        const sent = referenceLargeResult(withGroupNote(withRepeatNote(turn, tool, whole), loadedGroups.get(tool)),
          { conversationId: ctx.conversationId, tool: tool.name });
        telemetry.toolFinished(tool, sent, Date.now() - (toolStarts.get(tool) ?? Date.now()));
        history[resultStart + index] = toolResultMessage(tool, sent, mode);
        if (isToolFailure(result) && !result.blocked_by_verification && !readOnly(turn, tool)) sequenceFailure ||= tool.name;
      }
      unsaved = true;
      if (last < tools.length - 1) await yieldToEventLoop();
    }
    if (unsaved && isCurrent(current)) await turn.checkpointTools(history, tools, resultStart, tools.length);
  }

  // Marks the batch in flight, checkpoints once, then runs every call in it.
  // Errors become results so one failing call cannot drop its neighbours'.
  async function dispatchBatch(turn, batch, tools, resultStart) {
    const { current, history, mode, signal, sink } = turn;
    sink.setState(batch.length === 1 ? `Tool: ${batch[0].tool.name}` : `Tools (${batch.length})`, true);
    for (const { tool, index } of batch) {
      // Features may claim a call (a batch row for edit_file) or refuse it
      // before anything in this batch is dispatched or checkpointed.
      const prepared = prepareFeatureCall(ctx.featureStates, tool, hookContext({ signal }));
      if (prepared.refused) featureRefusals.set(tool, prepared.refused);
      else featureClaims.set(tool, prepared.claims);
      if (!featureRefusals.has(tool) && !turn.verificationFollowUp && recordsEvidence(tool) && !readOnly(turn, tool)) {
        const unknown = turn.taskEvidence.unknownFor(tool.name, tool.args);
        const running = unknown ? null : turn.taskEvidence.runningFor(tool.name, tool.args);
        const action = unknown || running ? null : turn.taskEvidence.begin(tool.name, tool.args, inspectionKey(turn, tool));
        actionIds.set(tool, unknown ? `blocked:${unknown.id}` : running ? `running:${running.id}` : action.id);
        if (action) turn.ownActions?.add(action.id);
        const refusal = action ? bindFeatureCall(ctx.featureStates, tool, prepared.claims, action, hookContext({ signal })) : null;
        if (refusal) {
          featureRefusals.set(tool, refusal);
          turn.taskEvidence.discard(action.id);
        }
      }
      toolStarts.set(tool, Date.now());
      telemetry.toolStarted(tool);
      sink.toolStarted(tool);
      sink.activity(`${tool.name}\n${toolLocation(tool.args)}`, "detail");
      history[resultStart + index] = toolResultMessage(tool, { error: "Operation interrupted while awaiting completion; outcome unknown. Inspect state before retrying.", interrupted: true }, mode);
    }
    // One boundary checkpoint covers the whole batch: on a crash mid-batch
    // every call in flight is correctly reported as outcome-unknown, since
    // running them concurrently means none can be assumed to have finished.
    // Nothing is dispatched until it is on disk; a stop or /new that arrives
    // meanwhile is seen by each call's own check before it runs.
    const persisted = await turn.checkpointTools(history, tools, resultStart, batch[0].index);
    return Promise.all(batch.map(async ({ tool }) => {
      let dispatched = false;
      try {
        if (featureRefusals.has(tool)) return featureRefusals.get(tool);
        if (turn.verificationFollowUp && !readOnly(turn, tool)) {
          return { error: 'Not executed: verification follow-up permits read-only calls only.', not_executed: true, blocked_by_verification: true };
        }
        if (current.pendingUpdate) return { error: 'Not executed: task update received; proposal rejected.', not_executed: true, blocked_by_update: true };
        if (actionIds.get(tool)?.startsWith('blocked:')) {
          return { error: 'Not executed: earlier matching action has an unknown effect. Inspect its target before retrying: '
            + 'the retry is allowed once a read of that target has succeeded.', not_executed: true, blocked_by_unknown: true };
        }
        if (actionIds.get(tool)?.startsWith('running:')) {
          if (turn.taskEvidence.stillReturning?.(actionIds.get(tool).slice('running:'.length))) {
            return { error: 'Not executed: the same change was stopped earlier and has not returned yet, so it may still be taking effect. '
              + 'Look at its target once it has finished instead of repeating it.', not_executed: true, blocked_by_running: true };
          }
          return { error: 'Not executed: the same change is running now in another subagent. Check its result once it finishes instead of repeating it.',
            not_executed: true, blocked_by_running: true };
        }
        if (!persisted && !readOnly(turn, tool)) {
          return { error: "Not executed: pre-dispatch recovery checkpoint failed. Fix session storage or explicitly set RECOVERY_ENABLED=0 before retrying.", not_executed: true };
        }
        // A call in flight is work for the request's deadline; a delegation
        // is not: its subagent's own rounds and calls are.
        const working = tool.name === DELEGATE_TOOL_NAME ? null : current.deadline?.work();
        try { return await dispatchTool(tool, turn, () => { dispatched = true; }); } finally { working?.(); }
      } catch (err) {
        if (signal.aborted) {
          return dispatched
            ? { error: "Cancelled while awaiting operation. It may have partially completed; inspect state before retrying.", cancelled: true }
            : { error: "Cancelled before operation dispatch; nothing executed.", not_executed: true };
        }
        reportIncident("tool_exception", { error: err, phase: tool.name });
        return { error: thrownMessage(err) };
      }
    }));
  }

  // Reports one result, then updates the frame's loop detection, pending
  // screenshot and outstanding-verification state.
  function recordToolOutcome(turn, tool, result) {
    const { sink } = turn;
    // Always close the step, even after /stop, so no UI step keeps spinning;
    // a cancelled result carries its own stopped/not-executed status.
    sink.toolFinished(tool, result);
    if (!turn.signal.aborted) sink.activity(summarizeToolResult(result, tool), "detail");
    const failed = isToolFailure(result);
    ctx.recordToolCall(turn, tool, result, failed, failed ? summarizeToolResult(result, tool) : "");
    turn.onToolOutcome?.(tool, result, failed);
    detectRepetition(turn, tool, result, failed);
    queueFeatureImage(turn, tool, result);
    if (!turn.agent && ctx.queuedImages.length) {
      turn.pendingImages.push(...ctx.queuedImages);
      ctx.queuedImages = [];
    }
    trackVerification(turn, tool, result);
    // A read-only subagent (researcher, verifier) counts as an observation;
    // one that can make changes counts as a mutation, like any other call.
    // Keeping notes (update_plan, task_notes, ...) or asking the user looks
    // at nothing, so it never stands in for reading a change back.
    if (readOnly(turn, tool)) turn.observedSinceMutation ||= observes(tool);
    else if (!result.blocked_by_verification) turn.observedSinceMutation = false;
  }

  // Stops the turn after three consecutive identical failing calls, or three
  // consecutive identical read-only calls that return the same result, or a
  // longer cycle (cycleRepeats). Repeating a successful mutating call is never
  // treated as "no progress".
  function detectRepetition(turn, tool, result, failed) {
    const key = toolOperationKey(tool);
    const observed = toolResultFingerprint(result);
    const previous = turn.repeat?.key === key ? turn.repeat : null;
    const failures = failed ? (previous?.failures ?? 0) + 1 : 0;
    const sameResults = failed || !readOnly(turn, tool) ? 0
      : previous?.sameResults && previous.observed === observed ? previous.sameResults + 1 : 1;
    turn.repeat = { key, observed, failures, sameResults };
    if (failures >= 3) turn.failureStop = `Stopped after 3 identical failing ${tool.name} operations. Inspect the error and change the arguments or resolve the underlying problem before continuing.`;
    if (sameResults >= 3) turn.failureStop = `Stopped after 3 identical ${tool.name} operations returned the same result. Inspect progress before trying again.`;
    if (!turn.failureStop && cycleRepeats(turn, tool, `${key}\u0000${observed}`, failed) >= CYCLE_REPEATS) {
      turn.failureStop = `Stopped after the same ${tool.name} operation returned the same result ${CYCLE_REPEATS} times among the last ${CYCLE_WINDOW} calls ` +
        "with nothing changed in between. The request is going in circles; inspect progress before trying again.";
    }
  }

  // Non-consecutive loops (A, B, A, B, ...): occurrences of one exact call
  // and result among recent calls. A successful mutation clears the window,
  // since it can change what a later read returns.
  function cycleRepeats(turn, tool, entry, failed) {
    if (!failed && !readOnly(turn, tool)) {
      turn.recentCalls = [];
      return 0;
    }
    turn.recentCalls = [...(turn.recentCalls ?? []), entry].slice(-CYCLE_WINDOW);
    return turn.recentCalls.filter((recent) => recent === entry).length;
  }

  // { result, whole } for a call's raw result. result is what the step, the
  // record and the outcome see: the bounded copy (MAX_TOOL_RESULT_CHARS),
  // or, when bounding would leave only "result omitted, outcome unknown"
  // (its bulk is outside the fields bounding shortens), the result saved
  // whole and previewed, so a large reply is not taken for a failure. whole
  // is what the request is made from: the call's result as JSON data, or
  // that saved preview (saved once).
  function boundedOutcome(raw, tool) {
    const data = toolResultData(raw);
    const bounded = boundToolResult(raw);
    if (!data) return { result: bounded, whole: bounded };
    if (!bounded.result_omitted) return { result: bounded, whole: data };
    const saved = referenceLargeResult(data, { conversationId: ctx.conversationId, tool: tool.name });
    return { result: saved, whole: saved };
  }

  // A read-only call that returns the same result a second time usually
  // means the model lost track of what it already read. The note gives it a
  // chance to move on before the third repeat stops the turn.
  function withRepeatNote(turn, tool, result) {
    if (isToolFailure(result) || !readOnly(turn, tool)) return result;
    if (turn.repeat?.key !== toolOperationKey(tool) || turn.repeat.sameResults < 2) return result;
    return { ...result, wingman_note: "This exact call already returned this same result earlier in this request, and nothing has changed. " +
      "Use the earlier result instead of repeating the call; a third identical call stops the request." };
  }

  // Tells the model that its direct call loaded the tool's group.
  // First in the result, so it survives when the result is later sent
  // shortened: where the text bridge keeps the catalog cached, the request
  // builder adds the group's tools after this result (src/protocol.js).
  function withGroupNote(result, groupId) {
    if (!groupId || !result || typeof result !== "object" || Array.isArray(result)) return result;
    return { tool_group_loaded: `${groupId} (its tools stay available in this conversation)`, ...result };
  }

  // A feature tool's image (a page screenshot) is sent with the next model
  // request only, never stored.
  function queueFeatureImage(turn, tool, result) {
    const path = featureResultImage(tool, result);
    if (!path) return;
    try { turn.pendingImages.push(imageMessageForFile(path, `Image from the preceding ${tool.name} result. Inspect it for the current task.`, turn.modelProfile?.imageDetail ?? "auto")); }
    catch { turn.sink.activity(`The image from ${tool.name} could not be read; only its text result was sent to the model.`); }
  }

  // Host receipts and target-bound observations remain distinct from a
  // verified postcondition; graphical inspection alone proves no expected value.
  function trackVerification(turn, tool, result) {
    // A successful custom tool or shell exit only proves dispatch, never a
    // target postcondition. Exclusive skill installation checks itself, and
    // a delegation's effects are its subagent's own recorded calls.
    if (recordsEvidence(tool) && !result.blocked_by_unknown && !result.blocked_by_running && !result.blocked_by_verification && !featureRefusals.has(tool)) {
      const reading = readOnly(turn, tool);
      turn.taskEvidence.record(tool.name, tool.args, result, reading ? "read-only" : "mutating", actionIds.get(tool), tool.id,
        reading ? inspectionKey(turn, tool) : null);
      notifyFeatureEvidence(ctx.featureStates, turn.taskEvidence, hookContext({ signal: turn.signal }));
    }
  }

  return { checkTurn, dispatchTool, runToolCalls };
}
