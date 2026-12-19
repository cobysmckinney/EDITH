<#
.SYNOPSIS
Sets Orion up on this Windows computer to run from this folder on its
desktop runtime. Node.js is not needed.

.DESCRIPTION
Nothing is compiled and no .exe is produced. The desktop runtime (the pinned,
signed Electron that src\desktop\electron-runtime.json names) contains
Node.js, so the shortcuts start electron.exe with this folder's
src\main.js desktop (#565). The script
  1. removes the "downloaded from another computer" mark from the copied
     files, so PowerShell and Windows treat them like local files;
  2. finds the desktop runtime, or downloads it (first run only, unless the
     vendored bundle brought it), checks it against the size and SHA-256
     that src\desktop\electron-runtime.json pins and checks its digital
     signature, and unpacks it;
  3. test-starts the runtime the active release pins (src\main.js check, run
     by the runtime as Node), so a security policy that blocks it is
     reported now, with the reason;
  4. creates Orion shortcuts on the Desktop and in the Start Menu, and the
     orion command and its older aliases in %LOCALAPPDATA%\Microsoft\WindowsApps
     for terminal maintenance.

Settings, as environment variables (ORION_X takes precedence over
WINGMAN_X and EDITH_X):
  ORION_ELECTRON_PATH   a desktop runtime to use as it is
  ORION_BIN_DIR         where the terminal commands go

It sets Orion up for every user of the computer: the desktop runtime goes
under "Program Files\Wingman\electron" (where organizations that only allow
programs from Program Files can run it) and the shortcuts are everyone's.
That needs an administrator, and an Orion folder only administrators can
change. -PerUser sets it up for you alone, with neither.

Run it from an administrator PowerShell (PowerShell 7; powershell in place
of pwsh where PowerShell 7 is not installed):
  pwsh -ExecutionPolicy Bypass -File scripts\install-orion.ps1

scripts\install-wingman.ps1 and scripts\install-edith.ps1 forward to this
script, so earlier commands and bundles keep working.

Each finished step prints one line. In a console window the running step is
a line that redraws (what it is doing, download progress, seconds so far);
redirected output gets the finished steps only.

.PARAMETER PerUser
Sets Orion up for you alone, without an administrator: the desktop runtime
goes in %LOCALAPPDATA%\edith-electron (unless one is already under Program
Files) and the shortcuts are yours. With -Remove: removes only your own
shortcuts.

.PARAMETER AllUsers
What the script does without it; accepted so earlier commands keep working.

.PARAMETER Remove
Deletes the shortcuts and the orion and edith commands this script created. In an
installed copy (one the website installed: it has release.json and no .git),
runs src\main.js uninstall instead: it lists and asks, then also removes the
desktop runtime it unpacked and the install folder. Your data is kept.

.PARAMETER Data
With -Remove in an installed copy: also deletes your data (~\.orion, and the ~\.edith link to it).

.PARAMETER NoDeps
No longer does anything: an installed copy brings its dependencies, and a git
checkout needs "npm ci" (Node.js and npm, for developers) before it starts.

.PARAMETER SkipRuntimeCheck
Skips test-starting the desktop runtime.

.PARAMETER Runtime
A desktop runtime (electron.exe) that is already checked, used instead of
finding or downloading one; the website's install.ps1 passes the one it
downloaded and verified.

.PARAMETER Node
No longer used; copies of the website's install.ps1 from before pass it.

.PARAMETER ShortcutDirectories
Folders for the shortcuts, separated by ";" (default: Desktop and Start Menu).
#>
[CmdletBinding()]
param(
  [switch]$PerUser,
  [switch]$AllUsers,
  [switch]$SharedLaunchersOnly,
  [switch]$SkipShortcuts,
  [switch]$Remove,
  [switch]$Data,
  [switch]$NoDeps,
  [switch]$SkipRuntimeCheck,
  [string]$Runtime,
  [string]$Node,
  [string]$ShortcutDirectories
)

$ErrorActionPreference = 'Stop'
# PowerShell 7 (pwsh) puts its own module folders on PSModulePath, and a
# Windows PowerShell 5.1 started from it inherits them. 5.1 then loads pwsh's
# copies of its built-in modules, which fail to load: Get-FileHash and Get-Acl
# disappear. pwsh drops these folders only when it starts powershell.exe
# itself, so a window opened from pwsh another way, or a child of Orion,
# keeps them. The Microsoft Store's PowerShell 7 keeps its folder under
# WindowsApps. The same folders as src\windows-system.js.
function Remove-PowerShell7ModulePaths([string]$ModulePath) {
  if (-not $ModulePath) { return $ModulePath }
  $kept = @($ModulePath -split ';' | Where-Object {
    $entry = $_.Trim()
    -not ($entry -match '\\powershell\\\d+(\.\d+)*(-preview)?\\modules\\?$' -or
      $entry -match '^[a-z]:\\program files( \(x86\))?\\powershell\\modules\\?$' -or
      $entry -match '\\windowsapps\\microsoft\.powershell(preview)?_[^\\]+\\modules\\?$' -or
      $entry -match '\\documents\\powershell\\modules\\?$')
  })
  return $kept -join ';'
}
if ($PSVersionTable.PSVersion.Major -lt 6 -and $env:PSModulePath) { $env:PSModulePath = Remove-PowerShell7ModulePaths $env:PSModulePath }

# Removes $Path and what is in it, never following a link or junction: a
# link or junction is removed itself (what it points to is left alone), a
# folder emptied one entry at a time and then removed. Windows PowerShell's
# Remove-Item -Recurse would go through a junction, here possibly as an
# administrator (#974). What cannot be removed is left, silently.
# src\update\remove-tree-powershell.js has the same lines (a test checks).
function Remove-TreeNoFollow {
  param([string]$Path)
  $item = Get-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue
  if (-not $item) { return }
  if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { try { if ($item.PSIsContainer) { [IO.Directory]::Delete($item.FullName, $false) } else { [IO.File]::Delete($item.FullName) } } catch { }; return }
  if ($item.PSIsContainer) { Get-ChildItem -LiteralPath $item.FullName -Force -ErrorAction SilentlyContinue | ForEach-Object { Remove-TreeNoFollow $_.FullName }; try { [IO.Directory]::Delete($item.FullName, $false) } catch { }; return }
  Remove-Item -LiteralPath $item.FullName -Force -ErrorAction SilentlyContinue
}
# Match the precedence in src\env-names.js.
function Get-OrionSetting([string]$Name) {
  # The Env: drive, not [Environment]: Constrained Language Mode may refuse that.
  foreach ($prefix in @('ORION_', 'WINGMAN_', 'EDITH_')) {
    $item = Get-Item -LiteralPath "Env:$prefix$Name" -ErrorAction SilentlyContinue
    if ($item -and $item.Value) { return $item.Value }
  }
  return $null
}
# Shortcuts created by every supported version.
$ShortcutNames = @('Orion.lnk', 'Orion.cmd', 'Wingman.lnk', 'Wingman.cmd', 'EDITH.lnk', 'EDITH.cmd')
# The website's install.ps1 sets this: it prints the heading and the closing
# lines itself and has already shown the desktop runtime, so this script adds
# only steps.
$Nested = [bool](Get-OrionSetting 'SETUP_NESTED')
# For every user unless -PerUser. Run by the website's install.ps1, which has
# already put the runtime where it belongs and runs this as the user, the
# shortcuts are that user's.
if ($PerUser -and $AllUsers) { Write-Host '  Give -PerUser or -AllUsers, not both.'; exit 1 }
$ForAllUsers = [bool]$AllUsers -or -not ($PerUser -or $Nested)
$BarCells = 20
$script:SpinnerFrame = 0

# --- What setup prints --------------------------------------------------------
# The marks, spinner and bar this window can draw. They are built from code
# points so this file stays ASCII: Windows PowerShell reads a script without a
# byte-order mark in the ANSI code page.
function Get-ConsoleStyle {
  # Constrained Language Mode refuses [Console]; whether output is redirected
  # is then unknown, and nothing is redrawn.
  $redirected = $null
  try { $redirected = [Console]::IsOutputRedirected } catch { }
  $console = $Host.Name -eq 'ConsoleHost'
  $style = @{ Live = ($console -and $redirected -eq $false); Ok = '+'; Fail = 'x'; Rule = '-'; Full = '#'; Empty = '-'; Frames = @('|', '/', '-', '\') }
  if (-not $console -or $redirected) { return $style }
  $style.Rule = [string][char]0x2500; $style.Full = [string][char]0x2588; $style.Empty = [string][char]0x2591
  # Windows Terminal and editor terminals draw any symbol; the classic console
  # window has only the ones in its font.
  if ($env:WT_SESSION -or $env:TERM_PROGRAM -or $env:ConEmuTask) {
    $style.Ok = [string][char]0x2713; $style.Fail = [string][char]0x2717
    $style.Frames = @(0x280B, 0x2819, 0x2839, 0x2838, 0x283C, 0x2834, 0x2826, 0x2827, 0x2807, 0x280F | ForEach-Object { [string][char]$_ })
  } else { $style.Ok = [string][char]0x221A }
  return $style
}

function Get-ConsoleWidth {
  try { return [Math]::Max(40, $Host.UI.RawUI.WindowSize.Width) - 1 } catch { return 79 }
}

function Clear-RunningLine {
  if ($Style.Live) { Write-Host ("`r" + (' ' * (Get-ConsoleWidth)) + "`r") -NoNewline }
}

# Redraws the running step: spinner, label, an optional progress bar, detail.
function Write-RunningLine([string]$Label, [string]$Detail, [int]$Percent = -1) {
  if (-not $Style.Live) { return }
  $frame = $Style.Frames[$script:SpinnerFrame % $Style.Frames.Count]
  $script:SpinnerFrame++
  $hasBar = $Percent -ge 0
  $filled = if ($hasBar) { [int][Math]::Round([Math]::Min(100, $Percent) / 100 * $BarCells) } else { 0 }
  # Never wider than the window: a wrapped line cannot be redrawn in place.
  $room = [Math]::Max(0, (Get-ConsoleWidth) - 4 - $Label.Length - $(if ($hasBar) { $BarCells + 2 } else { 0 }))
  $text = "  $Detail"
  if ($text.Length -gt $room) { $text = $text.Substring(0, $room) }
  Write-Host "`r  $frame " -ForegroundColor Cyan -NoNewline
  Write-Host $Label -NoNewline
  if ($hasBar) {
    Write-Host ('  ' + ($Style.Full * $filled)) -ForegroundColor Cyan -NoNewline
    Write-Host ($Style.Empty * ($BarCells - $filled)) -ForegroundColor DarkGray -NoNewline
  }
  # The padding erases what a longer earlier line left behind.
  Write-Host ($text + (' ' * ($room - $text.Length))) -ForegroundColor DarkGray -NoNewline
}

function Write-StepLine([string]$Mark, [string]$Color, [string]$Text, [string]$Detail) {
  Clear-RunningLine
  Write-Host "  $Mark " -ForegroundColor $Color -NoNewline
  Write-Host $Text -NoNewline
  if ($Detail) { Write-Host "  $Detail" -ForegroundColor DarkGray -NoNewline }
  Write-Host ''
}

function Write-Done([string]$Text, [string]$Detail) { Write-StepLine $Style.Ok 'Green' $Text $Detail }
function Write-Failed([string]$Text, [string]$Detail) { Write-StepLine $Style.Fail 'Red' $Text $Detail }
function Write-Caution([string]$Text, [string]$Detail) { Write-StepLine '!' 'Yellow' $Text $Detail }

# Lines that explain the step above them (npm's or Windows' own words).
function Write-Reason([string[]]$Lines) {
  foreach ($line in $Lines) { if ("$line".Trim()) { Write-Host "    $line" } }
}

function Write-Heading([string]$Text, [string]$Detail) {
  Write-Host ''
  Write-Host '  O R I O N' -ForegroundColor White
  Write-Host "  $($Style.Rule * 9)" -ForegroundColor DarkGray
  Write-Host "  $Text"
  if ($Detail) { Write-Host "  $Detail" -ForegroundColor DarkGray }
  Write-Host ''
}

function Write-Closing([string]$Color, [string]$Headline, [string[]]$Lines) {
  Write-Host ''
  Write-Host "  $Headline" -ForegroundColor $Color
  foreach ($line in $Lines) { Write-Host "  $line" }
  Write-Host ''
}

function Stop-Setup([string]$Message, [string[]]$Reason = @()) {
  Write-Failed $Message
  Write-Reason $Reason
  exit 1
}

# The Node.js settings that make it load code (src\update\admin-temp.js
# names the same). An administrator's environment is the user's own
# (HKCU\Environment, which programs running as the user can change), so the
# runtime run as one starts without them (#982).
$NodeCodeSettings = @('NODE_OPTIONS', 'NODE_PATH', 'NODE_REPL_EXTERNAL_MODULE', 'NODE_ICU_DATA', 'NODE_COMPILE_CACHE')

# Sets ELECTRON_RUN_AS_NODE for the runtime about to start and, when this
# runs as an administrator, removes $NodeCodeSettings. Start-Process passes
# this process's environment on: returns what Restore-NodeEnvironment puts
# back once it has started.
function Set-NodeEnvironment {
  $names = @('ELECTRON_RUN_AS_NODE')
  if (Test-Elevated) { $names += $NodeCodeSettings }
  $previous = @{}
  foreach ($name in $names) {
    $item = Get-Item -LiteralPath "Env:$name" -ErrorAction SilentlyContinue
    $previous[$name] = if ($item) { $item.Value } else { $null }
    Remove-Item -LiteralPath "Env:$name" -ErrorAction SilentlyContinue
  }
  $env:ELECTRON_RUN_AS_NODE = '1'
  return $previous
}

function Restore-NodeEnvironment([hashtable]$Previous) {
  foreach ($name in @($Previous.Keys)) {
    if ($null -eq $Previous[$name]) { Remove-Item -LiteralPath "Env:$name" -ErrorAction SilentlyContinue } else { Set-Item -LiteralPath "Env:$name" -Value $Previous[$name] }
  }
}

# Runs a script with the desktop runtime as Node.js (ELECTRON_RUN_AS_NODE),
# with its output captured, redrawing the step's line while it works. Returns
# ExitCode and what it wrote (Output, Errors). -Follow shows the last line it
# wrote to stderr as the step's status, without the words in -Omit; a
# percentage in that line becomes a progress bar. Throws when Windows will not
# start the runtime.
function Invoke-Node([string]$Label, [string]$Waiting, [string]$Program, [string[]]$Arguments, [string]$Directory, [switch]$Follow, [string]$Omit) {
  $log = Join-Path $env:TEMP "orion-setup-$PID"
  $quoted = ($Arguments | ForEach-Object { "`"$_`"" }) -join ' '
  # Start-Process passes this process's environment on; it is put back at once.
  $previous = Set-NodeEnvironment
  try {
    $process = Start-Process -FilePath $Program -ArgumentList $quoted -WorkingDirectory $Directory -NoNewWindow -PassThru `
      -RedirectStandardOutput "$log.out" -RedirectStandardError "$log.err"
  } finally { Restore-NodeEnvironment $previous }
  # Reading the handle now keeps the exit code readable after the process ends.
  $null = $process.Handle
  $started = Get-Date
  while (-not $process.HasExited) {
    $status = $Waiting; $percent = -1
    $last = if ($Follow -and $Style.Live) { Get-Content -LiteralPath "$log.err" -Tail 1 -Encoding UTF8 -ErrorAction SilentlyContinue }
    if ($last) {
      $status = "$last" -replace '^(EDITH|Wingman|Orion): ', '' -replace '\.+$', ''
      if ($Omit) { $status = $status.Replace($Omit, '') }
      if ($status -match '(\d+)%') { $percent = [int]$Matches[1] }
    }
    Write-RunningLine $Label "$status  $([int]((Get-Date) - $started).TotalSeconds)s" $percent
    Start-Sleep -Milliseconds 100
  }
  Clear-RunningLine
  $result = @{
    ExitCode = $process.ExitCode
    # Node.js writes UTF-8; read without -Encoding, Windows PowerShell would
    # take it for the ANSI code page.
    Output = @(Get-Content -LiteralPath "$log.out" -Encoding UTF8 -ErrorAction SilentlyContinue)
    Errors = @(Get-Content -LiteralPath "$log.err" -Encoding UTF8 -ErrorAction SilentlyContinue)
  }
  Remove-Item -LiteralPath "$log.out", "$log.err" -Force -ErrorAction SilentlyContinue
  return $result
}

# --- Setup --------------------------------------------------------------------

function Get-RepoFolder {
  $repo = Split-Path -Parent $PSScriptRoot
  if (-not (Test-Path -LiteralPath (Join-Path $repo 'src\main.js'))) {
    Stop-Setup "Run this script from inside the Orion folder ($repo has no src\main.js)."
  }
  return $repo
}

# The install folder, whose src\main.js (the launcher) the shortcuts run. The
# website's install.ps1 runs setup from the active release, which lives in
# <install>\versions\<commit>.
function Get-InstallRoot([string]$Repo) {
  $parent = Split-Path -Parent $Repo
  if ((Split-Path -Leaf $parent) -eq 'versions' -and (Split-Path -Leaf $Repo) -match '^[0-9a-f]{7,40}$') {
    $root = Split-Path -Parent $parent
    if (Test-Path -LiteralPath (Join-Path $root 'src\main.js')) { return $root }
  }
  return $Repo
}

# whoami works in every PowerShell language mode; S-1-16-12288 is the
# High Mandatory Level an elevated (administrator) process runs at, and
# S-1-16-16384 the System level SYSTEM runs at (a deployment tool, #737).
function Test-Elevated {
  $whoami = Join-Path ([Environment]::GetFolderPath('System')) 'whoami.exe'
  return [bool]((& $whoami /groups) -match 'S-1-16-(12288|16384)')
}

# For every user: each user's shortcut runs the desktop runtime and this folder's
# code as whoever opens it, so nobody but administrators may be able to change them
# (#382). The folders' security descriptors (SDDL) name principals by SID,
# in any language and in Constrained Language Mode. Administrators, SYSTEM,
# TrustedInstaller and the administrator running setup may write; CREATOR
# OWNER and OWNER RIGHTS stand for a file's creator or owner, who must be
# one of them (the owner is checked too).
$AdminSids = @('BA', 'S-1-5-32-544', 'SY', 'S-1-5-18', 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464', 'CO', 'S-1-3-0', 'OW', 'S-1-3-4')
# Rights that change a folder or what is in it: WriteData, AppendData,
# DeleteChild, Delete, WriteDAC, WriteOwner, GenericAll, GenericWrite.
$WriteRightMask = 0x500D0046
$WriteRightCodes = @('FA', 'FW', 'GA', 'GW', 'DC', 'LC', 'DT', 'SD', 'WD', 'WO')
$PerUserAdvice = 'To set it up for you alone instead (the runtime then goes in your own folder): run this with -PerUser.'
$SidNames = @{ BU = 'Users'; AU = 'Authenticated Users'; WD = 'Everyone'; IU = 'INTERACTIVE'; DU = 'Domain Users'; BG = 'Guests' }

# Program Files and ProgramData as Windows names them, never %ProgramFiles%
# or %ProgramData% (#945): this runs as an administrator, whose environment
# may be the user's own. Constrained Language Mode may refuse [Environment];
# the registry, which only administrators can change, then says (values
# Windows keeps already expanded).
function Get-MachineFolder([string]$Name) {
  try { $folder = [Environment]::GetFolderPath($Name) } catch { $folder = $null }
  if (-not $folder) {
    $key, $value = if ($Name -eq 'ProgramFiles') { 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion', 'ProgramFilesDir' } else { 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Explorer\Shell Folders', 'Common AppData' }
    $folder = (Get-ItemProperty -LiteralPath $key -Name $value -ErrorAction SilentlyContinue).$value
  }
  if ("$folder" -match '^[A-Za-z]:\\' -and "$folder" -notmatch '%') { return "$folder".TrimEnd('\') }
  return $null
}
$ProgramFilesFolder = Get-MachineFolder 'ProgramFiles'
$ProgramDataFolder = Get-MachineFolder 'CommonApplicationData'
if (-not $ProgramFilesFolder -or -not $ProgramDataFolder) { Stop-Setup 'Windows did not say where Program Files and ProgramData are.' }

function Get-CurrentUserSid {
  $whoami = Join-Path ([Environment]::GetFolderPath('System')) 'whoami.exe'
  $line = "$(& $whoami /user /fo csv /nh)"
  if ($line -match '(S-1-[0-9-]+)') { return $Matches[1] }
  return $null
}

function Test-WriteRights([string]$Rights) {
  if ($Rights -match '^0x[0-9a-fA-F]+$') { return (([long]$Rights) -band $WriteRightMask) -ne 0 }
  for ($i = 0; $i + 1 -lt $Rights.Length; $i += 2) {
    if ($WriteRightCodes -contains $Rights.Substring($i, 2)) { return $true }
  }
  return $false
}

# Who other than administrators owns the folder or may write to it (or to
# what it holds, through rights its files inherit): SIDs, or names for the
# common groups.
function Get-OtherWriters([string]$Folder, [string[]]$Allowed) {
  $sddl = "$((Get-Acl -LiteralPath $Folder).Sddl)"
  $others = @()
  if ($sddl -match '^O:([A-Z]{2}|S-1-[0-9-]+)' -and $Allowed -notcontains $Matches[1]) { $others += $Matches[1] }
  # A missing DACL lets everyone do everything.
  if ($sddl -match 'D:[A-Z]*NO_ACCESS_CONTROL') { $others += 'WD' }
  $dacl = if ($sddl -match 'D:[^(]*(\(.*)$') { $Matches[1] } else { '' }
  foreach ($match in ($dacl | Select-String -Pattern '\(([^)]*)\)' -AllMatches).Matches) {
    $fields = $match.Groups[1].Value -split ';'
    if ($fields.Count -lt 6 -or @('A', 'XA') -notcontains $fields[0]) { continue }
    if ($Allowed -notcontains $fields[5] -and (Test-WriteRights $fields[2])) { $others += $fields[5] }
  }
  return @($others | Select-Object -Unique | ForEach-Object { if ($SidNames.ContainsKey($_)) { $SidNames[$_] } else { $_ } })
}

# Stops setup when someone other than administrators could change a folder
# the all-users shortcuts run from. Only the folders' own permissions are
# read, not every file's: a folder moved here with its files keeps theirs.
function Assert-AdminOnlyFolders([string[]]$Folders) {
  $allowed = @($AdminSids)
  $self = Get-CurrentUserSid
  if ($self) { $allowed += $self }
  foreach ($folder in $Folders) {
    try { $others = @(Get-OtherWriters $folder $allowed) }
    catch { Stop-Setup "Could not read who may change $folder." @("$($_.Exception.Message)", $PerUserAdvice) }
    if ($others.Count) {
      Stop-Setup "Setting Orion up for every user needs a folder only administrators can change, but $folder can be changed by $($others -join ', ')." @(
        "Every user's shortcut would run what is there. Put Orion in a folder only administrators can change,",
        "such as one under $ProgramFilesFolder, and run this from there.", $PerUserAdvice)
    }
  }
}

function Get-ShortcutFolders([bool]$Everyone = $ForAllUsers) {
  if ($ShortcutDirectories) { return @($ShortcutDirectories -split ';' | Where-Object { $_ }) }
  # [Environment] follows folder redirection (OneDrive Desktop); Constrained
  # Language Mode may refuse it, so the standard locations are the fallback.
  try {
    if ($Everyone) { return @([Environment]::GetFolderPath('CommonDesktopDirectory'), [Environment]::GetFolderPath('CommonPrograms')) }
    return @([Environment]::GetFolderPath('Desktop'), [Environment]::GetFolderPath('Programs'))
  } catch {
    if ($Everyone) {
      $common = Get-ItemProperty -LiteralPath 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Explorer\Shell Folders'
      return @($common.'Common Desktop', $common.'Common Programs')
    }
    return @("$env:USERPROFILE\Desktop", "$env:APPDATA\Microsoft\Windows\Start Menu\Programs")
  }
}

# --- The desktop runtime -------------------------------------------------------
# The pinned Electron contains Node.js: with ELECTRON_RUN_AS_NODE=1 it runs a
# script as Node (Invoke-Node), without it it is the desktop app. It is
# unpacked where src\desktop\launch.js looks for it, in the same layout, so
# the desktop finds it ready.

$MachineRuntimeDirectory = Join-Path $ProgramFilesFolder 'Wingman\electron'
$RuntimeBlockedAdvice = 'If your organization limits which programs run, ask IT to allow this file by its publisher (Properties, Digital Signatures) or its hash; or run this script as an administrator without -PerUser, which puts the runtime under Program Files.'

# The runtime this copy pins: src\desktop\electron-runtime.json.
function Read-RuntimeManifest([string]$Repo) {
  $path = Join-Path $Repo 'src\desktop\electron-runtime.json'
  $manifest = $null
  try { $manifest = Get-Content -LiteralPath $path -Raw -ErrorAction Stop | ConvertFrom-Json } catch { }
  $valid = $manifest -and "$($manifest.version)" -match '^\d+\.\d+\.\d+$' -and "$($manifest.sha256)" -match '^[a-f0-9]{64}$' -and
    "$($manifest.size)" -match '^\d+$' -and "$($manifest.archive)" -eq "electron-v$($manifest.version)-win32-x64.zip" -and
    "$($manifest.url)" -like 'https://*' -and "$($manifest.url)".EndsWith("/$($manifest.archive)")
  if (-not $valid) { Stop-Setup "$path is missing or does not describe a desktop runtime." }
  return $manifest
}

function Get-RuntimeFolder([string]$Directory, $Manifest) {
  return Join-Path $Directory "win32-x64-v$($Manifest.version)-$("$($Manifest.sha256)".Substring(0, 12))"
}

# electron.exe of the runtime unpacked earlier in one of $Directories, or
# $null: its version file matches and electron.exe still has the SHA-256
# recorded when it was unpacked.
function Find-PreparedRuntime([string[]]$Directories, $Manifest) {
  foreach ($directory in $Directories) {
    if (-not $directory) { continue }
    $folder = Get-RuntimeFolder $directory $Manifest
    $exe = Join-Path $folder 'electron.exe'
    if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) { continue }
    try {
      $version = "$(Get-Content -LiteralPath (Join-Path $folder 'version') -TotalCount 1 -ErrorAction Stop)".Trim() -replace '^v', ''
      $recorded = "$(Get-Content -LiteralPath (Join-Path $folder 'electron.exe.sha256') -TotalCount 1 -ErrorAction Stop)".Trim()
    } catch { continue }
    if ($version -ne "$($Manifest.version)" -or $recorded -notmatch '^[a-f0-9]{64}$') { continue }
    Write-RunningLine 'Desktop runtime' 'checking the unpacked runtime'
    if ((Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash.ToLower() -eq $recorded) { return $exe }
  }
  return $null
}

# Downloads $Url to $Path with curl.exe from System32 (Windows' TLS and
# certificate store), redrawing the step's line with the share received;
# PowerShell's web client where curl.exe is missing or fails. Returns
# nothing, or why it could not.
function Save-RuntimeArchive([string]$Url, [string]$Path, [long]$Size) {
  $failures = @()
  $curl = Join-Path ([Environment]::GetFolderPath('System')) 'curl.exe'
  if (Test-Path -LiteralPath $curl) {
    $protocols = if ($Url -like 'https:*') { '=https' } else { '=https,http' }
    $arguments = @('--silent', '--show-error', '--fail', '--location', '--max-redirs', '5', '--proto', $protocols, '--proto-redir', $protocols,
      '--connect-timeout', '30', '--retry', '2', '--ssl-revoke-best-effort', '--output', "`"$Path`"", "`"$Url`"")
    $process = Start-Process -FilePath $curl -ArgumentList ($arguments -join ' ') -NoNewWindow -PassThru -RedirectStandardError "$Path.log"
    $null = $process.Handle
    $started = Get-Date
    while (-not $process.HasExited) {
      $received = 0
      try { $received = (Get-Item -LiteralPath $Path -ErrorAction Stop).Length } catch { }
      $percent = if ($Size -gt 0) { [int][Math]::Min(100, $received * 100 / $Size) } else { -1 }
      Write-RunningLine 'Desktop runtime' "downloading $([int]($received / 1000000)) of $([int]($Size / 1000000)) MB  $([int]((Get-Date) - $started).TotalSeconds)s" $percent
      Start-Sleep -Milliseconds 200
    }
    $said = "$(Get-Content -LiteralPath "$Path.log" -TotalCount 1 -ErrorAction SilentlyContinue)".Trim()
    Remove-Item -LiteralPath "$Path.log" -Force -ErrorAction SilentlyContinue
    if ($process.ExitCode -eq 0) { return $null }
    $failures += "curl.exe: $(if ($said) { $said } else { "exit code $($process.ExitCode)" })"
  } else { $failures += 'curl.exe is not in System32' }
  Write-RunningLine 'Desktop runtime' 'downloading with PowerShell'
  $progress = $ProgressPreference
  try { $ProgressPreference = 'SilentlyContinue'; Invoke-WebRequest -UseBasicParsing -Uri $Url -OutFile $Path; return $null }
  catch {
    # Never the error's details: they are the whole page the network sent.
    $response = $_.Exception.Response
    $failures += "PowerShell: $(if ($response) { "HTTP $([int]$response.StatusCode)" } else { 'could not connect' })"
  } finally { $ProgressPreference = $progress }
  return ($failures -join '; ')
}

# Unpacks with Windows' own tar.exe (much faster), else Expand-Archive.
function Expand-RuntimeArchive([string]$Archive, [string]$Destination) {
  New-Item -ItemType Directory -Force -Path $Destination | Out-Null
  $tar = Join-Path ([Environment]::GetFolderPath('System')) 'tar.exe'
  if (Test-Path -LiteralPath $tar) {
    & $tar -xf $Archive -C $Destination
    if ($LASTEXITCODE -eq 0) { return }
    Remove-TreeNoFollow $Destination
    New-Item -ItemType Directory -Force -Path $Destination | Out-Null
  }
  try { Expand-Archive -LiteralPath $Archive -DestinationPath $Destination -Force }
  catch { Stop-Setup 'Could not unpack the desktop runtime.' @("$($_.Exception.Message)") }
}

# Unpacks the runtime $Manifest pins into $Directory, from $LocalArchive when
# that file exists (the vendored bundle), else downloaded. Nothing is used
# unless the archive's size and SHA-256 match the pin. Returns electron.exe.
function Install-DesktopRuntime($Manifest, [string]$Directory, [string]$LocalArchive) {
  try { New-Item -ItemType Directory -Force -Path $Directory | Out-Null }
  catch { Stop-Setup "Could not create $Directory." @("$($_.Exception.Message)") }
  $staging = Join-Path $Directory ".extract-$(Get-Random)"
  New-Item -ItemType Directory -Force -Path $staging | Out-Null
  try {
    $archive = Join-Path $staging "$($Manifest.archive)"
    if ($LocalArchive -and (Test-Path -LiteralPath $LocalArchive -PathType Leaf)) { $archive = $LocalArchive }
    else {
      $reason = Save-RuntimeArchive "$($Manifest.url)" $archive ([long]$Manifest.size)
      if ($reason) { Stop-Setup "Could not download the desktop runtime from $(([uri]"$($Manifest.url)").Host)." @($reason, 'This network may be filtering the web: ask IT to allow it, or try another network.') }
    }
    Write-RunningLine 'Desktop runtime' 'checking its SHA-256'
    $size = (Get-Item -LiteralPath $archive).Length
    $hash = (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash.ToLower()
    if ($size -ne [long]$Manifest.size -or $hash -ne "$($Manifest.sha256)") {
      Stop-Setup 'The desktop runtime archive does not match the size and SHA-256 that src\desktop\electron-runtime.json pins, so it was not used.' @($(if ($archive -eq $LocalArchive) { "Delete $archive to download it instead." } else { 'Try again.' }))
    }
    Write-RunningLine 'Desktop runtime' 'unpacking'
    $contents = Join-Path $staging 'contents'
    Expand-RuntimeArchive $archive $contents
    $exe = Join-Path $contents 'electron.exe'
    $version = ''
    try { $version = "$(Get-Content -LiteralPath (Join-Path $contents 'version') -TotalCount 1 -ErrorAction Stop)".Trim() -replace '^v', '' } catch { }
    if (-not (Test-Path -LiteralPath $exe -PathType Leaf) -or $version -ne "$($Manifest.version)") {
      Stop-Setup 'The desktop runtime archive did not contain the expected executable and version.'
    }
    # Before it is put in place, so a runtime Windows would not trust is never left for the next run.
    $null = Assert-RuntimeSignature $exe
    Set-Content -LiteralPath (Join-Path $contents 'electron.exe.sha256') -Value (Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash.ToLower() -Encoding ASCII
    $folder = Get-RuntimeFolder $Directory $Manifest
    if (Test-Path -LiteralPath $folder) {
      Remove-TreeNoFollow $folder
      if (Test-Path -LiteralPath $folder) { Stop-Setup "Could not replace $folder. A running Orion may be using it: close every Orion window and run this again." }
    }
    Move-Item -LiteralPath $contents -Destination $folder
    return (Join-Path $folder 'electron.exe')
  } finally { Remove-TreeNoFollow $staging }
}

# Who signed the runtime, after Windows has found its signature valid.
function Assert-RuntimeSignature([string]$Exe) {
  $status = ''; $signer = ''
  try {
    $signature = Get-AuthenticodeSignature -LiteralPath $Exe
    $status = "$($signature.Status)"; $signer = "$($signature.SignerCertificate.Subject)"
  } catch { $status = "$($_.Exception.Message)" }
  if ($status -ne 'Valid') { Stop-Setup "The desktop runtime's digital signature is not valid ($status), so it was not used." @($Exe) }
  if ($signer -match 'CN=("[^"]+"|[^,]+)') { return $Matches[1].Trim('"') }
  return 'its publisher'
}

# The runtime that runs setup: -Runtime, else ORION_ELECTRON_PATH (both taken
# as they are), else the pinned one, found unpacked or unpacked now and
# checked. { Path, Detail }. As an administrator, ORION_ELECTRON_PATH only
# names one under Program Files\Wingman\electron: the variable may come from
# the user's own environment, which programs running as the user can
# change (#982).
function Get-DesktopRuntime([string]$Repo) {
  $electronPath = if ($env:ORION_ELECTRON_PATH) { 'ORION_ELECTRON_PATH' } elseif ($env:WINGMAN_ELECTRON_PATH) { 'WINGMAN_ELECTRON_PATH' } else { 'EDITH_ELECTRON_PATH' }
  foreach ($given in @(@('-Runtime', $Runtime), @($electronPath, (Get-OrionSetting 'ELECTRON_PATH')))) {
    if (-not $given[1]) { continue }
    if (-not (Test-Path -LiteralPath $given[1] -PathType Leaf)) { Stop-Setup "$($given[0]) does not name a file: $($given[1])" }
    $path = (Resolve-Path -LiteralPath $given[1]).Path
    if ($given[0] -ne '-Runtime' -and (Test-Elevated) -and (-not ($path -like (Join-Path $MachineRuntimeDirectory '*\electron.exe')) -or $path -like '*\..\*')) {
      Stop-Setup "$($given[0]) names a desktop runtime outside $MachineRuntimeDirectory, which is not run as an administrator: $path" @(
        "Run this again without $($given[0]), or pass the runtime with -Runtime.", $PerUserAdvice)
    }
    return @{ Path = $path; Detail = "from $($given[0])" }
  }
  $manifest = Read-RuntimeManifest $Repo
  # Setup for every user runs only the runtime under Program Files; -PerUser
  # and -Remove run whichever is there, and unpack one in the user's folder.
  $directories = @($MachineRuntimeDirectory)
  if ($Remove -or -not $ForAllUsers) { $directories += Join-Path $env:LOCALAPPDATA 'edith-electron' }
  $exe = Find-PreparedRuntime $directories $manifest
  if (-not $exe) { $exe = Install-DesktopRuntime $manifest $directories[-1] (Join-Path $Repo "vendor\electron\$($manifest.archive)") }
  $signer = Assert-RuntimeSignature $exe
  return @{ Path = $exe; Detail = "Electron $($manifest.version), signed by $signer" }
}

# Files copied from another computer (a zip from a share, OneDrive or email)
# carry a mark that makes PowerShell refuse Orion's own .ps1 helpers under
# the RemoteSigned policy. These are files you chose to install. Run by the
# website's install.ps1 (nested), the files were written by install.mjs and
# carry no mark. node_modules, versions and .git are never walked: the mark
# matters only for Orion's own scripts, and a release's node_modules can be
# a junction.
function Clear-CopiedFileMark([string]$Repo) {
  if ($Nested) { return }
  Write-RunningLine 'Preparing the files' ''
  $skipped = @('node_modules', 'versions', '.git')
  Get-ChildItem -LiteralPath $Repo -ErrorAction SilentlyContinue |
    Where-Object { $skipped -notcontains $_.Name } |
    ForEach-Object { if ($_.PSIsContainer) { Get-ChildItem -LiteralPath $_.FullName -Recurse -File -ErrorAction SilentlyContinue } else { $_ } } |
    Where-Object { $_.FullName -notlike '*\node_modules\*' } |
    Unblock-File -ErrorAction SilentlyContinue
  Clear-RunningLine
}

# An installed copy brings its node_modules; a git checkout needs npm ci,
# which needs Node.js and npm (a developer's tools; setup never installs them).
function Test-Dependencies([string]$Root) {
  if (Test-Path -LiteralPath (Join-Path $Root 'node_modules')) { return $true }
  Write-Caution 'Dependencies' 'node_modules is missing: run "npm ci" in this folder (needs Node.js and npm); Orion will not start until then'
  return $false
}

# Test-starts the runtime through the launcher's check mode (run by the
# runtime as Node), which in an updated install checks, and unpacks, the
# runtime the active release pins. Returns { Ok, Executable }: whether it
# starts, and the electron.exe it checked; otherwise prints the reason.
function Test-DesktopRuntime([string]$Root, [string]$Program) {
  $arguments = @((Join-Path $Root 'src\main.js'), 'check', '--every-percent')
  if ($ForAllUsers) { $arguments += @('--runtime-dir', $MachineRuntimeDirectory) }
  try { $result = Invoke-Node 'Desktop runtime' 'checking (an update may download and unpack about 160 MB)' $Program $arguments $Root -Follow -Omit ' the desktop runtime' }
  catch {
    Clear-RunningLine
    Write-Failed 'Desktop runtime' 'Windows would not start it'
    Write-Reason @("$($_.Exception.Message)", "Runtime: $Program", $RuntimeBlockedAdvice)
    return @{ Ok = $false; Executable = $null }
  }
  if ($result.ExitCode -eq 0) {
    $started = 'starts'; $executable = $null
    foreach ($line in $result.Output) {
      if ("$line" -match 'Desktop runtime v?(\S+) starts: (.+)$') { $started = "Electron $($Matches[1]) starts"; $executable = $Matches[2].Trim() }
    }
    Write-Done 'Desktop runtime' $started
    if ($executable -and -not (Test-Path -LiteralPath $executable -PathType Leaf)) { $executable = $null }
    return @{ Ok = $true; Executable = $executable }
  }
  Write-Failed 'Desktop runtime' 'could not start'
  # What is left once the progress lines are gone is the reason Windows gave.
  Write-Reason ($result.Errors | Where-Object { $_ -notmatch '^(EDITH|Wingman|Orion): (downloading|unpacking|starting) the desktop runtime' } | ForEach-Object { $_ -replace '^(EDITH|Wingman|Orion): ', '' })
  return @{ Ok = $false; Executable = $null }
}

# Setup can run beside another installation or another app with the same
# name. Only replace regular files that launch this copy of src\main.js.
function Get-LauncherState([string]$Path, [string]$MainJs, [switch]$Terminal) {
  try {
    $item = Get-Item -LiteralPath $Path -Force -ErrorAction Stop
    if ($item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { return 'taken' }
    if ($Terminal) {
      $lines = @(Get-Content -LiteralPath $Path -ErrorAction Stop)
      if ($lines -contains $TerminalCommandMark) {
        foreach ($line in $lines) { if ($line -match '^"[^"]+" "([^"]+)" %\*$' -and $Matches[1] -eq $MainJs) { return 'ours' } }
      }
    } elseif ($item.Extension -eq '.lnk') {
      $link = (New-Object -ComObject WScript.Shell).CreateShortcut($Path)
      if ($link.TargetPath -match '\\(node|electron)\.exe$' -and $link.Arguments -match '^\s*("[^"]+"|\S+)\s+desktop(?:\s+--detach)?\s*$' -and $Matches[1].Trim('"') -eq $MainJs) { return 'ours' }
    } else {
      $body = Get-Content -LiteralPath $Path -Raw -ErrorAction Stop
      if ($body -match '(?im)^start "[^"]*"(?: /min)? "[^"]+\\(?:node|electron)\.exe" "([^"]+)" desktop(?: --detach)?\s*$' -and $Matches[1] -eq $MainJs) { return 'ours' }
    }
  } catch [System.Management.Automation.ItemNotFoundException] { return 'missing' }
  catch { return 'taken' }
  return 'taken'
}

# A .lnk needs WScript.Shell, which Constrained Language Mode refuses.
# src\desktop\app-identity.js writes the same .cmd fallback after updates.
function New-OrionShortcut([string]$Folder, [string]$Executable, [string]$MainJs, [string]$IconPath) {
  New-Item -ItemType Directory -Force -Path $Folder | Out-Null
  $path = Join-Path $Folder 'Orion.lnk'
  try {
    if ((Get-LauncherState $path $MainJs) -eq 'taken') { throw "$path is another program's" }
    $shell = New-Object -ComObject WScript.Shell
    $link = $shell.CreateShortcut($path)
    $link.TargetPath = $Executable
    $link.Arguments = "`"$MainJs`" desktop"
    $link.WorkingDirectory = if ($ForAllUsers) { '%USERPROFILE%' } else { $HOME }
    $link.WindowStyle = 1
    $link.IconLocation = "$IconPath,0"
    $link.Description = 'Orion desktop'
    $link.Save()
  } catch {
    $path = Join-Path $Folder 'Orion.cmd'
    if ((Get-LauncherState $path $MainJs) -eq 'taken') { Stop-Setup "Could not create an Orion shortcut in $Folder without replacing another program's files." }
    $lines = @('@echo off', 'set ELECTRON_RUN_AS_NODE=', 'cd /d "%USERPROFILE%"', "start `"Orion`" `"$Executable`" `"$MainJs`" desktop")
    Set-Content -LiteralPath $path -Value $lines -Encoding ASCII
  }
  foreach ($name in $ShortcutNames) {
    $old = Join-Path $Folder $name
    if ($old -ne $path -and (Get-LauncherState $old $MainJs) -eq 'ours') { Remove-Item -LiteralPath $old -Force -ErrorAction SilentlyContinue }
  }
  return $path
}

# The terminal commands go into ORION_BIN_DIR or WindowsApps.
# Keep both earlier names for scripts and existing users.
# src\desktop\app-identity.js writes the same text when an update moves
# Orion to another runtime.
$TerminalCommandNames = @('orion', 'wingman', 'edith')
# The mark names this script by its name before 27.1: every release's
# installer knows its own command by this exact line (src\legacy-names.js).
$TerminalCommandMark = "rem Wingman's terminal interface, on the desktop runtime's own Node.js (scripts\install-edith.ps1)."
function Get-TerminalCommandPath([string]$Name) {
  $binDir = Get-OrionSetting 'BIN_DIR'
  if ($binDir) { return Join-Path $binDir "$Name.cmd" }
  if ($env:LOCALAPPDATA) { return Join-Path $env:LOCALAPPDATA "Microsoft\WindowsApps\$Name.cmd" }
  return $null
}

# Writes one terminal command: the runtime runs the launcher as Node, and the
# console waits for it. Returns its path, or $null when there is none. A
# command of that name that is another program's is left as it is.
function New-TerminalCommand([string]$Name, [string]$Executable, [string]$MainJs) {
  $path = Get-TerminalCommandPath $Name
  if (-not $path) { return $null }
  $folder = Split-Path -Parent $path
  if (-not (Get-OrionSetting 'BIN_DIR') -and -not (Test-Path -LiteralPath $folder)) { return $null }
  if ("$Executable$MainJs" -match '[^\x20-\x7E]') { Write-Caution "$Name command" 'not created: a .cmd file cannot hold the characters in these folder names'; return $null }
  if ((Get-LauncherState $path $MainJs -Terminal) -eq 'taken') {
    Write-Caution "$Name command" "not created: $path is another program's"
    return $null
  }
  New-Item -ItemType Directory -Force -Path $folder | Out-Null
  Set-Content -LiteralPath $path -Encoding ASCII -Value @('@echo off', $TerminalCommandMark, 'setlocal', 'set ELECTRON_RUN_AS_NODE=1',
    "`"$Executable`" `"$MainJs`" %*", 'exit /b %ERRORLEVEL%')
  return $path
}

# Where -Remove looks: your own shortcuts and, unless -PerUser, everyone's,
# so it finds what either kind of setup made.
function Get-RemovalFolders {
  if ($ShortcutDirectories -or -not $ForAllUsers) { return @(Get-ShortcutFolders) }
  return @(Get-ShortcutFolders $false) + @(Get-ShortcutFolders $true)
}

# Exits with 1 when a shortcut is left: everyone's need an administrator.
function Remove-OrionShortcuts([string]$Root) {
  $removed = 0; $left = 0
  $mainJs = Join-Path $Root 'src\main.js'
  foreach ($folder in Get-RemovalFolders) {
    foreach ($name in $ShortcutNames) {
      $path = Join-Path $folder $name
      if ((Get-LauncherState $path $mainJs) -ne 'ours') { continue }
      try { Remove-Item -LiteralPath $path -Force -ErrorAction Stop; Write-Done 'Removed' $path; $removed++ }
      catch { Write-Failed 'Not removed' "$path  $(if (Test-Elevated) { $_.Exception.Message } else { 'run this from an administrator PowerShell' })"; $left++ }
    }
  }
  # A test run with its own shortcut folders leaves the real commands alone.
  foreach ($name in $TerminalCommandNames) {
    $command = if ($ShortcutDirectories -and -not (Get-OrionSetting 'BIN_DIR')) { $null } else { Get-TerminalCommandPath $name }
    if ($command -and (Get-LauncherState $command $mainJs -Terminal) -eq 'ours') {
      Remove-Item -LiteralPath $command -Force; Write-Done 'Removed' $command; $removed++
    }
  }
  if (-not ($removed + $left)) { Write-Host '  No Orion shortcuts were found.' -ForegroundColor DarkGray }
  if ($left) { exit 1 }
}

# A copy the website installed; a git checkout only ever loses its shortcuts.
function Test-InstalledCopy([string]$Repo) {
  return (Test-Path -LiteralPath (Join-Path $Repo 'release.json')) -and -not (Test-Path -LiteralPath (Join-Path $Repo '.git'))
}

# Register installed copies only. A source checkout, a custom machine
# launcher or setup with test folders never becomes a machine-wide startup.
function Set-OrionSignIn {
  param([string]$Root, [string]$Executable, [string]$Repo, [bool]$Everyone)
  if ($ShortcutDirectories -or -not (Test-InstalledCopy $Root)) { return }
  $main = Join-Path $Root 'src\main.js'
  if ($Everyone) {
    $expected = Join-Path (Get-RuntimeFolder $MachineRuntimeDirectory (Read-RuntimeManifest $Repo)) 'electron.exe'
    if ($Root -ine (Join-Path $ProgramFilesFolder 'Wingman\app')) { return }
    if ($Executable -ine $expected) {
      Write-Warning 'The launcher differs from the approved runtime. Sign-in for every user was left unchanged.'
      return
    }
    $key = 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Run'
  } else {
    if ($Root -ieq (Join-Path $ProgramFilesFolder 'Wingman\app')) { return }
    $key = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
  }
  $name = 'Orion scheduler'
  $line = (@($Executable, $main) | ForEach-Object { if ($_ -match '\s') { '"' + $_ + '"' } else { $_ } }) -join ' '
  $line += ' desktop --hidden'
  if (-not (Test-Path -LiteralPath $key)) { $null = New-Item -Path $key -Force }
  $null = New-ItemProperty -LiteralPath $key -Name $name -Value $line -PropertyType String -Force
}

# Just the shared launchers, from the signed release installed by the website.
# Do not test-start the runtime, download files or write a terminal command
# as the administrator approving a one-time elevation.
function Install-SharedLaunchers {
  param([string]$Root, [string]$Repo, [string]$Executable)
  if (-not $AllUsers -or $PerUser -or $ShortcutDirectories -or $SkipShortcuts -or $Remove -or
      $Root -ine (Join-Path $ProgramFilesFolder 'Wingman\app') -or -not (Test-InstalledCopy $Root)) {
    throw 'Shared setup needs the installed copy in Program Files.'
  }
  $expected = Join-Path (Get-RuntimeFolder $MachineRuntimeDirectory (Read-RuntimeManifest $Repo)) 'electron.exe'
  if ($Executable -ine $expected -or -not (Test-Path -LiteralPath $expected -PathType Leaf)) {
    throw 'The installed release needs its approved desktop runtime.'
  }
  Assert-AdminOnlyFolders @($Root, (Split-Path -Parent $expected))
  foreach ($folder in Get-ShortcutFolders $true) {
    $null = New-OrionShortcut $folder $expected (Join-Path $Root 'src\main.js') (Join-Path $Root 'src\desktop\icons\orion.ico')
  }
  Set-OrionSignIn $Root $expected $Repo $true
}

# src\main.js uninstall, run by the desktop runtime as Node in this console
# so it can ask. It runs from the home folder: Windows cannot delete a folder
# a console is still in.
function Invoke-Uninstall([string]$Repo, [string]$Root) {
  $program = (Get-DesktopRuntime $Repo).Path
  $arguments = @("`"$(Join-Path $Root 'src\main.js')`"", 'uninstall')
  if ($Data) { $arguments += '--data' }
  Set-Location -LiteralPath $HOME
  $previous = Set-NodeEnvironment
  try { $process = Start-Process -FilePath $program -ArgumentList ($arguments -join ' ') -NoNewWindow -PassThru }
  finally { Restore-NodeEnvironment $previous }
  $null = $process.Handle
  # Not -Wait: that also waits for the folder removal it leaves for after it exits.
  while (-not $process.HasExited) { Start-Sleep -Milliseconds 100 }
  exit $process.ExitCode
}

$Style = Get-ConsoleStyle
$repo = Get-RepoFolder
$root = Get-InstallRoot $repo
if ($SharedLaunchersOnly) {
  Install-SharedLaunchers $root $repo $Runtime
  return 'Orion shared launchers installed'
}
if ($Remove) {
  if ((Test-InstalledCopy $root) -and -not $ShortcutDirectories) { Invoke-Uninstall $repo $root }
  Remove-OrionShortcuts $root; exit 0
}
if ($ForAllUsers -and -not (Test-Elevated)) {
  Stop-Setup 'Setting Orion up for every user needs an administrator PowerShell (Run as administrator).' @($PerUserAdvice)
}

if (-not $Nested) { Write-Heading 'Setting up Orion to run from this folder' $root }
if ($ForAllUsers) { Assert-AdminOnlyFolders @($root) }
Clear-CopiedFileMark $root
# The runtime of the copy this script belongs to: the active release when
# the website's install.ps1 runs it.
$setupRuntime = Get-DesktopRuntime $repo
if (-not $Nested -or -not $Runtime) { Write-Done 'Desktop runtime' $setupRuntime.Detail }
# Its folder is checked before it runs as an administrator (#982), and the
# launcher's again below.
if ($ForAllUsers) { Assert-AdminOnlyFolders @(Split-Path -Parent $setupRuntime.Path) }
$dependencies = Test-Dependencies $root

$launcher = $setupRuntime.Path
$runtimeReady = $true
if (-not $SkipRuntimeCheck) {
  $check = Test-DesktopRuntime $root $setupRuntime.Path
  $runtimeReady = $check.Ok
  if ($check.Executable) { $launcher = $check.Executable }
}
if ($ForAllUsers) { Assert-AdminOnlyFolders @((Split-Path -Parent $setupRuntime.Path), (Split-Path -Parent $launcher) | Select-Object -Unique) }

$mainJs = Join-Path $root 'src\main.js'
$iconPath = Join-Path $root 'src\desktop\icons\orion.ico'
if (-not $SkipShortcuts) {
  foreach ($folder in Get-ShortcutFolders) { Write-Done 'Shortcut' (New-OrionShortcut $folder $launcher $mainJs $iconPath) }
  Set-OrionSignIn $root $launcher $repo $ForAllUsers
}
$commands = @{}
if (-not $ShortcutDirectories -or (Get-OrionSetting 'BIN_DIR')) {
  foreach ($name in $TerminalCommandNames) {
    $made = New-TerminalCommand $name $launcher $mainJs
    if ($made) { $commands[$name] = $made; Write-Done "$name command" $made }
  }
}
# Prefer the new name when more than one command was created.
$command = @($TerminalCommandNames | Where-Object { $commands.ContainsKey($_) }) | Select-Object -First 1

if (-not $runtimeReady) {
  if (-not $Nested) {
    Write-Closing 'Yellow' 'The desktop runtime could not start on this computer (the reason is above).' @(
      'The shortcuts are in place and will work once that is resolved.')
  }
  exit 2
}
if (-not $dependencies) {
  if (-not $Nested) { Write-Closing 'Yellow' 'The shortcuts are in place, but Orion will not start until its dependencies are installed.' @('Run "npm ci" in the Orion folder (needs Node.js and npm).') }
  exit 0
}
if (-not $Nested) {
  Write-Closing 'Green' 'Orion is ready.' @(
    'Open it with the Orion shortcut on the Desktop or in the Start Menu.',
    "The shortcut runs: $launcher `"$mainJs`" desktop",
    $(if ($command) { "The terminal interface (a maintenance tool): $command" } else { "The terminal interface: set ELECTRON_RUN_AS_NODE=1, then run $launcher `"$mainJs`"" }),
    'Remove it later with: pwsh -ExecutionPolicy Bypass -File scripts\install-orion.ps1 -Remove',
    '(powershell in place of pwsh where PowerShell 7 is not installed)')
}
# Every way out names its exit code, so scripts\install-edith.ps1 can pass it on.
exit 0
