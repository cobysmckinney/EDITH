// The 6.4 → 27.1 upgrade test (#826), end to end, from locally signed test
// releases, per-user or per-machine:
//
//   1. install Wingman 6.4.0 with 6.4's own install.ps1 and install.mjs;
//   2. stand-in data written by 6.4 (settings, chats, a skill, a sign-in record);
//   3. 6.4's own update brings it to the candidate (this checkout's release);
//   4. the candidate starts: ~/.edith moves to ~/.orion, which has its
//      marker, ~/.edith is a junction to it, and every file is still there;
//      per-machine, the one administrator step turns on automatic updates;
//   5. a failed start of the candidate (its src/cli.js no longer loads, in
//      this test's copy only): the boot guard runs 6.4, which finds every
//      chat, setting and skill through the ~/.edith junction and writes
//      through it;
//   6. forward again: 6.4's update, which the broken candidate's boot guard
//      hands the update to, installs a newer candidate;
//   7. the uninstaller removes it.
//
//   node scripts/upgrade-e2e.js --mode per-user|per-machine --release <sealed release folder>
//        [--deps <folder>] --runtime <prepared electron.exe> [--work <folder>] [--report <file.json>]
//
// --release is what scripts/release-build.js --seal wrote (release/build/release,
// with its unsigned.json); --deps the dependencies archives it built. The
// test signs everything with an Ed25519 key it makes for the run and then
// forgets: the release key is never used, and only the 6.4 copy under test
// trusts the test key (its src/update/release-key.js and its installer's key
// are replaced, in that copy only). 6.4 comes from git history (SIX_FOUR:
// the commit the live 6.4.0 manifest names); its dependencies archive is the
// one 6.4.0 published. --runtime is the pinned desktop runtime, prepared
// (src/desktop/launch.js --check); it is copied to where 6.4's installer
// looks for an unpacked runtime, so nothing downloads it again.
//
// It changes this computer: it installs Wingman, upgrades it to Orion and removes Orion, makes
// shortcuts in this account's Desktop and Start Menu and, per-machine, writes
// Program Files\Wingman, ProgramData\Wingman, HKLM\SOFTWARE\Wingman and the
// \Wingman\Update task. So it runs only on GitHub Actions (GITHUB_ACTIONS=true,
// work folder inside RUNNER_TEMP), per-machine only with ORION_E2E_MACHINE=1
// (set by the workflow job alone) and on a computer without Wingman under
// Program Files. Every Orion process gets a home of its own in the work
// folder (USERPROFILE, HOME, HOMEDRIVE, HOMEPATH) and its own AppData, so the
// account's own ~/.edith, ~/.wingman and ~/.orion are never read or written. AppData is
// beside that home, not in it: the job runs as an administrator, and an
// uninstall run as one never removes anything in the user's own folders.
//
// Prints each step and writes the results (steps, timings, outcome) to
// --report and to the job summary (GITHUB_STEP_SUMMARY).
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { readTar, sourceArchive } from "./release-build.js";
import { datedManifest, signReleaseFolder } from "./release-sign.js";
import { signManifest } from "./release-manifests.js";
import { candidateRoutes, checkActive, serveCandidate } from "./release-candidate.js";
import { readInstalledRelease, sameCommit } from "./verify-install.js";
import { STAND_IN } from "./upgrade-e2e-probe.js";
import { DATA_FOLDER_MARKER, DATA_FOLDER_NAME, LEGACY_DATA_FOLDER_NAME } from "../src/data-dir.js";
import { entryKind } from "../src/data-folder-move.js";
import { generateReleaseKeyPair } from "../src/update/signing.js";
import { programDataFolder, programFilesFolder, UPDATE_TASK_NAME } from "../src/update/system-task.js";
import { powerShellChildEnv, powerShellHost, windowsSystemTool } from "../src/windows-system.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const PROBE = join(root, "scripts", "upgrade-e2e-probe.js");
export const CHANNEL = "stable";
export const MODES = Object.freeze(["per-user", "per-machine"]);

// Wingman 6.4.0 as published: its commit, and the dependencies archive its
// manifest names for that commit's lockfile (served by the live release tree,
// where copies up to 6.4 read it).
export const SIX_FOUR = Object.freeze({
  version: "6.4.0",
  commit: "ebf3893fa4620b35b7baf5dd3f0380b0364c8374",
  modules: Object.freeze({
    fingerprint: "d8af2e228d12af528fb785cae9acec50418031d44efd298f23245647ce514e8c",
    builds: Object.freeze({ "win32-x64": Object.freeze({ file: "modules/d8af2e228d12af528fb785cae9acec50418031d44efd298f23245647ce514e8c-win32-x64-29d1f36bbe446b05.zip",
      size: 255159700, sha256: "29d1f36bbe446b05fcf83e954f26a117420116dc4e8ac0c611ca7286bf3e11b0" }) }),
  }),
  modulesBase: "https://agent.ascii.computer/content/",
});
// The key every copy up to 6.4 trusts (src/update/release-key.js), as it is
// written in 6.4's install.mjs.
const RELEASE_KEY_LITERAL = "\"-----BEGIN PUBLIC KEY-----\\nMCowBQYDK2VwAyEAt/YSii83MQElF5uSmLekHqIDl2TzlmKnwo2Hu/Mdv74=\\n-----END PUBLIC KEY-----\\n\"";
const FORCED_FAILURE = "upgrade test: a forced failed start (#826)";

// --- Where it may run --------------------------------------------------------------

const lower = (path) => win32.resolve(path).toLowerCase();
export const insideFolder = (path, folder) => lower(path) === lower(folder) || lower(path).startsWith(`${lower(folder).replace(/\\$/, "")}\\`);

// Why this may not run here, or null.
export function refusal({ mode, work, env = process.env, platform = process.platform, exists = existsSync, machine = null } = {}) {
  if (!MODES.includes(mode)) return `--mode must be ${MODES.join(" or ")}.`;
  if (platform !== "win32") return "The upgrade test is for Windows.";
  if (env.GITHUB_ACTIONS !== "true" || !env.RUNNER_TEMP || !win32.isAbsolute(env.RUNNER_TEMP)) {
    return "The upgrade test runs only on GitHub Actions (GITHUB_ACTIONS=true and RUNNER_TEMP): it installs and removes both Wingman and Orion and changes this computer's shortcuts.";
  }
  if (!work || !insideFolder(work, env.RUNNER_TEMP) || lower(work) === lower(env.RUNNER_TEMP)) return "--work must be a folder inside RUNNER_TEMP.";
  if (mode === "per-machine") {
    if (env.ORION_E2E_MACHINE !== "1") return "per-machine runs only where ORION_E2E_MACHINE=1 (the workflow job sets it).";
    const folders = machine ?? { wingman: join(programFilesFolder(), "Wingman"), data: join(programDataFolder(), "Wingman") };
    for (const folder of [folders.wingman, folders.data]) if (exists(folder)) return `${folder} already exists: per-machine runs only on a computer without Wingman.`;
  }
  return null;
}

// --- Test releases -------------------------------------------------------------------

// src/update/release-key.js trusting only the test key.
export function releaseKeyModule(publicKey) {
  return "// The upgrade test's key (#826, scripts/upgrade-e2e.js): this copy trusts only it.\n" +
    `export const RELEASE_PUBLIC_KEYS = Object.freeze([\n  ${JSON.stringify(publicKey)},\n]);\n`;
}

// text with search replaced by replacement exactly once, else throws.
export function replaceOnce(text, search, replacement, what) {
  const at = text.indexOf(search);
  if (at < 0 || text.indexOf(search, at + search.length) >= 0) throw new Error(`${what}: the text to replace is not there exactly once.`);
  return text.slice(0, at) + replacement + text.slice(at + search.length);
}

function gitShow(commit, path) {
  const shown = spawnSync("git", ["show", `${commit}:${path}`], { cwd: root, encoding: "utf8", maxBuffer: 64_000_000 });
  if (shown.status !== 0) throw new Error(`git show ${commit}:${path} failed: ${shown.stderr}`);
  return shown.stdout;
}

function ensureCommit(commit) {
  if (spawnSync("git", ["cat-file", "-e", `${commit}^{commit}`], { cwd: root }).status === 0) return;
  const fetched = spawnSync("git", ["fetch", "--no-tags", "origin", commit], { cwd: root, stdio: "inherit" });
  if (fetched.status !== 0) throw new Error(`${commit} (Wingman ${SIX_FOUR.version}) is not in this checkout and could not be fetched.`);
}

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

// The format-2 manifest of a 6.4 release, unsigned and undated.
export function sixFourManifest(files, source, { channel = CHANNEL, version = SIX_FOUR.version, commit = SIX_FOUR.commit.slice(0, 12), modules = SIX_FOUR.modules } = {}) {
  return { format: 2, name: "EDITH", channel, version, commit,
    notes: `Wingman ${version}, rebuilt from git history for the 6.4 → 27.1 upgrade test (#826).`,
    files: files.map((file) => [file.path, sha256(file.content), file.content.length]),
    source: { file: source.file, size: source.size, sha256: source.sha256 }, modules: structuredClone(modules) };
}

// Wingman 6.4.0 from git history, trusting the test key, as the live
// release tree served it: channels/<channel>.json(.sig) and source/. Its
// installers (install.mjs and install.ps1) go beside it; install.ps1 gets
// the server's address when the server is up (sixFourInstallScript).
export function buildSixFour(out, keys, now) {
  ensureCommit(SIX_FOUR.commit);
  const tar = spawnSync("git", ["archive", "--format=tar", SIX_FOUR.commit], { cwd: root, maxBuffer: 2_000_000_000 });
  if (tar.status !== 0) throw new Error(`git archive ${SIX_FOUR.commit} failed: ${tar.stderr}`);
  const files = [...readTar(tar.stdout)].map(([path, content]) => ({ path, content }));
  const key = files.find((file) => file.path === "src/update/release-key.js");
  if (!key) throw new Error(`${SIX_FOUR.commit} has no src/update/release-key.js.`);
  key.content = Buffer.from(releaseKeyModule(keys.publicKey));
  const source = sourceArchive(files);
  mkdirSync(join(out, "source"), { recursive: true });
  mkdirSync(join(out, "channels"), { recursive: true });
  writeFileSync(join(out, ...source.file.split("/")), source.bytes);
  const signed = signManifest(datedManifest(sixFourManifest(files, source), now), CHANNEL, keys.privateKey, [keys.publicKey]);
  writeFileSync(join(out, "channels", `${CHANNEL}.json`), signed.bytes);
  writeFileSync(join(out, "channels", `${CHANNEL}.json.sig`), `${signed.signature}\n`);
  writeFileSync(join(out, "install.mjs"), replaceOnce(gitShow(SIX_FOUR.commit, "site/public/install.mjs"), RELEASE_KEY_LITERAL, JSON.stringify(keys.publicKey), "6.4's install.mjs"));
  return { version: SIX_FOUR.version, commit: signed.manifest.commit, files: files.length };
}

// 6.4's install.ps1, pointed at the test server: install.mjs from it, and
// its address passed as --base (6.4's install.mjs takes a plain-HTTP
// address only from --base, never from EDITH_UPDATE_URL).
export function sixFourInstallScript(text, base) {
  const site = base.replace(/\/$/, "");
  let script = replaceOnce(text, "$site = 'https://agent.ascii.computer'", `$site = '${site}'`, "6.4's install.ps1 ($site)");
  script = replaceOnce(script, "$arguments = @('--dir', $directory)", `$arguments = @('--dir', $directory, '--base', '${base}')`, "6.4's install.ps1 ($arguments)");
  return script;
}

// The candidate release (a sealed release folder), copied, on the test's
// channel, optionally under another commit and version, signed with the
// test key at now. Returns its { version, commit }.
export function candidateRelease(sealed, out, keys, { now, commit = null, version = null, tag = "upgrade-test" }) {
  mkdirSync(out, { recursive: true });
  for (const name of readdirSync(sealed)) {
    // What the release workflow signed with the release key is signed again here.
    if (name === "SHA256SUMS" || /\.(json|sig)$/.test(name) && name !== "unsigned.json") continue;
    cpSync(join(sealed, name), join(out, name));
  }
  const unsigned = JSON.parse(readFileSync(join(out, "unsigned.json"), "utf8"));
  unsigned.channel = CHANNEL;
  unsigned.tag ||= tag;
  unsigned.manifest.channel = CHANNEL;
  if (commit) unsigned.manifest.commit = commit;
  if (version) unsigned.manifest.version = version;
  writeFileSync(join(out, "unsigned.json"), `${JSON.stringify(unsigned, null, 2)}\n`);
  const signed = signReleaseFolder(out, keys.privateKey, { now, publicKeys: [keys.publicKey] });
  return { version: signed.version, commit: signed.commit };
}

// A newer candidate: the same files under another commit and version, so
// that an update has something to bring. The version is the next one of
// the same kind: 27.1.0 gives 27.1.1, 27.2.0-beta.20270415 gives
// 27.2.0-beta.20270415.2 (a second build that day, scripts/release-version.js).
export function forwardIdentity({ commit, version }) {
  const next = sha256(`${commit} forward`).slice(0, commit.length);
  const beta = /^(\d+\.\d+\.\d+-beta\.\d{8})(?:\.([1-9]\d*))?$/.exec(version);
  if (beta) return { commit: next, version: `${beta[1]}.${Number(beta[2] ?? 1) + 1}` };
  const plain = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (plain) return { commit: next, version: `${plain[1]}.${plain[2]}.${Number(plain[3]) + 1}` };
  throw new Error(`The candidate's version ${version} is not one the test knows the next of.`);
}

// --- Running things ---------------------------------------------------------------

function killTree(pid) {
  spawnSync(windowsSystemTool("taskkill.exe"), ["/pid", String(pid), "/t", "/f"], { stdio: "ignore", windowsHide: true });
}

// Runs a program to its end: { code, stdout, stderr, timedOut }. Its output
// is shown as it comes. A program it leaves running does not hold this up.
function run(command, args, { env, cwd, input = "", timeoutMs = 10 * 60_000, label = basename(command) } = {}) {
  return new Promise((done) => {
    let stdout = "", stderr = "", timedOut = false, settled = false;
    const show = (stream, text) => stream.write(String(text).split(/\r?\n/).filter((line, index, lines) => line || index < lines.length - 1)
      .map((line) => `    ${label}| ${line}\n`).join(""));
    let child;
    try { child = spawn(command, args, { env, cwd, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] }); }
    catch (error) { done({ code: null, stdout, stderr: error.message, timedOut }); return; }
    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      done({ code, stdout, stderr, timedOut });
    };
    const timer = setTimeout(() => { timedOut = true; killTree(child.pid); }, timeoutMs);
    child.stdout.on("data", (data) => { stdout += data; show(process.stdout, data); });
    child.stderr.on("data", (data) => { stderr += data; show(process.stderr, data); });
    child.on("error", (error) => { stderr += error.message; finish(null); });
    child.on("close", (code) => finish(code));
    // A child it started (a background process) may keep the pipes open.
    child.on("exit", (code) => setTimeout(() => finish(code), 3000).unref());
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

const pause = (ms) => new Promise((done) => setTimeout(done, ms));

async function waitFor(test, { timeoutMs = 120_000, everyMs = 1000 } = {}) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    if (await test()) return true;
    if (Date.now() > until) return false;
    await pause(everyMs);
  }
}

// --- Checks ---------------------------------------------------------------------------

class Check {
  constructor() { this.lines = []; }
  ok(condition, text) {
    if (!condition) throw new Error(text);
    this.lines.push(text);
    console.log(`    ok  ${text}`);
  }
  note(text) { this.lines.push(text); console.log(`    --  ${text}`); }
}

function filesUnder(folder, base = folder) {
  let entries = [];
  try { entries = readdirSync(folder, { withFileTypes: true }); } catch { return []; }
  return entries.flatMap((entry) => {
    const path = join(folder, entry.name);
    if (entry.isDirectory() && entryKind(path) === "folder") return filesUnder(path, base);
    return entry.isFile() ? [relative(base, path).split(sep).join("/")] : [];
  });
}

// Up to limit entries under folder (folders end in /), for a message.
function entriesUnder(folder, limit = 25, prefix = "") {
  let entries = [];
  try { entries = readdirSync(join(folder, prefix), { withFileTypes: true }); } catch { return []; }
  const found = [];
  for (const entry of entries) {
    if (found.length >= limit) break;
    const name = prefix ? `${prefix}/${entry.name}` : entry.name;
    const folderEntry = entry.isDirectory() && entryKind(join(folder, name)) === "folder";
    found.push(folderEntry ? `${name}/` : name);
    if (folderEntry && name.split("/").length < 3) found.push(...entriesUnder(folder, limit - found.length, name));
  }
  return found.slice(0, limit);
}

const fileHash = (path) => { try { return sha256(readFileSync(path)); } catch { return null; } };
const realPath = (path) => { try { return realpathSync.native(path); } catch { return null; } };

// --- The test ---------------------------------------------------------------------------

// The test's folders, all in work (Windows paths: the test runs only there).
export function testFolders(work) {
  const at = (...parts) => win32.join(work, ...parts);
  const home = at("home");
  return { work: win32.resolve(work), home, appData: at("appdata", "Roaming"), localAppData: at("appdata", "Local"), temp: at("temp"),
    legacy: win32.join(home, LEGACY_DATA_FOLDER_NAME), moved: win32.join(home, DATA_FOLDER_NAME), releases: at("releases"), exports: at("exports"),
    // Windows finds the Desktop and the Start Menu through the home
    // (%USERPROFILE%\Desktop, %USERPROFILE%\AppData\Roaming\...\Programs) and
    // names no folder that does not exist: they are made, as every profile
    // has them, so the shortcuts go there too. The Start Menu under APPDATA
    // too, for what reads it from there. Nothing is installed in the home's
    // AppData, which an administrator's uninstall would keep. WindowsApps
    // too: 6.4 writes the edith command only into one that exists.
    shortcuts: [win32.join(home, "Desktop"), win32.join(home, "AppData", "Roaming", "Microsoft", "Windows", "Start Menu", "Programs"),
      at("appdata", "Roaming", "Microsoft", "Windows", "Start Menu", "Programs"), at("appdata", "Local", "Microsoft", "WindowsApps")] };
}

// The environment every Orion process of the test gets: its own home and
// AppData, the test server, and no inherited Orion settings from this process.
export function testEnvironment(env, folders, base) {
  const clean = Object.fromEntries(Object.entries(env).filter(([name]) => !/^(ORION_|WINGMAN_|EDITH_)/i.test(name) &&
    !["ELECTRON_RUN_AS_NODE", "NODE_OPTIONS", "NODE_TEST_CONTEXT", "ONEDRIVE", "ONEDRIVECONSUMER", "ONEDRIVECOMMERCIAL"].includes(name.toUpperCase())));
  const home = win32.resolve(folders.home);
  return { ...clean, USERPROFILE: home, HOME: home, HOMEDRIVE: home.slice(0, 2), HOMEPATH: home.slice(2), APPDATA: folders.appData,
    LOCALAPPDATA: folders.localAppData, TEMP: folders.temp, TMP: folders.temp, EDITH_UPDATE_URL: base, WINGMAN_UPDATE_URL: base, ORION_UPDATE_URL: base };
}

async function runTest({ mode, sealed, deps, runtime, work, log = console.log }) {
  const folders = testFolders(work);
  for (const folder of [folders.home, folders.appData, folders.localAppData, folders.temp, folders.releases, folders.exports, ...folders.shortcuts]) mkdirSync(folder, { recursive: true });
  const machine = mode === "per-machine";
  const programFiles = programFilesFolder();
  const machineWingman = join(programFiles, "Wingman");
  const runtimeName = basename(dirname(runtime));
  const runtimes = machine ? join(machineWingman, "electron") : join(folders.localAppData, "edith-electron");
  const electron = join(runtimes, runtimeName, "electron.exe");
  const installRoot = machine ? join(machineWingman, "app") : join(folders.localAppData, "Programs", "Wingman");
  const report = { mode, startedAt: new Date().toISOString(), runner: process.env.RUNNER_NAME ?? null, steps: [], releases: {} };

  // The releases: 6.4.0, the candidate, and a newer candidate.
  const keys = generateReleaseKeyPair();
  const now = Date.now();
  log("Building the test releases (signed with a key made for this run)...");
  report.releases.sixFour = buildSixFour(join(folders.releases, "six-four"), keys, now - 120_000);
  report.releases.candidate = candidateRelease(sealed, join(folders.releases, "candidate"), keys, { now: now - 60_000 });
  report.releases.forward = candidateRelease(sealed, join(folders.releases, "forward"), keys, { now, ...forwardIdentity(report.releases.candidate) });
  const { sixFour, candidate, forward } = report.releases;
  log(`  6.4: ${sixFour.version} (${sixFour.commit}); candidate: ${candidate.version} (${candidate.commit}); forward: ${forward.version} (${forward.commit})`);

  // One server for all three; what it serves changes as the test goes on.
  const routes = new Map();
  const { base, server } = await serveCandidate(routes);
  const serve = (which) => {
    routes.clear();
    if (which === "six-four") {
      const out = join(folders.releases, "six-four");
      routes.set(`/channels/${CHANNEL}.json`, { file: join(out, "channels", `${CHANNEL}.json`), type: "application/json" });
      routes.set(`/channels/${CHANNEL}.json.sig`, { file: join(out, "channels", `${CHANNEL}.json.sig`), type: "text/plain" });
      for (const name of readdirSync(join(out, "source"))) routes.set(`/source/${name}`, { file: join(out, "source", name), type: "application/zip" });
      for (const build of Object.values(SIX_FOUR.modules.builds)) routes.set(`/${build.file}`, { redirect: `${SIX_FOUR.modulesBase}${build.file}` });
      routes.set("/install.mjs", { file: join(out, "install.mjs"), type: "text/javascript" });
      return;
    }
    for (const [path, route] of candidateRoutes(join(folders.releases, which), deps)) routes.set(path, route);
  };
  const env = testEnvironment(process.env, folders, base);
  const runCopy = (args, options = {}) => run(electron, [join(installRoot, "src", "main.js"), ...args],
    { env: { ...env, ELECTRON_RUN_AS_NODE: "1" }, cwd: folders.work, label: `installed copy ${args[0] ?? ""}`.trim(), ...options });
  const probe = (args, options = {}) => run(electron, [PROBE, ...args], { env: { ...env, ELECTRON_RUN_AS_NODE: "1", UPGRADE_E2E_HOME: folders.home,
    ...(args[0] === "elevated" ? { ORION_E2E_MACHINE: process.env.ORION_E2E_MACHINE } : {}) }, cwd: folders.work, label: `probe ${args[0]}`, ...options });
  const probeJson = async (args) => {
    const result = await probe(args);
    if (result.code !== 0) throw new Error(`The probe (${args[0]}) failed: ${lastLine(result.stderr || result.stdout)}`);
    return JSON.parse(result.stdout.trim().split(/\r?\n/).pop());
  };
  const powerShell = powerShellHost(process.env);
  const readTaskStatus = async () => {
    const result = await runCopy(["update-task", "status"]);
    try { return JSON.parse(result.stdout); } catch { throw new Error(`update-task status did not answer in JSON (exit code ${result.code}).`); }
  };
  const seeded = new Map();
  const dataIntact = (check, folder, what) => {
    for (const [path, hash] of seeded) check.ok(fileHash(join(folder, ...path.split("/"))) === hash, `${what}: ${path} is there, unchanged`);
  };
  const junctionIntact = (check) => {
    check.ok(entryKind(folders.moved) === "folder", `${DATA_FOLDER_NAME} is a real folder`);
    check.ok(existsSync(join(folders.moved, DATA_FOLDER_MARKER)), `${DATA_FOLDER_NAME} holds its marker (${DATA_FOLDER_MARKER})`);
    check.ok(entryKind(folders.legacy) === "link" && realPath(folders.legacy)?.toLowerCase() === realPath(folders.moved)?.toLowerCase(),
      `${LEGACY_DATA_FOLDER_NAME} is a junction to ${DATA_FOLDER_NAME}`);
  };
  const shortcuts = () => {
    const script = "foreach ($folder in @([Environment]::GetFolderPath('Desktop'), [Environment]::GetFolderPath('Programs'), " +
      "[Environment]::GetFolderPath('CommonDesktopDirectory'), [Environment]::GetFolderPath('CommonPrograms'))) { " +
      "foreach ($name in @('Orion.lnk', 'Wingman.lnk', 'EDITH.lnk', 'Orion.cmd', 'Wingman.cmd', 'EDITH.cmd')) { $path = Join-Path $folder $name; if (Test-Path -LiteralPath $path) { $path } } }";
    const result = spawnSync(powerShell.path, ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", windowsHide: true, env: powerShellChildEnv(powerShell, env) });
    return String(result.stdout ?? "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  };
  const terminalCommands = () => ["orion.cmd", "wingman.cmd", "edith.cmd"].map((name) => join(folders.localAppData, "Microsoft", "WindowsApps", name)).filter((path) => existsSync(path));

  let failed = null;
  const step = async (name, body) => {
    const entry = { name, ok: false, ms: 0, checks: [] };
    report.steps.push(entry);
    if (failed) { entry.skipped = true; log(`\n- ${name}: skipped`); return; }
    log(`\n- ${name}`);
    const started = Date.now();
    const check = new Check();
    try {
      await body(check);
      entry.ok = true;
    } catch (error) {
      failed = error;
      entry.error = error.message;
      console.error(`    FAILED  ${error.message}`);
    } finally {
      entry.ms = Date.now() - started;
      entry.checks = check.lines;
      log(`  ${entry.ok ? "passed" : "failed"} in ${(entry.ms / 1000).toFixed(1)} s`);
    }
  };

  const shortcutsBefore = shortcuts();
  try {
    await step(`Install Wingman ${sixFour.version} (${mode})`, async (check) => {
      // The pinned runtime, where 6.4's install.ps1 finds an unpacked one.
      cpSync(dirname(runtime), join(runtimes, runtimeName), { recursive: true });
      serve("six-four");
      const script = join(folders.releases, "six-four", "install.ps1");
      writeFileSync(script, sixFourInstallScript(gitShow(SIX_FOUR.commit, "site/public/install.ps1"), base));
      const installed = await run(powerShell.path, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script],
        { env: powerShellChildEnv(powerShell, { ...env, EDITH_CHANNEL: CHANNEL, ...(machine ? {} : { EDITH_PER_USER: "1" }) }), cwd: folders.work, label: "install.ps1" });
      check.ok(installed.code === 0, `6.4's install.ps1 finished (exit code ${installed.code})`);
      const release = readInstalledRelease(installRoot);
      check.ok(release.version === sixFour.version && sameCommit(release.commit, sixFour.commit), `${installRoot} holds ${release.version} (${release.commit})`);
      check.ok(existsSync(electron), `the desktop runtime is at ${electron}`);
      const version = await runCopy(["--version"]);
      check.ok(version.code === 0 && version.stdout.includes(`Wingman ${sixFour.version}`), `wingman --version says Wingman ${sixFour.version}`);
      const made = shortcuts().filter((path) => !shortcutsBefore.includes(path));
      check.ok(made.length > 0, `6.4's setup made its shortcuts: ${made.join(", ")}`);
      check.ok(terminalCommands().length > 0, `6.4's setup made the edith command: ${terminalCommands().join(", ")}`);
    });

    await step(`Stand-in data written by ${sixFour.version}`, async (check) => {
      const result = await probeJson(["seed", installRoot]);
      check.ok(lower(result.dataDir) === lower(folders.legacy), `6.4 writes to ${folders.legacy}`);
      check.ok(entryKind(folders.legacy) === "folder" && entryKind(folders.moved) === "missing", `${LEGACY_DATA_FOLDER_NAME} is a folder and ${DATA_FOLDER_NAME} does not exist`);
      const paths = ["config", ...result.chats.map((id) => `sessions/${id}.json`), `skills/${STAND_IN.skill.name}.md`, STAND_IN.signIn.token, STAND_IN.signIn.account];
      for (const path of paths) {
        const hash = fileHash(join(folders.legacy, ...path.split("/")));
        check.ok(hash, `${path} written`);
        seeded.set(path, hash);
      }
      check.note(`${filesUnder(folders.legacy).length} files in ${LEGACY_DATA_FOLDER_NAME}`);
    });

    await step(`Update ${sixFour.version} to the candidate ${candidate.version} (6.4's update)`, async (check) => {
      serve("candidate");
      if (machine) {
        // Settings, Updates in 6.4 under Program Files: the install folder's
        // update as an administrator, through 6.4's src/update/elevate.js.
        const result = await probeJson(["elevated", installRoot, electron, base, join(installRoot, "src", "main.js"), "update", "--channel", CHANNEL, "--runtime-dir", runtimes]);
        check.ok(result.approved && result.exitCode === 0, `6.4's elevated update finished (exit code ${result.exitCode})`);
        for (const line of String(result.output).split(/\r?\n/).filter(Boolean).slice(-4)) check.note(`update: ${line.trim()}`);
      } else {
        const result = await runCopy(["update", "--channel", CHANNEL]);
        check.ok(result.code === 0, `wingman update finished (exit code ${result.code})`);
      }
      check.ok(checkActive(installRoot, CHANNEL, candidate.commit), `versions/active.json names the candidate ${candidate.commit}`);
      check.ok(entryKind(folders.legacy) === "folder" && entryKind(folders.moved) === "missing", `an update moves no data folder: ${LEGACY_DATA_FOLDER_NAME} is still a folder`);
      if (machine) {
        const status = await readTaskStatus();
        check.ok(status.task?.exists === false, "no Wingman Update task yet: 6.4's update cannot register it (D3)");
      }
    });

    await step(`Start the candidate: the data folder moves to ${DATA_FOLDER_NAME}`, async (check) => {
      const started = await runCopy([], { input: "/exit\n", timeoutMs: 180_000 });
      check.ok(started.code === 0, `the terminal interface started and quit (exit code ${started.code})`);
      check.ok(!/did not start/.test(started.stderr + started.stdout), "no fallback");
      junctionIntact(check);
      dataIntact(check, folders.moved, "after the move");
      const version = await runCopy(["--version"]);
      check.ok(version.code === 0 && version.stdout.includes("Orion ") && version.stdout.includes(candidate.commit), `orion --version names the candidate ${candidate.commit}`);
      if (machine) {
        // The one administrator approval: "Turn on automatic updates" in
        // Settings, Updates runs this as an administrator (src/desktop/updates.js).
        const on = await runCopy(["update-task", "on", "--runtime-dir", runtimes]);
        check.ok(on.code === 0, `update-task on finished (exit code ${on.code})`);
        const status = await readTaskStatus();
        check.ok(status.task?.exists === true && status.task.enabled !== false, `the ${UPDATE_TASK_NAME} task is registered`);
      }
    });

    let fallbackRoot = null;
    await step("A failed start of the candidate: 6.4 runs on the moved data", async (check) => {
      const cli = join(installRoot, "versions", candidate.commit, "src", "cli.js");
      check.ok(existsSync(cli), `the candidate is in ${dirname(dirname(cli))}`);
      writeFileSync(cli, `throw new Error(${JSON.stringify(FORCED_FAILURE)});\n`);
      check.note("the candidate's src/cli.js now throws when it loads (this test's copy only)");
      const exported = join(folders.exports, "by-six-four");
      const result = await runCopy(["export", exported]);
      check.ok(result.code === 0, `wingman export finished (exit code ${result.code})`);
      check.ok(/did not start/.test(result.stderr), `the boot guard says so: ${lastLine(result.stderr.split(/\r?\n/).filter((line) => /did not start/.test(line)).join("\n"))}`);
      const decision = JSON.parse(readFileSync(join(folders.moved, "run", "fallback.json"), "utf8"));
      check.ok(sameCommit(decision.from?.commit, candidate.commit), `run/fallback.json records the candidate's failed start (${decision.reason})`);
      fallbackRoot = decision.to?.commit ? join(installRoot, "versions", decision.to.commit) : installRoot;
      check.ok(readInstalledRelease(fallbackRoot).version === sixFour.version, `the fallback is Wingman ${sixFour.version}, from ${fallbackRoot}`);
      const manifest = JSON.parse(readFileSync(join(exported, "edith-export.json"), "utf8"));
      check.ok(manifest.edith === sixFour.version, `6.4 wrote the export (it says Wingman ${manifest.edith})`);
      const exportedFiles = filesUnder(join(exported, "edith-data"));
      for (const path of seeded.keys()) {
        if (path.startsWith("graph/")) continue; // A sign-in never leaves this computer in an export.
        check.ok(exportedFiles.includes(path), `6.4 found ${path} through the junction`);
      }
      const again = await runCopy(["--version"]);
      check.ok(again.code === 0 && again.stdout.includes(`Wingman ${sixFour.version}`), `the next start runs ${sixFour.version} too (the decision is kept)`);
      const found = await probeJson(["read", fallbackRoot]);
      check.ok(lower(found.dataDir) === lower(folders.legacy), `6.4 reads ${LEGACY_DATA_FOLDER_NAME}`);
      check.ok(STAND_IN.chats.every((chat) => found.chats.some((entry) => entry.title === chat.title)), `6.4 lists every chat: ${found.chats.map((chat) => chat.title).join(", ")}`);
      check.ok(found.config.MODEL === STAND_IN.config.MODEL && found.config.API_URL === STAND_IN.config.API_URL, "6.4 reads the settings");
      check.ok(found.skills.includes(STAND_IN.skill.name), `6.4 lists the skill ${STAND_IN.skill.name}`);
      // 6.4 writes through the junction: an import of a note.
      const note = "Written by Wingman 6.4 through the ~/.edith junction.\n";
      const importing = join(folders.exports, "note");
      mkdirSync(join(importing, "edith-data"), { recursive: true });
      writeFileSync(join(importing, "edith-data", "notes.md"), note);
      writeFileSync(join(importing, "edith-export.json"), `${JSON.stringify({ format: "edith-export", version: 1, edith: sixFour.version, created_at: new Date().toISOString(),
        keys_included: false, categories: [{ id: "notes", path: "notes.md", files: 1, bytes: note.length }], not_moved: [] }, null, 2)}\n`);
      const imported = await runCopy(["import", importing]);
      check.ok(imported.code === 0, `6.4's import finished (exit code ${imported.code})`);
      check.ok(readFileSync(join(folders.moved, "notes.md"), "utf8") === note, `6.4's write is in ${DATA_FOLDER_NAME}/notes.md`);
      seeded.set("notes.md", fileHash(join(folders.moved, "notes.md")));
      const terminal = await runCopy([], { input: "/exit\n", timeoutMs: 180_000 });
      check.ok(terminal.code === 0, `6.4's terminal interface started and quit (exit code ${terminal.code})`);
      junctionIntact(check);
      dataIntact(check, folders.moved, "after 6.4 ran");
    });

    await step(`Update forward to ${forward.version} (through the boot guard, 6.4's update)`, async (check) => {
      serve("forward");
      const running = readInstalledRelease(fallbackRoot).commit;
      if (machine) {
        // What 6.4's Settings, Updates runs now, as an administrator, with the release it runs kept.
        const args = [join(installRoot, "src", "main.js"), "update", "--channel", CHANNEL, ...(fallbackRoot === installRoot ? [] : ["--keep", running]), "--runtime-dir", runtimes];
        const result = await probeJson(["elevated", installRoot, electron, base, ...args]);
        check.ok(result.approved && result.exitCode === 0, `6.4's elevated update finished (exit code ${result.exitCode})`);
        for (const line of `${result.errors}\n${result.output}`.split(/\r?\n/).filter((line) => /Orion:|Wingman:|Updated/.test(line)).slice(-4)) check.note(`update: ${line.trim()}`);
      } else {
        const result = await runCopy(["update", "--channel", CHANNEL]);
        check.ok(result.code === 0, `wingman update finished (exit code ${result.code})`);
        check.ok(/could not start|trying/.test(result.stderr), `the candidate's boot guard handed the update to 6.4: ${lastLine(result.stderr.split(/\r?\n/).filter((line) => /could not start|trying/.test(line)).join("\n"))}`);
      }
      check.ok(checkActive(installRoot, CHANNEL, forward.commit), `versions/active.json names ${forward.commit}`);
      const version = await runCopy(["--version"]);
      check.ok(version.code === 0 && version.stdout.includes("Orion ") && version.stdout.includes(forward.commit), `orion --version names ${forward.commit}`);
      const started = await runCopy([], { input: "/exit\n", timeoutMs: 180_000 });
      check.ok(started.code === 0 && !/did not start/.test(started.stderr + started.stdout), `the newer candidate starts (exit code ${started.code})`);
      junctionIntact(check);
      dataIntact(check, folders.moved, "after the update");
      if (machine) {
        const status = await readTaskStatus();
        check.ok(status.task?.exists === true, `the ${UPDATE_TASK_NAME} task is still registered`);
      }
    });

    await step("Uninstall", async (check) => {
      const removed = await runCopy(["uninstall", "--yes"]);
      check.ok(removed.code === 0, `orion uninstall finished (exit code ${removed.code})`);
      // The administrator's steps it started (a PowerShell of their own), seen at once.
      const admins = machine ? adminStepProcesses() : [];
      if (machine) check.note(`administrator's steps running after the uninstall ended: ${admins.length ? admins.join("; ") : "none"}`);
      const gone = (path) => () => !existsSync(path);
      check.ok(await waitFor(gone(installRoot)), `${installRoot} is removed`);
      check.ok(await waitFor(() => terminalCommands().length === 0, { timeoutMs: 60_000 }), "orion and its earlier commands are removed");
      const left = shortcuts().filter((path) => !shortcutsBefore.includes(path));
      check.ok(left.length === 0, `no Orion or legacy shortcut is left${left.length ? `: ${left.join(", ")}` : ""}`);
      if (machine) {
        // The administrator's steps run once the uninstall has ended; each
        // part is checked, and what is left is named, before any fails.
        const data = join(programDataFolder(), "Wingman");
        const taskGone = () => spawnSync(windowsSystemTool("schtasks.exe"), ["/query", "/tn", UPDATE_TASK_NAME], { windowsHide: true, stdio: "ignore" }).status !== 0;
        const detectionGone = () => spawnSync(windowsSystemTool("reg.exe"), ["query", "HKLM\\SOFTWARE\\Wingman"], { windowsHide: true, stdio: "ignore" }).status !== 0;
        await waitFor(() => !existsSync(machineWingman) && !existsSync(data) && taskGone() && detectionGone(), { timeoutMs: 200_000, everyMs: 2000 });
        const left = (folder) => (existsSync(folder) ? `: left ${entriesUnder(folder).join(", ") || "empty"}` : "");
        const results = [[!existsSync(machineWingman), `${machineWingman} is removed${left(machineWingman)}`],
          [!existsSync(data), `${data} is removed${left(data)}`], [taskGone(), `the ${UPDATE_TASK_NAME} task is removed`],
          [detectionGone(), "HKLM\\SOFTWARE\\Wingman is removed"]];
        for (const [, text] of results.filter(([ok]) => !ok)) check.note(`NOT: ${text}`);
        if (results.some(([ok]) => !ok)) await diagnoseAdminSteps(check, { env, root: installRoot, admins });
        for (const [ok, text] of results) check.ok(ok, text);
      } else {
        const runtimeLeft = existsSync(join(runtimes, runtimeName));
        check.note(`the desktop runtime in this user's AppData ${runtimeLeft ? "is kept: the test runs as an administrator, whose uninstall keeps the user's own folders" : "is removed"}`);
      }
      // Without --data the data stays, junction and all.
      junctionIntact(check);
      dataIntact(check, folders.moved, "after the uninstall");
    });
  } finally {
    server.close();
  }
  report.finishedAt = new Date().toISOString();
  report.ok = !failed;
  return report;
}

// The PowerShell processes started with -EncodedCommand (the uninstall's
// administrator's steps), as "pid name".
function adminStepProcesses() {
  const host = powerShellHost(process.env);
  const script = "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'EncodedCommand' -and $_.Name -match '^(pwsh|powershell)' } | ForEach-Object { \"$($_.ProcessId) $($_.Name)\" }";
  const listed = spawnSync(host.path, ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", windowsHide: true, env: powerShellChildEnv(host, process.env) });
  return String(listed.stdout ?? "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

// When an uninstall under Program Files left its administrator's parts:
// the same steps (src/update/uninstall.js adminRemovalScript, in
// withAdminTemp, as runAdminSteps runs them), run here with their output
// kept, so the job says whether the steps fail or never ran. The test fails
// all the same.
async function diagnoseAdminSteps(check, { env, root, admins }) {
  const { adminRemovalScript } = await import("../src/update/uninstall.js");
  const { withAdminTemp } = await import("../src/update/admin-temp.js");
  const { elevatedPowerShellHost } = await import("../src/windows-system.js");
  const host = elevatedPowerShellHost();
  const script = withAdminTemp(adminRemovalScript([join(programFilesFolder(), "Wingman", "electron")], 0,
    { updateTask: true, updateInbox: true, detectionRoot: root }));
  const ran = await run(host.path, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
    { env: powerShellChildEnv(host, env), label: "administrator's steps, again", timeoutMs: 180_000 });
  check.note(`diagnosis: the administrator's steps ${admins.length ? "were running" : "were not running"} after the uninstall; run again here they exit with ${ran.code}` +
    `${ran.stderr.trim() ? `, saying: ${ran.stderr.trim().split(/\r?\n/).slice(-6).join(" / ")}` : ""}; afterwards Program Files\\Wingman ${existsSync(join(programFilesFolder(), "Wingman")) ? "is still there" : "is gone"}`);
}

function lastLine(text) {
  return String(text ?? "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean).pop() ?? "";
}

export function summaryMarkdown(report) {
  const seconds = (ms) => `${(ms / 1000).toFixed(1)} s`;
  const total = report.steps.reduce((sum, entry) => sum + entry.ms, 0);
  const lines = [`### 6.4 → 27.1 upgrade test, ${report.mode}: ${report.ok ? "passed" : "FAILED"}`, "",
    `6.4: ${report.releases.sixFour?.version ?? "?"} (${report.releases.sixFour?.commit ?? "?"}); candidate: ${report.releases.candidate?.version ?? "?"} (${report.releases.candidate?.commit ?? "?"}); forward: ${report.releases.forward?.version ?? "?"} (${report.releases.forward?.commit ?? "?"}).`, "",
    "| Step | Result | Time |", "| --- | --- | --- |",
    ...report.steps.map((entry) => `| ${entry.name} | ${entry.skipped ? "skipped" : entry.ok ? "passed" : `failed: ${entry.error}`} | ${seconds(entry.ms)} |`),
    `| Total | | ${seconds(total)} |`, ""];
  for (const entry of report.steps.filter((item) => item.checks.length)) {
    lines.push(`<details><summary>${entry.name}</summary>`, "", ...entry.checks.map((text) => `- ${text}`), "", "</details>");
  }
  return `${lines.join("\n")}\n`;
}

function argument(argv, name) {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] ?? "" : null;
}

async function main(argv = process.argv.slice(2)) {
  const mode = argument(argv, "--mode");
  const work = resolve(argument(argv, "--work") ?? join(process.env.RUNNER_TEMP ?? ".", `upgrade-e2e-${mode}`));
  const why = refusal({ mode, work });
  if (why) throw new Error(why);
  const sealed = argument(argv, "--release"), runtime = argument(argv, "--runtime");
  if (!sealed || !existsSync(join(sealed, "unsigned.json"))) throw new Error("--release must be a sealed release folder (with its unsigned.json).");
  if (!runtime || !existsSync(runtime) || !statSync(runtime).isFile()) throw new Error("--runtime must be the prepared desktop runtime's electron.exe.");
  const deps = argument(argv, "--deps");
  const report = await runTest({ mode, sealed: resolve(sealed), deps: deps ? resolve(deps) : null, runtime: resolve(runtime), work });
  const file = argument(argv, "--report");
  if (file) writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`);
  const markdown = summaryMarkdown(report);
  console.log(`\n${markdown}`);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, markdown);
  if (!report.ok) process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { console.error(`upgrade-e2e: ${error.message}`); process.exitCode = 1; });
}
