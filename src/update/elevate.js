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
// exit code come back through files in that temporary folder.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { powerShell7, powerShellChildEnv, powerShellHost } from "../windows-system.js";

// ERROR_CANCELLED: nobody approved the prompt.
export const DECLINED = 1223;
const HASH_MISMATCH = 87;
const MAX_OUTPUT_CHARS = 64_000;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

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

// What the elevated PowerShell runs: the program with its arguments and
// these environment variables, its output in two files, its exit code in a
// third. It waits for the program only, not for what that leaves running.
export function elevatedSteps({ program, args = [], env = {}, output, errors, result }) {
  const lines = ["$ErrorActionPreference = 'Stop'"];
  for (const [name, value] of Object.entries(env)) {
    if (!ENV_NAME.test(name)) throw new Error(`Not an environment variable name: ${name}`);
    lines.push(`$env:${name} = ${powerShellLiteral(value)}`);
  }
  lines.push(
    `$process = Start-Process -FilePath ${powerShellLiteral(program)} -ArgumentList ${powerShellLiteral(args.map(windowsArgument).join(" "))} ` +
      `-NoNewWindow -PassThru -RedirectStandardOutput ${powerShellLiteral(output)} -RedirectStandardError ${powerShellLiteral(errors)}`,
    "$null = $process.Handle",
    "$process.WaitForExit()",
    `Set-Content -LiteralPath ${powerShellLiteral(result)} -Encoding ASCII -Value $process.ExitCode`);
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
// change; a pwsh on PATH or in the user's own folders is never elevated.
// The same program does both, so the steps run in the PowerShell the
// unelevated one was. Throws when neither is there.
export function elevationHost(systemEnv = process.env, exists = existsSync) {
  const host = powerShellHost(systemEnv, exists);
  if (!host.installed) {
    throw new Error(`No PowerShell to run as an administrator: neither ${powerShell7(systemEnv)} nor ${host.path} is there. ` +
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
// code did not come back. script: PowerShell to run instead of a program.
// wait false: resolves once Windows has started it (for steps that wait for
// this process to end); its few files then stay in the temporary folder,
// which it may not have copied yet. Windows only.
export async function runElevated({ program, args = [], env = {}, script = null, wait = true, platform = process.platform, run = spawn, systemEnv = process.env, exists = existsSync } = {}) {
  if (platform !== "win32") throw new Error("Running as an administrator is only for Windows.");
  // Before anything is written: without a PowerShell there is nothing to ask.
  const host = elevationHost(systemEnv, exists);
  const work = mkdtempSync(join(tmpdir(), "wingman-elevated-"));
  let keep = false;
  try {
    const files = { output: join(work, "output.txt"), errors: join(work, "errors.txt"), result: join(work, "exit-code.txt") };
    // UTF-8 with a byte-order mark: Windows PowerShell reads a file without
    // one in the ANSI code page, which would garble other characters in paths.
    const steps = Buffer.from(`\uFEFF${script ?? elevatedSteps({ program, args, env, ...files })}\r\n`, "utf8");
    const stepsPath = join(work, "steps.ps1");
    writeFileSync(stepsPath, steps);
    const sha256 = createHash("sha256").update(steps).digest("hex");
    const request = requestScript(host.path, elevatedCommand(stepsPath, sha256), { wait });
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
  } finally { if (!keep) rmSync(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); }
}

// The last line a program wrote that says something, for a message.
export function lastLine(...texts) {
  for (const text of texts) {
    const line = String(text ?? "").split(/\r?\n/).map((entry) => entry.trim()).filter(Boolean).pop();
    if (line) return line.replace(/^(EDITH|Wingman): /, "").slice(0, 300);
  }
  return "";
}
