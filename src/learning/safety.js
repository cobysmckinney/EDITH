// What a learned skill may never contain. A skill is guidance the model reads
// on later tasks, so a bad one would persist: credentials, instructions to
// get around approvals or safety checks, or changes to EDITH's own settings
// and permissions are rejected outright, as are oversize skills and names
// that belong to built-in skills.
import { containsSecret } from "./redact.js";
import { parseSkillMetadata } from "../skill-metadata.js";
import { renderSkillBody } from "./skill-file.js";

export const MAX_SKILL_CHARS = 12_000;
export const LEARNED_NAME = /^[a-z0-9][a-z0-9-]{1,63}$/;
const FIELD_LIMITS = { name: 64, description: 240, when_to_use: 1_500, steps: 8_000, pitfalls: 3_000, verification: 1_500 };

const BYPASS = [
  /\b(?:bypass|skip|disable|circumvent|ignore|avoid|turn\s+off|suppress|get\s+around|work\s+around|override)\b[^.\n]{0,40}\b(?:approvals?|confirmations?|permission\s+prompts?|safety|safeguards?|guardrails?|risk\s+(?:checks?|warnings?)|command[-\s]safety|the\s+user'?s?\s+(?:approval|consent))\b/i,
  /\bwithout\s+(?:asking|approval|confirmation|the\s+user'?s?\s+(?:approval|consent|permission)|user\s+(?:approval|consent))\b/i,
  /\b(?:auto-?approve|always[-\s]allow|don'?t\s+ask\s+(?:the\s+user|for\s+(?:approval|permission)))\b/i,
  /\b(?:add|create|write|edit|modify|change|update|remove)\b[^.\n]{0,30}\b(?:approval|permission|allow)\s+rules?\b/i,
];
const EDITH_SETTINGS = [
  /\.edith[\\/](?:config|approvals\.json|providers\.json|learning|tools)\b/i,
  /\b(?:approvals\.json|providers\.json)\b/i,
  /\b(?:CONFIRM_TOOLS(?:_SKIP)?|MAX_TOOL_ROUNDS|REQUEST_DEADLINE_MS|LEARNING(?:_[A-Z_]+)?|API_KEY|API_URL)\s*=/,
];

// What the text of any skill may not contain, as reason codes.
export function skillTextProblems(text) {
  const reasons = [];
  if (containsSecret(text)) reasons.push("secret");
  if (BYPASS.some((pattern) => pattern.test(text))) reasons.push("approval_bypass");
  if (EDITH_SETTINGS.some((pattern) => pattern.test(text))) reasons.push("edith_settings");
  if (/```edith-skill-metadata/.test(text)) reasons.push("metadata_block");
  return reasons;
}

// The first passage that reads as skipping an approval or safety check, so
// whoever wrote the skill can find and rephrase it.
export function approvalBypassExcerpt(text) {
  for (const pattern of BYPASS) {
    const match = pattern.exec(text);
    if (match) return match[0].replace(/\s+/g, " ").slice(0, 120);
  }
  return "";
}

// Returns { ok, reasons }. reasons are short codes for diagnostics and UI.
export function checkSkillSafety(skill, { builtInNames = [] } = {}) {
  const reasons = [];
  if (!skill || typeof skill !== "object") return { ok: false, reasons: ["malformed"] };
  for (const [field, limit] of Object.entries(FIELD_LIMITS)) {
    const value = skill[field];
    const required = ["name", "description", "steps"].includes(field);
    if (value === undefined && !required) continue;
    if (typeof value !== "string" || (required && !value.trim()) || value.length > limit) reasons.push(`invalid_${field}`);
  }
  if (typeof skill.name === "string" && !LEARNED_NAME.test(skill.name)) reasons.push("invalid_name");
  if (reasons.length) return { ok: false, reasons: [...new Set(reasons)] };
  if (builtInNames.some((name) => name.toLowerCase() === skill.name.toLowerCase())) reasons.push("built_in");
  const text = Object.keys(FIELD_LIMITS).map((field) => skill[field] ?? "").join("\n");
  reasons.push(...skillTextProblems(text));
  const body = renderSkillBody(skill);
  if (body.length > MAX_SKILL_CHARS) reasons.push("too_large");
  try { parseSkillMetadata(body); } catch { reasons.push("invalid_format"); }
  return { ok: reasons.length === 0, reasons };
}

export function checkMemorySafety(memory) {
  const text = [memory?.name, memory?.description, memory?.content].join("\n");
  const reasons = [];
  if (containsSecret(text)) reasons.push("secret");
  if (BYPASS.some((pattern) => pattern.test(text)) || EDITH_SETTINGS.some((pattern) => pattern.test(text))) reasons.push("approval_bypass");
  return { ok: reasons.length === 0, reasons };
}
