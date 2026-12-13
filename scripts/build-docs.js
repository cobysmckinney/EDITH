// Writes the generated parts of docs/: docs/commands.md from the command
// catalog (src/agent/command-catalog.js) and the command line's modes
// (src/cli-usage.js, src/data-folder-cli.js), and the key reference in
// docs/configuration.md from the settings registry (src/settings-registry.js).
// Nothing in them is written by hand, so a command or key is described in
// exactly one place.
//
//   npm run docs:build            rewrite them
//   npm run docs:build -- --check exit 1 when they are out of date
//
// test/docs.test.js runs the same check, so the suite fails until the
// generated files are rebuilt after a catalog or key change.
import "./docs-home.js";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { COMMANDS } from "../src/agent/command-catalog.js";
import { USAGE } from "../src/cli-usage.js";
import { dataFolderHelp } from "../src/data-folder-cli.js";
import { SETTINGS, SETTING_GROUPS, describeSettingRange, formatSettingValue, settingEnvNames } from "../src/settings-registry.js";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const BEGIN_MARK = "<!-- BEGIN GENERATED from src/settings-registry.js by npm run docs:build; edit that file, not this part -->";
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
    commandLineMarkdown(),
  ].join("\n\n") + "\n";
}

// The command line's modes: what `wingman --help` prints, and the data
// folder's support command.
export function commandLineMarkdown(usage = USAGE) {
  return [
    "# Command line",
    "The `wingman` command (and `edith`, its name before) runs Wingman from a terminal; in a checkout, `node src/main.js` does the same. `wingman --help` prints:",
    ["```", usage, "```"].join("\n"),
    "## `wingman data-folder [--revert | --move]`",
    dataFolderHelp(),
  ].join("\n\n");
}

const cell = (text) => String(text || "none").replace(/\|/g, "\\|");

// A registry entry's default in words: "" when it has none.
function defaultText(setting) {
  if (setting.docsDefault) return setting.docsDefault;
  if (typeof setting.default === "function") throw new Error(`${setting.key}: a computed default needs docsDefault in src/settings-registry.js.`);
  return setting.default === null || setting.default === undefined ? "" : formatSettingValue(setting, setting.default);
}

// The settings registry as the reference lists it: [{ key, group, default,
// values, settings (where the desktop app changes it), aliases, env, text }].
export function settingDocs(settings = SETTINGS) {
  return settings.map((setting) => ({
    key: setting.key,
    group: setting.group,
    default: defaultText(setting),
    values: setting.docsValues ?? describeSettingRange(setting),
    settings: setting.changedIn ?? "",
    aliases: setting.aliases ?? [],
    // The name people are shown; the older EDITH_ one is one note in the
    // reference's introduction (docs/configuration.md).
    env: settingEnvNames(setting)[0] ?? "",
    text: [].concat(setting.docs ?? []),
  }));
}

// The key reference: a table of every key, then each key under its group
// (both in the order of groups).
export function configurationReference(keys = settingDocs(), groups = SETTING_GROUPS) {
  const ordered = groups.flatMap((group) => keys.filter((entry) => entry.group === group));
  const table = ["| Key | Default | Values |", "| --- | --- | --- |",
    ...ordered.map((entry) => `| ${entry.key} | ${cell(entry.default)} | ${cell(entry.values)} |`)];
  const sections = groups.filter((group) => keys.some((entry) => entry.group === group)).map((group) => [
    `## ${group}`,
    ...keys.filter((entry) => entry.group === group).map((entry) => {
      const facts = [`Default: ${entry.default || "none"}`, `Values: ${entry.values}`,
        ...(entry.aliases?.length ? [`Old name, still read: ${entry.aliases.join(", ")}`] : []),
        ...(entry.env ? [`Overridden by the environment variable ${entry.env}`] : []),
        ...(entry.settings ? [`Changed in: ${entry.settings}`] : [])];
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
