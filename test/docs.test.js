// The manual: README.md and docs/. The command and configuration references
// are generated (scripts/build-docs.js) and must match their sources; every
// config key the code reads must be in the settings registry
// (src/settings-registry.js), which the configuration reference is built from.
// The generated docs are built for a home whose data folder has moved.
import "../scripts/docs-home.js";
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { COMMANDS } from "../src/agent/command-catalog.js";
import { SETTINGS_TABS } from "../src/desktop/renderer/settings-tabs.js";
import { SETTINGS, SETTING_GROUPS } from "../src/settings-registry.js";
import {
  ROOT, BEGIN_MARK, END_MARK, staleDocs, commandsMarkdown, configurationReference, withConfigurationReference, helpMarkdown, settingDocs,
} from "../scripts/build-docs.js";

const read = (path) => readFileSync(join(ROOT, path), "utf8").replace(/\r\n/g, "\n");
const docFiles = () => readdirSync(join(ROOT, "docs")).filter((name) => name.endsWith(".md"));
// The user guide (#758): docs/guide/*.md, indexed by docs/guide/README.md.
const guideFiles = () => readdirSync(join(ROOT, "docs", "guide")).filter((name) => name.endsWith(".md") && name !== "README.md");

test("the generated command and configuration references are up to date (npm run docs:build)", () => {
  assert.deepEqual(staleDocs().map((path) => relative(ROOT, path)), [], "run npm run docs:build and commit the result");
});

test("a new command or config key makes the generated reference stale", () => {
  const extraCommand = [...COMMANDS, { name: "/zebra", description: "x", help: "Feeds the zebra." }];
  assert.notEqual(commandsMarkdown(extraCommand), read("docs/commands.md"));
  assert.match(commandsMarkdown(extraCommand), /## `\/zebra`\n\nFeeds the zebra\./);
  const extraKey = settingDocs([...SETTINGS, { key: "ZEBRA_MODE", type: "boolean", default: false, group: "Learning", docs: "Zebras." }]);
  const withZebra = withConfigurationReference(read("docs/configuration.md"), configurationReference(extraKey));
  assert.notEqual(withZebra, read("docs/configuration.md"));
  assert.match(withZebra, /\| ZEBRA_MODE \| 0 \| 1 or 0 \|/);
  assert.match(withZebra, /### ZEBRA_MODE\n\nZebras\.\n\n\*Default: 0 · Values: 1 or 0\*/);
  // The reference follows the registry's defaults, overrides and Settings tabs.
  const reference = configurationReference();
  assert.match(reference, /### MAX_WORKING_CHATS\n[^\n]*\n[^\n]*\n\n\*Default: 8 · .*Changed in: Settings, Behavior \(Concurrent tasks\)\*/);
  assert.match(reference, /### API_URL\n[\s\S]*?Overridden by the environment variable API_URL/);
  assert.doesNotMatch(reference, /^### (?:AGENTS_ENABLED|KEEP_AWAKE|RECOVERY_ENABLED|CONFIRM_TOOLS|CONFIRM_TOOLS_SKIP)$/m);
  assert.throws(() => settingDocs([{ key: "ZEBRA_MODE", type: "boolean", default: () => true, group: "Learning", docs: "Zebras." }]), /needs docsDefault/);
  // The text around the markers is kept; losing a marker is an error.
  const page = `# Configuration\n\nIntro.\n\n${BEGIN_MARK}\nold\n${END_MARK}\n\nAfter.\n`;
  assert.equal(withConfigurationReference(page, "NEW"), `# Configuration\n\nIntro.\n\n${BEGIN_MARK}\n\nNEW\n\n${END_MARK}\n\nAfter.\n`);
  assert.throws(() => withConfigurationReference("# Configuration\n", "NEW"), /lost its markers/);
});

test("catalog help becomes Markdown: examples as code, placeholders in backticks", () => {
  assert.equal(helpMarkdown("Teach EDITH, then writes\n~/.edith/skills/<name>.md. Examples:\n  /learn the SOPs\n  /learn a page\nAfter."),
    "Teach EDITH, then writes `~/.edith/skills/<name>.md`. Examples:\n\n```\n/learn the SOPs\n/learn a page\n```\n\nAfter.");
  const commands = read("docs/commands.md");
  for (const entry of COMMANDS) assert(commands.includes(`## \`${entry.helpUsage ?? (entry.usage ? `${entry.name} ${entry.usage}` : entry.name)}\``), entry.name);
  assert.match(commands, /Terminal only/);
});

// Config keys the code reads: a property of a parsed config object
// (config.KEY, saved.KEY, readSavedConfig().KEY ...), a registry lookup
// (readSetting("KEY"), parseSetting("KEY", ...) ...), or a key written with
// saveConfig({ KEY: ... }).
const KEY_READS = [
  /\b(?:config|saved|raw|cfg|current|values|settings|readSavedConfig\(\))\??\.([A-Z][A-Z0-9_]{2,})\b/g,
  /\b(?:setting|readSetting|parseSetting|settingDefinition|settingSource|settingDefault)\(\s*["']([A-Z][A-Z0-9_]+)["']/g,
  /\bsaveConfig\(\{\s*([A-Z][A-Z0-9_]+)\s*:/g,
];
const REGISTRY = "settings-registry.js";
function sourceFiles(dir) {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (name === "dist" || name === "node_modules") return [];
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.(?:js|mjs|cjs|jsx)$/.test(name) ? [path] : [];
  });
}

test("every config key the code reads is in the settings registry, and every setting is read", () => {
  const files = sourceFiles(join(ROOT, "src")).filter((path) => !path.endsWith(REGISTRY));
  const read = new Map();
  for (const path of files) {
    const text = readFileSync(path, "utf8");
    for (const pattern of KEY_READS) for (const match of text.matchAll(pattern)) read.set(match[1], relative(ROOT, path));
  }
  const listed = new Set(SETTINGS.flatMap((entry) => [entry.key, ...(entry.aliases ?? [])]));
  const missing = [...read].filter(([key]) => !listed.has(key)).map(([key, path]) => `${key} (${path})`);
  assert.deepEqual(missing, [], "add these keys to src/settings-registry.js, then run npm run docs:build");
  const source = files.map((path) => readFileSync(path, "utf8")).join("\n");
  const unused = SETTINGS.map((entry) => entry.key).filter((key) => !new RegExp(`\\b${key}\\b`).test(source));
  assert.deepEqual(unused, [], "src/settings-registry.js lists settings nothing reads");
});

test("every setting is documented: a known group, its text, a default and values in words", () => {
  for (const entry of settingDocs()) {
    assert(SETTING_GROUPS.includes(entry.group), `${entry.key}: unknown group ${entry.group}`);
    assert(entry.values && entry.text.length && entry.text.every((paragraph) => typeof paragraph === "string" && paragraph.trim()), `${entry.key} needs docs`);
  }
  for (const group of SETTING_GROUPS) assert(SETTINGS.some((entry) => entry.group === group), `no setting is listed under ${group}`);
});

test("README.md indexes every docs file and the guide, the guide's index every guide, and the manual's local links resolve", () => {
  const readme = read("README.md");
  const index = readme.slice(readme.indexOf("## Documentation"));
  for (const name of docFiles()) assert(index.includes(`](docs/${name})`), `README.md's index lists docs/${name}`);
  assert(index.includes("](docs/guide/README.md)"), "README.md's index lists the user guide");
  const guideIndex = read("docs/guide/README.md");
  for (const name of guideFiles()) assert(guideIndex.includes(`](${name})`), `docs/guide/README.md lists ${name}`);
  const docIds = new Set(docFiles().map((name) => name.slice(0, -3)));
  for (const name of guideFiles()) assert(!docIds.has(name.slice(0, -3)), `docs/guide/${name} has the name of a docs file`);
  const pages = [["README.md", readme], ...docFiles().map((name) => [`docs/${name}`, read(`docs/${name}`)]),
    ["docs/guide/README.md", guideIndex], ...guideFiles().map((name) => [`docs/guide/${name}`, read(`docs/guide/${name}`)])];
  // GitHub's heading anchors: lower case, punctuation dropped, spaces as hyphens.
  const anchors = (text) => new Set([...text.replace(/```[\s\S]*?```/g, "").matchAll(/^#{1,6} (.+)$/gm)]
    .map(([, heading]) => heading.trim().toLowerCase().replace(/[^\p{L}\p{N} _-]/gu, "").replace(/ /g, "-")));
  for (const [page, text] of pages) {
    const base = page.includes("/") ? page.slice(0, page.lastIndexOf("/")) : ".";
    for (const [, target, anchor] of text.matchAll(/\]\(((?![a-z]+:)[^)\s#]*)(?:#([^)\s]*))?\)/g)) {
      const path = target ? join(ROOT, base, target) : join(ROOT, page);
      assert(existsSync(path), `${page} links to ${target}, which does not exist`);
      if (anchor && path.endsWith(".md")) assert(anchors(readFileSync(path, "utf8").replace(/\r\n/g, "\n")).has(anchor), `${page} links to ${target}#${anchor}, which has no such heading`);
    }
  }
  assert(readme.split("\n").length < 200, "README.md stays short; detail goes in docs/");
});

// Help shows the manual in a narrow column (#758): a paragraph or a list
// item over 1,200 characters is a wall of text there. Tables and code are
// not paragraphs.
const PARAGRAPH_LIMIT = 1200;
const LIST_ITEM = /^\s*(?:[-*+]|\d{1,3}\.)\s/;
function longParagraphs(text) {
  const prose = text.replace(/\r\n/g, "\n").replace(/```[\s\S]*?```/g, "").replace(/<!--[\s\S]*?-->/g, "");
  return prose.split(/\n\s*\n/).flatMap((block) => {
    const parts = [];
    for (const line of block.split("\n").filter((line) => !line.trimStart().startsWith("|"))) {
      if (LIST_ITEM.test(line) || !parts.length) parts.push(line.trim());
      else parts[parts.length - 1] += ` ${line.trim()}`;
    }
    return parts.filter((part) => part.length > PARAGRAPH_LIMIT);
  });
}

// The manual and the guides name Settings' tabs as the window does (#756,
// #758): "Settings, <tab>" names a tab that exists, and "Settings, <tab>,
// **<row>**" a row that is on that tab (the registry's changedIn).
test("the manual and the guides name Settings' tabs and rows where they are", () => {
  const labels = SETTINGS_TABS.map(([, label]) => label);
  const rowTab = new Map(SETTINGS.flatMap((setting) => {
    const match = /^Settings, (.+?) \((.+)\)$/.exec(setting.changedIn ?? "");
    return match ? [[match[2], match[1]]] : [];
  }));
  const pages = ["README.md", ...docFiles().map((name) => `docs/${name}`), "docs/guide/README.md", ...guideFiles().map((name) => `docs/guide/${name}`),
    ...readdirSync(join(ROOT, "docs", "releases", "unreleased")).filter((name) => name.endsWith(".md")).map((name) => `docs/releases/unreleased/${name}`)];
  const wrong = [];
  for (const page of pages) {
    for (const match of read(page).matchAll(/Settings, (?:Advanced, )?([A-Z][^\n]{0,40})/g)) {
      const tab = labels.find((label) => match[1].startsWith(label) && !/^[\w]/.test(match[1].slice(label.length)));
      if (!tab) { wrong.push(`${page}: "${match[0].slice(0, 30)}…" is not a tab`); continue; }
      const row = /^, \*\*([^*]+)\*\*/.exec(match[1].slice(tab.length))?.[1];
      if (row && rowTab.has(row) && rowTab.get(row) !== tab) wrong.push(`${page}: ${row} is in Settings, ${rowTab.get(row)}`);
    }
  }
  assert.deepEqual(wrong, []);
  assert.deepEqual(rowTab.get("Concurrent tasks"), "Behavior", "the registry names rows");
});

test("no paragraph of the manual or the guide is over 1,200 characters", () => {
  assert.deepEqual(longParagraphs(`Short.\n\n${"x".repeat(1201)}\n\n| ${"y".repeat(1300)} |\n\n\`\`\`\n${"z".repeat(1300)}\n\`\`\`\n`), ["x".repeat(1201)]);
  assert.equal(longParagraphs(`- ${"a".repeat(700)}\n- ${"b".repeat(700)}\n`).length, 0, "each list item counts on its own");
  const pages = [...docFiles().map((name) => `docs/${name}`), ...guideFiles().map((name) => `docs/guide/${name}`)];
  const long = pages.flatMap((page) => longParagraphs(read(page)).map((paragraph) => `${page}: ${paragraph.length} characters, "${paragraph.slice(0, 60)}…"`));
  assert.deepEqual(long, [], "split these paragraphs");
});

test("the manual ships with releases and leaves out what was removed", () => {
  assert.equal(existsSync(join(ROOT, "README")), false, "the man page is gone");
  const attributes = read(".gitattributes");
  assert.doesNotMatch(attributes, /^\/?(?:docs|README\.md)\S* export-ignore/m, "docs/ and README.md are part of a release");
  const manual = [read("README.md"), ...docFiles().map((name) => read(`docs/${name}`))].join("\n");
  for (const stale of ["/save-workflow", "VM checklist", "npm run bundle", "npm run dev"]) assert(!manual.includes(stale), stale);
  const scripts = JSON.parse(read("package.json")).scripts;
  assert.equal(scripts["docs:build"], "node scripts/build-docs.js");
  assert.equal(scripts.dev, undefined);
  assert.equal(scripts.bundle, undefined);
  assert.equal(existsSync(join(ROOT, ".prettierrc")), false);
  const lock = JSON.parse(read("package-lock.json"));
  assert.equal(lock.version, JSON.parse(read("package.json")).version, "package.json and package-lock.json report the same version");
});
