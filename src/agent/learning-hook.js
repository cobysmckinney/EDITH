// Connects the agent to feature modules that act after a request ends (the
// learning loop in src/learning/): what the task did, a side model call on
// the same provider and model, and the notice path back to the chat.
import { readTunables } from "../config.js";
import { notifyRequestFinished } from "../features/index.js";
import { looksLikeCorrection } from "../learning/digest.js";
import { requestPlan } from "../load-balancer.js";
import { readProviders } from "../providers.js";

const MAX_TOOL_LOG = 200;

export function installLearningHook(ctx) {
  const { ui } = ctx;

  // One side request: no tools, nothing shown, bounded output. Uses the
  // agent's own model client and runtime session (no second HTTP client).
  // Local sign-in runtimes (Codex, Claude Code) refuse a max-token override.
  function acceptsMaxTokens() {
    let plan = null;
    try { plan = requestPlan(process.env, readProviders, ctx.selection); } catch { /* the process-wide runtime decides */ }
    return (plan?.endpoint?.kind ?? (process.env.MODEL_RUNTIME || "api")) === "api";
  }

  async function callModel(prompt, signal, { maxTokens = 2_000 } = {}) {
    const { tunables } = readTunables();
    const reply = await ctx.callApi([{ role: "user", content: prompt }], () => {}, signal, {
      mode: "bridge", tools: [],
      tuning: acceptsMaxTokens() ? { ...tunables, maxTokens: Math.min(tunables.maxTokens ?? maxTokens, maxTokens) } : tunables,
      timeoutMs: tunables.requestTimeoutMs, retries: tunables.requestRetries, runtimeSession: ctx.runtimeSessions,
    });
    if (ctx.usage.record(reply?.usage, { prices: tunables.prices, model: ctx.currentModel() })) ctx.publishUsage();
    return reply;
  }

  function notify(notice) {
    if (ctx.closed || ui.closed) return;
    if (typeof ui.learned === "function") ui.learned(notice);
    else ui.message("SYSTEM", notice.text);
  }

  // Records one tool call of the running turn (names and arguments stay in
  // memory only; the learning digest redacts them before any model call).
  function recordToolCall(turn, tool, result, failed, summary) {
    if (!turn || turn.toolLog.length >= MAX_TOOL_LOG) return;
    turn.toolLog.push({ name: tool.name, args: tool.args, failed, error: failed ? String(summary ?? "").slice(0, 400) : "" });
  }

  function finalReply(history, start) {
    for (let index = history.length - 1; index >= start; index--) {
      const message = history[index];
      if (message?.role === "assistant" && typeof message.content === "string" && message.content.trim()) return message.content;
    }
    return "";
  }

  function turnInfo(current) {
    const turn = current.turn;
    if (!turn) return null;
    const corrections = [];
    if (current.lastUpdate?.text) corrections.push(current.lastUpdate.text);
    if (looksLikeCorrection(turn.userText)) corrections.push(turn.userText);
    // Skills loaded with use_skill, plus personal skills the request sent in
    // full because the task named or triggered them (src/protocol.js).
    const find = (name) => ctx.userSkills.find((skill) => skill.name.toLowerCase() === String(name).toLowerCase());
    const selected = [...(turn.selectedSkills ?? [])].filter((name) => find(name) && !find(name).builtIn);
    const usedSkills = [...new Set([...ctx.activeSkills, ...selected,
      ...turn.toolLog.filter((call) => call.name === "use_skill" && !call.failed).map((call) => String(call.args?.name ?? ""))]
      .map((name) => find(name)?.name).filter(Boolean))];
    // Found by identity: a compaction during the turn moves every index.
    const start = turn.history.indexOf(turn.userMessage);
    return { userText: turn.userText, toolLog: turn.toolLog, corrections, usedSkills,
      finalText: finalReply(turn.history, Math.max(0, start)) };
  }

  function baseEvent() {
    return { conversationId: ctx.conversationId, skills: ctx.userSkills, headless: ctx.dependencies?.headless === true || ui.headless === true,
      callModel, notify, activity: (text, level) => { if (!ctx.closed) ui.activity(text, level); } };
  }

  function requestFinished(request, current, outcome) {
    // A /learn task writes its skills itself; a continuation of it (/continue
    // is an ordinary turn) is not reviewed for more.
    const info = request.kind === "turn" && !ctx.learningSource?.() ? turnInfo(current) : null;
    if (!info) return;
    notifyRequestFinished(ctx.featureStates, ctx.agentId, { ...baseEvent(), kind: request.kind, outcome, info });
  }

  Object.assign(ctx, { requestFinished, recordToolCall, learningCallModel: callModel, learningEvent: baseEvent });
}
