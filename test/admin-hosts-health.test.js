// The read-only test for PowerShell (run_remote on read-only hosts and in
// unattended runs, custom health checks) and health_check_run's assessment
// of the hosts it targets. Nothing here reaches a remote host: commands are
// only parsed, and the inventories are lists in memory.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTree } from "./helpers/fixture-home.js";

const windows = process.platform === "win32";
const root = mkdtempSync(join(tmpdir(), "edith-admin-hosts-health-"));
const home = join(root, "home");
mkdirSync(home, { recursive: true });
const realEnv = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
process.env.HOME = home; process.env.USERPROFILE = home;
const { parsedReadOnlyProblem, readOnlyCommandProblem, powerShellReadOnlyProblem } = await import("../src/read-only-commands.js");
const { parsePowerShell, disposeScriptCheck } = await import("../src/script-check.js");
const hosts = await import("../src/hosts.js");
const health = await import("../src/health.js");
const { assessHealthRun } = await import("../src/features/health.js");
const healthFeature = (await import("../src/features/health.js")).default;
const { decideApproval, parseRules } = await import("../src/approvals.js");
for (const [key, value] of Object.entries(realEnv)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }

after(() => {
  disposeScriptCheck();
  removeTree(root);
});

// A parsed command as script-check.js reports it: "-x" is a parameter,
// "@x" a splatted variable, "$x" an argument that is not a constant.
const element = (text) => text.startsWith("-") ? { kind: "parameter", name: text.slice(1) }
  : text.startsWith("@") ? { kind: "splat", variable: text.slice(1) }
    : { kind: "argument", value: text, constant: !text.startsWith("$") };
const command = (name, ...rest) => ({ name, resolved: name, elements: rest.map(element) });
const problem = (...commands) => parsedReadOnlyProblem({ commands, dynamic: [] }, "");

test("a cmdlet is read-only by its verb, and only a reading verb counts", () => {
  for (const refused of [
    ["Close-SmbSession", "-Force"], ["Close-SmbOpenFile", "-Force"], ["Use-WindowsUnattend", "-Online"], ["Hide-VirtualDisk"], ["Show-VirtualDisk"],
    ["Open-NetGPO"], ["Request-Certificate"], ["Debug-Process"], ["Enter-PSSession", "web01"], ["Convert-VHD"], ["Receive-Job"],
    // Verbs no list of state-changing verbs would have: a module's own, or a typo.
    ["Purge-Cache"], ["Kill-Session"], ["Do-Cleanup"],
    // A program with a dash in its name is not a cmdlet.
    ["ssh-keygen", "-t", "rsa"], ["docker-compose", "up"],
    ["Stop-Service", "Spooler"], ["Start-Service", "Spooler"], ["Invoke-Expression", "x"], ["Tee-Object", "out.txt"],
  ]) assert.match(problem(command(...refused)) ?? "accepted", /^Refused: .* is not known to be read-only/, refused.join(" "));
  for (const allowed of [
    ["Get-Service", "W3SVC"], ["Get-ChildItem", "C:\\Logs", "-Recurse", "-Force"], ["Get-ChildItem", "-Rec"], ["Test-Path", "C:\\x"],
    ["Test-NetConnection", "web01", "-Port", "443"], ["Test-ComputerSecureChannel"], ["Test-ComputerSecureChannel", "-Server", "dc01"],
    ["Measure-Object"], ["Select-Object", "-First", "5"], ["Where-Object", "Status", "-eq", "Running"], ["ForEach-Object", "Name"],
    ["Sort-Object", "Name", "-Descending"], ["Group-Object", "Status"], ["Compare-Object", "$a", "$b"], ["ConvertTo-Json", "-Depth", "4"],
    ["ConvertFrom-Json"], ["Resolve-DnsName", "web01"], ["Find-Module", "Pester"], ["Search-ADAccount", "-LockedOut"],
    ["Write-Output", "ok"], ["Out-String"], ["Format-Table", "-AutoSize"], ["Join-Path", "C:\\a", "b"], ["Split-Path", "C:\\a\\b", "-Leaf"],
    ["Start-Sleep", "-Seconds", "1"], ["Write-Error", "bad"], ["Get-Content", "app.log", "-Delimiter", ";"],
  ]) assert.equal(problem(command(...allowed)), null, allowed.join(" "));
});

test("a reading cmdlet with a parameter that changes something is refused, also abbreviated or splatted", () => {
  for (const refused of [
    ["Test-ComputerSecureChannel", "-Repair"], ["Test-ComputerSecureChannel", "-Rep"], ["Test-ComputerSecureChannel", "-R"],
    ["Test-ComputerSecureChannel", "-repair"], ["Test-Something", "-Fix"], ["Get-Thing", "-Remediate"], ["Get-Thing", "-Reset"],
    ["Get-Thing", "-Remove"], ["Get-Thing", "-Rem"], ["Get-Thing", "-Delete"], ["Get-Thing", "-Purge"], ["Test-Thing", "-Restart"], ["Get-Thing", "-Kill"],
    // What a splatted table holds when the command runs cannot be seen.
    ["Test-ComputerSecureChannel", "@p"], ["Get-WinEvent", "@query"],
  ]) assert.match(problem(command(...refused)) ?? "accepted", /^Refused/, refused.join(" "));
  assert.match(problem(command("Test-ComputerSecureChannel", "-Repair")), /test-computersecurechannel -Repair/);
  assert.match(problem(command("Get-WinEvent", "@query")), /get-winevent @query \(write the parameters out\)/);
  // A short abbreviation of an ordinary parameter is not mistaken for one.
  for (const allowed of [["Get-ChildItem", "-r"], ["Get-ChildItem", "-Re"], ["Get-Thing", "-Fi"], ["Get-ADUser", "-ResultSetSize", "5"],
    ["Test-NetConnection", "-RemotePort", "443"], ["Test-Connection", "web01", "-Delay", "2"]]) {
    assert.equal(problem(command(...allowed)), null, allowed.join(" "));
  }
});

test("a native program whose arguments decide must have them written out", () => {
  for (const refused of [["ipconfig", "/all", "$x"], ["ipconfig", "$x"], ["ipconfig", "@a"], ["dcdiag", "$f"], ["dcdiag", "/test:dns", "@more"],
    ["sort", "$o", "out.txt"], ["nltest", "/dsgetdc:corp", "$y"], ["w32tm", "/query", "$z"]]) {
    assert.match(problem(command(...refused)) ?? "accepted", /^Refused/, refused.join(" "));
  }
  assert.match(problem(command("ipconfig", "/all", "$x")), /ipconfig \$x \(write the argument out\)/);
  // Programs that only report whatever they are given keep taking variables.
  for (const allowed of [["ping", "$server"], ["hostname"], ["whoami", "/groups"], ["nslookup", "$name"], ["findstr", "/i", "$pattern", "app.log"]]) {
    assert.equal(problem(command(...allowed)), null, allowed.join(" "));
  }
});

test("w32tm is read-only in its query modes only", () => {
  for (const allowed of [["w32tm", "/query", "/status"], ["w32tm", "/query", "/source"], ["w32tm", "/query", "/peers", "/verbose"],
    ["w32tm", "/query", "/computer:dc01", "/status"], ["w32tm", "/tz"], ["w32tm", "/monitor", "/domain:corp"],
    ["w32tm", "/stripchart", "/computer:time.windows.com", "/samples:3", "/dataonly"], ["w32tm.exe", "/query", "/status"]]) {
    assert.equal(problem(command(...allowed)), null, allowed.join(" "));
  }
  for (const refused of [["w32tm", "/resync"], ["w32tm", "/config", "/update"], ["w32tm", "/register"], ["w32tm", "/unregister"], ["w32tm", "/debug", "/disable"],
    ["w32tm", "/query", "/resync"], ["w32tm", "/query", "/status", "/config"], ["w32tm"]]) {
    assert.match(problem(command(...refused)) ?? "accepted", /^Refused/, refused.join(" "));
  }
});

test("the text half of the test knows the verbs the parsed half refuses", () => {
  for (const refused of ["Close-SmbSession -Force", "Close-SmbOpenFile -Force", "Use-WindowsUnattend -Online -UnattendPath C:\\u.xml",
    "Hide-VirtualDisk d1", "Enter-PSSession web01", "Request-Certificate -Template WebServer"]) {
    assert.match(readOnlyCommandProblem(refused) ?? "accepted", /^Refused/, refused);
  }
  for (const allowed of ["Write-Error 'backup is stale'", "Join-Path C:\\a b", "Get-SmbSession | Where-Object ClientUserName -like 'CORP\\*'", "Get-SmbOpenFile"]) {
    assert.equal(readOnlyCommandProblem(allowed), null, allowed);
  }
});

test("a command the parser cannot read is not read-only", async () => {
  const unavailable = async () => ({ available: false, reason: "no powershell.exe" });
  assert.match(await powerShellReadOnlyProblem("Get-Date", { parse: unavailable }), /could not parse the command/);
  assert.match(await powerShellReadOnlyProblem("Get-Date", { parse: async () => { throw new Error("worker died"); } }), /could not parse the command/);
  const broken = async () => ({ available: true, ok: false, errors: [{ line: 1, column: 9, message: "Missing closing '}'" }] });
  assert.match(await powerShellReadOnlyProblem("Get-Date", { parse: broken }), /syntax errors.*Missing closing/);
  const fine = async () => ({ available: true, ok: true, commands: [command("Get-Date")], dynamic: [] });
  assert.equal(await powerShellReadOnlyProblem("Get-Date", { parse: fine }), null);
  const dynamic = async () => ({ available: true, ok: true, commands: [command("Get-Date")], dynamic: [{ kind: "scriptblock-create", line: 1, text: "x" }] });
  assert.match(await powerShellReadOnlyProblem("Get-Date", { parse: dynamic }), /dynamically built code/);
  // The text half still refuses first, without a parse.
  let parses = 0;
  const counting = async () => { parses += 1; return { available: true, ok: true, commands: [], dynamic: [] }; };
  assert.match(await powerShellReadOnlyProblem("Add-Content notes.txt hello", { parse: counting }), /add-content can change the system/);
  assert.equal(parses, 0);
  // Cancelling is not swallowed as "could not parse".
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(powerShellReadOnlyProblem("Get-Date", { signal: controller.signal, parse: async () => { throw new Error("aborted"); } }), /aborted/);
});

test("real commands through PowerShell's parser: aliases, native programs and hidden arguments", { skip: !windows, timeout: 180_000 }, async () => {
  for (const refused of [
    "Close-SmbSession -Force", "Close-SmbOpenFile -Force", "Test-ComputerSecureChannel -Repair", "Test-ComputerSecureChannel -Rep",
    "Use-WindowsUnattend -Online -UnattendPath C:\\u.xml", "ssh-keygen -t rsa", "Purge-Cache",
    "$p = @{ Repair = $true }; Test-ComputerSecureChannel @p", "$q = @{}; $q.Repair = $true; Test-ComputerSecureChannel @q",
    "$f = '/fix'; dcdiag $f", "$x = '/release'; ipconfig /all $x", "ipconfig \"/$x\"",
    "net stop spooler", "sasv spooler", "iex \"Get-Date\"", "sc.exe stop spooler", "& (Get-Command Stop-Service) spooler", "w32tm /resync",
    "Get-Service | % { $_.Stop() }", "Get-Process > C:\\temp\\p.txt",
  ]) assert.match(await powerShellReadOnlyProblem(refused) ?? "accepted", /^Refused/, refused);
  for (const allowed of [
    "(Get-Service w32time).Status", "Get-CimInstance Win32_OperatingSystem | Select-Object Caption | ConvertTo-Json",
    "Get-ChildItem C:\\Backups -Recurse -Force | Measure-Object | Select-Object -ExpandProperty Count", "Write-Output ok", "w32tm /query /status 2>&1",
    "Get-Service | ? Status -eq Running | % Name | sort", "Get-WinEvent -LogName System -MaxEvents 5 | Format-Table -AutoSize",
    "ipconfig /all", "Test-ComputerSecureChannel", "Test-NetConnection web01 -Port 443", "if (Test-Path C:\\x) { Write-Output present } else { Write-Error missing }",
    "@{ answer = 42 } | ConvertTo-Json", "where.exe edith-no-such-program",
  ]) assert.equal(await powerShellReadOnlyProblem(allowed), null, allowed);
});

// ---------------------------------------------------------------------------
// Custom health checks

test("custom health checks are parsed like run_remote commands, at define time and again at run time", { skip: !windows, timeout: 180_000 }, async () => {
  for (const refused of ["net stop spooler", "sasv spooler", "iex \"Get-Date\"", "Close-SmbSession -Force", "Test-ComputerSecureChannel -Repair", "sc.exe config spooler start= disabled"]) {
    assert.match(await health.customCheckProblem(refused) ?? "accepted", /^Refused/, refused);
  }
  assert.equal(await health.customCheckProblem("w32tm /query /status 2>&1"), null);
  const path = join(root, "parsed-checks.json");
  await assert.rejects(health.defineCustomCheck({ name: "spooler-off", command: "net stop spooler" }, path), /net stop stops or pauses a service/);
  await assert.rejects(health.defineCustomCheck({ name: "broken", command: "Get-Service | Where-Object {" }, path), /syntax errors/);
  assert.deepEqual(health.readCustomChecks(path), []);
  // A command edited into checks.json by hand never runs: `run` would record it.
  const ran = [];
  const run = async (script) => { ran.push(script); return { exit_code: 0, stdout: "", stderr: "" }; };
  const result = await health.runHealthChecks({ checks: ["alias", "native"], run,
    customChecks: [{ name: "alias", command: "sasv spooler" }, { name: "native", command: "net stop spooler" }] });
  assert.deepEqual(result.results.map((entry) => entry.status), ["error", "error"]);
  assert.match(result.results[0].message, /start-service is not known to be read-only/);
  assert.match(result.results[1].message, /net stop stops or pauses a service/);
  assert.deepEqual(ran, []);
});

test("a custom check that cannot be parsed is refused, not run", async () => {
  const unavailable = async () => ({ available: false });
  const path = join(root, "unparsed-checks.json");
  await assert.rejects(health.defineCustomCheck({ name: "ok", command: "Write-Output ok" }, path, { parse: unavailable }), /could not parse/);
  const ran = [];
  const run = async (script) => { ran.push(script); return { exit_code: 0, stdout: "", stderr: "" }; };
  const result = await health.runHealthChecks({ checks: ["ok"], run, parse: unavailable, customChecks: [{ name: "ok", command: "Write-Output ok" }] });
  assert.equal(result.results[0].status, "error");
  assert.match(result.results[0].message, /could not parse/);
  assert.deepEqual(ran, []);
});

// ---------------------------------------------------------------------------
// health_check_run on inventory hosts

const winHost = (name, extra = {}) => hosts.normalizeHost({ name, address: `${name}.corp.example`, ...extra });
// Stands in for PowerShell's parser: each word of the command that looks like
// a command name becomes a parsed command, which is all these cases need.
const parse = async (text) => ({ available: true, ok: true, dynamic: [],
  commands: String(text).split(/[|;]/).map((part) => part.trim().split(/\s+/)).filter((words) => /^[A-Za-z]/.test(words[0] ?? ""))
    .map(([name, ...rest]) => command(name, ...rest.filter((word) => word.startsWith("-")))) });
const inventory = [winHost("web01", { tags: ["iis"] }), winHost("web02", { tags: ["iis"], production: true }), winHost("dc01", { read_only: true }),
  hosts.normalizeHost({ name: "lin01", address: "lin01.corp.example", transport: "ssh", read_only: true, tags: ["iis"] })];
const reading = { name: "w3svc", command: "Get-Service W3SVC | Select-Object Status" };
const changing = { name: "bounce", command: "Restart-Service W3SVC" };
const assess = (args, extra = {}) => assessHealthRun(args, { hosts: inventory, customChecks: [reading], parse, ...extra });

test("health_check_run on this machine, or with built-in checks only, needs no assessment", async () => {
  assert.equal(await assess({}), null);
  assert.equal(await assess({ host: "localhost" }), null);
  assert.equal(await assess({ host: "web02", checks: ["disk_space", "uptime_reboot"] }), null, "built-in checks are Orion's own read-only scripts");
  assert.equal(await assess({ host: "web02" }, { customChecks: [] }), null);
  assert.equal(await assess({ host: "lin01" }), null, "checks run on WinRM hosts only");
});

test("health_check_run with custom checks follows run_remote's policies on the hosts it targets", async () => {
  const plain = await assess({ host: "web01" });
  assert.equal(plain.blocked, undefined);
  assert.equal(plain.policy, null);
  assert.equal(plain.readOnly, true);

  // A production host always asks, whatever the rules or CONFIRM_TOOLS say.
  const production = await assess({ host: "tag:iis" });
  assert.match(production.policy.reasons.join(" "), /production host: web02/);
  assert.deepEqual(production.targets.hosts.map((host) => host.name), ["web01", "web02"], "the SSH host is left out: nothing runs there");
  const tool = { name: "health_check_run", args: { host: "tag:iis" } };
  const allowAll = parseRules({ rules: [{ tool: "health_check_run", decision: "allow" }] }).rules;
  for (const options of [{ confirmTools: false }, { confirmTools: true, rules: allowAll }]) {
    const decision = decideApproval(tool, { readOnly: true, ...options, policy: production.policy, toolFindings: production.findings });
    assert.deepEqual([decision.decision, decision.source], ["ask", "policy"], JSON.stringify(options));
  }
  assert.equal(decideApproval(tool, { readOnly: true, confirmTools: true, policy: plain.policy, toolFindings: plain.findings }).decision, "allow");

  // An unattended run cannot ask: a read-only check goes ahead.
  const unattended = await assess({ host: "web02" }, { headless: true });
  assert.equal(unattended.blocked, undefined);
  assert.equal(unattended.policy, null);

  // A check that is not read-only (edited into checks.json by hand) is refused
  // on a read-only host and in an unattended run, by name.
  const readOnlyHost = await assess({ host: "dc01" }, { customChecks: [reading, changing] });
  assert.equal(readOnlyHost.blocked.not_executed, true);
  assert.match(readOnlyHost.blocked.error, /dc01 is marked read-only, and the custom check bounce is not read-only/);
  assert.match(readOnlyHost.blocked.error, /correct bounce with health_check_define/);
  assert.match((await assess({ host: "web01" }, { customChecks: [changing], headless: true })).blocked.error, /unattended.*the custom check bounce is not read-only/);
  // Leaving the check out runs the rest.
  assert.equal((await assess({ host: "dc01", checks: ["w3svc", "disk_space"] }, { customChecks: [reading, changing] })).blocked, undefined);

  assert.match((await assess({ host: "nope" })).blocked.error, /unknown host nope/);
  assert.match((await assess({ host: "web01", checks: ["missing"] })).blocked.error, /Unknown check/);

  const fleet = Array.from({ length: 11 }, (_, index) => winHost(`srv${index}`, { tags: ["fleet"] }));
  assert.match((await assess({ host: "tag:fleet" }, { hosts: fleet })).policy.reasons.join(" "), /fan-out to 11 hosts/);
});

test("the health feature assesses health_check_run and refuses it again in the handler", async () => {
  assert.equal(healthFeature.assess.health_check_run, assessHealthRun);
  const refused = await healthFeature.handlers.health_check_run({ host: "not-in-the-inventory" }, { headless: () => false });
  assert.equal(refused.not_executed, true);
  assert.match(refused.error, /unknown host not-in-the-inventory/);
});
