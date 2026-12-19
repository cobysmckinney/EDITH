# Install Orion for Windows. The managed runtime, machine install and
# deployment identifiers keep their approved paths.
#   irm https://agent.ascii.computer/install.ps1 | iex
#
# Options, in order of precedence: ORION_, WINGMAN_, EDITH_.
#   $env:ORION_CHANNEL = 'beta'             stable (default) or beta
#   $env:ORION_INSTALL_DIR = 'D:\Apps\Orion'
#   $env:ORION_PER_USER = '1'               no administrator required
#   $env:ORION_PER_USER = '0'               install for every user
#
# New per-user copies live in %LOCALAPPDATA%\Programs\Orion. A copy already
# installed for this user is updated in place. The per-user desktop runtime
# stays in %LOCALAPPDATA%\edith-electron.
#
# Without ORION_PER_USER it picks: for every user when this account is an
# administrator or runs as one (SYSTEM too, for deployment tools), otherwise
# for you alone. Deploying it in an organization (silent install, detection,
# uninstall): docs/deploying.md in Orion's repository.
#
# What it does (Node.js is not needed, and never installed):
#   1. downloads Orion's desktop runtime (Electron, about 160 MB, with
#      curl.exe, which ships with Windows; PowerShell's web client where that
#      fails) to your temporary folder, unless it is already installed, and
#      uses it only when its size and SHA-256 match the pin below and Windows
#      finds its digital signature valid. It is unpacked under
#      Program Files\Wingman\electron. It contains Node.js, which runs the next
#      step;
#   2. downloads install.mjs from this site and runs it with that runtime: it
#      checks the release's Ed25519 signature and every file's SHA-256 before
#      anything is installed (read it at https://agent.ascii.computer/install.mjs)
#      in Program Files\Wingman\app;
#   3. runs the release's scripts\install-orion.ps1 (install-edith.ps1 before
#      27.1), as you, which test-starts
#      the runtime and creates your Desktop and Start Menu shortcuts and the
#      orion command and its older aliases.
# So all of Orion is in Program Files\Wingman and no program is kept in
# your user folder. Windows asks for an administrator once, and only steps 1
# and 2 run as one. They also record the installed version for deployment
# tools in HKLM\SOFTWARE\Wingman (value Version) and set up shortcuts and
# sign-in for every account on a shared installation.
# Run again where Orion is installed, it brings that copy up to date the way
# Settings, Updates does: the newer release is downloaded beside the installed
# one and starts the next time Orion does.
# Setup leaves your data in place. Updates under Program Files are
# installed from Settings, Updates, which asks for an administrator too.
# Remove Orion (it asks first and keeps your data) with:
#   orion uninstall
# Hosts it downloads from, which a network that filters the web must allow:
# agent.ascii.computer, github.com and release-assets.githubusercontent.com
# (GitHub Releases, where the runtime and releases are kept).

function Install-Orion {
  $ErrorActionPreference = 'Stop'
  $site = 'https://agent.ascii.computer'
  # The desktop runtime: the same pin as src\desktop\electron-runtime.json
  # (test/site.test.js fails when they differ).
  $runtimePin = @{
    Version = '44.4.5'
    Url = 'https://github.com/cobysmckinney/orion/releases/download/runtime-electron-v44.4.5-signed-8ea7670d94e5/electron-v44.4.5-win32-x64.zip'
    Size = 158141617
    Sha256 = '8ea7670d94e57c064a9fca38a83c4c58d4de72003518f8b70fd15d3f7fcc67f5'
  }
  # Read the value and its name with the same precedence. The Env: drive
  # works even where Constrained Language Mode refuses [Environment].
  function Get-Setting([string]$Name, [switch]$Variable) {
    foreach ($prefix in @('ORION_', 'WINGMAN_', 'EDITH_')) {
      $item = Get-Item -LiteralPath "Env:$prefix$Name" -ErrorAction SilentlyContinue
      if ($item -and $item.Value) {
        if ($Variable) { return "$prefix$Name" }
        return $item.Value
      }
    }
    if ($Variable) { return "ORION_$Name" }
    return $null
  }
  $chosenChannel = Get-Setting 'CHANNEL'
  $chosenDirectory = Get-Setting 'INSTALL_DIR'
  $updateUrl = Get-Setting 'UPDATE_URL'
  $channel = if ($chosenChannel) { $chosenChannel } else { 'stable' }
  # This account's groups and integrity level, by SID: whoami from System32
  # works in every language and in Constrained Language Mode. Empty when it
  # cannot tell.
  function Get-TokenGroups {
    $whoami = Join-Path ([Environment]::GetFolderPath('System')) 'whoami.exe'
    try { return "$(& $whoami /groups /fo csv /nh 2>$null)" } catch { return '' }
  }

  # Where Orion goes: 'machine' (for every user, under Program Files) or
  # 'user' (for this user alone). ORION_PER_USER decides when it is set
  # (1: user, 0: machine). Otherwise for every user when this PowerShell
  # runs as an administrator (High or System integrity: an elevated window,
  # SYSTEM from a deployment tool) or Windows can ask for one (the account
  # is in Administrators, which UAC keeps for deny only until it elevates),
  # or when its groups cannot be read; else for this user, who could not
  # approve the prompt. Like Install-RuntimeArchive, it uses nothing else
  # from this file.
  function Select-InstallMode {
    param([string]$PerUser, [string]$Groups)
    if ($PerUser -match '^(1|true|yes)$') { return 'user' }
    if ($PerUser -match '^(0|false|no)$') { return 'machine' }
    if (-not $Groups) { return 'machine' }
    if ($Groups -match '"S-1-16-(12288|16384)"' -or $Groups -match '"S-1-5-32-544"') { return 'machine' }
    return 'user'
  }

  # The copy for every user, $MachineCopy (Program Files\Wingman\app), when
  # this run brings it up to date although Select-InstallMode picked this
  # user alone ($Mode): ORION_PER_USER and ORION_INSTALL_DIR are unset
  # and this user has no copy of their own ($Earlier). A standard user who
  # runs the installer again over a copy IT installed for every user (6.4
  # went there by default) then updates it, Windows asking for an
  # administrator, instead of getting a second copy of their own (#984).
  # Otherwise $null. Like Install-RuntimeArchive, it uses nothing else from
  # this file.
  function Find-MachineCopy {
    param([string]$PerUser, [string]$Mode, [string]$Chosen, [string]$Earlier, [string]$MachineCopy)
    if ($PerUser -or $Mode -ne 'user' -or $Chosen -or $Earlier) { return $null }
    if (Test-Path -LiteralPath (Join-Path $MachineCopy 'src\main.js') -PathType Leaf) { return $MachineCopy }
    return $null
  }

  # Orion and its desktop runtime go in Program Files\Wingman (app and
  # electron), or for this user alone (Select-InstallMode). Program Files is
  # the one Windows names, never %ProgramFiles% (#945).
  $machineFolder = Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'Wingman'
  $tokenGroups = Get-TokenGroups
  $installMode = Select-InstallMode -PerUser "$(Get-Setting 'PER_USER')" -Groups $tokenGroups
  $perUser = $installMode -eq 'user'
  # Chosen here, not by ORION_PER_USER: said under the heading.
  $perUserChosen = $perUser -and -not (Get-Setting 'PER_USER')
  # Running as an administrator now (elevated, or SYSTEM): the shortcuts are every user's.
  $administrator = $tokenGroups -match '"S-1-16-(12288|16384)"'
  # The Node.js settings that make it load code (src\update\admin-temp.js
  # names the same). An administrator's environment is this user's own
  # (HKCU\Environment, which programs running as the user can change), so
  # the runtime run as one starts without them (#982).
  $nodeCodeSettings = @('NODE_OPTIONS', 'NODE_PATH', 'NODE_REPL_EXTERNAL_MODULE', 'NODE_ICU_DATA', 'NODE_COMPILE_CACHE')
  # Prefer an installed copy to creating a second one.
  $userCopy = Join-Path $env:LOCALAPPDATA 'Programs\Orion'
  $earlier = @($userCopy, (Join-Path $env:LOCALAPPDATA 'Programs\Wingman'), (Join-Path $env:LOCALAPPDATA 'Programs\EDITH')) |
    Where-Object { Test-Path -LiteralPath (Join-Path $_ 'src\main.js') -PathType Leaf } | Select-Object -First 1
  # Without one, a copy already installed for every user is brought up to
  # date (Find-MachineCopy), not installed a second time for this user.
  $machineCopy = Find-MachineCopy -PerUser "$(Get-Setting 'PER_USER')" -Mode $installMode -Chosen "$chosenDirectory" -Earlier "$earlier" -MachineCopy (Join-Path $machineFolder 'app')
  if ($machineCopy) { $perUser = $false; $perUserChosen = $false }
  $default = if ($earlier) { $earlier } elseif ($perUser) { $userCopy } else { Join-Path $machineFolder 'app' }
  $directory = if ($chosenDirectory) { $chosenDirectory } else { $default }
  # A trailing backslash would escape the closing quote Windows PowerShell puts
  # around an argument with spaces, joining it with the arguments after it.
  # A drive root (C:\) keeps its backslash.
  if ($directory -notmatch '^[A-Za-z]:[\\/]+$') { $directory = $directory.TrimEnd('\', '/') }
  # A copy already there is brought up to date instead (install.mjs), and
  # keeps the channel it follows unless ORION_CHANNEL names one.
  $existing = Test-Path -LiteralPath (Join-Path $directory 'src\main.js')

  # What the installer prints: a heading, one line per finished step, closing
  # lines. install.mjs and scripts\install-orion.ps1 print their steps in the
  # same shape. Marks are built from code points so this file stays ASCII:
  # irm and curl.exe do not agree on how to read anything else.
  function Get-Marks {
    $redirected = $null
    try { $redirected = [Console]::IsOutputRedirected } catch { }
    if ($Host.Name -ne 'ConsoleHost' -or $redirected) { return @{ Ok = '+'; Fail = 'x'; Rule = '-' } }
    # Windows Terminal and editor terminals draw any symbol; the classic
    # console window has only the ones in its font.
    if ($env:WT_SESSION -or $env:TERM_PROGRAM -or $env:ConEmuTask) { return @{ Ok = [string][char]0x2713; Fail = [string][char]0x2717; Rule = [string][char]0x2500 } }
    return @{ Ok = [string][char]0x221A; Fail = 'x'; Rule = [string][char]0x2500 }
  }
  $marks = Get-Marks
  $live = $false
  try { $live = $Host.Name -eq 'ConsoleHost' -and -not [Console]::IsOutputRedirected } catch { }

  # The step that is running, redrawn in place in a console.
  function Write-Running([string]$Text) {
    if ($live) { Write-Host ("`r  $Text" + (' ' * [Math]::Max(0, 70 - $Text.Length))) -NoNewline -ForegroundColor DarkGray }
  }
  function Clear-Running { if ($live) { Write-Host ("`r" + (' ' * 76) + "`r") -NoNewline } }

  function Write-StepLine([string]$Mark, [string]$Color, [string]$Text, [string]$Detail) {
    Clear-Running
    Write-Host "  $Mark " -ForegroundColor $Color -NoNewline
    Write-Host $Text -NoNewline
    if ($Detail) { Write-Host "  $Detail" -ForegroundColor DarkGray -NoNewline }
    Write-Host ''
  }

  function Write-Heading([string]$Text, [string]$Detail) {
    Write-Host ''
    Write-Host '  O R I O N' -ForegroundColor White
    Write-Host "  $($marks.Rule * 9)" -ForegroundColor DarkGray
    Write-Host "  $Text"
    Write-Host "  $Detail" -ForegroundColor DarkGray
    Write-Host ''
  }

  function Write-Closing([string]$Color, [string]$Headline, [string[]]$Lines = @()) {
    Write-Host ''
    Write-Host "  $Headline" -ForegroundColor $Color
    foreach ($line in $Lines) { Write-Host "  $line" }
    Write-Host ''
  }

  # Thrown to end the install once the reason is printed; the last lines of
  # this file catch it, so PowerShell adds no error of its own.
  $stopped = 'Orion install stopped'
  # Says why (install.mjs has already, when $Text is empty) and that nothing
  # was installed, then ends the install.
  function Stop-Install([string]$Text, [string[]]$Reason = @()) {
    if ($Text) { Write-StepLine $marks.Fail 'Red' $Text }
    foreach ($line in $Reason) { Write-Host "    $line" }
    Write-Closing 'Red' $(if ($existing) { 'Nothing was changed.' } else { 'Nothing was installed.' })
    throw $stopped
  }

  if ($channel -notin @('stable', 'beta')) { Stop-Install "$(Get-Setting 'CHANNEL' -Variable) must be stable or beta, not '$channel'." }
  if (-not [Environment]::Is64BitOperatingSystem) { Stop-Install 'Orion needs 64-bit Windows.' }
  # A 32-bit PowerShell (a deployment agent's, say) sees Program Files (x86)
  # and the 32-bit registry.
  if (-not [Environment]::Is64BitProcess) {
    Stop-Install 'This is 32-bit PowerShell: run the installer in 64-bit PowerShell.' @(
      "From a 32-bit program, start $(Join-Path ([Environment]::GetFolderPath('Windows')) 'Sysnative\WindowsPowerShell\v1.0\powershell.exe').")
  }
  if ($existing) { Write-Heading 'Updating Orion' $directory } else { Write-Heading "Installing the $channel release" $directory }
  if ($perUserChosen -and -not $existing) {
    Write-Host '    For you alone: this account is not an administrator of this computer, so Orion goes in your own folder.' -ForegroundColor DarkGray
  }
  if ($machineCopy) {
    Write-Host '    For every user: Orion is installed under Program Files, so Windows asks for an administrator to update it.' -ForegroundColor DarkGray
    Write-Host "    For a copy of your own instead, set  `$env:ORION_PER_USER = '1'  and run this again." -ForegroundColor DarkGray
  }
  # Windows PowerShell 5.1 may default to older TLS versions.
  try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch { }

  # --- The desktop runtime -----------------------------------------------------
  # Unpacked where Orion looks for it (src\desktop\launch.js), in the same
  # layout: <folder>\win32-x64-v<version>-<first 12 of its SHA-256>, with the
  # SHA-256 electron.exe had when it was unpacked beside it. Under Program
  # Files, which Orion looks in first; ORION_PER_USER: for this user.
  $archiveName = $runtimePin.Url.Substring($runtimePin.Url.LastIndexOf('/') + 1)
  $runtimeName = "win32-x64-v$($runtimePin.Version)-$($runtimePin.Sha256.Substring(0, 12))"
  $machineRuntimes = Join-Path $machineFolder 'electron'
  $userRuntimes = Join-Path $env:LOCALAPPDATA 'edith-electron'
  $runtimes = if ($perUser) { $userRuntimes } else { $machineRuntimes }

  # electron.exe unpacked earlier (under Program Files, or with
  # ORION_PER_USER for this user too) that still has the SHA-256 recorded
  # then, or $null.
  function Find-PreparedRuntime {
    foreach ($directory in @($machineRuntimes, $runtimes | Select-Object -Unique)) {
      $folder = Join-Path $directory $runtimeName
      $exe = Join-Path $folder 'electron.exe'
      if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) { continue }
      try {
        $version = "$(Get-Content -LiteralPath (Join-Path $folder 'version') -TotalCount 1 -ErrorAction Stop)".Trim() -replace '^v', ''
        $recorded = "$(Get-Content -LiteralPath (Join-Path $folder 'electron.exe.sha256') -TotalCount 1 -ErrorAction Stop)".Trim()
      } catch { continue }
      if ($version -ne $runtimePin.Version -or $recorded -notmatch '^[a-f0-9]{64}$') { continue }
      Write-Running 'Desktop runtime: checking the unpacked runtime'
      if ((Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash.ToLower() -eq $recorded) { return $exe }
    }
    return $null
  }

  # Downloads the runtime archive to $Path: curl.exe from System32 (the share
  # received is redrawn), PowerShell's web client where that fails. Returns
  # nothing, or why it could not.
  function Save-RuntimeArchive([string]$Url, [string]$Path) {
    $failures = @()
    $curl = Join-Path ([Environment]::GetFolderPath('System')) 'curl.exe'
    if (Test-Path -LiteralPath $curl) {
      $protocols = if ($Url -like 'https:*') { '=https' } else { '=https,http' }
      $arguments = @('--silent', '--show-error', '--fail', '--location', '--max-redirs', '5', '--proto', $protocols, '--proto-redir', $protocols,
        '--connect-timeout', '30', '--retry', '2', '--ssl-revoke-best-effort', '--output', "`"$Path`"", "`"$Url`"")
      $process = Start-Process -FilePath $curl -ArgumentList ($arguments -join ' ') -NoNewWindow -PassThru -RedirectStandardError "$Path.log"
      $null = $process.Handle
      while (-not $process.HasExited) {
        $received = 0
        try { $received = (Get-Item -LiteralPath $Path -ErrorAction Stop).Length } catch { }
        Write-Running "Desktop runtime: downloading $([int]($received / 1000000)) of $([int]($runtimePin.Size / 1000000)) MB"
        Start-Sleep -Milliseconds 250
      }
      $said = "$(Get-Content -LiteralPath "$Path.log" -TotalCount 1 -ErrorAction SilentlyContinue)".Trim()
      Remove-Item -LiteralPath "$Path.log" -Force -ErrorAction SilentlyContinue
      if ($process.ExitCode -eq 0) { return }
      $failures += "curl.exe: $(if ($said) { $said } else { "exit code $($process.ExitCode)" })"
    } else { $failures += 'curl.exe: it is not in System32' }
    Write-Running 'Desktop runtime: downloading with PowerShell'
    $progress = $ProgressPreference
    try { $ProgressPreference = 'SilentlyContinue'; Invoke-WebRequest -UseBasicParsing -Uri $Url -OutFile $Path; return }
    catch {
      # Never the error's details: they are the whole page the network sent.
      $response = $_.Exception.Response
      $failures += "PowerShell: $(if ($response) { "HTTP $([int]$response.StatusCode)" } else { 'could not connect' })"
    } finally { $ProgressPreference = $progress }
    return ($failures -join '; ')
  }

  # Who signed the runtime, once Windows finds its digital signature valid;
  # otherwise the install stops.
  function Get-RuntimeSigner([string]$Exe) {
    $status = ''; $signer = ''
    try { $signature = Get-AuthenticodeSignature -LiteralPath $Exe; $status = "$($signature.Status)"; $signer = "$($signature.SignerCertificate.Subject)" }
    catch { $status = "$($_.Exception.Message)" }
    if ($status -ne 'Valid') { Stop-Install "The desktop runtime's digital signature is not valid ($status), so it was not used." @($Exe) }
    if ($signer -match 'CN=("[^"]+"|[^,]+)') { return $Matches[1].Trim('"') }
    return 'its publisher'
  }

  # Puts the runtime in the archive at $Directory\$Name. Returns nothing, or
  # why it could not. It uses nothing else from this file but
  # Remove-TreeNoFollow: where $Directory needs an administrator, these
  # functions' text is what the elevated PowerShell runs
  # (Install-RuntimeElevated). The archive is copied into
  # $Directory first and checked there, so what is unpacked is what was
  # checked, where only those who may change $Directory can change it.
  function Install-RuntimeArchive {
    param([string]$Archive, [string]$Directory, [string]$Name, [string]$Version, [long]$Size, [string]$Sha256)
    $ErrorActionPreference = 'Stop'
    $staging = $null
    try {
      New-Item -ItemType Directory -Force -Path $Directory | Out-Null
      $staging = Join-Path $Directory ".extract-$(Get-Random)"
      New-Item -ItemType Directory -Path $staging | Out-Null
      $copy = Join-Path $staging 'runtime.zip'
      Copy-Item -LiteralPath $Archive -Destination $copy
      if ((Get-Item -LiteralPath $copy).Length -ne $Size -or (Get-FileHash -LiteralPath $copy -Algorithm SHA256).Hash.ToLower() -ne $Sha256) {
        return 'The desktop runtime archive does not match its pinned size and SHA-256, so it was not used.'
      }
      $contents = Join-Path $staging 'contents'
      New-Item -ItemType Directory -Path $contents | Out-Null
      $tar = Join-Path ([Environment]::GetFolderPath('System')) 'tar.exe'
      $unpacked = $false
      if (Test-Path -LiteralPath $tar) { & $tar -xf $copy -C $contents | Out-Null; $unpacked = $LASTEXITCODE -eq 0 }
      if (-not $unpacked) {
        Remove-TreeNoFollow $contents
        Expand-Archive -LiteralPath $copy -DestinationPath $contents -Force
      }
      $exe = Join-Path $contents 'electron.exe'
      $found = ''
      try { $found = "$(Get-Content -LiteralPath (Join-Path $contents 'version') -TotalCount 1)".Trim() -replace '^v', '' } catch { }
      if (-not (Test-Path -LiteralPath $exe -PathType Leaf) -or $found -ne $Version) { return 'The desktop runtime archive did not contain the expected program and version.' }
      # Before it is put in place, so a runtime Windows would not trust is never left for the next run.
      $status = ''
      try { $status = "$((Get-AuthenticodeSignature -LiteralPath $exe).Status)" } catch { $status = "$($_.Exception.Message)" }
      if ($status -ne 'Valid') { return "The desktop runtime's digital signature is not valid ($status), so it was not used." }
      $hash = (Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash.ToLower()
      Set-Content -LiteralPath (Join-Path $contents 'electron.exe.sha256') -Value $hash -Encoding ASCII
      $folder = Join-Path $Directory $Name
      if (Test-Path -LiteralPath $folder) {
        Remove-TreeNoFollow $folder
        if (Test-Path -LiteralPath $folder) { return "Could not replace $folder. A running Orion may be using it: close every Orion window and run this again." }
      }
      Move-Item -LiteralPath $contents -Destination $folder
      # What Orion records once it has hashed electron.exe (src\desktop\launch.js,
      # executableStamp: the hash, the size and the modification time in
      # nanoseconds), so a start does not hash it again. Orion cannot record
      # it under Program Files itself, and would hash at every start.
      $placed = Get-Item -LiteralPath (Join-Path $folder 'electron.exe')
      $modified = ($placed.LastWriteTimeUtc.ToFileTimeUtc() - 116444736000000000) * 100
      Set-Content -LiteralPath (Join-Path $folder 'electron.exe.verified') -Value "$hash $($placed.Length) $modified" -Encoding ASCII
    } catch { return "Could not put the desktop runtime in ${Directory}: $($_.Exception.Message)" }
    finally { if ($staging) { Remove-TreeNoFollow $staging } }
  }

  # versions\running in an install folder outside Program Files, where every
  # Orion records the release it runs (src\update\running-folder.js does
  # the same for updates): every user may add files to it and change the ones
  # they added, and nothing more. Under Program Files Lock-RunningFolder
  # applies instead (#953). Whoever may add files to an empty folder
  # may turn it into a junction to any other, where an update run as an
  # administrator would then read and remove files (#924). So the folder
  # always holds a file of the administrator's that users cannot remove, and
  # a junction found there is undone first: the folder stays, empty, and
  # what it pointed to is never touched. icacls changes the folder itself
  # (/L). Like Install-RuntimeArchive, it uses nothing else from this file.
  function Protect-RunningFolder {
    param([string]$Folder)
    $system = [Environment]::GetFolderPath('System')
    $item = Get-Item -LiteralPath $Folder -Force -ErrorAction SilentlyContinue
    if ($item -and "$($item.Attributes)" -match 'ReparsePoint') {
      & (Join-Path $system 'fsutil.exe') reparsepoint delete $Folder | Out-Null
      $item = Get-Item -LiteralPath $Folder -Force -ErrorAction SilentlyContinue
    }
    if (-not $item) { $item = New-Item -ItemType Directory -Force -Path $Folder }
    if (-not $item.PSIsContainer -or "$($item.Attributes)" -match 'ReparsePoint') { return }
    # A new file under a name nobody can guess, then every other one removed
    # (one a user made while every user could change the folder, too). By
    # name: Windows PowerShell gives the long form of a short (8.3) path.
    $keeper = '.keep-' + [guid]::NewGuid()
    Set-Content -LiteralPath (Join-Path $Folder $keeper) -Encoding ASCII -Value 'Orion keeps this file here so that this folder is never empty: Windows lets whoever may add files to an empty folder turn it into a link to another folder.'
    Get-ChildItem -LiteralPath $Folder -Force -Filter '.keep-*' | Where-Object { -not $_.PSIsContainer -and $_.Name -ne $keeper } |
      ForEach-Object { Remove-Item -LiteralPath $_.FullName -Force -ErrorAction SilentlyContinue }
    & (Join-Path $system 'icacls.exe') $Folder /remove:g '*S-1-5-32-545' /grant '*S-1-5-32-545:(RX,WD)' '*S-1-3-0:(OI)(IO)M' /L /Q | Out-Null
  }

  # Whether $Directory is in Program Files or Program Files (x86), as Windows
  # names them: AppLocker's default rules let anything there run, so no user
  # may write anywhere in it (#953). Like Install-RuntimeArchive, it uses
  # nothing else from this file.
  function Test-UnderProgramFiles {
    param([string]$Directory)
    $inner = "$Directory".TrimEnd('\').ToLower() + '\'
    foreach ($name in @('ProgramFiles', 'ProgramFilesX86')) {
      $folder = "$([Environment]::GetFolderPath($name))".TrimEnd('\')
      if ($folder -and $inner.StartsWith($folder.ToLower() + '\')) { return $true }
    }
    return $false
  }

  # Removes $Path and what is in it, never following a link or junction: a
  # link or junction is removed itself (what it points to is left alone), a
  # folder emptied one entry at a time and then removed. Windows
  # PowerShell's Remove-Item -Recurse would go through a junction. What
  # cannot be removed is left, silently. src\update\remove-tree-powershell.js
  # has the same lines (a test checks). Like Install-RuntimeArchive, it uses
  # nothing else from this file.
  function Remove-TreeNoFollow {
    param([string]$Path)
    $item = Get-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue
    if (-not $item) { return }
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { try { if ($item.PSIsContainer) { [IO.Directory]::Delete($item.FullName, $false) } else { [IO.File]::Delete($item.FullName) } } catch { }; return }
    if ($item.PSIsContainer) { Get-ChildItem -LiteralPath $item.FullName -Force -ErrorAction SilentlyContinue | ForEach-Object { Remove-TreeNoFollow $_.FullName }; try { [IO.Directory]::Delete($item.FullName, $false) } catch { }; return }
    Remove-Item -LiteralPath $item.FullName -Force -ErrorAction SilentlyContinue
  }

  # versions\running in an install folder under Program Files (#953): no
  # user may write there, so the records go to ProgramData\Wingman\running
  # and versions\running is a file of the administrator's (the running
  # pointer, src\update\running-folder.js), which 6.4 cannot make a folder
  # of. The installed release's `update-task on` moves a copy in Program
  # Files\Orion over first, records and all; this makes sure no folder is
  # left for any copy: a link or junction is removed (never what it points
  # to), a folder of records removed, and a pointer that names no folder put
  # in its place (a later update names the folder). A folder of records is
  # renamed aside, not walked here: users could change it, so a walk could
  # meet a junction swapped in mid-way (#974). The release's own update
  # (src\update\running-folder.js) gives it to Administrators, limits it to
  # them, and only then removes it. -LinksOnly: only the link, before the
  # release's installer reads the records. Like Install-RuntimeArchive, it
  # uses nothing else from this file but Remove-TreeNoFollow.
  function Lock-RunningFolder {
    param([string]$Folder, [switch]$LinksOnly)
    $item = Get-Item -LiteralPath $Folder -Force -ErrorAction SilentlyContinue
    if ($item -and "$($item.Attributes)" -match 'ReparsePoint') {
      Remove-TreeNoFollow $Folder
      $item = Get-Item -LiteralPath $Folder -Force -ErrorAction SilentlyContinue
    }
    if ($LinksOnly -or ($item -and -not $item.PSIsContainer)) { return }
    if ($item) {
      $aside = Join-Path (Split-Path -Parent $Folder) ('.running-old-' + [guid]::NewGuid())
      Rename-Item -LiteralPath $Folder -NewName (Split-Path -Leaf $aside) -ErrorAction Stop
    }
    Set-Content -LiteralPath $Folder -Encoding ASCII -Value '{"format":1,"folder":null,"id":null}'
  }

  # The detection value deployment tools check (Intune, Configuration
  # Manager; docs\deploying.md): HKLM\SOFTWARE\Wingman, value Version, the
  # release the copy in $Root runs (versions\active.json, as Get-ActiveCopy
  # reads it). Only for a copy under Program Files, installed for every
  # user. src\update\detection.js has the same text for updates and
  # uninstalls (a test checks). Like Install-RuntimeArchive, it uses nothing
  # else from this file. Returns the version written, or nothing.
  function Set-DetectionVersion {
    param([string]$Root)
    $programFiles = [Environment]::GetFolderPath('ProgramFiles').TrimEnd('\') + '\'
    if (-not "$Root".ToLower().StartsWith($programFiles.ToLower())) { return }
    $release = $Root
    try {
      $active = Get-Content -LiteralPath (Join-Path $Root 'versions\active.json') -Raw -ErrorAction Stop | ConvertFrom-Json
      $commit = if ("$($active.channel)" -eq 'beta' -and $active.beta) { $active.beta } else { $active.stable }
      if ("$commit" -match '^[0-9a-f]{7,40}$' -and (Test-Path -LiteralPath (Join-Path $Root "versions\$commit\.complete"))) { $release = Join-Path $Root "versions\$commit" }
    } catch { }
    $version = ''
    try { $version = "$((Get-Content -LiteralPath (Join-Path $release 'release.json') -Raw -ErrorAction Stop | ConvertFrom-Json).version)" } catch { return }
    if ($version -notmatch '^\d+\.\d+\.\d+([-+][0-9A-Za-z.-]{1,40})?$') { return }
    $key = 'HKLM:\SOFTWARE\Wingman'
    if (-not (Test-Path -LiteralPath $key)) { $null = New-Item -Path $key -Force }
    $null = New-ItemProperty -LiteralPath $key -Name 'Version' -Value $version -PropertyType String -Force
    return $version
  }

  # Where an elevated PowerShell writes what it reports (output, exit code,
  # outcome), and where the installer it runs keeps its temporary files: a
  # new folder in Program Files\Wingman, .elevated-<guid>, that
  # administrators can change and every user only read. An administrator's
  # temporary folder is still this user's own, where any program running as
  # this user could swap what is written or unpacked (#923); src\update\
  # elevate.js does the same for updates (#728). Program Files is found
  # through Windows, here and by the elevated PowerShell. Earlier runs'
  # folders are removed (Remove-TreeNoFollow, which the elevated steps
  # define), and New-Item fails if this one is there already.
  # @{ Path (where this PowerShell reads); Lines (the elevated steps that
  # make it, as $elevatedOutput) }.
  function New-ElevatedOutput {
    $name = ".elevated-$([guid]::NewGuid())"
    $grants = "'*S-1-5-32-544:(OI)(CI)F' '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-545:(OI)(CI)RX'"
    return @{
      Path = Join-Path (Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'Wingman') $name
      Lines = @(
        "`$orionFolder = Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'Wingman'",
        "Get-ChildItem -LiteralPath `$orionFolder -Directory -Force -ErrorAction SilentlyContinue | Where-Object { `$_.Name -like '.elevated-*' -and `$_.Name -ne '$name' } | ForEach-Object { Remove-TreeNoFollow `$_.FullName }",
        "`$elevatedOutput = Join-Path `$orionFolder '$name'",
        '$null = New-Item -ItemType Directory -Path $elevatedOutput',
        "& (Join-Path ([Environment]::GetFolderPath('System')) 'icacls.exe') `$elevatedOutput /inheritance:r /grant:r $grants /Q | Out-Null",
        'if ($LASTEXITCODE -ne 0) { throw "Could not limit who may change $elevatedOutput." }')
    }
  }

  # Whether this PowerShell may create folders in $Directory (Program Files:
  # only when it runs as an administrator).
  # A folder it had to make is removed again: install.mjs moves a new copy
  # into place, which Windows refuses over an existing folder.
  function Test-CanChange([string]$Directory) {
    $probe = Join-Path $Directory ".check-$PID-$(Get-Random)"
    $made = -not (Test-Path -LiteralPath $Directory)
    try {
      New-Item -ItemType Directory -Force -Path $Directory -ErrorAction Stop | Out-Null
      New-Item -ItemType Directory -Path $probe -ErrorAction Stop | Out-Null
      Remove-Item -LiteralPath $probe -Force -ErrorAction SilentlyContinue
      return $true
    } catch { return $false }
    finally { if ($made) { Remove-Item -LiteralPath $Directory -Force -ErrorAction SilentlyContinue } }
  }

  # $Text as a PowerShell string in single quotes. The typographic quotes
  # end such a string too; they are named by code point so this file stays ASCII.
  function ConvertTo-Literal([string]$Text) {
    $quotes = "'" + [char]0x2018 + [char]0x2019 + [char]0x201A + [char]0x201B
    return "'" + ($Text -replace "([$quotes])", '$1$1') + "'"
  }

  # The PowerShell this starts, as src\windows-system.js (powerShellHost)
  # finds it: PowerShell 7 where its installer puts it, else Windows
  # PowerShell 5.1 in System32. Some organizations block 5.1, so 7 comes
  # first. Both folders are found through Windows, not the environment, and
  # only an administrator can change them, so either may be run as one; a
  # pwsh on PATH, from the Microsoft Store or in the user's own folders never
  # is. @{ Path; Core }, or $null when neither is there.
  function Get-PowerShellProgram {
    $pwsh = Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'PowerShell\7\pwsh.exe'
    if (Test-Path -LiteralPath $pwsh -PathType Leaf) { return @{ Path = $pwsh; Core = $true } }
    $desktop = Join-Path ([Environment]::GetFolderPath('System')) 'WindowsPowerShell\v1.0\powershell.exe'
    if (Test-Path -LiteralPath $desktop -PathType Leaf) { return @{ Path = $desktop; Core = $false } }
    return $null
  }
  $noPowerShell = @('Neither PowerShell 7 (Program Files\PowerShell\7\pwsh.exe) nor Windows PowerShell (System32) was found.',
    'Install PowerShell 7 (winget install Microsoft.PowerShell, or its MSI from https://aka.ms/powershell-release?tag=stable) and run this again.')

  # Runs $Lines as an administrator. Ask Windows only when needed. They
  # are saved in the temporary folder, which programs running as this user
  # can change, so the elevated PowerShell first copies them into Program
  # Files\Orion (found through Windows, not an environment variable) and runs that
  # copy only if it has the SHA-256 they had here. Waits, redrawing $Doing
  # and showing each new line of $Follow (what the elevated program prints,
  # which no console shows). Returns $false when nobody approved it; ends
  # the install when there is no PowerShell to run or Windows refuses it.
  function Invoke-Elevated([string[]]$Lines, [string]$Work, [string]$Doing, [string]$Follow) {
    $program = Get-PowerShellProgram
    if (-not $program) { Stop-Install 'There is no PowerShell to run as an administrator.' $noPowerShell }
    $steps = Join-Path $Work "elevated-$(Get-Random).ps1"
    # UTF-8 with a byte-order mark, the same from Windows PowerShell and
    # PowerShell 7 (whose Set-Content writes none), so other characters in
    # paths survive. Constrained Language Mode refuses the .NET call; the
    # copy is then read as UTF-8 either way.
    try { [IO.File]::WriteAllText($steps, (($Lines -join "`r`n") + "`r`n"), (New-Object Text.UTF8Encoding $true)) }
    catch { Set-Content -LiteralPath $steps -Encoding UTF8 -Value $Lines }
    $hash = (Get-FileHash -LiteralPath $steps -Algorithm SHA256).Hash
    # No double quotes: this is one argument of the command line.
    $command = '$ErrorActionPreference = ''Stop''; ' +
      '$folder = Join-Path ([Environment]::GetFolderPath(''ProgramFiles'')) ''Wingman''; ' +
      'New-Item -ItemType Directory -Force -Path $folder | Out-Null; ' +
      '$elevatedStepsCopy = Join-Path $folder (''.elevated-'' + [guid]::NewGuid() + ''.ps1''); ' +
      "Copy-Item -LiteralPath $(ConvertTo-Literal $steps) -Destination `$elevatedStepsCopy; " +
      "try { if ((Get-FileHash -LiteralPath `$elevatedStepsCopy -Algorithm SHA256).Hash -ne '$hash') { exit 87 }; Get-Content -LiteralPath `$elevatedStepsCopy -Raw -Encoding UTF8 | Invoke-Expression } " +
      'finally { Remove-Item -LiteralPath $elevatedStepsCopy -Force -ErrorAction SilentlyContinue }'
    Clear-Running
    # SYSTEM has no interactive desktop. An elevated host already has the
    # required token and must not invoke the RunAs shell verb again.
    $elevation = @{}
    if (-not $administrator) { $elevation.Verb = 'RunAs' }
    try { $process = Start-Process -FilePath $program.Path -ArgumentList "-NoProfile -NonInteractive -ExecutionPolicy Bypass -Command `"$command`"" @elevation -WindowStyle Hidden -PassThru }
    catch {
      # ERROR_CANCELLED (1223), or no code: nobody approved the prompt.
      # Another code is Windows refusing the program (a policy that blocks it).
      $e = $_.Exception; while ($e.InnerException) { $e = $e.InnerException }
      if ($e.NativeErrorCode -and $e.NativeErrorCode -ne 1223) {
        Stop-Install 'Windows would not start PowerShell as an administrator.' @("$($e.Message)", "PowerShell: $($program.Path)")
      }
      return $false
    }
    $null = $process.Handle
    $shown = 0
    while ($true) {
      # Windows may not let this PowerShell ask an elevated one whether it has ended.
      $ended = $false
      try { $ended = $process.HasExited } catch { $ended = -not (Get-Process -Id $process.Id -ErrorAction SilentlyContinue) }
      if ($Follow) { $shown = Show-NewLines $Follow $shown $ended }
      if ($ended) { break }
      Write-Running $Doing
      Start-Sleep -Milliseconds 250
    }
    return $true
  }

  # Prints the lines of $Path after the first $Shown that are complete (all
  # of them once $All), and returns how many have been printed.
  function Show-NewLines([string]$Path, [int]$Shown, [bool]$All) {
    $text = ''
    try {
      $stream = [IO.File]::Open($Path, 'Open', 'Read', 'ReadWrite')
      try { $text = (New-Object IO.StreamReader($stream, [Text.Encoding]::UTF8)).ReadToEnd() } finally { $stream.Dispose() }
    } catch { try { $text = Get-Content -LiteralPath $Path -Raw -Encoding UTF8 -ErrorAction Stop } catch { return $Shown } }
    $lines = @("$text" -split "`r?`n")
    # The last piece is a line still being written, unless the program has ended.
    $complete = if ($All) { $lines.Count } else { $lines.Count - 1 }
    for ($index = $Shown; $index -lt $complete; $index++) {
      if ($lines[$index].Trim()) { Clear-Running; Write-Host ($lines[$index] -replace '[^\x20-\x7E]', '?') }
    }
    return [Math]::Max($Shown, $complete)
  }

  # Install-RuntimeArchive as an administrator (Invoke-Elevated), with these
  # values. Returns nothing, or why the runtime was not installed; a refused
  # prompt ends the install. The outcome comes back through the elevated
  # output folder (New-ElevatedOutput).
  function Install-RuntimeElevated([string]$Archive, [string]$Directory) {
    $work = Split-Path -Parent $Archive
    $output = New-ElevatedOutput
    $outcome = Join-Path $output.Path 'install-runtime.txt'
    $call = "Install-RuntimeArchive -Archive $(ConvertTo-Literal $Archive) -Directory $(ConvertTo-Literal $Directory) -Name $(ConvertTo-Literal $runtimeName)" +
      " -Version $(ConvertTo-Literal $runtimePin.Version) -Size $($runtimePin.Size) -Sha256 $(ConvertTo-Literal $runtimePin.Sha256)"
    Write-Host "    Windows asks for an administrator: the desktop runtime goes in $Directory." -ForegroundColor DarkGray
    $lines = @(
      "function Remove-PowerShell7ModulePaths {${function:Remove-PowerShell7ModulePaths}}",
      "function Remove-TreeNoFollow {${function:Remove-TreeNoFollow}}",
      "function Install-RuntimeArchive {${function:Install-RuntimeArchive}}",
      'if ($PSVersionTable.PSVersion.Major -lt 6 -and $env:PSModulePath) { $env:PSModulePath = Remove-PowerShell7ModulePaths $env:PSModulePath }') + $output.Lines + @(
      "`$reason = $call",
      "Set-Content -LiteralPath (Join-Path `$elevatedOutput 'install-runtime.txt') -Encoding UTF8 -Value `$(if (`$reason) { `$reason } else { 'installed' })")
    $approved = Invoke-Elevated $lines $work 'Desktop runtime: unpacking as an administrator'
    if (-not $approved) {
      Stop-Install 'The desktop runtime was not installed: no administrator approved it.' @(
        "It goes in $Directory, so that no program is kept in your user folder.",
        "Without an administrator, set  `$env:ORION_PER_USER = '1'  and run this again: it then goes in $userRuntimes.")
    }
    $said = "$(Get-Content -LiteralPath $outcome -TotalCount 1 -Encoding UTF8 -ErrorAction SilentlyContinue)".Trim() -replace '[^\x20-\x7E]', '?'
    if ($said -eq 'installed') { return }
    if ($said.Length -gt 400) { $said = $said.Substring(0, 400) }
    if ($said) { return $said }
    return "The administrator's PowerShell ended before it had put the desktop runtime in $Directory."
  }

  # Downloads the pinned runtime to the temporary folder, checks it and puts
  # it in $runtimes. Nothing is unpacked unless the archive's size and
  # SHA-256 match the pin. Returns electron.exe.
  function Install-DesktopRuntime {
    $download = Join-Path ([IO.Path]::GetTempPath()) "orion-runtime-$PID-$(Get-Random)"
    New-Item -ItemType Directory -Force -Path $download | Out-Null
    try {
      $archive = Join-Path $download $archiveName
      $reason = Save-RuntimeArchive $runtimePin.Url $archive
      if ($reason) { Stop-Install "Could not download the desktop runtime from $(([uri]$runtimePin.Url).Host)." @($reason, "This network may be filtering the web: ask IT to allow $(([uri]$runtimePin.Url).Host), or try another network.") }
      Write-Running 'Desktop runtime: checking its SHA-256'
      $size = (Get-Item -LiteralPath $archive).Length
      if ($size -ne $runtimePin.Size -or (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash.ToLower() -ne $runtimePin.Sha256) {
        Stop-Install 'The desktop runtime that arrived does not match its pinned size and SHA-256, so it was not used.' @("$size of $($runtimePin.Size) bytes arrived. Try again, or from another network.")
      }
      $exe = Join-Path (Join-Path $runtimes $runtimeName) 'electron.exe'
      if (Test-CanChange $runtimes) {
        Write-Running 'Desktop runtime: unpacking'
        $reason = Install-RuntimeArchive -Archive $archive -Directory $runtimes -Name $runtimeName -Version $runtimePin.Version -Size $runtimePin.Size -Sha256 $runtimePin.Sha256
      } elseif ($installNeedsAdmin) {
        # Installed with Orion, as an administrator, so Windows asks once.
        $pending.Archive = $archive; $pending.Download = $download; $download = $null
        return $exe
      } else { $reason = Install-RuntimeElevated $archive $runtimes }
      if ($reason) { Stop-Install $reason }
      return $exe
    } finally { if ($download) { Remove-TreeNoFollow $download } }
  }

  # The runtime that runs the installer: ORION_ELECTRON_PATH as it is, else
  # the pinned one with a valid signature. { Path, Detail }.
  function Get-DesktopRuntime {
    $given = Get-Setting 'ELECTRON_PATH'
    if ($given) {
      $givenBy = Get-Setting 'ELECTRON_PATH' -Variable
      if (-not (Test-Path -LiteralPath $given -PathType Leaf)) { Stop-Install "$givenBy does not name a file: $given" }
      return @{ Path = (Resolve-Path -LiteralPath $given).Path; Detail = "from $givenBy" }
    }
    $exe = Find-PreparedRuntime
    if (-not $exe) { $exe = Install-DesktopRuntime }
    if ($pending.Archive) { return @{ Path = $exe; Detail = "Electron $($runtimePin.Version)" } }
    return @{ Path = $exe; Detail = "Electron $($runtimePin.Version), signed by $(Get-RuntimeSigner $exe)" }
  }

  # What IT runs to install Orion for every user (docs\deploying.md has the
  # same command; a test checks).
  $itCommand = 'irm https://agent.ascii.computer/install.ps1 | iex'

  # Why Windows refused to start a program, when a policy did: 'folder'
  # (AppLocker or Software Restriction Policies, which often allow programs
  # only from Program Files and Windows: ERROR_ACCESS_DISABLED_BY_POLICY,
  # 1260), 'control' (App Control for Business or Smart App Control, 4551 and
  # 4556), else ''. By the error code, else the message Windows gives in
  # English (src\desktop\launch.js reads them the same way).
  function Get-PolicyBlock {
    param([int]$Code, [string]$Message)
    if ($Code -eq 1260 -or (-not $Code -and $Message -match 'group policy')) { return 'folder' }
    if ($Code -eq 4551 -or $Code -eq 4556 -or (-not $Code -and $Message -match 'application control|smart app control')) { return 'control' }
    return ''
  }

  # The runtime in this user's own folder did not start because of a policy:
  # it is removed (it cannot run there), and the install stops with what to
  # ask IT for.
  function Stop-PolicyBlocked([string]$Block, [string]$Program) {
    $folder = Split-Path -Parent $Program
    if ("$folder".ToLower().StartsWith("$userRuntimes\".ToLower())) { Remove-TreeNoFollow $folder }
    if ($Block -eq 'folder') {
      Stop-Install 'Your organization only allows programs from Program Files.' @('Ask IT to run, in PowerShell as an administrator:', "  $itCommand",
        'It installs Orion under Program Files for every user of this computer.')
    }
    Stop-Install "Your organization's application control does not allow the desktop runtime in your own folder." @(
      'Ask IT to allow it by its publisher (Properties, Digital Signatures), or to run, in PowerShell as an administrator:', "  $itCommand")
  }

  # Runs a script with the runtime as Node.js in this console, and returns its
  # exit code. Throws when Windows will not start it. As an administrator,
  # without the Node.js settings that load code ($nodeCodeSettings).
  function Invoke-AsNode([string]$Program, [string[]]$Arguments) {
    # A trailing backslash would escape the closing quote.
    $quoted = ($Arguments | ForEach-Object { "`"$($_ -replace '(\\+)$', '$1$1')`"" }) -join ' '
    # Start-Process passes this process's environment on; it is put back at once.
    $names = @('ELECTRON_RUN_AS_NODE')
    if ($administrator) { $names += $nodeCodeSettings }
    $previous = @{}
    foreach ($name in $names) {
      $item = Get-Item -LiteralPath "Env:$name" -ErrorAction SilentlyContinue
      $previous[$name] = if ($item) { $item.Value } else { $null }
      Remove-Item -LiteralPath "Env:$name" -ErrorAction SilentlyContinue
    }
    $env:ELECTRON_RUN_AS_NODE = '1'
    try { $process = Start-Process -FilePath $Program -ArgumentList $quoted -NoNewWindow -PassThru }
    finally {
      foreach ($name in $names) {
        if ($null -eq $previous[$name]) { Remove-Item -LiteralPath "Env:$name" -ErrorAction SilentlyContinue } else { Set-Item -LiteralPath "Env:$name" -Value $previous[$name] }
      }
    }
    $null = $process.Handle
    while (-not $process.HasExited) { Start-Sleep -Milliseconds 100 }
    return $process.ExitCode
  }

  # Only an administrator can install into Program Files: install.mjs then
  # runs as one, with the desktop runtime if that is not there yet, and
  # Windows asks once. $pending holds that runtime's checked archive.
  $installNeedsAdmin = -not (Test-CanChange $directory)
  # A deployment tool or administrator can write the machine folder, but
  # still needs the checked copy, protected workspace, running pointer,
  # update task and shortcuts provided by the same machine setup.
  if ($administrator -and -not $perUser -and $directory -ieq (Join-Path $machineFolder 'app')) { $installNeedsAdmin = $true }
  $pending = @{ Archive = $null; Download = $null }
  $script:detected = $null
  $script:sharedLaunchers = $false
  $runtime = Get-DesktopRuntime
  if (-not $pending.Archive) { Write-StepLine $marks.Ok 'Green' 'Desktop runtime' $runtime.Detail }

  # install.mjs starts with this line; a web filter's block page does not.
  $installerMark = '// EDITH installer'
  function Test-Installer([string]$Path) {
    if (-not (Test-Path -LiteralPath $Path)) { return $false }
    $first = Get-Content -LiteralPath $Path -TotalCount 1 -ErrorAction SilentlyContinue
    return [bool]($first -and "$first".StartsWith($installerMark))
  }

  # The title of a web page that arrived in place of a file, e.g. ' "Website Blocked"'.
  function Get-PageTitle([string]$Path) {
    try {
      $text = (Get-Content -LiteralPath $Path -TotalCount 40 -ErrorAction Stop) -join ' '
      if ($text.Length -gt 8000) { $text = $text.Substring(0, 8000) }
      if ($text -match '<title[^>]*>\s*([^<]{1,80}?)\s*</title>') { return " `"$($Matches[1] -replace '[^\x20-\x7E]', '')`"" }
    } catch { }
    return ''
  }

  # The two ways to download: each saves $Url to $Path and returns nothing, or
  # returns why it could not. curl.exe ships with Windows (System32 only, never
  # one from PATH) and uses Windows' TLS and certificate store.
  function Get-WithCurl([string]$Url, [string]$Path) {
    $curl = Join-Path ([Environment]::GetFolderPath('System')) 'curl.exe'
    if (-not (Test-Path -LiteralPath $curl)) { return 'curl.exe is not in System32' }
    $protocols = if ($Url -like 'https:*') { '=https' } else { '=https,http' }
    # Silent: nothing on stderr. The page is saved even when refused, to name it.
    $status = & $curl --silent --location --max-redirs 5 --proto $protocols --proto-redir $protocols `
      --connect-timeout 30 --ssl-revoke-best-effort --header 'Cache-Control: no-cache' `
      --output $Path --write-out '%{http_code}' $Url
    if ($LASTEXITCODE -ne 0) { return "could not connect (curl exit code $LASTEXITCODE)" }
    if ("$status" -ne '200') { return "HTTP $status$(Get-PageTitle $Path)" }
  }

  function Get-WithPowerShell([string]$Url, [string]$Path) {
    try { Invoke-WebRequest -UseBasicParsing -Uri $Url -OutFile $Path }
    catch {
      # Never the error's details: they are the whole page the network sent.
      $response = $_.Exception.Response
      if ($response) { return "HTTP $([int]$response.StatusCode)" }
      return 'could not connect'
    }
  }

  # Downloads install.mjs with curl.exe: some work networks refuse PowerShell's
  # web client. PowerShell's is tried where curl.exe is missing or refused.
  function Save-Installer([string]$Url, [string]$Path) {
    $failures = @()
    foreach ($client in @(@('curl.exe', 'Get-WithCurl'), @('PowerShell', 'Get-WithPowerShell'))) {
      Remove-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue
      $reason = & $client[1] $Url $Path
      if (-not $reason -and (Test-Installer $Path)) { return }
      if (-not $reason) { $reason = "a web page$(Get-PageTitle $Path) arrived instead of the installer" }
      $failures += "$($client[0]): $reason"
    }
    Stop-Install "Could not download $Url" ($failures + "This network may be filtering the web: ask IT to allow $(([uri]$Url).Host), or try another network.")
  }

  # The release that now runs: versions\<commit> as versions\active.json
  # names it (src\update\versions.js), else the folder's own copy.
  function Get-ActiveCopy {
    param([string]$Root)
    $commit = $null
    try {
      $active = Get-Content -LiteralPath (Join-Path $Root 'versions\active.json') -Raw -ErrorAction Stop | ConvertFrom-Json
      $commit = if ("$($active.channel)" -eq 'beta' -and $active.beta) { $active.beta } else { $active.stable }
    } catch { }
    if ("$commit" -match '^[0-9a-f]{7,40}$') {
      $release = Join-Path $Root "versions\$commit"
      if ((Test-Path -LiteralPath (Join-Path $release '.complete')) -and (Test-Path -LiteralPath (Join-Path $release 'src\main.js'))) { return $release }
    }
    return $Root
  }

  # install.mjs (and the desktop runtime, when it waits in $pending) as an
  # administrator, through Invoke-Elevated. install.mjs is in the temporary
  # folder too, so it is copied into Program Files\Wingman and run only with the
  # SHA-256 it had here. What it reports comes back through the elevated
  # output folder (New-ElevatedOutput), which is also its temporary folder:
  # it unpacks the release there, not in this user's own. Returns
  # install.mjs's exit code; a refused prompt ends the install.
  function Invoke-InstallerElevated([string]$Installer, [string[]]$Arguments) {
    # Only the runtime under Program Files\Wingman\electron runs as an
    # administrator: one ORION_ELECTRON_PATH names, or one in this user's
    # own folder, could be changed by any program running as the user
    # (#982). The elevated steps check it again.
    $expectedRuntime = Join-Path (Join-Path $machineRuntimes $runtimeName) 'electron.exe'
    if ($runtime.Path -ine $expectedRuntime) {
      Stop-Install "Orion was not $(if ($existing) { 'updated' } else { 'installed' }): its desktop runtime must be $expectedRuntime to run as an administrator." @(
        "Runtime: $($runtime.Path) ($($runtime.Detail))",
        "Run this again without $(Get-Setting 'ELECTRON_PATH' -Variable) and $(Get-Setting 'PER_USER' -Variable): the runtime then goes in $machineRuntimes.")
    }
    $work = Join-Path ([IO.Path]::GetTempPath()) "orion-install-$PID-$(Get-Random)"
    New-Item -ItemType Directory -Force -Path $work | Out-Null
    try {
      $output = New-ElevatedOutput
      $files = @{ Output = (Join-Path $output.Path 'output.txt'); Errors = (Join-Path $output.Path 'errors.txt'); Code = (Join-Path $output.Path 'exit-code.txt'); Runtime = (Join-Path $output.Path 'runtime.txt'); Task = (Join-Path $output.Path 'task.txt')
        Detection = (Join-Path $output.Path 'detection.txt'); Launchers = (Join-Path $output.Path 'launchers.txt') }
      $hash = (Get-FileHash -LiteralPath $Installer -Algorithm SHA256).Hash
      # Arguments as Windows reads them; a trailing backslash would escape the closing quote.
      $quoted = ($Arguments | ForEach-Object { "`"$($_ -replace '(\\+)$', '$1$1')`"" }) -join ' '
      # Then the scheduled update task (src\update\system-task.js), so later
      # updates need no administrator: the installed copy's own launcher, on
      # the runtime under Program Files, and only those (checked again in the
      # elevated steps against the Program Files Windows names).
      $taskLauncher = Join-Path $directory 'src\main.js'
      $taskArguments = (@($taskLauncher, 'update-task', 'on', '--runtime-dir', $runtimes) | ForEach-Object { "`"$($_ -replace '(\\+)$', '$1$1')`"" }) -join ' '
      $lines = @(
        "function Remove-PowerShell7ModulePaths {${function:Remove-PowerShell7ModulePaths}}",
        "function Install-RuntimeArchive {${function:Install-RuntimeArchive}}",
        "function Protect-RunningFolder {${function:Protect-RunningFolder}}",
        "function Test-UnderProgramFiles {${function:Test-UnderProgramFiles}}",
        "function Remove-TreeNoFollow {${function:Remove-TreeNoFollow}}",
        "function Lock-RunningFolder {${function:Lock-RunningFolder}}",
        "function Set-DetectionVersion {${function:Set-DetectionVersion}}",
        "function Get-ActiveCopy {${function:Get-ActiveCopy}}",
        'if ($PSVersionTable.PSVersion.Major -lt 6 -and $env:PSModulePath) { $env:PSModulePath = Remove-PowerShell7ModulePaths $env:PSModulePath }') + $output.Lines + @(
        '$reason = $null')
      if ($pending.Archive) {
        $lines += "`$reason = Install-RuntimeArchive -Archive $(ConvertTo-Literal $pending.Archive) -Directory $(ConvertTo-Literal $runtimes) -Name $(ConvertTo-Literal $runtimeName)" +
          " -Version $(ConvertTo-Literal $runtimePin.Version) -Size $($runtimePin.Size) -Sha256 $(ConvertTo-Literal $runtimePin.Sha256)"
        $lines += "Set-Content -LiteralPath (Join-Path `$elevatedOutput 'runtime.txt') -Encoding UTF8 -Value `$(if (`$reason) { `$reason } else { 'installed' })"
      }
      $lines += @(
        'if (-not $reason) {',
        "  `$installerCopy = Join-Path (Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'Wingman') ('.installer-' + [guid]::NewGuid() + '.mjs')",
        "  Copy-Item -LiteralPath $(ConvertTo-Literal $Installer) -Destination `$installerCopy",
        '  try {',
        "    if ((Get-FileHash -LiteralPath `$installerCopy -Algorithm SHA256).Hash -ne '$hash') { Set-Content -LiteralPath (Join-Path `$elevatedOutput 'errors.txt') -Value 'The installer changed before it ran, so it was not run.'; return }",
        # Only the runtime under the Program Files Windows names (#982).
        "    if (-not ($(ConvertTo-Literal $runtime.Path) -like (Join-Path `$orionFolder 'electron\*\electron.exe')) -or ($(ConvertTo-Literal $runtime.Path) -like '*\..\*')) { Set-Content -LiteralPath (Join-Path `$elevatedOutput 'errors.txt') -Value 'The desktop runtime is not under Program Files\Wingman\electron, so it was not run as an administrator.'; return }",
        # Every Orion records the release it runs, so no update removes it:
        # made safe before the release's installer reads the records, if the
        # copy has them, and after (#924). Under Program Files no user may
        # write in the install folder (#953): Lock-RunningFolder.
        "    `$running = Join-Path $(ConvertTo-Literal $directory) 'versions\running'",
        "    `$lockRunning = Test-UnderProgramFiles $(ConvertTo-Literal $directory)",
        '    if (Test-Path -LiteralPath (Split-Path -Parent $running)) { try { if ($lockRunning) { Lock-RunningFolder $running -LinksOnly } else { Protect-RunningFolder $running } } catch { } }',
        "    `$env:ELECTRON_RUN_AS_NODE = '1'",
        # The administrator's environment is this user's: no Node.js setting that loads code (#982).
        "    foreach (`$nodeSetting in @($(($nodeCodeSettings | ForEach-Object { "'$_'" }) -join ', '))) { Remove-Item -LiteralPath ('Env:' + `$nodeSetting) -ErrorAction SilentlyContinue }",
        '    $env:TEMP = $elevatedOutput',
        '    $env:TMP = $elevatedOutput')
      if ($updateUrl) { $lines += @("    `$env:ORION_UPDATE_URL = $(ConvertTo-Literal $updateUrl)", "    `$env:WINGMAN_UPDATE_URL = $(ConvertTo-Literal $updateUrl)", "    `$env:EDITH_UPDATE_URL = $(ConvertTo-Literal $updateUrl)") }
      $lines += @(
        "    `$process = Start-Process -FilePath $(ConvertTo-Literal $runtime.Path) -ArgumentList ('`"' + `$installerCopy + '`" ' + $(ConvertTo-Literal $quoted)) -NoNewWindow -PassThru -RedirectStandardOutput (Join-Path `$elevatedOutput 'output.txt') -RedirectStandardError (Join-Path `$elevatedOutput 'errors.txt')",
        '    $null = $process.Handle',
        '    $process.WaitForExit()',
        '    if ($process.ExitCode -eq 0 -or $process.ExitCode -eq 3) {',
        '      if (-not $lockRunning) { try { Protect-RunningFolder $running } catch { } }',
        "      if (($(ConvertTo-Literal $taskLauncher) -ieq (Join-Path `$orionFolder 'app\src\main.js')) -and ($(ConvertTo-Literal $runtime.Path) -like (Join-Path `$orionFolder 'electron\*\electron.exe'))) {",
        "        `$task = Start-Process -FilePath $(ConvertTo-Literal $runtime.Path) -ArgumentList $(ConvertTo-Literal $taskArguments) -NoNewWindow -PassThru -RedirectStandardOutput (Join-Path `$elevatedOutput 'task.txt') -RedirectStandardError (Join-Path `$elevatedOutput 'task-errors.txt')",
        '        $null = $task.Handle',
        '        $task.WaitForExit()',
        # Only after a verified install in the fixed machine directory.
        # Older releases keep their original per-user setup below.
        '        $machineApp = Join-Path $orionFolder ''app''',
        '        $sharedSetup = Join-Path (Get-ActiveCopy $machineApp) ''scripts\install-orion.ps1''',
        '        if ((Test-Path -LiteralPath $sharedSetup -PathType Leaf) -and ((Get-Content -LiteralPath $sharedSetup -Raw) -match ''\[switch\]\$SharedLaunchersOnly'')) {',
        '          try {',
        '            $global:LASTEXITCODE = 0',
        "            `$result = @(& `$sharedSetup -AllUsers -SharedLaunchersOnly -Runtime $(ConvertTo-Literal $runtime.Path))",
        '            if ($LASTEXITCODE -ne 0 -or $result[-1] -ne ''Orion shared launchers installed'') { throw ''Shared setup failed'' }',
        '            Set-Content -LiteralPath (Join-Path $elevatedOutput ''launchers.txt'') -Encoding ASCII -Value ''shared''',
        '          } catch { Set-Content -LiteralPath (Join-Path $elevatedOutput ''launchers.txt'') -Encoding ASCII -Value ''failed'' }',
        '        }',
        '      }',
        '      if ($lockRunning) { try { Lock-RunningFolder $running } catch { } }',
        '    }',
        # For deployment tools, once installed or found up to date.
        "    if (`$process.ExitCode -eq 0 -or `$process.ExitCode -eq 3) { try { Set-Content -LiteralPath (Join-Path `$elevatedOutput 'detection.txt') -Encoding ASCII -Value (Set-DetectionVersion $(ConvertTo-Literal $directory)) } catch { } }",
        "    Set-Content -LiteralPath (Join-Path `$elevatedOutput 'exit-code.txt') -Encoding ASCII -Value `$process.ExitCode",
        '  } finally { Remove-Item -LiteralPath $installerCopy -Force -ErrorAction SilentlyContinue }',
        '}')
      $what = if ($existing) { 'the update goes' } elseif ($pending.Archive) { 'Orion and its desktop runtime go' } else { 'Orion goes' }
      if (-not $administrator) { Write-Host "    Windows asks for an administrator: $what in Program Files." -ForegroundColor DarkGray }
      if (-not (Invoke-Elevated $lines $work 'Installing as an administrator' $files.Output)) {
        if ($administrator) { Stop-Install 'Windows could not start the machine setup.' }
        Stop-Install "Orion was not $(if ($existing) { 'updated' } else { 'installed' }): no administrator approved it." @(
          "It goes in $directory, so that no program is kept in your user folder.",
          "Without an administrator, set  `$env:ORION_PER_USER = '1'  and run this again: it then goes in $userCopy.")
      }
      if ($pending.Archive) {
        $said = "$(Get-Content -LiteralPath $files.Runtime -TotalCount 1 -Encoding UTF8 -ErrorAction SilentlyContinue)".Trim() -replace '[^\x20-\x7E]', '?'
        if ($said -ne 'installed') { Stop-Install $(if ($said) { $said } else { "The administrator's PowerShell ended before it had put the desktop runtime in $runtimes." }) }
        Write-StepLine $marks.Ok 'Green' 'Desktop runtime' "Electron $($runtimePin.Version), signed by $(Get-RuntimeSigner $runtime.Path)"
      }
      $code = "$(Get-Content -LiteralPath $files.Code -TotalCount 1 -ErrorAction SilentlyContinue)".Trim()
      if ($code -eq '0' -or $code -eq '3') {
        $launchers = "$(Get-Content -LiteralPath $files.Launchers -TotalCount 1 -ErrorAction SilentlyContinue)".Trim()
        $script:sharedLaunchers = $launchers -eq 'shared'
        if ($script:sharedLaunchers) { Write-StepLine $marks.Ok 'Green' 'Every user' 'Desktop, Start Menu and start at sign-in' }
        if ($launchers -eq 'failed') { Write-Host '    Shared shortcuts or sign-in could not be set up. Run setup from an administrator PowerShell to repair them.' -ForegroundColor Yellow }
        $taskSaid = "$(Get-Content -LiteralPath $files.Task -TotalCount 1 -Encoding UTF8 -ErrorAction SilentlyContinue)".Trim()
        if ($taskSaid.StartsWith('Automatic updates are on')) { Write-StepLine $marks.Ok 'Green' 'Automatic updates' 'Windows installs new releases with the scheduled update task' }
        else { Write-Host '    Automatic updates are not on: turn them on in Settings, Updates.' -ForegroundColor DarkGray }
      }
      $script:detected = "$(Get-Content -LiteralPath $files.Detection -TotalCount 1 -ErrorAction SilentlyContinue)".Trim() -replace '[^\x20-\x7E]', '?'
      if ($code -match '^-?\d+$') { return [int]$code }
      $said = @(Get-Content -LiteralPath $files.Errors -Encoding UTF8 -ErrorAction SilentlyContinue | Where-Object { "$_".Trim() } | Select-Object -Last 5)
      foreach ($line in $said) { Write-Host "    $line" }
      if (-not $said.Count) { Write-StepLine $marks.Fail 'Red' "The administrator's PowerShell ended before Orion's installer said how it went." }
      return 1
    } finally {
      Remove-TreeNoFollow $work
      if ($pending.Download) { Remove-TreeNoFollow $pending.Download }
    }
  }

  $installer = Join-Path ([IO.Path]::GetTempPath()) "orion-install-$PID.mjs"
  try {
    Save-Installer "$site/install.mjs" $installer
    # The channel is passed only when it was asked for: an installed copy
    # otherwise keeps the one it follows.
    $arguments = @('--dir', $directory)
    if ($chosenChannel) { $arguments += @('--channel', $channel) }
    # Run as an administrator, or for a copy under Program Files, an update
    # puts a new desktop runtime, and prunes old ones, under Program Files
    # too: never in this user's own folder, where any program running as the
    # user could swap a folder for a junction (#983).
    if ($installNeedsAdmin -or $administrator -or (Test-UnderProgramFiles $directory)) { $arguments += @('--runtime-dir', $machineRuntimes) }
    if ($installNeedsAdmin) { $code = Invoke-InstallerElevated $installer $arguments }
    else {
      try { $code = Invoke-AsNode $runtime.Path (@($installer) + $arguments) }
      catch {
        $failure = $_.Exception; while ($failure.InnerException) { $failure = $failure.InnerException }
        $nativeCode = 0
        try { $nativeCode = [int]$failure.NativeErrorCode } catch { }
        $block = Get-PolicyBlock -Code $nativeCode -Message "$($failure.Message)"
        # The first start of a runtime in this user's own folder: a policy
        # that blocks it there leaves only an install for every user.
        if ($block -and $perUser) { Stop-PolicyBlocked $block $runtime.Path }
        Stop-Install 'Windows would not start the desktop runtime.' @("$($_.Exception.Message)", "Runtime: $($runtime.Path)",
          'If your organization limits which programs run, ask IT to allow it by its publisher (Properties, Digital Signatures) or its hash.')
      }
    }
  } finally {
    Remove-Item -LiteralPath $installer -Force -ErrorAction SilentlyContinue
  }
  # The download or its verification failed, and install.mjs has said why.
  # 3: there was nothing to do (the installed copy is up to date).
  if ($code -ne 0 -and $code -ne 3) { Stop-Install '' }
  # The version deployment tools detect (Set-DetectionVersion): written by
  # the elevated steps when Windows asked for an administrator, else here
  # when this PowerShell is one. Never for this user's own copy.
  if (-not $perUser) {
    if (-not $installNeedsAdmin) { try { $script:detected = Set-DetectionVersion $directory } catch { } }
    if ($script:detected) { Write-StepLine $marks.Ok 'Green' 'Detection value' "HKLM\SOFTWARE\Wingman, Version $($script:detected)" }
  }
  $outcome = if ($existing -and $code -eq 0) { 'Orion is updated' } else { 'Orion is installed' }

  # Node.js 22.13+, only for the setup of a release from before #565, which
  # still runs Node.js. Never installed for you.
  function Find-Node {
    $candidates = @()
    $onPath = Get-Command node.exe -ErrorAction SilentlyContinue
    if ($onPath) { $candidates += $onPath.Source }
    $candidates += @("$env:ProgramFiles\nodejs\node.exe", "$env:LOCALAPPDATA\Programs\nodejs\node.exe")
    foreach ($candidate in $candidates) {
      if (-not $candidate -or -not (Test-Path -LiteralPath $candidate)) { continue }
      $text = $null
      try { $text = (& $candidate -p 'process.versions.node' 2>$null) } catch { }
      if ($LASTEXITCODE -eq 0 -and "$text" -match '^\s*(\d+)\.(\d+)\.' -and ([int]$Matches[1] -gt 22 -or ([int]$Matches[1] -eq 22 -and [int]$Matches[2] -ge 13))) { return $candidate }
    }
    return $null
  }

  # The release's setup: shortcuts and the orion command, on the runtime
  # checked above. It prints its steps under the ones above
  # (SETUP_NESTED: no heading of its own). It shortcuts to the install
  # folder's launcher, which starts whichever release is active.
  # An older signed release may have only one of the earlier setup scripts.
  $activeCopy = Get-ActiveCopy $directory
  $setup = Join-Path $activeCopy 'scripts\install-orion.ps1'
  if (-not (Test-Path -LiteralPath $setup -PathType Leaf)) { $setup = Join-Path $activeCopy 'scripts\install-wingman.ps1' }
  if (-not (Test-Path -LiteralPath $setup)) { $setup = Join-Path $activeCopy 'scripts\install-edith.ps1' }
  $setupCode = 1
  if (Test-Path -LiteralPath $setup) {
    $setupArguments = @('-Runtime', $runtime.Path)
    $setupText = "$(Get-Content -LiteralPath $setup -Raw)"
    # Run as an administrator (an elevated window, or SYSTEM from a
    # deployment tool), a copy for every user gets every user's shortcuts.
    if ($administrator -and -not $perUser -and $setupText -match '\[switch\]\$AllUsers') { $setupArguments += '-AllUsers' }
    if ($script:sharedLaunchers -and $setupText -match '\[switch\]\$SkipShortcuts') { $setupArguments += '-SkipShortcuts' }
    if ($setupText -notmatch '\[string\]\$Runtime') {
      $node = Find-Node
      $setupArguments = if ($node) { @('-Node', $node) } else { $null }
    }
    $setupPowerShell = Get-PowerShellProgram
    if (-not $setupPowerShell) {
      Write-StepLine $marks.Fail 'Red' 'There is no PowerShell to set Orion up with.'
      foreach ($line in $noPowerShell) { Write-Host "    $line" }
    } elseif ($setupArguments) {
      # Pass the settings an older signed release reads, then restore them.
      $handOver = @{ SETUP_NESTED = '1'; BIN_DIR = (Get-Setting 'BIN_DIR'); ELECTRON_PATH = (Get-Setting 'ELECTRON_PATH'); UPDATE_URL = $updateUrl }
      $savedSettings = @{}
      foreach ($name in @($handOver.Keys)) {
        if (-not $handOver[$name]) { continue }
        foreach ($full in @("ORION_$name", "WINGMAN_$name", "EDITH_$name")) {
          $savedSettings[$full] = (Get-Item -LiteralPath "Env:$full" -ErrorAction SilentlyContinue).Value
          Set-Item -LiteralPath "Env:$full" -Value $handOver[$name]
        }
      }
      # Windows PowerShell 5.1 started from PowerShell 7 would load 7's copies
      # of its modules; pwsh puts its own folders back itself.
      $modulePath = $env:PSModulePath
      if (-not $setupPowerShell.Core -and $env:PSModulePath) { $env:PSModulePath = Remove-PowerShell7ModulePaths $env:PSModulePath }
      # A child PowerShell, by its full path (the one Get-PowerShellProgram
      # picks for the administrator too): the execution policy may not allow
      # running a .ps1 directly.
      try { & $setupPowerShell.Path -NoProfile -ExecutionPolicy Bypass -File $setup @setupArguments; $setupCode = $LASTEXITCODE }
      finally {
        foreach ($full in @($savedSettings.Keys)) {
          if ($null -eq $savedSettings[$full]) { Remove-Item -LiteralPath "Env:$full" -ErrorAction SilentlyContinue }
          else { Set-Item -LiteralPath "Env:$full" -Value $savedSettings[$full] }
        }
        $env:PSModulePath = $modulePath
      }
    } else {
      Write-StepLine $marks.Fail 'Red' 'This release still needs Node.js 22.13 or newer to set up.'
      Write-Host '    Install the LTS release from https://nodejs.org, open a new PowerShell window and run this again.'
    }
  } else { Write-StepLine $marks.Fail 'Red' "$setup is missing." }

  # The copy of this runtime an earlier install unpacked for this user, once
  # the shortcuts and the terminal commands run the one under Program Files.
  # Renamed first, which Windows refuses while an Orion runs from it, so a
  # runtime in use is never left half removed; the launcher clears a leftover
  # .extract- folder (src\desktop\launch.js).
  function Remove-PerUserRuntime {
    $earlierCopy = Join-Path $userRuntimes $runtimeName
    if (-not (Test-Path -LiteralPath $earlierCopy)) { return }
    $aside = ".extract-removed-$(Get-Random)"
    try { Rename-Item -LiteralPath $earlierCopy -NewName $aside -ErrorAction Stop }
    catch {
      Write-StepLine '!' 'Yellow' 'An earlier copy of the desktop runtime is still in use' $earlierCopy
      Write-Host '    Close Orion and run this again to remove it.'
      return
    }
    Remove-TreeNoFollow (Join-Path $userRuntimes $aside)
    Write-StepLine $marks.Ok 'Green' 'Removed the earlier desktop runtime' $earlierCopy
  }
  $underProgramFiles = "$($runtime.Path)".ToLower().StartsWith("$machineRuntimes\".ToLower())
  if ($setupCode -eq 0 -and -not $perUser -and $underProgramFiles) { Remove-PerUserRuntime }

  # A copy this user installed in their own folder before Orion went under
  # Program Files stays where it is: moving it would break what refers to it.
  $leftInUserFolder = $earlier -and -not $perUser -and -not $chosenDirectory -and $directory -eq $earlier
  $closing = @('Open it from the Start Menu or the Desktop shortcut.')
  if ($leftInUserFolder) {
    $closing += "It stays in $directory. To move to Program Files, run the setup script with -Remove first, then install again."
    $closing += "  & $(ConvertTo-Literal $setup) -Remove"
  }
  if ($setupCode -eq 0) {
    Write-Closing 'Green' "$outcome." $closing
  } elseif ($setupCode -eq 2) {
    Write-Closing 'Yellow' "$outcome, but Windows would not start its desktop runtime (the reason is above)." @(
      'The shortcuts are in place and will work once that is resolved.')
    # A deployment tool running this file sees exit code 1.
    throw $stopped
  } else {
    Write-Closing 'Yellow' "$outcome, but its setup did not finish (the reason is above)." @(
      "Run it again with: pwsh -ExecutionPolicy Bypass -File '$setup'",
      '(powershell in place of pwsh where PowerShell 7 is not installed)')
    throw $stopped
  }
}

# A stopped install has printed its reason. Piped into iex, exit would close
# the window this runs in, so only a run from a file reports failure that way.
# PowerShell 7 (pwsh) puts its own module folders on PSModulePath, and a
# Windows PowerShell 5.1 started from it inherits them. 5.1 then loads pwsh's
# copies of its built-in modules, which fail to load: Get-FileHash and Get-Acl
# disappear. pwsh drops these folders only when it starts powershell.exe
# itself, so a window opened from pwsh another way, or a child of Orion,
# keeps them. The Microsoft Store's PowerShell 7 keeps its folder under
# WindowsApps. The same folders as src\windows-system.js. The elevated step
# that puts the desktop runtime under Program Files runs this function's text
# too.
function Remove-PowerShell7ModulePaths {
  param([string]$ModulePath)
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

# Piped into iex this runs in the user's own window: their PSModulePath is put
# back afterwards. scripts\install-orion.ps1 inherits the cleaned one.
$savedModulePath = $env:PSModulePath
try {
  if ($PSVersionTable.PSVersion.Major -lt 6 -and $env:PSModulePath) { $env:PSModulePath = Remove-PowerShell7ModulePaths $env:PSModulePath }
  Install-Orion
}
catch {
  if ("$($_.Exception.Message)" -ne 'Orion install stopped') { Write-Host "  Orion install: $($_.Exception.Message)" -ForegroundColor Red }
  if ($PSCommandPath) { exit 1 }
}
finally { $env:PSModulePath = $savedModulePath }
