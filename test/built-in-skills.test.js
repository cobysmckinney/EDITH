import test from "node:test";
import assert from "node:assert/strict";
import { readBuiltInSkills } from "../src/built-in-skills.js";

// A Windows checkout, and a release built from one, has CRLF skill files.
// The skill budget counts characters, so a carriage return per line pushed a
// built-in skill out of the prompt on Windows only.
test("built-in skills load with LF line endings however the files were checked out", () => {
  for (const skill of readBuiltInSkills()) {
    assert.equal(skill.content.includes("\r"), false, `${skill.name} still has carriage returns`);
  }
});
