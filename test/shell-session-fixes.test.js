// run_shell on Windows: the one-off PowerShell wrapper (src/shell.js) and the
// persistent session (src/ps-session.js, the shell-session feature). Real
// powershell.exe cases run on Windows only; the rest run everywhere.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const windows = process.platform === "win32";
// Long path form, as PowerShell reports locations.
const fixture = realpathSync.native(mkdtempSync(join(tmpdir(), "edith-shell-fixes-")));
const home = join(fixture, "home");
const workspace = join(fixture, "workspace");
mkdirSync(home);
mkdirSync(workspace);
const oldCwd = process.cwd();
const oldHome = process.env.HOME;
const oldProfile = process.env.USERPROFILE;
process.env.HOME = home;
process.env.USERPROFILE = home;
process.chdir(workspace);

const {
  runShellTool, buildPowerShellScript, powerShellArguments, fitsWindowsCommandLine, WINDOWS_COMMAND_LINE_CHARS,
} = await import("../src/shell.js");

after(() => {
  process.chdir(oldCwd);
  if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome;
  if (oldProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = oldProfile;
  rmSync(fixture, { recursive: true, force: true });
});

// ---- one-off runs: the command is a script of its own ------------------------

test("the one-off wrapper carries the command as a literal that its quotes cannot end", () => {
  const script = buildPowerShellScript("'a'; \u2019b\u2019");
  assert.ok(script.includes("$edithText = '''a''; \u2019\u2019b\u2019\u2019'"), script);
  assert.match(script, /\[ScriptBlock\]::Create\(\$edithText/);
  assert.match(script, /\n {2}\. \$edithBlock\n/);
});

test("a one-off run accepts a command that starts with using or param", { skip: !windows }, async () => {
  const using = await runShellTool({ command: "using namespace System.IO\n[Path]::GetFileName('C:\\a\\b.txt')" });
  assert.equal(using.exit_code, 0, JSON.stringify(using));
  assert.equal(using.stdout.trim(), "b.txt");
  const param = await runShellTool({ command: "param([int]$Count = 2)\n\"count=$Count\"" });
  assert.equal(param.exit_code, 0, JSON.stringify(param));
  assert.equal(param.stdout.trim(), "count=2");
});

test("a one-off run keeps quotes and line breaks of the command and counts error lines within it", { skip: !windows }, async () => {
  const quoted = await runShellTool({ command: "$text = 'it''s'\n\"[$text]\"\n@'\nhere 'quoted'\n'@" });
  assert.equal(quoted.exit_code, 0, JSON.stringify(quoted));
  assert.deepEqual(quoted.stdout.trim().split(/\r?\n/), ["[it's]", "here 'quoted'"]);
  const syntax = await runShellTool({ command: "$x = 1; $x +" });
  assert.equal(syntax.exit_code, 1, JSON.stringify(syntax));
  assert.match(syntax.stderr, /At line:1 char:9/);
  assert.equal(syntax.stdout, "");
});

// ---- one-off runs: commands Windows cannot start -----------------------------

const literalOfLength = (size) => `'${"a".repeat(size)}'.Length`;

test("a one-off command too long for the Windows command line returns an error and starts nothing", async () => {
  let spawned = 0;
  const spawn = () => { spawned++; throw new Error("spawn must not be called"); };
  const result = await runShellTool({ command: literalOfLength(13_000) }, {}, { platform: "win32", spawn });
  assert.equal(spawned, 0);
  assert.equal(result.not_executed, true);
  assert.match(result.error, /too long to run as a one-off PowerShell process \(13,009 characters\)/);
  assert.match(result.error, /\.ps1 file/);
  assert.equal(result.exit_code, undefined);
});

test("a spawn call the system refuses outright is a result, not a rejection", async () => {
  const refuse = () => { throw Object.assign(new Error("spawn ENAMETOOLONG"), { code: "ENAMETOOLONG" }); };
  for (const platform of ["win32", "linux"]) {
    const result = await runShellTool({ command: "echo fixture" }, {}, { platform, spawn: refuse });
    assert.equal(result.not_executed, true, platform);
    assert.match(result.error, /^Could not start (powershell\.exe|bash): spawn ENAMETOOLONG$/, platform);
  }
});

test("the longest one-off command that passes the length check really starts", { skip: !windows }, async () => {
  const fits = (size) => fitsWindowsCommandLine("powershell.exe", powerShellArguments(buildPowerShellScript(literalOfLength(size))));
  let size = 11_000;
  assert.ok(fits(size));
  while (fits(size + 1)) size++;
  assert.ok(size < WINDOWS_COMMAND_LINE_CHARS);
  const longest = await runShellTool({ command: literalOfLength(size) });
  assert.equal(longest.exit_code, 0, longest.error ?? longest.stderr);
  assert.equal(longest.stdout.trim(), String(size));
  const tooLong = await runShellTool({ command: literalOfLength(size + 1) });
  assert.equal(tooLong.not_executed, true);
  assert.match(tooLong.error, /too long/);
});
