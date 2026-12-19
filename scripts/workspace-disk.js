// A local checkout only. No user data, shared caches, adjacent worktrees or
// installed Orion versions are scanned. Nothing runs on npm install.
import { lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { unusedModuleNames, removeUnusedModules } from "../src/update/unused-modules.js";
import { isMain } from "./cli.js";

const checkout = fileURLToPath(new URL("../", import.meta.url));
const OUTPUTS = ["node_modules", "release", "coverage", ".npm", "eval/results"];
const stat = (path) => lstatSync(path, { throwIfNoEntry: false });
const localDirectory = (path, info = stat(path)) => info?.isDirectory() && relative(path, realpathSync.native(path)) === "";

// Check each ancestor before looking inside it. Windows can represent a
// directory link as a junction rather than a normal symbolic link.
function localFolder(root, name) {
  let path = root;
  for (const part of name.split("/")) {
    path = join(path, part);
    if (!localDirectory(path)) return null;
  }
  return path;
}

// Count ordinary files once. Never descend into a link or include a shared
// hard link in an estimate of the space a cleanup could recover.
function bytesIn(folder) {
  let bytes = 0;
  for (const name of readdirSync(folder)) {
    const path = join(folder, name);
    const info = stat(path);
    if (info?.isFile() && info.nlink === 1) bytes += info.size;
    else if (localDirectory(path, info)) bytes += bytesIn(path);
  }
  return bytes;
}

function readManifest(path) {
  if (!stat(path)?.isFile()) return null;
  try { return JSON.parse(readFileSync(path, "utf8")); }
  catch { return null; }
}

// Apply the release packager's allowlist only to optional packages npm
// actually installed for this checkout's lockfile. Keep local replacements.
function unusedPackages(root, modules) {
  const lock = readManifest(join(root, "package-lock.json"));
  if (lock?.name !== "orion" || !lock.packages || !modules) return [];
  const candidates = [];
  for (const name of unusedModuleNames(modules)) {
    const record = lock.packages["node_modules/" + name];
    if (!record?.optional || record.link || !record.version) continue;
    const folder = localFolder(modules, name);
    if (!folder) continue;
    const installed = readManifest(join(folder, "package.json"));
    if (installed?.name === name && installed.version === record.version) {
      candidates.push({ name, bytes: bytesIn(folder) });
    }
  }
  return candidates;
}

export function workspaceDisk(root, args = []) {
  if (args.length && (args.length !== 1 || args[0] !== "--prune-unused")) {
    throw new Error("Usage: npm run disk [-- --prune-unused]");
  }
  root = realpathSync.native(root);
  const git = stat(join(root, ".git"));
  if (!git?.isFile() && !git?.isDirectory()) throw new Error("Run this command from an Orion source checkout.");
  const folders = [];
  for (const name of OUTPUTS) {
    const folder = localFolder(root, name);
    if (folder) folders.push({ name, bytes: bytesIn(folder) });
  }
  const modules = localFolder(root, "node_modules");
  const unused = unusedPackages(root, modules);
  const removed = args.length > 0 && unused.length > 0
    ? removeUnusedModules(modules, { only: new Set(unused.map(({ name }) => name)) }) : [];
  return { folders, unused, removed };
}

const size = (bytes) => (bytes / 1_048_576).toFixed(1) + " MiB";
if (isMain(import.meta.url)) {
  try {
    const { folders, unused, removed } = workspaceDisk(checkout, process.argv.slice(2));
    if (removed.length) console.log("Before cleanup");
    for (const folder of folders) console.log(size(folder.bytes), folder.name);
    for (const item of unused) console.log(" ", size(item.bytes), item.name);
    if (removed.length) console.log("Removed " + removed.length + " unused packages. Run npm run disk to check the new totals.");
    else if (!unused.length) console.log("No unused optional packages found.");
    else console.log(size(unused.reduce((sum, item) => sum + item.bytes, 0)), "in unused optional packages. Remove them with npm run disk -- --prune-unused.");
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
