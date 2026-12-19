// Running `src/main.js update` (and other steps) as an administrator on
// Windows: what the elevated PowerShell is given, and what comes back.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { removeTree, temporaryFolder } from "./helpers/fixture-home.js";
import { join, resolve, win32 } from "node:path";
import { DECLINED, elevatedCommand, elevatedOutputFolder, elevatedSteps, elevationHost, lastLine, powerShellLiteral, requestScript, runElevated, windowsArgument } from "../src/update/elevate.js";
import { parseUpdateArguments, runUpdate, UP_TO_DATE } from "../src/update/update-cli.js";
import { KEEPER_PREFIX, letUsersRecordRunning } from "../src/update/running-folder.js";
import { machineFolders, windowsPowerShell } from "../src/windows-system.js";
import { isProgressLine, latestProgress, progressLine } from "../src/update/progress-lines.js";

const OUTPUT_ID = "0f8fad5b-d9cb-469f-a165-70867728950e";

test("PowerShell strings and Windows arguments are quoted so a path cannot end them", () => {
  assert.equal(powerShellLiteral("C:\\Users\\o'neil"), "'C:\\Users\\o''neil'");
  assert.equal(powerShellLiteral("a\u2019b"), "'a\u2019\u2019b'");
  assert.equal(windowsArgument("C:\\Program Files\\Wingman\\"), '"C:\\Program Files\\Wingman\\\\"');
  assert.equal(windowsArgument('say "hi"'), '"say \\"hi\\""');
});

test("the elevated steps run the program with its environment and report its exit code", () => {
  const steps = elevatedSteps({ program: "C:\\Program Files\\Wingman\\electron\\x\\electron.exe", args: ["C:\\Program Files\\Wingman\\app\\src\\main.js", "update", "--channel", "stable"],
    env: { ELECTRON_RUN_AS_NODE: "1" }, outputId: OUTPUT_ID });
  assert.match(steps, /^\$ErrorActionPreference = 'Stop'\r\n/);
  assert.match(steps, /\r\n\$env:ELECTRON_RUN_AS_NODE = '1'\r\n\$process = Start-Process/);
  assert.ok(steps.includes(`-ArgumentList '"C:\\Program Files\\Wingman\\app\\src\\main.js" "update" "--channel" "stable"'`), steps);
  assert.ok(steps.includes("-RedirectStandardOutput (Join-Path $elevatedOutput 'output.txt') -RedirectStandardError (Join-Path $elevatedOutput 'errors.txt')"), steps);
  assert.match(steps, /Set-Content -LiteralPath \(Join-Path \$elevatedOutput 'exit-code\.txt'\) -Encoding ASCII -Value \$process\.ExitCode$/);
  assert.throws(() => elevatedSteps({ program: "x", env: { "A;B": "1" }, outputId: OUTPUT_ID }), /Not an environment variable name/);
  assert.throws(() => elevatedSteps({ program: "x", outputId: "..\\..\\Users\\me" }), /Not an output folder id/);
});

// #728: a process running as the user could swap a folder in its own
// temporary folder for a junction before the elevated write. So nothing the
// elevated process writes goes there: it writes into a folder it creates
// under Program Files\Wingman, found through Windows, which administrators
// can write and users can only read.
test("the elevated steps write only into a fresh folder under Program Files that users can read but not change", () => {
  const steps = elevatedSteps({ program: "C:\\Program Files\\Wingman\\electron\\x\\electron.exe", args: ["update"], outputId: OUTPUT_ID });
  const lines = steps.split("\r\n");
  assert.equal(lines[1], "$orionFolder = Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'Wingman'", "found through Windows, not an environment variable");
  assert.doesNotMatch(steps, /\$env:(?:TEMP|TMP|ProgramFiles|ProgramW6432|LOCALAPPDATA|USERPROFILE)|GetTempPath|AppData|Temp\\/i, "nothing in the user's own folders");
  assert.ok(lines.includes(`$elevatedOutput = Join-Path $orionFolder '.elevated-${OUTPUT_ID}'`));
  // Every file the program and the steps write is in that folder.
  const writes = steps.match(/-Redirect\w+ \([^)]*\)|Set-Content -LiteralPath \([^)]*\)/g);
  assert.equal(writes.length, 3);
  for (const write of writes) assert.match(write, /\(Join-Path \$elevatedOutput '[a-z-]+\.txt'\)/);
  // Its access list: nothing inherited; Administrators and SYSTEM full
  // control, Users read and execute; no one else.
  assert.ok(lines.includes("$elevatedOutputAcl = New-Object System.Security.AccessControl.DirectorySecurity"));
  assert.ok(lines.includes("$elevatedOutputAcl.SetAccessRuleProtection($true, $false)"), "inherited entries removed");
  const grants = lines.filter((line) => line.startsWith("$elevatedOutputAcl.AddAccessRule"))
    .map((line) => /SecurityIdentifier\('([^']+)'\)\), '(\w+)', 'ContainerInherit, ObjectInherit', 'None', 'Allow'/.exec(line).slice(1));
  assert.deepEqual(grants, [["S-1-5-32-544", "FullControl"], ["S-1-5-18", "FullControl"], ["S-1-5-32-545", "ReadAndExecute"]]);
  // Created before anything is written, failing if it is already there, and
  // the access list set before the program starts.
  const create = lines.indexOf("$null = New-Item -ItemType Directory -Path $elevatedOutput");
  const acl = lines.indexOf("Set-Acl -LiteralPath $elevatedOutput -AclObject $elevatedOutputAcl");
  const start = lines.findIndex((line) => line.startsWith("$process = Start-Process"));
  assert.ok(create > 0 && acl > create && start > acl, steps);
  assert.doesNotMatch(lines[create], /-Force/);
  // Earlier runs' folders are removed; this run's stays for the desktop to read.
  const cleanup = lines.find((line) => line.startsWith("Get-ChildItem -LiteralPath $orionFolder -Directory"));
  assert.match(cleanup, /\$_\.Name -like '\.elevated-\*' -and \$_\.Name -ne '\.elevated-0f8fad5b-d9cb-469f-a165-70867728950e'/);
  assert.ok(lines.indexOf(cleanup) < create);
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
function fakePowerShell(answer, { async = false } = {}) {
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
    if (async) Promise.resolve(answer(text.toString("utf8"))).then((code) => child.emit("close", code));
    else setImmediate(() => child.emit("close", answer(text.toString("utf8"))));
    return child;
  };
  return { run, calls };
}

// Program Files and ProgramData as Windows names them (stand-ins): never
// from the environment (#945).
const folders = { programFiles: "C:\\Program Files", programData: "C:\\ProgramData" };
const PWSH = "C:\\Program Files\\PowerShell\\7\\pwsh.exe";
const DESKTOP = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";

test("runElevated (Windows): falls back to Windows PowerShell only without PowerShell 7, and says when there is neither", { skip: process.platform === "win32" && "writes the result itself only in the stand-in" }, async () => {
  const fallback = fakePowerShell(() => DECLINED);
  await runElevated({ program: "p.exe", platform: "win32", run: fallback.run, folders, exists: (path) => path === DESKTOP });
  assert.equal(fallback.calls[0].program, DESKTOP);
  // Windows PowerShell 5.1 would load PowerShell 7's copies of its modules.
  const inherited = process.env.PSModulePath;
  process.env.PSModulePath = "C:\\Users\\me\\Documents\\PowerShell\\Modules;C:\\Program Files\\PowerShell\\7\\Modules;C:\\Windows\\system32\\WindowsPowerShell\\v1.0\\Modules";
  try {
    const scrubbed = fakePowerShell(() => DECLINED);
    await runElevated({ program: "p.exe", platform: "win32", run: scrubbed.run, folders, exists: (path) => path === DESKTOP });
    assert.equal(scrubbed.calls[0].env.PSModulePath, "C:\\Windows\\system32\\WindowsPowerShell\\v1.0\\Modules");
    const core = fakePowerShell(() => DECLINED);
    await runElevated({ program: "p.exe", platform: "win32", run: core.run, folders, exists: () => true });
    assert.equal(core.calls[0].env.PSModulePath, process.env.PSModulePath, "pwsh is given its own folders as they are");
  } finally { if (inherited === undefined) delete process.env.PSModulePath; else process.env.PSModulePath = inherited; }
  const none = fakePowerShell(() => 0);
  await assert.rejects(runElevated({ program: "p.exe", platform: "win32", run: none.run, folders, exists: () => false }), /No PowerShell to run as an administrator.*winget install Microsoft\.PowerShell/);
  assert.equal(none.calls.length, 0);
});

// A pwsh on PATH, or where %ProgramW6432% or %ProgramFiles% point (a user
// sets those for their own processes, which then ask to elevate), is never
// the one elevated (#945).
test("the PowerShell that is elevated is found under the Program Files Windows names, whatever the environment says", () => {
  const saved = { PATH: process.env.PATH, ProgramW6432: process.env.ProgramW6432, ProgramFiles: process.env.ProgramFiles };
  const planted = "C:\\Users\\me\\AppData\\Local\\Planted";
  Object.assign(process.env, { PATH: "C:\\Users\\me\\AppData\\Local\\Microsoft\\WindowsApps", ProgramW6432: planted, ProgramFiles: planted });
  try {
    const desktop = windowsPowerShell();
    const userCopies = (path) => path === desktop || path.startsWith("C:\\Users");
    assert.equal(elevationHost(userCopies, folders).path, desktop);
    assert.equal(elevationHost(userCopies).path, desktop, "nor without stand-ins");
    assert.equal(elevationHost(userCopies, process.env).path, desktop, "an environment is never taken for the folders");
    assert.equal(elevationHost(() => true, folders).path, PWSH);
    assert.equal(elevationHost(() => true).path, win32.join(machineFolders().programFiles, "PowerShell", "7", "pwsh.exe"));
    assert.equal(elevatedOutputFolder(OUTPUT_ID, process.env), join(machineFolders().programFiles, "Wingman", `.elevated-${OUTPUT_ID}`));
  } finally {
    for (const [name, value] of Object.entries(saved)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  }
});

test("runElevated says when nobody approved, and returns what the program said", { skip: process.platform === "win32" && "writes the result itself only in the stand-in" }, async () => {
  const declined = fakePowerShell(() => DECLINED);
  assert.deepEqual(await runElevated({ program: "p.exe", platform: "win32", run: declined.run, folders, exists: (path) => path === PWSH }),
    { approved: false, exitCode: null, output: "", errors: "" });
  assert.equal(declined.calls[0].program, PWSH, "PowerShell 7 from Program Files when it is installed");
  assert.deepEqual(declined.calls[0].args.slice(0, 5), ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand"]);
  const outputRoot = mkdtempSync(join(tmpdir(), "orion-elevated-output-"));
  try {
    const folderOf = (id) => join(outputRoot, `.elevated-${id}`);
    const ran = fakePowerShell((steps) => {
      const folder = folderOf(/'\.elevated-([0-9a-f-]{36})'/.exec(steps)[1]);
      mkdirSync(folder);
      writeFileSync(join(folder, "errors.txt"), "Wingman: The release is not signed\n");
      writeFileSync(join(folder, "exit-code.txt"), "1\r\n");
      return 0;
    });
    const result = await runElevated({ program: "p.exe", args: ["a"], platform: "win32", run: ran.run, folders, exists: () => true, outputFolder: folderOf });
    assert.equal(result.approved, true);
    assert.equal(result.exitCode, 1);
    assert.equal(lastLine(result.errors, result.output), "The release is not signed");
  } finally { removeTree(outputRoot); }
  await assert.rejects(runElevated({ program: "p.exe", platform: "linux" }), /only for Windows/);
});

// Run with progress (its output is a file), update writes the running step
// and each whole percent; the desktop reads the latest back.
test("progress lines: one per step and percent, read back as the latest complete line", async () => {
  assert.equal(progressLine("Desktop runtime"), "Progress: Desktop runtime");
  assert.equal(progressLine("Desktop runtime", 40), "Progress 40%: Desktop runtime");
  assert.equal(progressLine("", 140), "Progress 100%: Working");
  assert.ok(isProgressLine("Progress 40%: Downloading"));
  assert.ok(!isProgressLine("Updated Wingman 6.1.0 to 6.2.0  stable channel"));
  assert.equal(latestProgress(""), null);
  assert.equal(latestProgress("Progress 40%: Downl"), null, "a line still being written is not read");
  assert.deepEqual(latestProgress("Progress: Downloading\nProgress 7%: Downloading\n12 files\n"), { step: "Downloading", percent: 7 });
  assert.deepEqual(latestProgress("Progress: Dependencies\r\n"), { step: "Dependencies", percent: null });
  assert.equal(lastLine("", "Progress: Downloading\nUnpacking  checking every file\nProgress 3%: Desktop runtime\n"), "Unpacking  checking every file",
    "a failure is never explained by a progress line");

  const lines = [];
  const install = async ({ report }) => {
    report.start("Downloading", "the release");
    for (const received of [0, 1, 2, 50, 51, 100]) report.update(`${received} of 100 MB`, received / 100);
    report.done("12 files, 3 MB", "every file matches its signed SHA-256");
    report.start("Desktop runtime", "downloading");
    report.update("", 0.999);
    return { status: "updated", version: "6.3.0", from: "6.2.0", channel: "stable" };
  };
  await runUpdate([], { root: "/pf/Orion", write: (line) => lines.push(line), install, platform: "linux", progress: true });
  assert.deepEqual(lines, ["Progress: Downloading", "Progress 0%: Downloading", "Progress 1%: Downloading", "Progress 2%: Downloading",
    "Progress 50%: Downloading", "Progress 51%: Downloading", "Progress 100%: Downloading", "12 files, 3 MB  every file matches its signed SHA-256",
    "Progress: Desktop runtime", "Progress 99%: Desktop runtime", "Updated Orion 6.2.0 to 6.3.0  stable channel"]);
  const quiet = [];
  await runUpdate([], { root: "/pf/Orion", write: (line) => quiet.push(line), install, platform: "linux" });
  assert.ok(!quiet.some(isProgressLine), "at a terminal, only the finished steps");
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
  assert.deepEqual(warnings, ["Orion: ignoring --future-flag, which this release does not know.", "Orion: ignoring --quiet, which this release does not know."]);
  const calls = [], lines = [];
  const install = async (options) => { calls.push(options); return { status: "updated", version: "6.3.0", from: "6.2.0", channel: "stable" }; };
  assert.equal(await runUpdate(["--runtime-dir", "/pf/Orion/electron", "--keep", "abcdef1234"], { root: "/pf/Orion", write: (line) => lines.push(line), install, platform: "linux" }), 0);
  assert.equal(calls[0].directory, "/pf/Orion");
  assert.equal(calls[0].installed, true);
  assert.equal(calls[0].runtimeDirectory, resolve("/pf/Orion/electron"), "made absolute");
  assert.deepEqual(calls[0].keep, ["abcdef1234"]);
  assert.deepEqual(lines, ["Updated Orion 6.2.0 to 6.3.0  stable channel"]);
  const current = async () => ({ status: "up-to-date", version: "6.2.0", channel: "beta" });
  assert.equal(await runUpdate([], { root: "/pf/Orion", write: () => {}, install: current, platform: "linux" }), UP_TO_DATE);
});

// The output folder's files, as the elevated steps would write them, read
// back while the program runs and when it has ended. Runs on every platform:
// the stand-in writes where the steps say.
test("runElevated reads the program's output from the elevated folder while it runs, and its exit code after", async () => {
  const outputRoot = mkdtempSync(join(tmpdir(), "orion-elevated-output-"));
  try {
    const folderOf = (id) => join(outputRoot, `.elevated-${id}`);
    let release;
    const progress = Promise.withResolvers();
    const ran = fakePowerShell((steps) => {
      const id = /'\.elevated-([0-9a-f-]{36})'/.exec(steps)[1];
      assert.equal(/Join-Path \$orionFolder '\.elevated-([0-9a-f-]{36})'/.exec(steps)[1], id);
      const folder = folderOf(id);
      mkdirSync(folder);
      writeFileSync(join(folder, "output.txt"), "Progress: Downloading\nProgress 40%: Downloading\n");
      return new Promise((done) => { release = () => {
        writeFileSync(join(folder, "output.txt"), "Progress: Downloading\nProgress 40%: Downloading\nUpdated Orion 6.2.0 to 6.3.0  stable channel\n");
        writeFileSync(join(folder, "exit-code.txt"), "0\r\n");
        done(0);
      }; });
    }, { async: true });
    const running = runElevated({ program: "p.exe", args: ["update"], platform: "win32", run: ran.run, folders, exists: () => true,
      outputFolder: folderOf, pollMs: 5, onOutput: progress.resolve });
    // A failed stand-in must fail this test immediately, even before the first poll.
    const timer = setTimeout(() => progress.reject(new Error("No update progress arrived.")), 5_000);
    try {
      const text = await Promise.race([progress.promise, running]);
      assert.deepEqual(latestProgress(text), { step: "Downloading", percent: 40 });
    } finally {
      clearTimeout(timer);
      release?.();
    }
    const result = await running;
    assert.equal(result.approved, true);
    assert.equal(result.exitCode, 0);
    assert.equal(lastLine(result.errors, result.output), "Updated Orion 6.2.0 to 6.3.0  stable channel");
    // The steps file in the temporary folder is input only, and is removed.
    const stepsPath = /Copy-Item -LiteralPath '([^']+)'/.exec(Buffer.from(ran.calls[0].args.at(-1), "base64").toString("utf16le").replaceAll("''", "'"))[1];
    assert.throws(() => readFileSync(stepsPath), /ENOENT/);
  } finally { removeTree(outputRoot); }
  // Where it is read by default: Program Files\Wingman, as the steps find it.
  assert.equal(elevatedOutputFolder(OUTPUT_ID, { programFiles: "D:\\Programs", programData: "D:\\ProgramData" }),
    join("D:\\Programs", "Wingman", `.elevated-${OUTPUT_ID}`));
  assert.equal(elevatedOutputFolder(OUTPUT_ID, { ProgramW6432: "D:\\Programs", ProgramFiles: "D:\\Programs (x86)" }),
    join(machineFolders().programFiles, "Wingman", `.elevated-${OUTPUT_ID}`), "never from environment variables");
});

// Outside Program Files (src/update/running-folder.js; a copy under it keeps
// its records in ProgramData, #953), users may add files to versions/running
// and change only their own (#924):
// never Modify on the folder, which let them empty it and turn it into a
// junction that the elevated update then read and removed files through.
const RUNNING_GRANT = ["/remove:g", "*S-1-5-32-545", "/grant", "*S-1-5-32-545:(RX,WD)", "*S-1-3-0:(OI)(IO)M", "/L", "/Q"];

test("update lets every user record the release they run, in a copy outside Program Files, before it prunes", async () => {
  const runs = [];
  const root = mkdtempSync(join(tmpdir(), "orion-update-cli-"));
  try {
    await runUpdate([], { root, write: () => {}, platform: "win32",
      install: async () => { runs.push({ program: "install" }); return { status: "up-to-date", version: "1", channel: "stable" }; },
      run: (program, args) => { runs.push({ program, args }); return { status: 0 }; } });
    assert.match(runs[0].program, /System32[\\/]icacls\.exe$/);
    assert.deepEqual(runs[0].args, [join(root, "versions", "running"), ...RUNNING_GRANT]);
    assert.equal(runs[1].program, "install", "the folder is made safe before the update reads it");
  } finally { removeTree(root); }
});

// A user who could change the folder may have made it a junction: it is
// removed (never what it points to) and the folder made again, with a new
// file of the administrator's in it that users cannot remove, so it is
// never empty again (Windows refuses to make a folder that holds a file a
// junction). Earlier keepers, which a user may have made, are removed.
test("update replaces a junction at versions/running with a folder that always holds a file", (t) => {
  const root = temporaryFolder("orion update running ", t);
  const victim = join(root, "admin-only");
  mkdirSync(victim);
  writeFileSync(join(victim, "active.json"), "{}");
  const running = join(root, "versions", "running");
  mkdirSync(join(root, "versions"));
  symlinkSync(victim, running, process.platform === "win32" ? "junction" : "dir");
  const runs = [];
  const run = (program, args) => { runs.push(args); return { status: 0 }; };
  assert.equal(letUsersRecordRunning(root, { platform: "win32", run }), true);
  assert.equal(lstatSync(running).isSymbolicLink(), false);
  assert.deepEqual(readdirSync(victim), ["active.json"], "what the junction pointed to is left as it was");
  const keepers = () => readdirSync(running).filter((name) => name.startsWith(KEEPER_PREFIX));
  const [first] = keepers();
  assert.match(first, /^\.keep-[0-9a-f-]{36}$/);
  assert.deepEqual(runs, [[running, ...RUNNING_GRANT]]);
  // The next update: a new keeper, and only that one (also when a user put one there).
  writeFileSync(join(running, ".keep-planted"), "");
  writeFileSync(join(running, "123.json"), JSON.stringify({ pid: 123, commit: "abcdef123456" }));
  assert.equal(letUsersRecordRunning(root, { platform: "win32", run }), true);
  assert.equal(keepers().length, 1);
  assert.notEqual(keepers()[0], first);
  assert.ok(readdirSync(running).includes("123.json"), "records stay");
  assert.equal(letUsersRecordRunning(root, { platform: "linux", run }), false, "Windows only");
  assert.equal(runs.length, 2);
});

// The grant as icacls makes it, on a folder of this user's (no
// administrator needed): Users list and add files, CREATOR OWNER changes
// what each user adds, and the old Modify for every user is gone, also from
// files made under it.
test("update's icacls grant leaves users only adding files to versions/running", { skip: process.platform !== "win32" && "icacls is Windows'" }, (t) => {
  const root = temporaryFolder("orion update acl ", t);
  const running = join(root, "versions", "running");
  mkdirSync(running, { recursive: true });
  const icacls = join(process.env.SystemRoot || "C:\\Windows", "System32", "icacls.exe");
  assert.equal(spawnSync(icacls, [running, "/grant", "*S-1-5-32-545:(OI)(CI)M"]).status, 0, "as releases before #924 left it");
  writeFileSync(join(running, "123.json"), "{}");
  assert.equal(letUsersRecordRunning(root, { platform: "win32" }), true);
  const sddl = (path) => {
    const saved = join(root, "acl.txt");
    assert.equal(spawnSync(icacls, [path, "/save", saved, "/Q"]).status, 0);
    return readFileSync(saved, "utf16le");
  };
  const folder = sddl(running);
  assert.ok(folder.includes("(A;;0x1200ab;;;BU)"), folder);
  assert.ok(folder.includes("(A;OIIO;0x1301bf;;;CO)"), folder);
  assert.equal([...folder.matchAll(/\(A;[^;]*;[^;]*;;;BU\)/g)].length, 1, `Users have nothing more: ${folder}`);
  assert.doesNotMatch(sddl(join(running, "123.json")), /;;;BU\)/, "the old grant is gone from files made under it");
});
