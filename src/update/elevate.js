// Runs one program as an administrator on Windows: Windows asks (UAC), and
// only that program runs elevated. Used where Wingman is installed under
// Program Files, which only administrators can change: installing an update
// there (src/desktop/updates.js runs `src/main.js update`), and removing it
// (src/update/uninstall.js).
//
// The steps are written to the temporary folder, which programs running as
// this user can change. So the elevated PowerShell first copies them into
// Program Files\Wingman (found through Windows, not an environment variable) and
// runs that copy only if it has the SHA-256 they had when written, as the
// website's install.ps1 does (Invoke-Elevated). The program's output and
// exit code come back through files in a fresh folder the steps create
// there, Program Files\Wingman\.elevated-<guid>, which administrators can
// write and users can only read: nothing elevated is written where this
// user could redirect it (#728). The desktop reads the output while the
// program runs (its progress lines, src/update/progress-lines.js). The
// folder stays for this process to read; the next run removes it, never
// following a link (Remove-TreeNoFollow, src/update/remove-tree-powershell.js).
//
// What runs elevated has a temporary folder of its own, too (#974): the
// steps first make one in Program Files\Wingman that only administrators
// can use and point TEMP and TMP at it (withAdminTemp,
// src/update/admin-temp.js), so neither the program nor what it starts
// writes or unpacks in this user's. They also remove NODE_OPTIONS and the
// other Node.js settings that load code, which the administrator's
// environment takes from this user's (#982).
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { removeTreeSync } from "../core/remove-tree.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { elevatedPowerShellHost, knownMachineFolders, powerShell7, powerShellChildEnv } from "../windows-system.js";
import { refuseElevationUnderTests } from "../test-elevation-guard.js";
import { isProgressLine } from "./progress-lines.js";
import { NODE_CODE_SETTINGS, withAdminTemp } from "./admin-temp.js";
import { removeTreeNoFollowLines } from "./remove-tree-powershell.js";

// ERROR_CANCELLED: nobody approved the prompt.
export const DECLINED = 1223;
const HASH_MISMATCH = 87;
const MAX_OUTPUT_CHARS = 64_000;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
// How often the program's output is read while it runs.
const OUTPUT_POLL_MS = 500;
// The elevated output folders in Program Files\Wingman: .elevated-<guid>.
export const OUTPUT_FOLDER_PREFIX = ".elevated-";
const OUTPUT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// Well-known accounts, by SID so they work in any language: Administrators,
// SYSTEM, Users.
const ADMINISTRATORS_SID = "S-1-5-32-544", SYSTEM_SID = "S-1-5-18", USERS_SID = "S-1-5-32-545";
const OUTPUT_FILES = Object.freeze({ output: "output.txt", errors: "errors.txt", result: "exit-code.txt" });

// text as a PowerShell string in single quotes. The typographic quotes end
// such a string too.
export function powerShellLiteral(text) {
  return `'${String(text).replace(/['\u2018\u2019\u201A\u201B]/g, (quote) => quote + quote)}'`;
}

// One command-line argument as Windows programs (and Node.js) read it:
// quoted, with the backslashes before a quote or the closing quote doubled.
export function windowsArgument(text) {
  return `"${String(text).replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
}

// The folder the elevated steps write into, as this process reads it:
// Program Files\Wingman\.elevated-<outputId>. The steps find Program Files
// through Windows themselves, and so does this (#945): never through
// %ProgramFiles%, which could send it to read another folder. folders:
// stand-ins (tests).
export function elevatedOutputFolder(outputId, folders = null) {
  return join(knownMachineFolders(folders).programFiles, "Wingman", `${OUTPUT_FOLDER_PREFIX}${outputId}`);
}

// The steps' lines that make the output folder: earlier runs' folders are
// removed, then this run's is created, Administrators and SYSTEM in full
// control and Users read-only, nothing inherited. New-Item fails if the
// folder is already there, so the steps never write into one they did not
// make. Earlier folders are removed without following a link.
function outputFolderLines(outputId) {
  if (!OUTPUT_ID.test(outputId)) throw new Error(`Not an output folder id: ${outputId}`);
  const name = powerShellLiteral(`${OUTPUT_FOLDER_PREFIX}${outputId}`);
  const grant = (sid, rights) => "$elevatedOutputAcl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule(" +
    `(New-Object System.Security.Principal.SecurityIdentifier('${sid}')), '${rights}', 'ContainerInherit, ObjectInherit', 'None', 'Allow')))`;
  return [
    "$wingmanFolder = Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'Wingman'",
    ...removeTreeNoFollowLines(),
    `Get-ChildItem -LiteralPath $wingmanFolder -Directory -Force -ErrorAction SilentlyContinue | Where-Object { $_.Name -like '${OUTPUT_FOLDER_PREFIX}*' -and $_.Name -ne ${name} } | ` +
      "ForEach-Object { Remove-TreeNoFollow $_.FullName }",
    `$elevatedOutput = Join-Path $wingmanFolder ${name}`,
    "$elevatedOutputAcl = New-Object System.Security.AccessControl.DirectorySecurity",
    "$elevatedOutputAcl.SetAccessRuleProtection($true, $false)",
    grant(ADMINISTRATORS_SID, "FullControl"), grant(SYSTEM_SID, "FullControl"), grant(USERS_SID, "ReadAndExecute"),
    "$null = New-Item -ItemType Directory -Path $elevatedOutput",
    "Set-Acl -LiteralPath $elevatedOutput -AclObject $elevatedOutputAcl",
  ];
}

// What the elevated PowerShell runs: the program with its arguments and
// these environment variables, its output in two files, its exit code in a
// third, all in the output folder (outputFolderLines). It waits for the
// program only, not for what that leaves running. after: PowerShell lines
// run once the program has ended and its exit code is written ($process
// is the program; src/update/detection.js).
export function elevatedSteps({ program, args = [], env = {}, outputId, after = [] }) {
  const lines = ["$ErrorActionPreference = 'Stop'", ...outputFolderLines(outputId)];
  for (const [name, value] of Object.entries(env)) {
    if (!ENV_NAME.test(name)) throw new Error(`Not an environment variable name: ${name}`);
    if (NODE_CODE_SETTINGS.includes(name.toUpperCase())) throw new Error(`${name} is not given to a program run as an administrator.`);
    lines.push(`$env:${name} = ${powerShellLiteral(value)}`);
  }
  const file = (name) => `(Join-Path $elevatedOutput '${OUTPUT_FILES[name]}')`;
  lines.push(
    `$process = Start-Process -FilePath ${powerShellLiteral(program)} -ArgumentList ${powerShellLiteral(args.map(windowsArgument).join(" "))} ` +
      `-NoNewWindow -PassThru -RedirectStandardOutput ${file("output")} -RedirectStandardError ${file("errors")}`,
    "$null = $process.Handle",
    "$process.WaitForExit()",
    `Set-Content -LiteralPath ${file("result")} -Encoding ASCII -Value $process.ExitCode`,
    ...after);
  return lines.join("\r\n");
}

// The elevated command: copy the steps into Program Files\Wingman, check the copy,
// run it, remove it. It holds no double quote, since it is one argument. Its
// variable has a name the steps will not reuse: they run in its scope.
export function elevatedCommand(stepsPath, sha256) {
  return "$ErrorActionPreference = 'Stop'; " +
    "$folder = Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'Wingman'; " +
    "New-Item -ItemType Directory -Force -Path $folder | Out-Null; " +
    "$elevatedStepsCopy = Join-Path $folder ('.elevated-' + [guid]::NewGuid() + '.ps1'); " +
    `Copy-Item -LiteralPath ${powerShellLiteral(stepsPath)} -Destination $elevatedStepsCopy; ` +
    `try { if ((Get-FileHash -LiteralPath $elevatedStepsCopy -Algorithm SHA256).Hash -ne '${sha256.toUpperCase()}') { exit ${HASH_MISMATCH} }; ` +
    "Get-Content -LiteralPath $elevatedStepsCopy -Raw | Invoke-Expression } " +
    "finally { Remove-Item -LiteralPath $elevatedStepsCopy -Force -ErrorAction SilentlyContinue }";
}

// What this (unelevated) PowerShell runs: asks Windows to start the
// elevated one, then waits for it (unless wait is false). Exits with
// DECLINED when nobody approved.
export function requestScript(powershell, command, { wait = true } = {}) {
  const argumentList = `-NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "${command}"`;
  return [
    `try { $elevated = Start-Process -FilePath ${powerShellLiteral(powershell)} -ArgumentList ${powerShellLiteral(argumentList)} -Verb RunAs -WindowStyle Hidden -PassThru }`,
    `catch { exit ${DECLINED} }`,
    ...(wait ? [] : ["exit 0"]),
    "$null = $elevated.Handle",
    // Windows may not let this PowerShell ask an elevated one whether it has ended.
    "while ($true) { try { if ($elevated.HasExited) { break } } catch { if (-not (Get-Process -Id $elevated.Id -ErrorAction SilentlyContinue)) { break } }; Start-Sleep -Milliseconds 250 }",
    "exit 0",
  ].join("\r\n");
}

// The PowerShell that asks for, and then is, the administrator: PowerShell 7
// from Program Files when it is installed, else Windows PowerShell 5.1 from
// System32 (src/windows-system.js). Both folders only an administrator can
// change, and both are found through Windows, never through an environment
// variable (#940, #945); a pwsh on PATH or in the user's own folders is never
// elevated. The same program does both, so the steps run in the PowerShell
// the unelevated one was. Throws when neither is there. folders: stand-ins
// for Program Files (tests).
export function elevationHost(exists = existsSync, folders = null) {
  const host = elevatedPowerShellHost(exists, folders);
  if (!host.installed) {
    throw new Error(`No PowerShell to run as an administrator: neither ${powerShell7({}, { programFiles: knownMachineFolders(folders).programFiles })} nor ${host.path} is there. ` +
      "Install PowerShell 7 (winget install Microsoft.PowerShell).");
  }
  return host;
}

const readText = (path) => {
  try { return readFileSync(path, "utf8").slice(-MAX_OUTPUT_CHARS); } catch { return ""; }
};

// Runs program with args as an administrator and waits for it. Resolves
// { approved, exitCode, output, errors }: approved false when nobody
// approved the prompt; exitCode null when the program never ran or its exit
// code did not come back. onOutput(text): the program's output so far, each
// time it changes while it runs. script: PowerShell to run instead of a
// program (its output does not come back). wait false: resolves once
// Windows has started it (for steps that wait for this process to end); the
// steps then stay in the temporary folder, which it may not have copied
// yet. after: lines run once the program has ended (elevatedSteps). Either
// runs with a temporary folder only administrators can use (withAdminTemp).
// outputFolder (tests): where the output folder is read. Windows only.
export async function runElevated({ program, args = [], env = {}, after = [], script = null, wait = true, onOutput = null, platform = process.platform, run = spawn,
  folders = null, exists = existsSync, outputFolder = elevatedOutputFolder, pollMs = OUTPUT_POLL_MS } = {}) {
  if (platform !== "win32") throw new Error("Running as an administrator is only for Windows.");
  // The real spawn asks Windows for an administrator: never from a test.
  if (run === spawn) refuseElevationUnderTests("Running as an administrator");
  const known = knownMachineFolders(folders);
  // Before anything is written: without a PowerShell there is nothing to ask.
  const host = elevationHost(exists, known);
  const work = mkdtempSync(join(tmpdir(), "wingman-elevated-"));
  let keep = false, poll = null;
  try {
    const outputId = randomUUID();
    const folder = outputFolder(outputId, known);
    const files = Object.fromEntries(Object.entries(OUTPUT_FILES).map(([name, file]) => [name, join(folder, file)]));
    // UTF-8 with a byte-order mark: Windows PowerShell reads a file without
    // one in the ANSI code page, which would garble other characters in paths.
    const steps = Buffer.from(`\uFEFF${withAdminTemp(script ?? elevatedSteps({ program, args, env, outputId, after }))}\r\n`, "utf8");
    const stepsPath = join(work, "steps.ps1");
    writeFileSync(stepsPath, steps);
    const sha256 = createHash("sha256").update(steps).digest("hex");
    const request = requestScript(host.path, elevatedCommand(stepsPath, sha256), { wait });
    if (onOutput && wait && !script) {
      let seen = "";
      poll = setInterval(() => {
        const text = readText(files.output);
        if (text !== seen) { seen = text; onOutput(text); }
      }, pollMs);
      poll.unref?.();
    }
    const code = await new Promise((done, fail) => {
      const child = run(host.path, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", Buffer.from(request, "utf16le").toString("base64")],
        { windowsHide: true, stdio: "ignore", env: powerShellChildEnv(host, process.env) });
      child.once("error", fail);
      child.once("close", (status) => done(status));
    });
    if (code === DECLINED) return { approved: false, exitCode: null, output: "", errors: "" };
    if (!wait) { keep = true; return { approved: true, exitCode: null, output: "", errors: "" }; }
    const said = readText(files.result).trim();
    return { approved: true, exitCode: /^-?\d+$/.test(said) ? Number(said) : null, output: readText(files.output), errors: readText(files.errors) };
  } finally {
    clearInterval(poll);
    if (!keep) removeTreeSync(work, { maxRetries: 3, retryDelay: 200 });
  }
}

// The last line a program wrote that says something, for a message. A
// progress line says nothing about how it ended.
export function lastLine(...texts) {
  for (const text of texts) {
    const line = String(text ?? "").split(/\r?\n/).map((entry) => entry.trim()).filter((entry) => entry && !isProgressLine(entry)).pop();
    if (line) return line.replace(/^(EDITH|Wingman): /, "").slice(0, 300);
  }
  return "";
}
