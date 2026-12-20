// Structured research mode: a section of the built-in web research workflow
// (src/skills/browser-research.md), not a new tool or skill. It rests on
// mechanisms Orion already has: web_fetch for dated sources, create_artifact
// for the report, read_file to read the earlier report, schedule_task for
// repeats. These tests check the workflow's text, that every tool it names
// exists, that the workflow still fits the request's workflow budget, and that
// the refresh round trip it describes works with the real tools.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fixtureHome } from "./helpers/fixture-home.js";

const { home: fixture } = fixtureHome("structured-research");

const { readBuiltInSkills } = await import("../src/built-in-skills.js");
const { MAX_WORKFLOW_CHARS } = await import("../src/constants.js");
const { TOOL_DEFINITIONS } = await import("../src/tool-definitions.js");
const { readFileTool } = await import("../src/tools.js");
const { default: feature, createArtifactTool } = await import("../src/features/artifacts.js");
const { default: bots } = await import("../src/features/bots.js");

const skill = (name) => readBuiltInSkills().find((item) => item.name === name);
const research = () => skill("browser-research").content;
const structured = () => research().split("## Structured mode\n")[1].split("\n## ")[0];

test("structured mode asks for claim ids, source dates, freshness, conflicts and open questions", () => {
  const text = structured();
  assert.match(text, /id \(C1, C2/);
  assert.match(text, /source URL and title, source date or "undated"/);
  assert.match(text, /date you fetched it/);
  assert.match(text, /No fetched source means unavailable, never supported/);
  assert.match(text, /Never guess a date/);
  assert.match(text, /current, aging or stale/);
  assert.match(text, /Conflicts and open questions/);
  assert.match(text, /what could not be verified/);
});

test("a refresh re-reads the earlier report, fetches the sources again and is honest when it cannot compare or verify", () => {
  const text = structured();
  assert.match(text, /Open the earlier report with read_file, then web_fetch every source again; the old copy is not evidence/);
  assert.match(text, /unchanged, changed \(old to new\), newly stale, new or dropped/);
  assert.match(text, /changes since last verified run/i);
  assert.match(text, /same path and overwrite: true/);
  assert.match(text, /missing or unreadable, say there is no earlier verified run; never rebuild one from memory/);
  assert.match(text, /keep the old "Last verified" date and say the run did not verify/);
});

test("a recurring run gets a self-contained prompt and says when an unattended save was skipped", () => {
  const text = structured();
  assert.match(text, /schedule_task with a self-contained prompt: topic, criteria, path/);
  assert.match(text, /Unattended runs skip steps that need approval: if saving is skipped, put the report in the run report and say it was not saved/);
});

test("the workflow keeps its other rules and is still chosen by the same name and description", () => {
  const entry = skill("browser-research");
  assert.match(entry.description, /^Use for research/);
  assert.match(entry.content, /Orion's own browser/);
  assert.match(entry.content, /^## Verification$/m);
  assert.match(entry.content, /^## Pitfalls$/m);
  // Structured mode sits between the procedure and the pitfalls.
  assert.ok(entry.content.indexOf("## Procedure") < entry.content.indexOf("## Structured mode"));
  assert.ok(entry.content.indexOf("## Structured mode") < entry.content.indexOf("## Pitfalls"));
  assert.equal(readBuiltInSkills().length, 6, "structured mode is part of the existing workflow, not a seventh skill");
});

test("the inbox workflow points a recurring report at structured mode", () => {
  const inbox = skill("inbox-triage").content;
  assert.match(inbox, /browser-research's structured mode/);
  assert.match(inbox, /sender, subject and received date/);
  assert.match(inbox, /new, changed or resolved since the last verified one/);
  assert.match(inbox, /Unattended scheduled runs are read-only/, "the inbox workflow's read-only rule is unchanged");
});

test("both workflows still fit one request's workflow budget with room to spare", () => {
  for (const name of ["browser-research", "inbox-triage"]) {
    const section = `### Skill: ${name}\n${skill(name).content}`;
    assert.ok(section.length <= MAX_WORKFLOW_CHARS - 50, `${name} is ${section.length} characters; the budget is ${MAX_WORKFLOW_CHARS}`);
  }
});

test("every tool the research workflow names exists", () => {
  const known = new Set(TOOL_DEFINITIONS.map((definition) => definition.name ?? definition.function?.name));
  for (const definition of [...feature.definitions, ...bots.definitions]) known.add(definition.name ?? definition.function?.name);
  const named = new Set(structured().match(/\b(?:create_artifact|read_file|web_fetch|schedule_task|memory_save)\b/g));
  assert.deepEqual([...named].sort(), ["create_artifact", "memory_save", "read_file", "schedule_task", "web_fetch"]);
  for (const name of named) assert.ok(known.has(name), `${name} is a tool`);
});

test("the report is a real artifact file that a refresh reads back and replaces at the same path", async () => {
  const folder = join(fixture, "reports");
  mkdirSync(folder);
  const state = feature.createState({ ui: {} });
  const context = { state, ui: {} };
  const page = (verified, ledger) => `<!doctype html><h1>Trackers</h1><p>Last verified: ${verified}</p><table><tr><td>C1</td><td>${ledger}</td></tr></table>` +
    "<h2>Changes since last verified run</h2><p>none</p>";

  const first = await createArtifactTool({ type: "html", title: "Trackers", path: folder, html: page("2026-12-01", "Pro plan $10") }, context);
  assert.equal(first.ok, true, first.error);
  assert.equal(first.action, "artifact_created");

  // The earlier report is read back with the file tool, as the workflow says.
  const earlier = readFileTool({ path: first.path });
  assert.match(JSON.stringify(earlier), /Last verified: 2026-12-01/);
  assert.match(JSON.stringify(earlier), /Pro plan \$10/);

  // Saving over it needs overwrite: true; without it nothing changes.
  const refused = await createArtifactTool({ type: "html", title: "Trackers", path: first.path, html: page("2026-12-19", "Pro plan $12") }, context);
  assert.match(refused.error, /already exists/);
  assert.match(readFileSync(first.path, "utf8"), /2026-12-01/);

  const second = await createArtifactTool({ type: "html", title: "Trackers", path: first.path, overwrite: true, html: page("2026-12-19", "Pro plan $12") }, context);
  assert.equal(second.action, "artifact_updated", second.error);
  assert.equal(second.path, first.path);
  assert.equal(second.id, first.id, "a refresh is the same artifact, one version on");
  assert.match(readFileSync(first.path, "utf8"), /Last verified: 2026-12-19/);

  // A report that is gone is not invented: the read says so.
  const missing = readFileTool({ path: join(folder, "never-saved.html") });
  assert.match(missing.error, /ENOENT/);
});

test("the guide and release note describe only what the workflow does", () => {
  const guide = readFileSync(new URL("../docs/guide/research.md", import.meta.url), "utf8");
  assert.match(guide, /## A report you can check and refresh/);
  assert.match(guide, /Changes since last verified run/);
  assert.match(guide, /saved copy is not treated as evidence/);
  assert.match(guide, /does not verify|did not verify/);
  assert.match(guide, /skips any step that needs your approval/);
  const note = readFileSync(new URL("../docs/releases/unreleased/structured-research.md", import.meta.url), "utf8");
  assert.ok(note.length <= 600 && !/\n\s*\n/.test(note.trim()), "one paragraph, at most 600 characters");
});
