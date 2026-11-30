# Installs Wingman on Windows:
#   irm https://agent.ascii.computer/install.ps1 | iex
# Where the network refuses that (PowerShell's web client), curl.exe may work:
#   curl.exe -fsSL https://agent.ascii.computer/install.ps1 | Out-String | iex
# Options, as environment variables set before running it:
#   $env:EDITH_CHANNEL = 'beta'                 stable (default) or beta
#   $env:EDITH_INSTALL_DIR = 'D:\Apps\Wingman'  default %LOCALAPPDATA%\Programs\Wingman, or
#                                               Programs\EDITH where a copy installed before
#                                               the rename to Wingman is
#
# What it does:
#   1. finds Node.js 22.13 or newer (it never installs Node.js: without it,
#      it stops and says where to get it);
#   2. downloads install.mjs from this site (with curl.exe, which ships with
#      Windows; PowerShell's web client where that fails) and runs it: it checks the
#      release's Ed25519 signature and every file's SHA-256 before anything
#      is installed (read it at https://agent.ascii.computer/install.mjs);
#   3. runs the installed copy's scripts\install-edith.ps1, which downloads and
#      verifies the desktop runtime, test-starts it and creates the Desktop
#      and Start Menu shortcuts.
# Run again where Wingman is installed, it brings that copy up to date the way
# Settings, Updates does: the newer release is downloaded beside the installed
# one and starts the next time Wingman does.
# Everything is per user; no administrator rights are needed. Remove Wingman
# (it asks first, and keeps your data in ~.edith) with:
#   node "$env:LOCALAPPDATA\Programs\Wingman\src\main.js" uninstall

function Install-Edith {
  $ErrorActionPreference = 'Stop'
  $site = 'https://agent.ascii.computer'
  $minimum = [version]'22.13.0'
  $channel = if ($env:EDITH_CHANNEL) { $env:EDITH_CHANNEL } else { 'stable' }
  # Wingman was called EDITH before 5.5: a copy installed under that name is
  # brought up to date where it is, not installed a second time.
  $earlier = Join-Path $env:LOCALAPPDATA 'Programs\EDITH'
  $default = if (Test-Path -LiteralPath (Join-Path $earlier 'src\main.js')) { $earlier } else { Join-Path $env:LOCALAPPDATA 'Programs\Wingman' }
  $directory = if ($env:EDITH_INSTALL_DIR) { $env:EDITH_INSTALL_DIR } else { $default }
  # A trailing backslash would escape the closing quote Windows PowerShell puts
  # around an argument with spaces, joining it with the arguments after it.
  # A drive root (C:\) keeps its backslash.
  if ($directory -notmatch '^[A-Za-z]:[\\/]+$') { $directory = $directory.TrimEnd('\', '/') }
  # A copy already there is brought up to date instead (install.mjs), and
  # keeps the channel it follows unless EDITH_CHANNEL names one.
  $existing = Test-Path -LiteralPath (Join-Path $directory 'src\main.js')

  # What the installer prints: a heading, one line per finished step, closing
  # lines. install.mjs and scripts\install-edith.ps1 print their steps in the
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

  function Write-StepLine([string]$Mark, [string]$Color, [string]$Text, [string]$Detail) {
    Write-Host "  $Mark " -ForegroundColor $Color -NoNewline
    Write-Host $Text -NoNewline
    if ($Detail) { Write-Host "  $Detail" -ForegroundColor DarkGray -NoNewline }
    Write-Host ''
  }

  function Write-Heading([string]$Text, [string]$Detail) {
    Write-Host ''
    Write-Host '  W I N G M A N' -ForegroundColor White
    Write-Host "  $($marks.Rule * 13)" -ForegroundColor DarkGray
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
  $stopped = 'Wingman install stopped'
  # Says why (install.mjs has already, when $Text is empty) and that nothing
  # was installed, then ends the install.
  function Stop-Install([string]$Text, [string[]]$Reason = @()) {
    if ($Text) { Write-StepLine $marks.Fail 'Red' $Text }
    foreach ($line in $Reason) { Write-Host "    $line" }
    Write-Closing 'Red' $(if ($existing) { 'Nothing was changed.' } else { 'Nothing was installed.' })
    throw $stopped
  }

  if ($channel -notin @('stable', 'beta')) { Stop-Install "EDITH_CHANNEL must be stable or beta, not '$channel'." }
  if (-not [Environment]::Is64BitOperatingSystem) { Stop-Install 'Wingman needs 64-bit Windows.' }
  if ($existing) { Write-Heading 'Updating Wingman' $directory } else { Write-Heading "Installing the $channel release" $directory }
  # Windows PowerShell 5.1 may default to older TLS versions.
  try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch { }

  function Get-NodeVersion([string]$Path) {
    try {
      $text = (& $Path -p 'process.versions.node' 2>$null)
      if ($LASTEXITCODE -eq 0 -and $text) { return [version]"$text".Trim() }
    } catch { }
    return $null
  }

  function Find-Node {
    $candidates = @()
    $onPath = Get-Command node.exe -ErrorAction SilentlyContinue
    if ($onPath) { $candidates += $onPath.Source }
    $candidates += @("$env:ProgramFiles\nodejs\node.exe", "$env:LOCALAPPDATA\Programs\nodejs\node.exe")
    foreach ($candidate in $candidates) {
      if ($candidate -and (Test-Path -LiteralPath $candidate)) {
        $version = Get-NodeVersion $candidate
        if ($version -and $version -ge $minimum) { return $candidate }
      }
    }
    return $null
  }

  $node = Find-Node
  # Node.js is never installed for you: install it yourself, then run this again.
  if (-not $node) { Stop-Install 'Node.js 22.13 or newer is needed.' @('Install the LTS release from https://nodejs.org, open a new PowerShell window and run this again.') }
  Write-StepLine $marks.Ok 'Green' "Node.js $(Get-NodeVersion $node)" $node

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
    $curl = Join-Path $env:SystemRoot 'System32\curl.exe'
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

  $installer = Join-Path ([IO.Path]::GetTempPath()) "edith-install-$PID.mjs"
  try {
    Save-Installer "$site/install.mjs" $installer
    # The channel is passed only when it was asked for: an installed copy
    # otherwise keeps the one it follows.
    $arguments = @('--dir', $directory)
    if ($env:EDITH_CHANNEL) { $arguments += @('--channel', $channel) }
    & $node $installer @arguments
    $code = $LASTEXITCODE
  } finally {
    Remove-Item -LiteralPath $installer -Force -ErrorAction SilentlyContinue
  }
  # The download or its verification failed, and install.mjs has said why.
  # 3: there was nothing to do (the installed copy is up to date).
  if ($code -ne 0 -and $code -ne 3) { Stop-Install '' }
  $outcome = if ($existing -and $code -eq 0) { 'Wingman is updated' } else { 'Wingman is installed' }

  # The installed copy's setup: desktop runtime and shortcuts. It prints its
  # steps under the ones above (EDITH_SETUP_NESTED: no heading of its own).
  $setup = Join-Path $directory 'scripts\install-edith.ps1'
  $setupCode = 1
  if (Test-Path -LiteralPath $setup) {
    $env:EDITH_SETUP_NESTED = '1'
    # A child PowerShell: the execution policy may not allow running a .ps1 directly.
    try { & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $setup -Node $node; $setupCode = $LASTEXITCODE }
    finally { Remove-Item -LiteralPath Env:\EDITH_SETUP_NESTED -ErrorAction SilentlyContinue }
  } else { Write-StepLine $marks.Fail 'Red' "$setup is missing." }

  if ($setupCode -eq 0) {
    Write-Closing 'Green' "$outcome." @('Open it from the Start Menu or the Desktop shortcut.')
  } elseif ($setupCode -eq 2) {
    Write-Closing 'Yellow' "$outcome, but Windows would not start its desktop runtime (the reason is above)." @(
      "The terminal interface works now: & '$node' '$directory\src\main.js'")
  } else {
    Write-Closing 'Yellow' "$outcome, but its setup did not finish (the reason is above)." @(
      "Run it again with: powershell -ExecutionPolicy Bypass -File '$setup'")
    throw $stopped
  }
}

# A stopped install has printed its reason. Piped into iex, exit would close
# the window this runs in, so only a run from a file reports failure that way.
try { Install-Edith }
catch {
  if ("$($_.Exception.Message)" -ne 'Wingman install stopped') { Write-Host "  Wingman install: $($_.Exception.Message)" -ForegroundColor Red }
  if ($PSCommandPath) { exit 1 }
}
