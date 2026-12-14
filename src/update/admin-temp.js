// The temporary folder of the steps Wingman runs as an administrator or
// SYSTEM (#974): the elevated update and what it runs (src/update/elevate.js),
// the Wingman Update task and `update-task on` (src/update/update-cli.js), and
// the uninstaller's administrator steps (src/update/uninstall.js).
//
// An administrator's TEMP is still the user's own folder (UAC runs the
// elevated process with the user's profile), and SYSTEM's is
// C:\Windows\Temp, where every user may add files and folders. A program
// running as the user could swap what is written or unpacked there, or a
// folder an elevated cleanup walks for a junction. So these steps point TEMP
// and TMP at a folder made for the run in Program Files\Wingman (found
// through Windows, #945), as site/public/install.ps1 does for install.mjs:
//
// - made new (it fails if the name is taken), .temp-<pid>-<uuid>;
// - owned by Administrators; Administrators and SYSTEM in full control,
//   nothing inherited, no one else (users may not even read it);
// - checked after it is made: a folder, not a link, and an access list of
//   exactly that, or nothing runs;
// - removed when the run ends; one a run left behind (its process has
//   ended) is removed by the next. Release 6.4 never looks at these folders
//   (#826).
//
// Node.js reads TEMP and TMP each time it needs the temporary folder, and
// the programs the run starts (curl, tar, PowerShell) inherit them.
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, unlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { removeTreeSync } from "../core/remove-tree.js";
import { windowsSystemTool } from "../windows-system.js";
import { machineFolder } from "./system-task.js";
import { removeTreeNoFollowLines } from "./remove-tree-powershell.js";

export const ADMIN_TEMP_PREFIX = ".temp-";
// The Node.js settings that make it load code or compiled code from
// somewhere: an administrator's environment is the user's own
// (HKCU\Environment, which programs running as the user can change), so
// the steps remove them before anything runs (#982). site/public/install.ps1
// and scripts/install-wingman.ps1 name the same (test/elevated-temp.test.js).
export const NODE_CODE_SETTINGS = Object.freeze(["NODE_OPTIONS", "NODE_PATH", "NODE_REPL_EXTERNAL_MODULE", "NODE_ICU_DATA", "NODE_COMPILE_CACHE"]);
// Administrators and SYSTEM, by SID so it works in any language.
export const ADMINISTRATORS = "*S-1-5-32-544";
const SYSTEM = "*S-1-5-18";
const ADMIN_TRUSTEES = new Set(["BA", "SY", "S-1-5-32-544", "S-1-5-18"]);
// A temporary folder of a run, or the file its check left: .temp-<pid>-<uuid>[.acl].
const TEMP_NAME = /^\.temp-(\d{1,10})-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(\.acl)?$/i;

const alive = (pid) => {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === "EPERM"; }
};

// Whether a DACL as icacls /save writes it (SDDL) keeps the folder to
// administrators: protected (nothing inherited), with at least one entry,
// every one of them allowing Administrators or SYSTEM. Anything else, a null
// DACL ("NO_ACCESS_CONTROL") included, is not.
export function adminOnlyDacl(sddl) {
  const match = /^D:([A-Z_]*)((?:\([^()]*\))+)$/.exec(String(sddl ?? "").trim());
  if (!match || match[1].replace(/AI|AR/g, "") !== "P") return false;
  return match[2].match(/\([^()]*\)/g).every((ace) => {
    const fields = ace.slice(1, -1).split(";");
    return fields.length === 6 && fields[0] === "A" && ADMIN_TRUSTEES.has(fields[5]);
  });
}

// folder is a folder of its own: not a link or junction, and (realPath)
// reached by its real path.
function plainFolder(folder, { realPath = true } = {}) {
  const stats = lstatSync(folder);
  let link = stats.isSymbolicLink();
  try { readlinkSync(folder); link = true; } catch { /* not a link */ }
  if (link || !stats.isDirectory()) throw new Error(`${folder} is not a folder of its own.`);
  if (realPath && realpathSync.native(folder).toLowerCase() !== folder.toLowerCase()) throw new Error(`${folder} is reached through a link.`);
}

// Folders (and check files) earlier runs left: their process has ended.
function removeLeftovers(parent, isAlive) {
  let names = [];
  try { names = readdirSync(parent); } catch { return; }
  for (const name of names) {
    const pid = TEMP_NAME.exec(name)?.[1];
    if (!pid || Number(pid) === process.pid || isAlive(Number(pid))) continue;
    try { removeTreeSync(join(parent, name)); } catch { /* in use: next time */ }
  }
}

const said = (result) => String(result.stderr ?? result.stdout ?? result.error?.message ?? "").trim().split(/\r?\n/)[0] || `exit ${result.status}`;

function icacls(run, folder, args) {
  const result = run(windowsSystemTool("icacls.exe"), [folder, ...args, "/L", "/Q"], { windowsHide: true, encoding: "utf8", timeout: 60_000 });
  if (result.error || result.status !== 0) throw new Error(`icacls ${args[0]} failed: ${said(result)}`);
}

// The DACL icacls reads back for folder, saved beside it (in the folder
// only administrators change) and removed at once.
function savedDacl(run, folder) {
  const saved = join(dirname(folder), `${basename(folder)}.acl`);
  try {
    icacls(run, folder, ["/save", saved]);
    return readFileSync(saved, "utf16le").replace(/^\uFEFF/, "").split(/\r?\n/)[1] ?? "";
  } finally { try { unlinkSync(saved); } catch { /* never written */ } }
}

// Makes this run's temporary folder in Program Files\Wingman and returns its
// path; throws when it cannot be made, limited and checked (the folder is
// then removed again). Run as an administrator or SYSTEM, on Windows.
// folders: stand-ins for Program Files (tests); run: spawnSync (tests);
// owner: the owner it is given (tests that do not run as an administrator).
export function makeAdminTemp({ folders = null, run = spawnSync, owner = ADMINISTRATORS, isAlive = alive } = {}) {
  const parent = machineFolder(folders);
  try {
    mkdirSync(parent, { recursive: true });
    plainFolder(parent);
  } catch (error) { throw new Error(`Wingman could not use ${parent} for its temporary files: ${error.message}`); }
  removeLeftovers(parent, isAlive);
  const folder = join(parent, `${ADMIN_TEMP_PREFIX}${process.pid}-${randomUUID()}`);
  try {
    mkdirSync(folder);
    plainFolder(folder);
    icacls(run, folder, ["/setowner", owner]);
    // Entries of its own (a new folder gets its creator's default access
    // list when its parent passes none on) would survive /inheritance:r:
    // /reset drops them, then only Administrators and SYSTEM are granted.
    icacls(run, folder, ["/reset"]);
    icacls(run, folder, ["/inheritance:r", "/grant:r", `${ADMINISTRATORS}:(OI)(CI)F`, `${SYSTEM}:(OI)(CI)F`]);
    // Its access list may no longer let anyone but an administrator open it.
    plainFolder(folder, { realPath: false });
    const dacl = savedDacl(run, folder);
    if (!adminOnlyDacl(dacl)) throw new Error(`its permissions are not administrators' only (${dacl.slice(0, 200) || "none read"})`);
  } catch (error) {
    try { removeTreeSync(folder); } catch { /* left for the next run */ }
    throw new Error(`Wingman could not make a temporary folder only administrators can change, so nothing was run: ${error.message}`);
  }
  return folder;
}

// makeAdminTemp, then TEMP and TMP point at it in this process (env), for
// what it does and the programs it starts. Returns { folder, release() }:
// release puts TEMP and TMP back and removes the folder.
export function useAdminTemp(options = {}, env = process.env) {
  const folder = makeAdminTemp(options);
  const saved = { TEMP: env.TEMP, TMP: env.TMP };
  env.TEMP = folder;
  env.TMP = folder;
  let released = false;
  return {
    folder,
    release() {
      if (released) return;
      released = true;
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete env[name];
        else env[name] = value;
      }
      try { removeTreeSync(folder, { maxRetries: 3, retryDelay: 200 }); } catch { /* removed by the next run */ }
    },
  };
}

// --- The same in an elevated PowerShell ------------------------------------

// PowerShell lines that make the run's temporary folder in Program
// Files\Wingman ($elevatedTemp) as makeAdminTemp does, check it, and point
// TEMP and TMP at it, and remove the Node.js settings that load code
// (NODE_CODE_SETTINGS). Program Files is found through Windows (#945). They
// stop the script when the folder is not what it must be. $tempOwner is the
// owner it is given (one line, so a test that is not an administrator can
// put its own account there). Remove-TreeNoFollow is defined for the
// cleanup and for the lines that follow.
export function adminTempLines() {
  const grant = "$tempAcl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule((New-Object System.Security.Principal.SecurityIdentifier($tempSid)), " +
    "'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow')))";
  return [
    "$ErrorActionPreference = 'Stop'",
    ...removeTreeNoFollowLines(),
    "$adminTempParent = Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'Wingman'",
    "$null = New-Item -ItemType Directory -Force -Path $adminTempParent",
    `$elevatedTemp = Join-Path $adminTempParent ('${ADMIN_TEMP_PREFIX}' + $PID + '-' + [guid]::NewGuid())`,
    "$tempOwner = 'S-1-5-32-544'",
    "$tempAcl = New-Object System.Security.AccessControl.DirectorySecurity",
    "$tempAcl.SetAccessRuleProtection($true, $false)",
    `foreach ($tempSid in @('S-1-5-32-544', 'S-1-5-18')) { ${grant} }`,
    "$tempAcl.SetOwner((New-Object System.Security.Principal.SecurityIdentifier($tempOwner)))",
    "$null = New-Item -ItemType Directory -Path $elevatedTemp",
    "Set-Acl -LiteralPath $elevatedTemp -AclObject $tempAcl",
    "$tempCheck = Get-Acl -LiteralPath $elevatedTemp",
    "$tempRules = @($tempCheck.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]))",
    "if (((Get-Item -LiteralPath $elevatedTemp -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) -or -not $tempCheck.AreAccessRulesProtected -or " +
      "$tempCheck.GetOwner([System.Security.Principal.SecurityIdentifier]).Value -ne $tempOwner -or $tempRules.Count -eq 0 -or " +
      "@($tempRules | Where-Object { $_.AccessControlType -ne 'Allow' -or @('S-1-5-32-544', 'S-1-5-18') -notcontains $_.IdentityReference.Value }).Count -ne 0) " +
      "{ throw ('Wingman could not limit ' + $elevatedTemp + ' to administrators, so nothing was run.') }",
    `foreach ($nodeSetting in @(${NODE_CODE_SETTINGS.map((name) => `'${name}'`).join(", ")})) { Remove-Item -LiteralPath ('Env:' + $nodeSetting) -ErrorAction SilentlyContinue }`,
    "$env:TEMP = $elevatedTemp",
    "$env:TMP = $elevatedTemp",
  ];
}

// script, run with adminTempLines first and the folder removed after.
export function withAdminTemp(script) {
  return [...adminTempLines(), "try {", script, "} finally { Remove-TreeNoFollow $elevatedTemp }"].join("\r\n");
}
