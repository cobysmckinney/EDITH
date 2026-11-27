// run_shell (src/shell.js): native exit codes through the PowerShell
// wrapper, finishing when the shell exits, and long output kept as head and
// tail.

import test from "node:test";
import assert from "node:assert/strict";
import fs, {
  mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, readdirSync, realpathSync, linkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// A home directory with spaces gets its own 8.3 short name on Windows.
const home = mkdtempSync(join(tmpdir(), "edith shell "));
process.env.HOME = home; process.env.USERPROFILE = home;
const workspace = join(home, "workspace");
mkdirSync(workspace);
process.chdir(workspace);
const constants = await import("../src/constants.js");
const { runShellTool, buildPowerShellScript, createOutputBuffer, SHELL_HEAD_CHARS, cleanStderr } = await import("../src/shell.js");
const { boundToolResult } = await import("../src/tool-results.js");
test.after(() => { process.chdir(tmpdir()); rmSync(home, { recursive: true, force: true, maxRetries: 5 }); });
const windows = process.platform === "win32";

// 1. Native exit codes survive the PowerShell wrapper.
test("run_shell preserves native nonzero exit codes on Windows PowerShell", { skip: !windows }, async () => {
  assert.equal((await runShellTool({ command: "cmd /c exit 7" })).exit_code, 7);
  assert.equal((await runShellTool({ command: "cmd /c exit 7; Write-Output after" })).exit_code, 7);
  assert.equal((await runShellTool({ command: "Write-Output fine" })).exit_code, 0);
  assert.equal((await runShellTool({ command: "Write-Error boom" })).exit_code, 1);
  assert.match(buildPowerShellScript("x"), /\$edithOk = \$\?/);
});

// 7. Background descendants holding the pipes do not stall the call.
test("run_shell resolves soon after the shell exits even when a background child keeps the pipes", async () => {
  const command = windows
    ? "Start-Process -NoNewWindow -FilePath cmd.exe -ArgumentList '/c ping -n 9 127.0.0.1 >nul'; Write-Output started"
    : "sleep 8 & echo started";
  const started = Date.now();
  // The orphaned child must not hold the temporary home open as its cwd.
  const result = await runShellTool({ command, cwd: tmpdir(), timeout_ms: 30_000 });
  assert.equal(result.exit_code, 0, JSON.stringify(result));
  assert.match(result.stdout, /started/);
  assert.equal(result.timed_out, undefined);
  assert.ok(Date.now() - started < 6_000, `took ${Date.now() - started}ms`);
});

// 8. Long output keeps both ends and says so accurately.
test("run_shell keeps the head and tail of long output with an accurate note", async () => {
  const command = windows
    ? "Write-Output ('x' * 40000); Write-Output 'END-MARKER'"
    : "printf 'x%.0s' $(seq 1 40000); echo; echo END-MARKER";
  const result = await runShellTool({ command });
  assert.equal(result.truncated, true);
  assert.ok(result.stdout.startsWith("xxx"));
  assert.match(result.stdout, /END-MARKER/);
  assert.match(result.stdout, /characters omitted/);
  assert.match(result.note, /first 12,000 and last 12,000/);
  assert.ok(JSON.stringify(boundToolResult(result)).length <= constants.MAX_TOOL_RESULT_CHARS);
  assert.equal(boundToolResult(result).stdout, result.stdout, "fits the result budget without further cuts");

  const buffer = createOutputBuffer(5, 5);
  for (const chunk of ["abc", "defgh", "ijklmnop", "qrstuvwxyz"]) buffer.append(chunk);
  assert.equal(buffer.totalChars, 26);
  assert.equal(buffer.text(), "abcde\n… [16 characters omitted] …\nvwxyz");
  const small = createOutputBuffer(SHELL_HEAD_CHARS, 10);
  small.append("short");
  assert.equal(small.text(), "short");
  assert.equal(small.truncated, false);
});

test("PowerShell stderr keeps a native program's text that comes before the CLIXML envelope", () => {
  const cleaned = cleanStderr('native-err\r\n#< CLIXML\r\n<Objs><S S="Error">ps-err_x000D__x000A_</S></Objs>');
  assert.equal(cleaned, "native-err\r\nps-err");
  assert.equal(cleanStderr("plain text"), "plain text");
});
