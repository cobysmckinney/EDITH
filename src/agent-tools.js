// Tools whose state lives in the agent (the plan, active workflows, the next
// request's image, subagents). Definitions are static so custom tools cannot reuse the
// names; handlers are created per agent by createAgentToolHandlers.
import { statSync, readFileSync } from "node:fs";
import { allowsAutomaticUse } from "./built-in-skills.js";
import { inspectImage, MAX_IMAGE_BYTES } from "./image-format.js";
import { resolveAbsPath, isPrivateConfigFile } from "./paths.js";
import { delegateTaskDefinition } from "./subagents/profiles.js";
import { MAX_NOTE_TEXT, updateTaskNotes } from "./task-notes.js";
import { toolDefinition, param } from "./features/tool-definition.js";

export const PLAN_STATUSES = ["pending", "in_progress", "done", "blocked"];
const MAX_PLAN_ITEMS = 30;
const MAX_PLAN_TEXT = 200;

export const AGENT_TOOL_DEFINITIONS = [
  toolDefinition("update_plan",
    "Show the user a checklist for a multi-step task and keep it current. Send the complete list each time (it replaces the last): one step in_progress while you work on it, done when verified, blocked when waiting on the user. ORION TURN CONTEXT repeats it.",
    {
      items: {
        type: "array",
        maxItems: MAX_PLAN_ITEMS,
        items: {
          type: "object",
          properties: {
            text: param.string("One short step."),
            status: { type: "string", enum: PLAN_STATUSES },
          },
          required: ["text", "status"],
          additionalProperties: false,
        },
      },
    }, ["items"], {
      // Subagents never get it (src/agent/subagents.js).
      subagents: false,
    }),
  toolDefinition("use_skill",
    "Load a workflow from SKILLS & WORKFLOWS when the task matches it, in the same reply as your first action " +
      "(it only reads). Its instructions are then added to the conversation for the current task.",
    { name: param.string("Skill name from the skill index.") }, ["name"], {
      // Subagents never get it (src/agent/subagents.js).
      subagents: false,
    }),
  toolDefinition("view_image",
    "Look at a PNG or JPEG image file on this computer, such as an attachment, a downloaded chart or a saved screenshot. The image is shown to you with the next step.",
    { path: param.string("Image file path.") }, ["path"]),
  toolDefinition("task_notes",
    "Keep notes for this chat: findings and decisions with their sources. ORION TURN CONTEXT shows them on every step " +
      "and they survive compaction. add appends one; remove deletes one by its number; clear empties the list.",
    {
      action: { type: "string", enum: ["add", "remove", "clear"] },
      text: param.string(`For add: one finding, at most ${MAX_NOTE_TEXT} characters.`),
      source: param.string("For add: where it came from (URL, file path, message), if any."),
      number: param.integer("For remove: the note's number as listed.", { minimum: 1 }),
    }, ["action"], {
      // Subagents never get it (src/agent/subagents.js).
      subagents: false,
    }),
  // Built-in subagents only; each agent replaces it with its loaded profiles.
  delegateTaskDefinition(),
];

export function normalizePlan(items) {
  if (!Array.isArray(items)) throw new Error("items must be an array.");
  if (items.length > MAX_PLAN_ITEMS) throw new Error(`A plan can have at most ${MAX_PLAN_ITEMS} steps.`);
  return items.map((item, index) => {
    const text = typeof item?.text === "string" ? item.text.replace(/\s+/g, " ").trim() : "";
    if (!text) throw new Error(`Step ${index + 1} needs text.`);
    if (!PLAN_STATUSES.includes(item.status)) throw new Error(`Step ${index + 1} status must be one of ${PLAN_STATUSES.join(", ")}.`);
    return { text: text.slice(0, MAX_PLAN_TEXT), status: item.status };
  });
}

export function planSummary(plan) {
  const done = plan.filter((item) => item.status === "done").length;
  return `${done}/${plan.length} done`;
}

// Validates an image file for view_image and attachments. Returns metadata
// or throws with a message the model can act on.
// Reads and validates the image once; the bytes are reused for the message.
function readImageFile(pathText) {
  const path = resolveAbsPath(pathText);
  if (isPrivateConfigFile(path)) throw new Error("Orion private configuration is not exposed to the model.");
  const stats = statSync(path);
  if (!stats.isFile()) throw new Error("Path is not a file.");
  if (stats.size > MAX_IMAGE_BYTES) throw new Error(`Image exceeds the ${MAX_IMAGE_BYTES / 1_000_000} MB limit.`);
  const bytes = readFileSync(path);
  if (bytes.length > MAX_IMAGE_BYTES) throw new Error(`Image exceeds the ${MAX_IMAGE_BYTES / 1_000_000} MB limit.`);
  const info = inspectImage(bytes);
  if (!info) throw new Error("Only PNG and JPEG images can be viewed. Convert other formats with run_shell first.");
  return { image: { path, size: bytes.length, ...info }, bytes };
}

// Where each image message's file is, so a request that leaves one out can
// say how to reopen it (src/agent/request-builder.js).
const imagePaths = new WeakMap();
export const imageMessagePath = (message) => imagePaths.get(message) ?? "";

// detail: "high" for an image the model asked for; a tool's screenshot goes
// at its model profile's imageDetail.
function imageMessage({ image, bytes }, caption, detail = "high") {
  const message = { role: "user", content: [
    { type: "text", text: caption },
    { type: "image_url", image_url: { url: `data:${image.mime};base64,${bytes.toString("base64")}`, detail } },
  ] };
  imagePaths.set(message, image.path);
  return message;
}

export function imageMessageForFile(path, caption, detail = "high") {
  return imageMessage(readImageFile(path), caption, detail);
}

// Handlers bound to one agent's state accessors.
// delegate_task is dispatched by the engine itself (src/agent/subagents.js),
// since a subagent runs inside the calling frame.
export function createAgentToolHandlers({ setPlan, findSkill, activateSkill, queueImage, getNotes = () => [], setNotes = () => {} }) {
  return {
    task_notes(args = {}) {
      try {
        const notes = updateTaskNotes(getNotes(), args);
        setNotes(notes);
        return { action: `note_${args.action === "add" ? "added" : args.action === "remove" ? "removed" : "cleared"}`, notes: notes.length };
      } catch (error) { return { error: error.message }; }
    },
    update_plan(args = {}) {
      try {
        const plan = normalizePlan(args.items);
        setPlan(plan);
        return { action: "plan_updated", steps: plan.length, progress: planSummary(plan) };
      } catch (error) { return { error: error.message }; }
    },
    use_skill(args = {}) {
      const skill = findSkill(args.name);
      if (!skill) return { error: `No skill named ${args.name}. Check the skill index.` };
      if (!allowsAutomaticUse(skill)) return { error: "This workflow starts only when the user names it. Orion loads it directly for those requests." };
      activateSkill(skill.name);
      // The request builder adds the instructions where this conversation
      // gets them (src/protocol.js, deliveries): after this result, or in
      // ORION TURN CONTEXT for a provider that may not see history.
      return { action: "skill_loaded", name: skill.name, note: "Follow its instructions for the current task." };
    },
    view_image(args = {}) {
      try {
        const file = readImageFile(args.path);
        const info = file.image;
        queueImage(imageMessage(file, `Image from view_image: ${info.path}`));
        return { action: "image_queued", path: info.path, mime_type: info.mime, width: info.width, height: info.height,
          note: "The image is attached to your next step." };
      } catch (error) { return { path: args.path, error: error.message }; }
    },
  };
}
