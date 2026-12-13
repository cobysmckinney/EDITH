// Reading Wingman's JSON in PowerShell (src/powershell-json.js
// ConvertFrom-EdithJson): text that looks like a date stays text on every
// edition. PowerShell 7's ConvertFrom-Json turns "2024-05-01T10:00:00Z" into
// a [datetime]; Windows PowerShell 5.1 keeps it. The text checks run
// everywhere; the behaviour checks run where the PowerShell Wingman starts is
// PowerShell 7 (powerShellHost, by its full path).
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { powerShellHost } from "../src/windows-system.js";
import { spawnPowerShellSync } from "./powershells.js";

const { PS_JSON_READER, PS_PLAIN_TEXT, powerShellJsonScript, remotePowerShellBody, runPowerShellJson } = await import("../src/powershell-json.js");
const remote = await import("../src/remote.js");

const host = powerShellHost();
const havePwsh = host.edition === "core" && host.installed ? false : "PowerShell 7 is not installed";

// The text of a script with the reader's own definition taken out.
const withoutReader = (script) => script.replace(PS_JSON_READER, "");

test("the reader keeps strings on every edition: ConvertFrom-Json on 5.1, -DateKind String on 7.5+, System.Text.Json on 7.0-7.4", () => {
  assert.match(PS_JSON_READER, /if \(\$PSVersionTable\.PSEdition -ne 'Core'\) \{ return \(ConvertFrom-Json -InputObject \$Json\) \}/);
  assert.match(PS_JSON_READER, /Parameters\.ContainsKey\('DateKind'\)\) \{ return \(ConvertFrom-Json -InputObject \$Json -DateKind String\) \}/);
  assert.match(PS_JSON_READER, /Add-Type -AssemblyName System\.Text\.Json/);
  assert.match(PS_JSON_READER, /\[System\.Text\.Json\.JsonDocument\]::Parse\(\$Json\)/);
  assert.match(PS_JSON_READER, /'String' \{ return \$Element\.GetString\(\) \}/);
  assert.doesNotMatch(PS_JSON_READER, /JavaScriptSerializer|Newtonsoft/, "neither exists on every PowerShell 7");
  assert.equal(PS_PLAIN_TEXT, "if ($PSStyle) { $PSStyle.OutputRendering = 'PlainText' }");
});

test("JSON scripts, local and remote, read $params with the reader and print plain text", () => {
  const local = powerShellJsonScript("Write-EdithResult 1", { params: { when: "2024-05-01T10:00:00Z" }, directory: "C:\\temp\\x" });
  assert.match(local, /\$params = ConvertFrom-EdithJson \(\[System\.Text\.Encoding\]::UTF8\.GetString/, "an expression argument is in parentheses");
  assert.ok(local.includes(PS_PLAIN_TEXT));
  assert.doesNotMatch(withoutReader(local), /ConvertFrom-Json/);
  const body = remotePowerShellBody("Write-EdithResult 1", { params: {}, connect: "$__connect = @{}" });
  // The part that runs on the host travels as base64 text.
  const onHost = Buffer.from(/\$__remoteScript = \[scriptblock\]::Create\(\[System\.Text\.Encoding\]::UTF8\.GetString\(\[Convert\]::FromBase64String\('([^']+)'\)/.exec(body)[1], "base64").toString("utf8");
  assert.match(onHost, /\$params = ConvertFrom-EdithJson \$__edithParams/);
  assert.ok(onHost.includes(PS_PLAIN_TEXT));
  assert.doesNotMatch(withoutReader(onHost), /ConvertFrom-Json/);
  assert.doesNotMatch(body, /ConvertFrom-Json/);
});

test("remote programs read their data and a saved script's parameters with the reader", async () => {
  const requests = [];
  const winrm = async (request) => { requests.push(request); return [{ host: "h", output: "" }]; };
  const host = { name: "h", address: "h.example", transport: "winrm", os: "windows", tags: [] };
  await remote.runRemoteChild(host, { files: { "main.ps1": "exit 0" }, winrm });
  await remote.runRemoteScript({ hosts: ["h"], script: "param($When) $When", parameters: { When: "2024-05-01T10:00:00Z" } }, { winrm, hosts: [host] });
  const child = requests[0].command;
  assert.match(child, /\$__d = ConvertFrom-EdithJson \$__edithData/);
  assert.doesNotMatch(withoutReader(child), /ConvertFrom-Json/);
  const launcher = Buffer.from(JSON.parse(requests[1].data).files["main.ps1"], "base64").toString("utf8");
  assert.match(launcher, /ConvertFrom-EdithJson \$edithJson/);
  assert.doesNotMatch(withoutReader(launcher), /ConvertFrom-Json/);
  // The child runs in the endpoint's own edition and fails loudly when it cannot start.
  assert.match(child, /Join-Path \$PSHOME \$\(if \(\$PSVersionTable\.PSEdition -eq 'Core'\) \{ 'pwsh\.exe' \} else \{ 'powershell\.exe' \}\)/);
  assert.match(child, /if \(\$null -eq \$__code\) \{ throw/);
  // The WinRM run itself.
  let script = "";
  const transport = remote.createWinRmTransport({ sessionFor: () => ({ run: async ({ command }) => { script = command; return {}; } }) });
  await transport({ hosts: [host], command: "Get-Date", timeoutMs: 1_000, parallel: 1 });
  assert.match(script, /\$__spec = ConvertFrom-EdithJson \(/);
  assert.match(script, /ConfigurationName = \$__endpoint/);
  assert.doesNotMatch(withoutReader(script), /ConvertFrom-Json/);
});

test("ConvertFrom-EdithJson keeps date-like text as text in PowerShell 7, on both of its paths", { skip: havePwsh, timeout: 120_000 }, () => {
  const json = JSON.stringify({ when: "2024-05-01T10:00:00Z", day: "2020-01-01", n: 5, big: 5_000_000_000, f: 1.5, yes: true, none: null,
    list: ["2024-05-01T10:00:00Z"], empty: [], nested: { at: "2024-05-01T10:00:00+02:00" } });
  const report = "'{0}|{1}|{2}|{3}|{4}|{5}|{6}|{7}|{8}|{9}|{10}' -f $x.when.GetType().Name, $x.when, $x.day.GetType().Name, $x.n, $x.big, $x.f, $x.yes, ($null -eq $x.none), $x.list[0].GetType().Name, @($x.empty).Count, $x.nested.at";
  const directory = mkdtempSync(join(tmpdir(), "edith-json-"));
  try {
    const file = join(directory, "check.ps1");
    writeFileSync(file, `${PS_JSON_READER}
$json = [IO.File]::ReadAllText('${join(directory, "data.json").replace(/'/g, "''")}')
$x = ConvertFrom-EdithJson $json
${report}
Add-Type -AssemblyName System.Text.Json
$document = [System.Text.Json.JsonDocument]::Parse($json)
$x = ConvertFrom-EdithJsonElement $document.RootElement
${report}
$x.empty.GetType().Name
`);
    writeFileSync(join(directory, "data.json"), json);
    const result = spawnPowerShellSync(host, ["-NoProfile", "-NonInteractive", "-File", file], { encoding: "utf8", timeout: 60_000 });
    const lines = result.stdout.trim().split(/\r?\n/);
    const expected = "String|2024-05-01T10:00:00Z|String|5|5000000000|1.5|True|True|String|0|2024-05-01T10:00:00+02:00";
    assert.equal(lines[0], expected, result.stderr);
    assert.equal(lines[1], expected, `the 7.0-7.4 path: ${result.stderr}`);
    assert.equal(lines[2], "Object[]", "an empty array stays an array");
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("a JSON script's $params keeps date-like text and its output is plain text in PowerShell 7", { skip: havePwsh, timeout: 120_000 }, async () => {
  const run = async (loader) => {
    const result = spawnPowerShellSync(host, ["-NoProfile", "-NonInteractive", "-Command", loader], { encoding: "utf8", timeout: 60_000 });
    return { stdout: result.stdout, stderr: result.stderr };
  };
  const result = await runPowerShellJson("Write-EdithResult @{ kind = $params.when.GetType().Name; when = $params.when; rendering = [string]$PSStyle.OutputRendering }",
    { params: { when: "2024-05-01T10:00:00Z" }, run });
  assert.deepEqual(result.value, { kind: "String", when: "2024-05-01T10:00:00Z", rendering: "PlainText" });
});
