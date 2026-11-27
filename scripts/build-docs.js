// Writes the generated parts of docs/: docs/commands.md from the command
// catalog (src/agent/command-catalog.js) and the key reference in
// docs/configuration.md from src/config-keys.js. Nothing in them is written by
// hand, so a command or key is described in exactly one place.
//
//   npm run docs:build            rewrite them
//   npm run docs:build -- --check exit 1 when they are out of date
//
// test/docs.test.js runs the same check, so the suite fails until the
// generated files are rebuilt after a catalog or key change.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { COMMANDS } from "../src/agent/command-catalog.js";
import { CONFIG_GROUPS, CONFIG_KEYS } from "../src/config-keys.js";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const BEGIN_MARK = "<!-- BEGIN GENERATED from src/config-keys.js by npm run docs:build; edit that file, not this part -->";
export const END_MARK = "<!-- END GENERATED -->";

// A word holding <placeholder> goes in backticks, or Markdown reads it as HTML.
function codeWords(text) {
  return text.replace(/(^|\s)([^\s`]*<[^\s>]+>[^\s`]*?)([.,;:)]?)(?=\s|$)/g, (_, space, word, tail) => `${space}\`${word}\`${tail}`);
}

// A catalog help text as Markdown: lines indented two spaces are examples
// (a code block); the rest, wrapped by hand, is one paragraph.
export function helpMarkdown(help) {
  const out = [];
  let prose = [], code = [];
  const flushProse = () => { if (prose.length) out.push(codeWords(prose.join(" "))); prose = []; };
  const flushCode = () => { if (code.length) out.push(["```", ...code, "```"].join("\n")); code = []; };
  for (const line of help.split("\n")) {
    if (/^ {2}\S/.test(line)) { flushProse(); code.push(line.slice(2)); }
    else { flushCode(); prose.push(line.trim()); }
  }
  flushProse(); flushCode();
  return out.join("\n\n");
}

const commandHeading = (entry) => entry.helpUsage ?? (entry.usage ? `${entry.name} ${entry.usage}` : entry.name);

export function commandsMarkdown(commands = COMMANDS) {
  const sections = commands.map((entry) => {
    const notes = [];
    if (entry.aliases?.length) notes.push(`Also typed as ${entry.aliases.map((alias) => `\`${alias}\``).join(" or ")}.`);
    if (entry.desktop === false) notes.push("Terminal only: the desktop app has a control for this instead.");
    return [`## \`${commandHeading(entry)}\``, helpMarkdown(entry.help), ...(notes.length ? [`*${notes.join(" ")}*`] : [])].join("\n\n");
  });
  return [
    "# Commands",
    "<!-- Generated from src/agent/command-catalog.js by npm run docs:build; edit the catalog, not this file. -->",
    "Type a command in a chat's message box (desktop) or at the prompt (terminal). In the desktop app, " +
      "type `/` to see them, everyday ones first, with what each takes. `/help` shows this list in the app.",
    ...sections,
  ].join("\n\n") + "\n";
}

const cell = (text) => String(text || "none").replace(/\|/g, "\\|");

// The key reference: a table of every key, then each key under its group.
export function configurationReference(keys = CONFIG_KEYS, groups = CONFIG_GROUPS) {
  const table = ["| Key | Default | Values |", "| --- | --- | --- |",
    ...keys.map((entry) => `| ${entry.key} | ${cell(entry.default)} | ${cell(entry.values)} |`)];
  const sections = groups.filter((group) => keys.some((entry) => entry.group === group)).map((group) => [
    `## ${group}`,
    ...keys.filter((entry) => entry.group === group).map((entry) => {
      const facts = [`Default: ${entry.default || "none"}`, `Values: ${entry.values}`, ...(entry.settings ? [`Changed in: ${entry.settings}`] : [])];
      return [`### ${entry.key}`, ...entry.text.map(codeWords), `*${facts.join(" · ")}*`].join("\n\n");
    }),
  ].join("\n\n"));
  return ["## All keys", table.join("\n"), ...sections].join("\n\n");
}

const normalize = (text) => text.replace(/\r\n/g, "\n");

// docs/configuration.md with its generated part rebuilt. The text around the
// markers is written by hand and kept.
export function withConfigurationReference(text, reference = configurationReference()) {
  const source = normalize(text);
  const begin = source.indexOf(BEGIN_MARK), end = source.indexOf(END_MARK);
  if (begin < 0 || end < begin) throw new Error(`docs/configuration.md lost its markers: keep "${BEGIN_MARK}" and "${END_MARK}" around the generated part.`);
  return `${source.slice(0, begin + BEGIN_MARK.length)}\n\n${reference}\n\n${source.slice(end)}`;
}

// [{ path, content }] for every generated file, from the files in root.
export function generatedDocs(root = ROOT) {
  const configuration = join(root, "docs", "configuration.md");
  return [
    { path: join(root, "docs", "commands.md"), content: commandsMarkdown() },
    { path: configuration, content: withConfigurationReference(readFileSync(configuration, "utf8")) },
  ];
}

// The generated files whose text on disk differs (line endings aside).
export function staleDocs(root = ROOT) {
  return generatedDocs(root).filter(({ path, content }) => {
    try { return normalize(readFileSync(path, "utf8")) !== content; } catch { return true; }
  }).map(({ path }) => path);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--check")) {
    const stale = staleDocs();
    if (stale.length) {
      console.error(`Out of date: ${stale.join(", ")}. Run npm run docs:build.`);
      process.exit(1);
    }
    console.log("Generated docs are up to date.");
  } else {
    for (const { path, content } of generatedDocs()) writeFileSync(path, content);
    console.log("Wrote docs/commands.md and the key reference in docs/configuration.md.");
  }
}
