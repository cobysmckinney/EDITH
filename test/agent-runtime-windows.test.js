// Opt-in Windows acceptance cases, never launched by the portable Linux suite.
// PowerShell-only failures remain a live Windows verification gate.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const enabled = process.platform === "win32" && process.env.EDITH_WINDOWS_RUNTIME_TESTS === "1";
const fixture = mkdtempSync(join(tmpdir(), "edith-runtime-windows-"));
const oldHome = process.env.HOME;
const oldProfile = process.env.USERPROFILE;
process.env.HOME = fixture; process.env.USERPROFILE = fixture;
const workspace = join(fixture, "workspace"); mkdirSync(workspace);
const { runShellTool } = await import("../src/shell.js");
after(() => {
  if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome;
  if (oldProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = oldProfile;
  rmSync(fixture, { recursive: true, force: true });
});
for (const [name, command, expected] of [
  ["native benign stderr remains successful", "& $env:ComSpec /d /c 'echo fixture-warning 1>&2 & exit /b 0'", 0],
  ["native exit 7 is preserved", "& $env:ComSpec /d /c 'exit /b 7'", 7],
  ["PowerShell Write-Error is not reported as success", "Write-Error 'fixture error'", "failure"],
  ["missing cmdlet is not reported as success", "Invoke-EdithDefinitelyMissingFixtureCmdlet", "failure"],
  ["terminating throw is not reported as success", "throw 'fixture exception'", "failure"],
]) {
  test(`Windows verification: ${name}`, { skip: !enabled }, async () => {
    const result = await runShellTool({ command, cwd: workspace, timeout_ms: 10000 });
    assert.equal(result.error, undefined, JSON.stringify(result));
    if (expected === "failure") assert.notEqual(result.exit_code, 0, JSON.stringify(result));
    else assert.equal(result.exit_code, expected, JSON.stringify(result));
  });
}
