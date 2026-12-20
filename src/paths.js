import { realpathSync, statSync, lstatSync, readdirSync } from "node:fs";
import { join, isAbsolute, resolve as _resolve, dirname, parse, basename, relative, sep } from "node:path";
import { homedir } from "node:os";
import { workspaceDirectory, workspaceConversation } from "./workspace.js";
import { botKnowledge } from "./bot-knowledge.js";
import {
  CONFIG_PATH, CONFIG_DIR, LEGACY_NOTES_PATH, AGENTS_FILENAME, SESSION_DIR, SCRATCH_DIR, PROVIDERS_PATH, BROWSER_PROFILE_DIR,
  CRASH_DIR, TOOL_RESULTS_DIR, SESSION_ID_PATTERN, MEMORY_DIR, SKILLS_DIR, BOTS_DIR, FILE_UNDO_DIR,
} from "./constants.js";
import { dataDirCandidates, LEGACY_DATA_FOLDER_NAME } from "./data-dir.js";

// Path resolution and safety checks live here so the file tools and the
// read/edit tools share one definition of "the user's own configuration".

export function expandHome(value) {
  if (value === "~") return homedir();
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    return join(homedir(), value.slice(2));
  }
  return value;
}

// The folder run_shell runs in for a cwd value: ~ expanded, a relative folder
// taken from base. Not checked: resolveShellCwd (src/shell.js) refuses one
// that is missing, and the approval check (src/approvals.js) only compares it.
export function shellFolder(value, base = workspaceDirectory()) {
  const target = expandHome(value);
  return isAbsolute(target) ? target : _resolve(base, target);
}

export function resolveAbsPath(pathStr) {
  const expanded = expandHome(String(pathStr));
  return isAbsolute(expanded) ? expanded : _resolve(workspaceDirectory(), expanded);
}

// realpathSync.native asks the OS for the final path, which also expands
// Windows 8.3 short names (C:\Users\COBYMC~1) that realpathSync keeps.
function realPath(value) {
  return realpathSync.native(value);
}

export function canonicalPath(value) {
  let result;
  try {
    result = localPathOfShare(realPath(value));
  } catch {
    // Resolve the nearest existing parent too: new files below a directory
    // symlink or short-name directory must receive the same protection as
    // existing targets.
    const absolute = _resolve(value);
    const parent = dirname(absolute);
    result = parent === absolute ? absolute : join(canonicalPath(parent), basename(absolute));
  }
  return process.platform === "win32" ? result.toLowerCase() : result;
}

// --- Network paths that lead back to this computer ---------------------------
//
// \\localhost\C$\Users\me\.edith is the same folder as C:\Users\me\.edith, and
// so is the same path through 127.0.0.1, the computer's own name or any share
// that covers it. The final path Windows reports for it is still the network
// one, so comparing path text finds it outside every protected folder.
//
// Such a path is recognised by what it points at: Windows reports the same
// volume and file id for a folder through either route. Walking up from the
// path, the first folder that is one of the anchors (the protected folders
// and every folder above them) gives the local path of everything below it.
// A network path that reaches no anchor stays as it is.

const isSharePath = (path) => process.platform === "win32" && /^\\\\[^\\?.]/.test(path);

function ancestors(path) {
  const list = [];
  for (let current = _resolve(path); ; current = dirname(current)) {
    list.push(current);
    if (dirname(current) === current) return list;
  }
}

// Identity of each anchor folder → its local path. Rebuilt when the folders
// Orion protects change (a chat choosing another folder).
let anchorCache = { key: "", map: new Map() };
function localAnchors() {
  const roots = [CONFIG_DIR, homedir(), workspaceDirectory(), process.cwd()];
  const key = roots.join("\n");
  if (anchorCache.key === key) return anchorCache.map;
  const map = new Map();
  for (const folder of roots.flatMap(ancestors)) {
    const identity = fileIdentity(statOrNull(folder));
    if (!identity || map.has(identity)) continue;
    // The final path, so a short name (C:\Users\COBYMC~1) maps to the long one.
    try { map.set(identity, realPath(folder)); } catch { map.set(identity, folder); }
  }
  anchorCache = { key, map };
  return map;
}

// Folders already looked up: a search over a share asks about every file in
// the same few folders.
const shareFolders = new Map();

function localPathOfShare(path) {
  if (!isSharePath(path)) return path;
  const folder = dirname(path);
  if (folder !== path && shareFolders.has(folder)) {
    const local = shareFolders.get(folder);
    return local === null ? path : join(local, basename(path));
  }
  const anchors = localAnchors();
  const below = [];
  let local = null;
  for (let current = path; ; current = dirname(current)) {
    const identity = fileIdentity(statOrNull(current));
    if (identity && anchors.has(identity)) { local = join(anchors.get(identity), ...below.reverse()); break; }
    if (dirname(current) === current) break;
    below.push(basename(current));
  }
  if (folder !== path) {
    if (shareFolders.size > 256) shareFolders.clear();
    shareFolders.set(folder, local === null ? null : dirname(local));
  }
  return local ?? path;
}

// Canonical forms of fixed locations (Orion's own directories, the home
// directory, the workspace) computed once per input string. Only the path
// being checked is resolved on every call.
const rootCanonicals = new Map();
function canonicalRoot(value) {
  let canonical = rootCanonicals.get(value);
  if (canonical === undefined) {
    canonical = canonicalPath(value);
    if (rootCanonicals.size > 256) rootCanonicals.clear();
    rootCanonicals.set(value, canonical);
  }
  return canonical;
}

// NTFS file IDs are 64-bit. As Numbers they lose precision, so two distinct
// files can report the same inode; identities therefore use BigInt stats.
function fileIdentity(stats) {
  return stats && stats.ino !== 0n ? `${stats.dev}:${stats.ino}` : null;
}

function statOrNull(path) {
  try { return statSync(path, { bigint: true }); } catch { return null; }
}

export function sameFile(pathA, pathB) {
  if (canonicalPath(pathA) === canonicalPath(pathB)) return true;
  const a = fileIdentity(statOrNull(pathA));
  return a !== null && a === fileIdentity(statOrNull(pathB));
}

// Every folder that is, or on a later start could be, Orion's data folder
// (src/data-dir.js): the one in use and the others by name. Writing
// ~/.orion's marker, config or tools/ while this copy runs on ~/.edith
// changes what the next start reads, and an older data folder left behind
// still holds keys, so each gets the same protection.
const dataFolders = () => dataDirCandidates({ current: CONFIG_DIR });

// The same paths in every data folder.
const inEveryDataFolder = (paths) => dataFolders().flatMap((folder) => paths.map((path) => join(folder, relative(CONFIG_DIR, path))));

// providers.json holds every saved provider's API key. connections.json is
// the retired connector's token file; graph/ holds the Microsoft 365 sign-in
// (src/graph/token-store.js).
const privateFiles = () => inEveryDataFolder([CONFIG_PATH, PROVIDERS_PATH, LEGACY_NOTES_PATH, join(CONFIG_DIR, "connections.json"),
  join(CONFIG_DIR, "graph", "token.bin"), join(CONFIG_DIR, "graph", "account.json")]);

// Folders private in full: saved sessions, the Microsoft 365 sign-in folder
// (its temporaries and anything the store adds later), saved API keys
// (src/key-store.js: keys/, encrypted keys and their index), remote hosts'
// credentials (src/credentials.js: PSCredential exports; the model only ever
// sees their name), the desktop's crash dumps (process memory), and the
// embedded browser's profile (src/desktop/main.js), whose cookies, Local
// Storage and saved form data are signed-in sessions on the user's sites.
const privateRecords = [SESSION_DIR, MEMORY_DIR, FILE_UNDO_DIR, join(CONFIG_DIR, "learning"), join(CONFIG_DIR, "index")];
const privateFolders = () => inEveryDataFolder([...privateRecords, join(CONFIG_DIR, "graph"), join(CONFIG_DIR, "keys"),
  join(CONFIG_DIR, "credentials"), CRASH_DIR, BROWSER_PROFILE_DIR]);

// Both sides are absolute canonical paths, with Windows case folded.
// A search need not compute a relative path against every protected
// directory for each file. Include the separator to distinguish siblings.
function insideCanonicalFolders(paths) {
  const roots = [...new Set(paths.map(canonicalRoot))];
  const prefixes = roots.map(root => root.endsWith(sep) ? root : root + sep);
  return target => roots.includes(target) || prefixes.some(prefix => target.startsWith(prefix));
}

// Long skills are read with read_file. Give a bot that path to its own
// skills, while keeping other bots' files and the main library private.
// The host's memory and session tools already limit their own reads.
function privateBotFiles() {
  const { id } = botKnowledge();
  const bots = insideCanonicalFolders(inEveryDataFolder([BOTS_DIR]));
  const mainSkills = id && insideCanonicalFolders(inEveryDataFolder([SKILLS_DIR]));
  const skills = id && join(canonicalRoot(BOTS_DIR), id, "skills");
  return target => mainSkills?.(target) || (bots(target) && !(skills && containsPath(skills, target)));
}

// Saved tool results (#793, src/result-store.js) are conversation content:
// the model's file tools may read the current conversation's folder,
// tool-results/<conversation id>/, and no other: not another chat's folder,
// not the tool-results folder itself. The check is on the canonical path,
// so ".." and links are resolved first: a link in the chat's own folder
// that leads elsewhere is judged by where it leads, and the chat's folder
// counts only where it really is (not when it is itself a link).
const toolResultsFolders = () => inEveryDataFolder([TOOL_RESULTS_DIR]);
function isOtherConversationsResult(target, roots, conversationId) {
  return roots.some((root) => {
    if (!containsPath(root, target)) return false;
    if (!conversationId || !SESSION_ID_PATTERN.test(conversationId)) return true;
    const own = join(root, process.platform === "win32" ? conversationId.toLowerCase() : conversationId);
    return !containsPath(own, target);
  });
}

// Copies of a private file beside it hold the same keys:
// - temporaries it is written through until they are renamed:
//   "providers.json.<id>.tmp" (src/store-file.js), ".config.<id>.tmp"
//   (src/file-writes.js) and ".config-<pid>-<id>.tmp";
// - the store layer's (src/core/store.js) last good copy "config.bak", and a
//   damaged file set aside as "config.unreadable-<time>";
// and those copies' own copies ("config.bak.<id>.tmp").
const COPY_NAME_FORMS = [
  /^\.(.+)\.[0-9a-f-]{8,}\.tmp$/i, /^(.+)\.[0-9a-f-]{8,}\.tmp$/i, /^\.(.+)-\d+-[0-9a-f-]{8,}\.tmp$/i,
  /^(.+)\.bak$/i, /^(.+)\.unreadable-.*$/i,
];

// Every file a name may be a copy of, nearest first: "config.bak.<id>.tmp"
// gives "config.bak" and "config". More than one form can fit a name, so
// each is followed.
function copyOwners(path) {
  const owners = new Set();
  let names = [basename(path)];
  for (let depth = 0; depth < 4 && names.length; depth++) {
    names = names.flatMap((name) => COPY_NAME_FORMS.map((form) => form.exec(name)?.[1]).filter(Boolean));
    for (const name of names) owners.add(join(dirname(path), name));
  }
  return [...owners];
}

// A private file's final path, and the entry's own path with its folder
// resolved: when the file is a link, its copies may be beside either (the
// config store writes beside the file it points to, src/config.js). The
// file itself is resolved on every check: a link made after Orion started
// still leads to its target.
function privateFileForms(file) {
  const name = basename(file);
  const entry = join(canonicalRoot(dirname(file)), process.platform === "win32" ? name.toLowerCase() : name);
  let exists;
  try { exists = Boolean(lstatSync(file, { throwIfNoEntry: false })); } catch { exists = true; }
  return exists ? [entry, canonicalPath(file)] : [entry];
}

// A hard link can put a memory, skill, notebook or saved session under
// another name in the workspace. Scan those folders only when a linked
// file needs checking. Never descend through symlinks or junctions.
function privateRecordIdentities() {
  const identities = new Set();
  const roots = inEveryDataFolder([...privateRecords, BOTS_DIR, SKILLS_DIR]);
  const folders = [...new Set(roots.map(path => join(canonicalRoot(dirname(path)), basename(path))))];
  while (folders.length) {
    const folder = folders.pop();
    try {
      const info = lstatSync(folder, { throwIfNoEntry: false });
      if (!info?.isDirectory() || info.isSymbolicLink()) continue;
      for (const entry of readdirSync(folder, { withFileTypes: true })) {
        if (entry.isSymbolicLink()) continue;
        const path = join(folder, entry.name);
        if (entry.isDirectory()) folders.push(path);
        else if (entry.isFile()) {
          const stats = lstatSync(path, { bigint: true, throwIfNoEntry: false });
          if (stats?.nlink > 1n) {
            const identity = fileIdentity(stats);
            if (identity) identities.add(identity);
          }
        }
      }
    } catch (err) {
      if (err.code !== "ENOENT") return null;
    }
  }
  return identities;
}

// Builds a privacy check that reuses the protected roots and the session
// listing across many calls, as a file search does. Pass the file's stats
// when they are already known to avoid another stat.
export function createPrivateFileChecker() {
  const privateCanonicals = privateFiles().flatMap(privateFileForms);
  const privateFolder = insideCanonicalFolders(privateFolders());
  const privateBotFile = privateBotFiles();
  const resultRoots = toolResultsFolders().map(canonicalRoot);
  const conversationId = workspaceConversation();
  const privateStats = privateFiles().map(statOrNull).filter(Boolean);
  const privateIdentities = new Set(privateStats.map(fileIdentity).filter(Boolean));
  // Rounded inodes are a cheap prefilter for known (Number) stats; a match
  // is confirmed with the file's exact identity.
  const privateInodes = new Set(privateStats.map((stats) => Number(stats.ino)));
  let recordIdentities;
  return function isPrivate(path, knownStats) {
    const target = canonicalPath(resolveAbsPath(path));
    if (privateCanonicals.includes(target) || copyOwners(target).some((owner) => privateCanonicals.includes(owner))
      || privateFolder(target) || privateBotFile(target)
      || isOtherConversationsResult(target, resultRoots, conversationId)) return true;
    const stats = knownStats ?? statOrNull(path);
    if (!stats) return false;
    const multiplyLinked = stats.isFile() && stats.nlink > 1;
    const identity = privateInodes.has(Number(stats.ino)) || multiplyLinked ? fileIdentity(knownStats ? statOrNull(path) : stats) : null;
    if (identity && privateIdentities.has(identity)) return true;
    // realpath resolves symlinks, not hardlinks. Only multiply linked files
    // need the private record identity scan.
    if (!stats.isFile() || stats.nlink <= 1) return false;
    if (recordIdentities === undefined) recordIdentities = privateRecordIdentities();
    if (recordIdentities === null) return true;
    return identity !== null && recordIdentities.has(identity);
  };
}

// A fresh checker per call so new checkpoints are always protected.
export function isPrivateConfigFile(path) {
  return createPrivateFileChecker()(path);
}

// --- Guidance files -----------------------------------------------------------
//
// Older releases and other tools can still follow these files as instructions.
// Keep them protected from edits, even though Orion no longer loads them.

// AGENTS.md of a folder and of every folder above it, outermost first.
export function agentsPathChain(startDirectory = workspaceDirectory()) {
  return ancestors(startDirectory).reverse().map((directory) => join(directory, AGENTS_FILENAME));
}

// The guidance file of the folder this chat works in.
export function workspaceAgentsPath() {
  return join(workspaceDirectory(), AGENTS_FILENAME);
}

// Guidance of this chat's folder, and of the directory Orion was started from,
// the default workspace for other chats.
function guidanceFiles() {
  const folders = new Set([workspaceDirectory(), process.cwd()]);
  return [...new Set([...folders].flatMap((folder) => agentsPathChain(folder)))];
}

// Case is ignored because the name reaches a file that differs only in case
// on Windows and, by default, on macOS, and a file that does not exist yet
// cannot be asked. Elsewhere this refuses a little more than it must.
function isGuidancePath(canonicalTarget) {
  const target = canonicalTarget.toLowerCase();
  return guidanceFiles().some((file) => canonicalRoot(file).toLowerCase() === target);
}

export function isSettingsFile(path) {
  const absolute = resolveAbsPath(path);
  const target = canonicalPath(absolute);
  const settings = [CONFIG_PATH, LEGACY_NOTES_PATH];
  if (settings.some((file) => canonicalRoot(file) === target) || isGuidancePath(target)) return true;
  // Another name for the same file: a link, or a path through a share.
  const identity = fileIdentity(statOrNull(absolute));
  return identity !== null && [...settings, ...guidanceFiles()].some((file) => identity === fileIdentity(statOrNull(file)));
}

// Anything the user manages through settings, project files or saved sessions is off
// limits to destructive tools. Matching is done on canonical paths so a symlink
// or a ".." segment cannot slip past the check.
// Every data folder, not only the one in use (dataFolders).
const protectedRoots = () => [CONFIG_PATH, LEGACY_NOTES_PATH, ...guidanceFiles(), SESSION_DIR, ...dataFolders(), SCRATCH_DIR];

function containsPath(parent, child) {
  const rel = relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith("../") && !rel.startsWith("..\\") && !isAbsolute(rel));
}

// A canonical path saved before the data folder moved (#765) spells it by
// ~/.edith's own real path. After the move ~/.edith is a link, and the same
// file's canonical path is under ~/.orion, so a saved path compared with a
// new one (src/task-evidence.js) is first brought to today's spelling. Any
// other path is returned as it is.
export function currentCanonicalPath(saved) {
  if (typeof saved !== "string" || !isAbsolute(saved)) return saved;
  try {
    const legacy = join(canonicalPath(homedir()), LEGACY_DATA_FOLDER_NAME);
    if (!containsPath(legacy, saved) || canonicalPath(join(homedir(), LEGACY_DATA_FOLDER_NAME)) === legacy) return saved;
    return canonicalPath(saved);
  } catch { return saved; }
}

// Whether a folder is, or holds, Orion's own directory or another data
// folder that exists: a copy of it would take the private files along to a
// place where they are no longer private.
export function holdsConfigDirectory(path) {
  const target = canonicalPath(resolveAbsPath(path));
  return dataFolders().some((folder) => (folder === CONFIG_DIR || statOrNull(folder)) && containsPath(target, canonicalRoot(folder)));
}

// The path as written, before and after its parent folders are resolved but
// not the entry itself. A link inside a protected folder (a skill linked
// from a dotfiles repository, or the whole skills folder linked) is that
// folder's own entry wherever it points: deleting, moving or editing it
// changes what Orion reads, so these forms are protected like the target.
function entryForms(absolute) {
  const fold = (value) => (process.platform === "win32" ? value.toLowerCase() : value);
  const parent = dirname(absolute);
  const withParentResolved = parent === absolute ? absolute : join(canonicalPath(parent), basename(absolute));
  return [fold(_resolve(absolute)), fold(withParentResolved)];
}

export function isProtectedPath(path) {
  const absolute = resolveAbsPath(path);
  const target = canonicalPath(absolute);
  if (protectedRoots().some((root) => containsPath(canonicalRoot(root), target))) return true;
  const forms = entryForms(absolute);
  if (protectedRoots().some((root) => {
    const roots = [canonicalRoot(root), process.platform === "win32" ? _resolve(root).toLowerCase() : _resolve(root)];
    return forms.some((form) => roots.some((candidate) => containsPath(candidate, form)));
  })) return true;
  // A second hardlink to a protected file has its own canonical path.
  const stats = statOrNull(path);
  if (!stats?.isFile() || stats.nlink <= 1) return false;
  const identity = fileIdentity(stats);
  return protectedRoots().some((root) => identity !== null && identity === fileIdentity(statOrNull(root)));
}

// Used for deletes and moves, where removing a parent also removes protection.
export function describeDestructivePath(path) {
  const protection = describeProtection(path);
  if (protection) return protection;
  const target = canonicalPath(resolveAbsPath(path));
  if (protectedRoots().some((root) => containsPath(target, canonicalRoot(root)))) {
    return "Refusing to remove or move a directory containing Orion user-managed files.";
  }
  return describeDeletionHazard(path);
}

// On Windows "notes.txt:hidden" is an alternate data stream of notes.txt, and
// "AGENTS.md::$DATA" is AGENTS.md itself under another spelling. A stream has
// no path of its own: until it exists it compares unequal to every protected
// file, and writing it changes a file the name does not appear to mention. A
// colon is not allowed in a Windows file name otherwise, so one after the
// drive or share is always such a name.
export function namesDataStream(path) {
  if (process.platform !== "win32") return false;
  const absolute = resolveAbsPath(path);
  return absolute.slice(parse(absolute).root.length).includes(":");
}

// Whether a path is in the saved tool results of a conversation other than
// the running one (or in the tool-results folder itself).
export function isOtherConversationResultPath(path) {
  return isOtherConversationsResult(canonicalPath(resolveAbsPath(path)), toolResultsFolders().map(canonicalRoot), workspaceConversation());
}

export function describeProtection(path) {
  if (isPrivateConfigFile(path)) {
    return isOtherConversationResultPath(path) ? "Saved tool results are readable only from their own chat: this is another chat's, or the folder of every chat's."
      : "Orion private configuration is not exposed to the model.";
  }
  if (namesDataStream(path)) return "A \":\" after the drive names an alternate data stream of another file on Windows, not a file of its own. Orion's file tools do not write, move or delete streams.";
  if (isSettingsFile(path)) return "Orion settings and AGENTS.md are user-managed.";
  if (isProtectedPath(path)) return "Orion's own configuration, skills, tools, and session files are user-managed.";
  return "";
}

// Refuse to remove a directory that contains the workspace, the home directory,
// or a filesystem root: a mistaken recursive delete there would be unrecoverable.
export function describeDeletionHazard(path) {
  const target = canonicalPath(resolveAbsPath(path));
  // The chat's chosen folder and the directory Orion was started from.
  const forbidden = [[workspaceDirectory(), "current workspace"], [process.cwd(), "current workspace"], [homedir(), "home directory"]];
  for (const [candidate, label] of forbidden) {
    const canonical = canonicalRoot(candidate);
    if (target === canonical) {
      return `refusing to delete ${resolveAbsPath(path)}: it is the ${label}.`;
    }
    if (canonical.startsWith(target + "\\") || canonical.startsWith(target + "/")) {
      return `refusing to delete ${resolveAbsPath(path)}: it contains the ${label}.`;
    }
  }
  const root = canonicalRoot(parse(resolveAbsPath(path)).root);
  if (target === root) return "refusing to delete a filesystem root.";
  return "";
}

// One wildcard translator for file-name filters (find_files, search_files)
// and approval path rules. "**" crosses directories; "*" and "?" stay within
// one segment. {a,b} alternatives are optional because approval rules have
// always treated braces literally.
export function wildcardToRegExp(pattern, { braces = true, ignoreCase = true } = {}) {
  const source = String(pattern);
  let regex = "";
  let inBrace = false;
  for (let index = 0; index < source.length; index++) {
    const character = source[index];
    if (braces && character === "{") {
      if (inBrace) throw new Error("Nested brace globs are not supported.");
      inBrace = true;
      regex += "(?:";
    } else if (braces && character === "}") {
      if (!inBrace) throw new Error("Unmatched glob brace.");
      inBrace = false;
      regex += ")";
    } else if (braces && character === "," && inBrace) regex += "|";
    else if (character === "*" && source[index + 1] === "*") {
      index++;
      // "**/" is zero or more whole folders: "**/notes.md" must not match
      // "secretnotes.md".
      if (source[index + 1] === "/") { regex += "(?:.*/)?"; index++; }
      else regex += ".*";
    } else if (character === "*") regex += "[^/]*";
    else if (character === "?") regex += "[^/]";
    else regex += character.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  if (inBrace) throw new Error("Unmatched glob brace.");
  return new RegExp(`^${regex}$`, ignoreCase ? "i" : "");
}
