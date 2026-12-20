// Moving Orion's data to another computer: node src/main.js export <folder>
// and import <folder> (also Settings, Data and transfer).
//
// The export is a plain folder (no archive format): edith-export.json, which
// says what it holds, and edith-data/ with a fixed allowlist of ~/.edith
// entries. Everything else stays: what is bound to this computer or account
// (the Microsoft 365 sign-in, host credentials, the browser profile with its
// cookies and site data), connections.json (never read), API keys unless
// asked for, and what is derived, bulky or this process's own state.
//
// Import copies those entries into the local data folder. It refuses while Orion runs and,
// unless --replace is given, when any of them already holds data here; with
// --replace the data it replaces is moved aside, not deleted. A file kept by
// a store that has its own export (`portable`) is checked as that store
// reads it and written through the store; one that is not usable is left
// out, and the import says so.
import { createHash } from "node:crypto";
import { readEnv } from "./env-names.js";
import { constants as fsConstants, closeSync, copyFileSync, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmdirSync, writeFileSync } from "node:fs";
import { removeTreeSync } from "./core/remove-tree.js";
import { copyFileInto, writeExclusiveFile } from "./file-writes.js";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { currentRelease } from "./update/release.js";
import { installRoot } from "./update/versions.js";
import { psQuote } from "./powershell-quote.js";
import { isElectronExecutable } from "./launcher-executable.js";
import { canonicalPath } from "./paths.js";
import { SETTINGS, settingDefinition } from "./settings-registry.js";
import { parseConfig } from "./config.js";
import { parseProviders, providerKeyIds } from "./providers.js";
import { keyStore } from "./key-store.js";
import { sameAddress } from "./provider-presets.js";
import { listProcesses, recordedEdithProcesses, scannedEdithProcesses, runtimeCacheDirectory } from "./update/uninstall.js";
import { DATA_DIR_LABEL, dataDir, dataDirLabel } from "./data-dir.js";
import { PREFERENCES_PATH, portablePreferences, restorePreferences } from "./desktop/preferences.js";
import { VISITS_PATH, portableVisits, restoreVisits } from "./browser/visits.js";

export const MANIFEST_NAME = "edith-export.json";
export const DATA_FOLDER = "edith-data";
const FORMAT = "edith-export";
// The names a later release writes. An export is read under either name, so
// one written by another copy of Orion, older or newer, still imports.
const EXPORT_FOLDERS = new Map([
  ["orion-export.json", "orion-data"],
  ["wingman-export.json", "wingman-data"],
  [MANIFEST_NAME, DATA_FOLDER],
]);
const MANIFEST_NAMES = [...EXPORT_FOLDERS.keys()];
const FORMATS = [FORMAT, "wingman-export", "orion-export"];

// A secret setting: one the settings registry marks secret (API_KEY,
// SEARCH_API_KEY, ...), or a key it does not know whose name says it holds a
// secret.
const SECRET_NAME = /(KEY|TOKEN|SECRET|PASSWORD)$/i;
function isSecretSetting(key) {
  const definition = settingDefinition(key);
  return definition ? definition.type === "secret" : SECRET_NAME.test(key);
}

function stripConfigKeys(text) {
  // Only a valid settings file can be stripped line by line.
  parseConfig(text, "config");
  const removed = [];
  const lines = text.split(/\r?\n/).filter((line) => {
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
    if (match && isSecretSetting(match[1])) { removed.push(match[1]); return false; }
    return true;
  });
  return { text: lines.join("\n"), removed };
}

function stripProviderKeys(text) {
  const saved = parseProviders(text);
  const removed = [];
  for (const provider of saved.providers ?? []) {
    if (provider && typeof provider.apiKey === "string" && provider.apiKey) { provider.apiKey = ""; removed.push(String(provider.name ?? provider.id ?? "provider")); }
  }
  return { text: `${JSON.stringify(saved, null, 2)}\n`, removed };
}

// An export that asks for keys gets them in plain text, from the file or,
// where the file no longer holds them, from the protected store
// (src/key-store.js; read here, never written to the export's own store).
function configWithKeys(text, store) {
  const values = parseConfig(text, "config");
  const secrets = SETTINGS.filter((entry) => entry.type === "secret").map((entry) => entry.key);
  const { values: keys, unavailable } = store.readForExport(secrets.map((key) => ({ name: `config:${key}`, fileValue: values[key] ?? "",
    binding: key === "API_KEY" ? values.API_URL ?? "" : null })), { sameBinding: sameAddress });
  const added = secrets.flatMap((key, i) => keys[i] ? [`${key}=${keys[i]}`] : []);
  return { text: added.length ? `${text.replace(/\s*$/, "")}\n${added.join("\n")}\n` : text, unavailable };
}

function providersWithKeys(text, store) {
  const saved = parseProviders(text);
  const ids = providerKeyIds(saved);
  const providers = [...ids.keys()]
    .filter((provider) => typeof provider.apiUrl === "string" && (provider.kind ?? "api") === "api");
  const { values, unavailable } = store.readForExport(providers.map((provider) => ({ name: `provider:${ids.get(provider)}`, fileValue: typeof provider.apiKey === "string" ? provider.apiKey : "",
    binding: provider.apiUrl })), { sameBinding: sameAddress });
  providers.forEach((provider, index) => { if (values[index]) provider.apiKey = values[index]; });
  return { text: `${JSON.stringify(saved, null, 2)}\n`, unavailable };
}

const KEYS_UNAVAILABLE = "Some protected API keys could not be read. Enter them again in Settings, AI model.";

// What moves with a profile. `keys` marks a file whose secrets are removed
// unless the user asks for them; `withKeys` puts back the ones held in the
// protected store when they are asked for. `portable` (text, now) is a
// store's file as the export writes it and the import checks it (throws when
// it is not usable); `restore` (value, path) writes it through that store.
// The desktop preferences and the browser history are files 6.4 never reads
// (#826): a 6.4 import of a newer export leaves them out by their ids.
export const CATEGORIES = Object.freeze([
  { id: "memory", path: "memory", directory: true, label: "Memories" },
  { id: "skills", path: "skills", directory: true, label: "Skills, with their history" },
  { id: "learning", path: "learning", directory: true, label: "Skill versions and learning records" },
  { id: "tools", path: "tools", directory: true, label: "Custom tools" },
  { id: "subagents", path: "subagents", directory: true, label: "Personal subagents" },
  { id: "sessions", path: "sessions", directory: true, label: "Saved and recovered conversations" },
  { id: "schedule", path: "schedule.json", label: "Scheduled tasks and bots" },
  { id: "bots", path: "bots", directory: true, label: "Bot notebooks, memory and skills" },
  { id: "runs", path: "schedule-runs", directory: true, label: "Task reports" },
  { id: "approvals", path: "approvals.json", label: "Permission rules" },
  { id: "usage", path: "usage.json", label: "Usage totals" },
  { id: "hosts", path: "hosts.json", label: "Remote host inventory (no credentials)" },
  { id: "bookmarks", path: "bookmarks.json", label: "Browser bookmarks" },
  { id: "notes", path: "notes.md", label: "Notes" },
  { id: "config", path: "config", label: "Settings", keys: stripConfigKeys, withKeys: configWithKeys },
  { id: "providers", path: "providers.json", label: "Model providers", keys: stripProviderKeys, withKeys: providersWithKeys },
  { id: "preferences", path: basename(PREFERENCES_PATH), label: "Desktop preferences", portable: portablePreferences, restore: restorePreferences },
  // Addresses and titles only: never the browser profile (cookies, stored site data, passwords).
  { id: "browser-history", path: basename(VISITS_PATH), label: "Browser history", portable: portableVisits, restore: restoreVisits },
].map(Object.freeze));

// Said with every export and import: what is not in an export, and why.
export const NOT_MOVED = Object.freeze([
  "the Microsoft 365 sign-in (encrypted for this Windows account on this computer): sign in again in Settings, Accounts",
  "the GitHub CLI sign-in (connect your own account in Settings, Accounts)",
  "Orion's browser profile, with its sign-ins, cookies and site data: sign in to those sites again in the Browser panel",
  "remote host credentials (encrypted for this account): store them again with host_credential_set",
  "connections.json, the retired connector's tokens, which Orion never reads",
  "the event log, debug packs, crash dumps, the search index, downloads, attachments, generated files, update downloads and the dictation model",
  "health baselines, which describe this computer",
  "locks, background-process records, the open-chat list and the tour state",
]);

const SKIPPED_FILE = /\.(lock|tmp)$/i;
// A text file edited on Windows can have a byte-order mark. The stores
// accept it, so their portable copies and the import checks must too.
const readText = (path) => readFileSync(path, "utf8").replace(/^\uFEFF/, "");

// Anything inside a destination, including a link or a file the export
// skips, would otherwise be removed along with a failed import.
function holdsData(path) {
  const stats = lstatSync(path, { throwIfNoEntry: false });
  if (!stats) return false;
  return !stats.isDirectory() || readdirSync(path).some((name) => holdsData(join(path, name)));
}

// Config stores have a recovery copy next to the main file. Keep the
// destination's pair together when replacing a category. A record (such
// as browser history) never creates or owns a file ending in .bak.
const CONFIG_STORES = new Set(["schedule", "approvals", "hosts", "bookmarks", "config", "providers", "preferences"]);
function localPaths(category) {
  return CONFIG_STORES.has(category.id) ? [category.path, `${category.path}.bak`] : [category.path];
}

// Count the files we actually copy. With no destination this is the same
// walk for an import preview. Never follow a link in either direction.
function transferTree(source, destination = null, copied = null, visitFile = null) {
  let files = 0, bytes = 0, links = 0;
  let buffer;
  function visit(from, to) {
    const stats = lstatSync(from);
    if (stats.isSymbolicLink()) { links++; return; }
    if (stats.isDirectory()) {
      if (to) {
        try {
          mkdirSync(to, { mode: 0o700 });
          if (copied) rememberCopy(to, copied);
        } catch (error) {
          if (error.code !== "EEXIST" || !lstatSync(to).isDirectory()) throw error;
        }
      }
      // A writer can release a lock or rename a temporary file between
      // listing this folder and statting it. Skip those files by name.
      const entries = readdirSync(from, { withFileTypes: true });
      if (visitFile) entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
      for (const entry of entries) {
        if (!entry.isDirectory() && SKIPPED_FILE.test(entry.name)) continue;
        visit(join(from, entry.name), to && join(to, entry.name));
      }
    } else if (stats.isFile()) {
      visitFile?.(from);
      if (to && copied) {
        // Keep the output descriptor so even a mid-copy failure can remove
        // our partial file without touching a concurrent writer's file.
        buffer ??= Buffer.allocUnsafe(64 * 1024);
        writeExclusiveFile(to, fd => copyFileInto(fd, from, buffer), stats.mode & 0o777);
        bytes += rememberCopy(to, copied);
      } else if (to) {
        copyFileSync(from, to, fsConstants.COPYFILE_EXCL);
        bytes += lstatSync(to).size;
      } else bytes += stats.size;
      files++;
    }
  }
  visit(source, destination);
  return { files, bytes, links };
}

// The data folder itself, never a link to it: after the move (#765)
// ~/.edith is a junction to ~/.orion, and an export, import or --replace
// acts on the real folder, whichever name led to it.
function transferFolder(home) {
  const folder = dataDir({ home });
  try { return lstatSync(folder).isSymbolicLink() ? realpathSync.native(folder) : folder; } catch { return folder; }
}

// Whether path is folder or inside it, compared as the file system sees them
// (case on Windows, links, short names): ~/.edith-export is not inside ~/.edith.
function isWithin(folder, path) {
  const rest = relative(canonicalPath(folder), canonicalPath(path));
  return rest === "" || (rest !== ".." && !rest.startsWith(`..${sep}`) && !isAbsolute(rest));
}

function folderIsEmpty(folder) {
  try { return readdirSync(folder).length === 0; } catch (error) { return error.code === "ENOENT"; }
}

function removeExportEntry(path, created) {
  const current = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!current) return;
  if (current.dev !== created.dev || current.ino !== created.ino) throw new Error("Export entry changed.");
  removeTreeSync(path, { maxRetries: 3 });
}

// Writes an export of the data in this home into folder (new or empty). Returns
// { folder, manifest, removedKeys }.
export function exportData(folder, { home = homedir(), withKeys = false, version = currentRelease(installRoot(fileURLToPath(new URL("../", import.meta.url)))).version, now = new Date() } = {}) {
  if (typeof withKeys !== "boolean") throw new Error("Choose whether to include API keys.");
  if (typeof folder !== "string" || !folder.trim()) throw new Error("Name a folder to export to.");
  const target = resolve(folder);
  const source = transferFolder(home);
  if (!existsSync(source)) throw new Error(`There is no Orion data to export (${source} does not exist).`);
  if (isWithin(source, target)) throw new Error("Export to a folder outside your Orion data folder.");
  if (!folderIsEmpty(target)) throw new Error(`${target} is not empty. Choose a new or empty folder.`);
  mkdirSync(target, { recursive: true, mode: 0o700 });
  // Only this export owns the new data folder. A failed export may
  // already contain plain-text keys, so clean it up before reporting it.
  const payload = join(target, DATA_FOLDER);
  mkdirSync(payload, { mode: 0o700 });
  const created = lstatSync(payload, { bigint: true });
  const path = join(target, MANIFEST_NAME);
  let createdManifest;
  try {
    const { manifest, removedKeys } = writeExport(source, payload, { withKeys, version, now });
    const fd = openSync(path, "wx", 0o600);
    try {
      createdManifest = fstatSync(fd, { bigint: true });
      writeFileSync(fd, `${JSON.stringify(manifest, null, 2)}\n`);
      fsyncSync(fd);
    }
    finally { closeSync(fd); }
    return { folder: target, manifest, removedKeys };
  } catch (error) {
    try {
      removeExportEntry(payload, created);
      if (createdManifest) removeExportEntry(path, createdManifest);
    } catch {
      throw new Error(`The export failed and could not be fully cleaned up. Check ${target} for partial files.${withKeys ? " They may include plain-text API keys." : ""}`, { cause: error });
    }
    throw error;
  }
}

function writeExport(source, payload, { withKeys, version, now }) {
  const included = [], removedKeys = [], leftOut = [];
  for (const category of CATEGORIES) {
    const from = join(source, category.path);
    const stats = lstatSync(from, { throwIfNoEntry: false });
    if (!stats) continue;
    if (stats.isSymbolicLink()) { leftOut.push(`${category.label}: ${category.path} is a link, which an export never follows; copy what it points to yourself`); continue; }
    if (category.directory ? !stats.isDirectory() : !stats.isFile()) {
      leftOut.push(`${category.label}: not exported (the item was not the expected type)`);
      continue;
    }
    const to = join(payload, category.path);
    if (category.portable) {
      let value;
      try { value = category.portable(readText(from), now.getTime()); } catch { leftOut.push(`${category.label}: not exported (the file could not be read)`); continue; }
      writeFileSync(to, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    } else if (category.keys && !withKeys) {
      let stripped;
      // A file that cannot be read cannot have its keys removed: it stays here.
      try { stripped = category.keys(readText(from)); } catch { leftOut.push(`${category.label}: not exported (the file could not be read)`); continue; }
      const { text, removed } = stripped;
      writeFileSync(to, text, { mode: 0o600, flag: "wx" });
      removedKeys.push(...removed.map((name) => `${category.label}: ${name}`));
    } else if (category.withKeys) {
      let result;
      try { result = category.withKeys(readText(from), keyStore({ directory: join(source, "keys") })); }
      catch { leftOut.push(`${category.label}: not exported (the file could not be read)`); continue; }
      if (result.unavailable && !leftOut.includes(KEYS_UNAVAILABLE)) leftOut.push(KEYS_UNAVAILABLE);
      writeFileSync(to, result.text, { mode: 0o600, flag: "wx" });
    } else {
      const { files, bytes, links } = transferTree(from, to);
      if (links) leftOut.push(`${category.label}: skipped ${links} ${links === 1 ? "link" : "links"} in the folder`);
      if (files) included.push({ id: category.id, path: category.path, files, bytes });
      continue;
    }
    included.push({ id: category.id, path: category.path, files: 1, bytes: lstatSync(to).size });
  }
  const manifest = { format: FORMAT, version: 1, edith: version, created_at: now.toISOString(), keys_included: withKeys === true,
    categories: included, not_moved: [...leftOut, ...NOT_MOVED, ...(withKeys ? [] : ["API keys: enter them again in Settings, AI model"])] };
  return { manifest, removedKeys };
}

// The export's manifest, checked. Categories are taken from the known list
// by id, so a manifest can never name a path of its own.
export function readExport(folder) {
  const source = resolve(String(folder ?? ""));
  const entry = (name) => lstatSync(join(source, name), { throwIfNoEntry: false });
  const manifestName = MANIFEST_NAMES.find(entry) ?? MANIFEST_NAME;
  let manifest;
  try {
    if (!entry(manifestName)?.isFile()) throw new Error("Not a file.");
    manifest = JSON.parse(readText(join(source, manifestName)));
  }
  catch { throw new Error(`${source} is not an Orion export (it has no readable ${MANIFEST_NAME}).`); }
  if (!FORMATS.includes(manifest?.format) || manifest.version !== 1 || !Array.isArray(manifest.categories)) throw new Error(`${source} holds an export this version of Orion cannot read.`);
  const folders = [EXPORT_FOLDERS.get(manifestName), ...EXPORT_FOLDERS.values()];
  const contentFolder = folders.find(entry) ?? folders[0];
  if (!entry(contentFolder)?.isDirectory()) throw new Error(`The data folder in ${source} is missing or is a link. Choose a complete Orion export.`);
  const ids = new Set(manifest.categories.map((entry) => entry?.id));
  const categories = CATEGORIES.filter((category) => ids.has(category.id));
  const release = [manifest.orion, manifest.wingman, manifest.edith].find((value) => typeof value === "string" && value);
  return { folder: source, contentFolder, manifest, categories, keysIncluded: manifest.keys_included === true,
    createdAt: typeof manifest.created_at === "string" ? manifest.created_at.slice(0, 40) : "", edith: release ? release.slice(0, 40) : "" };
}

// A source can change between the preview and the copy. Check both.
// Old exports can omit counts or give the original sizes of settings
// before keys were stripped and portable values were serialized. Compare
// sizes only for categories that have always been copied byte for byte.
function checkTransferred(exported, category, { files, bytes, links }) {
  const expected = exported.manifest.categories.find((item) => item?.id === category.id);
  const short = !category.keys && !category.portable && Number.isSafeInteger(expected?.bytes) && bytes < expected.bytes;
  if (links || !files || short || (Number.isSafeInteger(expected?.files) && files < expected.files)) {
    throw Object.assign(new Error(`The export is incomplete for ${category.label}.`), { code: "EINCOMPLETE" });
  }
}

function checkImportSource(exported, category, now, values) {
  const from = join(exported.folder, exported.contentFolder, category.path);
  const stats = lstatSync(from);
  if (category.directory) {
    if (!stats.isDirectory()) throw new Error("Not a portable folder.");
    checkTransferred(exported, category, transferTree(from));
  } else {
    if (!stats.isFile()) throw new Error("Not a file.");
    checkTransferred(exported, category, { files: 1, bytes: stats.size });
    if (category.portable) {
      const value = category.portable(readText(from), now.getTime());
      values?.set(category.id, value);
    } else if (category.id === "config") parseConfig(readText(from), from);
    else if (category.id === "providers") parseProviders(readText(from));
    else if (category.path.endsWith(".json")) JSON.parse(readText(from));
  }
}

// Both the command shown in Settings and the import itself use the same
// checks. Only the actual import keeps the checked values to write.
function planImport(folder, home, now, values) {
  const exported = readExport(folder);
  const target = transferFolder(home);
  if (isWithin(target, exported.folder) || isWithin(join(exported.folder, exported.contentFolder), target)) {
    throw new Error("Choose an export outside your Orion data folder.");
  }
  const categories = [], unusable = [];
  // Recognize our own warning without displaying arbitrary manifest text.
  const omissions = exported.manifest.not_moved;
  if (Array.isArray(omissions) && omissions.includes(KEYS_UNAVAILABLE)) unusable.push(KEYS_UNAVAILABLE);
  for (const category of exported.categories) {
    try { checkImportSource(exported, category, now, values); }
    catch (error) {
      const reason = category.directory ? "the folder in the export is incomplete, unreadable or contains links"
        : error.code === "EINCOMPLETE" ? "the file in the export is incomplete" : "the file in the export could not be read";
      unusable.push(`${category.label}: not imported (${reason}).`);
      continue;
    }
    const conflict = localPaths(category).some((path) => holdsData(join(target, path)));
    categories.push({ id: category.id, label: category.label, path: category.path, conflict });
  }
  return { ...exported, categories, unusable };
}

export function previewImport(folder, { home = homedir() } = {}) {
  return planImport(folder, home, new Date());
}

// Scheduled tasks whose working folder does not exist on this computer.
function missingJobFolders(home) {
  let jobs = [];
  try { jobs = JSON.parse(readText(join(transferFolder(home), "schedule.json"))); } catch { return []; }
  const list = Array.isArray(jobs) ? jobs : Array.isArray(jobs?.jobs) ? jobs.jobs : [];
  return list.filter((job) => typeof job?.workspace === "string" && job.workspace && !existsSync(job.workspace))
    .map((job) => `${String(job.name ?? job.id).slice(0, 80)} (${job.workspace.slice(0, 200)})`);
}

// What the user has to do again after an import. unusable: categories left
// out because their file in the export could not be used.
function redoList(imported, keysIncluded, home, unusable = []) {
  const ids = new Set(imported.map((category) => category.id));
  const redo = [...unusable];
  if (!keysIncluded && (ids.has("config") || ids.has("providers"))) redo.push("Enter your API keys again in Settings, AI model (the export did not include them).");
  redo.push("Reconnect Microsoft 365 and GitHub in Settings, Accounts, if you used them.");
  redo.push("Sign in again to the websites you used in Orion's browser.");
  if (ids.has("hosts")) redo.push("Store remote host credentials again (host_credential_set); they never leave the computer they were saved on.");
  for (const job of missingJobFolders(home)) redo.push(`Scheduled task ${job}: that folder does not exist here; edit or recreate the task.`);
  redo.push("Download the dictation model again in Settings if you used dictation.");
  return redo;
}

// Rollback owns this entire folder, so it must never share a previous
// backup, even if the clock repeats a timestamp or the name is a link.
function newImportBackup(target, now) {
  const stem = join(target, `import-backup-${now.toISOString().replace(/[:.]/g, "-")}`);
  for (let index = 1; ; index++) {
    const folder = index === 1 ? stem : `${stem}-${index}`;
    try { mkdirSync(folder, { mode: 0o700 }); return folder; }
    catch (error) { if (error.code !== "EEXIST") throw error; }
  }
}

// Record only entries the import actually created. Another program can
// add files even to a new folder or change a copy before a later failure.
function rememberCopy(path, copied) {
  const stats = lstatSync(path, { bigint: true });
  const { dev, ino, size, mtimeNs } = stats;
  copied.push({ path, dev, ino, size, mtimeNs, directory: stats.isDirectory() });
  return Number(size);
}

function undoImport(target, backup, copied, movedAside) {
  let undone = true;
  for (const entry of copied.reverse()) {
    try {
      const current = lstatSync(entry.path, { bigint: true, throwIfNoEntry: false });
      if (!current) continue;
      if (current.dev !== entry.dev || current.ino !== entry.ino ||
          (!entry.directory && (current.size !== entry.size || current.mtimeNs !== entry.mtimeNs))) {
        undone = false;
        continue;
      }
      // Only remove a folder if all its children were ours and are gone.
      if (entry.directory) rmdirSync(entry.path);
      else removeTreeSync(entry.path);
    } catch { undone = false; }
  }
  let remaining = null;
  for (const path of movedAside.reverse()) {
    const to = join(target, path);
    try {
      if (lstatSync(to, { throwIfNoEntry: false })) { remaining = backup; continue; }
      renameSync(join(backup, path), to);
    } catch { remaining = backup; }
  }
  if (backup && !remaining) {
    try { rmdirSync(backup); } catch { /* keep an unexpected file */ }
  }
  return { undone: undone && !remaining, remaining };
}

function importCategory(preview, category, target, values, copied) {
  const to = join(target, category.path);
  const definition = CATEGORIES.find((entry) => entry.id === category.id);
  if (!values.has(category.id)) {
    const from = join(preview.folder, preview.contentFolder, category.path);
    checkTransferred(preview, definition, transferTree(from, to, copied));
    return;
  }
  const paths = localPaths(category).map((path) => join(target, path));
  if (paths.some((path) => lstatSync(path, { throwIfNoEntry: false }))) throw new Error(`${category.label} changed during import.`);
  definition.restore(values.get(category.id), to);
  for (const path of paths) if (existsSync(path)) rememberCopy(path, copied);
}

// Bind the confirmation to the exact categories, replacement decision and
// bytes that were previewed. Compare the copy before committing the import,
// including its relative file names. Portable stores write validated values
// rather than the original bytes. Neither digest is exposed over IPC.
function importSelection({ folder, contentFolder, categories, keysIncluded, createdAt, edith, unusable }) {
  return JSON.stringify({ folder, contentFolder, categories, keysIncluded, createdAt, edith, unusable });
}

function importDigest(root, categories, values) {
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(64 * 1024);
  for (const category of categories) {
    hash.update(JSON.stringify(category.id));
    if (values.has(category.id)) {
      hash.update(JSON.stringify(values.get(category.id)));
      continue;
    }
    const { links } = transferTree(join(root, category.path), null, null, (path) => {
      const fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
      try {
        const info = fstatSync(fd);
        if (!info.isFile()) throw new Error("An import file changed. Review the export again.");
        hash.update(JSON.stringify([relative(root, path), info.size]));
        let bytes = 0;
        for (let n; (n = readSync(fd, buffer, 0, buffer.length)) > 0; ) {
          hash.update(buffer.subarray(0, n));
          bytes += n;
        }
        if (bytes !== info.size) throw new Error("An import file changed. Review the export again.");
      } finally { closeSync(fd); }
    });
    if (links) throw new Error("The export contains links. Choose a complete export.");
  }
  return hash.digest("hex");
}

export function reviewDesktopImport(folder, options = {}) {
  const home = options.home ?? homedir();
  const values = new Map();
  const now = new Date();
  const preview = planImport(folder, home, now, values);
  if (!preview.categories.length) throw new Error("This folder holds no usable Orion data.");
  const root = join(preview.folder, preview.contentFolder);
  return {
    view: desktopImportView(preview, { ...options, home }),
    review: { time: now.getTime(), selection: importSelection(preview), digest: importDigest(root, preview.categories, values) },
  };
}

function checkedPlan(folder, home, now, values, review) {
  const preview = planImport(folder, home, review ? new Date(review.time) : now, values);
  if (review && importSelection(preview) !== review.selection) throw new Error("The export or the data here changed. Review the export again.");
  return preview;
}

// Detect a changed selection or new local conflict before closing any chat.
// The actual import repeats this check under shutdown and verifies all bytes.
export function checkDesktopImport({ folder, review }, { home = homedir() } = {}) {
  if (!review?.digest) throw new Error("Review the export before importing it.");
  checkedPlan(folder, home, null, new Map(), review);
  return true;
}

// Imports into this home’s data folder. Throws, changing nothing, when data is
// already there and replace is not set. A failure partway is undone; if that
// cannot be done either, the error names the backup folder that holds what
// was replaced. Returns { imported, backup, redo }.
export function importData(folder, { home = homedir(), replace = false, now = new Date(), review = null } = {}) {
  if (typeof replace !== "boolean") throw new Error("Choose whether to replace existing data.");
  const values = new Map();
  const preview = checkedPlan(folder, home, now, values, review);
  const { categories, unusable } = preview;
  if (!categories.length) throw new Error(`${preview.folder} holds nothing to import.`);
  const conflicts = categories.filter((category) => category.conflict);
  if (conflicts.length && !replace) {
    throw Object.assign(new Error(`Orion already has data here for: ${conflicts.map((category) => category.label).join(", ")}. Nothing was imported. ` +
      "Run the import again with --replace to replace it (what it replaces is moved aside, not deleted)."), { conflicts });
  }
  const target = transferFolder(home);
  mkdirSync(target, { recursive: true, mode: 0o700 });
  const backup = conflicts.length ? newImportBackup(target, now) : null;
  const movedAside = [], copied = [];
  try {
    for (const path of conflicts.flatMap(localPaths)) {
      const from = join(target, path);
      if (!lstatSync(from, { throwIfNoEntry: false })) continue;
      mkdirSync(dirname(join(backup, path)), { recursive: true, mode: 0o700 });
      renameSync(from, join(backup, path));
      movedAside.push(path);
    }
    for (const category of categories) importCategory(preview, category, target, values, copied);
    if (review && importDigest(target, categories, values) !== review.digest) {
      throw new Error("An export file changed after review. Review the export again.");
    }
  } catch (error) {
    const { undone, remaining } = undoImport(target, backup, copied, movedAside);
    const outcome = undone ? "Nothing was imported; your data here is as it was."
      : remaining ? `The import is incomplete. What it replaced is in ${remaining}. Check the files in ${target} before restoring them.`
        : `The import is incomplete. Check for changed files in ${target} before importing again.`;
    throw Object.assign(new Error(`The import failed (${error.message}). ${outcome}`), { cause: error, backup: remaining, incomplete: !undone || Boolean(remaining) });
  }
  return { imported: categories, backup, redo: redoList(categories, preview.keysIncluded, home, unusable) };
}

// Orion processes that would race an import: [{ pid, what }].
function otherOrionProcesses(home, ownProcesses = []) {
  const root = installRoot(fileURLToPath(new URL("../", import.meta.url)));
  const selfPids = new Set([process.pid, process.ppid, ...ownProcesses]);
  return [...recordedEdithProcesses({ root, home, selfPids }),
    ...scannedEdithProcesses(listProcesses(), { root, runtimeDirectory: runtimeCacheDirectory(), selfPids })];
}

// After the initiating desktop has released its stores. Its renderer, GPU
// and other Electron helpers are still running, but no other host may be.
export function finishDesktopImport({ folder, review, ownProcesses }, { home = homedir(), running = otherOrionProcesses } = {}) {
  if (!review?.digest) throw new Error("Review the export before importing it.");
  if (running(home, ownProcesses).length) throw new Error("Another Orion process is running. Close it and review the export again.");
  return importData(folder, { home, replace: true, review });
}

// `orion` (and `edith`) is the command the installers create; a Windows install has no
// Node.js to run src/main.js with (#565).
export const TRANSFER_USAGE = [
  "Usage: orion export <folder> [--with-keys]    (or: node src/main.js export ...)",
  "       orion import <folder> [--replace]      (or: node src/main.js import ...)",
  "",
  "export copies your memories, skills, tools, subagents, conversations, schedule, bots,",
  "permission rules, usage totals, host inventory, browser bookmarks and history, and settings",
  "into a new or empty folder.",
  "  --with-keys  also copy your API keys. They are saved there in plain text: keep the folder private.",
  `import copies an export into ${DATA_DIR_LABEL} on this computer. Close Orion first.`,
  `  --replace    replace data Orion already has here (it is moved aside into ${DATA_DIR_LABEL}/import-backup-*)`,
].join("\n");

const formatSize = (bytes) => (bytes >= 1_048_576 ? `${(bytes / 1_048_576).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`);

// options (tests): home, write, running.
export function runTransfer(mode, args = [], options = {}) {
  const write = options.write ?? ((text) => process.stdout.write(`${text}\n`));
  const home = options.home ?? homedir();
  const flags = new Set(mode === "export" ? ["--with-keys"] : ["--replace"]);
  const folder = args.find((arg) => !arg.startsWith("--"));
  const unknown = args.find((arg) => arg.startsWith("--") && !flags.has(arg));
  if (!folder || unknown || args.filter((arg) => !arg.startsWith("--")).length > 1) { write(TRANSFER_USAGE); return 2; }
  try {
    if (mode === "export") {
      const withKeys = args.includes("--with-keys");
      const { folder: written, manifest, removedKeys } = exportData(folder, { home, withKeys });
      write([`Exported to ${written}:`, ...manifest.categories.map((entry) => `  ${CATEGORIES.find((category) => category.id === entry.id).label}  (${entry.files} ${entry.files === 1 ? "file" : "files"}, ${formatSize(entry.bytes)})`),
        "", withKeys ? "Any API keys in this export are in plain text. Keep this folder private and delete it once imported."
          : `API keys were left out${removedKeys.length ? ` (${removedKeys.join(", ")})` : ""}. Add --with-keys to include them.`,
        "", "Not in the export:", ...manifest.not_moved.map((line) => `  ${line}`)].join("\n"));
      return 0;
    }
    const running = options.running ?? otherOrionProcesses(home);
    if (running.length) {
      write(`Orion is running (${running.slice(0, 3).map(({ what, pid }) => `${what}, pid ${pid}`).join("; ")}). Close it, and let chats finishing in the background end, then import again. Nothing was imported.`);
      return 1;
    }
    const { imported, backup, redo } = importData(folder, { home, replace: args.includes("--replace") });
    write([`Imported into ${transferFolder(home)}:`, ...imported.map((category) => `  ${category.label}`),
      ...(backup ? ["", `What it replaced was moved to ${backup}.`] : []),
      "", "Still to do on this computer:", ...redo.map((line) => `  ${line}`)].join("\n"));
    return 0;
  } catch (error) {
    write(error.message);
    return 1;
  }
}

// Settings, Data and transfer. The folders come from dialogs in the main
// process; these return plain views.

// Exports into a new folder inside parent ("Orion export 2026-11-27").
export function exportForDesktop(parent, withKeys, { home = homedir(), now = new Date() } = {}) {
  if (typeof parent !== "string" || typeof withKeys !== "boolean") throw new Error("Invalid export.");
  const stem = join(parent, `Orion export ${now.toISOString().slice(0, 10)}`);
  let folder = stem;
  for (let index = 2; existsSync(folder); index++) folder = `${stem} (${index})`;
  const { manifest, removedKeys } = exportData(folder, { home, withKeys, now });
  return { folder, keysIncluded: withKeys, removedKeys: removedKeys.length,
    categories: manifest.categories.map((entry) => ({ label: CATEGORIES.find((category) => category.id === entry.id).label, files: entry.files })),
    notMoved: manifest.not_moved };
}

// One argument of the command the user pastes into their shell: PowerShell on
// Windows, a POSIX shell elsewhere. Single quotes, so a folder name such as
// "export$(...)" stays text and never runs.
const posixQuote = (text) => `'${String(text).replace(/'/g, "'\\''")}'`;
export const shellArgument = (text, platform = process.platform) => (platform === "win32" ? psQuote(text) : posixQuote(text));

// The command that runs the launcher with these arguments (already quoted).
// A Windows install has no Node.js (#565): the desktop runtime runs the
// launcher as Node, for this one command. The runtime is started directly,
// not through edith.cmd: cmd.exe would read a folder name such as R&D again.
function launcherCommand(main, args, { platform, program }) {
  const script = `${shellArgument(main, platform)} ${args}`;
  if (platform !== "win32" || !isElectronExecutable(program)) return `node ${script}`;
  return `$env:ELECTRON_RUN_AS_NODE='1'; & ${psQuote(program)} ${script}; Remove-Item Env:\\ELECTRON_RUN_AS_NODE`;
}

// What importing a chosen export would do, and the command that does it
// once Orion is closed (import refuses while Orion runs). program: what
// runs the launcher here (ORION_NODE, src/launcher-executable.js).
export function importPreviewForDesktop(folder, options = {}) {
  return desktopImportView(previewImport(folder, options), options);
}

function desktopImportView(preview, { home = homedir(), platform = process.platform, program = readEnv(process.env, "NODE") } = {}) {
  const main = join(installRoot(fileURLToPath(new URL("../", import.meta.url))), "src", "main.js");
  const replace = preview.categories.some((category) => category.conflict);
  const args = `import ${shellArgument(preview.folder, platform)}${replace ? " --replace" : ""}`;
  return { folder: preview.folder, createdAt: preview.createdAt, edith: preview.edith, keysIncluded: preview.keysIncluded,
    dataFolder: dataDirLabel(dataDir({ home }), { home }),
    categories: preview.categories.map(({ label, conflict }) => ({ label, conflict })),
    command: launcherCommand(main, args, { platform, program }), terminal: platform === "win32" ? "PowerShell" : "a terminal", notMoved: [...preview.unusable, ...NOT_MOVED] };
}

export function runTransferCli(mode, args) {
  process.exitCode = runTransfer(mode, args);
}
