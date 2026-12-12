// Windows acceptance cases for how run_shell reports PowerShell failures.
// They run wherever the suite runs on Windows, CI's Windows job included.
import test from "node:test";
import assert from "node:assert/strict";
import { fixtureHome } from "./helpers/fixture-home.js";

const enabled = process.platform === "win32";
// HOME is set before src/ is imported; the folder is removed with retries.
const { workspace } = fixtureHome("runtime-windows", { workspace: true });
const { runShellTool } = await import("../src/shell.js");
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
