// run_shell on Windows: the one-off PowerShell wrapper (src/shell.js) and the
// persistent session (src/ps-session.js, the shell-session feature). Real
// powershell.exe cases run on Windows only; the rest run everywhere.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const windows = process.platform === "win32";
// Long path form, as PowerShell reports locations.
const fixture = realpathSync.native(mkdtempSync(join(tmpdir(), "edith-shell-session-")));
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
  runShellTool, buildPowerShellScript, powerShellArguments, fitsWindowsCommandLine, WINDOWS_COMMAND_LINE_CHARS, POWERSHELL_EXECUTABLE,
} = await import("../src/shell.js");
const { PowerShellSession, buildSessionScript } = await import("../src/ps-session.js");

const sessions = [];
function newSession(options = {}) {
  const session = new PowerShellSession({ cwd: workspace, stopGraceMs: 2_000, ...options });
  sessions.push(session);
  return session;
}

after(async () => {
  await Promise.allSettled(sessions.map((session) => session.dispose()));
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
  assert.match(script, /\. \$edithBlock;/);
});

// Valid in Windows PowerShell 5.1 and PowerShell 7; each guarded where
// Constrained Language Mode may refuse it.
test("the one-off wrapper writes UTF-8 without a BOM, plain text, and keeps native exit codes out of errors", () => {
  const lines = buildPowerShellScript("x").split("\n");
  const stop = lines.indexOf("$ErrorActionPreference = 'Stop'");
  for (const line of [
    "$PSNativeCommandUseErrorActionPreference = $false",
    "try { if ($PSStyle) { $PSStyle.OutputRendering = 'PlainText' } } catch { }",
    "try { $OutputEncoding = [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch { }",
  ]) {
    assert.ok(lines.includes(line), line);
    assert.ok(lines.indexOf(line) < stop, `${line} comes before ErrorActionPreference Stop`);
  }
  assert.equal(lines.some((line) => line.includes("[System.Text.Encoding]::UTF8")), false, "no UTF-8 with a BOM");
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
    // PowerShell is started by its full path (never a bare name the working folder could answer).
    assert.match(result.error, /^Could not start ([A-Z]:\\.+\\(pwsh|powershell)\.exe|bash): spawn ENAMETOOLONG$/i, platform);
  }
});

// Node.js puts an executable path with a space in quotes, as PowerShell 7's
// "C:\Program Files\PowerShell\7\pwsh.exe": two characters more.
test("the length check counts the quotes around an executable path with a space", () => {
  const pwsh = "C:\\Program Files\\PowerShell\\7\\pwsh.exe";
  const plain = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
  const fill = (executable, extra) => ["-x", "y".repeat(WINDOWS_COMMAND_LINE_CHARS - executable.length - 4 - extra)];
  // executable + " -x " + filler is exactly the limit without quotes.
  assert.equal(fitsWindowsCommandLine(plain, fill(plain, 0)), true);
  assert.equal(fitsWindowsCommandLine(plain, fill(plain, -1)), false);
  assert.equal(fitsWindowsCommandLine(pwsh, fill(pwsh, 2)), true);
  assert.equal(fitsWindowsCommandLine(pwsh, fill(pwsh, 1)), false, "the quotes are counted");
  // An empty argument is written as "".
  assert.equal(fitsWindowsCommandLine(plain, ["", "y".repeat(WINDOWS_COMMAND_LINE_CHARS - plain.length - 1)]), false);
});

test("the longest one-off command that passes the length check really starts", { skip: !windows }, async () => {
  const fits = (size) => fitsWindowsCommandLine(POWERSHELL_EXECUTABLE, powerShellArguments(buildPowerShellScript(literalOfLength(size))));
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

// ---- break or continue outside a loop ----------------------------------------

test("both wrappers run the command inside a one-pass loop", () => {
  assert.match(buildPowerShellScript("x"), /do \{ \. \$edithBlock; \$edithDone = \$true \} while \(\$false\)/);
  assert.match(buildSessionScript("x", null), /do \{ \. \$__edith_block; \$global:__edith_done = \$true \} while \(\$false\)/);
});

test("break or continue outside a loop is reported the same way by the session and a one-off run", { skip: !windows }, async () => {
  const session = newSession();
  assert.equal((await session.run({ command: "$kept = 'kept'" })).exit_code, 0);
  for (const keyword of ["break", "continue"]) {
    const command = `1..3 | ForEach-Object { if ($_ -eq 2) { ${keyword} }; $_ }; 'after'`;
    for (const result of [await session.run({ command }), await runShellTool({ command })]) {
      assert.equal(result.exit_code, 1, JSON.stringify(result));
      assert.equal(result.stdout.trim(), "1");
      assert.match(result.stderr, /stopped early: break or continue ran outside a loop/);
      assert.equal(result.error, undefined);
    }
  }
  // The session survives and keeps its state.
  const later = await session.run({ command: "$kept" });
  assert.equal(later.exit_code, 0, JSON.stringify(later));
  assert.equal(later.stdout.trim(), "kept");
  assert.equal(later.stderr, "");
});

test("break and continue inside a loop of the command are untouched", { skip: !windows }, async () => {
  const session = newSession();
  const command = "foreach ($i in 1..4) { if ($i -eq 2) { continue }; if ($i -eq 4) { break }; $i }; 'after'";
  for (const result of [await session.run({ command }), await runShellTool({ command })]) {
    assert.equal(result.exit_code, 0, JSON.stringify(result));
    assert.deepEqual(result.stdout.trim().split(/\r?\n/), ["1", "3", "after"]);
    assert.equal(result.stderr, "");
  }
});

test("a break that gets past the wrapper's loop still gets a message in the session", { skip: !windows }, async () => {
  const session = newSession();
  const result = await session.run({ command: "'before'; break nowhere; 'after'" });
  assert.equal(result.exit_code, 1, JSON.stringify(result));
  assert.equal(result.stdout.trim(), "before");
  assert.match(result.stderr, /ended before it finished/);
  assert.equal((await session.run({ command: "'alive'" })).stdout.trim(), "alive");
});

// ---- console encoding --------------------------------------------------------

test("a command that changes the console encoding still ends, and the session lives on", { skip: !windows }, async () => {
  const session = newSession();
  assert.equal((await session.run({ command: "$kept = 'kept'" })).exit_code, 0);
  const pid = session.pid;
  const changed = await session.run({
    command: "[Console]::OutputEncoding = [Text.Encoding]::Unicode; [Console]::Error.WriteLine('to stderr'); 'changed'",
    timeout_ms: 20_000,
  });
  assert.equal(changed.exit_code, 0, JSON.stringify(changed));
  assert.equal(changed.timed_out, undefined);
  assert.equal(changed.session_reset, undefined);
  assert.equal(changed.stdout.trim(), "changed");
  assert.ok(!changed.stdout.includes("EDITH-END"), JSON.stringify(changed.stdout));
  assert.ok(changed.duration_ms < 10_000, `took ${changed.duration_ms}ms`);
  const later = await session.run({ command: "$kept; 'ps:é'; cmd /c echo native:é" });
  assert.equal(session.pid, pid);
  assert.deepEqual(later.stdout.trim().split(/\r?\n/), ["kept", "ps:é", "native:é"]);
});

test("native output is UTF-8 again in the command after a child changed the code page", { skip: !windows }, async () => {
  const session = newSession();
  const changed = await session.run({ command: "cmd /c chcp 437 | Out-Null; 'done'" });
  assert.equal(changed.exit_code, 0, JSON.stringify(changed));
  const later = await session.run({ command: "'ps:é'; cmd /c echo native:é" });
  assert.deepEqual(later.stdout.trim().split(/\r?\n/), ["ps:é", "native:é"]);
});

// ---- a session process that ends on its own ----------------------------------

async function waitUntil(condition, ms = 10_000) {
  const until = Date.now() + ms;
  while (!condition() && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 50));
  return condition();
}

test("a session process that died while idle is replaced, and the next result says state was lost", { skip: !windows }, async () => {
  const session = newSession();
  const before = await session.run({ command: "$marker = 'kept'; Set-Location $env:TEMP; \"marker=[$marker]\"" });
  assert.equal(before.stdout.trim(), "marker=[kept]");
  assert.equal(before.session_reset, undefined);
  const firstPid = session.pid;
  process.kill(firstPid);
  assert.ok(await waitUntil(() => !session.running), "the killed session process was not noticed");

  const status = await session.status();
  assert.equal(status.running, false);
  assert.equal(status.cwd, workspace);
  assert.match(status.note, /ended on its own .* state was lost/);

  const next = await session.run({ command: "\"marker=[$marker]\"" });
  assert.equal(next.exit_code, 0, JSON.stringify(next));
  assert.equal(next.stdout.trim(), "marker=[]");
  assert.equal(next.session_reset, true);
  assert.match(next.note, /had ended since the previous command/);
  assert.equal(next.cwd, workspace);
  assert.notEqual(session.pid, firstPid);

  // Said once: later results of the new session are ordinary.
  const later = await session.run({ command: "'later'" });
  assert.equal(later.session_reset, undefined);
  assert.equal(later.note, undefined);
});

test("a session ended by reset is not reported as lost", { skip: !windows }, async () => {
  const session = newSession();
  assert.equal((await session.run({ command: "$marker = 'kept'" })).exit_code, 0);
  process.kill(session.pid);
  assert.ok(await waitUntil(() => !session.running));
  // The model asked for a fresh session before running anything else.
  await session.reset();
  const next = await session.run({ command: "\"marker=[$marker]\"" });
  assert.equal(next.stdout.trim(), "marker=[]");
  assert.equal(next.session_reset, undefined);
  assert.equal(next.note, undefined);

  await session.reset();
  const afterReset = await session.run({ command: "'fresh'" });
  assert.equal(afterReset.session_reset, undefined);
});

// ---- output of a program an earlier command left running ---------------------

test("the marker reader counts text that arrives while no request is waiting", async () => {
  const { PassThrough } = await import("node:stream");
  const { createMarkerReader } = await import("../src/ps-session.js");
  const stream = new PassThrough();
  const reader = createMarkerReader(stream);
  assert.equal(reader.takeIdleChars(), 0);
  let text = "";
  reader.expect({ id: "abc", onText: (chunk) => { text += chunk; }, onMarker: () => {} });
  stream.write("mine\n\u0001EDITH-END:abc:PAYLOAD\nlate");
  stream.write(" output");
  assert.equal(text, "mine");
  assert.equal(reader.takeIdleChars(), "late output".length);
  assert.equal(reader.takeIdleChars(), 0);
  // An end marker that arrives after its request was released is the host's own text.
  reader.expect({ id: "def", onText: () => {}, onMarker: () => {} });
  reader.release();
  stream.write("\n\u0001EDITH-END:def:\n");
  assert.equal(reader.takeIdleChars(), 0);
});

test("output that a background program wrote between two commands is reported with the next result", { skip: !windows }, async () => {
  const session = newSession();
  const first = await session.run({ command: "Start-Process -NoNewWindow ping -ArgumentList '-n 3 127.0.0.1' | Out-Null; 'finished'" });
  assert.equal(first.exit_code, 0, JSON.stringify(first));
  assert.equal(first.background_output, undefined);
  // The command that starts the program is told where its output will go.
  assert.match(first.note, /Start-Process -NoNewWindow starts a program that writes to this session's output/);
  // ping writes a line every second; let some of it arrive while the session is idle.
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  const second = await session.run({ command: "Start-Sleep -Milliseconds 2500; 'second'" });
  assert.equal(second.exit_code, 0, JSON.stringify(second));
  assert.equal(second.background_output, true, JSON.stringify(second));
  assert.match(second.note, /left running in the background .* characters arrived between the previous command and this one/);
  assert.match(second.stdout, /second/);
  assert.doesNotMatch(second.note, /Start-Process -NoNewWindow starts a program/);
  // Nothing is writing any more: ordinary results again.
  await new Promise((resolve) => setTimeout(resolve, 500));
  const third = await session.run({ command: "'third'" });
  assert.equal(third.background_output, undefined, JSON.stringify(third));
  assert.equal(third.note, undefined);
  assert.equal(third.stdout.trim(), "third");
});

test("the shared-output note follows Start-Process in its short forms and nothing else", { skip: !windows }, async () => {
  const session = newSession();
  const noted = (result) => /starts a program that writes to this session's output/.test(result.note ?? "");
  for (const command of [
    "Start-Process -NoNewWindow -Wait cmd -ArgumentList '/c exit 0'",
    "'x' | Out-Null; saps cmd -ArgumentList '/c exit 0' -NoNewWindow -Wait",
    "start cmd '/c exit 0' -NoN -Wait",
  ]) {
    const result = await session.run({ command });
    assert.equal(result.exit_code, 0, JSON.stringify(result));
    assert.ok(noted(result), command);
  }
  for (const command of [
    "Start-Process cmd -ArgumentList '/c exit 0' -WindowStyle Hidden -Wait",
    "'Start-Process' | Out-Null; 'restart -NoNewWindow later' | Out-Null",
  ]) {
    const result = await session.run({ command });
    assert.equal(result.exit_code, 0, JSON.stringify(result));
    assert.ok(!noted(result), command);
  }
});

test("commands without background programs never carry the background note, also around status", { skip: !windows }, async () => {
  const session = newSession();
  for (let round = 0; round < 5; round++) {
    const result = await session.run({ command: `[Console]::Error.WriteLine('e${round}'); 'o${round}'` });
    assert.equal(result.background_output, undefined, JSON.stringify(result));
    const status = await session.status();
    assert.equal(status.running, true);
  }
});

// ---- the approval check and the session's current location -------------------

const { shellCommandRisk, decideApproval, preflightShell } = await import("../src/approvals.js");
const { configureScriptCheck, disposeScriptCheck, scriptCheckOptions } = await import("../src/script-check.js");
const features = await import("../src/features/index.js");
const { runShellLocation } = await import("../src/features/shell-session.js");

const OUTSIDE_DELETE = "Deletes outside the workspace";
const riskLabels = (risk) => (risk?.findings ?? []).map((finding) => finding.label);

test("a shell command without cwd is checked in the location its tool reports", () => {
  // Drive-letter paths are absolute only on Windows.
  const cases = [["bash", "rm report.docx", "/work/project", "/home/someone/Documents"]];
  if (windows) cases.push(["powershell", "Remove-Item report.docx", "C:\\work\\project", "C:\\Users\\someone\\Documents"]);
  for (const [shell, command, inside, elsewhere] of cases) {
    const tool = { name: "run_shell", args: { command } };
    const options = { shell, workspace: inside };
    assert.equal(shellCommandRisk(tool, options), null, shell);
    assert.equal(shellCommandRisk(tool, { ...options, location: inside }), null, shell);
    assert.deepEqual(riskLabels(shellCommandRisk(tool, { ...options, location: elsewhere })), [OUTSIDE_DELETE], shell);
    // An explicit cwd says where the command runs; the location is not used.
    const withCwd = { name: "run_shell", args: { command, cwd: inside } };
    assert.equal(shellCommandRisk(withCwd, { ...options, location: elsewhere }), null, shell);
    // The decision follows: no prompt inside the workspace, a prompt elsewhere.
    const decide = (location) => decideApproval(tool, { readOnly: false, confirmTools: false, rules: [], shell, workspace: inside, location });
    assert.equal(decide(undefined).decision, "allow", shell);
    assert.equal(decide(elsewhere).decision, "ask", shell);
    assert.equal(decide(elsewhere).source, "risk", shell);
  }
});

test("an unknown location makes relative paths count as outside the workspace", () => {
  const shell = windows ? "powershell" : "bash";
  const tool = { name: "run_shell", args: { command: windows ? "Remove-Item report.docx" : "rm report.docx" } };
  assert.equal(shellCommandRisk(tool, { shell, workspace }), null);
  assert.deepEqual(riskLabels(shellCommandRisk(tool, { shell, workspace, location: null })), [OUTSIDE_DELETE]);
  const decision = decideApproval(tool, { readOnly: false, confirmTools: false, rules: [], shell, workspace, location: null });
  assert.equal(decision.decision, "ask");
});

test("run_shell reports its session's location to the approval check, except for one-off runs", () => {
  const states = features.createFeatureStates("agent-location");
  const state = states["shell-session"];
  const tool = (args) => ({ name: "run_shell", args });
  // No session yet: the first call starts in the workspace.
  assert.equal(features.featureToolLocation(states, tool({ command: "x" })), undefined);
  state.session = { location: "D:\\elsewhere", dispose: async () => {} };
  assert.equal(features.featureToolLocation(states, tool({ command: "x" })), windows ? "D:\\elsewhere" : undefined);
  assert.equal(features.featureToolLocation(states, tool({ command: "x", fresh: true })), undefined);
  assert.equal(features.featureToolLocation(states, { name: "read_file", args: { path: "x" } }), undefined);
  state.session = { location: null, dispose: async () => {} };
  assert.equal(features.featureToolLocation(states, tool({ command: "x" })), windows ? null : undefined);
  assert.equal(runShellLocation({ command: "x" }, { state: { session: null } }), undefined);
  // A feature that cannot say where the call runs is an unknown location, not the workspace.
  state.session = { get location() { throw new Error("fixture"); }, dispose: async () => {} };
  assert.equal(features.featureToolLocation(states, tool({ command: "x" })), windows ? null : undefined);
  state.session = null;
});

test("the session knows where the next command starts", { skip: !windows }, async () => {
  const elsewhere = join(fixture, "elsewhere");
  mkdirSync(elsewhere, { recursive: true });
  const session = newSession();
  assert.equal(session.location, workspace, "a session that has not started yet starts in its folder");
  await session.run({ command: "'start'" });
  assert.equal(session.location, workspace);
  await session.run({ command: `Set-Location -LiteralPath '${elsewhere}'` });
  assert.equal(session.location, elsewhere);
  // A registry key is not a folder: relative paths there do not name files.
  await session.run({ command: "Set-Location HKCU:\\Software" });
  assert.equal(session.location, null);
  await session.run({ command: "'still in the registry'" });
  assert.equal(session.location, null);
  await session.run({ command: "'back'", cwd: elsewhere });
  assert.equal(session.location, elsewhere);
  // A session that ended on its own is replaced by one in the session folder.
  process.kill(session.pid);
  assert.ok(await waitUntil(() => !session.running));
  assert.equal(session.location, workspace);
  await session.run({ command: `Set-Location -LiteralPath '${elsewhere}'` });
  await session.reset();
  assert.equal(session.location, workspace);
});

test("after Set-Location out of the workspace a relative delete asks, and a relative script is the one inspected", { skip: !windows }, async () => {
  const elsewhere = join(fixture, "documents");
  mkdirSync(elsewhere, { recursive: true });
  writeFileSync(join(elsewhere, "report.docx"), "fixture");
  writeFileSync(join(elsewhere, "cleanup.ps1"), "$p = @{ Path = '.\\old'; Recurse = $true }\nRemove-Item @p\n");
  const states = features.createFeatureStates("agent-set-location");
  const handlers = features.bindFeatureHandlers(states, "agent-set-location");
  const gateTimeoutMs = scriptCheckOptions().gateTimeoutMs;
  configureScriptCheck({ gateTimeoutMs: 60_000 });
  try {
    const moved = await handlers.run_shell({ command: `Set-Location -LiteralPath '${elsewhere}'` });
    assert.equal(moved.exit_code, 0, JSON.stringify(moved));

    const remove = { name: "run_shell", args: { command: "Remove-Item report.docx" } };
    const location = features.featureToolLocation(states, remove);
    assert.equal(location, elsewhere);
    const base = { readOnly: false, confirmTools: false, rules: [], shell: "powershell", workspace };
    assert.equal(decideApproval(remove, base).decision, "allow", "what the check concluded without the session's location");
    const decision = decideApproval(remove, { ...base, location });
    assert.equal(decision.decision, "ask");
    assert.deepEqual(riskLabels(decision.risk), [OUTSIDE_DELETE]);
    // fresh: true runs in the workspace, where the same command is harmless.
    const fresh = { name: "run_shell", args: { command: "Remove-Item report.docx", fresh: true } };
    assert.equal(decideApproval(fresh, { ...base, location: features.featureToolLocation(states, fresh) }).decision, "allow");

    const script = { name: "run_shell", args: { command: "& .\\cleanup.ps1" } };
    const unseen = await preflightShell(script, { shell: "powershell", workspace });
    assert.deepEqual(riskLabels(unseen), [], "no such script in the workspace");
    const seen = await preflightShell(script, { shell: "powershell", workspace, location });
    assert.ok(riskLabels(seen).includes("Deletes files recursively"), JSON.stringify(seen));
  } finally {
    configureScriptCheck({ gateTimeoutMs });
    disposeScriptCheck();
    await features.disposeFeatureStates(states);
  }
});
