// Feature module: update_skill, for correcting a personal skill when the user
// asks in chat ("change step 3 of my invoice skill to ..."). The checks and
// the versioned save are src/learning/skill-edit.js, the same path the Skills
// page editor uses. Reading a skill's text is read-only; an update follows
// the chat's approval mode, shows the changed lines in the approval, and is
// refused in unattended runs, where nobody could review it.
import { skillSource, planSkillEdit, editSkill } from "../learning/skill-edit.js";
import { changedLines } from "../learning/skill-file.js";
import { commonTarget } from "../tool-presentation.js";

const TOOL = "update_skill";
const updates = (args) => typeof args?.content === "string";
const MAX_APPROVAL_DIFF_CHARS = 12_000;

const UNATTENDED = { error: `Not executed: ${TOOL} cannot change a skill in an unattended run; nothing was changed. Tell the user so they can ask in an interactive chat.`,
  not_executed: true };

// Validates an update without saving it. Throws with a message for the model.
function plan(args) {
  if (!Number.isInteger(args.version)) throw new Error(`Read the skill first (call ${TOOL} with name alone) and pass the version it returns.`);
  return planSkillEdit({ name: args.name, text: args.content, version: args.version });
}

// An update that would be refused is refused before anyone is asked.
function preflight(args = {}) {
  if (!updates(args)) return null;
  try { plan(args); return null; }
  catch (error) { return { blocked: true, message: error.message, errors: [], diagnostic: "skill_edit_refused" }; }
}

// The approval shows what would change: removed lines "- ", added lines "+ ",
// with a little of the unchanged text around them.
function approvalDetail(args = {}) {
  const { name, version, diff } = plan(args);
  const changed = changedLines(diff);
  const shown = changed.length > MAX_APPROVAL_DIFF_CHARS ? `${changed.slice(0, MAX_APPROVAL_DIFF_CHARS)}\n… (more changed lines not shown)` : changed;
  return { approval_text: `Update your skill ${name} (version ${version}). You can undo it on the Skills page.\n\n${shown}` };
}

const definition = {
  type: "function",
  function: {
    name: TOOL,
    description: "Correct one of the user's personal skills when they ask, e.g. \"change step 3 of my invoice skill\". " +
      "First call it with name alone: it returns the skill's Markdown and version. Then call it with the complete corrected " +
      "Markdown as content and that version. Change only what the user asked for and keep the rest as it is. Each update is " +
      "a new version the user can undo on the Skills page. Built-in skills cannot be changed; a new workflow is captured " +
      "with /author-skill, not with this tool.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "The personal skill's name, as in the skill index." },
        content: { type: "string", description: "The complete corrected Markdown. Omit to read the skill." },
        version: { type: "integer", minimum: 1, description: "Required with content: the version you read." },
      },
      required: ["name"],
      additionalProperties: false,
    },
  },
  // Reading is read-only; an update is a change (approval mode, evidence).
  effect: (args) => (updates(args) ? "mutating" : "read-only"),
  // Subagents never change the user's skills.
  subagents: false,
  approvalDetail,
};

function updateSkill(args = {}, context = {}) {
  try {
    if (!updates(args)) {
      const { name, version, text } = skillSource(args.name);
      return { name, version, content: text };
    }
    if (context.headless?.() === true) return UNATTENDED;
    const { name, version, text } = plan(args);
    const saved = editSkill({ name, text, version });
    return { action: "skill_updated", name: saved.name, version: saved.version, previous_version: saved.previousVersion,
      note: "Saved as a new version. The user can undo it or compare versions on the Skills page." };
  } catch (error) { return { error: error.message }; }
}

export default {
  name: "skill-edit",
  present: {
    update_skill: { label: (args) => (typeof args.content === "string" ? "Updating skill" : "Reading skill"), target: (args) => commonTarget(args) || args.name },
  },
  group: {
    id: "skills",
    title: "Personal skills",
    // Sent with every request (the group catalog), so it is kept short.
    summary: "Load to correct one.",
  },
  definitions: [definition],
  handlers: { [TOOL]: updateSkill },
  preflight: { [TOOL]: preflight },
  assess: { [TOOL]: (args, { headless } = {}) => (headless && updates(args) ? { blocked: UNATTENDED } : null) },
};
