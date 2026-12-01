<#
.SYNOPSIS
Sets Wingman up on this Windows computer to run from this folder with Node.js.

.DESCRIPTION
Nothing is compiled and no .exe is produced: the shortcuts run
node src\main.js desktop from this folder. The script
  1. removes the "downloaded from another computer" mark from the copied
     files, so PowerShell and Windows treat them like local files;
  2. installs JavaScript dependencies (npm ci) when node_modules is missing;
  3. downloads the desktop runtime (first run only, unless the vendored bundle
     brought it), verifies it, unpacks it and test-starts it, so a
     security policy that blocks it is reported now, with the reason;
  4. creates Wingman shortcuts on the Desktop and in the Start Menu.

Run it from PowerShell:
  powershell -ExecutionPolicy Bypass -File scripts\install-edith.ps1
or double-click scripts\install-edith.cmd.

Each finished step prints one line. In a console window the running step is
a line that redraws (what it is doing, download progress, seconds so far);
redirected output gets the finished steps only.

.PARAMETER AllUsers
Run as administrator. Unpacks the desktop runtime under
"Program Files\EDITH\electron" (where organizations that only allow programs
from Program Files can run it) and creates shortcuts for every user.

.PARAMETER Remove
Deletes the shortcuts this script created. In an installed copy (one the
website installed: it has release.json and no .git), runs
node src\main.js uninstall instead: it lists and asks, then also removes the
desktop runtime it unpacked and the install folder. Your data is kept.

.PARAMETER Data
With -Remove in an installed copy: also deletes your data (~\.edith).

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
  [switch]$Data,
  [switch]$NoDeps,
  [switch]$SkipRuntimeCheck,
  [string]$Node,
  [string]$ShortcutDirectories
)

$ErrorActionPreference = 'Stop'
# EDITH.lnk and EDITH.cmd: what versions before the rename to Wingman created.
$ShortcutNames = @('Wingman.lnk', 'Wingman.cmd', 'EDITH.lnk', 'EDITH.cmd')
# The website's install.ps1 sets this: it prints the heading and the closing
# lines itself and has already shown Node.js, so this script adds only steps.
$Nested = [bool]$env:EDITH_SETUP_NESTED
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
  Write-Host '  W I N G M A N' -ForegroundColor White
  Write-Host "  $($Style.Rule * 13)" -ForegroundColor DarkGray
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

# Runs Node.js with its output captured, redrawing the step's line while it
# works. Returns ExitCode and what it wrote (Output, Errors). -Follow shows the
# last line Node wrote to stderr as the step's status, without the words in
# -Omit; a percentage in that line becomes a progress bar.
function Invoke-Node([string]$Label, [string]$Waiting, [string]$NodePath, [string[]]$Arguments, [string]$Directory, [switch]$Follow, [string]$Omit) {
  $log = Join-Path $env:TEMP "edith-setup-$PID"
  $quoted = ($Arguments | ForEach-Object { "`"$_`"" }) -join ' '
  $process = Start-Process -FilePath $NodePath -ArgumentList $quoted -WorkingDirectory $Directory -NoNewWindow -PassThru `
    -RedirectStandardOutput "$log.out" -RedirectStandardError "$log.err"
  # Reading the handle now keeps the exit code readable after the process ends.
  $null = $process.Handle
  $started = Get-Date
  while (-not $process.HasExited) {
    $status = $Waiting; $percent = -1
    $last = if ($Follow -and $Style.Live) { Get-Content -LiteralPath "$log.err" -Tail 1 -ErrorAction SilentlyContinue }
    if ($last) {
      $status = "$last" -replace '^(EDITH|Wingman): ', '' -replace '\.+$', ''
      if ($Omit) { $status = $status.Replace($Omit, '') }
      if ($status -match '(\d+)%') { $percent = [int]$Matches[1] }
    }
    Write-RunningLine $Label "$status  $([int]((Get-Date) - $started).TotalSeconds)s" $percent
    Start-Sleep -Milliseconds 100
  }
  Clear-RunningLine
  $result = @{
    ExitCode = $process.ExitCode
    Output = @(Get-Content -LiteralPath "$log.out" -ErrorAction SilentlyContinue)
    Errors = @(Get-Content -LiteralPath "$log.err" -ErrorAction SilentlyContinue)
  }
  Remove-Item -LiteralPath "$log.out", "$log.err" -Force -ErrorAction SilentlyContinue
  return $result
}

# --- Setup --------------------------------------------------------------------

function Get-RepoFolder {
  $repo = Split-Path -Parent $PSScriptRoot
  if (-not (Test-Path -LiteralPath (Join-Path $repo 'src\main.js'))) {
    Stop-Setup "Run this script from inside the Wingman folder ($repo has no src\main.js)."
  }
  return $repo
}

# whoami works in every PowerShell language mode; S-1-16-12288 is the
# High Mandatory Level an elevated (administrator) process runs at.
function Test-Elevated {
  return [bool]((whoami /groups) -match 'S-1-16-12288')
}

# -AllUsers: every user's shortcut runs node.exe and this folder's code as
# whoever opens it, so nobody but administrators may be able to change them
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
$SidNames = @{ BU = 'Users'; AU = 'Authenticated Users'; WD = 'Everyone'; IU = 'INTERACTIVE'; DU = 'Domain Users'; BG = 'Guests' }

function Get-CurrentUserSid {
  $line = "$(whoami /user /fo csv /nh)"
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
    catch { Stop-Setup "-AllUsers could not read who may change $folder." @("$($_.Exception.Message)") }
    if ($others.Count) {
      Stop-Setup "-AllUsers needs a folder only administrators can change, but $folder can be changed by $($others -join ', ')." @(
        "Every user's shortcut would run what is there. Put Wingman (and Node.js) in a folder only administrators can change,",
        "such as one under $env:ProgramFiles, and run -AllUsers from there.")
    }
  }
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
  if ($major -lt 22 -or ($major -eq 22 -and $minor -lt 13)) { Stop-Setup "Wingman needs Node.js 22.13 or newer; found $version." }
  return "$version".Trim()
}

# Files copied from another computer (a zip from a share, OneDrive or email)
# carry a mark that makes PowerShell refuse Wingman's own .ps1 helpers under
# the RemoteSigned policy. These are files you chose to install. Run by the
# website's install.ps1 (nested), the files were written by install.mjs and
# carry no mark. node_modules, versions and .git are never walked: the mark
# matters only for Wingman's own scripts, and a release's node_modules can be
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

function Install-Dependencies([string]$Repo, [string]$NodePath) {
  if (Test-Path -LiteralPath (Join-Path $Repo 'node_modules')) { return }
  if ($NoDeps) { Write-Caution 'Dependencies' 'node_modules is missing and -NoDeps was given; Wingman will not start until they are installed'; return }
  $npm = Join-Path (Split-Path -Parent $NodePath) 'node_modules\npm\bin\npm-cli.js'
  if (-not (Test-Path -LiteralPath $npm)) { Stop-Setup 'npm was not found next to node. Run "npm ci" in the Wingman folder, then rerun this script.' }
  $result = Invoke-Node 'Dependencies' 'installing with npm ci --omit=dev (this can take a few minutes)' $NodePath @($npm, 'ci', '--omit=dev', '--no-audit', '--no-fund') $Repo
  if ($result.ExitCode -ne 0) {
    # npm's own last lines say why (no registry access, a proxy, a full disk).
    Stop-Setup 'npm ci failed. This computer needs access to the npm registry (or your proxy/mirror), or copy a node_modules folder from a computer where npm ci succeeded for the same Wingman version.' `
      (@($result.Output) + @($result.Errors) | Select-Object -Last 12)
  }
  Write-Done 'Dependencies' 'installed with npm ci'
}

# Downloads (first run), verifies, unpacks and test-starts the runtime.
# Returns $true when it starts; otherwise prints the reason and returns $false.
# Through the launcher's check mode: in an updated install it checks the
# runtime the active release pins, not the one this folder's copy pins.
function Test-DesktopRuntime([string]$Repo, [string]$NodePath) {
  $arguments = @((Join-Path $Repo 'src\main.js'), 'check', '--every-percent')
  if ($AllUsers) { $arguments += @('--runtime-dir', (Join-Path $env:ProgramFiles 'EDITH\electron')) }
  $result = Invoke-Node 'Desktop runtime' 'checking (the first run downloads and unpacks about 160 MB)' $NodePath $arguments $Repo -Follow -Omit ' the desktop runtime'
  if ($result.ExitCode -eq 0) {
    $started = if ("$($result.Output)" -match 'Desktop runtime v?(\S+) starts') { "Electron $($Matches[1]) starts" } else { 'starts' }
    Write-Done 'Desktop runtime' $started
    return $true
  }
  Write-Failed 'Desktop runtime' 'could not start'
  # What is left once the progress lines are gone is the reason Windows gave.
  Write-Reason ($result.Errors | Where-Object { $_ -notmatch '^(EDITH|Wingman): (downloading|unpacking|starting) the desktop runtime' } | ForEach-Object { $_ -replace '^(EDITH|Wingman): ', '' })
  return $false
}

# A .lnk needs the WScript.Shell COM object, which Constrained Language Mode
# refuses; a minimized .cmd launcher is the fallback.
# --detach: the Node console (minimized) closes once the desktop has started;
# a failure to start is shown in a text file that opens for the user.
function New-EdithShortcut([string]$Folder, [string]$NodePath, [string]$MainJs, [string]$IconPath) {
  New-Item -ItemType Directory -Force -Path $Folder | Out-Null
  # Replaces a shortcut from before the rename to Wingman, as setup always
  # replaced its own shortcut, instead of leaving two.
  foreach ($old in @('EDITH.lnk', 'EDITH.cmd')) { Remove-Item -LiteralPath (Join-Path $Folder $old) -Force -ErrorAction SilentlyContinue }
  $workingDirectory = if ($AllUsers) { '%USERPROFILE%' } else { $HOME }
  try {
    $shell = New-Object -ComObject WScript.Shell
    $link = $shell.CreateShortcut((Join-Path $Folder 'Wingman.lnk'))
    $link.TargetPath = $NodePath
    $link.Arguments = "`"$MainJs`" desktop --detach"
    $link.WorkingDirectory = $workingDirectory
    # Minimized: the Node console shows only while the desktop starts.
    $link.WindowStyle = 7
    # Wingman's own icon, not node.exe's.
    $link.IconLocation = "$IconPath,0"
    $link.Description = 'Wingman desktop (runs from source with Node.js)'
    $link.Save()
    return (Join-Path $Folder 'Wingman.lnk')
  } catch {
    $path = Join-Path $Folder 'Wingman.cmd'
    $lines = @('@echo off', 'cd /d "%USERPROFILE%"', "start `"Wingman`" /min `"$NodePath`" `"$MainJs`" desktop --detach")
    Set-Content -LiteralPath $path -Value $lines -Encoding ASCII
    return $path
  }
}

function Remove-EdithShortcuts {
  $removed = 0
  foreach ($folder in Get-ShortcutFolders) {
    foreach ($name in $ShortcutNames) {
      $path = Join-Path $folder $name
      if (Test-Path -LiteralPath $path) { Remove-Item -LiteralPath $path -Force; Write-Done 'Removed' $path; $removed++ }
    }
  }
  if (-not $removed) { Write-Host '  No Wingman shortcuts were found.' -ForegroundColor DarkGray }
}

# A copy the website installed; a git checkout only ever loses its shortcuts.
function Test-InstalledCopy([string]$Repo) {
  return (Test-Path -LiteralPath (Join-Path $Repo 'release.json')) -and -not (Test-Path -LiteralPath (Join-Path $Repo '.git'))
}

# node src\main.js uninstall, in this console so it can ask. It runs from the
# home folder: Windows cannot delete a folder a console is still in.
function Invoke-Uninstall([string]$Repo) {
  $nodePath = (Resolve-Path -LiteralPath (Find-Node)).Path
  $arguments = @((Join-Path $Repo 'src\main.js'), 'uninstall')
  if ($Data) { $arguments += '--data' }
  Set-Location -LiteralPath $HOME
  & $nodePath @arguments
  exit $LASTEXITCODE
}

$Style = Get-ConsoleStyle
$repo = Get-RepoFolder
if ($AllUsers -and -not (Test-Elevated)) { Stop-Setup '-AllUsers needs an administrator PowerShell (Run as administrator).' }
if ($Remove) {
  if ((Test-InstalledCopy $repo) -and -not $ShortcutDirectories) { Invoke-Uninstall $repo }
  Remove-EdithShortcuts; exit 0
}

if (-not $Nested) { Write-Heading 'Setting up Wingman to run from this folder with Node.js' $repo }
$nodePath = (Resolve-Path -LiteralPath (Find-Node)).Path
$nodeVersion = Assert-NodeVersion $nodePath
if (-not $Nested) { Write-Done "Node.js $nodeVersion" $nodePath }
if ($AllUsers) { Assert-AdminOnlyFolders @($repo, (Split-Path -Parent $nodePath)) }
Clear-CopiedFileMark $repo
Install-Dependencies $repo $nodePath

$runtimeReady = $true
if (-not $SkipRuntimeCheck) { $runtimeReady = Test-DesktopRuntime $repo $nodePath }

$mainJs = Join-Path $repo 'src\main.js'
$iconPath = Join-Path $repo 'src\desktop\icons\edith.ico'
foreach ($folder in Get-ShortcutFolders) { Write-Done 'Shortcut' (New-EdithShortcut $folder $nodePath $mainJs $iconPath) }

if (-not $runtimeReady) {
  if (-not $Nested) {
    Write-Closing 'Yellow' 'The desktop runtime could not start on this computer (the reason is above).' @(
      'The shortcuts are in place and will work once that is resolved.',
      'The terminal interface works now: npm start')
  }
  exit 2
}
if (-not (Test-Path -LiteralPath (Join-Path $repo 'node_modules'))) {
  if (-not $Nested) { Write-Closing 'Yellow' 'The shortcuts are in place, but Wingman will not start until its dependencies are installed.' @('Run "npm ci" in the Wingman folder.') }
  exit 0
}
if (-not $Nested) {
  Write-Closing 'Green' 'Wingman is ready.' @(
    'Open it with the Wingman shortcut on the Desktop or in the Start Menu.',
    "The shortcut runs: $nodePath `"$mainJs`" desktop --detach",
    'Remove it later with: powershell -ExecutionPolicy Bypass -File scripts\install-edith.ps1 -Remove')
}
