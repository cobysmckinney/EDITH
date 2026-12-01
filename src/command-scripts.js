// The script files a shell command runs, as far as its text shows, and what
// they contain. An "always allow" rule records this beside the command's text
// and folder (src/approvals.js), so the rule stops covering the command when
// a file it runs is edited, replaced, or appears where there was none.
//
// commandScripts(command, folder) returns
//   { "<canonical path>": "<sha256 hex>" | "missing" }   possibly empty
//   null   what the command runs cannot be established (a file named through
//          a variable or wildcard, a relative file after the command changed
//          folder, too many or too large files, an unreadable file)
// The caller treats null as "no rule covers this call".
//
// The command is split into simple commands by the classifier's scanner
// (scanCommands, src/command-safety.js). A file counts as run by it when it is
//   - the command word and written as a path (./deploy, .\build.ps1,
//     C:\tools\x.exe), also after a launcher word (". ", source, sudo, start);
//   - named anywhere with an extension that exists to be run or loaded
//     (.ps1, .bat, .sh, .exe, .reg, ...);
//   - an existing file given to an interpreter (python tool.py, bash deploy,
//     node build.js) or fed to a command with "<".
// Scripts those files load in turn, and files a program finds by itself
// (npm run, make), are not seen.
import { createHash } from "node:crypto";
import { closeSync, openSync, readSync, statSync } from "node:fs";
import { extname, isAbsolute, resolve } from "node:path";
import { canonicalPath, expandHome } from "./paths.js";
import { defaultShell, scanCommands } from "./command-safety.js";

export const MISSING_SCRIPT = "missing";
export const MAX_PINNED_SCRIPTS = 8;
// All pinned files of one command together.
export const MAX_PINNED_BYTES = 256_000_000;

const RUN_EXTENSIONS = new Set([".ps1", ".psm1", ".psd1", ".bat", ".cmd", ".com", ".exe", ".msi", ".msp", ".vbs", ".vbe", ".jse",
  ".wsf", ".wsh", ".hta", ".reg", ".scr", ".dll", ".jar", ".sh", ".bash", ".zsh", ".ksh", ".fish", ".command", ".scpt"]);
// Tried, on Windows, for a command word written without an extension.
const WINDOWS_COMMAND_EXTENSIONS = [".ps1", ".exe", ".cmd", ".bat", ".com"];
const INTERPRETERS = new Set(["bash", "sh", "zsh", "ksh", "dash", "fish", "csh", "tcsh", "python", "py", "pypy", "node", "nodejs",
  "deno", "bun", "tsx", "ts-node", "ruby", "perl", "php", "lua", "pwsh", "powershell", "cmd", "cscript", "wscript", "mshta",
  "rscript", "osascript", "java", "javaw", "regedit", "msiexec", "rundll32", "regsvr32"]);
// Words before the command word that start another command.
const LAUNCHERS = new Set([".", "source", "call", "exec", "sudo", "doas", "env", "nohup", "time", "command", "start",
  "start-process", "saps", "invoke-item", "ii"]);
const FOLDER_CHANGERS = new Set(["cd", "chdir", "set-location", "sl", "pushd", "push-location", "popd", "pop-location"]);
const EXPANSION = /[$`%*?[\]]/;

const toSlashes = (path) => path.replace(/\\/g, "/");
const isPathLike = (text) => /[\\/]/.test(text) || text.startsWith("~");

// The simple commands of a command line and their words, as the shell
// run_shell uses reads them (scanCommands, the one shell tokenizer): each is
// { words: [{ text, redirect }], called }, where redirect is "<" for a file
// the command reads and called marks PowerShell's "&" call operator. Output
// redirect targets and stream numbers (2>&1) are left out. Null when the
// text cannot be read to its end (a quote that never closes).
function simpleCommands(command, shell) {
  const scanned = scanCommands(command, shell);
  if (scanned.incomplete) return null;
  return scanned
    .map((simple) => ({
      words: simple.tokens.filter((token) => !token.descriptor).map((token) => ({ text: token.value, redirect: token.source ? "<" : "" })),
      called: simple.called === true,
    }))
    .filter((simple) => simple.words.length);
}

// "C:\Python311\python3.11.exe" and "python3" are both "python".
function programName(text = "") {
  const name = text.split(/[\\/]/).pop().toLowerCase().replace(/\.(exe|cmd|bat|com)$/, "");
  return name.replace(/[\d.]+$/, "") || name;
}

const isAssignment = (text) => /^[A-Za-z_]\w*=/.test(text);
const isOption = (text) => text.startsWith("-");
// "--config=./x.sh" and "-File:.\x.ps1" name the file after the option.
const optionValue = (text) => text.replace(/^--?[\w-]+[=:]/, "");

function commandWordIndex(words) {
  let index = 0;
  while (index < words.length - 1 && (LAUNCHERS.has(words[index].text.toLowerCase()) || isAssignment(words[index].text) || isOption(words[index].text))) index++;
  return index;
}

// What each word of one simple command may name: { text, kind } where kind
// is "run" (the command itself), "script" (an extension that is run or
// loaded) or "argument" (a file an interpreter is given).
function fileWords({ words, called }) {
  const at = commandWordIndex(words);
  // After "&", ". " or another launcher the command word is run whatever it
  // looks like, so one that cannot be read ("& $tool") is not skipped.
  const launched = called || at > 0;
  const interpreter = INTERPRETERS.has(programName(words[at].text));
  const candidates = [];
  for (const [index, word] of words.entries()) {
    if (word.redirect === ">" || !word.text) continue;
    const text = index === at ? word.text : optionValue(word.text);
    if (index === at && word.redirect !== "<" && (isPathLike(text) || (launched && EXPANSION.test(text)))) candidates.push({ text, kind: "run" });
    else if (RUN_EXTENSIONS.has(extname(text).toLowerCase())) candidates.push({ text, kind: "script" });
    else if (word.redirect === "<" || (interpreter && index > at && !isOption(word.text))) candidates.push({ text, kind: "argument" });
  }
  return candidates;
}

function regularFile(path) {
  try {
    const stats = statSync(path);
    return stats.isFile() ? stats : null;
  } catch { return null; }
}

// The files one candidate stands for: [{ path, stats | null }], or null when
// they cannot be known.
function candidateFiles({ text, kind }, folder, moved) {
  const looksLikeFile = kind !== "argument" || isPathLike(text) || extname(text) !== "";
  if (EXPANSION.test(text)) return looksLikeFile ? null : [];
  const expanded = expandHome(text);
  if (moved && !isAbsolute(expanded)) return looksLikeFile ? null : [];
  const path = resolve(folder, expanded);
  const names = kind === "run" && process.platform === "win32" && extname(path) === ""
    ? [path, ...WINDOWS_COMMAND_EXTENSIONS.map((extension) => path + extension)] : [path];
  const found = names.map((name) => ({ path: name, stats: regularFile(name) })).filter((file) => file.stats);
  if (found.length || kind === "argument") return found;
  return [{ path, stats: null }];
}

function sha256OfFile(path) {
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(1 << 20);
  const descriptor = openSync(path, "r");
  try {
    for (let read; (read = readSync(descriptor, buffer, 0, buffer.length, null)) > 0;) hash.update(buffer.subarray(0, read));
  } finally { closeSync(descriptor); }
  return hash.digest("hex");
}

export function commandScripts(command, folder, shell = defaultShell()) {
  if (typeof command !== "string" || typeof folder !== "string" || !folder) return null;
  const simples = simpleCommands(command, shell);
  if (!simples) return null;
  const scripts = {};
  let budget = MAX_PINNED_BYTES;
  let moved = false;
  for (const simple of simples) {
    for (const candidate of fileWords(simple)) {
      const files = candidateFiles(candidate, folder, moved);
      if (!files) return null;
      for (const { path, stats } of files) {
        const key = toSlashes(canonicalPath(path));
        if (key in scripts) continue;
        if (Object.keys(scripts).length >= MAX_PINNED_SCRIPTS) return null;
        if (!stats) { scripts[key] = MISSING_SCRIPT; continue; }
        budget -= stats.size;
        if (budget < 0) return null;
        try { scripts[key] = sha256OfFile(path); } catch { return null; }
      }
    }
    if (FOLDER_CHANGERS.has(programName(simple.words[commandWordIndex(simple.words)].text))) moved = true;
  }
  return scripts;
}

export function sameScripts(left, right) {
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every((key) => left[key] === right[key]);
}
