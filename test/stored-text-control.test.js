// A memory or skill holding a control character the stores read as damage is
// refused when it is saved, so a save never leaves a file the next read sets
// aside together with its .bak (#989).
import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, readdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const fixture = mkdtempSync(join(tmpdir(), "wingman-stored-text-"));
const originalEnv = { ...process.env };
const home = join(fixture, "home");
mkdirSync(home);
process.env.HOME = home; process.env.USERPROFILE = home;

const { CONFIG_DIR, MEMORY_DIR, SKILLS_DIR } = await import("../src/constants.js");
const { saveMemory, readMemory, listMemories } = await import("../src/memory.js");
const { saveSkillText, saveLearnedSkill, readSkillFile, HISTORY_DIR } = await import("../src/learning/skill-store.js");
const { checkSkillText, checkSkillSafety, checkMemorySafety } = await import("../src/learning/safety.js");
const { holdsControlCharacters } = await import("../src/plain-text.js");

beforeEach(() => {
  rmSync(CONFIG_DIR, { recursive: true, force: true });
  mkdirSync(SKILLS_DIR, { recursive: true });
});
after(() => {
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
  Object.assign(process.env, originalEnv);
  rmSync(fixture, { recursive: true, force: true });
});

const TERMINAL = "Build output: \x1b[32mOK\x1b[0m";
const setAside = (folder) => (existsSync(folder) ? readdirSync(folder).filter((name) => name.includes(".unreadable-")) : []);

test("the predicate is the readers' class: C0 except tab, line feed, form feed and carriage return", () => {
  for (const code of [0x00, 0x07, 0x08, 0x0b, 0x0e, 0x1b, 0x1f]) assert.equal(holdsControlCharacters(`a${String.fromCharCode(code)}b`), true, code.toString(16));
  for (const text of ["plain", "tab\there", "lines\r\nand\nform\ffeed", "", undefined]) assert.equal(holdsControlCharacters(text), false, JSON.stringify(text));
});

test("memory: an update with terminal escapes is refused and the saved memory stays readable", () => {
  saveMemory({ name: "build-status", description: "How the build went", content: "Build passed." });
  assert.throws(() => saveMemory({ name: "build-status", description: "How the build went", content: TERMINAL }), /control characters/);
  assert.equal(readMemory("build-status")?.content, "Build passed.");
  assert.equal(listMemories().length, 1);
  assert.deepEqual(setAside(MEMORY_DIR), []);
});

test("memory: a new memory with a control character is refused and nothing is written", () => {
  assert.throws(() => saveMemory({ name: "beep", description: "A bell", content: "ring\x07" }), /control characters/);
  assert.equal(readMemory("beep"), null);
  assert.equal(existsSync(join(MEMORY_DIR, "beep.md")), false);
});

test("memory: tab, carriage return and form feed still save and read back", () => {
  saveMemory({ name: "layout", description: "Spacing", content: "a\tb\r\nc\fd" });
  assert.equal(readMemory("layout")?.content, "a\tb\r\nc\fd");
});

test("memory: the learning checks name the reason", () => {
  assert.deepEqual(checkMemorySafety({ name: "x", description: "y", content: TERMINAL }), { ok: false, reasons: ["control_characters"] });
  assert.equal(checkMemorySafety({ name: "x", description: "y", content: "fine" }).ok, true);
});

test("skill: saving text with terminal escapes is refused before history or the file is written", () => {
  saveSkillText({ name: "deploy", description: "Deploys", body: "# Deploy\n\nDeploys the site.\n" });
  assert.throws(() => saveSkillText({ name: "deploy", description: "Deploys", body: `# Deploy\n\n${TERMINAL}\n`, mode: "update" }), /control characters/);
  const kept = readSkillFile("deploy");
  assert.match(kept.raw, /Deploys the site\./);
  assert.equal(kept.meta.version, 1);
  assert.equal(existsSync(join(HISTORY_DIR, "deploy")), false, "no history entry for a refused save");
  assert.deepEqual(setAside(SKILLS_DIR), []);
});

test("skill: a learned skill with a control character is refused and nothing is written", () => {
  assert.throws(() => saveLearnedSkill({ skill: { name: "ring", description: "Rings", steps: "1. Ring\x07" }, mode: "create" }), /control characters/);
  assert.equal(readSkillFile("ring"), null);
});

test("skill: the safety checks name the reason", () => {
  assert.deepEqual(checkSkillText(`# Deploy\n\n${TERMINAL}\n`).reasons, ["control_characters"]);
  assert.ok(checkSkillSafety({ name: "ring", description: "Rings", steps: "1. Ring\x07" }).reasons.includes("control_characters"));
  assert.equal(checkSkillText("# Deploy\n\nDeploys\tthe site.\r\n").ok, true);
});
