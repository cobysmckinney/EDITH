// The detection value for deployment tools (#737, docs/deploying.md): an
// organization's Intune or Configuration Manager tells whether Wingman is
// installed, and which version, by HKLM\SOFTWARE\Wingman, value Version.
// Only a copy installed for every user (under Program Files) has it: the
// website's install.ps1 writes it after installing or updating such a copy
// (its Set-DetectionVersion), an update from Settings, Updates writes it in
// the same elevated step (detectionUpdateLines, src/update/elevate.js), the
// Wingman Update task writes it after each run it finishes as SYSTEM
// (writeDetectionVersion, src/update/update-cli.js), and uninstalling the
// copy removes it (detectionRemovalLine, src/update/uninstall.js). All of
// them are PowerShell run as an administrator or SYSTEM, so no program is
// looked up for them (#940). 6.4 neither reads nor writes it.
import { spawnSync } from "node:child_process";
import { powerShellLiteral } from "./elevate.js";
import { elevatedPowerShellHost, powerShellChildEnv } from "../windows-system.js";

// The key and value, as deployment tools are told to check them.
export const DETECTION_KEY = "HKLM\\SOFTWARE\\Wingman";
export const DETECTION_VALUE = "Version";
// The same key as PowerShell names it (Remove-Item, Get-ItemProperty).
export const DETECTION_KEY_POWERSHELL = "HKLM:\\SOFTWARE\\Wingman";

// Set-DetectionVersion's body, the same text as in site/public/install.ps1
// (test/deployment.test.js checks): the version the copy in $Root runs,
// written only for a copy under Program Files. Returns the version written,
// or nothing.
export const SET_DETECTION_VERSION = [
  "param([string]$Root)",
  "$programFiles = [Environment]::GetFolderPath('ProgramFiles').TrimEnd('\\') + '\\'",
  "if (-not \"$Root\".ToLower().StartsWith($programFiles.ToLower())) { return }",
  "$release = $Root",
  "try {",
  "  $active = Get-Content -LiteralPath (Join-Path $Root 'versions\\active.json') -Raw -ErrorAction Stop | ConvertFrom-Json",
  "  $commit = if (\"$($active.channel)\" -eq 'beta' -and $active.beta) { $active.beta } else { $active.stable }",
  "  if (\"$commit\" -match '^[0-9a-f]{7,40}$' -and (Test-Path -LiteralPath (Join-Path $Root \"versions\\$commit\\.complete\"))) { $release = Join-Path $Root \"versions\\$commit\" }",
  "} catch { }",
  "$version = ''",
  "try { $version = \"$((Get-Content -LiteralPath (Join-Path $release 'release.json') -Raw -ErrorAction Stop | ConvertFrom-Json).version)\" } catch { return }",
  "if ($version -notmatch '^\\d+\\.\\d+\\.\\d+([-+][0-9A-Za-z.-]{1,40})?$') { return }",
  "$key = 'HKLM:\\SOFTWARE\\Wingman'",
  "if (-not (Test-Path -LiteralPath $key)) { $null = New-Item -Path $key -Force }",
  "$null = New-ItemProperty -LiteralPath $key -Name 'Version' -Value $version -PropertyType String -Force",
  "return $version",
];

// The lines an elevated update runs after `src/main.js update` (its
// $process): once the update installed or found nothing newer (exit code 0
// or 3), the detection value says the version the copy in root now runs. A
// failure here never fails the update.
export function detectionUpdateLines(root) {
  return [
    `function Set-DetectionVersion {\r\n${SET_DETECTION_VERSION.join("\r\n")}\r\n}`,
    `if ($process.ExitCode -eq 0 -or $process.ExitCode -eq 3) { try { $null = Set-DetectionVersion ${powerShellLiteral(root)} } catch { } }`,
  ];
}

const STAMPED_VERSION = /^\d+\.\d+\.\d+([-+][0-9A-Za-z.-]{1,40})?$/;

// Set-DetectionVersion and its call for the copy in root, as one script.
// key and programFiles stand in for HKLM\SOFTWARE\Wingman and the Program
// Files Windows names, for tests (a key of the user's own, a test folder).
export function detectionScript(root, { key = null, programFiles = null } = {}) {
  let body = SET_DETECTION_VERSION.join("\r\n");
  if (key) body = body.replace(`'${DETECTION_KEY_POWERSHELL}'`, powerShellLiteral(key));
  if (programFiles) body = body.replace("[Environment]::GetFolderPath('ProgramFiles')", powerShellLiteral(programFiles));
  return ["$ErrorActionPreference = 'Stop'", `function Set-DetectionVersion {\r\n${body}\r\n}`, `Set-DetectionVersion ${powerShellLiteral(root)}`].join("\r\n");
}

// The Wingman Update task's writer (#950, #952): after a run that installed
// a release or found the copy up to date, the same Set-DetectionVersion as
// install.ps1 and the elevated update, in a PowerShell started through
// powerShellHost. This is how a computer whose copy came from 6.4 (whose
// elevated update does not write it) gets the value without the installer.
// Returns the version written, or null; never throws, so the update's
// outcome stands.
export function writeDetectionVersion(root, { run = spawnSync, env = process.env, platform = process.platform, script = detectionScript(root) } = {}) {
  if (platform !== "win32") return null;
  try {
    // As SYSTEM or an administrator: PowerShell 7 under the Program Files
    // Windows names, never %ProgramFiles% (#945).
    const host = elevatedPowerShellHost();
    if (!host.installed) return null;
    const result = run(host.path, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
      { env: powerShellChildEnv(host, env), encoding: "utf8", windowsHide: true, timeout: 120_000 });
    if (result.error || result.status !== 0) return null;
    const version = String(result.stdout ?? "").trim().split(/\r?\n/).pop().trim();
    return STAMPED_VERSION.test(version) ? version : null;
  } catch { return null; }
}

// The line an uninstall runs as an administrator once it removed a copy
// installed for every user: the detection value goes with it.
export const detectionRemovalLine = () => `Remove-Item -LiteralPath '${DETECTION_KEY_POWERSHELL}' -Recurse -Force -ErrorAction SilentlyContinue`;
