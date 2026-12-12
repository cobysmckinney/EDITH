// Running `src/main.js update` (and other steps) as an administrator on
// Windows: what the elevated PowerShell is given, and what comes back.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DECLINED, elevatedCommand, elevatedSteps, elevationHost, lastLine, powerShellLiteral, requestScript, runElevated, windowsArgument } from "../src/update/elevate.js";
import { parseUpdateArguments, runUpdate, UP_TO_DATE } from "../src/update/update-cli.js";

test("PowerShell strings and Windows arguments are quoted so a path cannot end them", () => {
  assert.equal(powerShellLiteral("C:\\Users\\o'neil"), "'C:\\Users\\o''neil'");
  assert.equal(powerShellLiteral("a\u2019b"), "'a\u2019\u2019b'");
  assert.equal(windowsArgument("C:\\Program Files\\Wingman\\"), '"C:\\Program Files\\Wingman\\\\"');
  assert.equal(windowsArgument('say "hi"'), '"say \\"hi\\""');
});

test("the elevated steps run the program with its environment and report its exit code", () => {
  const steps = elevatedSteps({ program: "C:\\Program Files\\Wingman\\electron\\x\\electron.exe", args: ["C:\\Program Files\\Wingman\\app\\src\\main.js", "update", "--channel", "stable"],
    env: { ELECTRON_RUN_AS_NODE: "1" }, output: "C:\\T\\o.txt", errors: "C:\\T\\e.txt", result: "C:\\T\\r.txt" });
  assert.match(steps, /^\$ErrorActionPreference = 'Stop'\r\n\$env:ELECTRON_RUN_AS_NODE = '1'\r\n/);
  assert.ok(steps.includes(`-ArgumentList '"C:\\Program Files\\Wingman\\app\\src\\main.js" "update" "--channel" "stable"'`), steps);
  assert.match(steps, /-RedirectStandardOutput 'C:\\T\\o\.txt' -RedirectStandardError 'C:\\T\\e\.txt'/);
  assert.match(steps, /Set-Content -LiteralPath 'C:\\T\\r\.txt' -Encoding ASCII -Value \$process\.ExitCode$/);
  assert.throws(() => elevatedSteps({ program: "x", env: { "A;B": "1" }, output: "o", errors: "e", result: "r" }), /Not an environment variable name/);
});

test("the administrator runs only a copy under Program Files that has the SHA-256 written here", () => {
  const command = elevatedCommand("C:\\Users\\o'neil\\AppData\\Local\\Temp\\w\\steps.ps1", "ab".repeat(32));
  assert.doesNotMatch(command, /"/, "one argument of the command line");
  assert.match(command, /\$folder = Join-Path \(\[Environment\]::GetFolderPath\('ProgramFiles'\)\) 'Wingman'; /, "Wingman's own folder, found through Windows");
  assert.match(command, /Copy-Item -LiteralPath 'C:\\Users\\o''neil\\AppData\\Local\\Temp\\w\\steps\.ps1' -Destination \$elevatedStepsCopy/);
  assert.match(command, new RegExp(`Hash -ne '${"AB".repeat(32)}'\\) \\{ exit 87 \\}; Get-Content -LiteralPath \\$elevatedStepsCopy -Raw \\| Invoke-Expression`));
  const request = requestScript("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", command);
  assert.match(request, /-Verb RunAs -WindowStyle Hidden -PassThru/);
  assert.match(request, new RegExp(`catch \\{ exit ${DECLINED} \\}`));
});

// A stand-in for powershell.exe: answers as the elevated steps would.
function fakePowerShell(answer) {
  const calls = [];
  const run = (program, args, options) => {
    calls.push({ program, args, env: options?.env });
    // The elevated command is a quoted string in this script: its quotes are doubled.
    const script = Buffer.from(args.at(-1), "base64").toString("utf16le").replaceAll("''", "'");
    const steps = /Copy-Item -LiteralPath '([^']+)'/.exec(script)[1];
    const hash = /Hash -ne '([0-9A-F]{64})'/.exec(script)[1];
    const text = readFileSync(steps);
    assert.equal(createHash("sha256").update(text).digest("hex").toUpperCase(), hash, "the hash is of the file written");
    assert.equal(text.subarray(0, 3).toString("hex"), "efbbbf", "with a byte-order mark for Windows PowerShell");
    const child = new EventEmitter();
    setImmediate(() => child.emit("close", answer(text.toString("utf8"))));
    return child;
  };
  return { run, calls };
}

const systemEnv = { SystemRoot: "C:\\Windows", ProgramW6432: "C:\\Program Files", ProgramFiles: "C:\\Program Files" };
const PWSH = "C:\\Program Files\\PowerShell\\7\\pwsh.exe";
const DESKTOP = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";

test("runElevated (Windows): falls back to Windows PowerShell only without PowerShell 7, and says when there is neither", { skip: process.platform === "win32" && "writes the result itself only in the stand-in" }, async () => {
  const fallback = fakePowerShell(() => DECLINED);
  await runElevated({ program: "p.exe", platform: "win32", run: fallback.run, systemEnv, exists: (path) => path === DESKTOP });
  assert.equal(fallback.calls[0].program, DESKTOP);
  // Windows PowerShell 5.1 would load PowerShell 7's copies of its modules.
  const inherited = process.env.PSModulePath;
  process.env.PSModulePath = "C:\\Users\\me\\Documents\\PowerShell\\Modules;C:\\Program Files\\PowerShell\\7\\Modules;C:\\Windows\\system32\\WindowsPowerShell\\v1.0\\Modules";
  try {
    const scrubbed = fakePowerShell(() => DECLINED);
    await runElevated({ program: "p.exe", platform: "win32", run: scrubbed.run, systemEnv, exists: (path) => path === DESKTOP });
    assert.equal(scrubbed.calls[0].env.PSModulePath, "C:\\Windows\\system32\\WindowsPowerShell\\v1.0\\Modules");
    const core = fakePowerShell(() => DECLINED);
    await runElevated({ program: "p.exe", platform: "win32", run: core.run, systemEnv, exists: () => true });
    assert.equal(core.calls[0].env.PSModulePath, process.env.PSModulePath, "pwsh is given its own folders as they are");
  } finally { if (inherited === undefined) delete process.env.PSModulePath; else process.env.PSModulePath = inherited; }
  const none = fakePowerShell(() => 0);
  await assert.rejects(runElevated({ program: "p.exe", platform: "win32", run: none.run, systemEnv, exists: () => false }), /No PowerShell to run as an administrator.*winget install Microsoft\.PowerShell/);
  assert.equal(none.calls.length, 0);
  // A pwsh the user's own folders hold is never the one elevated.
  const onPath = { ...systemEnv, PATH: "C:\\Users\\me\\AppData\\Local\\Microsoft\\WindowsApps" };
  assert.equal(elevationHost(onPath, (path) => path === DESKTOP || path.startsWith("C:\\Users")).path, DESKTOP);
});

test("runElevated says when nobody approved, and returns what the program said", { skip: process.platform === "win32" && "writes the result itself only in the stand-in" }, async () => {
  const declined = fakePowerShell(() => DECLINED);
  assert.deepEqual(await runElevated({ program: "p.exe", platform: "win32", run: declined.run, systemEnv, exists: (path) => path === PWSH }),
    { approved: false, exitCode: null, output: "", errors: "" });
  assert.equal(declined.calls[0].program, PWSH, "PowerShell 7 from Program Files when it is installed");
  assert.deepEqual(declined.calls[0].args.slice(0, 5), ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand"]);
  const { writeFileSync } = await import("node:fs");
  const ran = fakePowerShell((steps) => {
    const path = (flag) => new RegExp(`${flag} '([^']+)'`).exec(steps)[1];
    writeFileSync(path("-RedirectStandardError"), "Wingman: The release is not signed\n");
    writeFileSync(/Set-Content -LiteralPath '([^']+)'/.exec(steps)[1], "1\r\n");
    return 0;
  });
  const result = await runElevated({ program: "p.exe", args: ["a"], platform: "win32", run: ran.run, systemEnv, exists: () => true });
  assert.equal(result.approved, true);
  assert.equal(result.exitCode, 1);
  assert.equal(lastLine(result.errors, result.output), "The release is not signed");
  await assert.rejects(runElevated({ program: "p.exe", platform: "linux" }), /only for Windows/);
});

test("update takes a channel, a runtime folder and releases to keep, and says what it did", async () => {
  assert.deepEqual(parseUpdateArguments(["--channel", "beta", "--keep", "abcdef1234", "--keep", "0123456789ab"]),
    { channel: "beta", runtimeDirectory: null, keep: ["abcdef1234", "0123456789ab"] });
  assert.throws(() => parseUpdateArguments(["--channel", "nightly"]), /stable or beta/);
  assert.throws(() => parseUpdateArguments(["--keep", "../x"]), /release commit/);
  assert.throws(() => parseUpdateArguments(["--runtime-dir"]), /needs a value/);
  assert.throws(() => parseUpdateArguments(["force"]), /Unknown option/);
  // An option a newer release added is skipped with its value, with a warning.
  const warnings = [];
  assert.deepEqual(parseUpdateArguments(["--future-flag", "1", "--channel", "beta", "--quiet", "--keep", "abcdef1234"], { warn: (line) => warnings.push(line) }),
    { channel: "beta", runtimeDirectory: null, keep: ["abcdef1234"] });
  assert.deepEqual(warnings, ["Wingman: ignoring --future-flag, which this release does not know.", "Wingman: ignoring --quiet, which this release does not know."]);
  const calls = [], lines = [];
  const install = async (options) => { calls.push(options); return { status: "updated", version: "6.3.0", from: "6.2.0", channel: "stable" }; };
  assert.equal(await runUpdate(["--runtime-dir", "/pf/Wingman/electron", "--keep", "abcdef1234"], { root: "/pf/Wingman", write: (line) => lines.push(line), install, platform: "linux" }), 0);
  assert.equal(calls[0].directory, "/pf/Wingman");
  assert.equal(calls[0].installed, true);
  assert.equal(calls[0].runtimeDirectory, resolve("/pf/Wingman/electron"), "made absolute");
  assert.deepEqual(calls[0].keep, ["abcdef1234"]);
  assert.deepEqual(lines, ["Updated Wingman 6.2.0 to 6.3.0  stable channel"]);
  const current = async () => ({ status: "up-to-date", version: "6.2.0", channel: "beta" });
  assert.equal(await runUpdate([], { root: "/pf/Wingman", write: () => {}, install: current, platform: "linux" }), UP_TO_DATE);
});

test("update lets every user record the release they run, under Program Files", async () => {
  const runs = [];
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const root = mkdtempSync(join(tmpdir(), "wingman-update-cli-"));
  try {
    await runUpdate([], { root, write: () => {}, install: async () => ({ status: "up-to-date", version: "1", channel: "stable" }), platform: "win32",
      run: (program, args) => { runs.push({ program, args }); return { status: 0 }; } });
    assert.match(runs[0].program, /System32[\\/]icacls\.exe$/);
    assert.deepEqual(runs[0].args, [join(root, "versions", "running"), "/grant", "*S-1-5-32-545:(OI)(CI)M"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
