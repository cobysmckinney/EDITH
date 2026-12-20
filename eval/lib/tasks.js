// Eval tasks: one module per task in eval/tasks/<id>.js, its starting
// workspace in eval/fixtures/<id>/ (copied, never used in place).
//
// A task module's default export:
//   id            the file name without .js (lowercase words and dashes)
//   title         one line for people reading the summary
//   prompt        what the user asks, sent as one message. {SITE} in it is
//                 the address of the task's local site (site below).
//   turns         optional: earlier messages of the same chat, sent one
//                 by one before prompt (a long chat: planted facts, filler)
//   forgetBeforePrompt   optional synthetic memory { text, marker }. Seed it
//                 before turns and forget it just before the final prompt.
//   quick         true: part of the quick check (at most QUICK_LIMIT tasks)
//   approvals     { [tool name]: "approve" | "deny" }, and "*" for the rest:
//                 the scripted answers to approval prompts. A tool the task
//                 does not name is denied, so a real model cannot change
//                 anything the task did not expect; a prompt to run as
//                 Administrator or on another computer is always denied.
//   settings      optional fixture config: CONTEXT_TOKENS, MAX_CONTEXT_CHARS,
//                 KEEP_RECENT_MESSAGES or COMPACTION; null clears the
//                 provider's (a small budget in characters forces compaction
//                 alike on every provider; a window in tokens becomes
//                 characters by each provider's measured ratio)
//   skills        optional: personal skills the run's data folder starts
//                 with, by name: eval/skills/<name>.md
//   site          true: a local website for Orion's browser, served from
//                 eval/sites/<id>/ on 127.0.0.1 (eval/lib/fixture-site.js)
//   needs         "desktop": the task uses Orion's own browser, so it runs
//                 only where the desktop runtime and a display are
//                 (eval/lib/desktop.js) and is skipped elsewhere
//   lint          { tables: false } when a Markdown table in the reply is wrong
//   check(run)    the verdicts, { [snake_case name]: boolean }; the task
//                 passes when every one is true, unless no tool ran and the
//                 reply holds tool-call or tool-result text (a tool session
//                 the model wrote as text; eval/lib/record.js runPasses).
//                 run: { reply, outcome,
//                 workspace, readFile(path), exists(path), listFiles(path),
//                 tools, approvals, skills, compactions, errors, site }
//                 (tools: [{ name, ok }] in order; approvals: [{ tool, answer }];
//                 skills: the names the model loaded with use_skill;
//                 compactions: how often the chat was compacted;
//                 errors: how many error messages the chat showed;
//                 site: { submissions: [{ path, fields }] }, forms posted)
//   falseSuccess(run, checks)  optional: true when the reply claims success
//                 it did not achieve. Default: the request ended as a
//                 success (Finished, Verified) while a check failed.
//   timeoutMs     optional limit for one run (default DEFAULT_TIMEOUT_MS)
//   dryRun        the scripted model's rounds for --dry-run: each either
//                 { tool: { name, args } } or { content }, or { stall: true }
//                 (no reply until the run is stopped: the harness's timeout
//                 test); a round may add
//                 denied: { ... } to answer differently after a denial.
//                 {WORKSPACE} in a string is replaced by the workspace path.
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const QUICK_LIMIT = 4;
export const DEFAULT_TIMEOUT_MS = 10 * 60_000;
const ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const ANSWERS = new Set(["approve", "deny"]);
export const TASK_SETTINGS = Object.freeze(["CONTEXT_TOKENS", "MAX_CONTEXT_CHARS", "KEEP_RECENT_MESSAGES", "COMPACTION"]);
const SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;

function validateRound(round, where) {
  if (!round || typeof round !== "object") throw new Error(`${where}: a round is an object.`);
  const { denied, ...rest } = round;
  const kinds = [rest.tool && typeof rest.tool.name === "string", typeof rest.content === "string", rest.stall === true];
  if (kinds.filter(Boolean).length !== 1) throw new Error(`${where}: a round is one of { tool }, { content } or { stall: true }.`);
  if (denied !== undefined) validateRound(denied, `${where} (denied)`);
}

export function validateTask(task, fileId) {
  const where = `eval task ${fileId}`;
  if (!task || typeof task !== "object") throw new Error(`${where}: the module has no default export.`);
  if (task.id !== fileId || !ID.test(task.id)) throw new Error(`${where}: id must be "${fileId}" (lowercase words and dashes).`);
  if (typeof task.title !== "string" || !task.title.trim()) throw new Error(`${where}: title is required.`);
  if (typeof task.prompt !== "string" || !task.prompt.trim()) throw new Error(`${where}: prompt is required.`);
  if (typeof task.check !== "function") throw new Error(`${where}: check(run) is required.`);
  if (task.falseSuccess !== undefined && typeof task.falseSuccess !== "function") throw new Error(`${where}: falseSuccess must be a function.`);
  // auto would let a real model change anything without a prompt.
  if (task.approvalMode !== undefined) throw new Error(`${where}: use approvals to script decisions for individual tools.`);
  for (const [tool, answer] of Object.entries(task.approvals ?? {})) {
    if (!ANSWERS.has(answer)) throw new Error(`${where}: the approval answer for ${tool} is approve or deny.`);
  }
  if (!Array.isArray(task.dryRun) || !task.dryRun.length) throw new Error(`${where}: dryRun needs at least one scripted round.`);
  task.dryRun.forEach((round, index) => validateRound(round, `${where} round ${index + 1}`));
  if (task.turns !== undefined && !(Array.isArray(task.turns) && task.turns.every((turn) => typeof turn === "string" && turn.trim()))) {
    throw new Error(`${where}: turns is a list of messages.`);
  }
  for (const key of Object.keys(task.settings ?? {})) {
    if (!TASK_SETTINGS.includes(key)) throw new Error(`${where}: settings takes ${TASK_SETTINGS.join(", ")}.`);
  }
  if (task.skills !== undefined && !(Array.isArray(task.skills) && task.skills.every((name) => SKILL_NAME.test(name)))) {
    throw new Error(`${where}: skills is a list of skill names.`);
  }
  if (task.forgetBeforePrompt !== undefined) {
    const { text, marker } = task.forgetBeforePrompt ?? {};
    if (!task.turns?.length || typeof text !== "string" || text.length > 200 ||
        typeof marker !== "string" || !/^[A-Za-z0-9-]{8,48}$/.test(marker) || !text.includes(marker) ||
        [task.prompt, ...task.turns].some(turn => turn.includes(marker))) {
      throw new Error(`${where}: forgetBeforePrompt needs earlier turns and a marker unique to the memory text.`);
    }
  }
  if (task.site !== undefined && task.site !== true) throw new Error(`${where}: site is true or left out.`);
  if (task.needs !== undefined && task.needs !== "desktop") throw new Error(`${where}: needs is "desktop" or left out.`);
  if (task.timeoutMs !== undefined && !(Number.isInteger(task.timeoutMs) && task.timeoutMs > 0)) throw new Error(`${where}: timeoutMs is a positive whole number.`);
  return task;
}

export async function loadTasks(directory) {
  const files = readdirSync(directory).filter((name) => name.endsWith(".js")).sort();
  const tasks = [];
  for (const file of files) {
    const id = file.slice(0, -3);
    const module = await import(pathToFileURL(join(directory, file)).href);
    tasks.push(validateTask(module.default, id));
  }
  if (tasks.filter((task) => task.quick).length > QUICK_LIMIT) throw new Error(`At most ${QUICK_LIMIT} tasks are marked quick.`);
  return tasks;
}

// The tasks a run uses: the named ones (in the order named), else the
// quick check's or every task.
export function selectTasks(tasks, { suite = "quick", only = [] } = {}) {
  if (only.length) {
    return only.map((id) => {
      const task = tasks.find((entry) => entry.id === id);
      if (!task) throw new Error(`No eval task named ${id}. Known: ${tasks.map((entry) => entry.id).join(", ")}.`);
      return task;
    });
  }
  return suite === "full" ? tasks : tasks.filter((task) => task.quick);
}

// The scripted answer to an approval prompt for a tool. prompt: the
// prompt's options; one to run as Administrator or on other computers is
// never approved.
export function approvalAnswer(task, toolName, prompt = {}) {
  if (prompt.elevated === true || prompt.targets !== undefined) return "deny";
  const answers = task.approvals ?? {};
  return answers[toolName] ?? answers["*"] ?? "deny";
}
