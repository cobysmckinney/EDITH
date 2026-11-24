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

// Resolves { value, files: { name: text } } or { error, outcome_unknown? }.
// `files` lists extra file names the script writes into $EdithDir.
export async function runPowerShellJson(body, { params = {}, timeoutMs = 60_000, signal, files = [], run = runPowerShellScript } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "edith-ps-"));
  try {
    // The script goes in a file (an -EncodedCommand line is limited to 32K
    // characters); the command line only loads and runs it.
    const scriptPath = join(directory, "script.ps1");
    writeFileSync(scriptPath, powerShellJsonScript(body, { params, directory }), { encoding: "utf8", mode: 0o600 });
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
