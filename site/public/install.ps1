# Installs EDITH on Windows:
#   irm https://agent.ascii.computer/install.ps1 | iex
# Where the network refuses that (PowerShell's web client), curl.exe may work:
#   curl.exe -fsSL https://agent.ascii.computer/install.ps1 | Out-String | iex
# Options, as environment variables set before running it:
#   $env:EDITH_CHANNEL = 'beta'                 stable (default) or beta
#   $env:EDITH_INSTALL_DIR = 'D:\Apps\EDITH'    default %LOCALAPPDATA%\Programs\EDITH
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
# Everything is per user; no administrator rights are needed. Remove EDITH by
# deleting its folder and shortcuts.

function Install-Edith {
  $ErrorActionPreference = 'Stop'
  $site = 'https://agent.ascii.computer'
  $minimum = [version]'22.13.0'
  $channel = if ($env:EDITH_CHANNEL) { $env:EDITH_CHANNEL } else { 'stable' }
  $directory = if ($env:EDITH_INSTALL_DIR) { $env:EDITH_INSTALL_DIR } else { Join-Path $env:LOCALAPPDATA 'Programs\EDITH' }

  function Write-Step([string]$Text) { Write-Host "==> $Text" -ForegroundColor Cyan }
  function Stop-Install([string]$Text) { throw "EDITH install: $Text" }

  if ($channel -notin @('stable', 'beta')) { Stop-Install "EDITH_CHANNEL must be stable or beta, not '$channel'." }
  if (-not [Environment]::Is64BitOperatingSystem) { Stop-Install 'EDITH needs 64-bit Windows.' }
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

  Write-Step 'Looking for Node.js 22.13 or newer'
  $node = Find-Node
  # Node.js is never installed for you: install it yourself, then run this again.
  if (-not $node) { Stop-Install 'Node.js 22.13 or newer is needed. Install the LTS release from https://nodejs.org, open a new PowerShell window and run this again.' }
  Write-Host "    Node.js $(Get-NodeVersion $node) at $node"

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
      $failures += "    $($client[0]): $reason"
    }
    Write-Host "Could not download $Url" -ForegroundColor Yellow
    $failures | ForEach-Object { Write-Host $_ -ForegroundColor Yellow }
    Write-Host "This network may be filtering the web: ask IT to allow $(([uri]$Url).Host), or try another network." -ForegroundColor Yellow
    Stop-Install 'the installer could not be downloaded. Nothing was installed.'
  }

  Write-Step "Installing EDITH ($channel) into $directory"
  $installer = Join-Path ([IO.Path]::GetTempPath()) "edith-install-$PID.mjs"
  try {
    Save-Installer "$site/install.mjs" $installer
    & $node $installer --dir $directory --channel $channel
    $code = $LASTEXITCODE
  } finally {
    Remove-Item -LiteralPath $installer -Force -ErrorAction SilentlyContinue
  }
  if ($code -ne 0 -and $code -ne 3) { Stop-Install 'the download or its verification failed (see above). Nothing was installed.' }

  Write-Step 'Setting up the desktop app and shortcuts'
  $setup = Join-Path $directory 'scripts\install-edith.ps1'
  if (-not (Test-Path -LiteralPath $setup)) { Stop-Install "$setup is missing." }
  # A child PowerShell: the execution policy may not allow running a .ps1 directly.
  & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $setup -Node $node
  $setupCode = $LASTEXITCODE
  Write-Host ''
  if ($setupCode -eq 0) {
    Write-Host 'EDITH is installed. Open it from the Start Menu or the Desktop shortcut.' -ForegroundColor Green
  } elseif ($setupCode -eq 2) {
    Write-Host 'EDITH is installed, but Windows would not start its desktop runtime (the reason is above).' -ForegroundColor Yellow
    Write-Host "The terminal interface works now: & '$node' '$directory\src\main.js'" -ForegroundColor Yellow
  } else {
    Stop-Install "shortcut setup failed. Run it again with: powershell -ExecutionPolicy Bypass -File '$setup'"
  }
}

Install-Edith
