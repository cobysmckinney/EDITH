// /learn: skills written from something the user points at (a folder of
// SOPs, a document, a web page, a workflow they describe) rather than from
// Wingman's own finished work. The command runs an ordinary turn; this module
// holds what is specific to it: the standards the model follows while that
// task runs, and the checks and storage behind save_skill for its skills.
import { readBuiltInSkills } from "../built-in-skills.js";
import { oneLine, firstProseParagraph } from "../plain-text.js";
import { parseSkillMetadata } from "../skill-metadata.js";
import { LEARNED_NAME, MAX_SKILL_CHARS, skillTextProblems, approvalBypassExcerpt } from "./safety.js";
import { MAX_SOURCE_CHARS } from "./skill-file.js";
import { readSkillFile, saveSkillText, skillPath } from "./skill-store.js";

export const LEARN_NOTE_TITLE = "Learning skills";
const MAX_SOURCE_NOTE_CHARS = 2_000;

// The standards for a /learn task. They go in WINGMAN TURN CONTEXT on every
// step rather than in the conversation, so a long run over many documents
// still has them after earlier steps were compacted away.
export function learnStandards(source) {
  return [
    "The user ran /learn: learn from the source below and save what you learn as skills, so that later you can do this work the way the source says.",
    `Source, in the user's words: ${String(source ?? "").trim().slice(0, MAX_SOURCE_NOTE_CHARS)}`,
    "1. Gather. A folder: list_files or find_files, then each document that holds a procedure (read_file for text; extract_document, then " +
      "read_document_excerpt to the last page, for PDF, Word, Excel and PowerPoint). A web page: web_fetch, and the pages of the same guide it " +
      "links to. A workflow the user describes, or one done earlier in this conversation: use that. Read a document to its end before writing its skill.",
    "2. One document at a time: read it, save its skill, then start the next. Earlier reading is compacted away in a long run, so never read " +
      "everything first. With several documents, list them with update_plan and mark each done once its skill is saved.",
    "3. One skill per procedure someone would ask you to carry out: usually one per SOP. Split a document that holds separate procedures. " +
      "Skip material that leaves you nothing to do (cover pages, change logs) and name it in the report.",
    "4. Names are lowercase words joined by dashes that name the task (new-hire-onboarding). The skill index lists the skills that exist: when one " +
      "already covers the same procedure, save under its name to update it (earlier versions are kept) instead of adding a near-duplicate. " +
      "Never reuse the name of an unrelated skill.",
    `5. A skill is Markdown of at most ${MAX_SKILL_CHARS.toLocaleString("en-US")} characters: "# Title"; one paragraph saying what it does and when to use it ` +
      '(shown in the skill index); "## When to use" (with "Don\'t use for"); "## Before starting" (inputs, access, what the user must authorize); ' +
      '"## Procedure" (numbered steps, each ending with how to tell it is done); "## Pitfalls"; "## Verification"; and a last line ' +
      '"Source: <file path or URL>".',
    "6. Stay faithful to the source. Keep its order, roles, thresholds, deadlines, the exact names of systems, forms and fields, and every check, " +
      'approval or sign-off it requires; write each of those as a step where you stop ("Ask the user to confirm that the manager approved before ' +
      'sending"). Add nothing the source does not say: no invented steps, commands or values. Where it is vague, contradictory or out of date, say ' +
      "so under Pitfalls. Write in your own words instead of copying passages, and name the Wingman tool for a step when it is clear which one " +
      "applies. Never include passwords, keys or tokens: say where the user keeps them.",
    "7. Save each skill with save_skill (name, content). When a save is refused, fix what the error names and save again.",
    "8. Do not carry out the procedures now. Do not stop to ask questions unless the source cannot be found or read: make a reasonable choice and " +
      "report it. Finish with a short report: each skill saved (name, what it covers, its source), what you skipped and why, gaps or " +
      'contradictions in the sources, and that a skill is started with "/skills run <name> <task>" or by asking for the task in plain words.',
  ].join("\n");
}

const PROBLEM_TEXT = {
  secret: "it contains what looks like a password, key or token. Remove it and say where the user keeps it instead",
  wingman_settings: "it refers to Wingman's own settings or permission files, which a skill may not change",
  metadata_block: "it contains a skill metadata block, which /learn skills do not use",
  control_characters: "it holds control characters (such as terminal color codes). Remove them",
};

function problemText(reason, content) {
  if (reason !== "approval_bypass") return PROBLEM_TEXT[reason] ?? reason;
  return `a passage reads as acting without approval or skipping a safety check ("${approvalBypassExcerpt(content)}"). ` +
    'State what is required as a step instead, e.g. "Ask the user to confirm ... before ..."';
}

// The file or page a skill names in its last "Source:" line; otherwise what
// the user gave /learn.
function sourceOf(content, learnSource) {
  const lines = [...content.matchAll(/^\s*(?:\*\*)?Source:(?:\*\*)?\s*(.+)$/gim)];
  return oneLine(lines.at(-1)?.[1] ?? learnSource, MAX_SOURCE_CHARS);
}

function refusal(name, problem) {
  return { ...(name ? { name } : {}), error: `Not saved: ${problem}. Nothing changed.`, not_executed: true };
}

// Checks one /learn skill without writing it. Returns { error, not_executed }
// or the validated { name, content, description, source, existing }.
export function checkSourceSkill(args = {}, { source = "" } = {}) {
  const name = typeof args.name === "string" ? args.name.trim() : "";
  if (!LEARNED_NAME.test(name)) {
    return refusal("", "the skill name must be 2 to 64 lowercase letters, digits or dashes, starting with a letter or digit (for example new-hire-onboarding)");
  }
  if (readBuiltInSkills().some((skill) => skill.name.toLowerCase() === name)) {
    return refusal(name, "that name belongs to a built-in skill; choose a different name");
  }
  const content = typeof args.content === "string" ? args.content.replace(/\r\n/g, "\n").trim() : "";
  if (!content) return refusal(name, "the skill has no content");
  if (content.length > MAX_SKILL_CHARS) {
    return refusal(name, `the skill has ${content.length.toLocaleString("en-US")} characters and the limit is ${MAX_SKILL_CHARS.toLocaleString("en-US")}. ` +
      "Tighten it, or split separate procedures into separate skills");
  }
  if (!/^#\s+\S/.test(content)) return refusal(name, 'the skill must start with a "# Title" line');
  const description = firstProseParagraph(content, 240);
  if (!description) return refusal(name, "the skill needs a paragraph under its title saying what it does and when to use it");
  const problems = skillTextProblems(content);
  if (problems.length) return refusal(name, problems.map((reason) => problemText(reason, content)).join("; "));
  try { parseSkillMetadata(content); } catch (error) { return refusal(name, error.message); }
  return { name, content: `${content}\n`, description, source: sourceOf(content, source), existing: readSkillFile(name) };
}

// save_skill during a /learn task. A skill of the same name is updated: its
// current text moves to history first, so /skills undo brings it back.
export function saveSourceSkill(args = {}, { source = "", conversationId = "" } = {}) {
  const checked = checkSourceSkill(args, { source });
  if (checked.error) return checked;
  const { name, content, description, existing } = checked;
  if (existing && existing.body.trim() === content.trim()) {
    return { action: "skill_unchanged", name, path: existing.path, version: existing.meta?.version ?? 1, note: "This skill already has exactly this text." };
  }
  try {
    const saved = saveSkillText({ name, description, body: content, source: checked.source, sessionId: conversationId, mode: existing ? "update" : "create" });
    return { action: saved.action === "updated" ? "skill_updated" : "skill_learned", name, path: skillPath(name), version: saved.version,
      bytes_written: Buffer.byteLength(content, "utf8"),
      ...(saved.action === "updated" ? { note: `Replaced version ${saved.previousVersion}, which is kept in the skill's history (/skills undo ${name} restores it).` } : {}) };
  } catch (error) {
    return { name, error: `Not saved: ${error.message}` };
  }
}

// What the approval prompt says about a /learn save, above the skill's text.
export function sourceSkillApprovalText(args = {}, { source = "" } = {}) {
  const checked = checkSourceSkill(args, { source });
  const content = typeof args.content === "string" ? args.content : "";
  if (checked.error) return `${checked.error}\n\n${content}`;
  const heading = checked.existing
    ? `Update the skill ${checked.name} (replaces version ${checked.existing.meta?.version ?? 1}; the current text stays in its history)`
    : `Save the new skill ${checked.name}`;
  return `${heading}\nLearned from: ${checked.source || "this conversation"}\n\n${checked.content}`;
}
