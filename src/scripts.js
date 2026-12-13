// Script library: PowerShell scripts that worked, saved as reusable, tested,
// versioned tools under ~/.edith/scripts/<name>/:
//
//   script.ps1            the current version (UTF-8 with BOM, so Windows
//                         PowerShell 5.1 reads non-ASCII text correctly)
//   meta.json             { name, description, tags, parameters, requires, risks,
//                           compatibility, help, version, sha256, created, updated,
//                           origin, source_session, runs, failures, last_run, versions }
//   versions/<n>.ps1      every saved version, including the current one
//   tests/<name>.Tests.ps1  optional Pester tests
//
// Deleted scripts move to ~/.edith/scripts/.archive/<name>-<stamp>/.
// Scripts are parsed with PowerShell's own parser (src/script-check.js) when
// saved, for the PowerShell they are meant for (libraryTarget: what their
// #Requires demands, else the one this computer runs them in): syntax errors are refused, parameters come from the param() block,
// and missing comment-based help is generated and inserted at the top without
// changing any statement (checked by parsing both texts and comparing their
// commands). Running is the feature module's job (src/features/scripts.js);
// this module validates and binds parameters and builds the command, which
// never contains a parameter value: values travel as JSON in a temp file.
import {
  existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync,
} from "node:fs";
import { basename, dirname, extname, join } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { SCRIPTS_DIR } from "./constants.js";
import {
  parsePowerShell, formatParseErrors, scriptReport, scriptHost, requiredTarget, SCRIPT_REPORT_PARSE, MAX_SCRIPT_CHARS, MAX_SCRIPT_FILE_BYTES,
} from "./script-check.js";
import { fileStamp } from "./output-files.js";
import { decodeText, isLosslessText } from "./binary.js";
import { classifyCommand, classifyParsedCommands, mergeFindings } from "./command-safety.js";
import { workspaceDirectory } from "./workspace.js";
import { describeProtection, resolveAbsPath } from "./paths.js";
import { runShellTool } from "./shell.js";
import { psQuote } from "./powershell-quote.js";
import { PS_JSON_READER } from "./powershell-json.js";
import { psReplyStatement, readReply } from "./powershell-reply.js";
import { defineStore, writeWholeFile } from "./core/store.js";
import { isRecord } from "./is-record.js";

export { SCRIPTS_DIR };
const SCRIPTS_ARCHIVE_DIR = join(SCRIPTS_DIR, ".archive");
export const SCRIPT_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
// A script's origin as it is stored: "edith" for one Wingman wrote, the name
// 6.4 reads, which this release keeps writing (#826, src/legacy-names.js).
export const SCRIPT_ORIGINS = ["user", "edith", "learned"];
// The same origins as the model and the window are told them: "wingman".
export const SHOWN_SCRIPT_ORIGINS = ["user", "wingman", "learned"];
const ORIGIN_ALIASES = Object.freeze({ wingman: "edith" });
export const scriptOrigin = (origin) => (typeof origin === "string" && Object.hasOwn(ORIGIN_ALIASES, origin) ? ORIGIN_ALIASES[origin] : origin);
export const shownScriptOrigin = (origin) => (scriptOrigin(origin) === "edith" ? "wingman" : origin);
const RESERVED_NAMES = /^(con|prn|aux|nul|com\d|lpt\d)$/i;
const TAG_PATTERN = /^[a-z0-9][a-z0-9._-]{0,31}$/;
const MAX_TAGS = 20;
const MAX_DESCRIPTION_CHARS = 2_000;
const MAX_LISTED = 200;
const MAX_VERSION_RECORDS = 500;
const MAX_PARAM_STRING_CHARS = 32_000;
const MAX_PARAM_ARRAY_ITEMS = 1_000;
const MAX_PARAMS_JSON_BYTES = 1_000_000;
const MAX_DIFF_CELLS = 4_000_000;
const PARSE_TIMEOUT_MS = 60_000;
const BOM = "﻿";
// Common parameters a caller may pass to any [CmdletBinding()] script.
const COMMON_SWITCHES = ["Verbose", "Debug", "WhatIf", "Confirm"];

// ---------------------------------------------------------------------------
// Names, files and metadata

export function validateScriptName(name) {
  if (typeof name !== "string" || !SCRIPT_NAME_PATTERN.test(name) || RESERVED_NAMES.test(name)) {
    throw new Error("Script names are 1-64 letters, digits, - or _, starting with a letter or digit (for example Get-DiskReport).");
  }
  return name;
}

export function scriptFiles(name) {
  const dir = join(SCRIPTS_DIR, validateScriptName(name));
  return { dir, script: join(dir, "script.ps1"), meta: join(dir, "meta.json"), versions: join(dir, "versions"),
    tests: join(dir, "tests", `${name}.Tests.ps1`) };
}

const sha256 = (text) => createHash("sha256").update(text, "utf8").digest("hex");
const stripBom = (text) => (text.startsWith(BOM) ? text.slice(1) : text);
const lineCount = (text) => (text ? text.split(/\r?\n/).length : 0);

function readText(path) { return stripBom(readFileSync(path, "utf8")); }
// The hash of a script file's text, or null when it cannot be read.
function fileHash(path) { try { return sha256(readText(path)); } catch { return null; } }

// Writes through a temporary file and a rename, so readers never see half a
// file; a failed write leaves no temporary file behind.
const writeScriptText = (path, text) => writeWholeFile(path, BOM + text);

// A script's meta.json through the store layer (src/core/store.js): changed
// under its lock, and a damaged one (not an object with a whole-number
// version) is set aside and restored from its last good copy.
function parseMeta(text) {
  const meta = JSON.parse(text);
  if (!isRecord(meta) || !Number.isInteger(meta.version)) throw new Error("Not a script's metadata.");
  return meta;
}

const metaStore = (name) => defineStore({ name: "script-meta", path: scriptFiles(name).meta, parse: parseMeta, empty: () => null });

export function readScriptMeta(name) {
  const meta = metaStore(name).read();
  if (!meta) throw new Error(`No saved script named ${name}. Use script_list to see saved scripts.`);
  // The folder is the script's identity. meta.json's own `name` is kept only
  // for its capitalisation: a copied folder, or a meta.json without a name,
  // is the script its folder says it is.
  const sameName = typeof meta.name === "string" && meta.name.toLowerCase() === name.toLowerCase();
  return sameName ? meta : { ...meta, name };
}

function readMetaOrNull(name) {
  try { return readScriptMeta(name); } catch (error) {
    if (/^No saved script/.test(error.message)) return null;
    throw error;
  }
}

function readVersionText(name, version) {
  const files = scriptFiles(name);
  const path = join(files.versions, `${version}.ps1`);
  if (existsSync(path)) return readText(path);
  return null;
}

// ---------------------------------------------------------------------------
// Input validation

function validateScriptText(text) {
  if (typeof text !== "string" || !text.trim()) throw new Error("Script text is required (text, or path for a .ps1 file on disk).");
  if (text.length > MAX_SCRIPT_CHARS) throw new Error(`Script text is larger than ${MAX_SCRIPT_CHARS} characters.`);
  return stripBom(text);
}

function validateDescription(description) {
  if (typeof description !== "string" || !description.trim()) throw new Error("A description of what the script does is required.");
  if (description.length > MAX_DESCRIPTION_CHARS) throw new Error(`Description is longer than ${MAX_DESCRIPTION_CHARS} characters.`);
  return description.trim();
}

export function normalizeTags(tags) {
  if (tags === undefined || tags === null) return [];
  if (!Array.isArray(tags)) throw new Error("tags must be a list of short words.");
  const result = [];
  for (const tag of tags) {
    const value = typeof tag === "string" ? tag.trim().toLowerCase() : "";
    if (!TAG_PATTERN.test(value)) throw new Error(`Invalid tag ${JSON.stringify(tag)}: use 1-32 lowercase letters, digits, ., _ or -.`);
    if (!result.includes(value)) result.push(value);
  }
  if (result.length > MAX_TAGS) throw new Error(`At most ${MAX_TAGS} tags.`);
  return result;
}

// ---------------------------------------------------------------------------
// Parameters and help

function parameterHelp(parameter, help) {
  return parameter.help_message || help?.parameters?.[String(parameter.name).toUpperCase()] || "";
}

function parameterView(parsed) {
  return (parsed.parameters ?? []).map((parameter) => ({
    name: parameter.name,
    type: parameter.type ?? null,
    mandatory: Boolean(parameter.mandatory),
    default: parameter.default ?? null,
    ...(parameter.validate_set ? { validate_set: parameter.validate_set } : {}),
    ...(parameter.validate_range ? { validate_range: parameter.validate_range } : {}),
    ...(parameter.validate_pattern ? { validate_pattern: parameter.validate_pattern } : {}),
    ...(parameter.aliases?.length ? { aliases: parameter.aliases } : {}),
    ...(parameter.position !== null && parameter.position !== undefined ? { position: parameter.position } : {}),
    help: parameterHelp(parameter, parsed.help),
  }));
}

// Help text must not close the comment block or start a new help keyword.
function helpLine(text) {
  return String(text).replace(/#>/g, "# >").replace(/<#/g, "< #").replace(/^(\s*)\./, "$1- .");
}

function exampleValue(parameter) {
  if (/^switch/i.test(parameter.type ?? "")) return null;
  if (parameter.validate_set?.length) return psQuote(parameter.validate_set[0]);
  if (/int|long|double|decimal|single|byte/i.test(parameter.type ?? "")) return "1";
  return "'<value>'";
}

function buildHelpBlock({ name, description, parameters = [], eol = "\r\n" }) {
  const lines = description.split(/\r?\n/).map(helpLine);
  const synopsis = lines.find((line) => line.trim())?.trim() ?? name;
  const out = ["<#", ".SYNOPSIS", synopsis, "", ".DESCRIPTION", ...lines];
  for (const parameter of parameters) {
    const detail = [parameter.help ? helpLine(parameter.help) : `${parameter.type ?? "object"} value.`];
    if (parameter.mandatory) detail.push("Required.");
    if (parameter.validate_set?.length) detail.push(`One of: ${parameter.validate_set.join(", ")}.`);
    if (parameter.default !== null && parameter.default !== undefined) detail.push(`Default: ${helpLine(parameter.default)}.`);
    out.push("", `.PARAMETER ${parameter.name}`, detail.join(" "));
  }
  const exampleParameters = parameters.filter((parameter) => parameter.mandatory).slice(0, 6)
    .map((parameter) => { const value = exampleValue(parameter); return value === null ? `-${parameter.name}` : `-${parameter.name} ${value}`; });
  out.push("", ".EXAMPLE", [`.\\${name}.ps1`, ...exampleParameters].join(" "), "", ".NOTES", "Saved in the Wingman script library.", "#>");
  return out.join(eol);
}

// Help goes first, followed by two blank lines so a function definition that
// starts the script does not take the help as its own.
function insertHelp(text, helpBlock, eol = "\r\n") {
  return `${helpBlock}${eol}${eol}${eol}${text}`;
}

const lower = (value) => String(value ?? "").toLowerCase();

// The statements that matter for "logic untouched": every command with its
// argument count, the functions it defines and its parameters.
function logicSignature(parsed) {
  return JSON.stringify({
    commands: parsed.commands.map((command) => `${lower(command.resolved ?? command.name)}:${command.elements.length}:${command.invocation}`),
    functions: parsed.functions.map(lower),
    parameters: (parsed.parameters ?? []).map((parameter) => `${lower(parameter.name)}:${lower(parameter.type)}:${parameter.mandatory}`),
    dynamic: parsed.dynamic.length,
  });
}

// ---------------------------------------------------------------------------
// The PowerShell a script is for

// The version a saved script is checked for: the one its #Requires demands
// (-PSEdition Desktop: "5.1"; -PSEdition Core or -Version 6+: "7"), else the
// one saved scripts run in on this computer.
export function libraryTarget(requires = {}, host = scriptHost()) {
  return requiredTarget(requires) ?? host.target;
}

// check_script's report of a script for the library, for libraryTarget.
export async function checkLibraryScript(text, { signal } = {}) {
  const parsed = await parsePowerShell(text, { ...SCRIPT_REPORT_PARSE, signal });
  return scriptReport(parsed, { text, target: parsed.available ? libraryTarget(parsed.requires) : scriptHost().target });
}

// A script's #Requires -PSEdition and -Version, read from its text (for a
// script changed since it was saved; a saved one has the parser's in
// meta.requires). Parameter names may be shortened, as PowerShell allows.
export function scriptRequirements(text) {
  const editions = [];
  let version = null;
  for (const line of String(text ?? "").matchAll(/^[ \t]*#requires\b(.*)$/gim)) {
    for (const [, name, value] of line[1].matchAll(/-([A-Za-z]+)(?:[ \t]+|:)['"]?([\w.]+)/g)) {
      const key = name.toLowerCase();
      if ("version".startsWith(key)) version ??= value;
      else if (key.length >= 3 && "psedition".startsWith(key)) editions.push(value);
    }
  }
  return { editions, version };
}

function describeRequires(requires = {}) {
  const editions = (requires.editions ?? []).map((edition) => `#Requires -PSEdition ${edition}`);
  const version = Number.parseInt(String(requires.version ?? ""), 10) >= 6 ? [`#Requires -Version ${requires.version}`] : [];
  return [...editions, ...version].join(", ");
}

// Why a script cannot run on this computer, or null when it can. A script
// that requires Windows PowerShell 5.1 is refused where PowerShell 7 is
// installed: Wingman never starts powershell.exe there (it is blocked by
// policy on some machines), so it would only fail when it ran.
export function hostRequirementProblem(requires = {}, host = scriptHost()) {
  const needed = requiredTarget(requires);
  if (!needed || needed === host.target) return null;
  const because = describeRequires(requires);
  if (needed === "5.1") {
    return `it requires Windows PowerShell 5.1 (${because}), but saved scripts run in ${host.label} on this computer, and Wingman does not `
      + "start Windows PowerShell 5.1 where PowerShell 7 is installed. If the script works in PowerShell 7, remove that #Requires line and "
      + "save it again (check_script with target_version \"7\" lists what to change); it can still run on a WinRM host with host.";
  }
  return `it requires PowerShell 7 (${because}), but PowerShell 7 is not installed on this computer, so saved scripts run in ${host.label}. `
    + "Install PowerShell 7 (for example winget install Microsoft.PowerShell) and restart Wingman, or make the script work in Windows PowerShell 5.1.";
}

// The requirements of a saved script as it is now: meta.requires (from the
// parser) while its text is the saved one, else read from the text.
function currentRequirements(saved) {
  if (saved.modified) return scriptRequirements(saved.text);
  return { editions: saved.meta.requires?.editions ?? [], version: saved.meta.requires?.ps_version ?? null };
}

// ---------------------------------------------------------------------------
// Save

async function parseForLibrary(text, signal) {
  const parsed = await parsePowerShell(text, { scriptInfo: true, timeoutMs: PARSE_TIMEOUT_MS, signal });
  if (!parsed.available) throw new Error(`Not saved: the script could not be checked (${parsed.reason}). Scripts are only saved after PowerShell's parser accepts them.`);
  return parsed;
}

function riskSummary(risks = []) {
  return risks.slice(0, 30).map(({ category, label, reason }) => ({ category, label, reason }));
}

// Adds generated comment-based help when the script has none. Returns the
// text to save and the parse of that text.
async function withHelp(text, parsed, { name, description, signal }) {
  if (parsed.help) return { text, parsed, generated: false };
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const candidate = insertHelp(text, buildHelpBlock({ name, description, parameters: parameterView(parsed), eol }), eol);
  const reparsed = await parsePowerShell(candidate, { scriptInfo: true, timeoutMs: PARSE_TIMEOUT_MS, signal });
  if (reparsed.available && reparsed.ok && reparsed.help && logicSignature(reparsed) === logicSignature(parsed)) {
    return { text: candidate, parsed: reparsed, generated: true };
  }
  return { text, parsed, generated: false, note: "Comment-based help could not be added without changing how the script parses; it was saved as written." };
}

function versionRecord({ version, at, hash, text, origin, helpGenerated }) {
  return { version, at, sha256: hash, lines: lineCount(text), origin, ...(helpGenerated ? { help_generated: true } : {}) };
}

// ---------------------------------------------------------------------------
// Import: a .ps1 file on disk as the text to save

const ENCODING_LABELS = { "utf-8": "UTF-8", "utf-16le": "UTF-16 LE", "utf-16be": "UTF-16 BE" };

// Reads a .ps1 file so it can be saved without anyone retyping it. The path
// gets the refusals every file tool applies (Wingman's own configuration and
// files are not importable), the file the size limit check_script uses, and
// the bytes must be UTF-8 or UTF-16 text that decodes without loss: a script
// in a legacy code page is refused rather than guessed at. Returns the text
// without its byte order mark and what the approval shows about the file;
// sha256 is of the bytes, to notice a file that changes after it was shown.
export function readScriptFile(path) {
  if (typeof path !== "string" || !path.trim()) throw new Error("path must name a .ps1 file.");
  const absolute = resolveAbsPath(path.trim());
  if (extname(absolute).toLowerCase() !== ".ps1") throw new Error("Only .ps1 files can be imported into the script library.");
  const protection = describeProtection(absolute);
  if (protection) throw new Error(protection);
  let stats;
  try { stats = statSync(absolute); } catch { throw new Error(`File not found: ${absolute}`); }
  if (!stats.isFile()) throw new Error(`Not a file: ${absolute}`);
  if (stats.size > MAX_SCRIPT_FILE_BYTES) throw new Error(`${absolute} is larger than ${MAX_SCRIPT_FILE_BYTES} bytes.`);
  const bytes = readFileSync(absolute);
  if (bytes.length > MAX_SCRIPT_FILE_BYTES) throw new Error(`${absolute} is larger than ${MAX_SCRIPT_FILE_BYTES} bytes.`);
  let decoded;
  try { decoded = decodeText(bytes, { fallback: null }); } catch { decoded = null; }
  if (!decoded || !isLosslessText(bytes, decoded) || decoded.text.includes("\0")) {
    throw new Error(`${absolute} is not UTF-8 or UTF-16 text. Save it as UTF-8 (in an editor, or with Set-Content -Encoding UTF8) and import it again.`);
  }
  const text = stripBom(decoded.text);
  if (!text.trim()) throw new Error(`${absolute} is empty.`);
  if (text.length > MAX_SCRIPT_CHARS) throw new Error(`${absolute} is larger than ${MAX_SCRIPT_CHARS} characters.`);
  return {
    path: absolute, file: basename(absolute), text, bytes: bytes.length, lines: lineCount(text),
    encoding: `${ENCODING_LABELS[decoded.encoding]}${decoded.bom ? " with BOM" : ""}`,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
}

// What script_save saves: the given text, or the file at `path` (exactly one
// of the two). Returns { text, file } where file is readScriptFile's result
// for an import and null otherwise.
export function scriptSaveSource(args = {}) {
  const hasPath = typeof args.path === "string" && args.path.trim() !== "";
  const hasText = typeof args.text === "string" && args.text !== "";
  if (hasPath && hasText) throw new Error("Give the script as text or as the path of a .ps1 file, not both.");
  if (!hasPath) return { text: validateScriptText(args.text), file: null };
  const file = readScriptFile(args.path);
  return { text: file.text, file };
}

// A library name for a file: its name without .ps1, with anything a script
// name cannot hold turned into "-". Empty when nothing usable is left.
export function scriptNameFromFile(path) {
  const stem = basename(String(path ?? "")).replace(/\.ps1$/i, "");
  const name = stem.replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^[-_]+|-+$/g, "").slice(0, 64);
  return SCRIPT_NAME_PATTERN.test(name) && !RESERVED_NAMES.test(name) ? name : "";
}

// Everything a person needs to decide on an import, without saving anything:
// the file, the same check script_save runs (syntax errors, risks, admin
// needs), the synopsis of its own help and a name for it.
export async function inspectScriptFile(path, { signal } = {}) {
  const file = readScriptFile(path);
  const report = await checkLibraryScript(file.text, { signal });
  if (!report.available) throw new Error(`The script could not be checked (${report.reason}). Scripts are only saved after PowerShell's parser accepts them.`);
  const parsed = report.errors.length ? null : await parsePowerShell(file.text, { scriptInfo: true, timeoutMs: PARSE_TIMEOUT_MS, signal });
  return {
    file, name: scriptNameFromFile(file.path),
    synopsis: typeof parsed?.help?.synopsis === "string" ? parsed.help.synopsis.trim() : "",
    errors: report.errors.slice(0, 10), risks: riskSummary(report.risks), admin: report.admin,
  };
}

// Makes a stored earlier version current again by saving its text as the
// next version: nothing is removed, and the text is checked like any save.
export async function restoreScriptVersion(args = {}, options = {}) {
  const name = validateScriptName(args.name);
  const meta = readScriptMeta(name);
  const version = args.version;
  if (!Number.isInteger(version) || version < 1 || version >= meta.version) {
    throw new Error(meta.version > 1 ? `${meta.name} has earlier versions 1 to ${meta.version - 1}.` : `${meta.name} has no earlier version.`);
  }
  const text = readVersionText(name, version);
  if (text === null) throw new Error(`Version ${version} of ${meta.name} is not stored.`);
  const record = (meta.versions ?? []).find((candidate) => candidate.version === version);
  if (record?.sha256 && record.sha256 !== sha256(text)) {
    throw new Error(`Version ${version} of ${meta.name} was changed outside Wingman after it was saved, so it was not restored.`);
  }
  const result = await saveScript({ name, text, description: meta.description, overwrite: true, origin: scriptOrigin(record?.origin ?? meta.origin ?? "edith") },
    { ...options, versionDetails: { restored_from: version } });
  return result.error ? result : { ...result, restored_from: version };
}

// script_save. Returns a result object; validation problems are errors.
// expectedFileSha256: the bytes an import was shown to the user as; a file
// that changed since is not saved. versionDetails is added to the version's
// record (restoreScriptVersion: restored_from).
export async function saveScript(args = {}, { signal, sessionId, now = new Date(), expectedFileSha256, versionDetails = {} } = {}) {
  const name = validateScriptName(args.name);
  const { text, file } = scriptSaveSource(args);
  if (file && expectedFileSha256 && file.sha256 !== expectedFileSha256) {
    return { error: `Not saved: ${file.path} changed on disk after it was shown for approval. Import it again to review the file as it is now.`, not_saved: true };
  }
  const description = validateDescription(args.description);
  const givenTags = normalizeTags(args.tags);
  // A file from disk is the user's own script unless the caller says otherwise.
  const origin = scriptOrigin(args.origin) ?? (file ? "user" : "edith");
  if (!SCRIPT_ORIGINS.includes(origin)) throw new Error(`origin must be one of ${SHOWN_SCRIPT_ORIGINS.join(", ")}.`);
  const existing = readMetaOrNull(name);
  // A new version without tags keeps the script's tags.
  const tags = args.tags === undefined && existing ? existing.tags ?? [] : givenTags;
  if (existing && args.overwrite !== true) {
    return { error: `A script named ${existing.name} already exists (version ${existing.version}). Pass overwrite: true to save this as version ${existing.version + 1}, or choose another name.`, exists: true, not_saved: true };
  }
  const report = await checkLibraryScript(text, { signal });
  if (!report.available) throw new Error(`Not saved: the script could not be checked (${report.reason}). Scripts are only saved after PowerShell's parser accepts them.`);
  if (report.errors.length) {
    return {
      error: `Not saved: the script has ${report.errors.length} syntax error${report.errors.length === 1 ? "" : "s"} (${formatParseErrors(report.errors).join("; ")}). Fix them and save again.`,
      not_saved: true, syntax_errors: report.errors.slice(0, 10),
    };
  }
  const original = await parseForLibrary(text, signal);
  const helped = await withHelp(text, original, { name, description, signal });
  const hash = sha256(helped.text);
  const files = scriptFiles(name);
  // The same text as the recorded version. When script.ps1 no longer holds
  // that text (it was edited outside Wingman), saving puts it back; the
  // version stays, since nothing about the recorded script changed.
  const sameText = Boolean(existing && existing.sha256 === hash);
  const restored = sameText && fileHash(files.script) !== hash;
  const unchanged = sameText && !restored;
  const version = sameText ? existing.version : (existing?.version ?? 0) + 1;
  const at = now.toISOString();
  if (!sameText) writeScriptText(join(files.versions, `${version}.ps1`), helped.text);
  if (!unchanged) writeScriptText(files.script, helped.text);
  const requires = { editions: helped.parsed.requires.editions, version: helped.parsed.requires.version ?? null };
  const hostProblem = hostRequirementProblem(requires);
  const meta = {
    name, description, tags,
    parameters: parameterView(helped.parsed),
    requires: {
      modules: report.modules, admin: report.admin, ps_version: helped.parsed.requires.version ?? null,
      editions: helped.parsed.requires.editions, target: report.target_version,
    },
    risks: riskSummary(report.risks),
    compatibility: report.compatibility.slice(0, 20),
    analyzer: report.analyzer?.available ? { findings: report.analyzer.diagnostics?.length ?? 0 } : { available: false },
    help: { present: Boolean(helped.parsed.help), generated: helped.generated || Boolean(existing?.help?.generated && sameText) },
    version, sha256: hash,
    created: existing?.created ?? at, updated: at,
    origin: scriptOrigin(existing?.origin) ?? origin,
    ...(sessionId || existing?.source_session ? { source_session: existing?.source_session ?? sessionId } : {}),
    runs: existing?.runs ?? 0, failures: existing?.failures ?? 0, last_run: existing?.last_run ?? null,
    versions: [...(existing?.versions ?? []), ...(sameText ? [] : [{
      ...versionRecord({ version, at, hash, text: helped.text, origin, helpGenerated: helped.generated }),
      ...(file ? { imported_from: file.path } : {}), ...versionDetails,
    }])].slice(-MAX_VERSION_RECORDS),
  };
  // Runs recorded while the script was checked are kept, and so are fields
  // this version does not know. Waiting for the lock never holds up the
  // desktop's window, which saves imported and restored scripts (#915).
  await metaStore(name).updateAsync((current) => ({ ...current, ...meta,
    ...(current ? { runs: current.runs ?? meta.runs, failures: current.failures ?? meta.failures, last_run: current.last_run ?? meta.last_run } : {}) }));
  return {
    action: "script_saved", name, version, unchanged, ...(restored ? { restored: true } : {}), path: files.script,
    ...(file ? { imported_from: file.path, source: { bytes: file.bytes, lines: file.lines, encoding: file.encoding } } : {}),
    help_generated: helped.generated, ...(helped.note ? { note: helped.note } : {}),
    ...(hostProblem ? { host_note: `script_run will not run it on this computer: ${hostProblem}` } : {}),
    parameters: meta.parameters, risks: meta.risks, admin: report.admin, compatibility: meta.compatibility,
    summary: `${unchanged ? `Unchanged; ${name} stays at version ${version}`
      : restored ? `Restored ${name} version ${version}: script.ps1 had been changed outside Wingman and holds the saved text again`
      : `Saved ${name} version ${version}`}. ${report.summary}`,
  };
}

// ---------------------------------------------------------------------------
// List and show

function scriptSummary(meta) {
  return {
    name: meta.name, description: meta.description, tags: meta.tags ?? [], version: meta.version, updated: meta.updated,
    origin: shownScriptOrigin(meta.origin), runs: meta.runs ?? 0, failures: meta.failures ?? 0, last_run: meta.last_run ?? null,
    parameters: (meta.parameters ?? []).map((parameter) => `${parameter.mandatory ? "" : "["}-${parameter.name}${parameter.type ? ` <${parameter.type}>` : ""}${parameter.mandatory ? "" : "]"}`),
    admin: Boolean(meta.requires?.admin?.required),
    risks: [...new Set((meta.risks ?? []).map((risk) => risk.label))],
    has_tests: existsSync(scriptFiles(meta.name).tests),
  };
}

function readAllMeta() {
  let entries = [];
  try { entries = readdirSync(SCRIPTS_DIR, { withFileTypes: true }); } catch { return []; }
  const metas = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".") || !SCRIPT_NAME_PATTERN.test(entry.name)) continue;
    try { metas.push(readScriptMeta(entry.name)); } catch { /* unreadable entries are skipped */ }
  }
  return metas.sort((a, b) => a.name.localeCompare(b.name));
}

function matchesQuery(meta, query) {
  if (!query) return true;
  const haystack = [meta.name, meta.description, ...(meta.tags ?? []), ...(meta.parameters ?? []).map((parameter) => parameter.name)]
    .join("\n").toLowerCase();
  return query.toLowerCase().split(/\s+/).filter(Boolean).every((word) => haystack.includes(word));
}

export function listScripts({ query, tag } = {}) {
  if (query !== undefined && typeof query !== "string") throw new Error("query must be text.");
  if (tag !== undefined && typeof tag !== "string") throw new Error("tag must be text.");
  const wantedTag = tag?.trim().toLowerCase();
  const all = readAllMeta();
  const matches = all.filter((meta) => matchesQuery(meta, query?.trim()) && (!wantedTag || (meta.tags ?? []).includes(wantedTag)));
  return {
    scripts: matches.slice(0, MAX_LISTED).map(scriptSummary),
    total: all.length, matched: matches.length,
    ...(all.length === 0 ? { note: "The script library is empty. Save a script that worked with script_save." } : {}),
  };
}

function validateVersion(version, meta) {
  if (version === undefined || version === null) return meta.version;
  if (!Number.isInteger(version) || version < 1 || version > meta.version) throw new Error(`${meta.name} has versions 1 to ${meta.version}.`);
  return version;
}

export function showScript({ name, version, diff = false } = {}) {
  validateScriptName(name);
  const meta = readScriptMeta(name);
  const shown = validateVersion(version, meta);
  const files = scriptFiles(name);
  const text = shown === meta.version ? readText(files.script) : readVersionText(name, shown);
  if (text === null) throw new Error(`Version ${shown} of ${name} is not stored.`);
  const result = {
    name: meta.name, description: meta.description, tags: meta.tags ?? [], version: shown, current_version: meta.version,
    origin: shownScriptOrigin(meta.origin), created: meta.created, updated: meta.updated, path: files.script,
    parameters: meta.parameters ?? [], requires: meta.requires ?? {}, risks: meta.risks ?? [], compatibility: meta.compatibility ?? [],
    help: meta.help ?? {}, runs: meta.runs ?? 0, failures: meta.failures ?? 0, last_run: meta.last_run ?? null,
    versions: (meta.versions ?? []).slice(-50).map((record) => (record?.origin ? { ...record, origin: shownScriptOrigin(record.origin) } : record)),
    tests: { exists: existsSync(files.tests), path: files.tests },
    modified_outside_wingman: shown === meta.version && sha256(text) !== meta.sha256,
    text,
  };
  if (diff === true) {
    const previous = shown > 1 ? readVersionText(name, shown - 1) : null;
    result.diff = previous === null
      ? { from: null, to: shown, text: "", note: shown === 1 ? "Version 1 has no previous version." : `Version ${shown - 1} is not stored.` }
      : { from: shown - 1, to: shown, ...diffLines(previous, text, { labels: [`${name} v${shown - 1}`, `${name} v${shown}`] }) };
  }
  return result;
}

// ---------------------------------------------------------------------------
// Line diff (unified format, plain text)

const splitLines = (text) => (text === "" ? [] : text.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n"));

function diffOperations(before, after) {
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start++;
  let endBefore = before.length, endAfter = after.length;
  while (endBefore > start && endAfter > start && before[endBefore - 1] === after[endAfter - 1]) { endBefore--; endAfter--; }
  const x = before.slice(start, endBefore), y = after.slice(start, endAfter);
  const width = y.length + 1;
  if ((x.length + 1) * width > MAX_DIFF_CELLS) return null;
  const table = new Uint32Array((x.length + 1) * width);
  for (let i = x.length - 1; i >= 0; i--) {
    for (let j = y.length - 1; j >= 0; j--) {
      table[i * width + j] = x[i] === y[j] ? table[(i + 1) * width + j + 1] + 1 : Math.max(table[(i + 1) * width + j], table[i * width + j + 1]);
    }
  }
  const ops = before.slice(0, start).map((line) => [" ", line]);
  let i = 0, j = 0;
  while (i < x.length || j < y.length) {
    if (i < x.length && j < y.length && x[i] === y[j]) { ops.push([" ", x[i]]); i++; j++; }
    else if (i < x.length && (j === y.length || table[(i + 1) * width + j] >= table[i * width + j + 1])) { ops.push(["-", x[i]]); i++; }
    else { ops.push(["+", y[j]]); j++; }
  }
  for (const line of before.slice(endBefore)) ops.push([" ", line]);
  return ops;
}

export function diffLines(beforeText, afterText, { context = 3, labels = ["before", "after"] } = {}) {
  const ops = diffOperations(splitLines(beforeText), splitLines(afterText));
  if (ops === null) return { text: "", added: null, removed: null, note: "The versions are too large to compare line by line." };
  const changed = ops.map((op, index) => (op[0] !== " " ? index : -1)).filter((index) => index >= 0);
  const added = ops.filter((op) => op[0] === "+").length;
  const removed = ops.filter((op) => op[0] === "-").length;
  if (!changed.length) return { text: "", added: 0, removed: 0, note: "No differences." };
  // Positions (1-based) of each op in the old and new text.
  const oldAt = [], newAt = [];
  let oldLine = 1, newLine = 1;
  for (const [kind] of ops) { oldAt.push(oldLine); newAt.push(newLine); if (kind !== "+") oldLine++; if (kind !== "-") newLine++; }
  const hunks = [];
  for (const index of changed) {
    const from = Math.max(0, index - context), to = Math.min(ops.length - 1, index + context);
    const last = hunks.at(-1);
    if (last && from <= last.to + 1) last.to = Math.max(last.to, to);
    else hunks.push({ from, to });
  }
  const out = [`--- ${labels[0]}`, `+++ ${labels[1]}`];
  for (const { from, to } of hunks) {
    const slice = ops.slice(from, to + 1);
    const oldCount = slice.filter((op) => op[0] !== "+").length;
    const newCount = slice.filter((op) => op[0] !== "-").length;
    out.push(`@@ -${oldAt[from]},${oldCount} +${newAt[from]},${newCount} @@`);
    for (const [kind, line] of slice) out.push(`${kind}${line}`);
  }
  return { text: out.join("\n"), added, removed };
}

// ---------------------------------------------------------------------------
// Parameter binding

const SCALAR_TYPES = new Set(["string", "number", "boolean"]);
const INTEGER_TYPES = new Set(["int", "int16", "int32", "int64", "long", "byte", "sbyte", "uint16", "uint32", "uint64", "short", "ushort", "uint", "ulong"]);
const NUMBER_TYPES = new Set(["double", "single", "float", "decimal"]);
const UNSUPPORTED_TYPES = new Set(["securestring", "pscredential", "management.automation.pscredential", "scriptblock"]);

function baseType(type) {
  return lower(type).replace(/^system\./, "").replace(/^management\.automation\./, "").replace(/\s+/g, "");
}

function describeValue(value) { return JSON.stringify(value)?.slice(0, 80) ?? String(value); }

function convertScalar(value, type, label) {
  const kind = baseType(type);
  if (!SCALAR_TYPES.has(typeof value)) throw new Error(`${label} must be a string, number or boolean, not ${value === null ? "null" : Array.isArray(value) ? "a list" : "an object"}.`);
  if (typeof value === "string" && value.length > MAX_PARAM_STRING_CHARS) throw new Error(`${label} is longer than ${MAX_PARAM_STRING_CHARS} characters.`);
  if (UNSUPPORTED_TYPES.has(kind)) throw new Error(`${label} is a ${type}; credentials and script blocks cannot be passed to a saved script. Let the script prompt for or load the credential itself.`);
  if (kind === "switch" || kind === "switchparameter" || kind === "bool" || kind === "boolean") {
    if (typeof value === "boolean") return value;
    if (value === "true" || value === "false") return value === "true";
    throw new Error(`${label} is a ${type}: pass true or false, not ${describeValue(value)}.`);
  }
  if (INTEGER_TYPES.has(kind)) {
    const number = typeof value === "string" && /^-?\d+$/.test(value.trim()) ? Number(value.trim()) : value;
    if (!Number.isSafeInteger(number)) throw new Error(`${label} is an ${type}: pass a whole number, not ${describeValue(value)}.`);
    return number;
  }
  if (NUMBER_TYPES.has(kind)) {
    const number = typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value)) ? Number(value) : value;
    if (typeof number !== "number" || !Number.isFinite(number)) throw new Error(`${label} is a ${type}: pass a number, not ${describeValue(value)}.`);
    return number;
  }
  if (kind === "string" || kind === "char") {
    if (typeof value === "boolean") throw new Error(`${label} is a ${type}: pass text, not ${value}.`);
    const text = String(value);
    if (kind === "char" && text.length !== 1) throw new Error(`${label} is a char: pass exactly one character.`);
    return text;
  }
  // Other types (datetime, guid, ipaddress, custom classes, untyped): PowerShell converts.
  return value;
}

function checkValidateSet(value, parameter, label) {
  if (!parameter.validate_set?.length) return;
  const allowed = parameter.validate_set.map(lower);
  for (const item of Array.isArray(value) ? value : [value]) {
    if (!allowed.includes(lower(item))) throw new Error(`${label} must be one of ${parameter.validate_set.join(", ")}; got ${describeValue(item)}.`);
  }
}

function convertParameterValue(value, parameter) {
  const label = `-${parameter.name}`;
  const type = parameter.type ?? "";
  const arrayType = /\[\]$/.test(type);
  let converted;
  if (arrayType) {
    const items = Array.isArray(value) ? value : [value];
    if (items.length > MAX_PARAM_ARRAY_ITEMS) throw new Error(`${label} has more than ${MAX_PARAM_ARRAY_ITEMS} items.`);
    const elementType = type.slice(0, -2);
    converted = items.map((item, index) => convertScalar(item, elementType, `${label}[${index}]`));
  } else if (Array.isArray(value)) {
    if (type && !/^(object|psobject|system\.object)$/i.test(type)) throw new Error(`${label} is a single ${type}; pass one value, not a list.`);
    if (value.length > MAX_PARAM_ARRAY_ITEMS) throw new Error(`${label} has more than ${MAX_PARAM_ARRAY_ITEMS} items.`);
    converted = value.map((item, index) => convertScalar(item, "object", `${label}[${index}]`));
  } else {
    converted = convertScalar(value, type || "object", label);
  }
  checkValidateSet(converted, parameter, label);
  const range = parameter.validate_range;
  if (range?.length === 2 && range.every((bound) => typeof bound === "number")) {
    for (const item of Array.isArray(converted) ? converted : [converted]) {
      if (typeof item === "number" && (item < range[0] || item > range[1])) throw new Error(`${label} must be between ${range[0]} and ${range[1]}; got ${item}.`);
    }
  }
  return converted;
}

// Matches the given names to the script's declared parameters (exact name
// or alias, case-insensitive), converts the values and checks mandatory ones.
// Returns a plain object keyed by the declared names.
export function bindScriptParameters(declared = [], given = {}) {
  if (given === undefined || given === null) given = {};
  if (typeof given !== "object" || Array.isArray(given)) throw new Error("parameters must be an object of name: value pairs, e.g. {\"ComputerName\": \"srv01\"}.");
  const byName = new Map();
  for (const parameter of declared) {
    byName.set(lower(parameter.name), parameter);
    for (const alias of parameter.aliases ?? []) if (!byName.has(lower(alias))) byName.set(lower(alias), parameter);
  }
  const bound = {};
  for (const [rawName, value] of Object.entries(given)) {
    const key = rawName.replace(/^-/, "");
    const parameter = byName.get(lower(key));
    const common = COMMON_SWITCHES.find((name) => lower(name) === lower(key));
    if (!parameter && common) {
      if (typeof value !== "boolean") throw new Error(`-${common} takes true or false.`);
      bound[common] = value;
      continue;
    }
    if (!parameter) {
      const names = declared.map((item) => item.name);
      throw new Error(`Unknown parameter ${JSON.stringify(rawName)}. ${names.length ? `This script takes: ${names.join(", ")}.` : "This script takes no parameters."}`);
    }
    if (Object.hasOwn(bound, parameter.name)) throw new Error(`-${parameter.name} was given twice.`);
    if (value === null || value === undefined) throw new Error(`-${parameter.name} has no value; leave it out to use the default.`);
    bound[parameter.name] = convertParameterValue(value, parameter);
  }
  const missing = declared.filter((parameter) => parameter.mandatory && !Object.hasOwn(bound, parameter.name)).map((parameter) => parameter.name);
  if (missing.length) throw new Error(`Missing mandatory parameter${missing.length === 1 ? "" : "s"}: ${missing.join(", ")}.`);
  return bound;
}

// ---------------------------------------------------------------------------
// Running

// Only paths Wingman chose are quoted (psQuote); parameter values never enter
// the command text.

// The command that runs a saved script with parameters read from a JSON file.
export function buildRunCommand(scriptPath, paramsPath) {
  return [
    "& {",
    `  $edithParamsJson = [IO.File]::ReadAllText(${psQuote(paramsPath)}, [Text.Encoding]::UTF8)`,
    "  $edithParams = @{}",
    // PowerShell 7 reads date-like strings as [datetime]; the shared reader keeps them text.
    PS_JSON_READER.trim(),
    "  foreach ($edithProperty in @((ConvertFrom-EdithJson $edithParamsJson).PSObject.Properties)) { $edithParams[$edithProperty.Name] = $edithProperty.Value }",
    `  & ${psQuote(scriptPath)} @edithParams`,
    "}",
  ].join("\n");
}

// Writes the parameter values to a private temp file; returns its path and a
// cleanup function.
export function writeParamsFile(values) {
  const body = JSON.stringify(values);
  if (Buffer.byteLength(body) > MAX_PARAMS_JSON_BYTES) throw new Error("Parameter values are larger than 1 MB.");
  const path = join(tmpdir(), `wingman-script-params-${randomBytes(8).toString("hex")}.json`);
  writeFileSync(path, body, { mode: 0o600, flag: "wx" });
  return { path, cleanup: () => { try { unlinkSync(path); } catch { /* already gone */ } } };
}

// Validates a script_run request: the script exists, its file is readable and
// the parameters bind. Returns what both approval and the run need.
// A local run of a script that needs the other PowerShell is refused here.
export function prepareScriptRun(args = {}) {
  const saved = loadSavedScript(args.name);
  if (args.host === undefined) {
    const problem = hostRequirementProblem(currentRequirements(saved));
    if (problem) throw new Error(`${saved.name} cannot run on this computer: ${problem}`);
  }
  return { ...saved, values: bindScriptParameters(saved.meta.parameters ?? [], args.parameters) };
}

// A saved script's metadata and current text, and whether the text still
// matches what was saved.
export function loadSavedScript(name) {
  validateScriptName(name);
  const meta = readScriptMeta(name);
  const files = scriptFiles(name);
  let text;
  try { text = readText(files.script); } catch { throw new Error(`The file of script ${name} is missing: ${files.script}`); }
  const hash = sha256(text);
  return { name: meta.name, meta, text, path: files.script, sha256: hash, modified: hash !== meta.sha256 };
}

// A saved script's Pester tests file as it is on disk now, or null when it
// has none. script_test hands this file to Pester, which runs it.
export function loadScriptTests(name) {
  const path = scriptFiles(name).tests;
  let text;
  try { text = readText(path); } catch (error) {
    if (error.code === "ENOENT") return null;
    throw new Error(`The tests file of script ${name} cannot be read: ${path}`);
  }
  return { path, file: basename(path), text, sha256: sha256(text) };
}

function mergeRiskFindings(...lists) {
  return mergeFindings([], lists.flat()).map(({ category, label, reason }) => ({ category, label, reason }));
}

// Risk findings for the script as it is on disk now (pattern rules plus the
// parsed commands), unioned with the findings recorded when it was saved.
export async function scriptRiskFindings(text, meta = {}, { signal, cwd = workspaceDirectory(), workspace = cwd } = {}) {
  const pattern = classifyCommand(text, { shell: "powershell", cwd, workspace }).findings;
  let parsedFindings = [];
  const parsed = await parsePowerShell(text, { timeoutMs: PARSE_TIMEOUT_MS, signal });
  if (parsed.available && parsed.ok) parsedFindings = classifyParsedCommands(parsed, { cwd, workspace }).findings;
  return mergeRiskFindings(meta.risks ?? [], pattern, parsedFindings);
}

// Records one run in meta.json (runs, failures, last_run).
export function recordScriptRun(name, { ok, exit, at = new Date().toISOString(), version, duration_ms: durationMs, host } = {}) {
  return metaStore(name).update((meta) => {
    if (!meta) throw new Error(`No saved script named ${name}. Use script_list to see saved scripts.`);
    return { ...meta, runs: (meta.runs ?? 0) + 1, failures: (meta.failures ?? 0) + (ok ? 0 : 1),
      last_run: { at, exit: typeof exit === "number" ? exit : null, ok: Boolean(ok), version: version ?? meta.version,
        ...(typeof durationMs === "number" ? { duration_ms: durationMs } : {}), ...(host ? { host } : {}) } };
  });
}

// ---------------------------------------------------------------------------
// Tests

// The reply line a test run printed last (src/powershell-reply.js), or null.
const replyValue = (stdout) => readReply(stdout).value ?? null;

// Installed Pester and PSScriptAnalyzer versions (newest), or null.
export async function detectTestFrameworks({ signal, runShell = runShellTool } = {}) {
  const command = [
    "$edithPester = Get-Module -ListAvailable -Name Pester | Sort-Object Version -Descending | Select-Object -First 1",
    "$edithAnalyzer = Get-Module -ListAvailable -Name PSScriptAnalyzer | Sort-Object Version -Descending | Select-Object -First 1",
    "$edithInfo = @{ pester = $null; analyzer = $null }",
    "if ($edithPester) { $edithInfo.pester = $edithPester.Version.ToString() }",
    "if ($edithAnalyzer) { $edithInfo.analyzer = $edithAnalyzer.Version.ToString() }",
    psReplyStatement("$edithInfo"),
  ].join("\n");
  const result = await runShell({ command, timeout_ms: 60_000 }, { signal });
  const info = replyValue(result.stdout);
  if (!info) throw new Error(`Could not check for Pester and PSScriptAnalyzer: ${result.error || result.stderr || "no result"}`.slice(0, 500));
  return { pester: info.pester ?? null, analyzer: info.analyzer ?? null };
}

const majorVersion = (version) => Number.parseInt(String(version ?? ""), 10) || null;

// The installed Pester when it can run where saved scripts run, else null.
// PowerShell 7 needs Pester 4 or later: 3.4, the copy built into Windows for
// Windows PowerShell 5.1 (which PowerShell 7 also lists), does not run there.
export function usablePester(version, host = scriptHost()) {
  if (!version) return null;
  return host.edition === "core" && (majorVersion(version) ?? 0) < 4 ? null : version;
}

function unusablePesterNote(version, host = scriptHost()) {
  return `Pester ${version} (the copy built into Windows for Windows PowerShell 5.1) does not run in ${host.label}, where saved scripts `
    + "run here. Install Pester 5 for PowerShell 7 (Install-Module Pester -Scope CurrentUser) to run tests; nothing was installed.";
}

// Runs the tests file with the given Pester version. Pester 3 and 4 take
// -Script; 5 takes -Path and reports failures differently.
export function buildPesterCommand(testsPath, pesterVersion) {
  const major = majorVersion(pesterVersion);
  const invoke = major >= 5
    ? `$edithResult = Invoke-Pester -Path ${psQuote(testsPath)} -PassThru -Output None`
    : major === 4
      ? `$edithResult = Invoke-Pester -Script ${psQuote(testsPath)} -PassThru -Show None`
      : `$edithResult = Invoke-Pester -Script ${psQuote(testsPath)} -PassThru -Quiet`;
  const failures = major >= 5
    ? "@($edithResult.Failed | Select-Object -First 50 | ForEach-Object { @{ name = [string]$_.ExpandedPath; message = [string]($_.ErrorRecord | Select-Object -First 1) } })"
    : "@($edithResult.TestResult | Where-Object { -not $_.Passed -and $_.Result -ne 'Skipped' -and $_.Result -ne 'Pending' } | Select-Object -First 50 | ForEach-Object { @{ name = ([string]$_.Describe + ' ' + [string]$_.Name).Trim(); message = [string]$_.FailureMessage } })";
  return [
    `Import-Module Pester -RequiredVersion ${psQuote(pesterVersion)} -Force -DisableNameChecking`,
    invoke,
    `$edithFailures = ${failures}`,
    "$edithSummary = @{ passed = [int]$edithResult.PassedCount; failed = [int]$edithResult.FailedCount; skipped = [int]$edithResult.SkippedCount; total = [int]$edithResult.TotalCount; failures = $edithFailures }",
    psReplyStatement("$edithSummary", { depth: 4 }),
  ].join("\n");
}

// script_test: Pester when installed (and a tests file exists), else
// PSScriptAnalyzer when installed, else a parse-only check. Nothing is installed.
export async function testScript(args = {}, { signal, frameworks, runShell = runShellTool } = {}) {
  const name = validateScriptName(args.name);
  const meta = readScriptMeta(name);
  const files = scriptFiles(name);
  const text = readText(files.script);
  const found = frameworks ?? await detectTestFrameworks({ signal, runShell });
  const pester = usablePester(found.pester);
  const check = await checkLibraryScript(text, { signal });
  const parse = check.available
    ? { ok: check.errors.length === 0, errors: check.errors.slice(0, 10), compatibility: check.compatibility.slice(0, 10) }
    : { ok: null, reason: check.reason };
  const result = { name: meta.name, version: meta.version, frameworks: { pester: found.pester, psscriptanalyzer: found.analyzer }, parse };
  if (found.analyzer && check.analyzer?.available) {
    result.analyzer = { findings: (check.analyzer.diagnostics ?? []).slice(0, 50), ...(check.analyzer.error ? { error: check.analyzer.error } : {}) };
  }
  const hasTests = existsSync(files.tests);
  if (pester && hasTests) {
    const testsCheck = await parsePowerShell(readText(files.tests), { timeoutMs: PARSE_TIMEOUT_MS, signal });
    if (testsCheck.available && !testsCheck.ok) {
      result.pester = { version: pester, error: `The tests file has syntax errors (${formatParseErrors(testsCheck.errors).join("; ")}); fix it or regenerate it with script_generate_tests overwrite: true.` };
    } else {
      const run = await runShell({ command: buildPesterCommand(files.tests, pester), timeout_ms: 300_000 }, { signal });
      const summary = replyValue(run.stdout);
      result.pester = summary
        ? { version: pester, syntax: majorVersion(pester) >= 5 ? "5" : majorVersion(pester) === 4 ? "4" : "3", ...summary,
          failures: Array.isArray(summary.failures) ? summary.failures : summary.failures ? [summary.failures] : [] }
        : { version: pester, error: (run.error || run.stderr || "Invoke-Pester did not report a result.").slice(0, 2_000),
          ...(run.full_output_path ? { full_output_path: run.full_output_path } : {}) };
    }
    result.method = "pester";
    result.ok = parse.ok !== false && !result.pester.error && result.pester.failed === 0;
  } else if (found.analyzer) {
    result.method = "psscriptanalyzer";
    const errors = (result.analyzer?.findings ?? []).filter((finding) => lower(finding.severity) === "error" || lower(finding.severity) === "parseerror");
    result.ok = parse.ok !== false && errors.length === 0;
  } else {
    result.method = "parse-only";
    result.ok = parse.ok;
    result.note = found.pester && !pester
      ? `No usable test framework: ${unusablePesterNote(found.pester)} Only a parse check ran.`
      : "No test framework installed (neither Pester nor PSScriptAnalyzer); only a parse check ran. Nothing was installed.";
  }
  if (found.pester && !pester) result.pester_note = unusablePesterNote(found.pester);
  if (pester && !hasTests) result.tests_note = `Pester ${pester} is installed but ${name} has no tests yet; create starter tests with script_generate_tests.`;
  result.summary = testSummary(result);
  return result;
}

function testSummary(result) {
  const parts = [`${result.name} v${result.version}`];
  if (result.parse.ok === false) parts.push(`${result.parse.errors.length} syntax error(s)`);
  if (result.method === "pester") {
    parts.push(result.pester.error ? `Pester ${result.pester.version} failed to run` : `Pester ${result.pester.version}: ${result.pester.passed} passed, ${result.pester.failed} failed, ${result.pester.skipped} skipped`);
  } else if (result.method === "psscriptanalyzer") {
    parts.push(`PSScriptAnalyzer: ${result.analyzer?.findings?.length ?? 0} finding(s)`);
  } else parts.push("parse-only (no test framework installed)");
  return `${parts.join("; ")}.`;
}

// Starter tests: they parse the script, read its help and parameters with
// Get-Command / Get-Help, and never run the script itself.
export function buildStarterTests({ name, parameters = [], pesterMajor = 5 }) {
  const should = (assertion) => (pesterMajor >= 4 ? `Should -${assertion}` : `Should ${assertion}`);
  const quote = (text) => psQuote(text);
  const body = [
    `Describe ${quote(`${name} (saved script)`)} {`,
    "  It 'parses without syntax errors' {",
    "    $tokens = $null; $errors = $null",
    "    [System.Management.Automation.Language.Parser]::ParseFile($ScriptPath, [ref]$tokens, [ref]$errors) | Out-Null",
    `    @($errors).Count | ${should("Be 0")}`,
    "  }",
    "  It 'has comment-based help' {",
    `    (Get-Help $ScriptPath).Synopsis | ${pesterMajor >= 4 ? "Should -Not -BeNullOrEmpty" : "Should Not BeNullOrEmpty"}`,
    "  }",
  ];
  for (const parameter of parameters) {
    body.push(`  It ${quote(`declares -${parameter.name}`)} {`,
      `    (Get-Command $ScriptPath).Parameters.ContainsKey(${quote(parameter.name)}) | ${should("Be $true")}`, "  }");
    if (parameter.mandatory) {
      body.push(`  It ${quote(`marks -${parameter.name} as mandatory`)} {`,
        `    @((Get-Command $ScriptPath).Parameters[${quote(parameter.name)}].Attributes | Where-Object { $_ -is [System.Management.Automation.ParameterAttribute] -and $_.Mandatory }).Count | ${should("BeGreaterThan 0")}`,
        "  }");
    }
    if (parameter.validate_set?.length) {
      body.push(`  It ${quote(`limits -${parameter.name} to its allowed values`)} {`,
        `    $set = @((Get-Command $ScriptPath).Parameters[${quote(parameter.name)}].Attributes | Where-Object { $_ -is [System.Management.Automation.ValidateSetAttribute] })[0].ValidValues`,
        `    @($set).Count | ${should(`Be ${parameter.validate_set.length}`)}`, "  }");
    }
  }
  body.push("  # Add behaviour tests here. Pester runs this file, so tests that call the script run it for real.", "}");
  const header = [
    `# Starter Pester tests for the saved script ${name}, written by Wingman for Pester ${pesterMajor >= 5 ? "5" : pesterMajor === 4 ? "4" : "3"}.`,
    "# They inspect the script (parse, help, parameters) without running it.",
  ];
  const setup = pesterMajor >= 5
    ? ["BeforeAll {", "  $ScriptPath = Join-Path (Split-Path -Parent $PSScriptRoot) 'script.ps1'", "}", ""]
    : ["$ScriptPath = Join-Path (Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)) 'script.ps1'", ""];
  return [...header, ...setup, ...body, ""].join("\r\n");
}

// script_generate_tests: writes tests/<name>.Tests.ps1 for the installed
// Pester version (5 syntax when Pester is not installed), refusing a file
// that does not parse.
export async function generateTests(args = {}, { signal, frameworks, runShell = runShellTool } = {}) {
  const name = validateScriptName(args.name);
  const meta = readScriptMeta(name);
  const files = scriptFiles(name);
  if (existsSync(files.tests) && args.overwrite !== true) {
    return { error: `${meta.name} already has a tests file (${files.tests}). Pass overwrite: true to replace it.`, exists: true, not_saved: true };
  }
  const found = frameworks ?? await detectTestFrameworks({ signal, runShell });
  const pester = usablePester(found.pester);
  const pesterMajor = majorVersion(pester) ?? 5;
  const text = buildStarterTests({ name: meta.name, parameters: meta.parameters ?? [], pesterMajor });
  const parsed = await parsePowerShell(text, { timeoutMs: PARSE_TIMEOUT_MS, signal });
  if (!parsed.available) throw new Error(`Tests were not written: they could not be parse-checked (${parsed.reason}).`);
  if (!parsed.ok) throw new Error(`Tests were not written: the generated file has syntax errors (${formatParseErrors(parsed.errors).join("; ")}).`);
  writeScriptText(files.tests, text);
  return {
    action: "tests_written", name: meta.name, path: files.tests, pester_syntax: pesterMajor >= 5 ? "5" : pesterMajor === 4 ? "4" : "3",
    pester_installed: found.pester,
    note: pester ? `Run them with script_test.`
      : found.pester ? `${unusablePesterNote(found.pester)} The file uses Pester 5 syntax.`
      : "Pester is not installed, so script_test cannot run these yet; the file uses Pester 5 syntax.",
  };
}

// ---------------------------------------------------------------------------
// Delete and export

export function deleteScript(args = {}, { now = new Date() } = {}) {
  const name = validateScriptName(args.name);
  const meta = readScriptMeta(name);
  const files = scriptFiles(name);
  mkdirSync(SCRIPTS_ARCHIVE_DIR, { recursive: true });
  let archive = join(SCRIPTS_ARCHIVE_DIR, `${meta.name}-${fileStamp(now)}`);
  if (existsSync(archive)) archive = `${archive}-${randomBytes(3).toString("hex")}`;
  renameSync(files.dir, archive);
  return { action: "script_deleted", name: meta.name, version: meta.version, archive, note: `An archive copy is kept in ${archive}.` };
}

export function exportScript(args = {}) {
  const name = validateScriptName(args.name);
  const meta = readScriptMeta(name);
  if (typeof args.path !== "string" || !args.path.trim()) throw new Error("path is required: a .ps1 file or an existing folder.");
  let target = resolveAbsPath(args.path.trim());
  try { if (statSync(target).isDirectory()) target = join(target, `${meta.name}.ps1`); } catch { /* new file */ }
  if (extname(target).toLowerCase() !== ".ps1") throw new Error("Export to a .ps1 file (or an existing folder).");
  const protection = describeProtection(target);
  if (protection) throw new Error(`Not exported: ${protection}`);
  if (existsSync(target) && args.overwrite !== true) throw new Error(`${target} already exists. Pass overwrite: true to replace it.`);
  const text = readText(scriptFiles(name).script);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, BOM + text, { flag: args.overwrite === true ? "w" : "wx" });
  return { action: "script_exported", name: meta.name, version: meta.version, path: target, file: basename(target) };
}
