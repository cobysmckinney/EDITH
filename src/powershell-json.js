// Runs a read-only PowerShell script that reports structured data. The data
// goes through a private temp file instead of stdout, so results larger than
// runPowerShellScript's short-reply limit (event logs, check batches) survive.
//
// The script body sees:
//   $params              the `params` object (ConvertFrom-EdithJson)
//   $EdithDir            a private temp directory for extra files
//   Write-EdithResult x  stores x (ConvertTo-Json -Depth 8) as the result
// An exception escaping the body becomes { __error, __error_id, __denied }.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { removeTreeSync } from "./core/remove-tree.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runPowerShellScript } from "./powershell-run.js";
import { refuseLiveRemoteUnderTests } from "./test-remote-guard.js";
import { psQuote, psEmbeddedText } from "./powershell-quote.js";

// ConvertFrom-EdithJson: reads JSON that Wingman wrote, keeping every string
// a string on every PowerShell edition. ConvertFrom-Json in PowerShell 7
// turns strings that look like ISO-8601 dates ("2024-05-01T10:00:00Z", a
// registry value, a script parameter) into [datetime], which then prints as
// "05/01/2024 10:00:00"; Windows PowerShell 5.1 keeps them as text (its
// JavaScriptSerializer only converts "\/Date(...)\/", which JSON.stringify
// never writes). So:
// - Windows PowerShell 5.1: ConvertFrom-Json.
// - PowerShell 7.5 and later: ConvertFrom-Json -DateKind String.
// - PowerShell 7.0-7.4: System.Text.Json's JsonDocument, part of .NET in
//   every PowerShell 7 (.NET Core 3.1 and later), which never interprets
//   strings. JavaScriptSerializer does not exist there, and Newtonsoft
//   (behind ConvertFrom-Json 7.0-7.4) is an implementation detail of
//   PowerShell, not a public part of it.
// The result has ConvertFrom-Json's shape: objects are [pscustomobject] with
// their properties in order, arrays object[], whole numbers [int] (or [long]
// when larger), other numbers [double].
export const PS_JSON_READER = String.raw`
function ConvertFrom-EdithJsonElement($Element) {
  switch ([string]$Element.ValueKind) {
    'Object' {
      $edithObject = [ordered]@{}
      foreach ($edithProperty in $Element.EnumerateObject()) { $edithObject[$edithProperty.Name] = ConvertFrom-EdithJsonElement $edithProperty.Value }
      return [pscustomobject]$edithObject
    }
    'Array' {
      $edithItems = New-Object System.Collections.Generic.List[object]
      foreach ($edithItem in $Element.EnumerateArray()) { $edithItems.Add((ConvertFrom-EdithJsonElement $edithItem)) }
      return , $edithItems.ToArray()
    }
    'String' { return $Element.GetString() }
    'Number' {
      $edithLong = [long]0
      if ($Element.TryGetInt64([ref]$edithLong)) {
        if ($edithLong -ge [int]::MinValue -and $edithLong -le [int]::MaxValue) { return [int]$edithLong }
        return $edithLong
      }
      return $Element.GetDouble()
    }
    'True' { return $true }
    'False' { return $false }
    default { return $null }
  }
}
function ConvertFrom-EdithJson([string]$Json) {
  if ($PSVersionTable.PSEdition -ne 'Core') { return (ConvertFrom-Json -InputObject $Json) }
  if ((Get-Command ConvertFrom-Json).Parameters.ContainsKey('DateKind')) { return (ConvertFrom-Json -InputObject $Json -DateKind String) }
  Add-Type -AssemblyName System.Text.Json
  $edithDocument = [System.Text.Json.JsonDocument]::Parse($Json)
  try { return (ConvertFrom-EdithJsonElement $edithDocument.RootElement) } finally { $edithDocument.Dispose() }
}
`;

// Formatted text (Out-String, a custom target's output, a health check's
// output) is compared between runs: PowerShell 7.2 and later may add ANSI
// colour codes to it, so they are switched off. $PSStyle does not exist in
// Windows PowerShell 5.1.
export const PS_PLAIN_TEXT = "if ($PSStyle) { $PSStyle.OutputRendering = 'PlainText' }";


export function powerShellJsonScript(body, { params = {}, directory }) {
  return [
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    PS_PLAIN_TEXT,
    PS_JSON_READER,
    `$EdithDir = ${psEmbeddedText(directory)}`,
    `$params = ConvertFrom-EdithJson (${psEmbeddedText(JSON.stringify(params))})`,
    "$__resultPath = Join-Path $EdithDir 'result.json'",
    "function Write-EdithResult($value) {",
    "  $json = ConvertTo-Json -InputObject $value -Depth 8 -Compress",
    "  [System.IO.File]::WriteAllText($__resultPath, $json, (New-Object System.Text.UTF8Encoding $false))",
    "}",
    "try {",
    body,
    "} catch {",
    "  $denied = ($_.Exception -is [System.UnauthorizedAccessException]) -or ($_.Exception.Message -match 'unauthorized|access is denied|0x80070005')",
    "  Write-EdithResult @{ __error = $_.Exception.Message; __error_id = [string]$_.FullyQualifiedErrorId; __denied = [bool]$denied }",
    "}",
    "Write-Output 'edith-done'",
  ].join("\n");
}

function readOptional(path) {
  try { return readFileSync(path, "utf8").replace(/^﻿/, ""); } catch { return null; }
}

// The same body run on a remote computer with Invoke-Command. The remote side
// gets the same contract ($params, $EdithDir as a private remote temp folder,
// Write-EdithResult), and returns result.json plus the named files as text,
// which this local wrapper writes into the local $EdithDir. `connect` is
// PowerShell that sets $__connect, the Invoke-Command connection splat
// (ComputerName, Port, UseSSL, Credential, ConfigurationName, or Session);
// it never prints anything. A session it opened ($__connectSession) is
// closed here.
export function remotePowerShellBody(body, { params = {}, files = [], connect }) {
  const remote = [
    "param($__edithParams, $__edithFiles)",
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    PS_PLAIN_TEXT,
    PS_JSON_READER,
    "$params = ConvertFrom-EdithJson $__edithParams",
    "$EdithDir = Join-Path ([System.IO.Path]::GetTempPath()) ('wingman-' + [guid]::NewGuid().ToString('N'))",
    "New-Item -ItemType Directory -Path $EdithDir -Force | Out-Null",
    "$__resultPath = Join-Path $EdithDir 'result.json'",
    "function Write-EdithResult($value) {",
    "  $json = ConvertTo-Json -InputObject $value -Depth 8 -Compress",
    "  [System.IO.File]::WriteAllText($__resultPath, $json, (New-Object System.Text.UTF8Encoding $false))",
    "}",
    // Dot-sourced so the body keeps this scope; its stray output is dropped
    // so the only object returned is $__out.
    "try {",
    ". {",
    body,
    "} | Out-Null",
    "} catch {",
    "  $denied = ($_.Exception -is [System.UnauthorizedAccessException]) -or ($_.Exception.Message -match 'unauthorized|access is denied|0x80070005')",
    "  Write-EdithResult @{ __error = $_.Exception.Message; __error_id = [string]$_.FullyQualifiedErrorId; __denied = [bool]$denied }",
    "}",
    "$__out = @{ result = $null; files = @{} }",
    "try {",
    "  if (Test-Path -LiteralPath $__resultPath) { $__out.result = [System.IO.File]::ReadAllText($__resultPath) }",
    "  foreach ($__name in @($__edithFiles)) { $__p = Join-Path $EdithDir $__name; if (Test-Path -LiteralPath $__p) { $__out.files[$__name] = [System.IO.File]::ReadAllText($__p) } }",
    "} finally { Remove-Item -LiteralPath $EdithDir -Recurse -Force -ErrorAction SilentlyContinue }",
    "$__out",
  ].join("\n");
  return [
    connect,
    `$__remoteScript = [scriptblock]::Create(${psEmbeddedText(remote)})`,
    `$__remoteParams = ${psEmbeddedText(JSON.stringify(params))}`,
    `try { $__reply = Invoke-Command @__connect -ScriptBlock $__remoteScript -ArgumentList $__remoteParams, ([string[]]@(${files.map(psQuote).join(", ")})) }`,
    "finally {",
    "  $__connect = $null",
    "  if ($__connectSession) { Remove-PSSession -Session $__connectSession -ErrorAction SilentlyContinue; $__connectSession = $null }",
    "}",
    "$__reply = @($__reply) | Select-Object -Last 1",
    "if ($null -eq $__reply) { throw 'The remote computer returned no result.' }",
    "$__utf8 = New-Object System.Text.UTF8Encoding $false",
    "if ($null -ne $__reply.result) { [System.IO.File]::WriteAllText($__resultPath, [string]$__reply.result, $__utf8) }",
    "if ($null -ne $__reply.files) { foreach ($__entry in $__reply.files.GetEnumerator()) {",
    "  if ([System.IO.Path]::GetFileName([string]$__entry.Key) -ne [string]$__entry.Key) { continue }",
    "  [System.IO.File]::WriteAllText((Join-Path $EdithDir ([string]$__entry.Key)), [string]$__entry.Value, $__utf8)",
    "} }",
  ].join("\n");
}

// Resolves { value, files: { name: text } } or { error, outcome_unknown? }.
// `files` lists extra file names the script writes into $EdithDir.
// `remote: { connect }` runs the body on another computer (see remotePowerShellBody).
export async function runPowerShellJson(body, { params = {}, timeoutMs = 60_000, signal, files = [], run = runPowerShellScript, remote } = {}) {
  // An empty connection map runs the collection wrapper in this PowerShell
  // process. All other test destinations need an injected transport.
  if (remote && remote.connect !== "$__connect = @{}" && run === runPowerShellScript) {
    try { refuseLiveRemoteUnderTests("remote PowerShell"); }
    catch (error) { return { error: error.message, not_executed: true }; }
  }
  const directory = mkdtempSync(join(tmpdir(), "wingman-ps-"));
  try {
    // The script goes in a file (an -EncodedCommand line is limited to 32K
    // characters); the command line only loads and runs it.
    const scriptPath = join(directory, "script.ps1");
    const script = remote ? remotePowerShellBody(body, { params, files, connect: remote.connect }) : body;
    writeFileSync(scriptPath, powerShellJsonScript(script, { params, directory }), { encoding: "utf8", mode: 0o600 });
    const loader = `& ([scriptblock]::Create([System.IO.File]::ReadAllText(${psEmbeddedText(scriptPath)}, [System.Text.Encoding]::UTF8)))`;
    const result = await run(loader, timeoutMs, signal);
    if (result.error) return result;
    const text = readOptional(join(directory, "result.json"));
    if (text === null) return { error: "PowerShell finished without reporting a result." };
    let value;
    try { value = JSON.parse(text); } catch { return { error: "PowerShell reported a result that is not valid JSON." }; }
    const extra = {};
    for (const name of files) extra[name] = readOptional(join(directory, name));
    return { value, files: extra };
  } finally {
    removeTreeSync(directory);
  }
}
