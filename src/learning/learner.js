// The learning loop for one agent (one desktop chat, the REPL, or a
// scheduled run). After each finished request it records skill usage and,
// for a qualifying task, runs ONE background reflection model call whose
// validated proposal is applied, queued or dropped. Reflections of one agent
// never overlap, are bounded per day, and are cancelled when the agent quits.
import { recordDiagnostic } from "../diagnostics.js";
import { readLearningConfig, takeReflectionSlot, lastCurated, markCurated } from "./state.js";
import { qualifyTurn, buildDigest, resolvedFailures, workCalls } from "./digest.js";
import { reflectionPrompt, parseReflection } from "./reflect.js";
import { applyProposal } from "./apply.js";
import { recordSkillUse } from "./skill-store.js";
import { runCurator } from "./curator.js";
import { listMemories } from "../memory.js";
import { isCompleted, isFailure } from "../outcomes.js";

export const REFLECTION_MAX_TOKENS = 2_000;
const WEEK_MS = 7 * 86_400_000;

// Every reflection or curator pass in this process. learningIdle is for
// tests only: shutdown waits for a chat's own learner (the learning
// feature's `settle` hook) or ends it (`disposeState`).
const inflight = new Set();
export function learningIdle() { return Promise.allSettled([...inflight]).then(() => undefined); }
function track(promise) {
  inflight.add(promise);
  promise.finally(() => inflight.delete(promise)).catch(() => {});
  return promise;
}

// A skill that was used in a task that finished well counts as a success;
// one whose task failed, or whose steps failed and were never fixed, as a
// failure. Stopped tasks say nothing about the skill.
function skillOutcome(info) {
  if (isFailure(info.outcome)) return false;
  if (!isCompleted(info.outcome)) return null;
  const failed = workCalls(info.toolLog).filter((call) => call.failed).length;
  return failed > resolvedFailures(info.toolLog).length ? false : true;
}

function recordUsage(info) {
  const outcome = skillOutcome(info);
  if (outcome === null) return;
  for (const name of new Set(info.usedSkills ?? [])) {
    try { recordSkillUse(name, outcome); } catch (error) { recordDiagnostic("learning_stats_failed", { error }); }
  }
}

function activeMemories() {
  try { return listMemories().filter((memory) => memory.status === "active"); }
  catch (error) { recordDiagnostic("learning_memories_failed", { error }); return []; }
}

function focusLines(info, reason) {
  const lines = [];
  if (reason === "explicit") lines.push("The user asked Wingman to remember how to do this: prefer create_skill or update_skill.");
  if (reason === "correction") lines.push("The user corrected Wingman during this task: capture the corrected approach.");
  if (info.usedSkills?.length && resolvedFailures(info.toolLog).length) {
    lines.push(`The skill(s) ${info.usedSkills.join(", ")} were used and steps failed before being fixed. If a personal skill's ` +
      "instructions caused or missed this, return update_skill for it with the corrected step or a new pitfall.");
  }
  return lines;
}

// options.readConfig: settings source (tests).
export function createLearner({ readConfig = readLearningConfig } = {}) {
  const state = { running: null, controller: null, turnsSinceMemory: 0, nudged: false, closed: false };

  async function reflect(event, info, reason) {
    const controller = new AbortController();
    state.controller = controller;
    const started = Date.now();
    try {
      const usedSkillContents = (event.skills ?? []).filter((skill) => info.usedSkills?.includes(skill.name));
      const digest = buildDigest(info, { skills: event.skills ?? [], usedSkillContents, memories: activeMemories() });
      const reply = await event.callModel(reflectionPrompt(digest, { focus: focusLines(info, reason) }), controller.signal, { maxTokens: REFLECTION_MAX_TOKENS });
      controller.signal.throwIfAborted();
      const proposal = parseReflection(reply?.text);
      // Re-read the mode: the user may have switched learning off meanwhile.
      const mode = readConfig().mode;
      if (mode === "off") return { status: "skipped", reasons: ["off"] };
      const result = applyProposal(proposal, { mode, sessionId: event.conversationId ?? "", skills: event.skills ?? [],
        seenSkills: usedSkillContents.map((skill) => skill.name) });
      recordDiagnostic("learning_reflection", { kind: reason, action: proposal.action, outcome: result.status, mode,
        tool_calls: workCalls(info.toolLog).length, duration_ms: Date.now() - started });
      if (result.status === "applied" || result.status === "queued") {
        event.notify?.({ kind: result.kind, status: result.status, action: result.action ?? result.mode ?? "", name: result.name,
          version: result.version ?? null, suggestionId: result.suggestionId ?? null, text: result.text });
      } else if (result.status === "rejected") {
        event.activity?.(`Learning: proposal rejected (${result.reasons.join(", ")}).`);
      }
      return result;
    } catch (error) {
      recordDiagnostic("learning_reflection_failed", { kind: reason, error });
      if (!controller.signal.aborted) event.activity?.("Learning: the background review failed; nothing was changed.");
      return { status: "failed" };
    } finally {
      if (state.controller === controller) state.controller = null;
    }
  }

  async function maybeCurate(event, config) {
    if (!config.curateWeekly || config.mode === "off" || Date.now() - lastCurated() < WEEK_MS) return null;
    // The week counts as curated only once a slot is taken: over today's
    // limit, the pass is retried on a later request instead of being lost.
    if (!takeReflectionSlot(config.dailyLimit)) { recordDiagnostic("learning_skipped", { kind: "daily_limit" }); return null; }
    markCurated();
    const controller = new AbortController();
    state.controller = controller;
    try {
      const result = await runCurator({ skills: event.skills ?? [], mode: config.mode, signal: controller.signal,
        readMode: () => {
          const latest = readConfig();
          return latest.curateWeekly ? latest.mode : "off";
        },
        callModel: (prompt, signal) => event.callModel(prompt, signal, { maxTokens: REFLECTION_MAX_TOKENS * 2 }) });
      recordDiagnostic("learning_curator", { mode: config.mode, count: result.merged.length, items: result.archived.length });
      if (result.merged.length || result.archived.length || result.suggested) event.notify?.({ kind: "curator", status: "applied", action: "curated", name: "", version: null, text: result.text });
      return result;
    } catch (error) {
      recordDiagnostic("learning_curator_failed", { error });
      return null;
    } finally { if (state.controller === controller) state.controller = null; }
  }

  // event: { kind, outcome, headless, info, conversationId, skills,
  //          callModel(prompt, signal, { maxTokens }), notify(notice), activity(text) }
  // Returns { started, reason } at once; the reflection runs in the background.
  function onRequestFinished(event) {
    if (state.closed || event.kind !== "turn") return { started: false, reason: "not_a_task" };
    const info = { ...event.info, kind: event.kind, outcome: event.outcome, headless: Boolean(event.headless) };
    recordUsage(info);
    if ((info.toolLog ?? []).some((call) => call.name === "memory_save" && !call.failed)) { state.turnsSinceMemory = 0; state.nudged = false; }
    else state.turnsSinceMemory++;
    const config = readConfig();
    if (config.mode === "off") return { started: false, reason: "off" };
    const { qualifies, reason } = qualifyTurn(info, config);
    if (!qualifies) {
      if (reason !== "trivial" && reason !== "not_a_task") recordDiagnostic("learning_skipped", { kind: reason });
      return { started: false, reason };
    }
    if (state.running) { recordDiagnostic("learning_skipped", { kind: "busy" }); return { started: false, reason: "busy" }; }
    if (!takeReflectionSlot(config.dailyLimit)) { recordDiagnostic("learning_skipped", { kind: "daily_limit" }); return { started: false, reason: "daily_limit" }; }
    const run = (async () => {
      try {
        await reflect(event, info, reason);
        if (!state.closed) await maybeCurate(event, readConfig());
      } finally { state.running = null; }
    })();
    state.running = track(run);
    return { started: true, reason };
  }

  // A brief note in the turn context, at most once every N turns without a
  // memory_save. Costs no model call.
  function turnNotes() {
    const { nudgeEvery, mode } = readConfig();
    if (mode === "off" || !nudgeEvery || state.turnsSinceMemory < nudgeEvery || state.nudged) return {};
    state.nudged = true;
    return { "Memory note": "If this conversation has revealed durable facts about the user, their systems or their preferences " +
      "that are not yet saved, save them with memory_save (never secrets). Otherwise ignore this note." };
  }

  // A curator pass on demand (/skills curate). Shares the reflection limit.
  async function curateNow(event) {
    const config = readConfig();
    if (state.running) throw new Error("A learning review is still running in this chat. Try again in a moment.");
    if (!takeReflectionSlot(config.dailyLimit)) {
      throw new Error(`Today's learning limit (${config.dailyLimit} reviews, LEARNING_DAILY_LIMIT) is reached. Try again tomorrow.`);
    }
    const controller = new AbortController();
    state.controller = controller;
    // Either the request's own stop or cancel() (the chat quitting) ends it.
    const signal = event.signal ? AbortSignal.any([event.signal, controller.signal]) : controller.signal;
    const run = (async () => {
      try {
        const result = await runCurator({ skills: event.skills ?? [], mode: config.mode, readMode: () => readConfig().mode, signal,
          callModel: (prompt, signal) => event.callModel(prompt, signal, { maxTokens: REFLECTION_MAX_TOKENS * 2 }) });
        markCurated();
        recordDiagnostic("learning_curator", { mode: config.mode, count: result.merged.length, items: result.archived.length });
        return result;
      } finally { state.running = null; if (state.controller === controller) state.controller = null; }
    })();
    state.running = track(run);
    return run;
  }

  function cancel() { state.controller?.abort(new DOMException("Learning review cancelled.", "AbortError")); }
  function close() { state.closed = true; cancel(); }
  const idle = () => state.running ?? Promise.resolve();

  return { onRequestFinished, turnNotes, curateNow, cancel, close, idle, state };
}
