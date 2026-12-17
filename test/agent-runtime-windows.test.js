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
  ["PowerShell Write-Error is not reported as success", "Write-Error 'fixture error'", 1],
  ["missing cmdlet is not reported as success", "Invoke-EdithDefinitelyMissingFixtureCmdlet", 1],
  ["terminating throw is not reported as success", "throw 'fixture exception'", 1],
]) {
  test(`Windows verification: ${name}`, { skip: !enabled }, async () => {
    // An unknown cmdlet can take longer to resolve on a busy Windows
    // runner. Give the shell time to report its actual exit code.
    const result = await runShellTool({ command, cwd: workspace, timeout_ms: 30_000 });
    assert.equal(result.error, undefined, JSON.stringify(result));
    assert.equal(result.exit_code, expected, JSON.stringify(result));
  });
}
