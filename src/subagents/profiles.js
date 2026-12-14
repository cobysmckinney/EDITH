// Subagent profiles: who Wingman can delegate to. A profile names a role, its
// instructions, which tools it gets, whether it may change anything, and its
// budget. Three ship with Wingman; users add their own as Markdown files in
// ~/.edith/subagents (see parseSubagentFile). The engine that runs them is
// src/agent/subagents.js; this module is pure data and parsing.
//
// Must not import tool-definitions.js (it imports the delegate_task
// definition from agent-tools.js, which builds it from here).
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { SUBAGENTS_DIR } from "../constants.js";

export const DEFAULT_SUBAGENT = "researcher";
export const SUBAGENT_NAME_PATTERN = /^[a-z][a-z0-9_-]{0,39}$/;

export const MAX_SUBAGENT_ROUNDS = 60;
export const MAX_SUBAGENT_TOOL_CALLS = 200;
const MAX_INSTRUCTIONS_CHARS = 8_000;
const MAX_DESCRIPTION_CHARS = 300;
const MAX_FILE_BYTES = 32_000;
const MAX_USER_SUBAGENTS = 24;

// The researcher's focused tool list. Fewer schemas keep its requests small.
const RESEARCH_TOOLS = ["web_search", "web_fetch", "read_file", "list_files", "search_files", "find_files", "file_info",
  "extract_document", "read_document_excerpt", "memory_search", "session_search"];

// tools: "read-only" (every read-only tool),
//        "all" (every tool a subagent may have), or a list of tool names.
// readOnly: the host refuses any call that could change something.
export const BUILT_IN_SUBAGENTS = Object.freeze([
  {
    name: "researcher",
    description: "Reads and researches: web search and pages, local files and documents, saved memory. Read-only. Returns findings with exact sources.",
    instructions:
      "Research and read to answer the delegated question. Prefer primary sources and the most recent " +
      "authoritative ones. Cite every finding with the exact file path or URL you actually read; never cite " +
      "from memory. Do not paste whole pages: extract what answers the task. List anything you could not " +
      "establish, and any conflicting sources, as gaps.",
    // A research finding without a source it read is dropped (report.js).
    tools: RESEARCH_TOOLS, readOnly: true, requireSources: true, maxRounds: 10, maxToolCalls: 30,
  },
  {
    name: "verifier",
    description: "Independently checks whether something is true or was done (files, settings, pages, app state on screen). Read-only. Reports what it observed.",
    instructions:
      "Independently check the claims or expected results you were given. Inspect each exact target yourself " +
      "(read the file, open the page, observe the window) and compare it with the expected result. You cannot " +
      "change anything, so never try to fix what you find. Report each check as a finding: the claim as the key, " +
      "and 'verified: ...' or 'not verified: ...' with what you observed as the value. A check you could not " +
      "perform is a gap, never a success.",
    tools: "read-only", readOnly: true, maxRounds: 10, maxToolCalls: 30,
  },
  {
    name: "worker",
    description: "Carries out a self-contained task end to end with Wingman's tools (files, shell, browser and desktop). Can make changes; every change goes through the user's usual approvals.",
    instructions:
      "Carry out the delegated task end to end: act, then check the result of each change before moving on. " +
      "Stay strictly inside the task's scope. If the task needs a decision only the user can make, or an " +
      "approval was denied, stop and report it as a gap instead of guessing or working around it. Your report " +
      "must say what you changed and what you verified; Wingman also receives the host's own record of your changes.",
    tools: "all", readOnly: false, maxRounds: 30, maxToolCalls: 100,
  },
].map((profile) => Object.freeze({ ...profile, builtIn: true })));

function text(value, limit, field) {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${field} is required.`);
  const trimmed = value.trim();
  if (trimmed.length > limit || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(trimmed)) throw new Error(`${field} is too long or contains control characters.`);
  return trimmed;
}

function bound(value, field, fallback, max) {
  if (value === undefined) return fallback;
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1 || number > max) throw new Error(`${field} must be a whole number from 1 to ${max}.`);
  return number;
}

// "---" front matter of simple "key: value" lines, then the instructions.
// A byte order mark before it (Windows PowerShell 5.1's UTF8, some editors)
// is not part of the file's text.
function splitFrontMatter(content) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(content.replace(/^\uFEFF/, ""));
  if (!match) throw new Error("Missing front matter: start the file with --- lines (description, tools, ...).");
  const fields = Object.create(null);
  for (const line of match[1].split(/\r?\n/)) {
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    const field = /^([a-z_]+)\s*:\s*(.*)$/.exec(line.trim());
    if (!field) throw new Error(`Front matter line is not "key: value": ${line.trim().slice(0, 60)}`);
    if (field[1] in fields) throw new Error(`Front matter repeats ${field[1]}.`);
    fields[field[1]] = field[2].trim();
  }
  return { fields, body: match[2] };
}

const KNOWN_FIELDS = new Set(["description", "tools", "access", "model", "max_rounds", "max_tool_calls"]);

// A user profile from ~/.edith/subagents/<name>.md:
//   ---
//   description: Drafts replies to customer emails   (required, shown to Wingman)
//   tools: read-only | all | web_search, read_file   (default read-only)
//   access: read-only | act                          (default: read-only unless
//                                                     a listed tool can change things)
//   model: gpt-5-mini                                (optional; a saved provider must serve it)
//   max_rounds: 12                                   (optional)
//   max_tool_calls: 40                               (optional)
//   ---
//   Instructions for the subagent...
// isReadOnlyTool(name) decides the default access of a listed toolset.
export function parseSubagentFile(name, content, { isReadOnlyTool = () => false } = {}) {
  if (!SUBAGENT_NAME_PATTERN.test(name)) throw new Error("File name must be lowercase letters, digits, - or _ (at most 40), starting with a letter.");
  const { fields, body } = splitFrontMatter(content);
  for (const key of Object.keys(fields)) if (!KNOWN_FIELDS.has(key)) throw new Error(`Unknown front matter field: ${key}.`);
  const description = text(fields.description, MAX_DESCRIPTION_CHARS, "description");
  const instructions = text(body, MAX_INSTRUCTIONS_CHARS, "Instructions (the text after the front matter)");
  const toolsText = fields.tools?.trim() || "read-only";
  let tools;
  if (toolsText === "read-only" || toolsText === "all") tools = toolsText;
  else {
    tools = [...new Set(toolsText.split(/[\s,]+/).filter(Boolean))];
    if (!tools.length || tools.length > 60 || !tools.every((tool) => /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(tool))) {
      throw new Error("tools must be read-only, all, or a comma-separated list of tool names.");
    }
  }
  if (fields.access !== undefined && !["read-only", "act"].includes(fields.access)) throw new Error("access must be read-only or act.");
  const readOnly = fields.access ? fields.access === "read-only"
    // A profile written for 6.4 or earlier may still list the computer tool,
    // which no longer exists; it is left out as missing, and the profile is
    // read-only as it was then.
    : tools === "read-only" ? true : tools === "all" ? false : tools.every((tool) => tool === "computer" || isReadOnlyTool(tool));
  const model = fields.model ? text(fields.model, 120, "model") : null;
  return {
    name, description, instructions, tools, readOnly, model, builtIn: false,
    maxRounds: bound(fields.max_rounds, "max_rounds", readOnly ? 10 : 30, MAX_SUBAGENT_ROUNDS),
    maxToolCalls: bound(fields.max_tool_calls, "max_tool_calls", readOnly ? 30 : 100, MAX_SUBAGENT_TOOL_CALLS),
  };
}

// Built-in profiles plus valid user profiles. A broken or clashing file is
// skipped with a warning; it never stops the others from loading.
export function readSubagentProfiles({ directory = SUBAGENTS_DIR, isReadOnlyTool } = {}) {
  const profiles = [...BUILT_IN_SUBAGENTS];
  const warnings = [];
  let files = [];
  try { files = readdirSync(directory, { withFileTypes: true }).filter((file) => file.isFile() && /\.md$/i.test(file.name)); }
  catch { return { profiles, warnings }; }
  for (const file of files.sort((a, b) => a.name.localeCompare(b.name))) {
    const name = file.name.replace(/\.md$/i, "").toLowerCase();
    if (profiles.some((profile) => profile.name === name)) {
      warnings.push(`Subagent ${file.name} skipped: ${name} is already defined${BUILT_IN_SUBAGENTS.some((profile) => profile.name === name) ? " (built in)" : ""}.`);
      continue;
    }
    if (profiles.length - BUILT_IN_SUBAGENTS.length >= MAX_USER_SUBAGENTS) {
      warnings.push(`Subagent ${file.name} skipped: at most ${MAX_USER_SUBAGENTS} personal subagents load.`);
      continue;
    }
    try {
      const path = join(directory, file.name);
      if (statSync(path).size > MAX_FILE_BYTES) throw new Error(`File exceeds ${MAX_FILE_BYTES} bytes.`);
      profiles.push({ ...parseSubagentFile(name, readFileSync(path, "utf8"), { isReadOnlyTool }), path });
    } catch (error) {
      warnings.push(`Subagent ${file.name} skipped: ${error.message}`);
    }
  }
  return { profiles, warnings };
}

// The subagent used when delegate_task names none: the researcher, or the
// first one offered when the researcher is switched off in Settings.
export function defaultProfileName(profiles) {
  return profiles.some((profile) => profile.name === DEFAULT_SUBAGENT) ? DEFAULT_SUBAGENT : profiles[0]?.name ?? DEFAULT_SUBAGENT;
}

export function findProfile(profiles, name) {
  const wanted = String(name ?? defaultProfileName(profiles)).trim().toLowerCase();
  return profiles.find((profile) => profile.name === wanted) ?? null;
}

// One line per profile, for the delegate_task description and /subagents.
export function profileLine(profile) {
  return `${profile.name} (${profile.readOnly ? "read-only" : "can make changes"}): ${profile.description}`;
}

// The delegate_task declaration for the given profiles. Its effect follows
// the chosen profile: a read-only subagent runs alongside other reads, one
// that can make changes is dispatched like any other state-changing call.
export function delegateTaskDefinition(profiles = BUILT_IN_SUBAGENTS) {
  const names = profiles.map((profile) => profile.name);
  const fallback = defaultProfileName(profiles);
  return {
    type: "function",
    effect: (args) => findProfile(profiles, args?.agent)?.readOnly === true ? "read-only" : "mutating",
    // Delegating changes nothing by itself: each call the subagent makes is
    // approved on its own. An explicit deny rule still blocks delegation.
    approval: "never",
    // No further delegation from a subagent.
    subagents: false,
    // A container for the subagent's own calls, which record their own
    // effects: never an action in the task record itself.
    evidence: false,
    function: {
      name: "delegate_task",
      description:
        "Hand a self-contained task to a subagent. It works in its own context with its own tools and returns a " +
        "structured report (findings with sources, gaps, and the host's record of any changes it made), so bulky " +
        "material and long tool sequences stay out of this conversation: reading more than two pages or one long " +
        "document goes to the researcher. Several delegate_task calls in one reply run at the same time: use that for " +
        "independent pieces of work. A subagent cannot talk to the user or see this conversation, so brief it fully in " +
        "the fields below. Its report is evidence only for what it cites; check anything you will rely on.\nSubagents:\n" + profiles.map((profile) => `- ${profileLine(profile)}`).join("\n"),
      parameters: {
        type: "object",
        properties: {
          agent: { type: "string", enum: names, description: `Which subagent to use (default ${fallback}).` },
          task: { type: "string", description: "The goal: what to do or find out." },
          context: { type: "string", description: "What is known: facts, exact paths and URLs, what was tried or ruled out." },
          constraints: { type: "string", description: "Limits: scope, what not to touch, sources to prefer." },
          report: { type: "string", description: "What the report must answer or contain." },
        },
        required: ["task"],
        additionalProperties: false,
      },
    },
  };
}
