// The context meter: how full the conversation's last request was, what
// filled it, and what the engine did to keep it within the model's window.
// Shown on demand (/context, the desktop Activity drawer). Numbers only:
// never message content, tool arguments or credentials.
import { readTunables } from "../config.js";
import { HOST_RESULT_PREFIX, measureRequest, WORKING_SET_ROUNDS } from "../context.js";
import { describeContextBudget } from "../context-window.js";
import { formatTokens } from "../usage.js";

const isResult = (message) => message?.role === "tool" ||
  (message?.role === "user" && typeof message.content === "string" && message.content.startsWith(HOST_RESULT_PREFIX));

export function installContextReport(ctx) {
  const { usage } = ctx;

  // Per-conversation counters, restarted when the history is replaced
  // (/new, /resume).
  function stats() {
    if (ctx.contextStats?.conversation !== ctx.conversation) {
      ctx.contextStats = { conversation: ctx.conversation, compactions: 0, request: null, promptTokens: null };
    }
    return ctx.contextStats;
  }

  // Called for each request of the conversation's own frame (not subagents).
  function recordContextRequest(turn, build, measuredTools, chars) {
    if (turn.depth !== 0) return;
    stats().request = { build, measuredTools, chars, budget: turn.tunables.contextBudget ?? null };
  }

  function recordPromptTokens(turn, recorded) {
    if (turn.depth === 0 && !turn.modelName && recorded?.input) stats().promptTokens = recorded.input;
  }

  function noteCompaction() { stats().compactions++; }

  // { description, window, source, budgetChars, request, compactions, workingSetRounds }
  //   request: null before the first request, else { chars, percent,
  //   promptTokens, parts: [{ id, label, chars, tokens }] } where tokens are
  //   estimates from the characters-per-token ratio.
  function contextReport() {
    const current = stats();
    const budget = current.request?.budget ?? ctx.applyContextBudget(readTunables().tunables);
    const ratio = Math.min(usage.charsPerToken ?? 3.5, 4);
    const estimate = (chars) => Math.round(chars / ratio);
    let request = null;
    if (current.request) {
      const { build, measuredTools } = current.request;
      const size = (items) => measureRequest(build(items), measuredTools).chars;
      const fixed = size([]);
      const withoutResults = size(ctx.conversation.filter((message) => !isResult(message)));
      const total = size(ctx.conversation);
      const parts = [
        { id: "instructions", label: "Instructions and tools", chars: fixed },
        { id: "conversation", label: "Conversation", chars: Math.max(0, withoutResults - fixed) },
        { id: "results", label: "Tool results", chars: Math.max(0, total - withoutResults) },
      ].map((part) => ({ ...part, tokens: estimate(part.chars) }));
      request = { chars: total, tokens: estimate(total), percent: Math.min(100, Math.round((total / budget.chars) * 100)),
        promptTokens: current.promptTokens, parts };
    }
    return {
      description: describeContextBudget(budget, ctx.currentModel()),
      window: budget.tokens, source: budget.source, budgetChars: budget.chars,
      request, compactions: current.compactions, workingSetRounds: WORKING_SET_ROUNDS,
    };
  }

  function contextCommand() {
    return ctx.display("Context", formatContextReport(contextReport()));
  }

  Object.assign(ctx, { recordContextRequest, recordPromptTokens, noteCompaction, contextReport, contextCommand });
}

const number = (value) => value.toLocaleString("en-US");

export function formatContextReport(report) {
  const lines = [report.description];
  if (!report.request) {
    lines.push("", "No request yet in this conversation.");
  } else {
    const { request } = report;
    lines.push("", `Next request: ${request.percent}% of the budget (${number(request.chars)} of ${number(report.budgetChars)} characters, about ${formatTokens(request.tokens)} tokens)`);
    for (const part of request.parts) lines.push(`- ${part.label}: about ${formatTokens(part.tokens)} tokens (${number(part.chars)} characters)`);
    if (request.promptTokens) lines.push(`Last prompt as counted by the provider: ${number(request.promptTokens)} tokens`);
  }
  lines.push(`Compactions in this conversation: ${report.compactions}`,
    `Within a task, the latest ${report.workingSetRounds} or more rounds of tool results are sent whole; older ones go shortened.`);
  return lines.join("\n");
}
