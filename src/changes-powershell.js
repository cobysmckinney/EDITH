// PowerShell programs for safe changes (src/changes.js): snapshot and
// restore of each target type, and the elevation probe. Every program
// receives its inputs as base64 JSON ($A), so paths and names need no
// quoting, and writes bulky state to files under the change record.
//
// targetsProgram snapshots or restores all of a change's targets in one
// program (one powershell.exe, one remote round trip): each target runs in
// its own function scope and prints its own reply line
// (src/powershell-reply.js) {"index":N,"ok":true,"result":...} or
// {"index":N,"ok":false,"error":"..."}, so one target's failure does not
// stop the others.
// Paths starting with @@ROOT@@ are relative to the program's own folder: on a
// remote host the program runs as main.ps1 in a private temp folder that
// holds its input files and collects its output files (src/changes.js).
//
// Programs run on Windows PowerShell 5.1 and PowerShell 7 alike (this
// machine's PowerShell, a remote endpoint's): JSON is read with
// ConvertFrom-EdithJson, so text that looks like a date stays text; output
// is plain text; and every saved state records the edition that took it
// (ps_edition, ps_version), so a comparison can say when two states were
// taken by different editions. Under PowerShell 7 no program loads a module
// through the Windows PowerShell compatibility layer, which would start
// powershell.exe: Windows features are read and changed through DISM.
import { psEmbeddedText } from "./powershell-quote.js";
import { PS_JSON_READER, PS_PLAIN_TEXT } from "./powershell-json.js";
import { psReplyStatement } from "./powershell-reply.js";
import { PS_IS_ADMIN } from "./windows-probes.js";

const PRELUDE = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try { [Console]::OutputEncoding = New-Object Text.UTF8Encoding $false } catch {}
__PLAIN_TEXT__
__JSON_READER__
$EdithRoot = $PSScriptRoot
$EdithCore = $PSVersionTable.PSEdition -eq 'Core'
function Resolve-EdithRoot($Value) {
  if ($EdithRoot) { foreach ($__p in @($Value.PSObject.Properties)) { if ($__p.Value -is [string] -and $__p.Value.StartsWith('@@ROOT@@')) { $__p.Value = Join-Path $EdithRoot $__p.Value.Substring(8) } } }
  $Value
}
$A = Resolve-EdithRoot (ConvertFrom-EdithJson (__ARGS__))
$Utf8 = New-Object Text.UTF8Encoding $false
$Elevated = ${PS_IS_ADMIN}
function Save-Json($Value, [string]$Path) { [IO.File]::WriteAllText($Path, (ConvertTo-Json -InputObject $Value -Depth 12 -Compress), $Utf8) }
function Read-Json([string]$Path) { ConvertFrom-EdithJson ([IO.File]::ReadAllText($Path, $Utf8)) }
# A target's state, with the PowerShell edition that read it.
function Save-State($Value, [string]$Path) {
  $Value | Add-Member -NotePropertyName ps_edition -NotePropertyValue ([string]$PSVersionTable.PSEdition) -Force
  $Value | Add-Member -NotePropertyName ps_version -NotePropertyValue ([string]$PSVersionTable.PSVersion) -Force
  Save-Json $Value $Path
}
function Quote-Arg([string]$Value) {
  if ($Value -ne '' -and $Value -notmatch '[\s"]') { return $Value }
  return '"' + (($Value -replace '(\\*)"', '$1$1\"') -replace '(\\+)$', '$1$1') + '"'
}
function Invoke-Native([string]$Exe, [string[]]$Arguments) {
  $psi = New-Object Diagnostics.ProcessStartInfo
  $psi.FileName = $Exe
  $psi.Arguments = (@($Arguments | ForEach-Object { Quote-Arg $_ }) -join ' ')
  $psi.UseShellExecute = $false; $psi.CreateNoWindow = $true
  $psi.RedirectStandardOutput = $true; $psi.RedirectStandardError = $true
  $p = [Diagnostics.Process]::Start($psi)
  $out = $p.StandardOutput.ReadToEndAsync()
  $err = $p.StandardError.ReadToEnd()
  $p.WaitForExit()
  [pscustomobject]@{ code = $p.ExitCode; out = $out.Result; err = $err }
}
function Assert-Native($Result, [string]$What) {
  if ($Result.code -ne 0) { throw ("$What failed (exit $($Result.code)): " + ($Result.err + ' ' + $Result.out).Trim()) }
}
# A name for a cmdlet parameter that matches wildcard patterns: "App [TCP]" as
# a pattern matches "App T", never itself. Every wildcard character and the
# escape character (char 96) is escaped, so the name matches itself only.
function ConvertTo-LiteralPattern([string]$Value) {
  $escape = [string][char]96
  $Value -replace ('[' + $escape + '\[\]*?]'), ($escape + '$0')
}
`.replace("__PLAIN_TEXT__", () => PS_PLAIN_TEXT).replace("__JSON_READER__", () => PS_JSON_READER.trim());

const EPILOGUE = String.raw`
try {
  $Result = & { __BODY__ }
  ${psReplyStatement("@{ ok = $true; result = $Result }")}
} catch {
  ${psReplyStatement("@{ ok = $false; error = $_.Exception.Message }")}
}
`;

function buildProgram(body, args, helpers = "") {
  return PRELUDE.replace("__ARGS__", () => psEmbeddedText(JSON.stringify(args ?? {}))) + helpers + EPILOGUE.replace("__BODY__", () => body);
}

// ---------------------------------------------------------------------------
// Registry: values are read through .NET so kinds and raw data are exact.

const REGISTRY_HELPERS = String.raw`
function Open-Base([string]$Hive) {
  $map = @{ HKLM = 'LocalMachine'; HKCU = 'CurrentUser'; HKCR = 'ClassesRoot'; HKU = 'Users'; HKCC = 'CurrentConfig' }
  [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]$map[$Hive], [Microsoft.Win32.RegistryView]::Default)
}
function Get-RegValueRecord($Key, [string]$Name) {
  $kind = $Key.GetValueKind($Name).ToString()
  $raw = $Key.GetValue($Name, $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
  if ($raw -is [byte[]]) { $data = ([BitConverter]::ToString($raw) -replace '-', '') }
  elseif ($kind -eq 'MultiString') { $data = [string[]]@($raw) }
  elseif ($kind -eq 'QWord') { $data = [string]$raw }
  elseif ($null -eq $raw) { $data = '' }
  else { $data = $raw }
  [pscustomobject]@{ name = $Name; kind = $kind; data = $data }
}
function Read-RegTree($Base, [string]$Sub) {
  $keys = New-Object System.Collections.ArrayList
  $stack = New-Object System.Collections.Stack
  $stack.Push('')
  while ($stack.Count) {
    $rel = [string]$stack.Pop()
    if ($keys.Count -ge 5000) { throw 'The registry target has more than 5000 keys; choose a narrower key.' }
    $full = if ($rel) { "$Sub\$rel" } else { $Sub }
    $k = $null
    try { $k = $Base.OpenSubKey($full) } catch { [void]$keys.Add([pscustomobject]@{ key = $rel; error = $_.Exception.Message; values = @() }); continue }
    if (-not $k) { continue }
    try {
      $vals = @(foreach ($n in @($k.GetValueNames() | Sort-Object)) { Get-RegValueRecord $k $n })
      [void]$keys.Add([pscustomobject]@{ key = $rel; values = $vals })
      foreach ($s in @($k.GetSubKeyNames() | Sort-Object -Descending)) { $stack.Push($(if ($rel) { "$rel\$s" } else { $s })) }
    } finally { $k.Close() }
  }
  return $keys.ToArray()
}
function Set-RegValue($Key, $V) {
  $kindName = [string]$V.kind
  if ($kindName -eq 'Unknown') { return }
  $kind = [Microsoft.Win32.RegistryValueKind]$kindName
  if ($kindName -eq 'DWord') { $data = [int]$V.data }
  elseif ($kindName -eq 'QWord') { $data = [long]::Parse([string]$V.data) }
  elseif ($kindName -eq 'MultiString') { $data = [string[]]@($V.data | Where-Object { $null -ne $_ }) }
  elseif ($kindName -eq 'Binary' -or $kindName -eq 'None') {
    $hex = [string]$V.data
    $data = New-Object byte[] ($hex.Length / 2)
    for ($i = 0; $i -lt $data.Length; $i++) { $data[$i] = [Convert]::ToByte($hex.Substring($i * 2, 2), 16) }
  }
  else { $data = [string]$V.data }
  $Key.SetValue([string]$V.name, $data, $kind)
}
`;

const SNAPSHOT_REGISTRY = String.raw`
$base = Open-Base $A.hive
$probe = $base.OpenSubKey($A.subkey)
$exists = [bool]$probe
if ($probe) { $probe.Close() }
$keys = @(); $exported = $false; $exportError = ''
if ($exists) {
  $keys = @(Read-RegTree $base $A.subkey)
  $r = Invoke-Native 'reg.exe' @('export', $A.reg_path, $A.artifact, '/y')
  if ($r.code -eq 0) { $exported = $true } else { $exportError = ($r.err + ' ' + $r.out).Trim() }
}
Save-State ([pscustomobject]@{ type = 'registry'; exists = $exists; keys = $keys }) $A.state_path
$valueCount = 0; foreach ($k in $keys) { $valueCount += @($k.values).Count }
return @{ exists = $exists; keys = $keys.Count; values = $valueCount; exported = $exported; export_error = $exportError }
`;

const RESTORE_REGISTRY = String.raw`
$S = Read-Json $A.before_path
$base = Open-Base $A.hive
$changed = 0
$probe = $base.OpenSubKey($A.subkey)
$existsNow = [bool]$probe
if ($probe) { $probe.Close() }
if (-not $S.exists) {
  if ($existsNow) { $base.DeleteSubKeyTree($A.subkey, $false); $changed++ }
  return @{ changed = $changed }
}
$wanted = @{}
foreach ($e in @($S.keys)) { $wanted[[string]$e.key] = $e }
# Keys the snapshot could not open: it never saw what was under them, so
# nothing there can be called "added since" and removed.
$unread = @($S.keys | Where-Object { $_.error } | ForEach-Object { [string]$_.key })
if ($existsNow) {
  $extra = @(Read-RegTree $base $A.subkey | Where-Object { -not $wanted.ContainsKey([string]$_.key) } | Sort-Object { ([string]$_.key).Length } -Descending)
  foreach ($x in $extra) {
    $rel = [string]$x.key
    if (@($unread | Where-Object { $_ -eq '' -or $rel.StartsWith("$_\", [StringComparison]::OrdinalIgnoreCase) }).Count) { continue }
    $full = "$($A.subkey)\$($x.key)"
    $k = $base.OpenSubKey($full)
    if ($k) { $k.Close(); $base.DeleteSubKeyTree($full, $false); $changed++ }
  }
}
foreach ($e in @($S.keys | Sort-Object { ([string]$_.key).Length })) {
  if ($e.error) { continue }
  $full = if ($e.key) { "$($A.subkey)\$($e.key)" } else { $A.subkey }
  $k = $base.CreateSubKey($full)
  try {
    $want = @{}
    foreach ($v in @($e.values)) { $want[[string]$v.name] = $v }
    foreach ($n in @($k.GetValueNames())) { if (-not $want.ContainsKey($n)) { $k.DeleteValue($n); $changed++ } }
    foreach ($v in @($e.values)) {
      $same = $false
      if (@($k.GetValueNames()) -contains [string]$v.name) {
        $same = (ConvertTo-Json -InputObject (Get-RegValueRecord $k ([string]$v.name)) -Compress -Depth 4) -eq (ConvertTo-Json -InputObject $v -Compress -Depth 4)
      }
      if (-not $same) { Set-RegValue $k $v; $changed++ }
    }
  } finally { $k.Close() }
}
return @{ changed = $changed }
`;

// ---------------------------------------------------------------------------
// Services

const SERVICE_HELPERS = String.raw`
function Get-ServiceRecord([string]$Name) {
  $q = "Name='" + (($Name -replace '\\', '\\') -replace "'", "\'") + "'"
  Get-CimInstance -ClassName Win32_Service -Filter $q
}
function Get-ServiceSddl([string]$Name) {
  $sd = Invoke-Native 'sc.exe' @('sdshow', $Name)
  if ($sd.code -ne 0) { return '' }
  $line = @(($sd.out -split "\r?\n") | Where-Object { $_.Trim() }) | Select-Object -Last 1
  if ($line) { return $line.Trim() } else { return '' }
}
# What Win32_Service does not report, read from the service's registry key,
# where the Service Control Manager keeps it: description (as stored, often a
# resource reference), dependencies, recovery actions and triggers. Recovery
# actions are "restart/60000" (type/delay in ms), "/0" for "take no action".
function Get-ServiceExtras([string]$Name) {
  $base = Open-Base 'HKLM'
  $sub = "SYSTEM\CurrentControlSet\Services\$Name"
  $key = $base.OpenSubKey($sub)
  if (-not $key) { throw "The registry key of service $Name could not be opened." }
  try {
    $actions = @(); $reset = ''
    $raw = $key.GetValue('FailureActions')
    if ($raw -is [byte[]] -and $raw.Length -ge 20) {
      # SERVICE_FAILURE_ACTIONS: reset period, two unused pointers, the
      # number of actions, one more pointer, then (type, delay) pairs.
      $reset = [string][BitConverter]::ToUInt32($raw, 0)
      $count = [BitConverter]::ToUInt32($raw, 12)
      $types = '', 'restart', 'reboot', 'run'
      for ($i = 0; $i -lt $count -and (28 + 8 * $i) -le $raw.Length; $i++) {
        $type = [BitConverter]::ToUInt32($raw, 20 + 8 * $i)
        $actions += $(if ($type -lt $types.Count) { $types[$type] } else { "type$type" }) + '/' + [BitConverter]::ToUInt32($raw, 24 + 8 * $i)
      }
    }
    # Nothing but "take no action" is the same as no recovery at all.
    if (-not @($actions | Where-Object { $_ -notlike '/*' }).Count) { $actions = @(); $reset = '' }
    $triggers = @(foreach ($k in @(Read-RegTree $base "$sub\TriggerInfo")) { foreach ($v in @($k.values)) { "$($k.key)\$($v.name)=$($v.kind):$(@($v.data) -join ',')" } })
    [ordered]@{
      description = [string]$key.GetValue('Description', '', 'DoNotExpandEnvironmentNames')
      depend_on_service = [string[]]@($key.GetValue('DependOnService') | Where-Object { $_ })
      depend_on_group = [string[]]@($key.GetValue('DependOnGroup') | Where-Object { $_ })
      failure_reset_seconds = $reset; failure_actions = [string[]]$actions
      failure_command = [string]$key.GetValue('FailureCommand', '', 'DoNotExpandEnvironmentNames')
      failure_reboot_message = [string]$key.GetValue('RebootMessage', '')
      failure_on_non_crash = [bool]$key.GetValue('FailureActionsOnNonCrashFailures', 0)
      triggers = [string[]]$triggers
    }
  } finally { $key.Close() }
}
`;

const SNAPSHOT_SERVICE = String.raw`
$s = Get-ServiceRecord $A.name
if (-not $s) {
  Save-State ([pscustomobject]@{ type = 'service'; exists = $false }) $A.state_path
  return @{ exists = $false }
}
$sddl = Get-ServiceSddl $s.Name
$qc = Invoke-Native 'sc.exe' @('qc', $s.Name)
[IO.File]::WriteAllText($A.artifact, ($qc.out + [Environment]::NewLine + "SDDL: $sddl" + [Environment]::NewLine), $Utf8)
$state = [ordered]@{ type = 'service'; exists = $true; name = $s.Name; display_name = $s.DisplayName; start_mode = $s.StartMode;
  delayed_auto_start = [bool]$s.DelayedAutoStart; start_name = $s.StartName; path_name = $s.PathName; state = $s.State;
  error_control = $s.ErrorControl; sddl = $sddl }
foreach ($extra in (Get-ServiceExtras $s.Name).GetEnumerator()) { $state[$extra.Key] = $extra.Value }
Save-State ([pscustomobject]$state) $A.state_path
return @{ exists = $true; state = $s.State; start_mode = $s.StartMode }
`;

const RESTORE_SERVICE = String.raw`
$S = Read-Json $A.before_path
$cur = Get-ServiceRecord $A.name
$changed = 0; $notes = @()
if (-not $S.exists) {
  if ($cur) {
    if ($cur.State -ne 'Stopped') { Stop-Service -Name $cur.Name -Force }
    Assert-Native (Invoke-Native 'sc.exe' @('delete', $cur.Name)) 'sc.exe delete'
    $changed++
  }
  return @{ changed = $changed; notes = $notes }
}
if (-not $cur) { throw "Service $($A.name) no longer exists; Wingman does not recreate deleted services automatically. Its configuration is in the before snapshot." }
$name = $cur.Name
if ($cur.PathName -ne $S.path_name) { Assert-Native (Invoke-Native 'sc.exe' @('config', $name, 'binPath=', [string]$S.path_name)) 'sc.exe config binPath'; $changed++ }
if ($cur.StartName -ne $S.start_name) {
  if ([string]$S.start_name -match '^(LocalSystem|NT AUTHORITY\\(LocalService|NetworkService|LOCAL SERVICE|NETWORK SERVICE)|NT SERVICE\\.+)$') {
    Assert-Native (Invoke-Native 'sc.exe' @('config', $name, 'obj=', [string]$S.start_name, 'password=', '')) 'sc.exe config obj'
    $changed++
  } else { $notes += "The service account was $($S.start_name); restoring a named account needs its password, so Wingman left it unchanged." }
}
if ($cur.StartMode -ne $S.start_mode -or [bool]$cur.DelayedAutoStart -ne [bool]$S.delayed_auto_start) {
  $mode = switch ([string]$S.start_mode) { 'Auto' { if ($S.delayed_auto_start) { 'delayed-auto' } else { 'auto' } } 'Manual' { 'demand' } 'Disabled' { 'disabled' } 'Boot' { 'boot' } 'System' { 'system' } default { '' } }
  if ($mode) { Assert-Native (Invoke-Native 'sc.exe' @('config', $name, 'start=', $mode)) 'sc.exe config start'; $changed++ }
}
if ($S.sddl -and (Get-ServiceSddl $name) -ne $S.sddl) { Assert-Native (Invoke-Native 'sc.exe' @('sdset', $name, [string]$S.sddl)) 'sc.exe sdset'; $changed++ }
# Description, dependencies and recovery actions; a before snapshot from an
# older Wingman does not have them and they are left alone.
if ($S.PSObject.Properties['failure_actions']) {
  $now = Get-ServiceExtras $name
  $same = { param($field) (@($S.$field) -join ',') -eq (@($now.$field) -join ',') }
  if (-not (& $same 'description')) { Assert-Native (Invoke-Native 'sc.exe' @('description', $name, [string]$S.description)) 'sc.exe description'; $changed++ }
  if (-not ((& $same 'depend_on_service') -and (& $same 'depend_on_group'))) {
    $depend = @($S.depend_on_service | Where-Object { $_ }) + @($S.depend_on_group | Where-Object { $_ } | ForEach-Object { "+$_" })
    Assert-Native (Invoke-Native 'sc.exe' @('config', $name, 'depend=', $(if ($depend.Count) { $depend -join '/' } else { '/' }))) 'sc.exe config depend'
    $changed++
  }
  $failure = @()
  if (-not ((& $same 'failure_reset_seconds') -and (& $same 'failure_actions'))) {
    $reset = switch ([string]$S.failure_reset_seconds) { '' { '0' } '4294967295' { 'INFINITE' } default { $_ } }
    $failure += 'reset=', $reset, 'actions=', (@($S.failure_actions | Where-Object { $_ }) -join '/')
  }
  if (-not (& $same 'failure_reboot_message')) { $failure += 'reboot=', [string]$S.failure_reboot_message }
  if (-not (& $same 'failure_command')) { $failure += 'command=', [string]$S.failure_command }
  if ($failure.Count) { Assert-Native (Invoke-Native 'sc.exe' (@('failure', $name) + $failure)) 'sc.exe failure'; $changed++ }
  if (-not (& $same 'failure_on_non_crash')) {
    Assert-Native (Invoke-Native 'sc.exe' @('failureflag', $name, $(if ($S.failure_on_non_crash) { '1' } else { '0' }))) 'sc.exe failureflag'
    $changed++
  }
  if (-not (& $same 'triggers')) { $notes += 'The service triggers changed. Wingman records and compares them but does not restore them; set them back with sc.exe triggerinfo.' }
}
$cur = Get-ServiceRecord $name
if ($cur.State -ne $S.state) {
  if ($S.state -eq 'Running') { Start-Service -Name $name; $changed++ }
  elseif ($S.state -eq 'Stopped') { Stop-Service -Name $name -Force; $changed++ }
}
return @{ changed = $changed; notes = $notes }
`;

// ---------------------------------------------------------------------------
// Files

const SNAPSHOT_FILE = String.raw`
$p = [string]$A.path
if (Test-Path -LiteralPath $p -PathType Container) { throw 'This file target is a directory; list the individual files instead.' }
if (-not (Test-Path -LiteralPath $p -PathType Leaf)) {
  Save-State ([pscustomobject]@{ type = 'file'; exists = $false }) $A.state_path
  return @{ exists = $false }
}
$item = Get-Item -LiteralPath $p -Force
$hash = (Get-FileHash -LiteralPath $p -Algorithm SHA256).Hash
$sddl = ''
try { $sddl = (Get-Acl -LiteralPath $p).Sddl } catch {}
$copied = $false
$copyLimit = if ($A.max_copy) { [long]$A.max_copy } else { 67108864 }
if ($item.Length -le $copyLimit) { Copy-Item -LiteralPath $p -Destination $A.artifact -Force; $copied = $true }
Save-State ([pscustomobject]@{ type = 'file'; exists = $true; sha256 = $hash; size = $item.Length; attributes = $item.Attributes.ToString(); sddl = $sddl; copied = $copied }) $A.state_path
return @{ exists = $true; size = $item.Length; copied = $copied }
`;

const RESTORE_FILE = String.raw`
$S = Read-Json $A.before_path
$p = [string]$A.path
$changed = 0; $notes = @()
$present = Test-Path -LiteralPath $p -PathType Leaf
if (-not $S.exists) {
  if ($present) { Remove-Item -LiteralPath $p -Force; $changed++ }
  return @{ changed = $changed; notes = $notes }
}
$current = if ($present) { (Get-FileHash -LiteralPath $p -Algorithm SHA256).Hash } else { '' }
if ($current -ne $S.sha256) {
  if (-not $S.copied) { throw 'The before snapshot holds no copy of this file (it was too large to copy: over 64 MB, or over 1 MB on a remote host), so its content cannot be restored automatically.' }
  $dir = Split-Path -Parent $p
  if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
  if ($present) { (Get-Item -LiteralPath $p -Force).Attributes = 'Normal' }
  Copy-Item -LiteralPath $A.before_artifact -Destination $p -Force
  $changed++
}
$item = Get-Item -LiteralPath $p -Force
if ($S.attributes -and $item.Attributes.ToString() -ne $S.attributes) { $item.Attributes = [IO.FileAttributes]([string]$S.attributes); $changed++ }
if ($S.sddl -and (Get-Acl -LiteralPath $p).Sddl -ne $S.sddl) {
  $acl = Get-Acl -LiteralPath $p
  try { $acl.SetSecurityDescriptorSddlForm([string]$S.sddl); Set-Acl -LiteralPath $p -AclObject $acl }
  catch {
    $acl = Get-Acl -LiteralPath $p
    $acl.SetSecurityDescriptorSddlForm([string]$S.sddl, 'Access'); Set-Acl -LiteralPath $p -AclObject $acl
    $notes += 'The file owner could not be restored without admin rights; its permissions were.'
  }
  $changed++
}
return @{ changed = $changed; notes = $notes }
`;

// ---------------------------------------------------------------------------
// Scheduled tasks

// The snapshot and restore bodies set $TaskPath and $TaskName (TASK_NAMES),
// which these functions read from their caller's scope.
const TASK_HELPERS = String.raw`
# Get-ScheduledTask matches its path and name as patterns; Export- and
# Register-ScheduledTask take them literally. Cmdlets that change or remove a
# task are given the task object, so they cannot match another task.
function Get-Task {
  Get-ScheduledTask -TaskPath (ConvertTo-LiteralPattern $TaskPath) -TaskName (ConvertTo-LiteralPattern $TaskName) -ErrorAction SilentlyContinue
}
function Export-Task { [string](Export-ScheduledTask -TaskPath $TaskPath -TaskName $TaskName) }
# Get-ScheduledTask leaves out the tasks this user may not read. Asked for
# one task by name, Task Scheduler tells the two cases apart: "not found" for
# a task or folder that does not exist, another error (access denied) for one
# that is hidden. Returns '' when there is no such task, else why it could
# not be read.
function Get-TaskReadError {
  try { $service = New-Object -ComObject Schedule.Service; $service.Connect() } catch { return '' }
  try {
    $folder = if ($TaskPath.Length -gt 1) { $TaskPath.TrimEnd('\') } else { '\' }
    $null = $service.GetFolder($folder).GetTask($TaskName)
    return 'Task Scheduler has the task, but it was not listed.'
  } catch {
    # 0x80070002 file not found, 0x80070003 path not found
    if ($_.Exception.HResult -in -2147024894, -2147024893) { return '' }
    return $_.Exception.Message
  }
}
# Enables or disables the task when it is not already so; returns 1 if it changed.
function Set-TaskEnabled([bool]$Enabled) {
  $t = Get-Task
  if (-not $t -or [bool]$t.Settings.Enabled -eq $Enabled) { return 0 }
  if ($Enabled) { $t | Enable-ScheduledTask | Out-Null } else { $t | Disable-ScheduledTask | Out-Null }
  return 1
}
`;

const TASK_NAMES = String.raw`
$TaskPath = $A.path.Substring(0, $A.path.LastIndexOf('\') + 1)
$TaskName = $A.path.Substring($A.path.LastIndexOf('\') + 1)`;

const SNAPSHOT_TASK = TASK_NAMES + String.raw`
$t = Get-Task
if (-not $t) {
  $unreadable = Get-TaskReadError
  if ($unreadable -and $Elevated) { throw "Scheduled task $($A.path) exists but could not be read: $unreadable" }
  if ($unreadable) {
    Save-State ([pscustomobject]@{ type = 'scheduled_task'; available = $false; needs_admin = $true }) $A.state_path
    return @{ needs_admin = $true }
  }
  Save-State ([pscustomobject]@{ type = 'scheduled_task'; exists = $false }) $A.state_path
  return @{ exists = $false }
}
$xml = Export-Task
[IO.File]::WriteAllText($A.artifact, $xml, $Utf8)
Save-State ([pscustomobject]@{ type = 'scheduled_task'; exists = $true; enabled = [bool]$t.Settings.Enabled; state = $t.State.ToString(); xml = $xml }) $A.state_path
return @{ exists = $true; state = $t.State.ToString() }
`;

const RESTORE_TASK = TASK_NAMES + String.raw`
$S = Read-Json $A.before_path
$changed = 0
$t = Get-Task
if (-not $S.exists) {
  # A snapshot taken without administrator rights cannot see every task, so
  # with them it is no proof that this task was not there before the change.
  if ($t -and $Elevated -and $A.before_elevated -eq $false) {
    throw "The before snapshot of $($A.path) was taken without administrator rights, which cannot see every task, so it does not prove the task did not exist. Wingman did not delete it; delete it by hand if this change created it."
  }
  if ($t) { $t | Unregister-ScheduledTask -Confirm:$false; $changed++ }
  return @{ changed = $changed }
}
# Enabled is part of the exported XML, so it is put back first: a task that
# was only disabled or enabled then matches its XML again and is not
# registered from it, which fails for a task that runs with a stored password.
$changed += Set-TaskEnabled ([bool]$S.enabled)
$xml = if (Get-Task) { Export-Task } else { '' }
if ($xml -ne $S.xml) {
  Register-ScheduledTask -Xml ([string]$S.xml) -TaskPath $TaskPath -TaskName $TaskName -Force | Out-Null; $changed++
  $changed += Set-TaskEnabled ([bool]$S.enabled)
}
return @{ changed = $changed }
`;

// ---------------------------------------------------------------------------
// Firewall rules

const FIREWALL_HELPERS = String.raw`
# -Name and -DisplayName match as patterns, so the name is escaped; a rule
# that is changed or removed is passed as the object found here.
function Find-Rule([string]$Name) {
  $literal = ConvertTo-LiteralPattern $Name
  $r = @(Get-NetFirewallRule -Name $literal -ErrorAction SilentlyContinue)
  if (-not $r.Count) { $r = @(Get-NetFirewallRule -DisplayName $literal -ErrorAction SilentlyContinue) }
  if ($r.Count -gt 1) { throw "More than one firewall rule has the display name '$Name'; use the rule's Name instead." }
  if ($r.Count) { return $r[0] }
}
# Everything a rule and its filters hold, as text, lists of text and
# booleans, so two states compare field by field.
function Get-RuleState($r) {
  $pf = $r | Get-NetFirewallPortFilter
  $af = $r | Get-NetFirewallAddressFilter
  $apf = $r | Get-NetFirewallApplicationFilter
  $sf = $r | Get-NetFirewallServiceFilter
  $itf = $r | Get-NetFirewallInterfaceTypeFilter
  $iaf = $r | Get-NetFirewallInterfaceFilter
  $sec = $r | Get-NetFirewallSecurityFilter
  [pscustomobject]@{ type = 'firewall_rule'; exists = $true; name = $r.Name; display_name = $r.DisplayName; description = [string]$r.Description;
    group = [string]$r.Group; enabled = [string]$r.Enabled; direction = [string]$r.Direction; action = [string]$r.Action; profile = [string]$r.Profile;
    program = [string]$apf.Program; service = [string]$sf.Service; protocol = [string]$pf.Protocol;
    local_port = [string[]]@($pf.LocalPort); remote_port = [string[]]@($pf.RemotePort);
    local_address = [string[]]@($af.LocalAddress); remote_address = [string[]]@($af.RemoteAddress);
    icmp_type = [string[]]@($pf.IcmpType); dynamic_target = [string]$pf.DynamicTarget; package = [string]$apf.Package;
    edge_traversal = [string]$r.EdgeTraversalPolicy; interface_type = [string]$itf.InterfaceType; interface_alias = [string[]]@($iaf.InterfaceAlias);
    authentication = [string]$sec.Authentication; encryption = [string]$sec.Encryption; override_block_rules = [bool]$sec.OverrideBlockRules;
    local_user = [string]$sec.LocalUser; remote_user = [string]$sec.RemoteUser; remote_machine = [string]$sec.RemoteMachine;
    loose_source_mapping = [bool]$r.LooseSourceMapping; local_only_mapping = [bool]$r.LocalOnlyMapping; owner = [string]$r.Owner;
    platform = [string[]]@($r.Platform) }
}
# The Set-NetFirewallRule parameters that put a rule back to the before state
# $S: only the fields that differ from $now, the rule's current state. With
# $now = $null the rule is gone and these are New-NetFirewallRule parameters:
# everything recorded except what is empty, "Any" or false, which a new rule
# has anyway. A field $S does not have (an older Wingman recorded fewer) is
# left alone.
function Get-RuleChanges($S, $now) {
  $parameters = [ordered]@{ description = 'Description'; enabled = 'Enabled'; direction = 'Direction'; action = 'Action'; profile = 'Profile';
    edge_traversal = 'EdgeTraversalPolicy'; loose_source_mapping = 'LooseSourceMapping'; local_only_mapping = 'LocalOnlyMapping'; owner = 'Owner';
    platform = 'Platform'; program = 'Program'; package = 'Package'; service = 'Service'; local_address = 'LocalAddress'; remote_address = 'RemoteAddress';
    interface_type = 'InterfaceType'; interface_alias = 'InterfaceAlias'; authentication = 'Authentication'; encryption = 'Encryption';
    override_block_rules = 'OverrideBlockRules'; local_user = 'LocalUser'; remote_user = 'RemoteUser'; remote_machine = 'RemoteMachine';
    dynamic_target = 'DynamicTarget' }
  $lists = 'platform', 'local_address', 'remote_address', 'interface_alias'
  $text = { param($value) @($value | ForEach-Object { [string]$_ }) -join ',' }
  $differs = { param($field) $S.PSObject.Properties[$field] -and (-not $now -or (& $text $S.$field) -ne (& $text $now.$field)) }
  $set = @{}
  foreach ($field in $parameters.Keys) {
    if (-not (& $differs $field)) { continue }
    $value = $S.$field
    $name = $parameters[$field]
    if ($value -is [bool]) { if ($now -or $value) { $set[$name] = $value } }
    elseif (-not $now -and (& $text $value) -in '', 'Any') { continue }
    elseif ($lists -contains $field) { $set[$name] = [string[]]@($value) }
    else { $set[$name] = [string]$value }
  }
  # Protocol, ports and ICMP types are one setting: ports need TCP or UDP.
  $protocol = [string]$S.protocol
  $portsDiffer = @('protocol', 'local_port', 'remote_port', 'icmp_type' | Where-Object { & $differs $_ }).Count -gt 0
  if ($portsDiffer -and ($now -or $protocol -ne 'Any')) {
    $set.Protocol = $protocol
    if ($protocol -in 'TCP', 'UDP') { $set.LocalPort = [string[]]@($S.local_port); $set.RemotePort = [string[]]@($S.remote_port) }
    elseif ($protocol -like 'ICMP*' -and $S.PSObject.Properties['icmp_type']) { $set.IcmpType = [string[]]@($S.icmp_type) }
  }
  return $set
}
`;

const SNAPSHOT_FIREWALL = String.raw`
$r = Find-Rule $A.name
if (-not $r) {
  Save-State ([pscustomobject]@{ type = 'firewall_rule'; exists = $false }) $A.state_path
  return @{ exists = $false }
}
$state = Get-RuleState $r
Save-State $state $A.state_path
Save-Json $state $A.artifact
return @{ exists = $true; enabled = $state.enabled; action = $state.action }
`;

const RESTORE_FIREWALL = String.raw`
$S = Read-Json $A.before_path
$changed = 0
$r = if ($S.exists) { Find-Rule ([string]$S.name) } else { Find-Rule $A.name }
if (-not $S.exists) {
  if ($r) { $r | Remove-NetFirewallRule; $changed++ }
  return @{ changed = $changed }
}
if (-not $r) {
  $new = @{ Name = [string]$S.name; DisplayName = [string]$S.display_name }
  if ($S.group) { $new.Group = [string]$S.group }
  $set = Get-RuleChanges $S $null
  New-NetFirewallRule @new @set | Out-Null
  return @{ changed = 1 }
}
# A description the rule did not have before is set back to empty, like any
# other field that differs.
$set = Get-RuleChanges $S (Get-RuleState $r)
if ($r.DisplayName -ne $S.display_name) { $set.NewDisplayName = [string]$S.display_name }
if ($set.Count) { $r | Set-NetFirewallRule @set; $changed++ }
return @{ changed = $changed }
`;

// ---------------------------------------------------------------------------
// Local security policy (secedit) and audit policy (auditpol)

const SNAPSHOT_POLICY = String.raw`
if (-not $Elevated) {
  Save-State ([pscustomobject]@{ type = 'local_policy'; available = $false; needs_admin = $true }) $A.state_path
  return @{ needs_admin = $true }
}
$inf = $A.artifact + '.inf'; $csv = $A.artifact + '.csv'
Assert-Native (Invoke-Native 'secedit.exe' @('/export', '/cfg', $inf, '/areas', 'SECURITYPOLICY', 'USER_RIGHTS', '/quiet')) 'secedit /export'
$policy = [ordered]@{}; $section = ''
foreach ($line in Get-Content -LiteralPath $inf) {
  if ($line -match '^\s*\[(.+)\]\s*$') { $section = $Matches[1] }
  elseif ($section -notin 'Unicode', 'Version' -and $line -match '^\s*([^=]+?)\s*=\s*(.*)$') { $policy["$section/$($Matches[1])"] = $Matches[2].Trim() }
}
$audit = [ordered]@{}; $auditError = ''
$r = Invoke-Native 'auditpol.exe' @('/backup', "/file:$csv")
if ($r.code -eq 0) { foreach ($row in Import-Csv -LiteralPath $csv) { if ($row.Subcategory) { $audit[[string]$row.Subcategory] = [string]$row.'Setting Value' } } }
else { $auditError = ($r.err + ' ' + $r.out).Trim() }
Save-State ([pscustomobject]@{ type = 'local_policy'; available = $true; policy = $policy; audit = $audit; audit_error = $auditError }) $A.state_path
return @{ settings = $policy.Count; audit = $audit.Count }
`;

const RESTORE_POLICY = String.raw`
if (-not $Elevated) { throw 'Restoring local security policy needs Wingman to run as administrator.' }
$db = Join-Path $env:TEMP ('wingman-' + [guid]::NewGuid().ToString('n') + '.sdb')
try {
  Assert-Native (Invoke-Native 'secedit.exe' @('/configure', '/db', $db, '/cfg', ($A.before_artifact + '.inf'), '/areas', 'SECURITYPOLICY', 'USER_RIGHTS', '/quiet')) 'secedit /configure'
} finally { Remove-Item -LiteralPath $db, ($db -replace 'sdb$', 'jfm') -Force -ErrorAction SilentlyContinue }
if (Test-Path -LiteralPath ($A.before_artifact + '.csv')) { Assert-Native (Invoke-Native 'auditpol.exe' @('/restore', ('/file:' + $A.before_artifact + '.csv'))) 'auditpol /restore' }
return @{ changed = 1; notes = @('secedit applies the settings exported before the change; settings that were undefined then are not cleared, and domain Group Policy can override local policy.') }
`;

// ---------------------------------------------------------------------------
// Windows features. Windows PowerShell 5.1 on Server: ServerManager
// (Get-WindowsFeature, role names such as Web-Server); otherwise DISM
// optional features (IIS-WebServerRole). ServerManager is a Windows
// PowerShell module: PowerShell 7 can only load it through the compatibility
// layer, which starts powershell.exe (blocked by policy on some machines),
// and its -SkipEditionCheck import does not work. So under PowerShell 7 only
// DISM is used, its module imported in this process (-SkipEditionCheck: never
// the compatibility layer), and a snapshot records which kind it read, so a
// restore changes the feature the same way or says why it cannot.

const FEATURE_HELPERS = String.raw`
function Import-EdithDism {
  if ($EdithCore) { Import-Module Dism -SkipEditionCheck -ErrorAction Stop }
}
function Get-FeatureState([string]$Name, [string]$Kind = '') {
  if ($Kind -eq 'server' -and $EdithCore) {
    throw "The before snapshot read $Name through ServerManager (Get-WindowsFeature) in Windows PowerShell 5.1. This PowerShell 7 cannot use ServerManager without starting Windows PowerShell, so the feature was left unchanged. Restore it from Windows PowerShell 5.1 (on a remote host, set its endpoint to Microsoft.PowerShell) or with Install-WindowsFeature / Uninstall-WindowsFeature."
  }
  if ($Kind -ne 'optional' -and -not $EdithCore -and (Get-Command Get-WindowsFeature -ErrorAction SilentlyContinue)) {
    $f = Get-WindowsFeature -Name $Name -ErrorAction SilentlyContinue
    if ($f) { return [pscustomobject]@{ kind = 'server'; state = [string]$f.InstallState } }
  }
  if (-not $Elevated) { return [pscustomobject]@{ kind = ''; needs_admin = $true } }
  Import-EdithDism
  $f = Get-WindowsOptionalFeature -Online -FeatureName $Name -ErrorAction SilentlyContinue
  if ($f) { return [pscustomobject]@{ kind = 'optional'; state = [string]$f.State } }
  if ($EdithCore) { throw "No Windows optional feature is named $Name. Under PowerShell 7 Wingman reads Windows features through DISM, which names them differently from Server Manager (IIS-WebServerRole, not Web-Server): use the DISM name (Get-WindowsOptionalFeature -Online lists them)." }
  throw "No Windows feature is named $Name."
}
`;

const SNAPSHOT_FEATURE = String.raw`
$f = Get-FeatureState $A.name
if ($f.needs_admin) {
  Save-State ([pscustomobject]@{ type = 'windows_feature'; available = $false; needs_admin = $true }) $A.state_path
  return @{ needs_admin = $true }
}
Save-State ([pscustomobject]@{ type = 'windows_feature'; exists = $true; kind = $f.kind; state = $f.state }) $A.state_path
return @{ state = $f.state; kind = $f.kind }
`;

const RESTORE_FEATURE = String.raw`
$S = Read-Json $A.before_path
# The way the before snapshot read the feature (ServerManager or DISM) is
# the way it is compared and changed back.
$f = Get-FeatureState $A.name ([string]$S.kind)
if ($f.needs_admin) { throw 'Changing Windows features needs Wingman to run as administrator.' }
# ServerManager and DISM name states differently (Installed, Enabled): a
# state read one way is never applied the other way.
if ($S.kind -and $f.kind -ne $S.kind) { throw "The before snapshot read $($A.name) through $(if ($S.kind -eq 'server') { 'ServerManager' } else { 'DISM' }), which this PowerShell cannot do the same way now; the feature was left unchanged." }
if ($f.state -eq $S.state) { return @{ changed = 0 } }
if ($f.kind -eq 'server') {
  if ($S.state -eq 'Installed') { Install-WindowsFeature -Name $A.name | Out-Null } else { Uninstall-WindowsFeature -Name $A.name | Out-Null }
} else {
  Import-EdithDism
  if ($S.state -eq 'Enabled') { Enable-WindowsOptionalFeature -Online -FeatureName $A.name -NoRestart | Out-Null } else { Disable-WindowsOptionalFeature -Online -FeatureName $A.name -NoRestart | Out-Null }
}
return @{ changed = 1; notes = @('A restart may be needed before the feature state settles.') }
`;

// ---------------------------------------------------------------------------
// Custom targets: the model's read_command, output stored as text.

const SNAPSHOT_CUSTOM = String.raw`
$text = & {
  $ErrorActionPreference = 'Continue'
  try { & ([ScriptBlock]::Create([string]$A.read_command)) *>&1 | Out-String -Width 4096 }
  catch { 'Wingman: read_command failed: ' + $_.Exception.Message }
}
$text = [string]$text
[IO.File]::WriteAllText($A.artifact, $text, $Utf8)
$truncated = $text.Length -gt 1000000
if ($truncated) { $text = $text.Substring(0, 1000000) }
Save-State ([pscustomobject]@{ type = 'custom'; exists = $true; output = $text; truncated = $truncated }) $A.state_path
return @{ chars = $text.Length }
`;

// Keyed by the target types of src/change-targets.js. helpers: the helper
// blocks a type's programs use, each defined once per program.
export const PROGRAMS = {
  registry: { helpers: [REGISTRY_HELPERS], snapshot: SNAPSHOT_REGISTRY, restore: RESTORE_REGISTRY },
  service: { helpers: [REGISTRY_HELPERS, SERVICE_HELPERS], snapshot: SNAPSHOT_SERVICE, restore: RESTORE_SERVICE },
  file: { helpers: [], snapshot: SNAPSHOT_FILE, restore: RESTORE_FILE },
  scheduled_task: { helpers: [TASK_HELPERS], snapshot: SNAPSHOT_TASK, restore: RESTORE_TASK },
  firewall_rule: { helpers: [FIREWALL_HELPERS], snapshot: SNAPSHOT_FIREWALL, restore: RESTORE_FIREWALL },
  local_policy: { helpers: [], snapshot: SNAPSHOT_POLICY, restore: RESTORE_POLICY },
  windows_feature: { helpers: [FEATURE_HELPERS], snapshot: SNAPSHOT_FEATURE, restore: RESTORE_FEATURE },
  custom: { helpers: [], snapshot: SNAPSHOT_CUSTOM, restore: null },
};

// The body of a type's snapshot or restore program, or throws.
function programBody(kind, type) {
  const body = Object.hasOwn(PROGRAMS, type) ? PROGRAMS[type][kind] : null;
  if (!body) throw new Error(`There is no ${kind} program for ${type} targets.`);
  return body;
}

// Each target in its own function (Invoke-EdithTarget_<type>), its own try,
// and its own reply line.
const TARGET_LOOP = String.raw`
foreach ($__item in @($A.items)) {
  try {
    $Result = & ('Invoke-EdithTarget_' + $__item.type) (Resolve-EdithRoot $__item.args)
    ${psReplyStatement("@{ index = $__item.index; ok = $true; result = $Result }")}
  } catch {
    ${psReplyStatement("@{ index = $__item.index; ok = $false; error = $_.Exception.Message }")}
  }
}
`;

// One program that runs `kind` ("snapshot" or "restore") for each of `items`
// ([{ index, type, args }]) in their order.
export function targetsProgram(kind, items) {
  const types = [...new Set(items.map((item) => item.type))];
  const functions = types.map((type) => `function Invoke-EdithTarget_${type} {\n  param($A)\n${programBody(kind, type)}\n}\n`).join("");
  const helpers = [...new Set(types.flatMap((type) => PROGRAMS[type].helpers))].join("");
  const payload = { items: items.map(({ index, type, args }) => ({ index, type, args })) };
  return PRELUDE.replace("__ARGS__", () => psEmbeddedText(JSON.stringify(payload))) + helpers + functions + TARGET_LOOP;
}

export const ELEVATION_PROGRAM = buildProgram("return [bool]$Elevated", {});
