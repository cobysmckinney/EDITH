// The script files a shell command runs, as far as its text shows, and what
// they contain. An "always allow" rule records this beside the command's text
// and folder (src/approvals.js), so the rule stops covering the command when
// a file it runs is edited, replaced, or appears where there was none.
//
// commandScripts(command, folder) returns
//   { "<canonical path>": "<sha256 hex>" | "missing" }   possibly empty
//   null   what the command runs cannot be established (a program or file
//          named through a variable, substitution or wildcard, a relative
//          file after the command changed folder or in a folder named that
//          way (pwsh -WorkingDirectory $d), a shell fed another
//          command's output, eval of a variable, text that cannot be read to
//          its end or is nested too deeply, too many or too large files, an
//          unreadable file)
// The caller treats null as "no rule covers this call".
//
// The commands come from the classifier's own reading of the command line
// (commandsRun, src/command-safety.js): every simple command, the command
// behind a control word or a prefix (then, !, sudo -u deploy, timeout 60,
// xargs, find -exec), the command line of a nested shell (bash -c '...',
// eval '...', pwsh -Command '...', found from the folder -WorkingDirectory
// names) and the body of a here-document a shell reads. A file counts
// as run by a command when it is
//   - the command word and written as a path (./deploy, .\build.ps1,
//     C:\tools\x.exe);
//   - named anywhere with an extension that exists to be run or loaded
//     (.ps1, .bat, .sh, .exe, .reg, ...);
//   - an existing file given to an interpreter (python tool.py, bash deploy,
//     node build.js, source lib) or fed to a command with "<";
//   - an existing executable file named as a path anywhere else, so a
//     program behind a prefix this reader does not know (flock x ./deploy)
//     is still recorded. Windows has no executable bit; there the
//     extension decides.
// Scripts those files load in turn, files a program finds by itself
// (npm run, make) and what code in another language runs (python -c,
// python <<EOF) are not seen.
import { createHash } from "node:crypto";
import { closeSync, openSync, readSync, statSync } from "node:fs";
import { extname, isAbsolute, resolve } from "node:path";
import { canonicalPath, expandHome } from "./paths.js";
import { commandsRun, defaultShell } from "./command-safety.js";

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
  "rscript", "osascript", "java", "javaw", "regedit", "msiexec", "rundll32", "regsvr32", "source"]);
// Commands whose first argument is the program or file they start.
const LAUNCHERS = new Set(["source", "start", "start-process", "saps", "invoke-item", "ii"]);
const FOLDER_CHANGERS = new Set(["cd", "chdir", "set-location", "sl", "pushd", "push-location", "popd", "pop-location"]);
const EXPANSION = /[$`%*?[\]]/;

const toSlashes = (path) => path.replace(/\\/g, "/");
const isPathLike = (text) => /[\\/]/.test(text) || text.startsWith("~");

// "C:\Python311\python3.11.exe" and "python3" are both "python".
function programName(text = "") {
  const name = text.split(/[\\/]/).pop().toLowerCase().replace(/\.(exe|cmd|bat|com)$/, "");
  return name.replace(/[\d.]+$/, "") || name;
}

const isOption = (text) => text.startsWith("-");
// "--config=./x.sh" and "-File:.\x.ps1" name the file after the option.
const optionValue = (text) => text.replace(/^--?[\w-]+[=:]/, "");
// A word that is nothing but a variable or a substitution.
const WHOLE_VARIABLE = /^(?:\$\{?[\w:]+\}?|\$[@*#?!$]|%\w+%|[$<]?\(\.\.\.\))$/;

// True when the shell works out the command word as it runs: a variable
// ($TOOL args, %TOOL% args) or a substitution. PowerShell reads a line that
// starts with a variable as an expression, not a command, unless it is
// called ("& $tool", ". $profile"); behind a launcher the word is run
// whatever it looks like.
function namedAtRunTime(word, shell, launched) {
  if (launched) return EXPANSION.test(word.value);
  if (shell === "powershell") return false;
  return /\$|%[^%\s]+%/.test(word.value) || (word.quoted && word.value.includes("(...)"));
}

// The words of one command that may name a file it runs: [{ text, kind }],
// or null when the file it runs is named at run time. kind is "run" (the
// command itself), "script" (an extension that is run or loaded), "argument"
// (a file an interpreter is given) or "executable" (any other path).
function fileWords({ list, shell, launched, sourced }) {
  const words = list.filter((token) => !token.descriptor && token.value);
  if (!words.length) return [];
  const program = programName(words[0].value);
  const interpreter = INTERPRETERS.has(program);
  // The first word that is not an option: the script of an interpreter, the
  // program of a launcher.
  const given = words.findIndex((word, index) => index > 0 && !isOption(word.value));
  const started = LAUNCHERS.has(program) ? given : -1;
  // The script of "bash $SCRIPT" or "python3 $TOOL x" cannot be read.
  if (interpreter && given > 0 && !words[given].source && WHOLE_VARIABLE.test(words[given].value)) return null;
  const candidates = [];
  for (const [index, word] of words.entries()) {
    const commandWord = (index === 0 || index === started) && !word.source;
    const text = commandWord ? word.value : optionValue(word.value);
    if (commandWord && namedAtRunTime(word, shell, launched || index > 0)) return null;
    if (commandWord && isPathLike(text)) candidates.push({ text, kind: "run" });
    else if (RUN_EXTENSIONS.has(extname(text).toLowerCase())) candidates.push({ text, kind: "script" });
    // ". lib" reads lib from this folder when no folder on PATH has one.
    else if (word.source || (index === 0 ? sourced : interpreter && !isOption(word.value))) candidates.push({ text, kind: "argument" });
    else if (index > 0 && isPathLike(text)) candidates.push({ text, kind: "executable" });
  }
  return candidates;
}

function regularFile(path) {
  try {
    const stats = statSync(path);
    return stats.isFile() ? stats : null;
  } catch { return null; }
}

// An argument that is a path and names an existing file with an executable
// bit. One that cannot be resolved (a wildcard, a relative name after the
// command changed folder) is left out: most such words are data.
function executableFiles(text, folder, moved) {
  const expanded = expandHome(text);
  if (EXPANSION.test(text) || (moved && !isAbsolute(expanded))) return [];
  const path = resolve(folder, expanded);
  const stats = regularFile(path);
  return stats && (stats.mode & 0o111) ? [{ path, stats }] : [];
}

// The files one candidate stands for: [{ path, stats | null }], or null when
// they cannot be known.
function candidateFiles({ text, kind }, folder, moved) {
  if (kind === "executable") return executableFiles(text, folder, moved);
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

// The folder a command's relative words are found from: the folders it was
// started in (pwsh -WorkingDirectory, Start-Process -WorkingDirectory; as
// written, outermost first) from the command's own folder. null when one is
// named through a variable or wildcard. A change of folder before it still
// makes relative words unknown (candidateFiles' moved).
function startFolder(folder, folders = []) {
  let at = folder;
  for (const text of folders) {
    if (!text || EXPANSION.test(text)) return null;
    at = resolve(at, expandHome(text));
  }
  return at;
}

export function commandScripts(command, folder, shell = defaultShell()) {
  if (typeof command !== "string" || typeof folder !== "string" || !folder) return null;
  const commands = commandsRun(command, { shell, cwd: folder });
  if (!commands) return null;
  const scripts = {};
  let budget = MAX_PINNED_BYTES;
  let moved = false;
  for (const run of commands) {
    const candidates = fileWords(run);
    if (!candidates) return null;
    const started = startFolder(folder, run.folders);
    for (const candidate of candidates) {
      const files = candidateFiles(candidate, started ?? folder, moved || started === null);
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
    if (FOLDER_CHANGERS.has(run.name)) moved = true;
  }
  return scripts;
}

export function sameScripts(left, right) {
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every((key) => left[key] === right[key]);
}
