// Release notes written for people who use Wingman (#730).
//
// A pull request with a change people will notice adds a fragment,
// docs/releases/unreleased/<slug>.md: one short paragraph for people who use
// Wingman (plain text, no heading, at most MAX_FRAGMENT_CHARS; <slug> is
// lowercase letters, digits and hyphens). Fragments never conflict, and the
// writing is done as the change is made.
//
// - A stable's notes are docs/releases/<X.Y>.md (docs/releases/<X.Y.Z>.md for
//   a fix release): `assemble` writes it from the fragments and deletes them,
//   and the release pull request carries the result, edited as needed. Its
//   text without the title line is the manifest's notes (Settings, Updates,
//   "What's new"); the whole file is the GitHub release's body. A stable
//   without it is refused.
// - A beta's notes are the fragments added since the channel's last release,
//   then the commit subjects, leaving out Test:, CI:, Merge and Release ones.
//
//   node scripts/release-notes.js check                  read every fragment; fails on a bad one
//   node scripts/release-notes.js assemble [<version>]   write docs/releases/<X.Y>.md (default: the line package.json names)
//   node scripts/release-notes.js path [<version>]       print that file's path
//   node scripts/release-notes.js body --channel stable|beta --version <v> [--since <commit>]
//                                                        print the GitHub release's body (Markdown);
//                                                        --since: the commit the channel served before
//   node scripts/release-notes.js pr-check <base> [<head>]   CI: warn when a renderer or feature change adds no fragment
//
// Node.js only (no npm packages): CI and the release workflow run it as is.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
export const RELEASES_DIRECTORY = "docs/releases";
export const FRAGMENTS_DIRECTORY = `${RELEASES_DIRECTORY}/unreleased`;
export const MAX_FRAGMENT_CHARS = 600;
// What GitHub accepts as a release's body.
export const GITHUB_BODY_CHARS = 125_000;
const FRAGMENT_NAME = /^[a-z0-9][a-z0-9-]*\.md$/;
// Files in the fragments folder that are not fragments.
const NOT_FRAGMENTS = new Set(["README.md"]);
// Changes people notice: the desktop's renderer and the feature modules.
const USER_VISIBLE = [/^src\/desktop\/renderer\//, /^src\/features\//];

// Whether a repository path is a fragment's.
export function isFragmentPath(path) {
  const name = posix.basename(path);
  return posix.dirname(path) === FRAGMENTS_DIRECTORY && !NOT_FRAGMENTS.has(name) && name.endsWith(".md");
}

// { slug, text } of one fragment: its lines joined into one paragraph.
// Throws, naming the file, when it is not one.
export function parseFragment(name, content) {
  const fail = (why) => { throw new Error(`${FRAGMENTS_DIRECTORY}/${name}: ${why}`); };
  if (!FRAGMENT_NAME.test(name)) fail("name it <slug>.md, with lowercase letters, digits and hyphens");
  const lines = String(content).replace(/^﻿/, "").split(/\r?\n/).map((line) => line.trim());
  while (lines.length && !lines.at(-1)) lines.pop();
  while (lines.length && !lines[0]) lines.shift();
  if (!lines.length) fail("it is empty: write a short paragraph for people who use Wingman");
  if (lines.some((line) => line.startsWith("#"))) fail("a fragment has no heading: the notes file has its own");
  if (lines.includes("")) fail("write one paragraph, with no blank lines");
  const text = lines.join(" ").replace(/^[-*] +/, "");
  if (text.length > MAX_FRAGMENT_CHARS) fail(`it is ${text.length} characters; keep it to a short paragraph (at most ${MAX_FRAGMENT_CHARS})`);
  return { slug: name.slice(0, -3), text };
}

// The fragments in a folder on disk, by name.
export function readFragments(directory = join(root, FRAGMENTS_DIRECTORY)) {
  if (!existsSync(directory)) return [];
  return readdirSync(directory).filter((name) => name.endsWith(".md") && !NOT_FRAGMENTS.has(name)).sort()
    .map((name) => parseFragment(name, readFileSync(join(directory, name), "utf8")));
}

function stableVersion(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(version));
  if (!match) throw new Error(`${version} is not a stable version (X.Y.Z): only a stable has a release notes file.`);
  return match.slice(1).map(Number);
}

// "27.1" for 27.1.0, "27.1.1" for a fix release.
export function versionLabel(version) {
  const [major, minor, patch] = stableVersion(version);
  return patch ? `${major}.${minor}.${patch}` : `${major}.${minor}`;
}

// The stable's notes file, from the repository's root.
export const notesFile = (version) => `${RELEASES_DIRECTORY}/${versionLabel(version)}.md`;

// The stable a package.json version leads to: next names the coming line
// ("27.1.0-beta"), whose stable is its first release (27.1.0).
export const stableOfPackageVersion = (version) => String(version).replace(/[-+].*$/, "");

const listItems = (fragments) => fragments.map((fragment) => `- ${fragment.text}`).join("\n");

// The notes file with the fragments added: a new one has the title line, an
// existing one (assembled before, perhaps edited) gets them at its end.
export function assembleNotes(version, fragments, existing = null) {
  if (existing !== null) return `${existing.replace(/\s+$/, "")}\n${listItems(fragments)}\n`;
  return `# Wingman ${versionLabel(version)}\n\n${listItems(fragments)}\n`;
}

// A notes file's text with LF line ends and no byte-order mark.
const normalized = (fileText) => String(fileText).replace(/^﻿/, "").replace(/\r\n/g, "\n");

// A stable manifest's notes: the file without its title line. Installed
// copies refuse a manifest whose notes are longer than limit.
export function manifestNotes(fileText, path, limit) {
  const text = normalized(fileText).replace(/^# [^\n]*\n/, "").trim();
  if (!text) throw new Error(`${path} has no notes.`);
  if (text.length > limit) throw new Error(`${path} is ${text.length} characters; a manifest's notes may have at most ${limit}. Shorten it.`);
  return text;
}

// The stable's notes file as committed at HEAD (git: git(...args), which
// returns stdout and throws when git fails). Refused when it is missing.
export function stableNotesFile(version, git) {
  const path = notesFile(version);
  if (!git("ls-tree", "--name-only", "HEAD", "--", path)) {
    throw new Error(`Stable ${version} needs its release notes in ${path}, committed. Run node scripts/release-notes.js assemble, edit the file for people who use Wingman, and commit it with the deleted fragments.`);
  }
  return { path, text: git("show", `HEAD:${path}`) };
}

// The stable's manifest notes from HEAD's committed notes file.
export function stableNotes(version, git, limit) {
  const { path, text } = stableNotesFile(version, git);
  return manifestNotes(text, path, limit);
}

// Commit subjects people who use Wingman do not need to read.
export const isInternalSubject = (subject) => /^(test|tests|ci)\s*:/i.test(subject) || /^(merge|release)\b/i.test(subject);

// A beta's notes: the fragments first, then the subjects people would read,
// cut to limit with "…and N more". One entry is given as it is.
export function betaNotes({ fragments, subjects, limit }) {
  const entries = [...fragments.map((fragment) => fragment.text), ...subjects.filter((subject) => !isInternalSubject(subject))];
  if (entries.length === 1) return entries[0].slice(0, limit);
  const lines = [];
  for (const [index, entry] of entries.entries()) {
    const line = `- ${entry}`;
    if ([...lines, line].join("\n").length > limit - 40) { lines.push(`- …and ${entries.length - index} more`); break; }
    lines.push(line);
  }
  return lines.join("\n");
}

const gitLines = (text) => text.split("\n").map((line) => line.trim()).filter(Boolean);

function isAncestor(git, commit) {
  try { git("merge-base", "--is-ancestor", commit, "HEAD"); return true; } catch { return false; }
}

// A beta's notes for HEAD. previousCommit: the commit the channel serves now
// (its fragments and subjects are left out), or null.
function betaNotesAtHead({ previousCommit, git, limit }) {
  const since = previousCommit && isAncestor(git, previousCommit) ? previousCommit : null;
  const atHead = new Set(gitLines(git("ls-tree", "--name-only", "HEAD", "--", `${FRAGMENTS_DIRECTORY}/`)).filter(isFragmentPath));
  const added = since ? gitLines(git("diff", "--name-only", "--diff-filter=A", since, "HEAD", "--", `${FRAGMENTS_DIRECTORY}/`)) : [...atHead];
  const fragments = added.filter((path) => atHead.has(path)).sort()
    .map((path) => parseFragment(posix.basename(path), git("show", `HEAD:${path}`)));
  let subjects = since ? gitLines(git("log", "--no-merges", "--format=%s", `${since}..HEAD`)) : [];
  if (!subjects.length && !fragments.length) subjects = [git("log", "-1", "--format=%s", "HEAD")];
  return betaNotes({ fragments, subjects, limit });
}

// The channel manifest's notes for HEAD (Settings, Updates, "What's new").
export function channelNotes({ channel, version, previousCommit, git, limit }) {
  if (channel === "stable") return stableNotes(version, git, limit);
  return betaNotesAtHead({ previousCommit, git, limit });
}

// The GitHub release's body for HEAD, in Markdown, from the same fragments:
// a stable's is its whole notes file, a beta's the list its manifest has
// (with GitHub's longer limit).
export function releaseBody({ channel, version, previousCommit = null, git, limit = GITHUB_BODY_CHARS }) {
  if (channel === "stable") {
    const { path, text } = stableNotesFile(version, git);
    manifestNotes(text, path, limit);
    return `${normalized(text).trim()}\n`;
  }
  return `${betaNotesAtHead({ previousCommit, git, limit })}\n`;
}

// changes: [{ status, path }] of a pull request (git diff --name-status).
// A warning when it changes the renderer or a feature module and adds or
// changes no fragment, else "".
export function fragmentWarning(changes) {
  const visible = changes.filter((change) => change.status !== "D" && USER_VISIBLE.some((pattern) => pattern.test(change.path)));
  if (!visible.length || changes.some((change) => change.status !== "D" && isFragmentPath(change.path))) return "";
  return `This pull request changes ${visible.length === 1 ? visible[0].path : `${visible.length} files people see (${visible[0].path}, ...)`} and adds no release note. ` +
    `If people who use Wingman will notice the change, add ${FRAGMENTS_DIRECTORY}/<slug>.md: a short paragraph for them.`;
}

// git diff --name-status output as [{ status, path }] (a rename's new path).
export function parseNameStatus(text) {
  return gitLines(text).map((line) => {
    const [status, ...paths] = line.split("\t");
    return { status: status[0], path: paths.at(-1) };
  });
}

const runGit = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 16_000_000 }).trimEnd();

function packageVersion() {
  return JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
}

function assembleMain(version) {
  const path = notesFile(version);
  const target = join(root, ...path.split("/"));
  const fragments = readFragments();
  if (!fragments.length) throw new Error(`No release-note fragments in ${FRAGMENTS_DIRECTORY}/.`);
  writeFileSync(target, assembleNotes(version, fragments, existsSync(target) ? readFileSync(target, "utf8") : null));
  for (const fragment of fragments) rmSync(join(root, FRAGMENTS_DIRECTORY, `${fragment.slug}.md`));
  console.log(`Wrote ${path} from ${fragments.length} fragment${fragments.length === 1 ? "" : "s"} and deleted them. Read it through as someone who uses Wingman, edit it, and commit both.`);
}

function prCheckMain(base, head = "HEAD") {
  if (!base) throw new Error("pr-check needs the base commit.");
  let changes;
  try { changes = parseNameStatus(runGit("diff", "--name-status", base, head)); }
  catch (error) { console.log(`::warning title=Release note::Could not compare with ${base}: ${error.message.split("\n")[0]}`); return; }
  const warning = fragmentWarning(changes);
  console.log(warning ? `::warning title=Release note::${warning}` : "Release note: nothing to add.");
}

// { channel, version, since } from body's options.
export function parseBodyArguments(args) {
  const options = {};
  for (let index = 0; index < args.length; index += 2) {
    const [name, value] = [args[index], args[index + 1]];
    if (!["--channel", "--version", "--since"].includes(name) || !value || value.startsWith("--")) {
      throw new Error("Usage: node scripts/release-notes.js body --channel stable|beta --version <v> [--since <commit>]");
    }
    options[name.slice(2)] = value;
  }
  if (!["stable", "beta"].includes(options.channel)) throw new Error("body needs --channel stable or --channel beta.");
  if (!options.version) throw new Error("body needs --version, the version being released.");
  return { channel: options.channel, version: options.version, since: options.since ?? null };
}

function main(argv) {
  const [command, ...rest] = argv;
  if (command === "check") {
    const fragments = readFragments();
    console.log(`${fragments.length} release-note fragment${fragments.length === 1 ? "" : "s"} in ${FRAGMENTS_DIRECTORY}/.`);
  } else if (command === "assemble") assembleMain(rest[0] ?? stableOfPackageVersion(packageVersion()));
  else if (command === "path") console.log(notesFile(rest[0] ?? stableOfPackageVersion(packageVersion())));
  else if (command === "body") {
    const { channel, version, since } = parseBodyArguments(rest);
    process.stdout.write(releaseBody({ channel, version, previousCommit: since, git: runGit }));
  } else if (command === "pr-check") prCheckMain(rest[0], rest[1]);
  else throw new Error("Usage: node scripts/release-notes.js check | assemble [<version>] | path [<version>] | body --channel <c> --version <v> [--since <commit>] | pr-check <base> [<head>]");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(process.argv.slice(2)); }
  catch (error) { console.error(`release-notes: ${error.message}`); process.exitCode = 1; }
}
