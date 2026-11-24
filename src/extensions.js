import { validateToolSchema } from "./tool-schema.js";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { SKILLS_DIR, TOOLS_DIR, MAX_SKILLS_CHARS, TOOL_NAME_PATTERN } from "./constants.js";
import { TOOL_DEFINITIONS } from "./tool-definitions.js";
import { ensureExtensionDirs, normalizeGuidance } from "./config.js";
import { readBuiltInSkills } from "./built-in-skills.js";
import { parseSkillMetadata } from "./skill-metadata.js";
import { parseLearnedSkill } from "./learning/skill-file.js";

// Skills that ship with EDITH. Always active; no install step.
export { readBuiltInSkills };

const BUILT_IN_SKILL_NAMES = new Set(
  readBuiltInSkills().map((skill) => skill.name.toLowerCase()),
);

// ES module imports are cached by URL, so editing a file in ~/.edith/tools used
// to have no effect until EDITH restarted. Each module is imported with its
// modification time in the query string, which reloads it exactly once per
// change instead of accumulating a new module instance on every request.
const toolModuleCache = new Map();

async function importToolModule(fullPath) {
  const modified = statSync(fullPath).mtimeMs;
  const cached = toolModuleCache.get(fullPath);
  if (cached && cached.modified === modified) return cached.module;

  const moduleUrl = `${pathToFileURL(fullPath).href}?mtime=${modified}`;
  const module = await import(moduleUrl);
  toolModuleCache.set(fullPath, { modified, module });
  return module;
}

// refreshExtensions() re-reads skills on every tool round of every turn (a
// long agentic turn can be 100+ rounds), but the directory listing itself is
// cheap (stat-only) and almost never changes mid-turn. What's expensive is
// re-reading and re-normalizing file content, so that part is cached per
// file, keyed by mtime — correct even for an in-place edit with no rename,
// unlike a coarser directory-mtime gate would be.
const skillFileCache = new Map();

export function readUserSkills() {
  ensureExtensionDirs();
  const skills = [];
  const seen = new Set();
  try {
    const files = readdirSync(SKILLS_DIR, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const file of files) {
      if (!file.isFile()) continue;
      if (!/\.(md|txt)$/i.test(file.name)) continue;
      const fullPath = join(SKILLS_DIR, file.name);
      // The old computer-use installer copied SKILL.md here. The skill is
      // built in now, so a leftover copy is skipped instead of injected twice.
      const name = file.name.replace(/\.(md|txt)$/i, "");
      if (BUILT_IN_SKILL_NAMES.has(name.toLowerCase())) continue;
      seen.add(fullPath);
      try {
        const mtime = statSync(fullPath).mtimeMs;
        const cached = skillFileCache.get(fullPath);
        if (cached && cached.mtime === mtime) {
          skills.push(cached.skill);
          continue;
        }
        const content = readFileSync(fullPath, "utf8");
        // Learned skills carry provenance and usage counts in front matter;
        // only the procedure itself reaches the model.
        const learned = parseLearnedSkill(content);
        const parsed = parseSkillMetadata(learned.body);
        const skill = { name, filename: file.name, path: fullPath,
          ...parsed, content: normalizeGuidance(parsed.content),
          ...(learned.meta ? { description: parsed.description || learned.meta.description, learned: learned.meta } : {}) };
        skillFileCache.set(fullPath, { mtime, skill });
        skills.push(skill);
      } catch {}
    }
  } catch {}
  for (const cachedPath of skillFileCache.keys()) {
    if (!seen.has(cachedPath)) skillFileCache.delete(cachedPath);
  }
  return skills;
}

export function buildSkillsPromptContext(skills) {
  if (!skills || !skills.length) return "";
  let combined = "\n\nSKILLS & WORKFLOWS (built in, plus ~/.edith/skills)\n";
  combined += "Use a workflow only when its task matches the user's request or the user names it. " +
    "Skills describe procedures, not new tools or proof of execution. Their time/action limits " +
    "are instructions to follow, not host-enforced timers. The user's current authorization " +
    "and instructions govern what may be changed.\n\n";
  let omitted = 0;
  // Selected workflows get the budget first, regardless of filename order.
  const prioritized = [...skills.filter((skill) => skill.selected),
    ...skills.filter((skill) => !skill.selected)];
  for (const skill of prioritized) {
    const section = `### Skill: ${skill.name}\n${skill.content}\n\n`;
    if (combined.length + section.length > MAX_SKILLS_CHARS - 100) {
      omitted++;
      continue;
    }
    combined += section;
  }
  if (omitted) combined += `[${omitted} workflows omitted to keep within the skill budget.]\n`;
  return combined;
}

export async function loadCustomTools() {
  ensureExtensionDirs();
  const customTools = [];
  // Retired compatibility tombstone: old approvals must not authorize a new custom tool.
  const names = new Set([...TOOL_DEFINITIONS.map((tool) => tool.function.name), "microsoft_graph"]);
  try {
    const files = readdirSync(TOOLS_DIR, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const file of files) {
      if (!file.isFile()) continue;
      if (!/\.(m?js)$/i.test(file.name)) continue;
      const fullPath = join(TOOLS_DIR, file.name);
      try {
        const mod = await importToolModule(fullPath);
        const toolDef = mod.default || mod;
        if (!toolDef || typeof toolDef !== "object") continue;
        const fn = toolDef.function || toolDef;
        const name = Object.hasOwn(fn, "name") ? fn.name : file.name.replace(/\.(m?js)$/i, "");
        if (typeof name !== "string" || !TOOL_NAME_PATTERN.test(name)) {
          throw new Error("Invalid custom tool name: use 1-64 ASCII letters, digits, underscores; start with a letter or underscore.");
        }
        if (names.has(name) || Object.hasOwn(Object.prototype, name)) {
          throw new Error(`Duplicate, reserved, or built-in custom tool name: ${name}.`);
        }
        const effect = toolDef.effect ?? "mutating";
        if (!["read-only", "mutating"].includes(effect)) throw new Error(`Invalid effect for ${name}: use read-only or mutating.`);
        const description = fn.description || "Custom user tool in ~/.edith/tools";
        const parameters = fn.parameters || { type: "object", properties: {}, additionalProperties: true };
        validateToolSchema(parameters);
        const execute = typeof toolDef.execute === "function"
          ? toolDef.execute
          : typeof mod.execute === "function"
            ? mod.execute
            : () => ({ error: "Custom tool does not implement execute(args)." });

        names.add(name);
        customTools.push({
          effect,
          definition: {
            type: "function",
            effect,
            function: {
              name,
              description,
              parameters,
            },
          },
          name,
          execute,
          filename: file.name,
          path: fullPath,
        });
      } catch (err) {
        customTools.push({
          name: file.name,
          filename: file.name,
          path: fullPath,
          error: err.message,
        });
      }
    }
  } catch {}
  return customTools;
}
