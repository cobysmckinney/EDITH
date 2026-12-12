import test from "node:test";
import assert from "node:assert/strict";
import { readBuiltInSkills, skillsForTask } from "../src/built-in-skills.js";
import { buildRequestMessages } from "../src/protocol.js";
import { TOOL_DEFINITIONS } from "../src/tool-definitions.js";
import { MAX_WORKFLOW_CHARS } from "../src/constants.js";

// A Windows checkout, and a release built from one, has CRLF skill files.
// The skill budget counts characters, so a carriage return per line pushed a
// built-in skill out of the prompt on Windows only.
test("built-in skills load with LF line endings however the files were checked out", () => {
  for (const skill of readBuiltInSkills()) {
    assert.equal(skill.content.includes("\r"), false, `${skill.name} still has carriage returns`);
  }
});

// #785: keyword triggers misfired both ways ("app.js" chose the desktop
// skill, "Windows update" the desktop skill, any slowness nothing). Expected
// selections, the same with and without Wingman's own browser. #828 removes
// the computer-use skill; its rows then expect only the workflows.
const SELECTIONS = [
  ["Debug this function in app.js", ["troubleshooting"]],
  ["Fix the Windows update error on my PC", ["troubleshooting"]],
  ["Open Outlook and check my calendar", ["computer-use"]],
  ["Why is my laptop slow?", ["troubleshooting"]],
  ["My computer keeps freezing", ["computer-use", "troubleshooting"]],
  ["Excel crashes when I open this workbook", ["troubleshooting"]],
  ["The printer won't print", ["troubleshooting"]],
  ["Outlook won't start", ["computer-use", "troubleshooting"]],
  ["I won't be in on Friday; let Sam know", []],
  ["Install the Windows Terminal app", ["computer-use"]],
  ["Close the Settings window", ["computer-use"]],
  ["Rename app.config to app.config.bak", []],
  ["Research Windows 11 upgrade policies and cite sources", ["browser-research"]],
  ["Triage the support ticket queue", ["ticket-triage"]],
  ["Enter the rows from this CSV into the CRM form", ["data-entry"]],
  ["Run my weekly review", ["weekly-review"]],
  ["Write a Python script to rename photos", []],
  ["Repair the broken links in README.md", ["troubleshooting"]],
  ["Draft replies to unread email", ["inbox-triage"]],
  ["Plan a slow-paced trip to Denver", []],
];

test("built-in workflows are selected by what the task is, not by a stray word", () => {
  const skills = readBuiltInSkills();
  for (const ownBrowser of [false, true]) {
    for (const [prompt, expected] of SELECTIONS) {
      const selected = skillsForTask(skills, prompt, { ownBrowser }).filter((skill) => skill.selected).map((skill) => skill.name);
      assert.deepEqual(selected, expected, `${ownBrowser ? "desktop" : "terminal"}: ${prompt}`);
    }
  }
});

// The full text of the workflows a request carries (computer-use aside: it
// is outside the budget until #828 removes it).
// The turn context comes last; the skill index before it lists summaries only.
const turnContext = (messages) => { const text = messages.at(-1).content; return text.slice(text.lastIndexOf("WINGMAN TURN CONTEXT")); };

function workflowChars(messages) {
  const section = turnContext(messages);
  return section.split(/\n(?=### Skill: |\[Workflow )/).filter((part) => part.startsWith("### Skill: ") && !part.startsWith("### Skill: computer-use"))
    .reduce((sum, part) => sum + part.length, 0);
}

test("no request carries more than 6k characters of selected workflow text", () => {
  const skills = readBuiltInSkills();
  const request = (content, activeSkills = []) => buildRequestMessages({ history: [{ role: "user", content }], mode: "native",
    skills, toolDefinitions: TOOL_DEFINITIONS, turnState: { activeSkills } });
  for (const [prompt] of SELECTIONS) assert.ok(workflowChars(request(prompt)) <= MAX_WORKFLOW_CHARS, prompt);
  // Two workflows selected: the first fits, the second is named, not sent.
  const both = request("Fix the import of rows from this CSV into the form");
  assert.ok(workflowChars(both) <= MAX_WORKFLOW_CHARS);
  assert.match(turnContext(both), /### Skill: data-entry/);
  assert.match(turnContext(both), /\[Workflow troubleshooting omitted to stay within the workflow budget; load it with use_skill/);
  // A workflow the model loaded with use_skill comes before a keyword match.
  const loaded = request("Fix the import of rows from this CSV into the form", ["troubleshooting"]);
  assert.match(turnContext(loaded), /### Skill: troubleshooting/);
  assert.doesNotMatch(turnContext(loaded), /### Skill: data-entry/);
  // A personal workflow that could never fit is read once from its file.
  const long = { name: "month-end", content: "# Month end\n\n" + "Step. ".repeat(2_000), path: "/home/u/.edith/skills/month-end.md" };
  const personal = buildRequestMessages({ history: [{ role: "user", content: "Use month-end now" }], mode: "native",
    skills: [...skills, long], toolDefinitions: TOOL_DEFINITIONS, turnState: {} });
  assert.match(turnContext(personal), /\[Workflow month-end is too long to include in every step; read it once from \/home\/u\/\.edith\/skills\/month-end\.md with read_file/);
  assert.equal(workflowChars(personal), 0);
});
