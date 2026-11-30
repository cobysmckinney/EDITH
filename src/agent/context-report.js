// The context meter: how full the conversation's last request was, what
// filled it, and what the engine did to keep it within the model's window.
// Shown on demand (/context, the desktop Activity drawer). Numbers only:
// never message content, tool arguments or credentials.
import { readTunables } from "../config.js";
import { HOST_RESULT_PREFIX, startsWithMarker, measureRequest, WORKING_SET_ROUNDS } from "../context.js";
import { describeContextBudget, charsPerTokenEstimate } from "../context-window.js";
import { formatTokens } from "../usage.js";
import { endpointProvider, providerWindow, setProviderWindow, validWindowTokens, MIN_WINDOW_TOKENS, MAX_WINDOW_TOKENS } from "../providers.js";

const isResult = (message) => message?.role === "tool" ||
  (message?.role === "user" && typeof message.content === "string" && startsWithMarker(message.content, HOST_RESULT_PREFIX));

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
    const ratio = charsPerTokenEstimate(usage.charsPerToken);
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

  // /context, or /context window [<tokens>|clear] to see, set or clear the
  // window saved for this chat's provider and model.
  function contextCommand(argument = "") {
    const text = String(argument ?? "").trim();
    if (!text) return ctx.display("Context", formatContextReport(contextReport()));
    const match = /^window(?:\s+(\S+))?$/i.exec(text);
    if (!match) return ctx.display("Context", "Usage: /context, /context window <tokens>, or /context window clear");
    return ctx.display("Context", windowCommand(match[1] ?? ""));
  }

  function windowCommand(value) {
    const plan = ctx.contextEndpoints();
    if (plan.kind !== "api") return "A local sign-in runtime keeps its own context window.";
    if (plan.endpoints.length !== 1) return "This model is balanced across several providers. Set each one's window in Settings → Models.";
    const [endpoint] = plan.endpoints;
    const provider = endpointProvider(plan.state, endpoint);
    if (!provider || !endpoint.model) return "Add this endpoint as a provider in Settings → Models first.";
    if (!value) {
      const saved = providerWindow(provider, endpoint.model);
      return saved ? `${endpoint.model} on ${provider.name}: ${saved.toLocaleString("en-US")} tokens, saved for this model.`
        : `No window is saved for ${endpoint.model} on ${provider.name}. Set one with /context window <tokens>.`;
    }
    const clear = /^(?:clear|off|auto)$/i.test(value);
    const tokens = clear ? null : validWindowTokens(value);
    if (!clear && !tokens) return `Enter the window in tokens, between ${MIN_WINDOW_TOKENS.toLocaleString("en-US")} and ${MAX_WINDOW_TOKENS.toLocaleString("en-US")}, or clear.`;
    setProviderWindow(provider.id, endpoint.model, tokens);
    const budget = ctx.applyContextBudget(readTunables().tunables, ctx.contextEndpoints());
    return `${clear ? "Cleared the saved window" : "Saved"} for ${endpoint.model} on ${provider.name}. ${describeContextBudget(budget, endpoint.model)}`;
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
