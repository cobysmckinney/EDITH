<#
.SYNOPSIS
Sets EDITH up on this Windows computer to run from this folder with Node.js.

.DESCRIPTION
Nothing is compiled and no .exe is produced: the shortcuts run
node src\main.js desktop from this folder. The script
  1. removes the "downloaded from another computer" mark from the copied
     files, so PowerShell and Windows treat them like local files;
  2. installs JavaScript dependencies (npm ci) when node_modules is missing;
  3. downloads the desktop runtime (first run only, unless the vendored bundle
     brought it), verifies it, unpacks it and test-starts it, so a
     security policy that blocks it is reported now, with the reason;
  4. creates EDITH shortcuts on the Desktop and in the Start Menu.

Run it from PowerShell:
  powershell -ExecutionPolicy Bypass -File scripts\install-edith.ps1
or double-click scripts\install-edith.cmd.

.PARAMETER AllUsers
Run as administrator. Unpacks the desktop runtime under
"Program Files\EDITH\electron" (where organizations that only allow programs
from Program Files can run it) and creates shortcuts for every user.

.PARAMETER Remove
Deletes the shortcuts this script created.

.PARAMETER NoDeps
Skips npm ci when node_modules is missing.

.PARAMETER SkipRuntimeCheck
Skips downloading, unpacking and test-starting the desktop runtime.

.PARAMETER Node
Path to node.exe (default: node on PATH, then the standard install folders).

.PARAMETER ShortcutDirectories
Folders for the shortcuts, separated by ";" (default: Desktop and Start Menu).
#>
[CmdletBinding()]
param(
  [switch]$AllUsers,
  [switch]$Remove,
  [switch]$NoDeps,
  [switch]$SkipRuntimeCheck,
  [string]$Node,
  [string]$ShortcutDirectories
)

$ErrorActionPreference = 'Stop'
$ShortcutNames = @('EDITH.lnk', 'EDITH.cmd')

function Stop-Setup([string]$Message) {
  Write-Host "EDITH setup: $Message" -ForegroundColor Red
  exit 1
}

function Get-RepoFolder {
  $repo = Split-Path -Parent $PSScriptRoot
  if (-not (Test-Path -LiteralPath (Join-Path $repo 'src\main.js'))) {
    Stop-Setup "Run this script from inside the EDITH folder ($repo has no src\main.js)."
  }
  return $repo
}

# whoami works in every PowerShell language mode; S-1-16-12288 is the
# High Mandatory Level an elevated (administrator) process runs at.
function Test-Elevated {
  return [bool]((whoami /groups) -match 'S-1-16-12288')
}

function Get-ShortcutFolders {
  if ($ShortcutDirectories) { return @($ShortcutDirectories -split ';' | Where-Object { $_ }) }
  # [Environment] follows folder redirection (OneDrive Desktop); Constrained
  # Language Mode may refuse it, so the standard locations are the fallback.
  try {
    if ($AllUsers) { return @([Environment]::GetFolderPath('CommonDesktopDirectory'), [Environment]::GetFolderPath('CommonPrograms')) }
    return @([Environment]::GetFolderPath('Desktop'), [Environment]::GetFolderPath('Programs'))
  } catch {
    if ($AllUsers) { return @("$env:PUBLIC\Desktop", "$env:ProgramData\Microsoft\Windows\Start Menu\Programs") }
    return @("$env:USERPROFILE\Desktop", "$env:APPDATA\Microsoft\Windows\Start Menu\Programs")
  }
}

function Find-Node {
  if ($Node) { return $Node }
  $onPath = Get-Command node.exe -ErrorAction SilentlyContinue
  if ($onPath) { return $onPath.Source }
  foreach ($candidate in @("$env:ProgramFiles\nodejs\node.exe", "$env:LOCALAPPDATA\Programs\nodejs\node.exe")) {
    if ($candidate -and (Test-Path -LiteralPath $candidate)) { return $candidate }
  }
  Stop-Setup 'Node.js 22.13+ was not found. Install it, or pass -Node with the path to node.exe.'
}

function Assert-NodeVersion([string]$NodePath) {
  if (-not (Test-Path -LiteralPath $NodePath)) { Stop-Setup "Node.js was not found at $NodePath." }
  $version = (& $NodePath -p 'process.versions.node')
  if ($LASTEXITCODE -ne 0 -or -not $version) { Stop-Setup "Could not run $NodePath." }
  $parts = "$version".Trim().Split('.')
  $major = [int]$parts[0]; $minor = [int]$parts[1]
  if ($major -lt 22 -or ($major -eq 22 -and $minor -lt 13)) { Stop-Setup "EDITH needs Node.js 22.13 or newer; found $version." }
  return "$version".Trim()
}

# Files copied from another computer (a zip from a share, OneDrive or email)
# carry a mark that makes PowerShell refuse EDITH's own .ps1 helpers under
# the RemoteSigned policy. These are files you chose to install.
function Clear-CopiedFileMark([string]$Repo) {
  Get-ChildItem -LiteralPath $Repo -Recurse -File -ErrorAction SilentlyContinue |
    Where-Object { $_.FullName -notlike '*\node_modules\*' -and $_.FullName -notlike '*\.git\*' } |
    Unblock-File -ErrorAction SilentlyContinue
}

function Install-Dependencies([string]$Repo, [string]$NodePath) {
  if (Test-Path -LiteralPath (Join-Path $Repo 'node_modules')) { return }
  if ($NoDeps) { Write-Warning 'node_modules is missing and -NoDeps was given; EDITH will not start until dependencies are installed.'; return }
  $npm = Join-Path (Split-Path -Parent $NodePath) 'node_modules\npm\bin\npm-cli.js'
  if (-not (Test-Path -LiteralPath $npm)) { Stop-Setup 'npm was not found next to node. Run "npm ci" in the EDITH folder, then rerun this script.' }
  Write-Host 'Installing JavaScript dependencies (npm ci --omit=dev)...'
  Push-Location -LiteralPath $Repo
  try { & $NodePath $npm ci --omit=dev --no-audit --no-fund | Out-Host }
  finally { Pop-Location }
  if ($LASTEXITCODE -ne 0) {
    Stop-Setup 'npm ci failed. This computer needs access to the npm registry (or your proxy/mirror), or copy a node_modules folder from a computer where npm ci succeeded for the same EDITH version.'
  }
}

# Downloads (first run), verifies, unpacks and test-starts the runtime.
# Returns $true when it starts.
function Test-DesktopRuntime([string]$Repo, [string]$NodePath) {
  $arguments = @((Join-Path $Repo 'src\desktop\launch.js'), '--check')
  if ($AllUsers) { $arguments += @('--runtime-dir', (Join-Path $env:ProgramFiles 'EDITH\electron')) }
  Write-Host 'Checking the desktop runtime (the first run downloads and unpacks about 160 MB)...'
  # Out-Host keeps node's output out of this function's return value.
  & $NodePath @arguments | Out-Host
  return ($LASTEXITCODE -eq 0)
}

# A .lnk needs the WScript.Shell COM object, which Constrained Language Mode
# refuses; a minimized .cmd launcher is the fallback.
function New-EdithShortcut([string]$Folder, [string]$NodePath, [string]$MainJs) {
  New-Item -ItemType Directory -Force -Path $Folder | Out-Null
  $workingDirectory = if ($AllUsers) { '%USERPROFILE%' } else { $HOME }
  try {
    $shell = New-Object -ComObject WScript.Shell
    $link = $shell.CreateShortcut((Join-Path $Folder 'EDITH.lnk'))
    $link.TargetPath = $NodePath
    $link.Arguments = "`"$MainJs`" desktop"
    $link.WorkingDirectory = $workingDirectory
    # Minimized: the Node launcher console must stay open while EDITH runs.
    $link.WindowStyle = 7
    $link.IconLocation = "$NodePath,0"
    $link.Description = 'EDITH desktop (runs from source with Node.js)'
    $link.Save()
    return (Join-Path $Folder 'EDITH.lnk')
  } catch {
    $path = Join-Path $Folder 'EDITH.cmd'
    $lines = @('@echo off', 'cd /d "%USERPROFILE%"', "start `"EDITH`" /min `"$NodePath`" `"$MainJs`" desktop")
    Set-Content -LiteralPath $path -Value $lines -Encoding ASCII
    return $path
  }
}

function Remove-EdithShortcuts {
  foreach ($folder in Get-ShortcutFolders) {
    foreach ($name in $ShortcutNames) {
      $path = Join-Path $folder $name
      if (Test-Path -LiteralPath $path) { Remove-Item -LiteralPath $path -Force; Write-Host "Removed $path" }
    }
  }
}

$repo = Get-RepoFolder
if ($AllUsers -and -not (Test-Elevated)) { Stop-Setup '-AllUsers needs an administrator PowerShell (Run as administrator).' }
if ($Remove) { Remove-EdithShortcuts; exit 0 }

$nodePath = (Resolve-Path -LiteralPath (Find-Node)).Path
$nodeVersion = Assert-NodeVersion $nodePath
Write-Host "Using Node.js $nodeVersion at $nodePath"
Clear-CopiedFileMark $repo
Install-Dependencies $repo $nodePath

$runtimeReady = $true
if (-not $SkipRuntimeCheck) { $runtimeReady = Test-DesktopRuntime $repo $nodePath }

$mainJs = Join-Path $repo 'src\main.js'
foreach ($folder in Get-ShortcutFolders) { Write-Host "Created $(New-EdithShortcut $folder $nodePath $mainJs)" }
Write-Host "Shortcut runs: $nodePath `"$mainJs`" desktop"
Write-Host 'Remove it later with: powershell -ExecutionPolicy Bypass -File scripts\install-edith.ps1 -Remove'

if (-not $runtimeReady) {
  Write-Host ''
  Write-Host 'The desktop runtime could not start on this computer (see the reason above).' -ForegroundColor Yellow
  Write-Host 'The shortcuts are in place and will work once that is resolved. The terminal interface works now: npm start' -ForegroundColor Yellow
  exit 2
}
