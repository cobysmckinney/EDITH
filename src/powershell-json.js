// Runs a read-only PowerShell script that reports structured data. The data
// goes through a private temp file instead of stdout, so results larger than
// runPowerShellScript's short-reply limit (event logs, check batches) survive.
//
// The script body sees:
//   $params              the `params` object (ConvertFrom-Json)
//   $EdithDir            a private temp directory for extra files
//   Write-EdithResult x  stores x (ConvertTo-Json -Depth 8) as the result
// An exception escaping the body becomes { __error, __error_id, __denied }.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runPowerShellScript } from "./powershell-run.js";
import { psQuote } from "./powershell-quote.js";

const toBase64 = (text) => Buffer.from(String(text), "utf8").toString("base64");
const decode = (base64) => `[System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${base64}'))`;

export function powerShellJsonScript(body, { params = {}, directory }) {
  return [
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    `$EdithDir = ${decode(toBase64(directory))}`,
    `$params = ${decode(toBase64(JSON.stringify(params)))} | ConvertFrom-Json`,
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
// (ComputerName, Port, UseSSL, Credential); it never prints anything.
export function remotePowerShellBody(body, { params = {}, files = [], connect }) {
  const remote = [
    "param($__edithParams, $__edithFiles)",
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    "$params = $__edithParams | ConvertFrom-Json",
    "$EdithDir = Join-Path ([System.IO.Path]::GetTempPath()) ('edith-' + [guid]::NewGuid().ToString('N'))",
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
    `$__remoteScript = [scriptblock]::Create(${decode(toBase64(remote))})`,
    `$__remoteParams = ${decode(toBase64(JSON.stringify(params)))}`,
    `$__reply = Invoke-Command @__connect -ScriptBlock $__remoteScript -ArgumentList $__remoteParams, ([string[]]@(${files.map(psQuote).join(", ")}))`,
    "$__connect = $null",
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
  const directory = mkdtempSync(join(tmpdir(), "edith-ps-"));
  try {
    // The script goes in a file (an -EncodedCommand line is limited to 32K
    // characters); the command line only loads and runs it.
    const scriptPath = join(directory, "script.ps1");
    const script = remote ? remotePowerShellBody(body, { params, files, connect: remote.connect }) : body;
    writeFileSync(scriptPath, powerShellJsonScript(script, { params, directory }), { encoding: "utf8", mode: 0o600 });
    const loader = `& ([scriptblock]::Create([System.IO.File]::ReadAllText(${decode(toBase64(scriptPath))}, [System.Text.Encoding]::UTF8)))`;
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
    rmSync(directory, { recursive: true, force: true });
  }
}
