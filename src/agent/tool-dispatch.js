// Tool dispatch for one model reply: batching (read-only calls together,
// each mutating call alone), approval, recovery checkpoints around dispatch,
// and recording each outcome (task evidence, loop detection, screenshots).
import { MAX_PARALLEL_TOOLS, APPROVALS_PATH } from "../constants.js";
import { isReadOnlyTool } from "../tool-definitions.js";
import { boundToolResult, toolOperationKey, toolResultFingerprint, awaitWithSignal, isToolFailure } from "../tool-results.js";
import { reconcileBatchEffect } from "../batch-accounting.js";
import { toolResultMessage } from "../protocol.js";
import { imageMessageForComputerResult } from "../vision.js";
import { MAX_IMAGE_BYTES } from "../image-format.js";
import { recordDiagnostic } from "../diagnostics.js";
import { loadApprovalRules, decideApproval, addApprovalRule, alwaysAllowRule, describeRule, preflightShell, ruleMatches } from "../approvals.js";
import { reportIncident } from "../incidents.js";
import { featurePreflight } from "../features/index.js";
import { assessFeatureTool } from "../features/index.js";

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

export const yieldToEventLoop = () => new Promise((resolve) => setImmediate(resolve));

// Observations that normally include a screenshot, so a missing image is
// worth reporting.
function expectsObservationImage(operation, args = {}) {
  if (operation === "get_desktop_state" || operation === "zoom") return true;
  if (operation === "get_window_state") return args.include_screenshot !== false;
  if (operation === "get_browser_state") return args.include_screenshot === true;
  return false;
}

const riskCategories = (risk) => [...new Set(risk.findings.map((finding) => finding.category))].join("/").slice(0, 80);

// Scheduled runs have nobody to approve a risky command: refuse it with the
// reason and the ways forward, instead of a generic "user denied".
function headlessRiskDenial(risk) {
  return {
    error: `Not executed: this shell command was flagged as risky (${risk.findings.map((finding) => finding.label).join("; ")}) `
      + "and this unattended run has no one to approve it. Do not retry or work around it. Tell the user so they can run it "
      + `in an interactive EDITH session, or add an exact allow rule for this command in ${APPROVALS_PATH}.`,
    denied: true, risk,
  };
}

// A definition may describe its own approval: approvalDetail(args) returns
// { approval_text, risk? } (for example the change record behind an id).
async function approvalRequest(tool, definition, risk) {
  const request = risk ? { ...tool, risk } : tool;
  if (typeof definition?.approvalDetail !== "function") return request;
  try {
    const detail = await definition.approvalDetail(tool.args ?? {});
    const findings = [...(risk?.findings ?? []), ...(detail?.risk?.findings ?? [])];
    return { ...request, approval_text: String(detail?.approval_text ?? ""), ...(findings.length ? { risk: { findings } } : {}) };
  } catch (error) {
    return { ...request, approval_text: `Details unavailable: ${error.message}` };
  }
}

// Tools that ask on every call (alwaysConfirm, e.g. run_shell_elevated)
// cannot run without a person to approve them.
function headlessAlwaysConfirmDenial(tool, elevated) {
  return {
    error: `Not executed: ${tool.name} needs the user's approval for every call${elevated ? " (it runs as Administrator)" : ""}, `
      + "and this unattended run has no one to approve it. Do not retry or work around it. Tell the user so they can run it "
      + "in an interactive EDITH chat.",
    denied: true, not_executed: true,
  };
}

export function installToolDispatch(ctx) {
  const { ui, telemetry, toolStarts, actionIds, batchLinks, batchLinkErrors, confirmSerially, checkCurrent, isCurrent } = ctx;
  const isHeadless = () => ctx.dependencies?.headless === true || ui.headless === true;

  async function dispatchTool(tool, current, tunables, onDispatch = () => {}) {
    checkCurrent(current);
    const proposalRevision = current.steeringRevision;
    const context = { signal: current.controller.signal, requestId: current.id, generation: current.generation,
      authorizedSkillName: ctx.skillAuthoringName, conversationId: ctx.conversationId };
    const approvalRules = loadApprovalRules();
    for (const warning of approvalRules.warnings) ui.activity(warning);
    const definition = ctx.combinedToolDefinitions.find((candidate) => candidate.function?.name === tool.name);
    // PowerShell commands are parsed first: a syntax error never runs, and
    // the parsed commands add precise findings to the text classifier's.
    // A deny rule still wins without a parse.
    const denied = approvalRules.rules.find((rule) => ruleMatches(rule, tool))?.decision === "deny";
    // Feature tools (script_run) can have their own preflight: validation,
    // risk findings and details for the approval text.
    const preflight = denied ? null : await (featurePreflight(tool, { signal: context.signal }) ?? preflightShell(tool, { signal: context.signal }));
    checkCurrent(current);
    if (preflight?.blocked) {
      const errors = preflight.errors ?? [];
      recordDiagnostic(preflight.diagnostic ?? "command_syntax", { tool: tool.name, count: errors.length });
      return { error: preflight.message, not_executed: true,
        ...(errors.length ? { syntax_errors: errors.slice(0, 10).map(({ line, column, message }) => ({ line, column, message })) } : {}) };
    }
    // Feature checks (run_remote: target hosts, read-only hosts, production,
    // fan-out, unattended runs). A refusal never runs anything.
    const assessment = denied ? null : await assessFeatureTool(tool, { headless: isHeadless(), signal: context.signal });
    checkCurrent(current);
    if (assessment?.blocked) {
      recordDiagnostic("approval", { tool: tool.name, decision: "refused", source: "policy" });
      return assessment.blocked;
    }
    const { decision, source, risk, policy } = decideApproval(tool, {
      readOnly: isReadOnlyTool(tool.name, ctx.combinedToolDefinitions, tool.args), confirmTools: tunables.confirmTools,
      confirmToolsSkip: tunables.confirmToolsSkip, approval: definition?.approval, rules: approvalRules.rules,
      parsedFindings: preflight?.findings, toolFindings: assessment?.findings, policy: assessment?.policy,
      alwaysConfirm: definition?.alwaysConfirm === true,
    });
    // A feature assessment may mark one call as running elevated (change_*
    // through the chat's elevated session): same badge and no Always allow.
    const elevated = definition?.elevated === true || assessment?.elevated === true;
    if (decision !== "allow" || source === "rule") recordDiagnostic("approval", { tool: tool.name, decision, source });
    // Categories only: the command text is a tool argument and never logged.
    if (risk) recordDiagnostic("command_risk", { tool: tool.name, decision, kind: riskCategories(risk), count: risk.findings.length });
    if (decision === "deny") {
      return { error: `Blocked by an approval rule in ${APPROVALS_PATH}; nothing executed. Do not retry; ask the user if this is needed.`, denied: true };
    }
    if (decision === "ask") {
      if (source === "always" && isHeadless()) return headlessAlwaysConfirmDenial(tool, elevated);
      if (risk && isHeadless()) return headlessRiskDenial(risk);
      ui.setState(`Approval: ${tool.name}`, true);
      if (typeof ui.confirmTool !== "function") throw new Error("Tool approval UI is unavailable; nothing executed.");
      // The UI receives the risk twice: as tool.risk (folded into the
      // approval text by formatToolApproval) and as options.risk.
      // elevated marks a call that runs as Administrator (badge, [ADMIN]);
      // targets (run_remote) lists the hosts and why the prompt is forced.
      // A forced, always-ask or risky remote prompt cannot become an "always allow" rule.
      const targets = assessment?.targets;
      const base = await approvalRequest(tool, definition, risk);
      const request = { ...base, ...(preflight?.details ? { details: preflight.details } : {}),
        ...(elevated ? { elevated: true } : {}), ...(targets ? { targets } : {}) };
      const allowAlways = tool.name !== "save_skill" && definition?.approval !== "always" && source !== "always"
        && !policy && !(targets && risk) && !elevated;
      const approved = await confirmSerially(request, { ...context, allowAlways, ...(request.risk ? { risk: request.risk } : {}),
        ...(elevated ? { elevated: true } : {}), ...(targets ? { targets } : {}) });
      checkCurrent(current);
      if (approved === "always" && allowAlways) {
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
    const handler = ctx.combinedToolRegistry[tool.name];
    if (typeof handler !== "function") throw new Error(`Tool handler for ${tool.name} is not implemented.`);
    const result = await awaitWithSignal(Promise.resolve().then(() => {
      checkCurrent(current);
      if (current.steeringRevision !== proposalRevision || current.pendingUpdate) {
        return { error: 'Not executed: task update received before dispatch; pending proposal rejected.', not_executed: true, blocked_by_update: true };
      }
      if (tool.args.batch_link !== undefined) {
        try {
          const link = ctx.batchLink(tool, context, actionIds.get(tool));
          if (link.target !== batchLinks.get(tool)?.target) throw new Error('Batch destination drift.');
        } catch {
          return { error: 'Not executed: batch source, row or destination changed during approval.', not_executed: true };
        }
      }
      onDispatch();
      return handler(tool.args, context);
    }), context.signal);
    if (tool.name === "save_skill" && result?.action === "skill_saved") ctx.skillAuthoringName = "";
    return result;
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
    // A direct call to a tool of an unloaded group loads the group.
    const loadedGroups = ctx.autoActivateToolGroups?.(tools) ?? new Map();
    let sequenceFailure = "";
    // Results recorded since the last checkpoint. The next batch's
    // pre-dispatch checkpoint saves them; otherwise one save after the loop.
    let unsaved = false;
    for (const batch of groupToolBatches(tools, ctx.combinedToolDefinitions)) {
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
        const result = boundToolResult(results[i]);
        recordToolOutcome(turn, tool, result);
        history[resultStart + index] = toolResultMessage(tool, withGroupNote(withRepeatNote(turn, tool, result), loadedGroups.get(tool)), mode);
        if (isToolFailure(result) && !result.blocked_by_verification && !isReadOnlyTool(tool.name, ctx.combinedToolDefinitions, tool.args)) sequenceFailure ||= tool.name;
      }
      unsaved = true;
      if (last < tools.length - 1) await yieldToEventLoop();
    }
    if (unsaved && isCurrent(current)) ctx.checkpointTools(tunables, history, tools, resultStart, tools.length, mode);
  }

  // Marks the batch in flight, checkpoints once, then runs every call in it.
  // Errors become results so one failing call cannot drop its neighbours'.
  async function dispatchBatch(turn, batch, tools, resultStart) {
    const { current, history, mode, signal, tunables } = turn;
    ui.setState(batch.length === 1 ? `Tool: ${batch[0].tool.name}` : `Tools (${batch.length})`, true);
    for (const { tool, index } of batch) {
      if (tool.name === 'edit_file' && tool.args.batch_link !== undefined) {
        try {
          const link = ctx.batchLink(tool, { signal });
          batchLinks.set(tool, link);
        } catch {
          batchLinkErrors.set(tool, true);
        }
      }
      if (!batchLinkErrors.has(tool) && !turn.verificationFollowUp && tool.name !== 'save_skill' && !isReadOnlyTool(tool.name, ctx.combinedToolDefinitions, tool.args)) {
        const unknown = turn.taskEvidence.unknownFor(tool.name, tool.args);
        const action = unknown ? null : turn.taskEvidence.begin(tool.name, tool.args);
        actionIds.set(tool, unknown ? `blocked:${unknown.id}` : action.id);
        const link = batchLinks.get(tool);
        if (link && action) {
          if (action.target !== link.target) throw new Error('Batch action target drift before dispatch.');
          ctx.taskBatch = reconcileBatchEffect(ctx.taskBatch, link.rowId, action);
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
    const persisted = ctx.checkpointTools(tunables, history, tools, resultStart, batch[0].index, mode);
    return Promise.all(batch.map(async ({ tool }) => {
      let dispatched = false;
      try {
        if (batchLinkErrors.has(tool)) return { error: 'Not executed: invalid batch row, changed source or destination; no action dispatched.', not_executed: true, blocked_by_batch: true };
        if (turn.verificationFollowUp && !isReadOnlyTool(tool.name, ctx.combinedToolDefinitions, tool.args)) {
          return { error: 'Not executed: verification follow-up permits read-only calls only.', not_executed: true, blocked_by_verification: true };
        }
        if (current.pendingUpdate) return { error: 'Not executed: task update received; proposal rejected.', not_executed: true, blocked_by_update: true };
        if (actionIds.get(tool)?.startsWith('blocked:')) {
          return { error: 'Not executed: earlier matching action has an unknown effect. Inspect its target before retrying.',
            not_executed: true, blocked_by_unknown: true };
        }
        if (!persisted && !isReadOnlyTool(tool.name, ctx.combinedToolDefinitions, tool.args)) {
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
    // Always close the step, even after /stop, so no UI step keeps spinning;
    // a cancelled result carries its own stopped/not-executed status.
    if (ui.toolFinished) ui.toolFinished(tool, result);
    if (!turn.signal.aborted) {
      const location = toolLocation(tool.args);
      const summary = summarizeToolResult(result);
      if (!ui.toolFinished) ui.message("TOOL", `${tool.name}${location ? `: ${location}` : ""}\n${summary}`);
      ui.activity(summary);
    }
    const failed = isToolFailure(result);
    ctx.recordToolCall?.(turn, tool, result, failed, failed ? summarizeToolResult(result) : "");
    detectRepetition(turn, tool, result, failed);
    if (tool.name === "computer") queueObservationImage(turn, tool, result);
    if (ctx.queuedImages.length) {
      turn.pendingImages.push(...ctx.queuedImages);
      ctx.queuedImages = [];
    }
    trackVerification(turn, tool, result);
    if (isReadOnlyTool(tool.name, ctx.combinedToolDefinitions, tool.args)) turn.observedSinceMutation = true;
    else if (!result.blocked_by_verification) turn.observedSinceMutation = false;
  }

  // Stops the turn after three consecutive identical failing calls, or three
  // consecutive identical read-only calls that return the same result. Any
  // different call in between (including a mutation) starts the count over;
  // repeating a mutating call is never treated as "no progress".
  function detectRepetition(turn, tool, result, failed) {
    const key = toolOperationKey(tool);
    const readOnly = isReadOnlyTool(tool.name, ctx.combinedToolDefinitions, tool.args);
    const observed = toolResultFingerprint(result);
    const previous = turn.repeat?.key === key ? turn.repeat : null;
    const failures = failed ? (previous?.failures ?? 0) + 1 : 0;
    const sameResults = failed || !readOnly ? 0
      : previous?.sameResults && previous.observed === observed ? previous.sameResults + 1 : 1;
    turn.repeat = { key, observed, failures, sameResults };
    if (failures >= 3) turn.failureStop = `Stopped after 3 identical failing ${tool.name} operations. Inspect the error and change the arguments or resolve the underlying problem before continuing.`;
    if (sameResults >= 3) turn.failureStop = `Stopped after 3 identical ${tool.name} operations returned the same result. Inspect progress before trying again.`;
  }

  // A read-only call that returns the same result a second time usually
  // means the model lost track of what it already read. The note gives it a
  // chance to move on before the third repeat stops the turn.
  function withRepeatNote(turn, tool, result) {
    if (isToolFailure(result) || !isReadOnlyTool(tool.name, ctx.combinedToolDefinitions, tool.args)) return result;
    if (turn.repeat?.key !== toolOperationKey(tool) || turn.repeat.sameResults < 2) return result;
    return { ...result, edith_note: "This exact call already returned this same result earlier in this request, and nothing has changed. " +
      "Use the earlier result instead of repeating the call; a third identical call stops the request." };
  }

  // Tells the model that its direct call loaded the tool's group.
  function withGroupNote(result, groupId) {
    if (!groupId || !result || typeof result !== "object" || Array.isArray(result)) return result;
    return { ...result, tool_group_loaded: `${groupId} (its tools stay available in this conversation)` };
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
        isReadOnlyTool(tool.name, ctx.combinedToolDefinitions, tool.args) ? "read-only" : "mutating", actionIds.get(tool));
      if (ctx.taskBatch) for (const row of ctx.taskBatch.rows) {
        const action = turn.taskEvidence.actions.find(item => item.id === row.effect?.actionId);
        if (action) ctx.taskBatch = reconcileBatchEffect(ctx.taskBatch, row.id, action);
      }
    }
  }

  Object.assign(ctx, { dispatchTool, runToolCalls, dispatchBatch, recordToolOutcome, detectRepetition, withRepeatNote, queueObservationImage, trackVerification });
}
