import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs, { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { removeTreeSync } from "../src/core/remove-tree.js";
import { join } from "node:path";
import { fixtureHome } from "./helpers/fixture-home.js";

// Modules that read ~/.edith load after HOME points at a fixture.
fixtureHome("skills-history");

const { CONFIG_DIR, SKILLS_DIR } = await import("../src/constants.js");
const { saveLearnedSkill, readSkillFile, undoSkillChange, restoreSkillVersion, skillHistory, historyVersions, archiveSkill,
  listArchivedSkills, restoreArchivedSkill, recordSkillUse, HISTORY_DIR, ARCHIVE_DIR } = await import("../src/learning/skill-store.js");
const { parseLearnedSkill, formatLearnedSkill } = await import("../src/learning/skill-file.js");
const { editSkill } = await import("../src/learning/skill-edit.js");
const { learningView, unarchiveFromDesktop } = await import("../src/desktop/learning-data.js");

beforeEach(() => {
  removeTreeSync(CONFIG_DIR);
  mkdirSync(SKILLS_DIR, { recursive: true });
});

const skill = (steps, name = "demo") => ({ name, description: "A demonstration procedure.", steps });
const create = (steps, name) => saveLearnedSkill({ skill: skill(steps, name), mode: "create" });
const update = (steps, name) => saveLearnedSkill({ skill: skill(steps, name), mode: "update" });
const historyText = (name, version) => readFileSync(join(HISTORY_DIR, name, `${version}.md`), "utf8");
// Every text the store still holds for a skill: its active file and its history.
function keptTexts(name) {
  const texts = historyVersions(name).map((version) => historyText(name, version));
  const active = readSkillFile(name);
  return [...texts, active?.raw ?? ""].join("\n=====\n");
}

// Another writer completes just before this process acquires the file lock.
function beforeNextSave(t, change) {
  const lock = join(SKILLS_DIR, "demo.md.lock");
  const write = fs.writeFileSync;
  let pending = true;
  const mock = t.mock.method(fs, "writeFileSync", (path, ...args) => {
    if (pending && path === lock) { pending = false; change(); }
    return write(path, ...args);
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
}

test("two overlapping skill saves keep both texts and allocate distinct versions", (t) => {
  create("1. original");
  beforeNextSave(t, () => update("1. from the other window"));
  assert.equal(update("1. from here").version, 3);
  assert.match(readSkillFile("demo").body, /from here/);
  assert.match(historyText("demo", 2), /other window/);
  assert.match(historyText("demo", 1), /original/);
});

test("an undo overtaken by an edit checks the notice's version again under the lock", (t) => {
  create("1. original");
  update("1. second");
  beforeNextSave(t, () => update("1. newer edit"));
  assert.throws(() => undoSkillChange("demo", 2), /changed since/);
  assert.match(readSkillFile("demo").body, /newer edit/);
  assert.match(historyText("demo", 2), /second/);
});

test("an edit checks its expected version again when the skill becomes writable", (t) => {
  create("1. original");
  beforeNextSave(t, () => update("1. saved in a second window"));
  const text = readSkillFile("demo").body.replace("1. original", "1. Read the latest report.");
  assert.throws(() => editSkill({ name: "demo", text, version: 1 }), (error) => error.reasons?.includes("stale"));
  assert.equal(readSkillFile("demo").meta.version, 2);
  assert.match(readSkillFile("demo").body, /second window/);
});

test("a failed conversion to Markdown leaves the original text file active", (t) => {
  const original = join(SKILLS_DIR, "demo.txt");
  writeFileSync(original, "Keep my procedure.");
  const rename = fs.renameSync;
  const mock = t.mock.method(fs, "renameSync", (from, to) => {
    if (to === join(SKILLS_DIR, "demo.md")) throw new Error("cannot write the replacement");
    return rename(from, to);
  });
  syncBuiltinESMExports();
  try { assert.throws(() => update("1. revised"), /cannot write the replacement/); }
  finally { mock.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(readFileSync(original, "utf8"), "Keep my procedure.");
  assert.equal(readSkillFile("demo").path, original);
});

// --- #41: version numbers after an undo ------------------------------------------------------

test("updates after an undo take new version numbers, so the undone version stays in history", () => {
  create("1. first");
  update("1. second");
  update("1. third");
  assert.equal(undoSkillChange("demo", 3).version, 2);

  const fourth = update("1. fourth");
  assert.equal(fourth.version, 4, "version 3 is taken by the undone text");
  assert.equal(fourth.previousVersion, 2);
  const fifth = update("1. fifth");
  assert.equal(fifth.version, 5);

  assert.match(historyText("demo", 3), /1\. third/, "the undone version is still there");
  for (const text of ["first", "second", "third", "fourth", "fifth"]) assert.match(keptTexts("demo"), new RegExp(`1\\. ${text}`));
  assert.deepEqual(skillHistory("demo").map((entry) => entry.version), [5, 4, 3, 2, 1]);
});

test("undo leaves a hand-written skill alone until Orion actually changes it", () => {
  for (const extension of ["md", "txt"]) {
    const name = "written-" + extension;
    const path = join(SKILLS_DIR, name + "." + extension);
    const original = "# My steps\n\nKeep the originals.\n";
    writeFileSync(path, original);
    assert.throws(() => undoSkillChange(name), /nothing to undo/i);
    assert.equal(readFileSync(path, "utf8"), original);
    assert.equal(existsSync(join(HISTORY_DIR, name)), false);
    update("1. another way", name);
    assert.equal(undoSkillChange(name, 2).version, 1);
    assert.equal(readSkillFile(name).raw, original);
    assert.throws(() => undoSkillChange(name), /nothing to undo/i);
    assert.equal(readSkillFile(name).raw, original);
  }
});

test("a missing predecessor does not turn undo into removing the current skill", () => {
  create("1. original");
  update("1. keep this");
  const current = readSkillFile("demo");
  rmSync(join(HISTORY_DIR, "demo", "1.md"));
  assert.throws(() => undoSkillChange("demo", 2), /version 1.*not in history/i);
  assert.equal(readSkillFile("demo").raw, current.raw);
  assert.deepEqual(historyVersions("demo"), []);
});

test("undo goes back to the version a change replaced, not to the number below it", () => {
  create("1. first");
  update("1. second");
  update("1. third");
  undoSkillChange("demo", 3);
  update("1. fourth");

  // Version 4 replaced version 2 (3 was undone before it was written).
  const history = skillHistory("demo");
  assert.match(history[0].diff, /^- 1\. second$/m, "the diff of version 4 is against version 2");
  assert.doesNotMatch(history[0].diff, /third/);
  const undone = undoSkillChange("demo", 4);
  assert.deepEqual({ action: undone.action, version: undone.version }, { action: "restored", version: 2 });
  assert.match(readSkillFile("demo").body, /1\. second/);
  assert.match(historyText("demo", 4), /1\. fourth/);
  // Undo again walks further back; nothing is overwritten on the way.
  assert.equal(undoSkillChange("demo", 2).version, 1);
  assert.match(readSkillFile("demo").body, /1\. first/);
  for (const text of ["first", "second", "third", "fourth"]) assert.match(keptTexts("demo"), new RegExp(`1\\. ${text}`));
});

test("a skill learned again under an undone skill's name keeps the undone text", () => {
  create("1. original");
  assert.equal(undoSkillChange("demo", 1).action, "removed");

  const again = create("1. learned again");
  assert.equal(again.version, 2, "version 1 is the undone skill");
  update("1. learned again, improved");
  update("1. improved twice");
  assert.match(historyText("demo", 1), /1\. original/);
  for (const text of ["original", "learned again", "learned again, improved", "improved twice"]) assert.match(keptTexts("demo"), new RegExp(`1\\. ${text}\\n`));

  // Undoing back to the second creation and past it removes the skill: it does
  // not bring back the unrelated skill that had the name before.
  undoSkillChange("demo", 4);
  undoSkillChange("demo", 3);
  assert.equal(readSkillFile("demo").meta.version, 2);
  assert.equal(undoSkillChange("demo", 2).action, "removed");
  assert.equal(readSkillFile("demo"), null);
  assert.match(historyText("demo", 2), /1\. learned again\n/);
});

test("a history file is never written over, even when the active file was edited by hand", () => {
  create("1. first");
  update("1. second");
  update("1. third");
  undoSkillChange("demo", 3);
  // The user edits the restored version 2 in an editor: same number, new text.
  const path = join(SKILLS_DIR, "demo.md");
  writeFileSync(path, readFileSync(path, "utf8").replace("1. second", "1. second, edited by hand"));

  const next = update("1. fourth");
  assert.match(historyText("demo", 2), /1\. second\n/, "the stored version 2 is untouched");
  assert.equal(next.previousVersion, 4, "the hand-edited text is kept under a free number");
  assert.equal(next.version, 5);
  assert.match(historyText("demo", 4), /second, edited by hand/);
  assert.equal(undoSkillChange("demo", 5).version, 4);
  assert.match(readSkillFile("demo").body, /second, edited by hand/);
});

test("skills written before versions recorded what they replaced still undo to the version below", () => {
  const meta = { origin: "learned", description: "A demonstration procedure.", learned_from: "", created: "2026-01-01T00:00:00.000Z",
    updated: "2026-01-02T00:00:00.000Z", uses: 3, successes: 2, failures: 1, last_used: "" };
  const legacy = (version, steps) => formatLearnedSkill({ ...meta, version }, `# Demo\n\n${steps}\n`).replace(/^previous:.*\n/m, "");
  mkdirSync(join(HISTORY_DIR, "demo"), { recursive: true });
  writeFileSync(join(HISTORY_DIR, "demo", "1.md"), legacy(1, "1. first"));
  writeFileSync(join(SKILLS_DIR, "demo.md"), legacy(2, "1. second"));
  assert.equal(parseLearnedSkill(legacy(2, "x")).meta.previous, null);

  // Counting a use rewrites the file; it must not invent a predecessor.
  recordSkillUse("demo", true);
  assert.equal(readSkillFile("demo").meta.previous, null);
  assert.equal(undoSkillChange("demo", 2).version, 1);
  assert.match(readSkillFile("demo").body, /1\. first/);
  assert.equal(readSkillFile("demo").meta.uses, 4);
});

test("restoring a version records what it replaced and never writes over history", () => {
  create("1. first");
  update("1. second");
  undoSkillChange("demo", 2);
  const restored = restoreSkillVersion("demo", 2);
  assert.equal(restored.version, 3);
  assert.equal(readSkillFile("demo").meta.previous, 1);
  assert.equal(undoSkillChange("demo", 3).version, 1);
  assert.deepEqual(readdirSync(join(HISTORY_DIR, "demo")).sort(), ["1.md", "2.md", "3.md"]);
  assert.match(historyText("demo", 2), /1\. second/);
});

// --- #42: more than one archived skill with the same name -----------------------------------

test("Undo from an archived skill cannot remove a new skill of the same name", () => {
  for (const name of ["original", "revised"]) {
    const first = create("1. First procedure", name);
    const archived = name === "revised" ? update("1. Revised procedure", name) : first;
    archiveSkill(name);
    const replacement = create("1. Different procedure", name);
    assert.throws(() => undoSkillChange(name, archived.version), /changed since then/);
    assert.ok(replacement.version > archived.version);
    assert.match(readSkillFile(name).body, /Different procedure/);
    assert.equal(undoSkillChange(name, replacement.version).action, "removed");
    restoreArchivedSkill(name);
    assert.equal(readSkillFile(name).meta.version, archived.version);
  }
});

test("a second archived skill with the same name is listed and can be restored", () => {
  create("1. the first demo");
  archiveSkill("demo");
  create("1. the second demo");
  const second = archiveSkill("demo");
  assert.equal(second.name, "demo");
  assert.equal(second.archivedAs, "demo.2");

  const listed = listArchivedSkills();
  assert.deepEqual(listed.map((item) => item.id).sort(), ["demo", "demo.2"]);
  assert(listed.every((item) => item.name === "demo" && item.description === "A demonstration procedure."));
  // The Skills page lists both and restores either by the name it was given.
  assert.deepEqual(learningView().archived.map((item) => item.name).sort(), ["demo", "demo.2"]);

  assert.deepEqual(unarchiveFromDesktop("demo.2"), { action: "unarchived", name: "demo" });
  assert.match(readSkillFile("demo").body, /the second demo/);
  assert.throws(() => restoreArchivedSkill("demo"), /is active/);
  assert.equal(existsSync(join(ARCHIVE_DIR, "demo.md")), true, "the other copy stays archived");

  // Archiving again takes the free number instead of replacing a copy.
  assert.equal(archiveSkill("demo").archivedAs, "demo.2");
  create("1. the third demo");
  assert.equal(archiveSkill("demo").archivedAs, "demo.3");
  assert.equal(restoreArchivedSkill("demo").name, "demo");
  assert.match(readSkillFile("demo").body, /the first demo/);
  assert.equal(update("1. the first demo, revised").version, 4, "the other archived copies still own versions 2 and 3");
});

test("copies archived under the old timestamp names are listed and restorable", () => {
  mkdirSync(ARCHIVE_DIR, { recursive: true });
  writeFileSync(join(ARCHIVE_DIR, "demo.md"), "# Demo\n\nThe first.\n");
  writeFileSync(join(ARCHIVE_DIR, "demo.1767225600000.md"), "# Demo\n\nThe second.\n");
  writeFileSync(join(ARCHIVE_DIR, "not a skill.md"), "ignored");
  writeFileSync(join(ARCHIVE_DIR, "demo.draft.md"), "ignored");
  assert.deepEqual(listArchivedSkills().map((item) => item.id).sort(), ["demo", "demo.1767225600000"]);
  assert.equal(restoreArchivedSkill("demo.1767225600000").name, "demo");
  assert.equal(readFileSync(join(SKILLS_DIR, "demo.md"), "utf8"), "# Demo\n\nThe second.\n");
});

test("archive names that are not a skill name with an optional copy number are refused", () => {
  for (const id of ["../demo", "demo.", "demo.x", "demo.1.2", ".demo", "demo.md", "", 7]) {
    assert.throws(() => restoreArchivedSkill(id), /Invalid skill name/);
    assert.throws(() => unarchiveFromDesktop(id), /Invalid skill name/);
  }
  assert.throws(() => restoreArchivedSkill("demo.2"), /is not archived/);
});
