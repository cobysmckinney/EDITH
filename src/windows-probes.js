// Read-only PowerShell probes that more than one admin pack program asks:
// health checks (src/health.js), host facts (src/host-facts.js) and safe
// changes (src/changes-powershell.js). One copy of each, so a fix to a
// registry path or a fallback reaches every caller.
//
// Each caller keeps the labels it always stored (health results and host
// facts already saved under ~/.edith use them): the probe takes the labels
// as a mapping, it does not choose them.
import { psQuote } from "./powershell-quote.js";

// True when this PowerShell runs with an administrator token.
export const PS_IS_ADMIN = "([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)";

// The pending-reboot sources, in report order.
export const PENDING_REBOOT_SOURCES = ["component_based_servicing", "windows_update", "pending_file_rename"];

// An expression whose value is the list of pending-reboot reasons, each one
// the caller's label for its source (labels: { source: label }).
export function pendingRebootReasons(labels) {
  const missing = PENDING_REBOOT_SOURCES.filter((source) => typeof labels?.[source] !== "string");
  if (missing.length) throw new Error(`pendingRebootReasons needs a label for ${missing.join(", ")}.`);
  const label = (source) => psQuote(labels[source]);
  return String.raw`@(& {
  if (Test-Path 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Component Based Servicing\RebootPending') { ${label("component_based_servicing")} }
  if (Test-Path 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\WindowsUpdate\Auto Update\RebootRequired') { ${label("windows_update")} }
  if ((Get-ItemProperty -Path 'HKLM:\SYSTEM\CurrentControlSet\Control\Session Manager' -Name PendingFileRenameOperations -ErrorAction SilentlyContinue).PendingFileRenameOperations) { ${label("pending_file_rename")} }
})`;
}

// An expression whose value is the names of the local Administrators group's
// members (DOMAIN\name). Get-LocalGroupMember fails on a group that holds an
// orphaned SID; the WinNT provider still lists it. Throws when neither can
// read the group (a domain controller has none). PowerShell 7 may load
// Microsoft.PowerShell.LocalAccounts through the Windows PowerShell
// compatibility layer, which starts powershell.exe (blocked by policy on
// some machines), so there only the WinNT provider is asked.
export const LOCAL_ADMIN_MEMBERS = String.raw`@(& {
  $edithSid = New-Object System.Security.Principal.SecurityIdentifier('S-1-5-32-544')
  $edithRead = $false
  if ($PSVersionTable.PSEdition -ne 'Core') {
    try { $edithList = @(Get-LocalGroupMember -SID $edithSid -ErrorAction Stop | ForEach-Object { [string]$_.Name }); $edithRead = $true; $edithList } catch { }
  }
  if (-not $edithRead) {
    $edithGroup = $edithSid.Translate([System.Security.Principal.NTAccount]).Value.Split('\')[-1]
    @(([ADSI]("WinNT://$env:COMPUTERNAME/$edithGroup,group")).psbase.Invoke('Members') | ForEach-Object { ([string]$_.GetType().InvokeMember('ADsPath', 'GetProperty', $null, $_, $null)) -replace '^WinNT://', '' -replace '/', '\' })
  }
})`;
