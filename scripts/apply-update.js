// Installs a staged EDITH release over the installed copy, after EDITH has
// quit, then starts EDITH again. Self-contained (Node built-ins only), because
// it replaces the files it would otherwise import. The app copies it out of
// the install folder and runs: node apply-update.mjs <plan.json>
//
// plan: { source, target, pids, node, replaceModules, backupDir, resultPath,
//         from, to, relaunch }
// Every overwritten file is backed up first; any failure restores the backup
// and starts the previous version, with the error in resultPath.
import { spawn } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SKIPPED = new Set(["node_modules", ".git"]);

function sleep(ms) { return new Promise((done) => setTimeout(done, ms)); }

function isRunning(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code === "EPERM"; }
}

export async function waitForExit(pids, { timeoutMs = 60_000, running = isRunning } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (pids.some(running)) {
    if (Date.now() > deadline) throw new Error("EDITH did not close within a minute; nothing was changed.");
    await sleep(200);
  }
}

// Relative paths of every file under root, without node_modules and .git.
export function listFiles(root, directory = root) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    if (SKIPPED.has(entry.name)) return [];
    const path = join(directory, entry.name);
    return entry.isDirectory() ? listFiles(root, path) : [relative(root, path)];
  });
}

// Copies source over target, backing up each file it replaces.
export function copyRelease(source, target, backupDir, journal) {
  for (const file of listFiles(source)) {
    const destination = join(target, file);
    if (existsSync(destination)) {
      mkdirSync(dirname(join(backupDir, file)), { recursive: true });
      copyFileSync(destination, join(backupDir, file));
      journal.replaced.push(file);
    } else journal.added.push(file);
    mkdirSync(dirname(destination), { recursive: true });
    copyFileSync(join(source, file), destination);
  }
}

// onCopied: across volumes the move is a copy followed by a delete; it runs
// once the copy is complete, before the original starts to disappear.
function moveDirectory(from, to, onCopied = () => {}) {
  try { renameSync(from, to); }
  catch (error) {
    if (error.code !== "EXDEV") throw error;
    cpSync(from, to, { recursive: true });
    onCopied();
    rmSync(from, { recursive: true, force: true });
  }
}

// Swaps in the dependencies the app installed in the staged copy.
export function swapModules(source, target, backupDir, journal) {
  const current = join(target, "node_modules");
  // Marked as soon as the backup is whole: a delete that then fails partway
  // (a locked file) has already damaged the original, which must be restored.
  if (existsSync(current)) {
    moveDirectory(current, join(backupDir, "node_modules"), () => { journal.modulesBackedUp = true; });
    journal.modulesBackedUp = true;
  }
  moveDirectory(join(source, "node_modules"), current);
  journal.modulesReplaced = true;
}

export function rollback(target, backupDir, journal) {
  for (const file of journal.added) rmSync(join(target, file), { force: true });
  for (const file of journal.replaced) copyFileSync(join(backupDir, file), join(target, file));
  // Whatever is there now (the new modules, or a partly moved copy) makes
  // way for the backup.
  if (journal.modulesReplaced || journal.modulesBackedUp) rmSync(join(target, "node_modules"), { recursive: true, force: true });
  if (journal.modulesBackedUp) moveDirectory(join(backupDir, "node_modules"), join(target, "node_modules"));
}

function relaunch(plan, start = spawn) {
  const child = start(plan.node, [join(plan.target, "src", "main.js"), "desktop"],
    { detached: true, stdio: "ignore", cwd: homedir(), windowsHide: true });
  child.unref?.();
}

// Returns the result written to plan.resultPath.
export async function applyUpdate(plan, { start = spawn, running } = {}) {
  const journal = { replaced: [], added: [], modulesBackedUp: false, modulesReplaced: false };
  let result;
  try {
    await waitForExit(plan.pids ?? [], running ? { running } : {});
    rmSync(plan.backupDir, { recursive: true, force: true });
    mkdirSync(plan.backupDir, { recursive: true });
    copyRelease(plan.source, plan.target, plan.backupDir, journal);
    if (plan.replaceModules) swapModules(plan.source, plan.target, plan.backupDir, journal);
    result = { ok: true, from: plan.from, to: plan.to, at: new Date().toISOString(), files: journal.replaced.length + journal.added.length };
  } catch (error) {
    let restored = true;
    try { rollback(plan.target, plan.backupDir, journal); } catch { restored = false; }
    result = { ok: false, from: plan.from, to: plan.to, at: new Date().toISOString(), restored,
      error: `${error.message}${restored ? " The previous version was restored." : ` Restore from ${plan.backupDir}.`}` };
  }
  writeFileSync(plan.resultPath, JSON.stringify(result, null, 2));
  if (plan.relaunch !== false) relaunch(plan, start);
  return result;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const plan = JSON.parse(readFileSync(process.argv[2], "utf8"));
  applyUpdate(plan).then((result) => { process.exitCode = result.ok ? 0 : 1; });
}
