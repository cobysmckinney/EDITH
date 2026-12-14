// Skills are named for people (#753): a title and a plain one-line summary,
// from the skill's own front matter or first lines, worked out locally.
import test from "node:test";
import assert from "node:assert/strict";
import { readBuiltInSkills } from "../src/built-in-skills.js";
import { skillDisplay } from "../src/skill-display.js";
import { formatLearnedSkill, parseLearnedSkill, skillDisplayFields, SKILL_DISPLAY_LIMITS } from "../src/learning/skill-file.js";
import { checkSkillText } from "../src/learning/safety.js";

const { skillTitle, skillIdText, skillSummaryText, skillsBriefText, filterSkills } = await import("../src/desktop/renderer/learning-view.js");

test("every built-in skill has its own title and plain summary", () => {
  const skills = readBuiltInSkills();
  assert.ok(skills.length > 0);
  for (const skill of skills) {
    const { title, summary } = skill.display ?? {};
    assert.ok(title && title.length <= SKILL_DISPLAY_LIMITS.title, `${skill.name} has no title`);
    assert.ok(summary && summary.length <= SKILL_DISPLAY_LIMITS.summary, `${skill.name} has no summary`);
    assert.notEqual(title, skill.name, `${skill.name}'s title is only its id`);
    assert.equal(skillDisplay(skill).title, title);
    assert.equal(skillDisplay(skill).summary, summary);
  }
  const titles = skills.map(skill => skill.display.title);
  assert.equal(new Set(titles).size, titles.length, "two built-in skills share a title");
});

test("a skill's title and summary fall back to its first heading, name, description and first paragraph", () => {
  assert.deepEqual(skillDisplay({ name: "month-end", description: "Close the month.", content: "# Month end close\n\nOpen the ledger." }),
    { title: "Month end close", summary: "Close the month." });
  assert.deepEqual(skillDisplay({ name: "month-end", description: "", content: "Open the ledger and reconcile.\n\nThen report." }),
    { title: "month-end", summary: "Open the ledger and reconcile." });
  // The heading is read after front matter and a metadata block, never inside them.
  const learned = "---\norigin: learned\ndescription: Close the month.\n---\n# Month end close\n\nOpen the ledger.\n";
  assert.equal(skillDisplay({ name: "month-end", description: "Close the month.", content: learned }).title, "Month end close");
  const metadata = "```edith-skill-metadata\n{\"version\": 1}\n```\n# Month end close\nOpen the ledger.\n";
  assert.equal(skillDisplay({ name: "month-end", content: metadata }).title, "Month end close");
  assert.equal(skillDisplay({ name: "month-end", content: "Text\n# Later heading\n" }).title, "month-end");
  assert.deepEqual(skillDisplay({ name: "empty", content: "" }), { title: "empty", summary: "" });
});

test("title and summary given in the skill file win, and are kept to one bounded line", () => {
  const text = "---\ntitle: Close the books\nsummary: Reconciles the ledger at month end.\n---\n# Month end close\n";
  assert.deepEqual(skillDisplayFields(text), { title: "Close the books", summary: "Reconciles the ledger at month end." });
  assert.deepEqual(skillDisplay({ name: "month-end", description: "Model text", content: text, display: skillDisplayFields(text) }),
    { title: "Close the books", summary: "Reconciles the ledger at month end." });
  assert.deepEqual(skillDisplayFields("# No front matter\ntitle: not this\n"), { title: "", summary: "" });
  assert.deepEqual(skillDisplayFields(null), { title: "", summary: "" });
  const long = skillDisplayFields(`---\ntitle: ${"t".repeat(200)}\nsummary: ${"s".repeat(400)}\n---\n`);
  assert.ok(long.title.length <= SKILL_DISPLAY_LIMITS.title);
  assert.ok(long.summary.length <= SKILL_DISPLAY_LIMITS.summary);
});

test("a learned skill keeps a title and summary someone added when Wingman rewrites it", () => {
  const text = "---\norigin: learned\ndescription: Close the month.\nversion: 2\ntitle: Close the books\nsummary: Reconciles the ledger.\n---\n# Month end\n\nSteps.\n";
  const { meta, body } = parseLearnedSkill(text);
  assert.equal(meta.title, "Close the books");
  assert.equal(meta.summary, "Reconciles the ledger.");
  const rewritten = formatLearnedSkill({ ...meta, uses: 3 }, body);
  assert.match(rewritten, /^title: Close the books$/m);
  assert.match(rewritten, /^summary: Reconciles the ledger\.$/m);
  // Wingman writes neither field itself.
  const plain = formatLearnedSkill({ origin: "learned", description: "Close the month." }, "Steps.\n");
  assert.doesNotMatch(plain, /^(title|summary):/m);
});

test("the safety checks accept a skill whose front matter has a title and summary", () => {
  const text = "---\ntitle: Close the books\nsummary: Reconciles the ledger at month end.\n---\n# Month end close\n\n1. Open the ledger.\n";
  assert.deepEqual(checkSkillText(text), { ok: true, reasons: [] });
});

test("the Skills page shows the title, the id only when the title does not say it, and a summary", () => {
  const built = { name: "browser-research", title: "Web research", summary: "Answers a question from sources.", description: "Model text" };
  assert.equal(skillTitle(built), "Web research");
  assert.equal(skillIdText(built), "browser-research");
  assert.equal(skillSummaryText(built), "Answers a question from sources.");
  assert.equal(skillIdText({ name: "inbox-triage", title: "Inbox triage" }), "");
  // A view from an older main (or a recording) has neither: the id and description.
  const old = { name: "month-end", description: "Close the month." };
  assert.equal(skillTitle(old), "month-end");
  assert.equal(skillIdText(old), "");
  assert.equal(skillSummaryText(old), "Close the month.");
  assert.deepEqual(filterSkills([built, old], "web research").map(skill => skill.name), ["browser-research"]);
});

test("the welcome brief counts the user's own skills, or offers to browse them", () => {
  assert.deepEqual(skillsBriefText(0), { title: "Browse skills", detail: "Workflows Wingman can follow" });
  assert.deepEqual(skillsBriefText(undefined), { title: "Browse skills", detail: "Workflows Wingman can follow" });
  assert.deepEqual(skillsBriefText(1), { title: "1 skill of your own", detail: "Browse skills" });
  assert.deepEqual(skillsBriefText(4), { title: "4 skills of your own", detail: "Browse skills" });
});
