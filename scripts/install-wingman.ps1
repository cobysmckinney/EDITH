<#
.SYNOPSIS
Forwards all setup options and the exit code to install-orion.ps1 for older deployments.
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

$global:LASTEXITCODE = 0
& (Join-Path $PSScriptRoot 'install-orion.ps1') @PSBoundParameters
exit $LASTEXITCODE
