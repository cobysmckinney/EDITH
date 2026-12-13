import test from "node:test";
import assert from "node:assert/strict";
import { readBuiltInSkills, namedSkills, isContinuation, skillIndex } from "../src/built-in-skills.js";

// A Windows checkout, and a release built from one, has CRLF skill files.
// The skill budget counts characters, so a carriage return per line pushed a
// built-in skill out of the prompt on Windows only.
test("built-in skills load with LF line endings however the files were checked out", () => {
  for (const skill of readBuiltInSkills()) {
    assert.equal(skill.content.includes("\r"), false, `${skill.name} still has carriage returns`);
  }
});

// #785: keyword triggers misfired both ways ("app.js" chose the desktop
// skill, any slowness nothing). #792 removed them: the model chooses a
// workflow from the index with use_skill, and the host selects one itself
// only when the request names it.
const REQUESTS = [
  ["Debug this function in app.js", []],
  ["Fix the Windows update error on my PC", []],
  ["Why is my laptop slow?", []],
  ["Excel crashes when I open this workbook", []],
  ["Research Windows 11 upgrade policies and cite sources", []],
  ["Triage the support ticket queue", []],
  ["Enter the rows from this CSV into the CRM form", []],
  ["Draft replies to unread email", []],
  ["Plan a slow-paced trip to Denver", []],
  ["Use the ticket-triage skill to review this queue", ["ticket-triage"]],
  ["Use the data entry workflow for these rows", ["data-entry"]],
  ["Run my weekly review", ["weekly-review"]],
  ["Open troubleshootingguide.pdf", []],
];

test("a workflow is selected by the host only when the request names it", () => {
  const skills = readBuiltInSkills();
  for (const [request, expected] of REQUESTS) assert.deepEqual(namedSkills(skills, request), expected, request);
});

test("names and requests are matched as text, never as patterns", () => {
  const skills = [{ name: "c++ tips", content: "x" }, { name: "todo (wip", content: "y" }];
  assert.deepEqual(namedSkills(skills, "use the todo (wip and c++ tips please"), ["c++ tips", "todo (wip"]);
  assert.deepEqual(namedSkills(skills, "c tips"), []);
});

test("only an unmistakable continuation carries the workflow of the request before it", () => {
  for (const text of ["continue", "Now do the next batch", "keep going", "Please continue with the next ticket", "same workflow for these"]) {
    assert.equal(isContinuation(text), true, text);
  }
  for (const text of ["Summarize this log", "Next, check the printer", "What happens next?", ""]) assert.equal(isContinuation(text), false, text);
});

test("every built-in workflow's index line says when to use it, and the index never carries the steps", () => {
  const skills = readBuiltInSkills();
  const index = skillIndex(skills);
  for (const [at, entry] of index.entries()) {
    assert.match(entry.content, /^Use (?:to|for|when) /, entry.name);
    assert.ok(entry.content.length <= 180, entry.name);
    assert.equal(entry.selected, false);
    assert.ok(skills[at].content.length > entry.content.length * 2, entry.name);
  }
});
