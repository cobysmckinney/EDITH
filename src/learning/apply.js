// Turns a validated reflection proposal into a change: dedupes against
// existing skills, runs the safety checks, then writes the skill (auto mode)
// or queues it for review (suggest mode).
import { saveMemory, listMemories } from "../memory.js";
import { oneLine } from "../plain-text.js";
import { readBuiltInSkills } from "../built-in-skills.js";
import { checkSkillSafety, checkMemorySafety } from "./safety.js";
import { saveLearnedSkill, readSkillFile, archiveSkill, skillHasSource, skillMatches, SKILL_FILE_NAME } from "./skill-store.js";
import { reflectedSkillText } from "./digest.js";
import { queueSuggestion, findSuggestion, takeSuggestion } from "./state.js";
import { rememberLearnedMemory } from "./memory-undo.js";

const STOP_WORDS = new Set(["a", "an", "and", "the", "to", "of", "for", "in", "on", "with", "or", "use", "when", "it", "is", "by", "from", "this", "that", "your", "my"]);
const tokens = (text) => new Set(String(text ?? "").toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((word) => word.length > 1 && !STOP_WORDS.has(word)));
function jaccard(a, b) {
  if (!a.size || !b.size) return 0;
  let shared = 0;
  for (const item of a) if (b.has(item)) shared++;
  return shared / (a.size + b.size - shared);
}

// 0..1: mostly the name, partly the one-line description.
export function skillSimilarity(a, b) {
  if (a.name.toLowerCase() === b.name.toLowerCase()) return 1;
  return 0.6 * jaccard(tokens(a.name.replace(/[-_]/g, " ")), tokens(b.name.replace(/[-_]/g, " "))) +
    0.4 * jaccard(tokens(a.description), tokens(b.description));
}

export const SIMILAR_THRESHOLD = 0.5;

export function mostSimilar(skill, skills) {
  let best = null;
  for (const candidate of skills) {
    const score = skillSimilarity(skill, candidate);
    if (score >= SIMILAR_THRESHOLD && (!best || score > best.score)) best = { skill: candidate, score };
  }
  return best;
}

const builtInNames = () => readBuiltInSkills().map((skill) => skill.name);

// Decides create vs update for a proposal against the current skills.
// Returns { mode: "create"|"update", skill, unseen? } or { rejected: reason }.
// seenSkills names the skills in the review (null for other callers). Only
// allow an automatic rewrite of the same complete procedure it read.
export function resolveTarget(proposal, skills, seenSkills = null) {
  const target = resolveMode(proposal, skills);
  if (target.rejected || !seenSkills) return target;
  const name = target.skill.name.toLowerCase();
  const prior = skills.find((item) => item.name.toLowerCase() === name && !item.builtIn);
  // An undo or archive during the review must not become a new creation.
  if (target.mode === "create") return prior ? { rejected: "missing_skill" } : target;
  const current = readSkillFile(target.skill.name);
  if (!current) return { rejected: "missing_skill" };
  if (!prior || !seenSkills.some((seen) => seen.toLowerCase() === name) || prior.metadata ||
      reflectedSkillText(prior) !== prior.content) return { ...target, unseen: true };
  const expected = { version: prior.learned?.version ?? 1, body: prior.content, source: "" };
  return skillMatches(current, expected) ? { ...target, expected } : { ...target, unseen: true };
}

function resolveMode(proposal, skills) {
  // A hand-written file may have any name ("meeting notes.md"); a proposal
  // can only update skills the store can address.
  const personal = skills.filter((skill) => !skill.builtIn && SKILL_FILE_NAME.test(skill.name));
  const builtIns = builtInNames();
  let skill = proposal.skill;
  if (builtIns.some((name) => name.toLowerCase() === skill.name)) return { rejected: "built_in" };
  if (readSkillFile(skill.name)) return { mode: "update", skill };
  if (proposal.action === "update_skill") {
    const similar = mostSimilar(skill, personal);
    return similar ? { mode: "update", skill: { ...skill, name: similar.skill.name } } : { mode: "create", skill };
  }
  const similar = mostSimilar(skill, personal);
  if (similar && readSkillFile(similar.skill.name)) return { mode: "update", skill: { ...skill, name: similar.skill.name } };
  return { mode: "create", skill };
}

function noticeText(result) {
  if (result.status === "queued") return `Wingman suggests ${result.mode === "update" ? `an update to the skill ${result.name}` : `a new skill: ${result.name}`}. Review it on the Skills page.`;
  if (result.kind === "memory") return `Wingman ${result.action === "updated" ? "updated" : "saved"} a memory: ${result.name}`;
  return result.action === "created" ? `Wingman learned a new skill: ${result.name}` : `Wingman updated the skill ${result.name} (version ${result.version})`;
}

// A learned memory may not reuse an existing name unless it says it replaces
// that memory. replaces naming itself rewrites in place; another name retires
// that memory (saveMemory checks it). Returns { memory } or { rejected }.
function memoryToSave(proposed) {
  const { replaces, ...memory } = proposed;
  const stored = listMemories();
  if (stored.some(item => item.name === memory.name) && replaces !== memory.name) return { rejected: "memory_exists" };
  // A reflection can invent a fresh slug for the same fact. Only drop
  // exact repeats. A shared body ("Tuesday") alone isn't evidence.
  if (!replaces && stored.some(item => item.status === "active" && item.project === memory.project &&
      item.application === memory.application && item.type === memory.type &&
      oneLine(item.description) === oneLine(memory.description) && oneLine(item.content) === oneLine(memory.content))) {
    return { rejected: "memory_duplicate" };
  }
  return { memory: replaces && replaces !== memory.name ? { ...memory, replaces } : memory };
}

// The memory is saved either way: without the record it is only not undoable.
function undoStamp(saved) {
  try { return rememberLearnedMemory(saved); } catch { return null; }
}

function writeSkill({ mode, skill, expected }, sessionId) {
  const saved = saveLearnedSkill({ skill, sessionId, mode, expected });
  return { status: "applied", kind: "skill", ...saved };
}

// mode: "auto" applies, "suggest" queues; an update of a skill whose text the
// reflection never saw (see resolveTarget), or of one learned with /learn, is
// always queued for review.
// Returns a result with a notice text, or { status: "rejected"|"skipped", reasons }.
export function applyProposal(proposal, { mode, sessionId = "", skills = [], seenSkills = null }) {
  if (!proposal || proposal.action === "none") return { status: "skipped", reasons: ["none"] };
  if (proposal.action === "save_memory") {
    const safety = checkMemorySafety(proposal.memory);
    if (!safety.ok) return { status: "rejected", kind: "memory", reasons: safety.reasons };
    const target = memoryToSave(proposal.memory);
    if (target.rejected) return { status: "rejected", kind: "memory", reasons: [target.rejected] };
    if (mode === "suggest") {
      const queued = queueSuggestion({ kind: "memory", memory: proposal.memory, sessionId, reason: "" });
      const result = { status: "queued", kind: "memory", name: proposal.memory.name, suggestionId: queued.id };
      return { ...result, text: `Wingman suggests remembering: ${proposal.memory.description}. Review it on the Memory page.` };
    }
    let saved;
    try {
      // A guess, with the conversation it was taken from.
      saved = saveMemory({ ...target.memory, provenance: "inferred" }, { learnedFrom: sessionId || undefined });
    } catch (error) { return { status: "rejected", kind: "memory", reasons: ["memory_refused"], error: error.message }; }
    // A memory the loop created can be undone from its notice (version: the
    // stamp undoLearnedMemory checks); one it rewrote in place cannot.
    const result = { status: "applied", kind: "memory", action: saved.created ? "created" : "updated", name: saved.name,
      version: saved.created ? undoStamp(saved) : null };
    return { ...result, text: noticeText(result) };
  }
  const target = resolveTarget(proposal, skills, seenSkills);
  if (target.rejected) return { status: "rejected", kind: "skill", reasons: [target.rejected] };
  const safety = checkSkillSafety(target.skill, { builtInNames: builtInNames() });
  if (!safety.ok) return { status: "rejected", kind: "skill", reasons: safety.reasons };
  // A skill learned from the user's documents (/learn) follows those
  // documents: the background review may propose a change, never make one.
  const fromSource = target.mode === "update" && skillHasSource(target.skill.name);
  if (mode !== "suggest" && !target.unseen && !fromSource) {
    try {
      const result = writeSkill(target, sessionId);
      return { ...result, reason: proposal.patch_reason || "", text: noticeText(result) };
    } catch (error) {
      // Another process changed it before we acquired the file lock.
      if (error.code !== "ESTALESKILL") throw error;
      if (!readSkillFile(target.skill.name)) return { status: "rejected", kind: "skill", reasons: ["missing_skill"] };
    }
  }
  const queued = queueSuggestion({ kind: "skill", mode: target.mode, skill: target.skill, sessionId,
    reason: proposal.patch_reason || "" });
  const result = { status: "queued", kind: "skill", mode: target.mode, name: target.skill.name, suggestionId: queued.id };
  return { ...result, text: noticeText(result) };
}

// Approves a queued suggestion: re-checked against the skills as they are now.
// It leaves the queue only once it is applied; refused (the result says why)
// or failed with an error, it stays for another try or a rejection.
export function approveSuggestion(id) {
  const result = applySuggestion(findSuggestion(id));
  if (result.status === "applied") removeApplied(id);
  return result;
}

// Takes a suggestion whose change is made off the queue. A queue that cannot
// be rewritten must not report the change as failed.
export function removeApplied(id) {
  try { takeSuggestion(id); } catch { /* stays listed; rejecting it removes it */ }
}

function applySuggestion(suggestion) {
  if (suggestion.kind === "memory") {
    return applyProposal({ action: "save_memory", memory: suggestion.memory }, { mode: "auto", sessionId: suggestion.sessionId });
  }
  if (suggestion.kind === "archive") {
    if (skillHasSource(suggestion.name)) return { status: "rejected", kind: "archive", reasons: ["learned_from_source"] };
    archiveSkill(suggestion.name);
    return { status: "applied", kind: "archive", action: "archived", name: suggestion.name, text: `Archived the skill ${suggestion.name}.` };
  }
  if (suggestion.kind === "merge") return applyMerge(suggestion, suggestion.sessionId);
  return applyReviewedSkill(suggestion);
}

// A skill suggestion is applied to the skill and in the mode the user was
// shown. It is never resolved by similarity again: a skill saved since (by
// /learn, say) under a similar name would be rewritten in place of the new
// skill the user approved. A new skill whose name is taken, or an update
// whose skill is gone, is refused instead. Returns { mode, skill } or
// { rejected, error }; approving with edited text (skill-edit.js) asks too.
export function reviewedTarget({ mode, skill }) {
  const exists = Boolean(readSkillFile(skill.name));
  if (mode === "update") {
    return exists ? { mode, skill } : { rejected: "missing_skill", error: `The skill ${skill.name} no longer exists.` };
  }
  return exists ? { rejected: "skill_exists", error: `A skill named ${skill.name} was saved after this was suggested.` } : { mode: "create", skill };
}

function applyReviewedSkill(suggestion) {
  const safety = checkSkillSafety(suggestion.skill, { builtInNames: builtInNames() });
  if (!safety.ok) return { status: "rejected", kind: "skill", reasons: safety.reasons };
  const target = reviewedTarget(suggestion);
  if (target.rejected) return { status: "rejected", kind: "skill", reasons: [target.rejected], error: target.error };
  const result = writeSkill(target, suggestion.sessionId);
  return { ...result, reason: suggestion.reason || "", text: noticeText(result) };
}

// A curator merge: the merged text becomes a new version of `into` (its
// history keeps the old one) and every skill in `from` is archived.
export function applyMerge({ into, from, skill }, sessionId = "") {
  const safety = checkSkillSafety({ ...skill, name: into }, { builtInNames: builtInNames() });
  if (!safety.ok) return { status: "rejected", kind: "merge", reasons: safety.reasons };
  if (!readSkillFile(into) || from.some((name) => !readSkillFile(name))) return { status: "rejected", kind: "merge", reasons: ["missing_skill"] };
  // One of them was learned from a source (/learn) since the merge was proposed.
  if ([into, ...from].some(skillHasSource)) return { status: "rejected", kind: "merge", reasons: ["learned_from_source"] };
  const saved = saveLearnedSkill({ skill: { ...skill, name: into }, sessionId, mode: "update" });
  for (const name of from) archiveSkill(name);
  return { status: "applied", kind: "merge", ...saved, archived: from, text: `Merged ${from.join(", ")} into ${into}.` };
}

export function rejectSuggestion(id) {
  takeSuggestion(id);
  return { status: "rejected", reasons: ["user"] };
}
