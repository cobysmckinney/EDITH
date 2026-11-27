// The manual: README.md and docs/. The command and configuration references
// are generated (scripts/build-docs.js) and must match their sources; every
// config key the code reads must be documented, once.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { COMMANDS } from "../src/agent/command-catalog.js";
import { CONFIG_KEYS, CONFIG_GROUPS } from "../src/config-keys.js";
import {
  ROOT, BEGIN_MARK, END_MARK, staleDocs, commandsMarkdown, configurationReference, withConfigurationReference, helpMarkdown,
} from "../scripts/build-docs.js";

const read = (path) => readFileSync(join(ROOT, path), "utf8").replace(/\r\n/g, "\n");
const docFiles = () => readdirSync(join(ROOT, "docs")).filter((name) => name.endsWith(".md"));

test("the generated command and configuration references are up to date (npm run docs:build)", () => {
  assert.deepEqual(staleDocs().map((path) => relative(ROOT, path)), [], "run npm run docs:build and commit the result");
});

test("a new command or config key makes the generated reference stale", () => {
  const extraCommand = [...COMMANDS, { name: "/zebra", description: "x", help: "Feeds the zebra." }];
  assert.notEqual(commandsMarkdown(extraCommand), read("docs/commands.md"));
  assert.match(commandsMarkdown(extraCommand), /## `\/zebra`\n\nFeeds the zebra\./);
  const extraKey = [...CONFIG_KEYS, { key: "ZEBRA_MODE", group: "Learning", default: "", values: "0 or 1", settings: "", text: ["Zebras."] }];
  assert.notEqual(withConfigurationReference(read("docs/configuration.md"), configurationReference(extraKey)), read("docs/configuration.md"));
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
// (config.KEY, saved.KEY, readSavedConfig().KEY ...), setting("KEY"), or a
// key written with saveConfig({ KEY: ... }).
const KEY_READS = [
  /\b(?:config|saved|raw|cfg|current|values|settings|readSavedConfig\(\))\??\.([A-Z][A-Z0-9_]{2,})\b/g,
  /\bsetting\(\s*["']([A-Z][A-Z0-9_]+)["']/g,
  /\bsaveConfig\(\{\s*([A-Z][A-Z0-9_]+)\s*:/g,
];
function sourceFiles(dir) {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (name === "dist" || name === "node_modules") return [];
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.(?:js|mjs|cjs|jsx)$/.test(name) ? [path] : [];
  });
}

test("every config key the code reads is in src/config-keys.js, and every listed key is read", () => {
  const read = new Map();
  for (const path of sourceFiles(join(ROOT, "src"))) {
    if (path.endsWith("config-keys.js")) continue;
    const text = readFileSync(path, "utf8");
    for (const pattern of KEY_READS) for (const match of text.matchAll(pattern)) read.set(match[1], relative(ROOT, path));
  }
  const listed = new Set(CONFIG_KEYS.map((entry) => entry.key));
  const missing = [...read].filter(([key]) => !listed.has(key)).map(([key, path]) => `${key} (${path})`);
  assert.deepEqual(missing, [], "add these keys to src/config-keys.js, then run npm run docs:build");
  const source = sourceFiles(join(ROOT, "src")).filter((path) => !path.endsWith("config-keys.js")).map((path) => readFileSync(path, "utf8")).join("\n");
  const unused = [...listed].filter((key) => !new RegExp(`\\b${key}\\b`).test(source));
  assert.deepEqual(unused, [], "src/config-keys.js lists keys nothing reads");
});

test("the config key table is well formed", () => {
  const seen = new Set();
  for (const entry of CONFIG_KEYS) {
    assert.match(entry.key, /^[A-Z][A-Z0-9_]+$/);
    assert(!seen.has(entry.key), `${entry.key} is listed twice`);
    seen.add(entry.key);
    assert(CONFIG_GROUPS.includes(entry.group), `${entry.key}: unknown group ${entry.group}`);
    assert(entry.values && entry.text.length && entry.text.every((paragraph) => paragraph.trim()), `${entry.key} needs values and text`);
  }
});

test("README.md indexes every docs file, and the manual's local links resolve", () => {
  const readme = read("README.md");
  const index = readme.slice(readme.indexOf("## Documentation"));
  for (const name of docFiles()) assert(index.includes(`](docs/${name})`), `README.md's index lists docs/${name}`);
  const pages = [["README.md", readme], ...docFiles().map((name) => [`docs/${name}`, read(`docs/${name}`)])];
  // GitHub's heading anchors: lower case, punctuation dropped, spaces as hyphens.
  const anchors = (text) => new Set([...text.replace(/```[\s\S]*?```/g, "").matchAll(/^#{1,6} (.+)$/gm)]
    .map(([, heading]) => heading.trim().toLowerCase().replace(/[^\p{L}\p{N} _-]/gu, "").replace(/ /g, "-")));
  for (const [page, text] of pages) {
    const base = page.includes("/") ? "docs" : ".";
    for (const [, target, anchor] of text.matchAll(/\]\(((?![a-z]+:)[^)\s#]*)(?:#([^)\s]*))?\)/g)) {
      const path = target ? join(ROOT, base, target) : join(ROOT, page);
      assert(existsSync(path), `${page} links to ${target}, which does not exist`);
      if (anchor && path.endsWith(".md")) assert(anchors(readFileSync(path, "utf8").replace(/\r\n/g, "\n")).has(anchor), `${page} links to ${target}#${anchor}, which has no such heading`);
    }
  }
  assert(readme.split("\n").length < 200, "README.md stays short; detail goes in docs/");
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
