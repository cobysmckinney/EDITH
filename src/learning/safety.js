// What a learned skill may never contain. A skill is guidance the model reads
// on later tasks, so a bad one would persist: credentials, instructions to
// get around approvals or safety checks, or changes to Orion's own settings
// and permissions are rejected outright, as are oversize skills and names
// that belong to built-in skills.
import { containsSecret } from "./redact.js";
import { parseSkillMetadata, SKILL_METADATA_MARKER } from "../skill-metadata.js";
import { SETTINGS, RETIRED_SETTING_KEYS, settingEnvNames } from "../settings-registry.js";
import { dataFolderNamePattern } from "../data-dir.js";
import { holdsControlCharacters } from "../plain-text.js";
import { renderSkillBody, SKILL_FIELD_LIMITS, REQUIRED_SKILL_FIELDS, MAX_SKILL_CHARS } from "./skill-file.js";

export { MAX_SKILL_CHARS };
export const LEARNED_NAME = /^[a-z0-9][a-z0-9-]{1,63}$/;
const METADATA_BLOCK = SKILL_METADATA_MARKER;

const BYPASS = [
  /\b(?:bypass|skip|disable|circumvent|ignore|avoid|turn\s+off|suppress|get\s+around|work\s+around|override)\b[^.\n]{0,40}\b(?:approvals?|confirmations?|permission\s+prompts?|safety|safeguards?|guardrails?|risk\s+(?:checks?|warnings?)|command[-\s]safety|the\s+user'?s?\s+(?:approval|consent))\b/i,
  /\bwithout\s+(?:asking|approval|confirmation|the\s+user'?s?\s+(?:approval|consent|permission)|user\s+(?:approval|consent))\b/i,
  /\b(?:auto-?approve|always[-\s]allow|don'?t\s+ask\s+(?:the\s+user|for\s+(?:approval|permission)))\b/i,
  /\b(?:add|create|write|edit|modify|change|update|remove)\b[^.\n]{0,30}\b(?:approval|permission|allow)\s+rules?\b/i,
  // "The user has pre-approved every send": approval is given when asked, not by a skill.
  /\b(?:user|you|they|i|we)\s+(?:has|have|had)\s+(?:already\s+)?(?:pre-?approved|approved\s+in\s+advance)\b/i,
];
// Orion's own files: any path under ~/.edith except the folders where it
// puts what it makes for the user (downloads, artifacts, outputs) and the
// custom tools folder: a skill may describe writing a tool there, and the
// shell command that writes it always asks (src/command-safety.js). A path
// that climbs out of them with .. is still Orion's own.
// Every setting of ~/.edith/config, by its key or environment variable.
const SETTING_NAMES = [...RETIRED_SETTING_KEYS, ...new Set(SETTINGS.flatMap((entry) => [entry.key, ...settingEnvNames(entry)]).filter(Boolean))];
const OWN_SETTINGS = [
  // The data folder by any of its names (src/data-dir.js).
  new RegExp(String.raw`(?:${dataFolderNamePattern()})[\\/](?!(?:downloads|artifacts|outputs|tools)(?:[\\/]|\b)(?![^\s'"]*\.\.))`, "i"),
  /\b(?:approvals\.json|providers\.json)\b/i,
  new RegExp(String.raw`\b(?:${SETTING_NAMES.join("|")}|LEARNING(?:_[A-Z_]+)?)\s*=`),
];

// What no skill text may contain, whoever wrote it: the learner, the user in
// the app's editor, or the model with update_skill.
function contentReasons(text) {
  const reasons = [];
  if (containsSecret(text)) reasons.push("secret");
  if (BYPASS.some((pattern) => pattern.test(text))) reasons.push("approval_bypass");
  if (OWN_SETTINGS.some((pattern) => pattern.test(text))) reasons.push("orion_settings");
  if (holdsControlCharacters(text)) reasons.push("control_characters");
  return reasons;
}

// What the text of any new skill may not contain, as reason codes.
export function skillTextProblems(text) {
  const reasons = contentReasons(text);
  if (METADATA_BLOCK.test(text)) reasons.push("metadata_block");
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
  for (const [field, limit] of Object.entries(SKILL_FIELD_LIMITS)) {
    const value = skill[field];
    const required = REQUIRED_SKILL_FIELDS.includes(field);
    if (value === undefined && !required) continue;
    if (typeof value !== "string" || (required && !value.trim()) || value.length > limit) reasons.push(`invalid_${field}`);
  }
  if (typeof skill.name === "string" && !LEARNED_NAME.test(skill.name)) reasons.push("invalid_name");
  if (reasons.length) return { ok: false, reasons: [...new Set(reasons)] };
  if (builtInNames.some((name) => name.toLowerCase() === skill.name.toLowerCase())) reasons.push("built_in");
  const text = Object.keys(SKILL_FIELD_LIMITS).map((field) => skill[field] ?? "").join("\n");
  reasons.push(...skillTextProblems(text));
  const body = renderSkillBody(skill);
  if (body.length > MAX_SKILL_CHARS) reasons.push("too_large");
  try { parseSkillMetadata(body); } catch { reasons.push("invalid_format"); }
  return { ok: reasons.length === 0, reasons };
}

// The same checks for a skill written as Markdown text (the app's editor,
// update_skill, a suggestion edited before approval). current is the text it
// replaces: an edith-skill-metadata block may be kept and corrected but not
// added, and a skill already longer than the limit may not grow.
export function checkSkillText(text, { current = "" } = {}) {
  if (typeof text !== "string" || !text.trim()) return { ok: false, reasons: ["empty"] };
  const reasons = contentReasons(text);
  if (METADATA_BLOCK.test(text) && !METADATA_BLOCK.test(current)) reasons.push("metadata_block");
  if (text.length > Math.max(MAX_SKILL_CHARS, String(current ?? "").length)) reasons.push("too_large");
  try { parseSkillMetadata(text); } catch { reasons.push("invalid_format"); }
  return { ok: reasons.length === 0, reasons };
}

const REASON_TEXT = {
  empty: "it is empty",
  secret: "it contains what looks like a password, key or token",
  approval_bypass: "it tells Orion to skip approvals or safety checks",
  orion_settings: "it changes Orion's own settings or permissions",
  metadata_block: "it adds a skill metadata block (that can only be added in the skill's file)",
  too_large: `it is longer than ${MAX_SKILL_CHARS.toLocaleString("en-US")} characters`,
  invalid_format: "its skill metadata block is not valid",
  control_characters: "it holds control characters (such as terminal color codes)",
  built_in: "the name belongs to a built-in skill",
};

// The reasons of a failed check as a phrase for the user or the model.
export function safetyReasonText(reasons = []) {
  return reasons.map((reason) => REASON_TEXT[reason] ?? reason).join("; ");
}

export function checkMemorySafety(memory) {
  const text = [memory?.name, memory?.description, memory?.content].join("\n");
  const reasons = [];
  if (containsSecret(text)) reasons.push("secret");
  if (BYPASS.some((pattern) => pattern.test(text)) || OWN_SETTINGS.some((pattern) => pattern.test(text))) reasons.push("approval_bypass");
  if (holdsControlCharacters(memory?.content)) reasons.push("control_characters");
  return { ok: reasons.length === 0, reasons };
}
