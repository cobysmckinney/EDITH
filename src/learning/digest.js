// Which finished requests are worth a reflection, and the compact, redacted
// record of one that is sent to the reflection model call.
import { redactText, redactValue } from "./redact.js";

// Bookkeeping tools are not work.
const BOOKKEEPING = new Set(["update_plan", "task_notes", "use_skill"]);
const SUCCESS_OUTCOMES = new Set(["Finished", "Verified", "Partial"]);
const EXPLICIT = /\b(?:remember|learn|memori[sz]e|save|note)\b[^.\n]{0,40}\b(?:how\s+(?:to\s+do|you\s+did|we\s+did)\s+(?:this|that|it)|these\s+steps|this\s+(?:process|procedure|workflow|method)|(?:as|into)\s+a\s+(?:skill|workflow))\b|\bmake\s+(?:this|that|it)\s+(?:a|into\s+a)\s+(?:skill|workflow)\b/i;
const CORRECTION = /^\s*(?:no[,.!\s]|nope\b|that'?s\s+(?:wrong|not\s+(?:it|right|what))|wrong\b|actually[,\s]|instead[,\s]|not\s+that\b|you\s+(?:missed|forgot|got\s+it\s+wrong)|try\s+again\b|that\s+(?:didn'?t|did\s+not)\s+work|it\s+(?:still\s+)?(?:doesn'?t|didn'?t|does\s+not|did\s+not)\s+work)/i;

export function workCalls(toolLog = []) {
  return toolLog.filter((entry) => !BOOKKEEPING.has(entry.name));
}

// Failed calls followed later by a successful call of the same tool.
export function resolvedFailures(toolLog = []) {
  const calls = workCalls(toolLog);
  const resolved = [];
  calls.forEach((call, index) => {
    if (!call.failed) return;
    const fix = calls.slice(index + 1).findIndex((later) => later.name === call.name && !later.failed);
    if (fix !== -1) resolved.push({ failedStep: index + 1, fixedStep: index + 2 + fix, name: call.name });
  });
  return resolved;
}

export const isExplicitRequest = (text) => EXPLICIT.test(String(text ?? ""));
export const looksLikeCorrection = (text) => CORRECTION.test(String(text ?? ""));

// info: { kind, outcome, headless, userText, toolLog, corrections, usedSkills }
// config: { minToolCalls, scheduled }
// Returns { qualifies, reason }.
export function qualifyTurn(info, config) {
  if (info.kind !== "turn") return { qualifies: false, reason: "not_a_task" };
  if (info.headless && !config.scheduled) return { qualifies: false, reason: "scheduled" };
  if (!SUCCESS_OUTCOMES.has(info.outcome)) return { qualifies: false, reason: "not_successful" };
  const calls = workCalls(info.toolLog);
  const succeeded = calls.filter((call) => !call.failed).length;
  if (!succeeded) return { qualifies: false, reason: "no_work" };
  if (isExplicitRequest(info.userText)) return { qualifies: true, reason: "explicit" };
  if (info.corrections?.length && calls.length >= 2) return { qualifies: true, reason: "correction" };
  if (info.usedSkills?.length && resolvedFailures(info.toolLog).length) return { qualifies: true, reason: "skill_fix" };
  if (calls.length >= config.minToolCalls) return { qualifies: true, reason: "complex" };
  return { qualifies: false, reason: "trivial" };
}

const flat = (text, limit) => {
  const value = redactText(String(text ?? "")).replace(/\r?\n/g, " ⏎ ").replace(/\s+/g, " ").trim();
  return value.length > limit ? `${value.slice(0, limit)}…` : value;
};

// A short, redacted description of what a call did, without page or file
// contents: the command, the path, the URL without its query, the operation.
export function summarizeArgs(name, args = {}) {
  args = args && typeof args === "object" ? args : {};
  if (typeof args.command === "string") return flat(args.command, 300);
  if (name === "web_fetch" && typeof args.url === "string") {
    try { const url = new URL(args.url); return flat(`${url.origin}${url.pathname}`, 200); } catch { return "url"; }
  }
  if (typeof args.query === "string") return flat(`query: ${args.query}`, 160);
  if (name === "computer") return flat(`${args.operation ?? ""} ${Object.keys(args.arguments ?? {}).join(",")}`, 120);
  const path = args.path ?? args.filename ?? args.file_path;
  if (typeof path === "string") return flat(path, 200);
  if (name === "edit_file" || name === "write_file") return "file";
  const keys = Object.keys(args).filter((key) => !/content|text|body|old_str|new_str|data/i.test(key)).slice(0, 6);
  return flat(JSON.stringify(redactValue(Object.fromEntries(keys.map((key) => [key, args[key]])), 60)), 160);
}

const MAX_STEPS = 60;

// The TASK RECORD the reflection reads. Everything is redacted and bounded.
const scopeLabel = (memory) => [memory.project && `project=${memory.project}`, memory.application && `application=${memory.application}`].filter(Boolean).join(", ");

export function buildDigest(info, { skills = [], usedSkillContents = [], memories = [] } = {}) {
  const calls = workCalls(info.toolLog);
  const lines = [`USER GOAL: ${flat(info.userText, 1_500)}`, `OUTCOME: ${info.outcome}`];
  if (info.corrections?.length) lines.push(`USER CORRECTIONS: ${info.corrections.map((text) => flat(text, 400)).join(" | ")}`);
  lines.push(`TOOL SEQUENCE (${calls.length} calls${calls.length > MAX_STEPS ? `, first ${MAX_STEPS} shown` : ""}):`);
  calls.slice(0, MAX_STEPS).forEach((call, index) => {
    const status = call.failed ? `FAILED: ${flat(call.error, 200)}` : "ok";
    lines.push(`${index + 1}. ${call.name} ${summarizeArgs(call.name, call.args)} -> ${status}`);
  });
  const resolved = resolvedFailures(info.toolLog);
  if (resolved.length) lines.push(`ERRORS LATER RESOLVED: ${resolved.map((item) => `${item.name} step ${item.failedStep} fixed by step ${item.fixedStep}`).join("; ")}`);
  if (info.finalText) lines.push(`FINAL REPLY (excerpt): ${flat(info.finalText, 800)}`);
  if (info.usedSkills?.length) lines.push(`SKILLS USED THIS TASK: ${info.usedSkills.join(", ")}`);
  for (const skill of usedSkillContents) {
    lines.push(`--- skill ${skill.name}${skill.builtIn ? " (built in, cannot be changed)" : ""} ---`, redactText(String(skill.content ?? "")).slice(0, 6_000), "--- end skill ---");
  }
  lines.push("EXISTING SKILLS:");
  for (const skill of skills.slice(0, 80)) {
    lines.push(`- ${skill.name}${skill.builtIn ? " [built in]" : ""}: ${flat(skill.description || "", 160)}`);
  }
  lines.push("EXISTING MEMORIES:");
  for (const memory of memories.slice(0, 120)) {
    const scope = scopeLabel(memory);
    lines.push(`- ${memory.name} (${memory.type})${scope ? ` [${scope}]` : ""}: ${flat(memory.description || "", 160)}`);
  }
  return lines.join("\n");
}
