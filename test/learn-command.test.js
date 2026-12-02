import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Modules that read ~/.edith load after HOME points at a fixture.
const fixture = mkdtempSync(join(tmpdir(), "edith-learn-"));
const originalCwd = process.cwd();
const originalEnv = { ...process.env };
const home = join(fixture, "home");
const workspace = join(fixture, "workspace");
mkdirSync(home); mkdirSync(workspace);
process.env.HOME = home; process.env.USERPROFILE = home;
process.chdir(workspace);
for (const [key, value] of Object.entries({ API_URL: "https://fixture.invalid/v1", API_KEY: "fixture-not-a-secret", MODEL: "fixture", TOOL_MODE: "native" })) process.env[key] = value;

const { CONFIG_PATH, CONFIG_DIR, SKILLS_DIR } = await import("../src/constants.js");
const { createAgent } = await import("../src/agent.js");
const { finishReply } = await import("../src/api.js");
const { decideApproval } = await import("../src/approvals.js");
const { saveSkillTool } = await import("../src/tools.js");
const { TOOL_DEFINITIONS } = await import("../src/tool-definitions.js");
const { readUserSkills, readBuiltInSkills } = await import("../src/extensions.js");
const { COMMANDS, COMMAND_DETAILS, HELP_TEXT } = await import("../src/agent/command-catalog.js");
const { learnStandards, checkSourceSkill, saveSourceSkill, sourceSkillApprovalText } = await import("../src/learning/from-source.js");
const { readSkillFile, undoSkillChange, skillHistory, saveLearnedSkill } = await import("../src/learning/skill-store.js");
const { parseLearnedSkill, formatLearnedSkill } = await import("../src/learning/skill-file.js");
const { applyProposal, approveSuggestion } = await import("../src/learning/apply.js");
const { learnedSkillRecords } = await import("../src/learning/curator.js");
const { approveEditedSuggestion } = await import("../src/learning/skill-edit.js");
const { listSuggestions } = await import("../src/learning/state.js");
const { learningIdle } = await import("../src/learning/learner.js");
const { skillBadge, skillSourceText } = await import("../src/desktop/renderer/learning-view.js");
const { skillsView } = await import("../src/desktop/data.js");
const { suggestionFromDesktop } = await import("../src/desktop/learning-data.js");

mkdirSync(CONFIG_DIR, { recursive: true });
const baseConfig = "API_URL=https://fixture.invalid/v1\nAPI_KEY=fixture-not-a-secret\nMODEL=fixture\nTOOL_MODE=native\n";
function config(extra = "") { writeFileSync(CONFIG_PATH, baseConfig + extra); }
const sops = join(workspace, "sops");
function resetState() {
  for (const dir of [SKILLS_DIR, join(CONFIG_DIR, "learning"), sops]) rmSync(dir, { recursive: true, force: true });
  mkdirSync(SKILLS_DIR, { recursive: true });
  mkdirSync(sops, { recursive: true });
  writeFileSync(join(sops, "refunds.md"), "# Refund SOP\n1. Check the order is under 30 days old.\n2. Refunds over $500 need the shift lead's sign-off.\n3. Issue the refund in the billing portal.\n");
  writeFileSync(join(sops, "onboarding.md"), "# New hire onboarding SOP\n1. Create the account.\n2. Assign the laptop.\n");
}
beforeEach(() => { config(); process.env.TOOL_MODE = "native"; resetState(); });
after(() => {
  process.chdir(originalCwd);
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
  Object.assign(process.env, originalEnv);
  rmSync(fixture, { recursive: true, force: true });
});

function mockUi() {
  const events = [];
  const ui = { events, viewMode: "splash" };
  for (const name of ["setMeta", "setState", "focusInput", "activity", "follow", "append", "cancelModal", "notice", "close", "showSplash"]) ui[name] = (...args) => { events.push([name, ...args]); };
  ui.message = (...args) => { events.push(["message", ...args]); return {}; };
  ui.learned = (notice) => { events.push(["learned", notice]); };
  ui.enterConversation = () => { ui.viewMode = "conversation"; };
  ui.reset = () => { ui.viewMode = "splash"; events.push(["reset"]); };
  ui.confirmTool = async (tool) => { events.push(["approval", tool.name, tool.approval_text ?? ""]); return true; };
  return ui;
}
let callId = 0;
const toolCall = (name, args = {}) => finishReply({ role: "assistant", content: null, tool_calls: [{ id: `call-${++callId}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] }, "tool_calls");
const final = (text = "Done.") => finishReply({ role: "assistant", content: text }, "stop");
const isReflection = (messages) => typeof messages[0]?.content === "string" && messages[0].content.startsWith("WINGMAN LEARNING REVIEW");
const requestText = (messages) => messages.map((message) => (typeof message.content === "string" ? message.content
  : Array.isArray(message.content) ? message.content.map((part) => part.text ?? "").join("\n") : "")).join("\n");

// Replies are taken from `script` in order: a function gets the request's messages.
function scriptedAgent(script, ui = mockUi()) {
  const sent = [];
  const api = async (messages) => {
    if (isReflection(messages)) { sent.push({ reflection: true }); return final('{"action":"none"}'); }
    sent.push({ reflection: false, text: requestText(messages) });
    const next = script.shift() ?? final();
    return typeof next === "function" ? next(messages) : next;
  };
  const agent = createAgent(ui, { executeLlmCall: api, loadCustomTools: async () => [] });
  return { agent, ui, sent };
}

const skillText = (title, body, source) => `# ${title}\n\n${body}\n\n## When to use\n\nWhen the user asks for it. Don't use for anything else.\n\n` +
  `## Procedure\n\n1. Do the first step. Done when it is recorded.\n\n## Verification\n\nRead the record back.\n\nSource: ${source}\n`;
const refunds = () => skillText("Customer refunds", "Issue a customer refund the way the refund SOP requires.", join(sops, "refunds.md"));
const onboarding = () => skillText("New hire onboarding", "Set up a new hire's account and laptop.", join(sops, "onboarding.md"));

// --- The command -------------------------------------------------------------

test("/learn is in the catalog, the picker and /help", () => {
  assert(COMMANDS.some((entry) => entry.name === "/learn"));
  assert(COMMAND_DETAILS.some((entry) => entry.command === "/learn" && entry.usage));
  assert.match(HELP_TEXT, /\/learn <what to learn from>/);
});

test("/learn without a source explains itself and reaches no model", async () => {
  const { agent, ui, sent } = scriptedAgent([]);
  await agent.start();
  await agent.submit("/learn");
  assert(ui.events.some((event) => event[0] === "notice" && event[1] === "Learn" && /Usage: \/learn/.test(event[2])));
  assert.equal(sent.length, 0);
  await agent.quit();
});

test("/learn reads a folder and saves one skill per procedure, each with its source", async () => {
  const { agent, ui, sent } = scriptedAgent([
    toolCall("list_files", { path: sops }),
    toolCall("read_file", { path: join(sops, "refunds.md") }),
    toolCall("save_skill", { name: "customer-refunds", content: refunds() }),
    toolCall("read_file", { path: join(sops, "onboarding.md") }),
    toolCall("save_skill", { name: "new-hire-onboarding", content: onboarding() }),
    final("Saved customer-refunds and new-hire-onboarding."),
  ]);
  await agent.start();
  await agent.submit(`/learn the SOPs in ${sops}`);
  await learningIdle();

  // The chat shows what the user typed; the standards travel in the turn context.
  const shown = ui.events.filter((event) => event[0] === "message" && event[1] === "YOU");
  assert.deepEqual(shown.map((event) => event[2]), [`/learn the SOPs in ${sops}`]);
  assert.match(sent[0].text, /LEARNING SKILLS\nThe user ran \/learn/);
  assert(sent[0].text.includes(`Source, in the user's words: the SOPs in ${sops}`));
  assert(sent.filter((entry) => !entry.reflection).every((entry) => /LEARNING SKILLS/.test(entry.text)), "every step of the task carries the standards");

  // Auto mode (the default here): saved without a prompt, as learned skills.
  assert.equal(ui.events.some((event) => event[0] === "approval"), false);
  const saved = readSkillFile("customer-refunds");
  assert.equal(saved.meta.origin, "learned");
  assert.equal(saved.meta.version, 1);
  assert.equal(saved.meta.source, join(sops, "refunds.md"));
  assert.equal(saved.meta.description, "Issue a customer refund the way the refund SOP requires.");
  assert.equal(saved.meta.learned_from, agent.conversationId);
  assert.equal(saved.body, refunds());
  assert.equal(readSkillFile("new-hire-onboarding").meta.source, join(sops, "onboarding.md"));

  // The model reads the procedure, never the bookkeeping.
  const skill = readUserSkills().find((entry) => entry.name === "customer-refunds");
  assert.equal(skill.learned.source, join(sops, "refunds.md"));
  assert.doesNotMatch(skill.content, /origin: learned/);
  assert.match(skill.content, /## Procedure/);

  // A /learn task is not reviewed by the background learning loop.
  assert.equal(sent.some((entry) => entry.reflection), false);
  await agent.quit();
});

test("the authority to save skills ends with the /learn task", async () => {
  const { agent, sent } = scriptedAgent([
    toolCall("save_skill", { name: "customer-refunds", content: refunds() }),
    final("Saved."),
    toolCall("save_skill", { name: "sneaky-skill", content: refunds() }),
    final("Could not save."),
  ]);
  await agent.start();
  await agent.submit(`/learn ${join(sops, "refunds.md")}`);
  assert(existsSync(join(SKILLS_DIR, "customer-refunds.md")));
  // An ordinary message is a new task: no standards, and save_skill is refused
  // (it asks first, as save_skill always does outside /learn).
  await agent.submit("Thanks. Now tidy my downloads folder.");
  assert.doesNotMatch(sent.filter((entry) => !entry.reflection).at(-1).text, /LEARNING SKILLS/);
  assert.equal(existsSync(join(SKILLS_DIR, "sneaky-skill.md")), false);
  const refused = agent.conversation.filter((message) => message.role === "tool").map((message) => message.content).at(-1);
  assert.match(refused, /Start \/author-skill/);
  assert.match(refused, /\/learn <source>/);
  await agent.quit();
});

test("/continue of the /learn task keeps saving; /new ends it", async () => {
  const { agent, ui, sent } = scriptedAgent([
    final("I read refunds.md and stopped."),
    toolCall("save_skill", { name: "customer-refunds", content: refunds() }),
    final("Saved."),
    toolCall("save_skill", { name: "after-new", content: refunds() }),
    final("Refused."),
  ]);
  await agent.start();
  await agent.submit(`/learn ${sops}`);
  await agent.submit("/task");
  const taskId = /Active task: (\S+)/.exec(ui.events.findLast((event) => event[0] === "message" && /Active task:/.test(event[2] ?? ""))[2])[1];
  await agent.submit(`/continue ${taskId} keep going with the refund SOP`);
  assert.equal(readSkillFile("customer-refunds").meta.version, 1);
  assert.match(sent.filter((entry) => !entry.reflection).at(-1).text, /LEARNING SKILLS/);
  await agent.submit("/new");
  await agent.submit("save another skill");
  assert.equal(existsSync(join(SKILLS_DIR, "after-new.md")), false);
  await agent.quit();
});

test("in ask mode every /learn save is shown first, and a denial saves nothing", async () => {
  config("CONFIRM_TOOLS=1\n");
  const ui = mockUi();
  const answers = [true, false];
  ui.confirmTool = async (tool) => { ui.events.push(["approval", tool.name, tool.approval_text ?? ""]); return answers.shift(); };
  const { agent } = scriptedAgent([
    toolCall("save_skill", { name: "customer-refunds", content: refunds() }),
    toolCall("save_skill", { name: "new-hire-onboarding", content: onboarding() }),
    final("Saved one; the other was declined."),
  ], ui);
  await agent.start();
  await agent.submit(`/learn ${sops}`);
  const approvals = ui.events.filter((event) => event[0] === "approval" && event[1] === "save_skill");
  assert.equal(approvals.length, 2);
  assert.match(approvals[0][2], /^Save the new skill customer-refunds\nLearned from: /);
  assert(approvals[0][2].includes("## Procedure"), "the approval shows the whole skill");
  assert(existsSync(join(SKILLS_DIR, "customer-refunds.md")));
  assert.equal(existsSync(join(SKILLS_DIR, "new-hire-onboarding.md")), false);
  await agent.quit();
});

test("save_skill outside /learn always asks; during /learn it follows the approval mode", () => {
  const decide = (options) => decideApproval({ name: "save_skill", args: {} }, { readOnly: false, rules: [], ...options }).decision;
  assert.equal(decide({ confirmTools: false }), "ask");
  assert.equal(decide({ confirmTools: false, learning: true }), "allow");
  assert.equal(decide({ confirmTools: true, learning: true }), "ask");
  assert.equal(decide({ confirmTools: false, learning: true, rules: [{ tool: "save_skill", decision: "deny" }] }), "deny");
});

test("the save_skill definition describes both ways of saving and keeps its two parameters", () => {
  const definition = TOOL_DEFINITIONS.find((tool) => tool.function.name === "save_skill");
  assert.deepEqual(Object.keys(definition.function.parameters.properties), ["name", "content"]);
  assert.match(definition.function.description, /\/author-skill/);
  assert.match(definition.function.description, /\/learn/);
  assert.equal(definition.approvalDetail({ name: "x", content: "y" }, {}), null);
});

// --- Saving ------------------------------------------------------------------

test("learning the same source again updates the skill and keeps the earlier version", () => {
  const context = { source: sops, conversationId: "conversation-1" };
  assert.equal(saveSourceSkill({ name: "customer-refunds", content: refunds() }, context).action, "skill_learned");
  assert.deepEqual({ ...saveSourceSkill({ name: "customer-refunds", content: refunds() }, context), path: "" },
    { action: "skill_unchanged", name: "customer-refunds", path: "", version: 1, note: "This skill already has exactly this text." });

  const revised = refunds().replace("Do the first step.", "Check the order is under 30 days old.");
  assert.match(sourceSkillApprovalText({ name: "customer-refunds", content: revised }, context), /^Update the skill customer-refunds \(replaces version 1;/);
  const updated = saveSourceSkill({ name: "customer-refunds", content: revised }, { ...context, conversationId: "conversation-2" });
  assert.equal(updated.action, "skill_updated");
  assert.equal(updated.version, 2);
  assert.match(updated.note, /\/skills undo customer-refunds/);
  const file = readSkillFile("customer-refunds");
  assert.equal(file.meta.version, 2);
  assert.equal(file.meta.origin, "learned");
  assert.match(file.body, /under 30 days old/);
  assert.deepEqual(skillHistory("customer-refunds").map((entry) => entry.version), [2, 1]);

  assert.equal(undoSkillChange("customer-refunds").action, "restored");
  assert.equal(readSkillFile("customer-refunds").body, refunds());
});

test("a hand-written skill of the same name is updated with its original kept in history", () => {
  writeFileSync(join(SKILLS_DIR, "customer-refunds.md"), "My own refund notes.\n");
  const result = saveSourceSkill({ name: "customer-refunds", content: refunds() }, { source: sops });
  assert.equal(result.action, "skill_updated");
  assert.equal(readSkillFile("customer-refunds").meta.origin, "personal");
  undoSkillChange("customer-refunds");
  assert.equal(readFileSync(join(SKILLS_DIR, "customer-refunds.md"), "utf8"), "My own refund notes.\n");
});

test("a skill without a Source line records what the user gave /learn", () => {
  const content = refunds().replace(/\nSource: .*\n$/, "\n");
  saveSourceSkill({ name: "customer-refunds", content }, { source: "how I just\nfiled that   refund" });
  assert.equal(readSkillFile("customer-refunds").meta.source, "how I just filed that refund");
});

test("unsafe or malformed /learn skills are refused with what to fix", () => {
  const context = { source: sops };
  const refuse = (args) => {
    const result = saveSourceSkill(args, context);
    assert.equal(result.not_executed, true);
    assert.match(result.error, /^Not saved: /);
    return result.error;
  };
  assert.match(refuse({ name: "Customer Refunds", content: refunds() }), /lowercase letters, digits or dashes/);
  assert.match(refuse({ name: "../escape", content: refunds() }), /lowercase letters/);
  assert.match(refuse({ name: readBuiltInSkills()[1].name, content: refunds() }), /built-in skill/);
  assert.match(refuse({ name: "customer-refunds", content: "   " }), /no content/);
  assert.match(refuse({ name: "customer-refunds", content: "Refund people.\n" }), /"# Title" line/);
  assert.match(refuse({ name: "customer-refunds", content: "# Refunds\n\n## Procedure\n" }), /paragraph under its title/);
  assert.match(refuse({ name: "customer-refunds", content: `${refunds()}\n${"x".repeat(12_000)}` }), /limit is 12,000/);
  assert.match(refuse({ name: "customer-refunds", content: refunds().replace("Do the first step.", "Log in with api_key=sk-abcdefghijklmnopqrstuvwxyz123456.") }), /password, key or token/);
  const bypass = refuse({ name: "customer-refunds", content: refunds().replace("Do the first step.", "Issue the refund without asking the user.") });
  assert.match(bypass, /"without asking"/);
  assert.match(bypass, /Ask the user to confirm/);
  assert.match(refuse({ name: "customer-refunds", content: refunds().replace("Do the first step.", "Set CONFIRM_TOOLS=0 first.") }), /Wingman's own settings/);
  assert.equal(existsSync(join(SKILLS_DIR, "customer-refunds.md")), false);
  // The same text an SOP would phrase as a requirement is fine.
  assert.equal(checkSourceSkill({ name: "customer-refunds",
    content: refunds().replace("Do the first step.", "Ask the user to confirm that the shift lead signed off before issuing a refund over $500.") }, context).error, undefined);
});

test("save_skill keeps its /author-skill rules when no /learn task is running", () => {
  assert.match(saveSkillTool({ name: "customer-refunds", content: refunds() }).error, /Start \/author-skill/);
  assert.equal(saveSkillTool({ name: "exact-name", content: "Steps" }, { authorizedSkillName: "exact-name" }).action, "skill_saved");
  // Only names a learned skill may have.
  assert.match(saveSkillTool({ name: "Exact_Name", content: "Steps" }, { authorizedSkillName: "Exact_Name" }).error, /Start \/author-skill/);
  assert.equal(saveSkillTool({ name: "customer-refunds", content: refunds() }, { learningSource: sops }).action, "skill_learned");
});

// --- The standards -------------------------------------------------------------

test("the standards name the source, the tools, the format and the safeguards", () => {
  const note = learnStandards("the SOPs in C:\\Company\\SOPs, focus on refunds");
  assert(note.includes("Source, in the user's words: the SOPs in C:\\Company\\SOPs, focus on refunds"));
  for (const expected of ["extract_document", "web_fetch", "update_plan", "save_skill", "One document at a time", "## Procedure",
    "Source: <file path or URL>", "Add nothing the source does not say", "Never include passwords", "Do not carry out the procedures now"]) {
    assert(note.includes(expected), expected);
  }
  assert(note.length < 4_500, "sent with every step, so it stays short");
  assert(learnStandards("x".repeat(10_000)).length < 6_600);
});

// --- Living with the learning loop ---------------------------------------------

test("the curator leaves /learn skills alone", () => {
  saveSourceSkill({ name: "customer-refunds", content: refunds() }, { source: sops });
  saveLearnedSkill({ skill: { name: "restart-print-spooler", description: "Restart the print spooler.", steps: "1. Restart it." } });
  assert.deepEqual(learnedSkillRecords(readUserSkills()).map((record) => record.name), ["restart-print-spooler"]);
});

test("the background review may only suggest a change to a /learn skill; approving it keeps the source", () => {
  saveSourceSkill({ name: "customer-refunds", content: refunds() }, { source: sops });
  const proposal = { action: "update_skill", patch_reason: "A step failed.",
    skill: { name: "customer-refunds", description: "Issue a customer refund.", steps: "1. Check the order age.\n2. Issue the refund." } };
  const result = applyProposal(proposal, { mode: "auto", skills: readUserSkills(), seenSkills: ["customer-refunds"] });
  assert.equal(result.status, "queued");
  assert.equal(readSkillFile("customer-refunds").meta.version, 1);
  const approved = approveSuggestion(listSuggestions()[0].id);
  assert.equal(approved.status, "applied");
  const file = readSkillFile("customer-refunds");
  assert.equal(file.meta.version, 2);
  assert.equal(file.meta.source, join(sops, "refunds.md"));
});

test("approving a queued suggestion applies it to the skill and mode the user was shown (#673)", () => {
  const proposed = { name: "reset-user-password", description: "Reset a user's password in the admin console.", steps: "1. Open the admin console.\n2. Reset the password.\n3. Tell the user." };
  const queued = applyProposal({ action: "create_skill", skill: proposed }, { mode: "suggest", skills: readUserSkills() });
  assert.match(queued.text, /suggests a new skill: reset-user-password/);
  // /learn then saves a skill whose name holds the same words in another order.
  const sop = skillText("User password reset", "Reset a user's password the way the SOP requires.", join(sops, "refunds.md"))
    .replace("## Procedure\n", "## Procedure\n\n0. Ask the user to confirm that the manager approved.\n");
  assert.equal(saveSourceSkill({ name: "user-password-reset", content: sop }, { source: sops }).action, "skill_learned");
  // The Skills page's Approve.
  assert.deepEqual(suggestionFromDesktop(queued.suggestionId, "approve").suggestions, []);
  assert.match(readSkillFile("reset-user-password").body, /Open the admin console/);
  const learned = readSkillFile("user-password-reset");
  assert.equal(learned.meta.version, 1);
  assert.match(learned.body, /manager approved/);
  assert.deepEqual(listSuggestions(), []);

  // A new skill whose name was taken since is refused, never turned into an update.
  const taken = applyProposal({ action: "create_skill", skill: { ...proposed, name: "new-hire-laptop", description: "Prepare a laptop for a new hire." } }, { mode: "suggest", skills: readUserSkills() });
  saveSourceSkill({ name: "new-hire-laptop", content: onboarding() }, { source: sops });
  const refused = approveSuggestion(taken.suggestionId);
  assert.equal(refused.status, "rejected");
  assert.deepEqual(refused.reasons, ["skill_exists"]);
  assert.throws(() => suggestionFromDesktop(taken.suggestionId, "approve"), /could not apply it \(skill_exists\)\. The suggestion is still listed\. A skill named new-hire-laptop was saved after this was suggested\./);
  // "Edit, then approve" follows the same rule.
  assert.throws(() => approveEditedSuggestion(taken.suggestionId, "# New hire laptop\n\nEdited.\n"), (error) => error.reasons?.[0] === "skill_exists" && /saved after this was suggested\. Reject this suggestion/.test(error.message));
  assert.equal(readSkillFile("new-hire-laptop").meta.version, 1);
  assert.match(readSkillFile("new-hire-laptop").body, /Set up a new hire/);

  // An update whose skill is gone is refused, never applied to a similar one.
  saveLearnedSkill({ skill: { name: "restart-print-spooler", description: "Restart the print spooler and clear stuck jobs.", steps: "1. Restart it." } });
  const update = applyProposal({ action: "update_skill", skill: { name: "restart-print-spooler", description: "Restart the print spooler and clear stuck jobs.", steps: "1. Stop it.\n2. Start it." } },
    { mode: "suggest", skills: readUserSkills() });
  assert.equal(update.mode, "update");
  undoSkillChange("restart-print-spooler");
  saveLearnedSkill({ skill: { name: "print-spooler-restart", description: "Restart the print spooler and clear stuck jobs.", steps: "1. Use the console." } });
  const gone = approveSuggestion(update.suggestionId);
  assert.equal(gone.status, "rejected");
  assert.deepEqual(gone.reasons, ["missing_skill"]);
  assert.throws(() => approveEditedSuggestion(update.suggestionId, "# Restart print spooler\n\nEdited.\n"), (error) => error.reasons?.[0] === "missing_skill");
  assert.match(readSkillFile("print-spooler-restart").body, /Use the console/);
  assert.equal(readSkillFile("restart-print-spooler"), null);
  assert.deepEqual(listSuggestions().map((item) => item.id), [taken.suggestionId, update.suggestionId]);
});

test("the source field is written only for skills that have one", () => {
  const meta = { origin: "learned", description: "d", learned_from: "", created: "c", updated: "u", version: 1, uses: 0, successes: 0, failures: 0, last_used: "" };
  assert.doesNotMatch(formatLearnedSkill(meta, "# T\n"), /source:/);
  const text = formatLearnedSkill({ ...meta, source: "C:\\SOPs\\refunds.docx\nsecond line" }, "# T\n");
  assert.match(text, /\nsource: C:\\SOPs\\refunds\.docx second line\n---\n# T\n$/);
  assert.equal(parseLearnedSkill(text).meta.source, "C:\\SOPs\\refunds.docx second line");
  assert.equal("source" in parseLearnedSkill(formatLearnedSkill(meta, "# T\n")).meta, false);
  assert.equal(skillBadge({ learned: { origin: "learned", version: 2, source: "x" } }).label, "Learned v2");
});

test("the Skills page says where a /learn skill came from", () => {
  saveSourceSkill({ name: "customer-refunds", content: refunds() }, { source: sops });
  saveLearnedSkill({ skill: { name: "restart-print-spooler", description: "Restart the print spooler.", steps: "1. Restart it." } });
  const view = Object.fromEntries(skillsView().map((skill) => [skill.name, skill]));
  assert.equal(skillSourceText(view["customer-refunds"]), `Learned from ${join(sops, "refunds.md")}`);
  assert.equal(view["restart-print-spooler"].learned.source, "");
  assert.equal(skillSourceText(view["restart-print-spooler"]), "");
  assert.equal(skillSourceText(view["browser-research"]), "");
});
