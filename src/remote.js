// Running commands on inventory hosts (run_remote, host_test) and the safety
// assessment for remote commands.
//
// WinRM: one script runs in the chat's persistent PowerShell session
// (ps-session.js). PSSessions are cached there in $global:EdithRemoteSessions
// per host, reused by later calls, and recreated when broken or when the
// host's connection settings changed. Commands run with Invoke-Command -AsJob
// per host, at most `parallel` at once, each with its own timeout. Stored
// credentials are loaded inside PowerShell with Import-Clixml by path and
// never printed. Results come back through a private JSON file.
//
// SSH: ssh.exe/ssh (OpenSSH client) with BatchMode=yes (key auth only, never
// a password prompt), an argument array (no local shell), a validated address
// after "--", and the command quoted for the remote bash (Linux) or passed
// as -EncodedCommand (Windows OpenSSH).
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifyCommand, classifyParsedCommands } from "./command-safety.js";
import { parsePowerShell, formatParseErrors } from "./script-check.js";
import { readOnlyCommandProblem, mutatingVerbs } from "./health.js";
import { encodePowerShellCommand, validateShellCommand } from "./shell.js";
import { MAX_SHELL_TIMEOUT_MS } from "./constants.js";
import { isValidAddress, resolveTargets, readHosts, isLocalHostName } from "./hosts.js";
import { credentialPath } from "./credentials.js";
import { runPowerShellJson } from "./powershell-json.js";
import { psQuote } from "./powershell-quote.js";
import { recordDiagnostic } from "./diagnostics.js";
import { sessionFor } from "./features/shell-session.js";

export const DEFAULT_REMOTE_TIMEOUT_MS = 60_000;
export const DEFAULT_PARALLEL = 8;
export const MAX_PARALLEL = 32;
export const FANOUT_ASK_THRESHOLD = 10;
export const OPEN_TIMEOUT_MS = 15_000;
const MAX_HOST_OUTPUT_CHARS = 2_000_000;
const RESULT_TABLE_BUDGET = 36_000;

// ---------------------------------------------------------------------------
// Arguments

export function normalizeRemoteTimeout(value) {
  if (value === undefined || value === null) return DEFAULT_REMOTE_TIMEOUT_MS;
  if (!Number.isFinite(value) || value <= 0) throw new Error("timeout_ms must be a positive number of milliseconds.");
  return Math.min(Math.round(value), MAX_SHELL_TIMEOUT_MS);
}

export function normalizeParallel(value) {
  if (value === undefined || value === null) return DEFAULT_PARALLEL;
  if (!Number.isInteger(value) || value < 1 || value > MAX_PARALLEL) throw new Error(`parallel must be an integer 1-${MAX_PARALLEL}.`);
  return value;
}

export function remoteShell(host) {
  return host.transport === "ssh" && host.os === "linux" ? "bash" : "powershell";
}

// ---------------------------------------------------------------------------
// Read-only checks

// Native programs that only report state (any arguments EDITH has seen them
// take on servers leave the system unchanged).
const READ_ONLY_NATIVE = new Set(["ipconfig", "hostname", "whoami", "systeminfo", "netstat", "ping", "nslookup", "tracert",
  "pathping", "arp", "getmac", "tasklist", "driverquery", "quser", "qwinsta", "query", "klist", "nltest", "where", "findstr",
  "more", "sort", "type", "ver", "echo", "dsregcmd", "repadmin", "dcdiag", "nbtstat"]);

// Commands that are read-only only with certain first arguments.
const READ_ONLY_SUBCOMMANDS = {
  repadmin: /^\/(showrepl|replsummary|showutdvec|queue|showobjmeta|bridgeheads|istg|kcc)$/i,
  dsregcmd: /^\/status$/i,
  klist: /^(tickets|tgt|sessions)?$/i,
  nltest: /^\/(dsgetdc|sc_query|dclist|domain_trusts|parentdomain|dsgetsite)/i,
  query: /^(user|session|process)$/i,
  // /release, /renew, /flushdns and /registerdns change the network state.
  ipconfig: /^(\/(all|displaydns|allcompartments))?$/i,
  // -d and -s edit the ARP table.
  arp: /^(\/[ag])?$/i,
  // Case matters: -R and -RR purge and re-register names, -r only lists.
  nbtstat: /^(\/[aAcnrsS])?$/,
};

// Switches that only shape the output or name the server to ask, allowed
// after a read-only subcommand.
const READ_ONLY_MODIFIERS = {
  repadmin: /^\/(csv|verbose|all|errorsonly|intersite)$/i,
  nltest: /^\/(server:|force$|pdc$|gc$|kdc$|timeserv$|ds$)/i,
  query: /^\/server:/i,
  arp: /^\/[vn]$/i,
};

// Arguments that make an otherwise read-only program change something,
// wherever they appear.
const MUTATING_ARGUMENTS = {
  dcdiag: /^\/(fix|fixmachineaccount|recreatemachineaccount)$/i,
  sort: /^\/o/i,
};

const elementText = (element) => (element.kind === "parameter" ? `-${element.name}` : String(element.value ?? "")).replace(/^-/, "/");

function nativeProblem(command) {
  const name = String(command.resolved ?? command.name ?? "").toLowerCase().replace(/^.*[\\/]/, "").replace(/\.exe$/, "");
  if (!READ_ONLY_NATIVE.has(name)) return name || "an unnamed command";
  const elements = (command.elements ?? []).filter((element) => element.kind === "argument" || element.kind === "parameter");
  const mutating = MUTATING_ARGUMENTS[name] && elements.map(elementText).find((text) => MUTATING_ARGUMENTS[name].test(text));
  if (mutating) return `${name} ${mutating}`;
  const rule = READ_ONLY_SUBCOMMANDS[name];
  if (!rule) return null;
  const texts = elements.map(elementText);
  const first = texts[0] ?? "";
  if (!rule.test(first) && !(name === "klist" && !texts.length)) return `${name} ${first}`.trim();
  // Every further switch must be read-only too: after "/dsgetdc:corp",
  // "/sc_reset:corp" still resets the secure channel.
  const other = texts.slice(1).find((text) => text.startsWith("/") && !rule.test(text) && !READ_ONLY_MODIFIERS[name]?.test(text));
  return other ? `${name} ${other}` : null;
}

// Mutating or unknown commands among the parser's commands, or null.
export function parsedReadOnlyProblem(parsed, suffix) {
  const blocked = [];
  for (const command of parsed?.commands ?? []) {
    const name = String(command.resolved ?? command.name ?? "");
    if (!name) { blocked.push("a dynamically named command"); continue; }
    if (/^[a-z]+-[a-z]/i.test(name) && !/[\\/.]/.test(name)) {
      blocked.push(...mutatingVerbs(name));
      continue;
    }
    const problem = nativeProblem(command);
    if (problem) blocked.push(problem);
  }
  if ((parsed?.dynamic ?? []).length) blocked.push("dynamically built code");
  const unique = [...new Set(blocked)];
  return unique.length ? `Refused: ${unique.slice(0, 8).join(", ")} ${unique.length === 1 ? "is" : "are"} not known to be read-only. ${suffix}` : null;
}

const BASH_READ_ONLY = new Set(["cat", "ls", "df", "du", "free", "uptime", "uname", "hostname", "hostnamectl", "ps", "ip", "ss", "netstat",
  "journalctl", "systemctl", "grep", "egrep", "head", "tail", "wc", "who", "w", "id", "date", "lsblk", "findmnt", "env", "printenv",
  "echo", "stat", "find", "sort", "uniq", "cut", "lscpu", "lsb_release", "getent", "last", "dmesg", "rpm", "dpkg", "dpkg-query",
  "whoami", "which", "test", "true", "timedatectl", "lsof", "pgrep", "nproc", "vmstat", "iostat", "mpstat", "sestatus", "getenforce",
  "file", "readlink", "realpath", "basename", "dirname", "tr", "column", "awk", "sed", "uptime", "pwd", "top"]);

const HOSTNAME_READ_FLAG = /^-(?:[sfdiIAyaV]+|-(?:short|fqdn|long|domain|ip-address|all-ip-addresses|all-fqdns|alias|yp|nis|version|help))$/;

// sed: "-i" edits in place, a script file cannot be seen, and inside a
// script "e" runs a shell command and "w"/"W" write a file (also as flags
// of s///). Returns what is wrong, or null.
function sedProblem(rest) {
  const words = (rest.match(/'[^']*'|"[^"]*"|\S+/g) ?? []).map((word) => word.replace(/^(['"])([\s\S]*)\1$/, "$2"));
  const scripts = [];
  let named = false;
  for (let index = 0; index < words.length; index++) {
    const word = words[index];
    if (/^(-[a-zA-Z]*i|--in-place)/.test(word)) return "sed -i";
    if (/^(-[a-zA-Z]*f$|--file)/.test(word)) return "sed with a script file";
    if (/^(-[a-zA-Z]*e|--expression)$/.test(word)) { scripts.push(words[++index] ?? ""); named = true; }
    else if (word.startsWith("--expression=")) { scripts.push(word.slice("--expression=".length)); named = true; }
    else if (!word.startsWith("-") && !named && !scripts.length) scripts.push(word);
  }
  // What is left of a script once the text of s/…/…/ and /…/ is taken out
  // is its commands and flags.
  const commands = (script) => script.replace(/s(.)(?:\\.|(?!\1)[\s\S])*\1(?:\\.|(?!\1)[\s\S])*\1/g, "s").replace(/\/(?:\\.|[^/\\])*\//g, "");
  return scripts.some((script) => /[ewW]/.test(commands(script))) ? "sed running a command or writing a file" : null;
}

// A conservative read-only check for bash commands: every pipeline segment
// starts with a known read-only program, no redirection to files, and no
// writing modes of programs that have one.
export function bashReadOnlyProblem(command, suffix = "The command must be read-only.") {
  const text = String(command ?? "");
  if (/`|\$\(|<\(|>\(/.test(text)) return `Refused: command substitution is not allowed here. ${suffix}`;
  // Any descriptor's output to a file (1>file, 2>>file); /dev/null and
  // descriptor duplication (2>&1, >&2) write no file.
  if (/(?<![&>])>{1,2}(?!>|\s*(?:\/dev\/null\b|&\d))|&>(?!\s*\/dev\/null\b)/.test(text)) return `Refused: the command redirects output to a file. ${suffix}`;
  const blocked = [];
  // 2>&1 and &>/dev/null are not a command separator followed by a program.
  for (const raw of text.replace(/\d*>&\d+|&>\s*\/dev\/null\b/g, " ").split(/\|\||&&|[;|&\n]/)) {
    const words = raw.trim().split(/\s+/).filter(Boolean);
    while (words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0])) words.shift();
    if (!words.length) continue;
    const program = words[0].replace(/^.*\//, "");
    const rest = words.slice(1).join(" ");
    if (!BASH_READ_ONLY.has(program)) { blocked.push(program); continue; }
    // env with arguments runs another program; alone it only lists variables.
    if (program === "env" && words.length > 1) blocked.push("env running a command");
    if (program === "sort" && /(^|\s)(-[a-zA-Z]*o|--output)/.test(rest)) blocked.push("sort --output");
    if (program === "sed") { const problem = sedProblem(rest); if (problem) blocked.push(problem); }
    // -i inplace edits files; -f and --include run a program EDITH cannot see.
    if (program === "awk" && /system\s*\(|print\s*>|\|\s*getline|close\s*\(|(^|\s)-(i|f|l|E)(\s|$)|--(include|file|load|exec)\b/.test(rest)) blocked.push("awk with side effects");
    // "hostname NAME" renames the computer; "uniq IN OUT" writes OUT.
    if (program === "hostname" && words.slice(1).some((word) => !HOSTNAME_READ_FLAG.test(word))) blocked.push("hostname changes");
    if (program === "uniq" && words.slice(1).filter((word) => !word.startsWith("-")).length > 1) blocked.push("uniq writing a file");
    if (program === "ss" && /(^|\s)(-[a-zA-Z]*[KD]|--(kill|diag))/.test(rest)) blocked.push("ss --kill");
    if (program === "dmesg" && /(^|\s)(-[a-zA-Z]*[cCnDE]|--(clear|read-clear|console-level|console-off|console-on))/.test(rest)) blocked.push("dmesg changes");
    if (program === "find" && /(^|\s)-(delete|exec|execdir|ok|okdir|fprint\w*|fls)\b/.test(rest)) blocked.push("find with actions");
    if (program === "systemctl" && !/^(--[\w-]+\s+)*(status|is-active|is-enabled|is-failed|list-units|list-unit-files|list-timers|show|cat)\b/.test(rest)) blocked.push(`systemctl ${words[1] ?? ""}`.trim());
    if (program === "journalctl" && /--(vacuum|rotate|flush|sync|relinquish)/.test(rest)) blocked.push("journalctl maintenance");
    if (program === "date" && /(^|\s)(-s|--set)\b/.test(rest)) blocked.push("date --set");
    if (program === "hostnamectl" && !/^(status)?$/.test(rest.trim())) blocked.push("hostnamectl changes");
    // The subcommand must be one of these, or absent: an optional group
    // followed by \b matched "set-time" too.
    if (program === "timedatectl" && !/^(status|show|list-timezones|timesync-status|show-timesync)?(\s|$)/.test(rest.trim())) blocked.push("timedatectl changes");
    // Package tools: only their query and verify modes.
    if (program === "rpm" && !/^(-[a-zA-Z]*[qV][a-zA-Z]*|--(query|verify|version))(\s|$)/.test(rest.trim())) blocked.push("rpm changes");
    if (program === "dpkg" && !/^(-[lLsSpC]|--(list|listfiles|status|search|print-avail|audit|get-selections|print-architecture|version))(\s|$)/.test(rest.trim())) blocked.push("dpkg changes");
    // "ip netns exec" runs a program; -batch reads commands from a file.
    if (program === "ip" && /\b(add|del|delete|set|flush|change|replace|append|prepend|exec|restore)\b|(^|\s)-(b|batch|force)(\s|$)/.test(rest)) blocked.push("ip changes");
  }
  const unique = [...new Set(blocked)];
  return unique.length ? `Refused: ${unique.slice(0, 8).join(", ")} ${unique.length === 1 ? "is" : "are"} not known to be read-only. ${suffix}` : null;
}

function mergeFindings(target, findings) {
  const seen = new Set(target.map((finding) => `${finding.category}\0${finding.label}`));
  for (const finding of findings ?? []) {
    const key = `${finding.category}\0${finding.label}`;
    if (!seen.has(key)) { seen.add(key); target.push(finding); }
  }
  return target;
}

const names = (hosts) => hosts.map((host) => host.name).join(", ");

// The approval-time assessment of a run_remote call:
//   { blocked }                                  refused; nothing runs
//   { findings, readOnly, policy, targets }      findings = risk (asks),
//                                                policy = reasons that force a prompt
// read_only hosts refuse risky or possibly mutating commands; unattended
// runs only run read-only commands; production hosts and fan-out above
// FANOUT_ASK_THRESHOLD always ask in interactive runs.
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
    try { parsed = await parse(command, { signal }); } catch (error) { if (signal?.aborted) throw error; }
    if (parsed?.available && !parsed.ok) {
      return refuse(`Not executed: the PowerShell command has ${parsed.errors.length} syntax error${parsed.errors.length === 1 ? "" : "s"} (${formatParseErrors(parsed.errors).join("; ")}). Fix the syntax and try again; remote hosts run Windows PowerShell 5.1 syntax.`);
    }
    if (parsed?.available) {
      mergeFindings(findings, classifyParsedCommands(parsed).findings);
      problems.push(readOnlyCommandProblem(command, suffix), parsedReadOnlyProblem(parsed, suffix));
    } else {
      problems.push(readOnlyCommandProblem(command, suffix), `Refused: EDITH could not parse the command to confirm it is read-only. ${suffix}`);
    }
  }
  if (shells.has("bash")) problems.push(bashReadOnlyProblem(command, suffix));
  const readOnlyProblem = problems.find(Boolean) ?? null;
  const readOnly = !findings.length && !readOnlyProblem;
  const view = {
    count: targets.length,
    hosts: targets.slice(0, 100).map((host) => ({ name: host.name, transport: host.transport, production: host.production, read_only: host.read_only })),
  };
  const protectedHosts = targets.filter((host) => host.read_only);
  if (protectedHosts.length && !readOnly) {
    const reason = findings.length ? `the safety classifier flagged it (${findings.map((finding) => finding.label).join("; ")})` : readOnlyProblem.replace(/^Refused: /, "");
    return refuse(`Not executed: ${names(protectedHosts)} ${protectedHosts.length === 1 ? "is" : "are"} marked read-only, and this command is not read-only: ${reason} Do not retry a variant; ask the user if the change is intended (they can clear read_only with host_update).`);
  }
  if (headless && !readOnly) {
    return refuse("Not executed: unattended (scheduled) runs may only run read-only commands on remote hosts, and this command is not read-only. "
      + "Tell the user so they can run it in an interactive EDITH session.");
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

const toBase64 = (text) => Buffer.from(String(text), "utf8").toString("base64");
const decode = (base64) => `[System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${base64}'))`;

// Runs on the remote host: the command's output as text, exit code and
// whether errors were written. ErrorActionPreference Continue keeps the
// output of a command that writes non-terminating errors.
export const REMOTE_COMMAND_BLOCK = String.raw`
param($__edithCommand, $__edithData)
$ErrorActionPreference = 'Continue'
$ProgressPreference = 'SilentlyContinue'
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
[pscustomobject]@{ edith_result = 1; output = $__text; exit_code = $__code; had_errors = [bool](($__errorCount -gt 0) -or $__fatal); error = $__fatal; output_truncated = $__truncated }
`.replaceAll("__LIMIT__", String(MAX_HOST_OUTPUT_CHARS));

// The script run in the chat's PowerShell session. `spec` carries no
// secrets: credential files are referenced by path.
export function buildWinRmScript(spec) {
  return String.raw`
$__spec = ${decode(toBase64(JSON.stringify(spec)))} | ConvertFrom-Json
$__utf8 = New-Object System.Text.UTF8Encoding $false
if ($null -eq $global:EdithRemoteSessions) { $global:EdithRemoteSessions = @{} }
if ($null -eq $global:EdithRemoteSessionKeys) { $global:EdithRemoteSessionKeys = @{} }
$__results = [ordered]@{}
$__toCreate = New-Object System.Collections.ArrayList
$__running = @{}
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
      }
    }
    if ($null -eq $__s) {
      if ($__r.session -ne 'recreated') { $__r.session = 'created' }
      [void]$__toCreate.Add($__h)
    }
  }
  $__option = New-PSSessionOption -OpenTimeout ([int]$__spec.open_timeout_ms) -CancelTimeout 5000
  foreach ($__group in @($__toCreate | Group-Object -Property { [string]$_.port + '|' + [string]$_.use_ssl + '|' + [string]$_.credential_path })) {
    $__first = $__group.Group[0]
    $__p = @{ ComputerName = [string[]]@($__group.Group | ForEach-Object { [string]$_.address } | Select-Object -Unique); SessionOption = $__option; ThrottleLimit = [int]$__spec.parallel; ErrorAction = 'SilentlyContinue'; ErrorVariable = '__connectErrors' }
    if ($__first.port) { $__p.Port = [int]$__first.port }
    if ($__first.use_ssl) { $__p.UseSSL = $true }
    $__credentialFailed = $false
    if ($__first.credential_path) {
      try { $__p.Credential = Import-Clixml -LiteralPath ([string]$__first.credential_path) }
      catch { $__credentialFailed = $true }
    }
    if ($__credentialFailed) {
      foreach ($__h in $__group.Group) { $__results[[string]$__h.name].error = 'The stored credential could not be loaded; set it again with host_credential_set.'; $__results[[string]$__h.name].connect_failed = $true }
      continue
    }
    $__connectErrors = $null
    $__created = @(New-PSSession @__p)
    $__p = $null
    foreach ($__h in $__group.Group) {
      $__s = $__created | Where-Object { [string]$_.ComputerName -eq [string]$__h.address } | Select-Object -First 1
      if ($null -ne $__s) {
        $global:EdithRemoteSessions[[string]$__h.name] = $__s
        $global:EdithRemoteSessionKeys[[string]$__h.name] = [string]$__h.key
      } else {
        $__e = @($__connectErrors) | Where-Object { $null -ne $_ -and ($_.ToString() -like ('*' + [string]$__h.address + '*') -or [string]$_.TargetObject -eq [string]$__h.address) } | Select-Object -First 1
        if ($null -eq $__e -and @($__connectErrors).Count -eq 1) { $__e = @($__connectErrors)[0] }
        $__results[[string]$__h.name].error = if ($null -ne $__e) { 'Could not connect: ' + $__e.ToString() } else { 'Could not connect.' }
        $__results[[string]$__h.name].connect_failed = $true
      }
    }
  }
  $__block = [scriptblock]::Create(${decode(toBase64(REMOTE_COMMAND_BLOCK))})
  $__queue = New-Object System.Collections.Queue
  foreach ($__h in @($__spec.hosts)) { if (-not $__results[[string]$__h.name].error) { $__queue.Enqueue($__h) } }
  $__timeout = [double]$__spec.timeout_ms
  while ($__queue.Count -gt 0 -or $__running.Count -gt 0) {
    while ($__queue.Count -gt 0 -and $__running.Count -lt [int]$__spec.parallel) {
      $__h = $__queue.Dequeue()
      try {
        $__job = Invoke-Command -Session $global:EdithRemoteSessions[[string]$__h.name] -ScriptBlock $__block -ArgumentList ([string]$__spec.command), ([string]$__spec.data) -AsJob -ErrorAction Stop
        $__running[$__job.Id] = @{ name = [string]$__h.name; job = $__job; started = [DateTime]::UtcNow }
      } catch {
        $__results[[string]$__h.name].error = 'Could not start the command: ' + $_.Exception.Message
        $__results[[string]$__h.name].duration_ms = 0
      }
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
        $__out = @(Receive-Job -Job $__job -ErrorAction SilentlyContinue -ErrorVariable __jobErrors)
        $__value = $__out | Where-Object { $null -ne $_ -and $null -ne $_.PSObject.Properties['edith_result'] } | Select-Object -Last 1
        if ($null -ne $__value) {
          $__r.output = [string]$__value.output
          $__r.exit_code = [int]$__value.exit_code
          $__r.had_errors = [bool]$__value.had_errors
          if ($__value.error) { $__r.error = [string]$__value.error }
          if ($__value.output_truncated) { $__r.output_truncated = $true }
        } else {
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
    }
  }
} finally {
  foreach ($__entry in @($__running.Values)) {
    Stop-Job -Job $__entry.job -ErrorAction SilentlyContinue
    Remove-Job -Job $__entry.job -Force -ErrorAction SilentlyContinue
    $__results[$__entry.name].cancelled = $true
    $__results[$__entry.name].error = 'Stopped before the remote command finished; its outcome is unknown.'
  }
  [System.IO.File]::WriteAllText([string]$__spec.result_path, (ConvertTo-Json -InputObject @($__results.Values) -Depth 4 -Compress), $__utf8)
}
`;
}

// Identifies a host's connection settings; a cached PSSession is reused only
// while these are unchanged.
const connectionKey = (host) => [host.address, host.port ?? "", host.use_ssl ? 1 : 0, host.auth, host.credential_ref ?? ""].join("|");

export function winRmHostSpec(host, { credentialDir } = {}) {
  return {
    name: host.name, address: host.address, port: host.port ?? null, use_ssl: Boolean(host.use_ssl), key: connectionKey(host),
    credential_path: host.auth === "credential" && host.credential_ref ? credentialPath(host.credential_ref, credentialDir) : null,
  };
}

function readResultFile(path) {
  try {
    const value = JSON.parse(readFileSync(path, "utf8").replace(/^﻿/, ""));
    return Array.isArray(value) ? value : value ? [value] : [];
  } catch { return null; }
}

// Returns the WinRM transport: (request) => per-host results. `sessionFor`
// maps the chat's feature state to its PowerShellSession.
export function createWinRmTransport({ sessionFor, credentialDir } = {}) {
  return async function runWinRm({ hosts, command, data, timeoutMs, parallel, signal, state }) {
    const session = sessionFor?.(state);
    if (!session) return hosts.map((host) => ({ host: host.name, error: "WinRM needs EDITH running on Windows." }));
    const directory = mkdtempSync(join(tmpdir(), "edith-remote-"));
    const resultPath = join(directory, "result.json");
    try {
      const spec = { hosts: hosts.map((host) => winRmHostSpec(host, { credentialDir })), command, ...(data ? { data } : {}), timeout_ms: timeoutMs, parallel, open_timeout_ms: OPEN_TIMEOUT_MS, result_path: resultPath };
      const waves = Math.ceil(hosts.length / parallel);
      const budget = Math.min(MAX_SHELL_TIMEOUT_MS, OPEN_TIMEOUT_MS * 2 + waves * (timeoutMs + 2_000) + 10_000);
      const run = await session.run({ command: buildWinRmScript(spec), timeout_ms: budget }, { signal });
      const results = readResultFile(resultPath);
      if (results) return results;
      const reason = run.error || String(run.stderr || "").trim().split(/\r?\n/).slice(-3).join(" ") || "The WinRM run reported no results.";
      return hosts.map((host) => ({ host: host.name, error: reason.slice(0, 500), ...(run.timed_out ? { timed_out: true } : {}), ...(run.cancelled ? { cancelled: true } : {}) }));
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  };
}

// ---------------------------------------------------------------------------
// SSH

const shQuote = (text) => `'${String(text).replace(/'/g, "'\\''")}'`;

// The ssh argument array for one host. No local shell is involved; the
// address is validated and follows "--", so it can never be an option.
export function sshArguments(host, command, { connectTimeoutSeconds = 10 } = {}) {
  if (!isValidAddress(host?.address)) throw new Error(`Invalid address for host ${host?.name}.`);
  if (host.user !== undefined && !/^[A-Za-z0-9._][A-Za-z0-9._-]{0,63}$/.test(host.user)) throw new Error(`Invalid user for host ${host.name}.`);
  const remoteCommand = host.os === "windows"
    ? `powershell -NoProfile -NonInteractive -EncodedCommand ${encodePowerShellCommand(command)}`
    : `bash -c ${shQuote(command)}`;
  return [
    "-o", "BatchMode=yes", "-o", `ConnectTimeout=${connectTimeoutSeconds}`, "-T",
    ...(host.port ? ["-p", String(host.port)] : []),
    ...(host.user ? ["-l", host.user] : []),
    "--", host.address, remoteCommand,
  ];
}

export const SSH_EXECUTABLE = "ssh";

// Runs one command over ssh. Resolves { host, exit_code, output, error?,
// timed_out?, cancelled?, duration_ms }.
// onOutput(text): the host's output as it arrives, for the user's view only.
export function runSsh(host, command, { timeoutMs = DEFAULT_REMOTE_TIMEOUT_MS, signal, spawnProcess = spawn, onOutput } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    let args;
    try { args = sshArguments(host, command); } catch (error) { resolve({ host: host.name, error: error.message, duration_ms: 0 }); return; }
    if (signal?.aborted) { resolve({ host: host.name, error: "Cancelled before execution.", cancelled: true, duration_ms: 0 }); return; }
    let child;
    try { child = spawnProcess(SSH_EXECUTABLE, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }); }
    catch (error) { resolve({ host: host.name, error: `Could not start ssh: ${error.message}`, duration_ms: 0 }); return; }
    let stdout = "";
    let stderr = "";
    let stopped = null;
    let truncated = false;
    const append = (current, chunk) => {
      if (current.length >= MAX_HOST_OUTPUT_CHARS) { truncated = true; return current; }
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
      else if (stopped === "timed_out") { result.timed_out = true; result.error = `Timed out after ${timeoutMs} ms; ssh was stopped.`; }
      else if (stopped === "cancelled") { result.cancelled = true; result.error = "Cancelled; the remote command's outcome is unknown."; }
      else {
        result.exit_code = code;
        if (code === 255) result.error = `ssh could not connect or authenticate: ${stderr.trim().split(/\r?\n/).slice(-2).join(" ").slice(0, 300) || "exit 255"}. EDITH uses key authentication only (BatchMode); the host key must already be known.`;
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

// Runs `task` for each item with at most `limit` running at once.
export async function mapLimit(items, limit, task) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await task(items[index], index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

// Enforces the per-host timeout around any SSH transport (including
// injected ones): aborts it and reports timed_out.
async function withHostTimeout(host, timeoutMs, signal, run) {
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  let timer;
  const expired = new Promise((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve({ host: host.name, timed_out: true, error: `Timed out after ${timeoutMs} ms.`, duration_ms: timeoutMs });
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
  const ok = !result.error && !result.timed_out && !result.cancelled && result.exit_code === 0 && !result.had_errors;
  const row = { host: host.name, transport: host.transport, ok, exit_code: result.exit_code ?? null, duration_ms: result.duration_ms ?? null };
  if (host.transport === "winrm") row.had_errors = Boolean(result.had_errors);
  if (result.error) row.error = String(result.error).slice(0, 500);
  for (const flag of ["timed_out", "cancelled", "connect_failed", "session_broken", "output_truncated"]) if (result[flag]) row[flag] = true;
  if (result.session) row.session = result.session;
  const clipped = clip(output, budget);
  row.output_head = clipped.head;
  if (clipped.tail !== undefined) { row.output_tail = clipped.tail; row.output_omitted_chars = clipped.omitted_chars; }
  if (stderr.trim()) row.stderr_tail = stderr.trim().slice(-Math.min(500, budget));
  return row;
}

function fullOutputText(rows, results, targets) {
  const sections = [`EDITH run_remote full output, saved ${new Date().toISOString()}`, `hosts: ${targets.length}`, ""];
  targets.forEach((host, index) => {
    const result = results[index] ?? {};
    const row = rows[index];
    sections.push(`===== ${host.name} (${host.transport}, ${row.ok ? "ok" : "failed"}, exit ${row.exit_code ?? "none"}, ${row.duration_ms ?? "?"} ms) =====`);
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
    parallel = normalizeParallel(args.parallel ?? args.throttle);
  } catch (error) { return { error: error.message, not_executed: true }; }
  if (signal?.aborted) return { error: "Cancelled before execution; nothing ran.", not_executed: true };
  const started = Date.now();
  const winrmHosts = targets.filter((host) => host.transport === "winrm");
  const sshHosts = targets.filter((host) => host.transport === "ssh");
  const [winrmResults, sshResults] = await Promise.all([
    winrmHosts.length
      ? Promise.resolve(winrm ? winrm({ hosts: winrmHosts, command, ...(data ? { data } : {}), timeoutMs, parallel, signal, state }) : winrmHosts.map((host) => ({ host: host.name, error: "WinRM is unavailable." })))
        .catch((error) => winrmHosts.map((host) => ({ host: host.name, error: error.message })))
      : [],
    mapLimit(sshHosts, parallel, (host) => withHostTimeout(host, timeoutMs, signal, (hostSignal) => ssh(host, command, { timeoutMs, signal: hostSignal,
      ...(onOutput ? { onOutput: prefixLines(onOutput, targets.length > 1 ? `[${host.name}] ` : "") } : {}) }))
      .catch((error) => ({ host: host.name, error: error.message }))),
  ]);
  const byName = new Map([...winrmResults, ...sshResults].filter(Boolean).map((result) => [result.host, result]));
  const results = targets.map((host) => byName.get(host.name) ?? { host: host.name, error: "No result was reported for this host." });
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
  if (summary.failed) result.error_summary = `${summary.failed} of ${summary.hosts} host${summary.hosts === 1 ? "" : "s"} failed.`;
  // Every host failing is a failed step (later dependent steps stop);
  // partial failure is reported per host.
  if (!summary.ok) result.error = `The command failed on all ${summary.hosts} host${summary.hosts === 1 ? "" : "s"}; see results.`;
  // Counts only: host names, commands and output never reach diagnostics.
  recordDiagnostic("remote_run", { count: summary.hosts, ok: summary.ok, dropped: summary.failed, duration_ms: summary.duration_ms });
  return result;
}

// ---------------------------------------------------------------------------
// Scripts and programs on WinRM hosts (script_run host, safe changes)

// The WinRM transport bound to a chat's persistent PowerShell session (the
// same PSSession cache run_remote uses). `state` is the chat's shell-session
// feature state.
export const chatWinRm = createWinRmTransport({ sessionFor: (state) => (process.platform === "win32" && state ? sessionFor(state) : null) });

export const REMOTE_FILE_BUDGET_BYTES = 1_200_000;
const FILE_LINE = "EDITH-FILE:";
const SKIPPED_LINE = "EDITH-SKIPPED:";

// Runs on the remote host with one argument: JSON { files: { name: base64 },
// collect, max_collect_bytes }. It writes the files into a private temp
// folder, runs main.ps1 there in a child Windows PowerShell (-File, so
// `exit N` and terminating errors give the same exit codes as a local
// powershell.exe; the child's -ExecutionPolicy Bypass affects only that
// process), then prints the files whose names start with `collect` as
// EDITH-FILE:<name>:<base64> lines (bounded) and removes the folder. Nothing
// from the data is ever turned into code here; main.ps1 is EDITH-generated.
export const REMOTE_CHILD_COMMAND = String.raw`
param($__edithData)
$ErrorActionPreference = 'Stop'
$__d = $__edithData | ConvertFrom-Json
$__dir = Join-Path ([System.IO.Path]::GetTempPath()) ('edith-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $__dir -Force | Out-Null
try {
  foreach ($__f in @($__d.files.PSObject.Properties)) {
    if ([System.IO.Path]::GetFileName([string]$__f.Name) -ne [string]$__f.Name) { throw 'Invalid file name.' }
    [System.IO.File]::WriteAllBytes((Join-Path $__dir ([string]$__f.Name)), [Convert]::FromBase64String([string]$__f.Value))
  }
  try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch { }
  $ErrorActionPreference = 'Continue'
  $__exe = Join-Path $PSHOME 'powershell.exe'
  & $__exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $__dir 'main.ps1') 2>&1 | ForEach-Object { [string]$_ }
  $__code = $LASTEXITCODE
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
export function parseChildOutput(text) {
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
    results = await winrm({ hosts: [host], command: REMOTE_CHILD_COMMAND, data, timeoutMs: Math.min(normalizeRemoteTimeout(timeoutMs), MAX_SHELL_TIMEOUT_MS), parallel: 1, signal, state });
  } catch (error) { results = [{ host: host.name, error: error.message }]; }
  const result = (results ?? []).find((entry) => entry?.host === host.name) ?? { host: host.name, error: "No result was reported for this host." };
  const parsed = parseChildOutput(result.output);
  return { ...result, output: parsed.output, files: parsed.files, skipped: parsed.skipped };
}

// The child script for a saved script: parameters are read from params.json
// next to it and splatted, exactly like the local buildRunCommand.
const SCRIPT_LAUNCHER = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch { }
$edithParams = @{}
$edithJson = [System.IO.File]::ReadAllText((Join-Path $PSScriptRoot 'params.json'), [System.Text.Encoding]::UTF8)
foreach ($edithProperty in @((ConvertFrom-Json -InputObject $edithJson).PSObject.Properties)) { $edithParams[$edithProperty.Name] = $edithProperty.Value }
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

// PowerShell that sets $__connect for Invoke-Command against `host`.
export function connectScript(host, { credentialDir } = {}) {
  if (host.transport !== "winrm") throw new Error(`${host.name} uses ${host.transport}; this needs a WinRM (Windows) host.`);
  if (!isValidAddress(host.address)) throw new Error(`Invalid address for host ${host.name}.`);
  const lines = [
    `$__connect = @{ ComputerName = '${host.address}'; ErrorAction = 'Stop'; SessionOption = (New-PSSessionOption -OpenTimeout ${OPEN_TIMEOUT_MS} -CancelTimeout 5000) }`,
  ];
  if (host.port) lines.push(`$__connect.Port = ${Number(host.port)}`);
  if (host.use_ssl) lines.push("$__connect.UseSSL = $true");
  if (host.auth === "credential" && host.credential_ref) {
    lines.push(`$__connect.Credential = Import-Clixml -LiteralPath ${psQuote(credentialPath(host.credential_ref, credentialDir))}`);
  }
  return lines.join("\n");
}

// Shared by health_check_run and event_log_query: the hosts a `host`
// argument names, as { name, remote } (remote undefined for this machine).
export function remoteTargets(hostArgument) {
  if (hostArgument === undefined || hostArgument === null || hostArgument === "" || isLocalHostName(hostArgument)) return [{ name: "localhost" }];
  return resolveTargets([hostArgument]).map((host) => {
    try { return { name: host.name, remote: { name: host.name, connect: connectScript(host) } }; }
    catch (error) { return { name: host.name, error: error.message }; }
  });
}

// ---------------------------------------------------------------------------
// host_test

export function tcpProbe(address, port, { timeoutMs = 5_000 } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    const socket = createConnection({ host: address, port });
    const done = (open, error) => { socket.destroy(); resolve({ port, open, ms: Date.now() - started, ...(error ? { error } : {}) }); };
    socket.setTimeout(timeoutMs, () => done(false, "timed out"));
    socket.once("connect", () => done(true));
    socket.once("error", (error) => done(false, error.code || error.message));
  });
}

const WSMAN_SCRIPT = String.raw`
$p = @{ ComputerName = [string]$params.address; ErrorAction = 'Stop' }
if ($params.port) { $p.Port = [int]$params.port }
if ($params.use_ssl) { $p.UseSSL = $true }
$result = @{ wsman = $false; authenticated = $false }
try { Test-WSMan @p | Out-Null; $result.wsman = $true } catch { $result.wsman_error = $_.Exception.Message }
if ($result.wsman) {
  try {
    if ($params.credential_path) { $p.Credential = Import-Clixml -LiteralPath ([string]$params.credential_path); $p.Authentication = 'Negotiate' }
    else { $p.Authentication = 'Default' }
    Test-WSMan @p | Out-Null
    $result.authenticated = $true
  } catch { $result.auth_error = $_.Exception.Message }
  $p = $null
}
Write-EdithResult $result
`;

const firstLine = (text) => String(text ?? "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 300);

// Read-only connectivity test. `deps` lets tests replace the probes.
export async function hostTest(host, { signal, probe = tcpProbe, runJson = runPowerShellJson, ssh = runSsh, credentialDir } = {}) {
  const started = Date.now();
  const port = host.port ?? (host.transport === "ssh" ? 22 : host.use_ssl ? 5986 : 5985);
  const tcp = await probe(host.address, port);
  const result = { host: host.name, transport: host.transport, address: host.address, port, tcp_open: tcp.open };
  if (!tcp.open) {
    result.ok = false;
    result.error = `Port ${port} on ${host.address} is not reachable (${tcp.error ?? "closed"}).`;
  } else if (host.transport === "winrm") {
    const credential = host.auth === "credential" && host.credential_ref ? credentialPath(host.credential_ref, credentialDir) : null;
    const run = await runJson(WSMAN_SCRIPT, { params: { address: host.address, port: host.port ?? null, use_ssl: Boolean(host.use_ssl), credential_path: credential }, timeoutMs: 60_000, signal });
    const value = run.value ?? {};
    result.wsman = Boolean(value.wsman);
    result.authenticated = Boolean(value.authenticated);
    result.auth = host.auth === "credential" ? `stored credential ${host.credential_ref}` : "current Windows identity";
    result.ok = result.wsman && result.authenticated;
    const problem = run.error ?? value.__error ?? value.wsman_error ?? value.auth_error;
    if (problem) result.error = firstLine(problem);
  } else {
    const run = await ssh(host, "echo edith-ok", { timeoutMs: 20_000, signal });
    result.authenticated = run.exit_code === 0 && String(run.output ?? "").includes("edith-ok");
    result.ok = result.authenticated;
    if (!result.ok) result.error = firstLine(run.error ?? run.stderr ?? `exit ${run.exit_code}`);
  }
  result.duration_ms = Date.now() - started;
  return result;
}
