// Gathers environment facts from a Windows host (local or over WinRM) with a
// read-only script, and normalizes them for storage in hosts.js.
import { runPowerShellJson } from "./powershell-json.js";

const MAX_SOFTWARE = 60;
const MAX_LIST = 40;

// Read-only: CIM queries, registry reads, Get-WindowsFeature (Server), local
// group membership. Each section is independent; a failing section is noted
// in collection_errors and the rest still report.
export const FACTS_SCRIPT = String.raw`
$f = @{}
$errors = @()
$os = $null; $cs = $null
try { $os = Get-CimInstance Win32_OperatingSystem -ErrorAction Stop; $cs = Get-CimInstance Win32_ComputerSystem -ErrorAction Stop } catch { $errors += 'os: ' + $_.Exception.Message }
$f.computer_name = [string]$env:COMPUTERNAME
if ($os) {
  $f.os_caption = [string]$os.Caption
  $f.os_version = [string]$os.Version
  $f.os_build = [string]$os.BuildNumber
  $f.last_boot = $os.LastBootUpTime.ToUniversalTime().ToString('o')
  $f.uptime_hours = [math]::Round(((Get-Date) - $os.LastBootUpTime).TotalHours, 1)
  $f.ram_gb = [math]::Round([double]$os.TotalVisibleMemorySize / 1MB, 1)
}
if ($cs) {
  $f.domain = [string]$cs.Domain
  $f.part_of_domain = [bool]$cs.PartOfDomain
  $f.domain_role = @('standalone workstation', 'member workstation', 'standalone server', 'member server', 'backup domain controller', 'primary domain controller')[[int]$cs.DomainRole]
  $f.cpu_logical = [int]$cs.NumberOfLogicalProcessors
  $f.manufacturer_model = ([string]$cs.Manufacturer + ' ' + [string]$cs.Model).Trim()
}
try { $f.cpu = @(Get-CimInstance Win32_Processor -ErrorAction Stop | ForEach-Object { ([string]$_.Name).Trim() } | Select-Object -Unique) } catch { $errors += 'cpu: ' + $_.Exception.Message }
try {
  $f.disks = @(Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' -ErrorAction Stop | ForEach-Object {
    @{ drive = [string]$_.DeviceID; size_gb = [math]::Round([double]$_.Size / 1GB, 1); free_gb = [math]::Round([double]$_.FreeSpace / 1GB, 1) } })
} catch { $errors += 'disks: ' + $_.Exception.Message }
try {
  $f.ip_addresses = @(Get-CimInstance Win32_NetworkAdapterConfiguration -Filter 'IPEnabled=True' -ErrorAction Stop | ForEach-Object { $_.IPAddress } |
    Where-Object { $_ -and $_ -notlike 'fe80*' -and $_ -ne '::1' } | Select-Object -Unique)
} catch { $errors += 'network: ' + $_.Exception.Message }
$f.ps_version = $PSVersionTable.PSVersion.ToString()
if (Get-Command Get-WindowsFeature -ErrorAction SilentlyContinue) {
  try {
    $installed = @(Get-WindowsFeature -ErrorAction Stop | Where-Object { $_.Installed })
    $f.roles = @($installed | Where-Object { $_.FeatureType -eq 'Role' } | ForEach-Object { [string]$_.Name })
    $f.role_services_and_features = $installed.Count
  } catch { $errors += 'roles: ' + $_.Exception.Message }
}
$pending = @()
if (Test-Path 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Component Based Servicing\RebootPending') { $pending += 'component servicing' }
if (Test-Path 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\WindowsUpdate\Auto Update\RebootRequired') { $pending += 'windows update' }
try { if ((Get-ItemProperty -Path 'HKLM:\SYSTEM\CurrentControlSet\Control\Session Manager' -Name PendingFileRenameOperations -ErrorAction Stop).PendingFileRenameOperations) { $pending += 'file rename' } } catch { }
$f.pending_reboot = ($pending.Count -gt 0)
$f.pending_reboot_reasons = $pending
try {
  $f.local_admins = @(Get-LocalGroupMember -SID 'S-1-5-32-544' -ErrorAction Stop | ForEach-Object { [string]$_.Name } | Sort-Object)
} catch {
  if ($f.domain_role -like '*domain controller') { $f.local_admins = @('(domain controller: no local groups)') } else { $errors += 'local admins: ' + $_.Exception.Message }
}
try {
  $paths = @('HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*', 'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*')
  $apps = @(Get-ItemProperty -Path $paths -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -and -not $_.SystemComponent -and -not $_.ParentKeyName -and $_.DisplayName -notmatch '^(Update for|Security Update|Hotfix)' } |
    ForEach-Object { ([string]$_.DisplayName).Trim() + $(if ($_.DisplayVersion) { ' ' + [string]$_.DisplayVersion } else { '' }) } | Sort-Object -Unique)
  $f.software_count = $apps.Count
  $f.software = @($apps | Select-Object -First __MAX_SOFTWARE__)
} catch { $errors += 'software: ' + $_.Exception.Message }
try {
  $notable = 'W3SVC|IISADMIN|MSSQLSERVER|MSSQL\$|SQLSERVERAGENT|SQLAgent\$|NTDS|DNS|DHCPServer|Kdc|ADWS|CertSvc|WSUSService|WsusService|TermService|Spooler|WinRM|sshd|LanmanServer|DFSR|MSExchange|Veeam|ClusSvc|vmms|Hyper-V|SNMP|FTPSVC|NFS|iSCSI|RemoteAccess|wuauserv|WinDefend|Sense'
  $f.notable_services = @(Get-CimInstance Win32_Service -ErrorAction Stop | Where-Object { $_.Name -match ('^(' + $notable + ')') } | Sort-Object Name | Select-Object -First __MAX_LIST__ |
    ForEach-Object { [string]$_.Name + ' (' + [string]$_.State + ', ' + [string]$_.StartMode + ')' })
} catch { $errors += 'services: ' + $_.Exception.Message }
$f.collection_errors = $errors
Write-EdithResult $f
`.replaceAll("__MAX_SOFTWARE__", String(MAX_SOFTWARE)).replaceAll("__MAX_LIST__", String(MAX_LIST));

const asList = (value, limit = MAX_LIST) => (Array.isArray(value) ? value : value === null || value === undefined || value === "" ? [] : [value])
  .filter((item) => item !== null && item !== undefined).slice(0, limit);
// A list the host reported, or undefined when it did not: a section that
// failed leaves its key out (and a line in collection_errors). An empty list
// there would be stored as a verified "none" and logged as a change.
const listFact = (value, convert, limit) => (value === undefined ? undefined : asList(value, limit).map(convert));
const asText = (value, limit = 200) => (value === null || value === undefined ? undefined : String(value).slice(0, limit));
const asNumber = (value) => (Number.isFinite(Number(value)) && value !== null && value !== "" ? Number(value) : undefined);

// Plain, bounded fact values from the script's JSON (PowerShell 5.1 turns
// one-item arrays into scalars; this makes every list a list).
export function normalizeObservedFacts(raw = {}) {
  const facts = {
    computer_name: asText(raw.computer_name, 64),
    os_caption: asText(raw.os_caption), os_version: asText(raw.os_version, 40), os_build: asText(raw.os_build, 20),
    domain: asText(raw.domain, 120), part_of_domain: typeof raw.part_of_domain === "boolean" ? raw.part_of_domain : undefined,
    domain_role: asText(raw.domain_role, 60), roles: listFact(raw.roles, (item) => String(item).slice(0, 80)),
    ip_addresses: listFact(raw.ip_addresses, (item) => String(item).slice(0, 45)),
    last_boot: asText(raw.last_boot, 40), uptime_hours: asNumber(raw.uptime_hours),
    cpu: listFact(raw.cpu, (item) => String(item).slice(0, 120), 8), cpu_logical: asNumber(raw.cpu_logical), ram_gb: asNumber(raw.ram_gb),
    disks: listFact(raw.disks, (disk) => ({ drive: asText(disk?.drive, 8), size_gb: asNumber(disk?.size_gb), free_gb: asNumber(disk?.free_gb) }), 26),
    manufacturer_model: asText(raw.manufacturer_model, 120),
    software_count: asNumber(raw.software_count), software: listFact(raw.software, (item) => String(item).slice(0, 120), MAX_SOFTWARE),
    local_admins: listFact(raw.local_admins, (item) => String(item).slice(0, 120)),
    ps_version: asText(raw.ps_version, 20),
    pending_reboot: typeof raw.pending_reboot === "boolean" ? raw.pending_reboot : undefined,
    pending_reboot_reasons: listFact(raw.pending_reboot_reasons, String, 5),
    notable_services: listFact(raw.notable_services, (item) => String(item).slice(0, 120)),
  };
  if (raw.role_services_and_features !== undefined) facts.installed_feature_count = asNumber(raw.role_services_and_features);
  // Uptime changes on every run; keep it out of change history noise by
  // storing it, but diffs ignore it (see VOLATILE_FACTS).
  return Object.fromEntries(Object.entries(facts).filter(([, value]) => value !== undefined));
}

// Facts that change on every observation; not reported as changes.
export const VOLATILE_FACTS = new Set(["uptime_hours", "disks"]);

// Runs the facts script locally (remote undefined) or on a WinRM host
// (remote = { name, connect }). Resolves { facts, errors } or { error }.
export async function collectFacts({ remote, signal, runJson = runPowerShellJson, platform = process.platform } = {}) {
  if (platform !== "win32") return { error: "Collecting host facts needs EDITH running on Windows." };
  const result = await runJson(FACTS_SCRIPT, { timeoutMs: 120_000, signal, ...(remote ? { remote } : {}) });
  if (result.error) return { error: result.error };
  const value = result.value ?? {};
  if (value.__error) return { error: value.__error };
  return { facts: normalizeObservedFacts(value), errors: asList(value.collection_errors, 20).map((item) => String(item).slice(0, 300)) };
}
