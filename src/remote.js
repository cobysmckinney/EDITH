// Running commands on inventory hosts (run_remote, host_test) and the safety
// assessment for remote commands.
//
// WinRM: one script runs in the chat's persistent PowerShell session
// (ps-session.js). PSSessions are cached there in $global:EdithRemoteSessions
// per host, reused by later calls, and recreated when broken or when the
// host's connection settings or its stored credential changed. Commands run with Invoke-Command -AsJob
// per host, at most `parallel` at once, each with its own timeout. Stored
// credentials are loaded inside PowerShell with Import-Clixml by path and
// never printed. Results come back through a private JSON file.
//
// The PowerShell a WinRM host runs is its remoting endpoint (the host's
// `endpoint`, src/hosts.js): "auto" opens PowerShell 7's "PowerShell.7" and
// falls back to Windows PowerShell 5.1's "Microsoft.PowerShell" only when the
// host has no PowerShell.7 configuration (nothing has run then). Sessions are
// cached per endpoint choice, and every result says which endpoint and
// edition ran. Commands may meet either edition, so what Wingman generates
// for them stays valid on both.
//
// SSH: ssh.exe/ssh (OpenSSH client) with BatchMode=yes (key auth only, never
// a password prompt), an argument array (no local shell), a validated address
// after "--", and the command quoted for the remote bash (Linux) or passed
// as -EncodedCommand to pwsh or powershell (Windows OpenSSH; the host's
// `shell`, "auto" preferring pwsh).
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { removeTreeSync } from "./core/remove-tree.js";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifyCommand, classifyParsedCommands, mergeFindings } from "./command-safety.js";
import { parsePowerShell, formatParseErrors, syntaxErrorsFor } from "./script-check.js";
import { readOnlyCommandProblem, parsedReadOnlyProblem, bashReadOnlyProblem, READ_ONLY_PARSE } from "./read-only-commands.js";
import { encodePowerShellCommand, validateShellCommand } from "./shell.js";
import { MAX_SHELL_TIMEOUT_MS, MAX_INTERNAL_TIMEOUT_MS } from "./constants.js";
import { isValidAddress, resolveTargets, readHosts, isLocalHostName } from "./hosts.js";
import { connectionLabel } from "./remote-approval.js";
import { credentialPath, credentialStamp } from "./credentials.js";
import { runPowerShellJson, PS_JSON_READER, PS_PLAIN_TEXT } from "./powershell-json.js";
import { psQuote, psEmbeddedText } from "./powershell-quote.js";
import { recordDiagnostic } from "./diagnostics.js";
import { mapLimit } from "./map-limit.js";
import { chatPowerShellSession } from "./ps-session.js";
import { refuseLiveRemoteUnderTests } from "./test-remote-guard.js";

const DEFAULT_REMOTE_TIMEOUT_MS = 60_000;
const DEFAULT_PARALLEL = 8;
export const MAX_PARALLEL = 32;
export const FANOUT_ASK_THRESHOLD = 10;
const OPEN_TIMEOUT_MS = 15_000;
const MAX_HOST_OUTPUT_CHARS = 2_000_000;
const RESULT_TABLE_BUDGET = 36_000;

// ---------------------------------------------------------------------------
// Arguments

function normalizeRemoteTimeout(value) {
  if (value === undefined || value === null) return DEFAULT_REMOTE_TIMEOUT_MS;
  if (!Number.isFinite(value) || value <= 0) throw new Error("timeout_ms must be a positive number of milliseconds.");
  return Math.min(Math.round(value), MAX_SHELL_TIMEOUT_MS);
}

function normalizeParallel(value) {
  if (value === undefined || value === null) return DEFAULT_PARALLEL;
  if (!Number.isInteger(value) || value < 1 || value > MAX_PARALLEL) throw new Error(`parallel must be an integer 1-${MAX_PARALLEL}.`);
  return value;
}

function remoteShell(host) {
  return host.transport === "ssh" && host.os === "linux" ? "bash" : "powershell";
}

const names = (hosts) => hosts.map((host) => host.name).join(", ");

// The approval-time assessment of a run_remote call:
//   { blocked }                                  refused; nothing runs
//   { findings, readOnly, policy, targets }      findings = risk (asks),
//                                                policy = reasons that force a prompt
// read_only hosts refuse risky or possibly mutating commands; unattended
// runs only run read-only commands; production hosts and fan-out above
// FANOUT_ASK_THRESHOLD always ask in interactive runs.
// The PowerShell version a remote command must parse in: 7 only when every
// PowerShell host is pinned to PowerShell 7 (a WinRM "PowerShell.7" endpoint
// or an SSH "pwsh" shell); "auto" may land on Windows PowerShell 5.1.
export function remoteSyntaxTarget(targets) {
  const powershell = targets.filter((host) => remoteShell(host) === "powershell");
  const pinned7 = (host) => host.endpoint === "PowerShell.7" || host.shell === "pwsh";
  return powershell.length && powershell.every(pinned7) ? "7" : "5.1";
}

export async function assessRemoteCommand(args = {}, { headless = false, signal, hosts, parse = parsePowerShell } = {}) {
  const refuse = (error) => ({ blocked: { error, not_executed: true } });
  let targets;
  let command;
  try {
    targets = resolveTargets(args.hosts, hosts ?? readHosts());
    command = validateShellCommand(args.command);
  } catch (error) { return refuse(`Not executed: ${error.message}`); }
  const shells = new Set(targets.map(remoteShell));
  const findings = [];
  for (const shell of shells) mergeFindings(findings, classifyCommand(command, { shell }).findings);
  const problems = [];
  const suffix = "Only read-only commands may run here.";
  if (shells.has("powershell")) {
    let parsed = null;
    try { parsed = await parse(command, { signal, ...READ_ONLY_PARSE }); } catch (error) { if (signal?.aborted) throw error; }
    const errors = parsed?.available ? syntaxErrorsFor(parsed, remoteSyntaxTarget(targets)) : [];
    if (errors.length) {
      return refuse(`Not executed: the PowerShell command has ${errors.length} syntax error${errors.length === 1 ? "" : "s"} (${formatParseErrors(errors).join("; ")}). Fix the syntax and try again; remote hosts may run Windows PowerShell 5.1 or PowerShell 7 (each result names the edition), so use syntax valid in both.`);
    }
    if (parsed?.available) {
      mergeFindings(findings, classifyParsedCommands(parsed).findings);
      problems.push(readOnlyCommandProblem(command, suffix), parsedReadOnlyProblem(parsed, suffix));
    } else {
      problems.push(readOnlyCommandProblem(command, suffix), `Refused: Wingman could not parse the command to confirm it is read-only. ${suffix}`);
    }
  }
  if (shells.has("bash")) problems.push(bashReadOnlyProblem(command, suffix));
  const readOnlyProblem = problems.find(Boolean) ?? null;
  const readOnly = !findings.length && !readOnlyProblem;
  const view = {
    count: targets.length,
    hosts: targets.slice(0, 100).map((host) => ({ name: host.name, transport: host.transport, production: host.production, read_only: host.read_only,
      destination: `${host.address} · ${connectionLabel(host)}` })),
  };
  const protectedHosts = targets.filter((host) => host.read_only);
  if (protectedHosts.length && !readOnly) {
    const reason = findings.length ? `the safety classifier flagged it (${findings.map((finding) => finding.label).join("; ")})` : readOnlyProblem.replace(/^Refused: /, "");
    return refuse(`Not executed: ${names(protectedHosts)} ${protectedHosts.length === 1 ? "is" : "are"} marked read-only, and this command is not read-only: ${reason} Do not retry a variant; ask the user if the change is intended (they can clear read_only with host_update).`);
  }
  if (headless && !readOnly) {
    return refuse("Not executed: unattended (scheduled) runs may only run read-only commands on remote hosts, and this command is not read-only. "
      + "Tell the user so they can run it in an interactive Wingman session.");
  }
  const reasons = [];
  const production = targets.filter((host) => host.production);
  if (production.length) reasons.push(`production host${production.length === 1 ? "" : "s"}: ${names(production.slice(0, 20))}${production.length > 20 ? ` +${production.length - 20}` : ""}`);
  if (targets.length > FANOUT_ASK_THRESHOLD) reasons.push(`fan-out to ${targets.length} hosts (more than ${FANOUT_ASK_THRESHOLD})`);
  // Unattended read-only runs (monitoring) go ahead; nobody could answer.
  const policy = reasons.length && !headless ? { reasons } : null;
  return { findings, readOnly, readOnlyProblem, policy, targets: { ...view, ...(reasons.length ? { reasons } : {}) } };
}

// ---------------------------------------------------------------------------
// WinRM (persistent session)


// Runs on the remote host: the command's output as text, exit code and
// whether errors were written. ErrorActionPreference Continue keeps the
// output of a command that writes non-terminating errors.
const REMOTE_COMMAND_BLOCK = String.raw`
param($__edithCommand, $__edithData)
$ErrorActionPreference = 'Continue'
$ProgressPreference = 'SilentlyContinue'
__PLAIN_TEXT__
$global:LASTEXITCODE = 0
$__fatal = $null
$__items = @()
try {
  if ($__edithData) { $__items = @(& ([scriptblock]::Create($__edithCommand)) $__edithData 2>&1) }
  else { $__items = @(& ([scriptblock]::Create($__edithCommand)) 2>&1) }
} catch { $__fatal = $_.ToString() }
$__errorCount = @($__items | Where-Object { $_ -is [System.Management.Automation.ErrorRecord] }).Count
$__text = [string]($__items | Out-String -Width 400)
$__truncated = $false
if ($__text.Length -gt __LIMIT__) { $__text = $__text.Substring(0, __LIMIT__); $__truncated = $true }
$__code = 0
if ($LASTEXITCODE) { $__code = [int]$LASTEXITCODE } elseif ($__fatal) { $__code = 1 }
[pscustomobject]@{ edith_result = 1; output = $__text; exit_code = $__code; had_errors = [bool](($__errorCount -gt 0) -or $__fatal); error = $__fatal; output_truncated = $__truncated;
  ps_edition = [string]$PSVersionTable.PSEdition; ps_version = [string]$PSVersionTable.PSVersion }
`.replaceAll("__LIMIT__", String(MAX_HOST_OUTPUT_CHARS)).replace("__PLAIN_TEXT__", PS_PLAIN_TEXT);

// The endpoints a host's `endpoint` choice tries, in order.
export function winRmEndpoints(choice) {
  return !choice || choice === "auto" ? ["PowerShell.7", "Microsoft.PowerShell"] : [choice];
}

// Defines Test-EdithMissingEndpoint: whether a connection error says the host
// has no session configuration of that name ("Cannot find the PowerShell.7
// session configuration", "The resource URI ... PowerShell.7 was not found").
// Only then does "auto" try the next endpoint: nothing has run on the host.
const MISSING_ENDPOINT_TEST = String.raw`
function Test-EdithMissingEndpoint($Failure, [string]$Name) {
  if ($null -eq $Failure) { return $false }
  $edithText = [string]$Failure
  if ($Failure.Exception) { $edithText += ' ' + [string]$Failure.Exception.Message }
  return ($edithText -match [regex]::Escape($Name)) -and ($edithText -match 'cannot find|not found|could not find|InvalidResourceUri|resource URI')
}
`;

// The script run in the chat's PowerShell session. `spec` carries no
// secrets: credential files are referenced by path.
function buildWinRmScript(spec) {
  return String.raw`
${PS_JSON_READER}
${MISSING_ENDPOINT_TEST}
$__spec = ConvertFrom-EdithJson (${psEmbeddedText(JSON.stringify(spec))})
$__utf8 = New-Object System.Text.UTF8Encoding $false
if ($null -eq $global:EdithRemoteSessions) { $global:EdithRemoteSessions = @{} }
if ($null -eq $global:EdithRemoteSessionKeys) { $global:EdithRemoteSessionKeys = @{} }
$__results = [ordered]@{}
$__toCreate = New-Object System.Collections.ArrayList
$__running = @{}
$__queue = New-Object System.Collections.Queue
# Each host's result is saved to its own file (host-<index>.json) whenever it
# changes, so a run stopped from outside still reports the hosts that finished.
$__index = @{}
$__i = 0
foreach ($__h in @($__spec.hosts)) { $__index[[string]$__h.name] = $__i; $__i++ }
function Save-EdithHostResult([string]$Name) {
  $__file = Join-Path ([string]$__spec.result_dir) ('host-' + [string]$__index[$Name] + '.json')
  [System.IO.File]::WriteAllText($__file, (ConvertTo-Json -InputObject $__results[$Name] -Depth 4 -Compress), $__utf8)
}
try {
  foreach ($__h in @($__spec.hosts)) {
    $__r = @{ host = [string]$__h.name; session = 'reused' }
    $__results[[string]$__h.name] = $__r
    $__s = $global:EdithRemoteSessions[[string]$__h.name]
    if ($null -ne $__s) {
      $__healthy = ([string]$__s.State -eq 'Opened') -and ([string]$__s.Availability -eq 'Available') -and ($global:EdithRemoteSessionKeys[[string]$__h.name] -eq [string]$__h.key)
      if (-not $__healthy) {
        try { Remove-PSSession -Session $__s -ErrorAction SilentlyContinue } catch { }
        $global:EdithRemoteSessions.Remove([string]$__h.name)
        $__r.session = 'recreated'
        $__s = $null
      } else { $__r.endpoint = [string]$__s.ConfigurationName }
    }
    if ($null -eq $__s) {
      if ($__r.session -ne 'recreated') { $__r.session = 'created' }
      [void]$__toCreate.Add($__h)
    }
  }
  $__option = New-PSSessionOption -OpenTimeout ([int]$__spec.open_timeout_ms) -CancelTimeout 5000
  foreach ($__group in @($__toCreate | Group-Object -Property { [string]$_.port + '|' + [string]$_.use_ssl + '|' + [string]$_.credential_path + '|' + (@($_.endpoints) -join ',') })) {
    $__first = $__group.Group[0]
    $__credential = $null
    $__credentialFailed = $false
    if ($__first.credential_path) {
      try { $__credential = Import-Clixml -LiteralPath ([string]$__first.credential_path) }
      catch { $__credentialFailed = $true }
    }
    if ($__credentialFailed) {
      foreach ($__h in $__group.Group) { $__results[[string]$__h.name].error = 'The stored credential could not be loaded; set it again with host_credential_set.'; $__results[[string]$__h.name].connect_failed = $true }
      continue
    }
    # Each endpoint in turn; a host goes on to the next one only when it has
    # no session configuration of this name.
    $__endpoints = @($__first.endpoints)
    $__pending = @($__group.Group)
    for ($__n = 0; $__n -lt $__endpoints.Count -and $__pending.Count -gt 0; $__n++) {
      $__endpoint = [string]$__endpoints[$__n]
      $__p = @{ ComputerName = [string[]]@($__pending | ForEach-Object { [string]$_.address } | Select-Object -Unique); ConfigurationName = $__endpoint; SessionOption = $__option; ThrottleLimit = [int]$__spec.parallel; ErrorAction = 'SilentlyContinue'; ErrorVariable = '__connectErrors' }
      if ($__first.port) { $__p.Port = [int]$__first.port }
      if ($__first.use_ssl) { $__p.UseSSL = $true }
      if ($null -ne $__credential) { $__p.Credential = $__credential }
      $__connectErrors = $null
      $__created = @(New-PSSession @__p)
      $__p = $null
      $__next = @()
      foreach ($__h in $__pending) {
        $__s = $__created | Where-Object { [string]$_.ComputerName -eq [string]$__h.address } | Select-Object -First 1
        if ($null -ne $__s) {
          $global:EdithRemoteSessions[[string]$__h.name] = $__s
          $global:EdithRemoteSessionKeys[[string]$__h.name] = [string]$__h.key
          $__results[[string]$__h.name].endpoint = $__endpoint
        } else {
          $__e = @($__connectErrors) | Where-Object { $null -ne $_ -and ($_.ToString() -like ('*' + [string]$__h.address + '*') -or [string]$_.TargetObject -eq [string]$__h.address) } | Select-Object -First 1
          if ($null -eq $__e -and @($__connectErrors).Count -eq 1) { $__e = @($__connectErrors)[0] }
          if ($__n -lt $__endpoints.Count - 1 -and (Test-EdithMissingEndpoint $__e $__endpoint)) { $__next += $__h; continue }
          $__results[[string]$__h.name].error = if ($null -ne $__e) { 'Could not connect: ' + $__e.ToString() } else { 'Could not connect.' }
          $__results[[string]$__h.name].connect_failed = $true
        }
      }
      $__pending = $__next
    }
    $__credential = $null
  }
  $__block = [scriptblock]::Create(${psEmbeddedText(REMOTE_COMMAND_BLOCK)})
  foreach ($__h in @($__spec.hosts)) {
    if (-not $__results[[string]$__h.name].error) { $__queue.Enqueue($__h) }
    Save-EdithHostResult ([string]$__h.name)
  }
  $__timeout = [double]$__spec.timeout_ms
  while ($__queue.Count -gt 0 -or $__running.Count -gt 0) {
    while ($__queue.Count -gt 0 -and $__running.Count -lt [int]$__spec.parallel) {
      $__h = $__queue.Dequeue()
      try {
        $__job = Invoke-Command -Session $global:EdithRemoteSessions[[string]$__h.name] -ScriptBlock $__block -ArgumentList ([string]$__spec.command), ([string]$__spec.data) -AsJob -ErrorAction Stop
        $__running[$__job.Id] = @{ name = [string]$__h.name; job = $__job; started = [DateTime]::UtcNow }
        $__results[[string]$__h.name].started = $true
      } catch {
        $__results[[string]$__h.name].error = 'Could not start the command: ' + $_.Exception.Message
        $__results[[string]$__h.name].duration_ms = 0
      }
      Save-EdithHostResult ([string]$__h.name)
    }
    if ($__running.Count -eq 0) { continue }
    [void](Wait-Job -Job @($__running.Values | ForEach-Object { $_.job }) -Any -Timeout 1)
    foreach ($__id in @($__running.Keys)) {
      $__entry = $__running[$__id]
      $__job = $__entry.job
      $__r = $__results[$__entry.name]
      $__elapsed = ([DateTime]::UtcNow - $__entry.started).TotalMilliseconds
      $__finished = @('Completed', 'Failed', 'Stopped') -contains [string]$__job.State
      if (-not $__finished -and $__elapsed -lt $__timeout) { continue }
      $__r.duration_ms = [int]$__elapsed
      if (-not $__finished) {
        $__r.timed_out = $true
        $__r.error = 'Timed out after ' + [int]$__timeout + ' ms; the remote command was stopped.'
        Stop-Job -Job $__job -ErrorAction SilentlyContinue
      } else {
        $__jobErrors = $null
        try {
          $__out = @(Receive-Job -Job $__job -ErrorAction SilentlyContinue -ErrorVariable __jobErrors)
        } catch {
          # A local job store error can terminate Receive-Job even with
          # SilentlyContinue. It does not mean the user stopped the run.
          $__out = @()
          $__r.outcome_unknown = $true
          $__jobErrors = 'Wingman could not read the WinRM result. The command may have run. Check the host before retrying.'
        }
        $__value = $__out | Where-Object { $null -ne $_ -and $null -ne $_.PSObject.Properties['edith_result'] } | Select-Object -Last 1
        if ($null -ne $__value) {
          $__r.output = [string]$__value.output
          $__r.exit_code = [int]$__value.exit_code
          if ($__value.ps_edition) { $__r.ps_edition = [string]$__value.ps_edition; $__r.ps_version = [string]$__value.ps_version }
          $__r.had_errors = [bool]$__value.had_errors
          if ($__value.error) { $__r.error = [string]$__value.error }
          if ($__value.output_truncated) { $__r.output_truncated = $true }
        } else {
          $__r.outcome_unknown = $true
          $__reason = $null
          foreach ($__child in @($__job.ChildJobs)) { if ($null -ne $__child.JobStateInfo.Reason) { $__reason = $__child.JobStateInfo.Reason.Message } }
          if (-not $__reason -and $null -ne $__job.JobStateInfo.Reason) { $__reason = $__job.JobStateInfo.Reason.Message }
          if (-not $__reason -and $__jobErrors) { $__reason = (@($__jobErrors) | Select-Object -First 1).ToString() }
          $__r.error = if ($__reason) { [string]$__reason } else { 'The remote command ended without a result.' }
          $__s = $global:EdithRemoteSessions[$__entry.name]
          if ($null -ne $__s -and ([string]$__s.State -ne 'Opened' -or [string]$__s.Availability -ne 'Available')) {
            try { Remove-PSSession -Session $__s -ErrorAction SilentlyContinue } catch { }
            $global:EdithRemoteSessions.Remove($__entry.name)
            $__r.session_broken = $true
          }
        }
      }
      Remove-Job -Job $__job -Force -ErrorAction SilentlyContinue
      $__running.Remove($__id)
      Save-EdithHostResult $__entry.name
    }
  }
} finally {
  foreach ($__entry in @($__running.Values)) {
    Stop-Job -Job $__entry.job -ErrorAction SilentlyContinue
    Remove-Job -Job $__entry.job -Force -ErrorAction SilentlyContinue
    $__results[$__entry.name].cancelled = $true
    $__results[$__entry.name].error = 'Stopped before the remote command finished; its outcome is unknown.'
    Save-EdithHostResult $__entry.name
  }
  while ($__queue.Count -gt 0) {
    $__name = [string]$__queue.Dequeue().name
    $__results[$__name].not_executed = $true
    $__results[$__name].error = 'Not started: the run was stopped before this host''s turn; nothing ran there.'
    Save-EdithHostResult $__name
  }
}
`;
}

// Identifies a host's connection settings and the stored credential it
// connects with; a cached PSSession is reused only while these are unchanged.
// host_credential_set replaces the credential under the same credential_ref,
// so the name alone is not enough: the stamp of the credential file is part
// of the key, and a session opened as the old account is closed and opened
// again as the new one (or fails, when the credential was removed).
// The endpoint choice is part of it too: a host switched to another
// endpoint gets a new session there.
const connectionKey = (host, credentialDir) => [host.address, host.port ?? "", host.use_ssl ? 1 : 0, host.auth, host.credential_ref ?? "",
  host.auth === "credential" && host.credential_ref ? credentialStamp(host.credential_ref, credentialDir) : "",
  ...(host.endpoint && host.endpoint !== "auto" ? [host.endpoint] : [])].join("|");

export function winRmHostSpec(host, { credentialDir } = {}) {
  return {
    name: host.name, address: host.address, port: host.port ?? null, use_ssl: Boolean(host.use_ssl), key: connectionKey(host, credentialDir),
    credential_path: host.auth === "credential" && host.credential_ref ? credentialPath(host.credential_ref, credentialDir) : null,
    endpoints: winRmEndpoints(host.endpoint),
  };
}

// The per-host results the WinRM script saved (host-<index>.json), null for
// a host it never wrote.
function readHostResults(directory, hosts) {
  return hosts.map((host, index) => {
    try { return JSON.parse(readFileSync(join(directory, `host-${index}.json`), "utf8").replace(/^\uFEFF/, "")); } catch { return null; }
  });
}

// A saved host result without an outcome belongs to a run that was stopped
// (timeout, cancel, lost session) before its finally block could mark it.
function completeHostResult(saved, run) {
  if (saved.error || typeof saved.exit_code === "number") return saved;
  if (!saved.started) return { ...saved, not_executed: true, error: "Not started: the run was stopped before this host's turn; nothing ran there." };
  return { ...saved, ...(run.timed_out ? { timed_out: true } : { cancelled: true }), error: "Stopped before the remote command finished; its outcome is unknown." };
}

// The budget of a whole WinRM run: connecting, then each wave of `parallel`
// hosts with its own timeout. It is not cut to run_shell's 300 s, which would
// stop hosts still waiting for their turn.
export function winRmRunBudget(hostCount, parallel, timeoutMs) {
  const waves = Math.ceil(hostCount / Math.max(1, parallel));
  return Math.min(MAX_INTERNAL_TIMEOUT_MS, OPEN_TIMEOUT_MS * 2 + waves * (timeoutMs + 2_000) + 10_000);
}

// Returns the WinRM transport: (request) => per-host results. `sessionFor`
// maps the chat's feature state to its PowerShellSession.
export function createWinRmTransport({ sessionFor, credentialDir } = {}) {
  return async function runWinRm({ hosts, command, data, timeoutMs, parallel, signal, state }) {
    const session = sessionFor?.(state);
    if (!session) return hosts.map((host) => ({ host: host.name, error: "WinRM needs Wingman running on Windows." }));
    const directory = mkdtempSync(join(tmpdir(), "wingman-remote-"));
    try {
      const spec = { hosts: hosts.map((host) => winRmHostSpec(host, { credentialDir })), command, ...(data ? { data } : {}), timeout_ms: timeoutMs, parallel, open_timeout_ms: OPEN_TIMEOUT_MS, result_dir: directory };
      const budget = winRmRunBudget(hosts.length, parallel, timeoutMs);
      const run = await session.run({ command: buildWinRmScript(spec), timeout_ms: budget }, { signal, maxTimeoutMs: budget });
      const saved = readHostResults(directory, hosts);
      if (saved.some(Boolean)) {
        return hosts.map((host, index) => (saved[index] ? completeHostResult(saved[index], run)
          : { host: host.name, error: "No result was reported for this host.", outcome_unknown: true, ...(run.timed_out ? { timed_out: true } : {}), ...(run.cancelled ? { cancelled: true } : {}) }));
      }
      const reason = run.error || String(run.stderr || "").trim().split(/\r?\n/).slice(-3).join(" ") || "The WinRM run reported no results.";
      return hosts.map((host) => ({ host: host.name, error: reason.slice(0, 500), ...(run.not_executed ? { not_executed: true } : { outcome_unknown: true }),
        ...(run.timed_out ? { timed_out: true } : {}), ...(run.cancelled ? { cancelled: true } : {}) }));
    } finally {
      removeTreeSync(directory);
    }
  };
}

// ---------------------------------------------------------------------------
// SSH

const shQuote = (text) => `'${String(text).replace(/'/g, "'\\''")}'`;

const WINDOWS_SSH_SHELLS = new Set(["pwsh", "powershell"]);

// The ssh argument array for one host. No local shell is involved; the
// address is validated and follows "--", so it can never be an option.
// `shell` is the program a Windows host runs the command in: "pwsh"
// (PowerShell 7) or "powershell" (Windows PowerShell 5.1).
export function sshArguments(host, command, { connectTimeoutSeconds = 10, shell = "pwsh" } = {}) {
  if (!isValidAddress(host?.address)) throw new Error(`Invalid address for host ${host?.name}.`);
  if (host.user !== undefined && !/^[A-Za-z0-9._][A-Za-z0-9._-]{0,63}$/.test(host.user)) throw new Error(`Invalid user for host ${host.name}.`);
  if (host.os === "windows" && !WINDOWS_SSH_SHELLS.has(shell)) throw new Error(`Invalid shell for host ${host.name}.`);
  const remoteCommand = host.os === "windows"
    ? `${shell} -NoProfile -NonInteractive -EncodedCommand ${encodePowerShellCommand(command)}`
    : `bash -c ${shQuote(command)}`;
  return [
    "-o", "BatchMode=yes", "-o", `ConnectTimeout=${connectTimeoutSeconds}`, "-T",
    ...(host.port ? ["-p", String(host.port)] : []),
    ...(host.user ? ["-l", host.user] : []),
    "--", host.address, remoteCommand,
  ];
}

const SSH_EXECUTABLE = "ssh";

// The shell "auto" found on each Windows SSH host (by address, port and
// user) in this process, so pwsh is looked for once.
const sshShellsFound = new Map();
const sshShellKey = (host) => `${host.address}|${host.port ?? ""}|${host.user ?? ""}`;

// The shells to try on a Windows SSH host, in order: its own choice, or for
// "auto" pwsh and then powershell (or only the one found earlier).
export function sshShells(host) {
  if (host.shell && host.shell !== "auto") return [host.shell];
  const found = sshShellsFound.get(sshShellKey(host));
  return found ? [found] : ["pwsh", "powershell"];
}

// Whether a run failed because the remote shell has no `pwsh` command (cmd:
// "'pwsh' is not recognized as an internal or external command", exit 9009;
// PowerShell as the OpenSSH default shell: "The term 'pwsh' is not
// recognized"). Nothing ran then, so trying powershell is safe.
export function pwshMissing(result) {
  if (!result || result.error || result.timed_out || result.cancelled) return false;
  if (String(result.output ?? "").trim()) return false;
  const stderr = String(result.stderr ?? "");
  return /\bpwsh(\.exe)?\b['"]?\s*(is not recognized|: (command )?not found)/i.test(stderr) || /the term 'pwsh(\.exe)?' is not recognized/i.test(stderr);
}

// Runs one command over ssh. Resolves { host, exit_code, output, error?,
// timed_out?, cancelled?, duration_ms, shell? (Windows) }.
// onOutput(text): the host's output as it arrives, for the user's view only.
export async function runSsh(host, command, options = {}) {
  if (host?.os !== "windows") return runSshWith(host, command, options);
  const shells = sshShells(host);
  for (const [index, shell] of shells.entries()) {
    const last = index === shells.length - 1;
    // While pwsh may be missing, its output is held back: shown live, the
    // "not recognized" line would precede the real run.
    const result = await runSshWith(host, command, { ...options, shell, ...(last ? {} : { onOutput: undefined }) });
    if (!last && pwshMissing(result)) continue;
    if (!last && options.onOutput) {
      try { options.onOutput(`${result.output ?? ""}${result.stderr ?? ""}`); } catch { /* display only */ }
    }
    if (host.shell === undefined || host.shell === "auto") {
      if (!result.error || typeof result.exit_code === "number" && result.exit_code !== 255) sshShellsFound.set(sshShellKey(host), shell);
    }
    return { ...result, shell };
  }
  return { host: host.name, error: "No shell to run the command in.", duration_ms: 0 };
}

function runSshWith(host, command, { timeoutMs = DEFAULT_REMOTE_TIMEOUT_MS, signal, spawnProcess = spawn, onOutput, shell } = {}) {
  if (spawnProcess === spawn) refuseLiveRemoteUnderTests("SSH");
  return new Promise((resolve) => {
    const started = Date.now();
    let args;
    try { args = sshArguments(host, command, shell ? { shell } : {}); } catch (error) { resolve({ host: host.name, error: error.message, duration_ms: 0 }); return; }
    if (signal?.aborted) { resolve({ host: host.name, error: "Cancelled before execution.", not_executed: true, cancelled: true, duration_ms: 0 }); return; }
    let child;
    try { child = spawnProcess(SSH_EXECUTABLE, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }); }
    catch (error) { resolve({ host: host.name, error: `Could not start ssh: ${error.message}`, duration_ms: 0 }); return; }
    let stdout = "";
    let stderr = "";
    let stopped = null;
    let truncated = false;
    const append = (current, chunk) => {
      if (current.length + chunk.length > MAX_HOST_OUTPUT_CHARS) truncated = true;
      return current + chunk.slice(0, MAX_HOST_OUTPUT_CHARS - current.length);
    };
    const live = (chunk) => { try { onOutput?.(chunk); } catch { /* display only */ } };
    child.stdout?.setEncoding("utf8").on("data", (chunk) => { stdout = append(stdout, chunk); live(chunk); });
    child.stderr?.setEncoding("utf8").on("data", (chunk) => { stderr = append(stderr, chunk); live(chunk); });
    const stop = (reason) => { stopped ??= reason; try { child.kill(); } catch {} };
    const timer = setTimeout(() => stop("timed_out"), timeoutMs);
    const onAbort = () => stop("cancelled");
    signal?.addEventListener("abort", onAbort, { once: true });
    const finish = (code, spawnError) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      const result = { host: host.name, output: stdout, duration_ms: Date.now() - started };
      if (stderr.trim()) result.stderr = stderr;
      if (truncated) result.output_truncated = true;
      if (spawnError) result.error = `Could not start ssh: ${spawnError.message}`;
      else if (stopped === "timed_out") { result.timed_out = true; result.outcome_unknown = true; result.error = `Timed out after ${timeoutMs} ms. The remote outcome is unknown.`; }
      else if (stopped === "cancelled") { result.cancelled = true; result.outcome_unknown = true; result.error = "Cancelled. The remote outcome is unknown."; }
      else if (code == null) { result.outcome_unknown = true; result.error = "SSH ended without an exit code. The remote outcome is unknown."; }
      else {
        result.exit_code = code;
        if (code === 255) result.error = `ssh could not connect or authenticate: ${stderr.trim().split(/\r?\n/).slice(-2).join(" ").slice(0, 300) || "exit 255"}. Wingman uses key authentication only (BatchMode); the host key must already be known.`;
      }
      resolve(result);
    };
    child.on("error", (error) => finish(null, error));
    child.on("close", (code) => finish(code, null));
  });
}

// ---------------------------------------------------------------------------
// run_remote

// Live output of one of several hosts: each line starts with `prefix`.
export function prefixLines(onOutput, prefix) {
  if (!prefix) return onOutput;
  let lineStart = true;
  return (text) => {
    if (!text) return;
    let out = "";
    for (const piece of String(text).split(/(?<=\n)/)) {
      if (lineStart) out += prefix;
      out += piece;
      lineStart = piece.endsWith("\n");
    }
    onOutput(out);
  };
}

// Enforces the per-host timeout around any SSH transport (including
// injected ones): aborts it and reports timed_out.
async function withHostTimeout(host, timeoutMs, signal, run) {
  // A worker may have been queued behind another host when Stop was pressed.
  if (signal?.aborted) return { host: host.name, cancelled: true, not_executed: true, error: "Cancelled before this host's turn." };
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  let timer;
  const expired = new Promise((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve({ host: host.name, timed_out: true, outcome_unknown: true, error: `Timed out after ${timeoutMs} ms.`, duration_ms: timeoutMs });
    }, timeoutMs + 1_000);
  });
  try { return await Promise.race([run(controller.signal), expired]); }
  finally { clearTimeout(timer); signal?.removeEventListener("abort", onAbort); }
}

function clip(text, budget) {
  const value = String(text ?? "");
  if (value.length <= budget) return { head: value };
  const half = Math.max(50, Math.floor(budget / 2));
  return { head: value.slice(0, half), tail: value.slice(-half), omitted_chars: value.length - half * 2 };
}

function rowFor(result, host, budget) {
  const output = String(result.output ?? "");
  const stderr = String(result.stderr ?? "");
  const ok = !result.error && !result.outcome_unknown && !result.timed_out && !result.cancelled && result.exit_code === 0 && !result.had_errors;
  const row = { host: host.name, transport: host.transport, ok, exit_code: result.exit_code ?? null, duration_ms: result.duration_ms ?? null };
  if (host.transport === "winrm") row.had_errors = Boolean(result.had_errors);
  if (result.error) row.error = String(result.error).slice(0, 500);
  for (const flag of ["timed_out", "cancelled", "not_executed", "connect_failed", "session_broken", "output_truncated"]) if (result[flag]) row[flag] = true;
  if (result.outcome_unknown || (!result.not_executed && (result.started || host.transport === "ssh") && (result.timed_out || result.cancelled))) row.outcome_unknown = true;
  if (result.session) row.session = result.session;
  // Which PowerShell ran: the WinRM endpoint, the SSH shell, the edition.
  for (const field of ["endpoint", "shell", "ps_edition", "ps_version"]) if (result[field]) row[field] = String(result[field]).slice(0, 40);
  const clipped = clip(output, budget);
  row.output_head = clipped.head;
  if (clipped.tail !== undefined) { row.output_tail = clipped.tail; row.output_omitted_chars = clipped.omitted_chars; }
  if (stderr.trim()) row.stderr_tail = stderr.trim().slice(-Math.min(500, budget));
  return row;
}

function fullOutputText(rows, results, targets) {
  const sections = [`Wingman run_remote full output, saved ${new Date().toISOString()}`, `hosts: ${targets.length}`, ""];
  targets.forEach((host, index) => {
    const result = results[index] ?? {};
    const row = rows[index];
    const status = row.outcome_unknown ? "outcome unknown" : row.ok ? "ok" : "failed";
    sections.push(`===== ${host.name} (${host.transport}, ${status}, exit ${row.exit_code ?? "none"}, ${row.duration_ms ?? "?"} ms) =====`);
    if (result.error) sections.push(`error: ${result.error}`);
    sections.push(String(result.output ?? ""));
    if (String(result.stderr ?? "").trim()) sections.push("----- stderr -----", String(result.stderr));
    sections.push(`===== end of ${host.name} =====`, "");
  });
  return sections.join("\n");
}

// run_remote. `deps`: { winrm(request), ssh(host, command, options), hosts, writeOutput }.
// `data` (internal callers only, never a tool argument) is a string passed to
// the remote command as its first argument through Invoke-Command
// -ArgumentList: data, never code (see runRemoteScript, runRemoteChild).
// onOutput(text): ssh hosts' output as it arrives (the user's live view),
// each line led by "[host] " when there are several. WinRM hosts report
// only when they finish.
export async function runRemote(args = {}, { signal, state, winrm, ssh = runSsh, hosts, writeOutput, data, onOutput } = {}) {
  let targets, command, timeoutMs, parallel;
  try {
    targets = resolveTargets(args.hosts, hosts ?? readHosts());
    command = validateShellCommand(args.command);
    timeoutMs = normalizeRemoteTimeout(args.timeout_ms);
    parallel = normalizeParallel(args.parallel);
  } catch (error) { return { error: error.message, not_executed: true }; }
  if (signal?.aborted) return { error: "Cancelled before execution; nothing ran.", not_executed: true };
  const started = Date.now();
  const winrmHosts = targets.filter((host) => host.transport === "winrm");
  const sshHosts = targets.filter((host) => host.transport === "ssh");
  const [winrmResults, sshResults] = await Promise.all([
    winrmHosts.length
      ? Promise.resolve(winrm ? winrm({ hosts: winrmHosts, command, ...(data ? { data } : {}), timeoutMs, parallel, signal, state }) : winrmHosts.map((host) => ({ host: host.name, error: "WinRM is unavailable." })))
        .catch((error) => winrmHosts.map((host) => ({ host: host.name, error: error.message, outcome_unknown: true })))
      : [],
    mapLimit(sshHosts, parallel, (host) => withHostTimeout(host, timeoutMs, signal, (hostSignal) => ssh(host, command, { timeoutMs, signal: hostSignal,
      ...(onOutput ? { onOutput: prefixLines(onOutput, targets.length > 1 ? `[${host.name}] ` : "") } : {}) }))
      .catch((error) => ({ host: host.name, error: error.message, outcome_unknown: true }))),
  ]);
  const byName = new Map([...winrmResults, ...sshResults].filter(Boolean).map((result) => [result.host, result]));
  const results = targets.map((host) => byName.get(host.name) ?? { host: host.name, outcome_unknown: true, error: "No result was reported for this host." });
  const budget = Math.max(200, Math.min(3_000, Math.floor(RESULT_TABLE_BUDGET / targets.length)));
  const rows = targets.map((host, index) => rowFor(results[index], host, budget));
  const summary = {
    hosts: targets.length, ok: rows.filter((row) => row.ok).length, failed: rows.filter((row) => !row.ok).length,
    timed_out: rows.filter((row) => row.timed_out).length, duration_ms: Date.now() - started,
  };
  const result = { summary, results: rows };
  if (writeOutput && results.some((entry) => entry.output || entry.stderr || entry.error)) {
    try { result.full_output_path = writeOutput({ kind: "run-remote", text: fullOutputText(rows, results, targets) }).path; }
    catch (error) { result.full_output_error = error.message; }
  }
  // Carry uncertainty to the tool receipt so a retry cannot repeat a
  // possible change just because another host returned a result.
  if (rows.some(row => row.outcome_unknown)) {
    result.outcome_unknown = true;
    result.error_summary = "The outcome is unknown on one or more hosts. Check those hosts before retrying.";
  } else if (summary.failed) result.error_summary = `${summary.failed} of ${summary.hosts} host${summary.hosts === 1 ? "" : "s"} failed.`;
  // A dependent step must not treat a partial rollout as a success. Keep
  // all the individual results so a retry can leave successful hosts alone.
  if (summary.ok && summary.failed) result.error = `${result.error_summary} Review each result. Do not repeat successful operations.`;
  if (!summary.ok) result.error = result.outcome_unknown ? result.error_summary : `The command failed on all ${summary.hosts} host${summary.hosts === 1 ? "" : "s"}; see results.`;
  // Counts only: host names, commands and output never reach diagnostics.
  recordDiagnostic("remote_run", { count: summary.hosts, ok: summary.ok, dropped: summary.failed, duration_ms: summary.duration_ms });
  return result;
}

// ---------------------------------------------------------------------------
// Scripts and programs on WinRM hosts (script_run host, safe changes)

// The WinRM transport bound to a chat's persistent PowerShell session (the
// same PSSession cache run_remote uses). `state` is the chat's shell-session
// feature state.
export const chatWinRm = createWinRmTransport({ sessionFor: (state) => {
  refuseLiveRemoteUnderTests("WinRM");
  return process.platform === "win32" && state ? chatPowerShellSession(state) : null;
} });

export const REMOTE_FILE_BUDGET_BYTES = 1_200_000;
const FILE_LINE = "EDITH-FILE:";
const SKIPPED_LINE = "EDITH-SKIPPED:";

// Runs on the remote host with one argument: JSON { files: { name: base64 },
// collect, max_collect_bytes }. It writes the files into a private temp
// folder, runs main.ps1 there in a child PowerShell of the endpoint's own
// edition (pwsh.exe or powershell.exe from $PSHOME; the endpoint process
// itself is wsmprovhost.exe) with -File, so `exit N` and terminating errors
// give the same exit codes as a local run; the child's -ExecutionPolicy
// Bypass affects only that process. A child that did not start is an error,
// never exit 0. It then prints the files whose names start with `collect` as
// EDITH-FILE:<name>:<base64> lines (bounded) and removes the folder. Nothing
// from the data is ever turned into code here; main.ps1 is Wingman-generated.
const REMOTE_CHILD_COMMAND = String.raw`
param($__edithData)
$ErrorActionPreference = 'Stop'
${PS_JSON_READER}
$__d = ConvertFrom-EdithJson $__edithData
$__dir = Join-Path ([System.IO.Path]::GetTempPath()) ('wingman-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $__dir -Force | Out-Null
try {
  foreach ($__f in @($__d.files.PSObject.Properties)) {
    if ([System.IO.Path]::GetFileName([string]$__f.Name) -ne [string]$__f.Name) { throw 'Invalid file name.' }
    [System.IO.File]::WriteAllBytes((Join-Path $__dir ([string]$__f.Name)), [Convert]::FromBase64String([string]$__f.Value))
  }
  try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch { }
  $ErrorActionPreference = 'Continue'
  $__exe = Join-Path $PSHOME $(if ($PSVersionTable.PSEdition -eq 'Core') { 'pwsh.exe' } else { 'powershell.exe' })
  if (-not (Test-Path -LiteralPath $__exe -PathType Leaf)) { throw ('PowerShell was not found at ' + $__exe + '; nothing ran.') }
  $global:LASTEXITCODE = $null
  & $__exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $__dir 'main.ps1') 2>&1 | ForEach-Object { [string]$_ }
  $__code = $global:LASTEXITCODE
  if ($null -eq $__code) { throw ('PowerShell (' + $__exe + ') did not start; nothing ran.') }
  if ($__d.collect) {
    $__total = 0
    foreach ($__item in @(Get-ChildItem -LiteralPath $__dir -File | Where-Object { $_.Name.StartsWith([string]$__d.collect) } | Sort-Object Name)) {
      if ($__total + $__item.Length -gt [long]$__d.max_collect_bytes) { 'EDITH-SKIPPED:' + $__item.Name; continue }
      $__total += $__item.Length
      'EDITH-FILE:' + $__item.Name + ':' + [Convert]::ToBase64String([System.IO.File]::ReadAllBytes($__item.FullName))
    }
  }
  $global:LASTEXITCODE = $__code
} finally {
  Remove-Item -LiteralPath $__dir -Recurse -Force -ErrorAction SilentlyContinue
}
`;

// Splits a child run's output into the program output and the collected
// files ({ name: Buffer }) and skipped (over budget) file names.
function parseChildOutput(text) {
  const files = {};
  const skipped = [];
  const lines = [];
  for (const line of String(text ?? "").split(/\r?\n/)) {
    if (line.startsWith(FILE_LINE)) {
      const rest = line.slice(FILE_LINE.length);
      const colon = rest.indexOf(":");
      if (colon > 0) files[rest.slice(0, colon)] = Buffer.from(rest.slice(colon + 1).trim(), "base64");
    } else if (line.startsWith(SKIPPED_LINE)) skipped.push(line.slice(SKIPPED_LINE.length).trim());
    else lines.push(line);
  }
  return { output: lines.join("\n").replace(/\n+$/, ""), files, skipped };
}

// runRemoteChild's callers are Wingman's own (safe changes): a change's
// apply or rollback script keeps its timeout_seconds (up to an hour), unlike
// run_remote's 300 s.
function childTimeout(value) {
  const ms = Number(value);
  if (value === undefined || value === null || !Number.isFinite(ms) || ms <= 0) return DEFAULT_REMOTE_TIMEOUT_MS;
  return Math.min(Math.round(ms), MAX_INTERNAL_TIMEOUT_MS);
}

// One WinRM (Windows) inventory host, or throws.
export function winRmTarget(name, hosts) {
  const targets = resolveTargets([name], hosts ?? readHosts());
  if (targets.length !== 1) throw new Error(`${name} must name one inventory host, not a tag.`);
  const host = targets[0];
  if (host.transport !== "winrm" || host.os !== "windows") throw new Error(`${host.name} uses ${host.transport}; this needs a WinRM (Windows) host.`);
  return host;
}

// Runs main.ps1 (in `files`, { name: string | Buffer }) on one WinRM host in
// the chat's PSSession. Resolves { output, exit_code, files, skipped, error?,
// timed_out?, cancelled?, connect_failed?, output_truncated?, duration_ms }.
export async function runRemoteChild(host, { files, collect = "", maxCollectBytes = REMOTE_FILE_BUDGET_BYTES, timeoutMs = DEFAULT_REMOTE_TIMEOUT_MS, signal, state, winrm = chatWinRm } = {}) {
  if (!files?.["main.ps1"]) throw new Error("runRemoteChild needs main.ps1.");
  const encoded = Object.fromEntries(Object.entries(files).map(([name, value]) => [name, Buffer.from(value).toString("base64")]));
  const data = JSON.stringify({ files: encoded, collect, max_collect_bytes: maxCollectBytes });
  let results;
  try {
    results = await winrm({ hosts: [host], command: REMOTE_CHILD_COMMAND, data, timeoutMs: childTimeout(timeoutMs), parallel: 1, signal, state });
  } catch (error) { results = [{ host: host.name, error: error.message, outcome_unknown: true }]; }
  const result = (results ?? []).find((entry) => entry?.host === host.name) ?? { host: host.name, outcome_unknown: true, error: "No result was reported for this host." };
  const parsed = parseChildOutput(result.output);
  return { ...result, output: parsed.output, files: parsed.files, skipped: parsed.skipped };
}

// The child script for a saved script: parameters are read from params.json
// next to it and splatted, exactly like the local buildRunCommand. A value
// that looks like a date stays the text it was on PowerShell 7 too.
const SCRIPT_LAUNCHER = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch { }
${PS_JSON_READER}
$edithParams = @{}
$edithJson = [System.IO.File]::ReadAllText((Join-Path $PSScriptRoot 'params.json'), [System.Text.Encoding]::UTF8)
foreach ($edithProperty in @((ConvertFrom-EdithJson $edithJson).PSObject.Properties)) { $edithParams[$edithProperty.Name] = $edithProperty.Value }
& (Join-Path $PSScriptRoot 'script.ps1') @edithParams
if ($LASTEXITCODE) { exit $LASTEXITCODE }
exit 0
`;

// Runs a saved script on WinRM inventory hosts with named parameters. The
// script text and the parameter values travel as data (Invoke-Command
// -ArgumentList, then files on the remote side); they are never pasted into
// code. Resolves run_remote's per-host table ({ summary, results, ... }).
// Policy checks (read_only, production, unattended) are the caller's job
// (assessRemoteCommand on the script text).
export async function runRemoteScript({ hosts: names, script, parameters = {}, timeoutMs, parallel } = {}, { signal, state, winrm = chatWinRm, hosts, writeOutput } = {}) {
  let targets;
  try {
    targets = resolveTargets(typeof names === "string" ? [names] : names, hosts ?? readHosts());
    const unsupported = targets.filter((host) => host.transport !== "winrm" || host.os !== "windows");
    if (unsupported.length) throw new Error(`${unsupported.map((host) => host.name).join(", ")} ${unsupported.length === 1 ? "is not a WinRM (Windows) host" : "are not WinRM (Windows) hosts"}; saved scripts run on WinRM hosts only.`);
    if (typeof script !== "string" || !script.trim()) throw new Error("script must be non-empty PowerShell.");
  } catch (error) { return { error: `Not executed: ${error.message}`, not_executed: true }; }
  const files = {
    "main.ps1": Buffer.from(`﻿${SCRIPT_LAUNCHER}`, "utf8"),
    "script.ps1": Buffer.from(`﻿${script}`, "utf8"),
    "params.json": Buffer.from(JSON.stringify(parameters ?? {}), "utf8"),
  };
  const data = JSON.stringify({ files: Object.fromEntries(Object.entries(files).map(([name, value]) => [name, value.toString("base64")])), collect: "" });
  return runRemote({ hosts: targets.map((host) => host.name), command: REMOTE_CHILD_COMMAND, ...(timeoutMs ? { timeout_ms: timeoutMs } : {}), ...(parallel ? { parallel } : {}) },
    { signal, state, winrm, hosts: targets, writeOutput, data });
}

// ---------------------------------------------------------------------------
// Connection splat for one-off remote collection (health, event logs, facts)

// PowerShell that sets $__connect for Invoke-Command against `host`, on the
// host's endpoint. For "auto" it opens the session itself (PowerShell.7, else
// Microsoft.PowerShell when the host has no PowerShell.7) and $__connect
// names it; $__connectSession is then that session, for the caller to close
// (remotePowerShellBody does), and $__connectEndpoint the endpoint opened.
export function connectScript(host, { credentialDir } = {}) {
  if (host.transport !== "winrm") throw new Error(`${host.name} uses ${host.transport}; this needs a WinRM (Windows) host.`);
  if (!isValidAddress(host.address)) throw new Error(`Invalid address for host ${host.name}.`);
  const endpoints = winRmEndpoints(host.endpoint);
  const lines = [
    "$__connectSession = $null",
    `$__connect = @{ ComputerName = '${host.address}'; ErrorAction = 'Stop'; SessionOption = (New-PSSessionOption -OpenTimeout ${OPEN_TIMEOUT_MS} -CancelTimeout 5000) }`,
  ];
  if (host.port) lines.push(`$__connect.Port = ${Number(host.port)}`);
  if (host.use_ssl) lines.push("$__connect.UseSSL = $true");
  if (host.auth === "credential" && host.credential_ref) {
    lines.push(`$__connect.Credential = Import-Clixml -LiteralPath ${psQuote(credentialPath(host.credential_ref, credentialDir))}`);
  }
  if (endpoints.length === 1) {
    lines.push(`$__connect.ConfigurationName = ${psQuote(endpoints[0])}`, `$__connectEndpoint = ${psQuote(endpoints[0])}`);
    return lines.join("\n");
  }
  lines.push(MISSING_ENDPOINT_TEST.trim(),
    `$__connectEndpoints = @(${endpoints.map(psQuote).join(", ")})`,
    "for ($__n = 0; $__n -lt $__connectEndpoints.Count -and $null -eq $__connectSession; $__n++) {",
    "  try { $__connectSession = New-PSSession @__connect -ConfigurationName $__connectEndpoints[$__n]; $__connectEndpoint = $__connectEndpoints[$__n] }",
    "  catch { if ($__n -eq $__connectEndpoints.Count - 1 -or -not (Test-EdithMissingEndpoint $_ $__connectEndpoints[$__n])) { throw } }",
    "}",
    "$__connect = @{ Session = $__connectSession; ErrorAction = 'Stop' }");
  return lines.join("\n");
}

// Shared by health_check_run and event_log_query: the hosts a `host`
// argument names, as { name, remote } (remote undefined for this machine).
export function remoteTargets(hostArgument, hosts) {
  if (hostArgument === undefined || hostArgument === null || hostArgument === "" || isLocalHostName(hostArgument)) return [{ name: "localhost" }];
  return resolveTargets([hostArgument], hosts).map((host) => {
    try { return { name: host.name, remote: { name: host.name, connect: connectScript(host) } }; }
    catch (error) { return { name: host.name, error: error.message }; }
  });
}

// ---------------------------------------------------------------------------
// host_test

function tcpProbe(address, port, { timeoutMs = 5_000 } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    const socket = createConnection({ host: address, port });
    const done = (open, error) => { socket.destroy(); resolve({ port, open, ms: Date.now() - started, ...(error ? { error } : {}) }); };
    socket.setTimeout(timeoutMs, () => done(false, "timed out"));
    socket.once("connect", () => done(true));
    socket.once("error", (error) => done(false, error.code || error.message));
  });
}

// Test-WSMan, then a session on the host's endpoint (auto: PowerShell.7,
// else Microsoft.PowerShell), which reports the edition it runs. The
// session runs nothing but reading $PSVersionTable and is closed.
const WSMAN_SCRIPT = String.raw`
${MISSING_ENDPOINT_TEST}
$p = @{ ComputerName = [string]$params.address; ErrorAction = 'Stop' }
if ($params.port) { $p.Port = [int]$params.port }
if ($params.use_ssl) { $p.UseSSL = $true }
$result = @{ wsman = $false; authenticated = $false; endpoints_missing = @() }
try { Test-WSMan @p | Out-Null; $result.wsman = $true } catch { $result.wsman_error = $_.Exception.Message }
if ($result.wsman) {
  $credential = $null
  try {
    if ($params.credential_path) { $credential = Import-Clixml -LiteralPath ([string]$params.credential_path); $p.Credential = $credential; $p.Authentication = 'Negotiate' }
    else { $p.Authentication = 'Default' }
    Test-WSMan @p | Out-Null
    $result.authenticated = $true
  } catch { $result.auth_error = $_.Exception.Message }
  $p = $null
  if ($result.authenticated) {
    $o = @{ ComputerName = [string]$params.address; ErrorAction = 'Stop'; SessionOption = (New-PSSessionOption -OpenTimeout ([int]$params.open_timeout_ms) -CancelTimeout 5000) }
    if ($params.port) { $o.Port = [int]$params.port }
    if ($params.use_ssl) { $o.UseSSL = $true }
    if ($null -ne $credential) { $o.Credential = $credential }
    $endpoints = @($params.endpoints)
    $session = $null
    for ($n = 0; $n -lt $endpoints.Count -and $null -eq $session -and -not $result.session_error; $n++) {
      try { $session = New-PSSession @o -ConfigurationName ([string]$endpoints[$n]); $result.endpoint = [string]$endpoints[$n] }
      catch {
        if ($n -lt $endpoints.Count - 1 -and (Test-EdithMissingEndpoint $_ ([string]$endpoints[$n]))) { $result.endpoints_missing += [string]$endpoints[$n] }
        else { $result.session_error = $_.Exception.Message }
      }
    }
    $o = $null
    if ($null -ne $session) {
      try {
        $v = Invoke-Command -Session $session -ScriptBlock { @{ edition = [string]$PSVersionTable.PSEdition; version = [string]$PSVersionTable.PSVersion } } -ErrorAction Stop
        $result.ps_edition = [string]$v.edition; $result.ps_version = [string]$v.version
      } catch { $result.session_error = $_.Exception.Message }
      finally { Remove-PSSession -Session $session -ErrorAction SilentlyContinue }
    }
  }
  $credential = $null
}
Write-EdithResult $result
`;

// What host_test reports about the PowerShell a WinRM host runs, from the
// WSMAN_SCRIPT result.
export function endpointReport(host, value = {}) {
  const report = { endpoint_choice: host.endpoint ?? "auto" };
  if (value.endpoint) report.endpoint = String(value.endpoint);
  if (value.ps_edition) report.ps_edition = String(value.ps_edition);
  if (value.ps_version) report.ps_version = String(value.ps_version);
  const missing = Array.isArray(value.endpoints_missing) ? value.endpoints_missing : value.endpoints_missing ? [value.endpoints_missing] : [];
  if (missing.includes("PowerShell.7")) report.note = "The host has no PowerShell.7 remoting endpoint, so Windows PowerShell 5.1 (Microsoft.PowerShell) is used. Running Enable-PSRemoting in PowerShell 7 on the host adds it.";
  return report;
}

const firstLine = (text) => String(text ?? "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 300);

// Read-only connectivity test. `deps` lets tests replace the probes.
export async function hostTest(host, { signal, probe = tcpProbe, runJson = runPowerShellJson, ssh = runSsh, credentialDir } = {}) {
  // Only the explicit loopback fixtures may use the machine's own services.
  const loopback = ["localhost", "127.0.0.1", "::1"].includes(host.address);
  if (!loopback && probe === tcpProbe) refuseLiveRemoteUnderTests("host test");
  const started = Date.now();
  const port = host.port ?? (host.transport === "ssh" ? 22 : host.use_ssl ? 5986 : 5985);
  const tcp = await probe(host.address, port);
  const result = { host: host.name, transport: host.transport, address: host.address, port, tcp_open: tcp.open };
  if (!tcp.open) {
    result.ok = false;
    result.error = `Port ${port} on ${host.address} is not reachable (${tcp.error ?? "closed"}).`;
  } else if (host.transport === "winrm") {
    if (!loopback && runJson === runPowerShellJson) refuseLiveRemoteUnderTests("WinRM");
    const credential = host.auth === "credential" && host.credential_ref ? credentialPath(host.credential_ref, credentialDir) : null;
    const run = await runJson(WSMAN_SCRIPT, { params: { address: host.address, port: host.port ?? null, use_ssl: Boolean(host.use_ssl), credential_path: credential,
      endpoints: winRmEndpoints(host.endpoint), open_timeout_ms: OPEN_TIMEOUT_MS }, timeoutMs: 90_000, signal });
    const value = run.value ?? {};
    result.wsman = Boolean(value.wsman);
    result.authenticated = Boolean(value.authenticated);
    result.auth = host.auth === "credential" ? `stored credential ${host.credential_ref}` : "current Windows identity";
    Object.assign(result, endpointReport(host, value));
    result.ok = result.wsman && result.authenticated && !value.session_error;
    const problem = run.error ?? value.__error ?? value.wsman_error ?? value.auth_error ?? (value.session_error ? `The PowerShell session could not be opened: ${value.session_error}` : undefined);
    if (problem) result.error = firstLine(problem);
  } else if (host.os === "windows") {
    const run = await ssh(host, "Write-Output ('edith-ok ' + $PSVersionTable.PSEdition + ' ' + $PSVersionTable.PSVersion)", { timeoutMs: 20_000, signal });
    const reply = /edith-ok (\S*) (\S+)/.exec(String(run.output ?? ""));
    result.authenticated = run.exit_code === 0 && Boolean(reply);
    result.ok = result.authenticated;
    result.shell_choice = host.shell ?? "auto";
    if (run.shell) result.shell = run.shell;
    if (reply) { result.ps_edition = reply[1]; result.ps_version = reply[2]; }
    if (!result.ok) result.error = firstLine(run.error ?? run.stderr ?? `exit ${run.exit_code}`);
  } else {
    const run = await ssh(host, "echo edith-ok", { timeoutMs: 20_000, signal });
    result.authenticated = run.exit_code === 0 && String(run.output ?? "").includes("edith-ok");
    result.ok = result.authenticated;
    if (!result.ok) result.error = firstLine(run.error ?? run.stderr ?? `exit ${run.exit_code}`);
  }
  result.duration_ms = Date.now() - started;
  return result;
}
