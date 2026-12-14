<#
.SYNOPSIS
Runs scripts\install-wingman.ps1 with the same arguments.

.DESCRIPTION
This was the setup script's name before Wingman 27.1. Administrators'
scripts, older offline bundles and the website's installer for releases
before 27.1 run it by this name, so it stays, through the 27 releases, and
passes every argument on to install-wingman.ps1: the same parameters, output
and exit code. See install-wingman.ps1 for what they do.
#>
[CmdletBinding()]
param(
  [switch]$PerUser,
  [switch]$AllUsers,
  [switch]$Remove,
  [switch]$Data,
  [switch]$NoDeps,
  [switch]$SkipRuntimeCheck,
  [string]$Runtime,
  [string]$Node,
  [string]$ShortcutDirectories
)

$global:LASTEXITCODE = 0
& (Join-Path $PSScriptRoot 'install-wingman.ps1') @PSBoundParameters
exit $LASTEXITCODE
