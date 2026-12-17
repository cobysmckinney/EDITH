// Corrections to a personal skill written as Markdown: from the Skills page
// editor, the update_skill tool, or a suggestion the user edited before
// approving it. Every one passes the checks a learned skill passes
// (safety.js) and is saved as a new version, so History and Undo work as for
// any other change. Built-in skills are never changed.
import { readBuiltInSkills } from "../built-in-skills.js";
import { checkSkillText, safetyReasonText } from "./safety.js";
import { readSkillFile, saveLearnedSkill, archiveSkill, skillHasSource, SKILL_FILE_NAME } from "./skill-store.js";
import { bodyDescription, lineDiff, renderSkillBody } from "./skill-file.js";
import { listSuggestions } from "./state.js";
import { reviewedTarget, removeApplied } from "./apply.js";

// An edit that may not be saved. reasons are short codes (safety.js, or
// built_in, missing_skill, skill_exists, learned_from_source, stale, unchanged,
// not_editable).
export class SkillEditError extends Error {
  constructor(message, reasons = []) {
    super(message);
    this.name = "SkillEditError";
    this.reasons = reasons;
  }
}

const isBuiltIn = (name) => readBuiltInSkills().some((skill) => skill.name.toLowerCase() === String(name).toLowerCase());
const unixLines = (text) => String(text ?? "").replace(/\r\n?/g, "\n");

// The editable text of a personal skill: its Markdown without the learning
// front matter, and the version an edit of it replaces.
export function skillSource(name) {
  if (isBuiltIn(name)) throw new SkillEditError(`${name} is a built-in skill; built-in skills cannot be changed.`, ["built_in"]);
  const file = typeof name === "string" && SKILL_FILE_NAME.test(name) ? readSkillFile(name) : null;
  if (!file) throw new SkillEditError(`No personal skill named ${name}.`, ["missing_skill"]);
  return { name, version: file.meta?.version ?? 1, text: unixLines(file.body), description: file.meta?.description ?? "" };
}

function checkedText(text, current) {
  const body = unixLines(text);
  const safety = checkSkillText(body, { current });
  if (!safety.ok) throw new SkillEditError(`Not saved: ${safetyReasonText(safety.reasons)}.`, safety.reasons);
  return body;
}

// What an edit would do, without doing it: { name, version, text, description,
// diff }. version, when given, is the version the editor read: an edit of a
// skill that changed since then is refused instead of undoing that change.
export function planSkillEdit({ name, text, version = null }) {
  const current = skillSource(name);
  if (version !== null && version !== current.version) {
    throw new SkillEditError(`${name} changed since it was read (it is now version ${current.version}). Read it again and repeat the correction.`, ["stale"]);
  }
  const body = checkedText(text, current.text);
  if (body.trim() === current.text.trim()) throw new SkillEditError(`Nothing to save: the text is the same as version ${current.version} of ${name}.`, ["unchanged"]);
  return { name, version: current.version, text: body, description: bodyDescription(body) || current.description,
    diff: lineDiff(current.text, body) };
}

// Saves a correction as the skill's next version.
// Returns { action: "updated", name, version, previousVersion }.
export function editSkill({ name, text, version = null, sessionId = "" }) {
  const plan = planSkillEdit({ name, text, version });
  try {
    return saveLearnedSkill({ skill: { name, description: plan.description }, text: plan.text, sessionId, mode: "update",
      expected: { version: plan.version } });
  } catch (error) {
    if (error.code === "ESTALESKILL") throw new SkillEditError(error.message, ["stale"]);
    throw error;
  }
}

// The skill a queued suggestion would write, as editable text, with a diff
// against the skill it would change (empty for a new skill). null for
// suggestions that carry no skill text (a memory, an archive).
export function suggestionProposal(suggestion) {
  const merge = suggestion?.kind === "merge";
  const name = merge ? suggestion.into : suggestion?.kind === "skill" ? suggestion.skill?.name : null;
  if (typeof name !== "string" || !SKILL_FILE_NAME.test(name) || !suggestion.skill) return null;
  const text = renderSkillBody({ ...suggestion.skill, name });
  const current = readSkillFile(name);
  return { name, text, current: current ? unixLines(current.body) : null, diff: current ? lineDiff(unixLines(current.body), text) : "" };
}

// Approves a queued skill suggestion (a new skill, an update or a merge) with
// the text as the user edited it. It leaves the queue only once it is applied,
// like a plain approval: a refused edit can be corrected and approved again,
// and a save that fails can be tried again.
export function approveEditedSuggestion(id, text) {
  const suggestion = listSuggestions().find((item) => item.id === id);
  if (!suggestion) throw new Error("That suggestion is no longer pending.");
  const proposal = suggestionProposal(suggestion);
  if (!proposal) throw new SkillEditError("Only a suggested skill can be edited before it is approved.", ["not_editable"]);
  const { name } = proposal;
  if (isBuiltIn(name)) throw new SkillEditError(`Not saved: ${safetyReasonText(["built_in"])}.`, ["built_in"]);
  // The same rule as a plain approval: a new skill never replaces one saved
  // since under its name, and an update needs its skill.
  const target = suggestion.kind === "skill" ? reviewedTarget(suggestion) : {};
  if (target.rejected) throw new SkillEditError(`${target.error} Reject this suggestion.`, [target.rejected]);
  const merged = suggestion.kind === "merge" ? suggestion.from : [];
  if (suggestion.kind === "merge" && (proposal.current === null || merged.some((other) => !readSkillFile(other)))) {
    throw new SkillEditError("One of the skills to merge no longer exists; reject this suggestion.", ["missing_skill"]);
  }
  if (suggestion.kind === "merge" && [name, ...merged].some(skillHasSource)) {
    throw new SkillEditError("One of the skills to merge was learned from your documents (/learn) since this was suggested; reject this suggestion.", ["learned_from_source"]);
  }
  const body = checkedText(text, proposal.current ?? "");
  const saved = saveLearnedSkill({ skill: { name, description: bodyDescription(body) || suggestion.skill.description }, text: body,
    sessionId: suggestion.sessionId ?? "", mode: proposal.current === null ? "create" : "update" });
  for (const other of merged) archiveSkill(other);
  removeApplied(id);
  return { status: "applied", kind: suggestion.kind, ...saved, ...(merged.length ? { archived: merged } : {}) };
}
