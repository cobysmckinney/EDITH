// TEMPORARY: reproduces the env the failing Windows tests give powershell.exe.
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { powerShellArguments } from "../src/shell.js";

const probe = String.raw`
"PSModulePath: $env:PSModulePath"
"USERPROFILE: $env:USERPROFILE  HOME: $env:HOME  cwd: $((Get-Location).Path)"
"Documents: $([Environment]::GetFolderPath('MyDocuments'))"
foreach ($m in 'Microsoft.PowerShell.Utility', 'Microsoft.PowerShell.Security') {
  try { Import-Module $m -ErrorAction Stop; "$m OK" }
  catch {
    "$m FAIL"
    $e = $_.Exception; $depth = 0
    while ($e -and $depth -lt 6) { "  [$depth] $($e.GetType().FullName): $($e.Message)"; $e = $e.InnerException; $depth++ }
  }
}
try { $null = Get-FileHash -LiteralPath "$PSHOME\powershell.exe"; 'Get-FileHash OK' } catch { "Get-FileHash FAIL: $($_.Exception.Message)" }
`;
const run = (label, env, cwd) => {
  const result = spawnSync("powershell.exe", powerShellArguments(probe), { env, cwd, encoding: "utf8", windowsHide: true });
  console.log(`===== ${label}\n${result.stdout}\n${result.stderr.slice(0, 3000)}`);
};
const fixture = mkdtempSync(join(tmpdir(), "edith-diag-"));
const home = join(fixture, "home"), workspace = join(fixture, "workspace");
mkdirSync(home); mkdirSync(workspace);
run("A: node's inherited env", process.env, process.cwd());
run("B: HOME/USERPROFILE -> temp home (as the tests)", { ...process.env, HOME: home, USERPROFILE: home }, process.cwd());
run("C: B + cwd temp workspace", { ...process.env, HOME: home, USERPROFILE: home }, workspace);
run("D: only USERPROFILE changed", { ...process.env, USERPROFILE: home }, process.cwd());
run("E: only HOME changed", { ...process.env, HOME: home }, process.cwd());
