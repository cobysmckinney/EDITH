// Loaded into every test process by the lane runner (scripts/run-tests.js,
// --import): no test may change this computer's own Wingman. Under Program
// Files\Wingman sits the pinned, approved desktop runtime (#827) and the
// installed copy, and ProgramData\Wingman holds the update inbox and the
// running records (#953). A test that reached them (a default left in place
// of a stand-in) could change the runtime the owner's computers allow, or
// end in a prompt for an administrator. So any change to a path in those
// folders, and any command that asks Windows for an administrator
// (Start-Process -Verb RunAs), throws here before it happens.
//
// Reading stays allowed: tests check that the real runtime's path resolves.
// Elevation is also refused by the code itself under Node's test runner
// (src/test-elevation-guard.js), for a file run without this preload.
import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { isMainThread } from "node:worker_threads";
import { removeTreeSync } from "../../src/core/remove-tree.js";

export const GUARD = Symbol.for("wingman.machineGuard");

// A test's temporary install folder alone does not isolate the user's data.
// The launcher and updater, for example, also keep records in the home
// folder. Give each test process its own default before it imports src/.
// Workers and ordinary child processes inherit the test's chosen home.
function isolateTestHome() {
  if (!isMainThread || !(process.argv[1]?.endsWith(".test.js") || process.execArgv.includes("--test"))) return;
  const home = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "wingman-test-home-")));
  process.once("exit", () => removeTreeSync(home, { maxRetries: 5, retryDelay: 100 }));
  if (process.platform === "win32") fs.mkdirSync(join(home, "AppData", "Local"), { recursive: true });
  delete process.env.ORION_HOME;
  delete process.env.WINGMAN_HOME;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
}

// This computer's folders, read once before any test changes the
// environment: the standard ones on the drive Windows runs from, and what
// the environment said when the process started.
function machineFolders() {
  if (process.platform !== "win32") return [];
  const windows = process.env.SystemRoot || process.env.windir || "C:\\Windows";
  const drive = /^[A-Za-z]:/.exec(windows)?.[0] ?? "C:";
  const roots = [`${drive}\\Program Files`, `${drive}\\ProgramData`, process.env.ProgramW6432, process.env.ProgramFiles, process.env.ProgramData, process.env.ALLUSERSPROFILE];
  return [...new Set(roots.filter((root) => typeof root === "string" && win32.isAbsolute(root))
    .map((root) => win32.join(root, "Wingman").toLowerCase()))];
}

export const GUARDED_FOLDERS = Object.freeze(machineFolders());

function pathText(value) {
  if (typeof value === "string") return value;
  if (value instanceof URL) return value.protocol === "file:" ? fileURLToPath(value) : null;
  if (Buffer.isBuffer(value)) return value.toString("utf8");
  return null;
}

// Whether a path is, or is inside, one of the guarded folders.
export function isGuardedPath(value) {
  const text = pathText(value);
  if (!text || !GUARDED_FOLDERS.length) return false;
  const full = resolve(text).toLowerCase().replace(/[\\/]+$/, "");
  return GUARDED_FOLDERS.some((folder) => full === folder || full.startsWith(`${folder}\\`));
}

function refuseChange(name, value) {
  if (isGuardedPath(value)) {
    throw Object.assign(new Error(`A test tried to change this computer's Wingman (${name} ${pathText(value)}). Pass a stand-in folder instead; nothing was changed.`),
      { code: "EWINGMANGUARD" });
  }
}

// The paths an fs function changes: its first argument; for a rename both;
// for a copy or link only the destination (a copy only reads its source, as
// a test on Electron's Node does with its own runtime, process.execPath).
const BOTH_PATHS = new Set(["rename", "renameSync"]);
const DESTINATION_ONLY = /^(copyFile|cp|link|symlink)(Sync)?$/;
const CHANGES = ["writeFile", "appendFile", "mkdir", "mkdtemp", "rm", "rmdir", "unlink", "rename", "copyFile", "cp", "symlink", "link",
  "chmod", "lchmod", "chown", "lchown", "utimes", "lutimes", "truncate", "createWriteStream"];
const WRITE_FLAGS = /[wa+]/;

function guardFunction(target, name) {
  const original = target[name];
  if (typeof original !== "function" || original[GUARD]) return;
  const guarded = function (...args) {
    if (DESTINATION_ONLY.test(name)) refuseChange(name, args[1]);
    else {
      refuseChange(name, args[0]);
      if (BOTH_PATHS.has(name)) refuseChange(name, args[1]);
    }
    return original.apply(this, args);
  };
  guarded[GUARD] = true;
  target[name] = guarded;
}

function guardOpen(target, name) {
  const original = target[name];
  if (typeof original !== "function" || original[GUARD]) return;
  const guarded = function (path, flags, ...rest) {
    if (typeof flags === "string" ? WRITE_FLAGS.test(flags) : typeof flags === "number" && (flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT))) refuseChange(name, path);
    return original.call(this, path, flags, ...rest);
  };
  guarded[GUARD] = true;
  target[name] = guarded;
}

// "Start-Process ... -Verb RunAs", in a command line, a script argument or a
// PowerShell -EncodedCommand (UTF-16LE in base64).
const RUN_AS = /-verb\s+['"]?runas\b/i;
function asksForAdministrator(file, args) {
  const parts = [file, ...(Array.isArray(args) ? args : [])].map((part) => String(part ?? ""));
  if (parts.some((part) => RUN_AS.test(part))) return true;
  const encoded = parts.findIndex((part) => /^-e(nc(odedcommand)?)?$/i.test(part));
  if (encoded >= 0 && parts[encoded + 1]) {
    try { return RUN_AS.test(Buffer.from(parts[encoded + 1], "base64").toString("utf16le")); } catch { return false; }
  }
  return false;
}

function guardSpawn(name) {
  const original = childProcess[name];
  if (typeof original !== "function" || original[GUARD]) return;
  const check = (file, args) => {
    if (asksForAdministrator(file, args)) {
      throw Object.assign(new Error(`A test tried to ask Windows for an administrator (${name}). Pass a stand-in (run, launch) instead; nothing was started.`),
        { code: "EWINGMANGUARD" });
    }
  };
  const guarded = function (file, args, ...rest) {
    check(file, args);
    return original.call(this, file, args, ...rest);
  };
  // exec and execFile promisify to { stdout, stderr } through their own hook.
  const custom = original[promisify.custom];
  if (typeof custom === "function") {
    guarded[promisify.custom] = function (file, args, ...rest) {
      check(file, args);
      return custom.call(this, file, args, ...rest);
    };
  }
  guarded[GUARD] = true;
  childProcess[name] = guarded;
}

export function installMachineGuard() {
  if (globalThis[GUARD]) return;
  isolateTestHome();
  for (const base of CHANGES) {
    for (const name of [base, `${base}Sync`]) guardFunction(fs, name);
    guardFunction(fs.promises, base);
  }
  for (const name of ["open", "openSync"]) guardOpen(fs, name);
  guardOpen(fs.promises, "open");
  for (const name of ["spawn", "spawnSync", "execFile", "execFileSync", "exec", "execSync"]) guardSpawn(name);
  syncBuiltinESMExports();
  globalThis[GUARD] = { folders: GUARDED_FOLDERS };
}

installMachineGuard();
