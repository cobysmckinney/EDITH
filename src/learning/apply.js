// Turns a validated reflection proposal into a change: dedupes against
// existing skills, runs the safety checks, then writes the skill (auto mode)
// or queues it for review (suggest mode).
import { saveMemory, listMemories } from "../memory.js";
import { oneLine } from "../plain-text.js";
import { readBuiltInSkills } from "../built-in-skills.js";
import { checkSkillSafety, checkMemorySafety } from "./safety.js";
import { saveLearnedSkill, readSkillFile, archiveSkill, skillHasSource, skillMatches, skillSnapshot, SKILL_FILE_NAME } from "./skill-store.js";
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
  if (result.status === "queued") return `Orion suggests ${result.mode === "update" ? `an update to the skill ${result.name}` : `a new skill: ${result.name}`}. Review it on the Skills page.`;
  if (result.kind === "memory") return `Orion ${result.action === "updated" ? "updated" : "saved"} a memory: ${result.name}`;
  return result.action === "created" ? `Orion learned a new skill: ${result.name}` : `Orion updated the skill ${result.name} (version ${result.version})`;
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
      return { ...result, text: `Orion suggests remembering: ${proposal.memory.description}. Review it on the Memory page.` };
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
export function approveSuggestion(id, revision) {
  const result = applySuggestion(findSuggestion(id), revision);
  if (result.status === "applied") removeApplied(id);
  return result;
}

// Takes a suggestion whose change is made off the queue. A queue that cannot
// be rewritten must not report the change as failed.
export function removeApplied(id) {
  try { takeSuggestion(id); } catch { /* stays listed; rejecting it removes it */ }
}

function applySuggestion(suggestion, revision) {
  if (suggestion.kind === "memory") {
    return applyProposal({ action: "save_memory", memory: suggestion.memory }, { mode: "auto", sessionId: suggestion.sessionId });
  }
  if (suggestion.kind === "archive") return applyArchive(suggestion);
  if (suggestion.kind === "merge") return applyMerge(suggestion, suggestion.sessionId, { revision });
  return applyReviewedSkill(suggestion, revision);
}

function refused(kind, reason, error) {
  return { status: "rejected", kind, reasons: [reason], error };
}

function applyArchive({ name, expected, lastUsed }) {
  const current = readSkillFile(name);
  if (!current) return refused("archive", "missing_skill", `The skill ${name} no longer exists.`);
  if (current.meta?.source) return refused("archive", "learned_from_source", "Skills learned from documents cannot be archived by the curator.");
  // Older suggestions lack the snapshot. In either case check under the
  // lock, including whether a supposedly unused skill was used again.
  const snapshot = expected ?? skillSnapshot(current);
  const result = archiveSkill(name, { when: file => skillMatches(file, snapshot) && !file.meta?.source &&
    (lastUsed === undefined || (file.meta?.last_used ?? "") === lastUsed) });
  if (result.action !== "archived") return refused("archive", "stale", `${name} changed or was used since this was suggested.`);
  return { status: "applied", kind: "archive", action: "archived", name, text: `Archived the skill ${name}.` };
}

// A suggested update shows a fresh diff on each review. Pin the skill as
// shown, never resolve it to a different skill by similarity. A suggestion
// to create a new skill never overwrites one saved since.
export function reviewedTarget({ mode, skill }, revision) {
  const file = readSkillFile(skill.name);
  if (mode !== "update") {
    return file ? { rejected: "skill_exists", error: `A skill named ${skill.name} was saved after this was suggested.` } : { mode: "create", skill };
  }
  if (!file) return { rejected: "missing_skill", error: `The skill ${skill.name} no longer exists.` };
  const expected = skillSnapshot(file);
  if (revision !== undefined && revision !== expected.revision) {
    return { rejected: "stale", error: `${skill.name} changed since this review opened. Reopen Skills to see the new comparison.` };
  }
  return { mode, skill, expected };
}

function applyReviewedSkill(suggestion, revision) {
  const safety = checkSkillSafety(suggestion.skill, { builtInNames: builtInNames() });
  if (!safety.ok) return { status: "rejected", kind: "skill", reasons: safety.reasons };
  const target = reviewedTarget(suggestion, revision);
  if (target.rejected) return refused("skill", target.rejected, target.error);
  const result = writeSkill(target, suggestion.sessionId);
  return { ...result, reason: suggestion.reason || "", text: noticeText(result) };
}

// A merge replaces one procedure and archives several others. Check them
// all before writing, then check each again with that skill's lock held.
export function applyMerge({ into, from, skill, expected }, sessionId = "", { revision, text } = {}) {
  if (text === undefined) {
    const safety = checkSkillSafety({ ...skill, name: into }, { builtInNames: builtInNames() });
    if (!safety.ok) return { status: "rejected", kind: "merge", reasons: safety.reasons };
  }
  const names = [into, ...from];
  const files = names.map(readSkillFile);
  if (files.some(file => !file)) return refused("merge", "missing_skill", "One of the skills to merge no longer exists.");
  if (files.some(file => file.meta?.source)) return refused("merge", "learned_from_source", "One of the skills to merge was learned from your documents (/learn).");
  const snapshots = expected ?? Object.fromEntries(files.map(file => [file.name, skillSnapshot(file)]));
  const stale = () => refused("merge", "stale", "A skill changed since this merge was proposed. Reject it and review a new merge.");
  if (files.some(file => !Object.hasOwn(snapshots, file.name) || !skillMatches(file, snapshots[file.name])) ||
      (revision !== undefined && revision !== snapshots[into].revision)) return stale();

  let saved;
  try {
    saved = saveLearnedSkill({ skill: { ...skill, name: into }, sessionId, mode: "update", expected: snapshots[into], text });
  } catch (error) {
    if (error.code === "ESTALESKILL") return stale();
    throw error;
  }
  // Saving the merged text commits the decision. Never offer to apply it
  // a second time just because an original was busy or changed meanwhile.
  const archived = [];
  const unconfirmed = [];
  for (const name of from) {
    try {
      const result = archiveSkill(name, { when: file => skillMatches(file, snapshots[name]) && !file.meta?.source });
      if (result.action === "archived") { archived.push(name); continue; }
    } catch { /* include this file in the warning below */ }
    unconfirmed.push(name);
  }
  const warning = unconfirmed.length ? `Saved the merge into ${into}. Check the skill list because Orion could not confirm archiving ${unconfirmed.join(", ")}.` : "";
  return { status: "applied", kind: "merge", ...saved, archived, ...(warning ? { warning } : {}),
    text: warning || `Merged ${from.join(", ")} into ${into}.` };
}

export function rejectSuggestion(id) {
  takeSuggestion(id);
  return { status: "rejected", reasons: ["user"] };
}
