// Corrections to a personal skill written as Markdown: from the Skills page
// editor, the update_skill tool, or a suggestion the user edited before
// approving it. Every one passes the checks a learned skill passes
// (safety.js) and is saved as a new version, so History and Undo work as for
// any other change. Built-in skills are never changed.
import { readBuiltInSkills } from "../built-in-skills.js";
import { checkSkillText, safetyReasonText } from "./safety.js";
import { readSkillFile, skillRevision, saveLearnedSkill, SKILL_FILE_NAME } from "./skill-store.js";
import { bodyDescription, lineDiff, renderSkillBody } from "./skill-file.js";
import { listSuggestions } from "./state.js";
import { applyMerge, reviewedTarget, removeApplied } from "./apply.js";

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
  return { name, version: file.meta?.version ?? 1, revision: skillRevision(file), text: unixLines(file.body), description: file.meta?.description ?? "" };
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
export function planSkillEdit({ name, text, version = null, revision }) {
  const current = skillSource(name);
  if ((version !== null && version !== current.version) || (revision !== undefined && revision !== current.revision)) {
    throw new SkillEditError(`${name} changed since it was read (it is now version ${current.version}). Read it again and repeat the correction.`, ["stale"]);
  }
  const body = checkedText(text, current.text);
  if (body.trim() === current.text.trim()) throw new SkillEditError(`Nothing to save: the text is the same as version ${current.version} of ${name}.`, ["unchanged"]);
  return { name, version: current.version, revision: current.revision, text: body, description: bodyDescription(body) || current.description,
    diff: lineDiff(current.text, body) };
}

// Saves a correction as the skill's next version.
// Returns { action: "updated", name, version, previousVersion }.
export function editSkill({ name, text, version = null, revision, sessionId = "" }) {
  const plan = planSkillEdit({ name, text, version, revision });
  try {
    return saveLearnedSkill({ skill: { name, description: plan.description }, text: plan.text, sessionId, mode: "update",
      expected: { version: plan.version, revision: plan.revision } });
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
  return { name, text, current: current ? unixLines(current.body) : null, revision: current ? skillRevision(current) : undefined,
    diff: current ? lineDiff(unixLines(current.body), text) : "" };
}

// Approves a queued skill suggestion (a new skill, an update or a merge) with
// the text as the user edited it. It leaves the queue only once it is applied,
// like a plain approval: a refused edit can be corrected and approved again,
// and a save that fails can be tried again.
export function approveEditedSuggestion(id, text, revision) {
  const suggestion = listSuggestions().find((item) => item.id === id);
  if (!suggestion) throw new Error("That suggestion is no longer pending.");
  const proposal = suggestionProposal(suggestion);
  if (!proposal) throw new SkillEditError("Only a suggested skill can be edited before it is approved.", ["not_editable"]);
  const { name } = proposal;
  if (isBuiltIn(name)) throw new SkillEditError(`Not saved: ${safetyReasonText(["built_in"])}.`, ["built_in"]);
  // The same rule as a plain approval: a new skill never replaces one saved
  // since under its name, and an update needs its skill.
  const reviewed = revision ?? proposal.revision;
  const target = suggestion.kind === "skill" ? reviewedTarget(suggestion, reviewed) : {};
  if (target.rejected) {
    const message = target.rejected === "stale" ? target.error : `${target.error} Reject this suggestion.`;
    throw new SkillEditError(message, [target.rejected]);
  }
  const body = checkedText(text, proposal.current ?? "");
  const skill = { name, description: bodyDescription(body) || suggestion.skill.description };
  if (suggestion.kind === "merge") {
    const result = applyMerge({ ...suggestion, skill }, suggestion.sessionId, { revision: reviewed, text: body });
    if (result.status !== "applied") throw new SkillEditError(result.error, result.reasons);
    removeApplied(id);
    return result;
  }
  const saved = saveLearnedSkill({ skill, text: body, sessionId: suggestion.sessionId ?? "", mode: target.mode, expected: target.expected });
  removeApplied(id);
  return { status: "applied", kind: suggestion.kind, ...saved };
}
