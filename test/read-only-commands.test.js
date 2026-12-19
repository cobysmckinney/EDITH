// The admin pack's one read-only test (src/read-only-commands.js), as its
// three callers reach it: custom health checks, run_remote on a read-only
// host and change_preview. Every case the earlier per-caller tables were
// tested with runs through it here, together with the commands those tables
// judged differently; each such case says what was decided. Nothing reaches
// a remote host and no command runs: commands are only parsed.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTree } from "./helpers/fixture-home.js";

const windows = process.platform === "win32";
const root = mkdtempSync(join(tmpdir(), "edith-read-only-commands-"));
const home = join(root, "home");
mkdirSync(home, { recursive: true });
const realEnv = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
process.env.HOME = home; process.env.USERPROFILE = home;
const readOnly = await import("../src/read-only-commands.js");
const { bashReadOnlyProblem, parsedReadOnlyProblem, readOnlyCommandProblem } = readOnly;
const { disposeScriptCheck } = await import("../src/script-check.js");
const health = await import("../src/health.js");
const remote = await import("../src/remote.js");
const changes = await import("../src/changes.js");
const hosts = await import("../src/hosts.js");
for (const [key, value] of Object.entries(realEnv)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }

after(() => {
  disposeScriptCheck();
  removeTree(root);
});

// An argument as PowerShell's parser reports it: "-x" is a parameter, "@x" a
// splat, a variable, an expression or an array is not a constant.
const element = (text) => {
  if (/^-[A-Za-z]/.test(text)) return { kind: "parameter", name: text.slice(1) };
  if (text.startsWith("@")) return { kind: "splat", variable: text.slice(1) };
  if (/^[$({]|,/.test(text)) return { kind: "argument", value: text, constant: false };
  return { kind: "argument", value: text, constant: true };
};
const isCmdlet = (name) => /^[a-z]+-[a-z]/i.test(name) && !/[\\/.]/.test(name);
const parsedCommand = (name, args) => ({ name, resolved: name, kind: isCmdlet(name) ? "cmdlet" : "application", elements: args.map(element) });

// The parsed verdict of one command as each caller reaches it: the health
// checks and run_remote through parsedReadOnlyProblem, change_preview
// through classifyPreviewCommand (for a command that does not honor -WhatIf).
function verdicts(name, args) {
  const command = parsedCommand(name, args);
  return {
    remote: readOnly.parsedReadOnlyProblem({ commands: [command], dynamic: [] }, "") === null,
    preview: changes.classifyPreviewCommand(command).blocking === false,
  };
}

// [command, ...arguments, read-only?]
const PARSED_CASES = [
  // From the run_remote and health tests: cmdlets by their verb.
  ...[["Close-SmbSession", "-Force"], ["Close-SmbOpenFile", "-Force"], ["Use-WindowsUnattend", "-Online"], ["Hide-VirtualDisk"], ["Show-VirtualDisk"],
    ["Open-NetGPO"], ["Request-Certificate"], ["Debug-Process"], ["Enter-PSSession", "web01"], ["Convert-VHD"], ["Receive-Job"],
    ["Purge-Cache"], ["Kill-Session"], ["Do-Cleanup"], ["ssh-keygen", "-t", "rsa"], ["docker-compose", "up"],
    ["Stop-Service", "Spooler"], ["Start-Service", "Spooler"], ["Invoke-Expression", "x"], ["Tee-Object", "out.txt"]].map((words) => [...words, false]),
  ...[["Get-Service", "W3SVC"], ["Get-ChildItem", "C:\\Logs", "-Recurse", "-Force"], ["Get-ChildItem", "-Rec"], ["Test-Path", "C:\\x"],
    ["Test-NetConnection", "web01", "-Port", "443"], ["Test-ComputerSecureChannel"], ["Test-ComputerSecureChannel", "-Server", "dc01"],
    ["Measure-Object"], ["Select-Object", "-First", "5"], ["Where-Object", "Status", "-eq", "Running"], ["ForEach-Object", "Name"],
    ["Sort-Object", "Name", "-Descending"], ["Group-Object", "Status"], ["Compare-Object", "$a", "$b"], ["ConvertTo-Json", "-Depth", "4"],
    ["ConvertFrom-Json"], ["Resolve-DnsName", "web01"], ["Find-Module", "Pester"], ["Search-ADAccount", "-LockedOut"],
    ["Write-Output", "ok"], ["Out-String"], ["Format-Table", "-AutoSize"], ["Join-Path", "C:\\a", "b"], ["Split-Path", "C:\\a\\b", "-Leaf"],
    ["Start-Sleep", "-Seconds", "1"], ["Write-Error", "bad"], ["Get-Content", "app.log", "-Delimiter", ";"],
    ["Get-ChildItem", "-r"], ["Get-ChildItem", "-Re"], ["Get-Thing", "-Fi"], ["Get-ADUser", "-ResultSetSize", "5"],
    ["Test-NetConnection", "-RemotePort", "443"], ["Test-Connection", "web01", "-Delay", "2"]].map((words) => [...words, true]),
  ...[["Test-ComputerSecureChannel", "-Repair"], ["Test-ComputerSecureChannel", "-Rep"], ["Test-ComputerSecureChannel", "-R"],
    ["Test-ComputerSecureChannel", "-repair"], ["Test-Something", "-Fix"], ["Get-Thing", "-Remediate"], ["Get-Thing", "-Reset"],
    ["Get-Thing", "-Remove"], ["Get-Thing", "-Rem"], ["Get-Thing", "-Delete"], ["Get-Thing", "-Purge"], ["Test-Thing", "-Restart"], ["Get-Thing", "-Kill"],
    ["Test-ComputerSecureChannel", "@p"], ["Get-WinEvent", "@query"]].map((words) => [...words, false]),
  // #902: a reading verb that writes the file it is given, or always writes one.
  ...[["Get-WindowsUpdateLog", "-LogPath", "C:\\Users\\me\\Documents\\thesis.docx"], ["Get-WindowsUpdateLog", "-Log", "C:\\x.txt"],
    ["Get-WindowsUpdateLog"], ["Get-WindowsUpdateLog", "C:\\etl", "C:\\x.txt"],
    ["ConvertFrom-CIPolicy", "-XmlFilePath", "p.xml", "-BinaryFilePath", "victim.txt"], ["ConvertFrom-CIPolicy", "p.xml", "victim.txt"],
    ["Get-WindowsCapability", "-Online", "-LogPath", "C:\\x.log"], ["Get-WindowsImage", "-ImagePath", "C:\\i.wim", "-ScratchDirectory", "C:\\x"],
    ["Get-Thing", "-OutFile", "C:\\x"], ["Get-Thing", "-OutputDirectory", "C:\\x"], ["Get-Thing", "-Destination", "C:\\x"],
    ["Get-Thing", "-DestinationPath", "C:\\x"], ["Get-Thing", "-Dest", "C:\\x"], ["Get-Thing", "-Out", "C:\\x"], ["Get-Thing", "-ReportFile", "C:\\x"],
    ["Test-Thing", "-ExportFolder", "C:\\x"], ["ConvertTo-Thing", "-FilePath", "C:\\x"], ["Get-ClusterLog", "-Destination", "C:\\x"],
    ["Get-Certificate", "-Template", "User"]].map((words) => [...words, false]),
  ...[["Get-Content", "-Path", "app.log"], ["Get-Content", "-LiteralPath", "app.log", "-Tail", "5"], ["Get-ChildItem", "-Path", "C:\\x", "-File"],
    ["Get-ChildItem", "-Directory"], ["Select-String", "-Path", "*.log", "-Pattern", "error"], ["Test-Path", "-Path", "C:\\x", "-PathType", "Leaf"],
    ["Get-FileHash", "-Path", "C:\\x"], ["Get-Item", "-LiteralPath", "C:\\x"], ["Get-WinEvent", "-LogName", "System"], ["Get-WinEvent", "-ListLog", "*"],
    ["Get-WinEvent", "-Path", "C:\\x.evtx", "-FilterXPath", "*"], ["Select-Xml", "-Path", "a.xml", "-XPath", "/a"], ["Join-Path", "-Path", "C:\\a", "-ChildPath", "b"],
    ["Get-AuthenticodeSignature", "-FilePath", "C:\\x.exe"], ["Get-ScheduledTask", "-TaskPath", "\\Microsoft\\"], ["Get-WindowsImage", "-ImagePath", "C:\\i.wim"],
    ["Get-Process", "-FileVersionInfo"], ["Get-Date", "-OutVariable", "now"]].map((words) => [...words, true]),
  // From the run_remote and health tests: native programs.
  ...[["ipconfig", "/all", "$x"], ["ipconfig", "$x"], ["ipconfig", "@a"], ["dcdiag", "$f"], ["dcdiag", "/test:dns", "@more"],
    ["sort", "$o", "out.txt"], ["nltest", "/dsgetdc:corp", "$y"], ["w32tm", "/query", "$z"],
    ["w32tm", "/resync"], ["w32tm", "/config", "/update"], ["w32tm", "/register"], ["w32tm", "/unregister"], ["w32tm", "/debug", "/disable"],
    ["w32tm", "/query", "/resync"], ["w32tm", "/query", "/status", "/config"], ["w32tm"],
    ["ipconfig", "/release"], ["ipconfig", "/flushdns"], ["arp", "-d", "*"], ["nbtstat", "-R"], ["dcdiag", "/test:dns", "/fix"], ["sort", "/o", "out.txt"],
    ["nltest", "/dsgetdc:corp", "/sc_reset:corp"], ["nltest", "/dclist:corp", "/sc_change_pwd:corp"], ["ipconfig", "/all", "/release"],
    ["nbtstat", "-n", "-R"], ["repadmin", "/showrepl", "/syncall"], ["arp", "-a", "-d"]].map((words) => [...words, false]),
  ...[["ping", "$server"], ["hostname"], ["whoami", "/groups"], ["nslookup", "$name"], ["findstr", "/i", "$pattern", "app.log"],
    ["w32tm", "/query", "/status"], ["w32tm", "/query", "/source"], ["w32tm", "/query", "/peers", "/verbose"],
    ["w32tm", "/query", "/computer:dc01", "/status"], ["w32tm", "/tz"], ["w32tm", "/monitor", "/domain:corp"],
    ["w32tm", "/stripchart", "/computer:time.windows.com", "/samples:3", "/dataonly"], ["w32tm.exe", "/query", "/status"],
    ["ipconfig", "/all"], ["ipconfig"], ["arp", "-a"], ["nbtstat", "-n"], ["dcdiag", "/test:dns"], ["klist"],
    ["nltest", "/dsgetdc:corp", "/force"], ["nltest", "/sc_query:corp", "/server:dc01"], ["repadmin", "/showrepl", "dc01", "/csv"],
    ["repadmin", "/replsummary", "/errorsonly"], ["query", "user", "/server:rds01"], ["arp", "-a", "-v"]].map((words) => [...words, true]),
  // From the change_preview tests.
  ...[["reg.exe", "add", "HKLM\\X"], ["sc.exe", "config", "Spooler", "start=", "disabled"], ["auditpol.exe", "/set", "/subcategory:Logon"],
    ["icacls.exe", "C:\\Data", "/grant", "Everyone:F"], ["icacls.exe", "C:\\Data", "$rights"], ["icacls.exe", "C:\\Data", "@more"],
    ["icacls.exe", "--%", "C:\\Data /grant Everyone:F"], ["icacls.exe", "C:\\Data", "-grant", "Everyone:F"],
    ["gpresult.exe", "/h", "report.html"], ["gpresult.exe", "$mode", "report.html"], ["gpresult.exe", "/r,/h", "report.html"], ["gpresult.exe", "-h", "report.html"],
    ["netsh.exe", "advfirewall", "$verb", "show"], ["dism.exe", "/online", "/get-features", "$(more)"],
    ["reg.exe", "$verb", "HKLM\\X"], ["reg.exe", "--%", "add HKLM\\X /f"]].map((words) => [...words, false]),
  ...[["reg.exe", "query", "HKLM\\X"], ["sc.exe", "qc", "Spooler"], ["auditpol.exe", "/get", "/category:*"], ["icacls.exe", "C:\\Data", "/t"],
    ["gpresult.exe", "/r"], ["netsh.exe", "advfirewall", "firewall", "show", "rule", "name=all"], ["dism.exe", "/online", "/get-features"],
    ["reg.exe", "query", "$key", "/s"], ["sc.exe", "query", "$name"], ["findstr.exe", "$pattern", "$file"]].map((words) => [...words, true]),
];

// Commands the earlier tables judged differently, with what was decided
// (src/read-only-commands.js says why next to each entry).
const DECIDED_CASES = [
  // change_preview accepted these programs; run_remote did not know them.
  ["reg", "query", "HKLM\\SOFTWARE", "/s", true], ["sc", "query", "Spooler", true], ["auditpol", "/list", "/subcategory:*", true],
  ["bcdedit", "/enum", true], ["bcdedit", true], ["netsh", "int", "ip", "show", "config", true], ["dism", "/online", "/get-packages", "/format:table", true],
  // ... now read under the stricter of the two ways of reading arguments.
  ["auditpol", "/get", "/category:*", "/set", false], ["auditpol", "/get", "@more", false], ["bcdedit", "/enum", "/set", false],
  ["gpresult", "/f", false], ["gpresult", "/x", "out.xml", false], ["netsh", "exec", "C:\\x.txt", "show", false], ["netsh", "-r", "dc01", "advfirewall", "show", false],
  // run_remote accepted these programs; change_preview did not know them.
  ["ping", "web01", true], ["nslookup", "web01", true], ["netstat", "-ano", true], ["tasklist", "/svc", true], ["repadmin", "/showrepl", true], ["nltest", "/dsgetdc:corp", true],
  // ipconfig: change_preview's rule, the stricter.
  ["ipconfig", "/allcompartments", false], ["ipconfig", "/all", "extra", false],
  // A program outside System32 could be anything.
  ["C:\\Tools\\ping.exe", "web01", false], [".\\ipconfig.exe", "/all", false], ["C:\\Windows\\System32\\ipconfig.exe", "/all", true],
  // ForEach-Object given a member name reads a property or calls a method.
  ["ForEach-Object", "Stop", false], ["ForEach-Object", "-MemberName", "Kill", false], ["ForEach-Object", "Status", true],
  ["ForEach-Object", "{ $_.Name }", true], ["ForEach-Object", "Name", "-ArgumentList", "1", false], ["ForEach-Object", "$member", false],
  // Cmdlets: the location and variable cmdlets, display and data import.
  ["Set-Location", "C:\\Windows", true], ["Push-Location", "C:\\x", true], ["Convert-Path", ".", true], ["Out-Host", true], ["New-Guid", true],
  ["Import-Csv", "users.csv", true], ["Import-PowerShellDataFile", "a.psd1", true], ["Import-Clixml", "objects.xml", false],
  ["Format-Volume", "-DriveLetter", "D", false], ["Trace-Command", "-Name", "x", "-FilePath", "C:\\t.txt", false], ["Wait-Job", "1", false], ["Join-String", false],
  // #388: ForEach-Object takes only member names known to read; a WMI
  // object's methods (TakeOwnShip, Compress, PrintTestPage) are on no list.
  ["ForEach-Object", "TakeOwnShip", false], ["ForEach-Object", "Compress", false], ["ForEach-Object", "Uncompress", false],
  ["ForEach-Object", "PrintTestPage", false], ["ForEach-Object", "-MemberName", "TakeOwnShip", false], ["ForEach-Object", "-Mem", "Compress", false],
  ["ForEach-Object", "DisplayName", true], ["ForEach-Object", "FullName", true], ["ForEach-Object", "ToString", true],
  ["ForEach-Object", "-Parallel", "{ $_.Name }", "-ThrottleLimit", "5", true],
  // New-Object builds only types known to stay in memory.
  ["New-Object", "IO.StreamWriter", "C:\\inetpub\\wwwroot\\web.config", false], ["New-Object", "-TypeName", "System.IO.FileStream", "-ArgumentList", "$a", false],
  ["New-Object", "-ArgumentList", "C:\\x", "IO.StreamWriter", false], ["New-Object", "-ComObject", "WScript.Shell", false], ["New-Object", "-Com", "Shell.Application", false],
  ["New-Object", "$type", false], ["New-Object", false],
  ["New-Object", "PSObject", true], ["New-Object", "-TypeName", "System.Collections.Generic.List[string]", true],
  ["New-Object", "Text.UTF8Encoding", "-ArgumentList", "$false", true], ["New-Object", "PSObject", "-Property", "$properties", true],
  // Import-Module runs the module: by its installed name only.
  ["Import-Module", "ActiveDirectory", true], ["Import-Module", "-Name", "GroupPolicy", true],
  ["Import-Module", "C:\\tools\\x.psm1", false], ["Import-Module", ".\\tools", false], ["Import-Module", "-Name", "\\\\srv\\share\\m.psd1", false],
  ["Import-Module", "x.ps1", false], ["Import-Module", "$path", false], ["Import-Module", "-Assembly", "x", false], ["Import-Module", "@m", false],
];

test("one verdict per parsed command for run_remote, the health checks and change_preview", () => {
  for (const words of [...PARSED_CASES, ...DECIDED_CASES]) {
    const expected = words.at(-1);
    const [name, ...args] = words.slice(0, -1);
    assert.deepEqual(verdicts(name, args), { remote: expected, preview: expected }, words.slice(0, -1).join(" "));
  }
});

test("a Windows PowerShell 5.1 alias that PowerShell 7 lacks is read as both: sc is Set-Content there", () => {
  const verdict = (command) => readOnly.parsedReadOnlyProblem({ commands: [command], dynamic: [] }, "");
  // Parsed under 7: no alias, so sc.exe or the script's own function; 5.1 runs Set-Content.
  assert.match(verdict({ ...parsedCommand("sc", ["C:\\x.txt", "hi"]), alias: false }), /set-content.*Windows PowerShell 5\.1/);
  assert.match(verdict({ ...parsedCommand("sc", ["C:\\x.txt", "hi"]), alias: false, kind: "script-function" }), /set-content/);
  assert.match(verdict({ ...parsedCommand("sc", ["query", "Spooler"]), alias: false }), /set-content/, "write sc.exe for the program");
  assert.match(verdict({ ...parsedCommand("curl", ["-OutFile", "C:\\x"]), alias: false }), /invoke-webrequest/);
  // sc.exe written out is the program in both.
  assert.equal(verdict({ ...parsedCommand("sc.exe", ["query", "Spooler"]), alias: false }), null);
});

test("method calls and redirections: one rule for every caller", () => {
  const parsed = (extra) => ({ commands: [], dynamic: [], ...extra });
  for (const [name, isStatic, expected] of [["Stop", false, false], ["Kill", false, false], ["Add", false, false], ["Format", false, false], ["ForEach", false, false],
    ["ToShortDateString", false, false], ["ToString", false, true], ["GetValue", false, true], ["SetAccessRule", false, true], ["SetAccessControl", false, false],
    ["WriteAllText", true, false], ["Create", true, false], ["OpenWrite", true, false], ["GetTempPath", true, true], ["OpenRead", true, true], ["Combine", true, true]]) {
    const member = { name, static: isStatic };
    assert.equal(readOnly.parsedReadOnlyProblem(parsed({ members: [member] }), "") === null, expected, name);
    assert.equal(changes.classifyPreviewCommand({ kind: isStatic ? "static_method" : "method", name }).blocking === false, expected, name);
  }
  for (const [target, expected] of [["$null", true], ["$NULL", true], ["C:\\out.txt", false], ["out.txt", false], ["$path", false]]) {
    assert.equal(readOnly.parsedReadOnlyProblem(parsed({ redirects: [{ target }] }), "") === null, expected, target);
    assert.equal(changes.classifyPreviewCommand({ kind: "redirect", target }).blocking === false, expected, target);
  }
  assert.match(readOnly.parsedReadOnlyProblem(parsed({ truncated: true }), ""), /too long to check/);
});

test("constructors and conversions are read-only only for types that stay in memory (#388)", () => {
  const parsed = (extra) => ({ commands: [], dynamic: [], ...extra });
  for (const [text, expected] of [["[IO.FileStream]::new('C:\\x', 'Create')", false], ["[System.IO.StreamWriter]::new('C:\\x')", false], ["$t::new()", false],
    ["([type]'IO.FileStream')::new('C:\\x')", false], [undefined, false],
    ["[Text.UTF8Encoding]::new(1)::new('C:\\x')", false], [`[datetime]::new(${"1, ".repeat(80)}1)`, false],
    ["[System.Text.UTF8Encoding]::new($false)", true], ["[System.Collections.Generic.List[string]]::new()", true],
    ["[System.Collections.Generic.Dictionary[string,object]]::new()", true], ["[datetime]::new(2024, 1, 1)", true]]) {
    const member = { name: "new", static: true, text };
    assert.equal(readOnly.parsedReadOnlyProblem(parsed({ members: [member] }), "") === null, expected, String(text));
    assert.equal(changes.classifyPreviewCommand({ kind: "static_method", name: "new", text }).blocking === false, expected, String(text));
  }
  for (const [type, expected] of [[{ name: "IO.StreamWriter" }, false], [{ name: "System.IO.FileStream" }, false], [{ name: "IO.Pipes.NamedPipeServerStream" }, false],
    [{ name: "int" }, true], [{ name: "datetime" }, true], [{ name: "IO.FileInfo" }, true], [{ name: "IO.StreamWriter", member: "Null" }, true]]) {
    assert.equal(readOnly.parsedReadOnlyProblem(parsed({ types: [type] }), "") === null, expected, type.name);
    if (!type.member) assert.equal(changes.classifyPreviewCommand({ kind: "type", name: type.name }).blocking === false, expected, type.name);
  }
});

// [command, read-only?] through each caller's own entry point and
// PowerShell's real parser.
const COMMAND_TABLE = [
  ["Get-Service W3SVC | Select-Object Status", true], ["Write-Output ok", true], ["Get-Process 2>$null", true],
  ["Get-Service | ForEach-Object { $_.Name }", true], ["Get-Service | % Name", true], ["(Get-Date).ToString('o')", true],
  ["ipconfig /all", true], ["ping web01", true], ["w32tm /query /status", true], ["repadmin /replsummary", true], ["nltest /dsgetdc:corp", true],
  ["reg query HKLM\\SOFTWARE\\Microsoft /s", true], ["sc.exe qc Spooler", true], ["auditpol /get /category:*", true],
  ["netsh advfirewall firewall show rule name=all", true], ["dism /online /get-features", true], ["gpresult /r", true], ["bcdedit /enum", true],
  ["icacls C:\\Data /t", true], ["Set-Location C:\\Windows; Get-ChildItem", true], ["Import-Csv C:\\data\\users.csv | Select-Object -First 5", true],
  ["ipconfig /release", false], ["ipconfig /allcompartments", false], ["reg add HKLM\\SOFTWARE\\X /f", false], ["sc.exe config Spooler start= disabled", false],
  ["netsh exec C:\\x.txt show", false], ["gpresult /h C:\\r.html", false], ["icacls C:\\Data /grant Everyone:F", false],
  ["C:\\Tools\\ping.exe web01", false], ["Get-Service Spooler | % Stop", false], ["Get-Service | % { $_.Stop() }", false],
  ["Stop-Service Spooler", false], ["Get-Process > C:\\temp\\p.txt", false], ["Test-ComputerSecureChannel -Repair", false],
  ["Format-Volume -DriveLetter D", false], ["Import-Clixml C:\\x.xml", false], ["$q = @{ LogName = 'System' }; Get-WinEvent @q", false],
  ["(Get-Date).ToShortDateString()", false], ["Write-Output 'Stop-Service'", false], ["& $command", false],
  // #388
  ["Get-WmiObject Win32_Directory -Filter \"Name='D:\\\\Finance'\" | % TakeOwnShip", false], ["New-Object IO.StreamWriter 'C:\\inetpub\\wwwroot\\web.config'", false],
  ["[IO.FileStream]::new('C:\\x.txt', 'Create')", false], ["[IO.StreamWriter]'C:\\x.txt'", false], ["Import-Module C:\\tools\\x.psm1", false],
  ["New-Object PSObject -Property @{ a = 1 }", true], ["Import-Module ActiveDirectory; Get-ADUser -Filter *", true],
  // #632: a function of the script counts only where the call is sure to reach it ...
  // (bootstamp: a name no command or program on PATH has, so defining it shadows nothing (#903).)
  ["function bootstamp { (Get-Date).ToString('o') }; bootstamp", true], ["function report { bootstamp }\nfunction bootstamp { (Get-Date).ToString('o') }\nreport", true],
  ["net stop w3svc\nfunction net { }", false], ["if ($false) { function net { } }; net stop w3svc", false], ["& { function net { } }; net stop w3svc", false],
  ["function report { net stop w3svc }\nreport\nfunction net { }", false], ["function sc { }; sc C:\\x.txt hi", false],
  // ... an assignment only when it sets a variable of the session, and a longer name of a mutating parameter.
  ["$n = 3; Get-Process | Select-Object -First $n", true], ["${C:\\Users\\Public\\x.txt} = 'hello'", false],
  ["(Get-Item 'C:\\inetpub\\wwwroot\\web.config').IsReadOnly = $true", false], ["$f = Get-Item C:\\x.txt; $f.IsReadOnly = $true", false],
  ["$env:Path = 'C:\\tools;' + $env:Path; hostname", false], ["Search-Mailbox -Identity bob -SearchQuery 'subject:x' -DeleteContent -Force", false],
  // #902: reading verbs that write the file they are given.
  ["Get-WindowsUpdateLog -LogPath C:\\Users\\me\\Documents\\thesis.docx", false], ["Get-WindowsUpdateLog", false],
  ["ConvertFrom-CIPolicy -XmlFilePath C:\\p.xml -BinaryFilePath C:\\victim.txt", false], ["Get-WindowsOptionalFeature -Online -LogPath:C:\\x.log", false],
  ["Get-Content -Path C:\\app.log -Tail 20", true], ["Get-ChildItem -Path C:\\Logs -File -Recurse | Select-String -Pattern error", true],
  ["Test-Path -Path C:\\x -PathType Container", true],
];

test("the same command gets the same read-only verdict in a health check and on a read-only host", { skip: !windows, timeout: 600_000 }, async () => {
  const readOnlyHost = [hosts.normalizeHost({ name: "dc01", address: "dc01.corp.example", read_only: true })];
  for (const [command, expected] of COMMAND_TABLE) {
    const check = await health.customCheckProblem(command);
    const assessment = await remote.assessRemoteCommand({ hosts: ["dc01"], command }, { hosts: readOnlyHost });
    const got = { health: check === null, run_remote: !assessment.blocked };
    assert.deepEqual(got, { health: expected, run_remote: expected }, `${command}: ${check ?? ""} | ${assessment.blocked?.error ?? ""}`);
  }
});

test("the read-only gate for remote bash catches descriptor redirects and env, and allows 2>&1", () => {
  for (const allowed of ["ls 2>&1", "ls >&2", "ls >> /dev/null", "ls 2>/dev/null | grep x", "ls &> /dev/null", "env", "sort -n file", "df -h && free -m"]) {
    assert.equal(bashReadOnlyProblem(allowed), null, allowed);
  }
  for (const refused of ["echo x 1>/home/u/.bashrc", "ls missing 2>/home/u/data.db", "env systemctl start nginx", "sort -o /home/u/data.txt /dev/null", "cat a > b"]) {
    assert.match(bashReadOnlyProblem(refused), /^Refused/, refused);
  }
});

test("the read-only gate for remote bash refuses the writing modes of programs it otherwise allows", () => {
  for (const refused of [
    "timedatectl set-time 12:00", "timedatectl set-timezone UTC", "timedatectl set-ntp false",
    'sed -n "1e touch /tmp/x" /etc/hostname', "sed -n '1w /tmp/out' /etc/hostname", "sed 's/a/b/w /tmp/out' file", "sed 's/a/b/e' file",
    "sed -e 's/a/b/' -e '1e id' file", "sed -f script.sed file", "sed --in-place s/a/b/ file", "sed -ni s/a/b/ file",
    "hostname evil", "hostname -F /etc/other", "ss -K dst 10.0.0.5", "ss --kill state established", "dmesg --clear", "dmesg -C", "dmesg -c", "dmesg -n 1",
    "awk -i inplace '{print}' /etc/hosts", "awk -f prog.awk file", "uniq in.txt out.txt",
    "rpm --rebuilddb", "rpm -e nginx", "rpm --import key", "dpkg --configure -a", "dpkg -i x.deb", "dpkg --purge nginx",
    "ip netns exec ns1 reboot", "ip -batch cmds.txt", "ip link set eth0 down",
  ]) assert.match(bashReadOnlyProblem(refused) ?? "accepted", /^Refused/, refused);
  for (const allowed of [
    "timedatectl", "timedatectl status", "timedatectl show", "timedatectl list-timezones",
    "sed -n '1,10p' /etc/hosts", "sed -n '/error/p' app.log", "sed 's/password=.*/password=***/' app.conf", "sed -e 's/a/b/g' -e '5q' file", "sed -E 's/(a)(b)/\\2\\1/' file",
    "hostname", "hostname -f", "hostname -I", "hostname --fqdn", "ss -tlnp", "ss -s", "dmesg", "dmesg -T", "dmesg --level=err",
    "awk '{print $1}' /etc/passwd", "awk -F: '{print $1}' /etc/passwd", "uniq -c", "sort names.txt | uniq -c",
    "rpm -qa", "rpm -qi nginx", "rpm -V nginx", "dpkg -l", "dpkg -s nginx", "dpkg --list",
    "ip addr", "ip -4 addr show", "ip route", "ip -s link",
  ]) assert.equal(bashReadOnlyProblem(allowed), null, allowed);
});

test("the read-only gate for remote bash refuses expansions that run code and options it cannot see as written (#376)", () => {
  for (const refused of [
    // Prompt expansion, ANSI-C quoting, indirection, arithmetic and operators.
    "x=$'\\x24\\x28touch\\x20/tmp/p\\x29'; echo ${x@P}", "echo ${x@P}", "echo $'\\x41'", "echo ${!x}", "echo ${x:i}", "echo ${a[x]}",
    "echo ${#x}", "echo ${x:-y}", "echo $[x]", 'echo "${x@P}"',
    // A variable the command sets, or $_, carries text past the checks.
    "p='BEGIN{system(\"id\")}'; awk \"$p\"", "s=1e; sed \"$s\" /etc/hostname", "a=-delete; find . $a", "LANG=1e; sed \"$LANG\" f",
    "echo 'BEGIN{system(\"id\")}'; awk \"$_\"", "sed \"$BASH_EXECUTION_STRING\" f",
    "PATH=/tmp ls", "LD_PRELOAD=/tmp/x.so ls", "x=1",
    // sort's compressor, temporary folder and output, also abbreviated.
    "echo id | sort -S 1K --compress-program=sh", "sort --compress-prog=sh f", "sort -T /tmp f", "sort --temporary-directory=/tmp f", "sort --out=/home/u/x f",
    // Setting the clock.
    "date 01010000", "date -us 12:00", "date -s 12:00", "date --set=12:00", "date --se 12:00", "date -d now -s 12:00",
    // Quotes and backslashes inside a word: bash joins them.
    "find . -del''ete", "find . -de\\lete", "find . -{dele,}te", "sed -e'1e id' f", "sed --in-pl s/a/b/ f", "sed --e '1e id' f",
    "dmesg --cle", "ss --ki", "journalctl --rot", "journalctl --vacuum-s=1M", "journalctl --cursor-file=/tmp/c",
    // A comment or a here-document cannot hide a command; quotes must close.
    "ls # '\nrm -rf / '", "cat <<X\n'\nX\nrm -rf /\n'", "ls 'x", "(rm -rf /)", "{ rm -rf /; }",
    // awk: only -F and -v; no pipes, system() or extensions in the program.
    "awk '{print | \"sh\"}' f", "awk 'BEGIN{\"id\" | getline}'", "awk -fprog.awk f", "awk -p '{print}' f", "awk '@load \"x\"'",
    // Others with a writing or code-running mode.
    "test -v 'a[x]'", "file -C -m x", "rpm -qa --pipe sh", "rpm -q --eval '%(id)'", "rpm -qa --define '_dbpath %(id)'",
    "/tmp/ls", "./cat f",
  ]) assert.match(bashReadOnlyProblem(refused) ?? "accepted", /^Refused/, refused);
  for (const allowed of [
    "date", "date +%F", "date -u", "date -u +%s", "date -R", "date -Iseconds", "date --iso-8601=seconds", "date -d @0 +%F", "date --date='next monday'",
    "date -r /etc/hostname", "sort -S 1K f", "sort -k2,2n -t, f", "sort -u f",
    "echo $HOME", "echo ${HOME}", "echo \"$USER on x\"", "ls $HOME/logs", "LC_ALL=C sort f",
    "grep 'a|b;c&d' f", "grep \"error$\" app.log", "grep x f # a comment", "cat < /etc/hostname", "/usr/bin/ls -l", "/bin/cat f",
    "awk -v x=1 '{print $1, x}' f", "awk -F, '$3 == \"x\" {print}' f", "sed -n -e '1p' f", "test -f /etc/hosts", "file /etc/hosts",
    "rpm -qa --qf '%{NAME}\\n'", "journalctl -u nginx --since today", "dmesg --level=err", "ss -tlnp",
  ]) assert.equal(bashReadOnlyProblem(allowed), null, allowed);
});

test("the read-only gate for PowerShell catches state-changing verbs, natives and redirects it used to pass", () => {
  for (const refused of ["$env:COMPUTERNAME>C:\\Users\\Public\\x.txt", "Get-Process|Tee-Object C:\\p.txt", "Restore-Computer -RestorePoint 5", "Expand-Archive a.zip C:\\x"]) {
    assert.match(readOnlyCommandProblem(refused), /^Refused/, refused);
  }
  for (const allowed of ["Get-Process | Select-String '<div>'", "Get-Process 2>&1", "Get-Process | Select-Object -ExpandProperty Name", "Test-NetConnection web01 -Port 443"]) {
    assert.equal(readOnlyCommandProblem(allowed), null, allowed);
  }
  const native = (name, ...args) => parsedReadOnlyProblem({ commands: [{ name, elements: args.map((value) =>
    value.startsWith("-") ? { kind: "parameter", name: value.slice(1) } : { kind: "argument", value }) }] }, "");
  for (const allowed of [["ipconfig", "/all"], ["ipconfig"], ["arp", "-a"], ["nbtstat", "-n"], ["dcdiag", "/test:dns"], ["klist"]]) assert.equal(native(...allowed), null, allowed.join(" "));
  for (const refused of [["ipconfig", "/release"], ["ipconfig", "/flushdns"], ["arp", "-d", "*"], ["nbtstat", "-R"], ["dcdiag", "/test:dns", "/fix"], ["sort", "/o", "out.txt"]]) {
    assert.match(native(...refused), /^Refused/, refused.join(" "));
  }
  // A read-only first switch does not vouch for the switches after it.
  for (const refused of [["nltest", "/dsgetdc:corp", "/sc_reset:corp"], ["nltest", "/dclist:corp", "/sc_change_pwd:corp"], ["ipconfig", "/all", "/release"],
    ["nbtstat", "-n", "-R"], ["repadmin", "/showrepl", "/syncall"], ["arp", "-a", "-d"]]) {
    assert.match(native(...refused) ?? "accepted", /^Refused/, refused.join(" "));
  }
  for (const allowed of [["nltest", "/dsgetdc:corp", "/force"], ["nltest", "/sc_query:corp", "/server:dc01"], ["repadmin", "/showrepl", "dc01", "/csv"],
    ["repadmin", "/replsummary", "/errorsonly"], ["query", "user", "/server:rds01"], ["arp", "-a", "-v"], ["ipconfig", "/all"]]) {
    assert.equal(native(...allowed), null, allowed.join(" "));
  }
});

test("the read-only gate reads sed scripts, awk's @ calls and ip, systemctl and rpm options as the tools do (#458)", () => {
  for (const refused of [
    // sed: y/// and \cREc pair delimiters differently from a /…/ search.
    "sed 'y/a/b/;e echo SED-RAN #/' f", "sed 'y/a/b/;w /tmp/x/' f", "sed '\\,x,e id' f", "sed '1!e id' f", "sed '/x/{e id\n}' f",
    "sed 's/a/b/;r /etc/shadow' f", "sed '1a text' f", "sed ':a;ba' f", "sed 's/a/b/ ; W out' f", "sed '$!N;s/a/b/w x' f", "sed 's/a' f",
    "sed -e 's/a/b/' --expression='1e id' f",
    // gawk's indirect call names the function in a variable.
    "awk 'BEGIN{f=\"system\"; @f(\"id\")}'",
    // iproute2 prefixes and actions that are not show, list or get.
    "ip a f dev eth0", "ip l s eth0 down", "ip r d default", "ip xfrm state deleteall", "ip -force addr flush", "ip -b cmds", "ip -f addr flush",
    "ip netns exec ns1 id", "ip ro save",
    // An option that takes the next word hides the real verb.
    "systemctl --property status isolate rescue.target", "systemctl -p status start nginx", "systemctl --property status daemon-reload", "systemctl -lp status stop x",
    "systemctl", "systemctl start nginx",
    // rpm's verify mode can reset permissions and ownership.
    "rpm -q --setperms pkg", "rpm -q --setugids pkg", "rpm -V --restore pkg", "rpm -q --setcaps pkg",
  ]) assert.match(bashReadOnlyProblem(refused) ?? "accepted", /^Refused/, refused);
  for (const allowed of [
    "sed -n '$p' f", "sed '1d;$d' f", "sed -n '/start/,/end/p' f", "sed -n '\\,/usr,p' f", "sed -n '2~3p' f", "sed '/x/,+2d' f", "sed -n '/x/{p;q}' f",
    "sed 'y/abc/xyz/' f", "sed 's|/usr|/opt|g' f", "sed -n 's/a/b/2p' f", "sed 's/a\\/b/c/I' f", "sed -n '1!G;h;$p' f", "sed '5q 3' f", "sed -n 'l' f", "sed = f",
    "awk '{print $1}' f",
    "ip -br a", "ip -j -p route show table main", "ip -6 neigh", "ip -n ns1 link", "ip route get 1.1.1.1", "ip xfrm state list", "ip -c=auto addr sh",
    "systemctl status nginx", "systemctl --no-pager status nginx", "systemctl --property=ActiveState show nginx", "systemctl -pActiveState show nginx",
    "systemctl -l status nginx", "systemctl status -p x nginx",
    "rpm -qa", "rpm -V nginx",
  ]) assert.equal(bashReadOnlyProblem(allowed), null, allowed);
});

test("the read-only gate for remote bash reads words with the classifier's scanner (#554)", () => {
  for (const refused of [
    "ls 2>&1#;rm -rf /", "cat f >&out.txt", "ls 2>&1x", "ls 2>/dev/null$'x'", "ls >/dev/null{a,b}", "cat <<<x", "cat <<EOF\nx\nEOF", "echo 'open",
    "ls (x)", "ls ${x@P}", "ls $[1]",
  ]) assert.match(bashReadOnlyProblem(refused) ?? "accepted", /^Refused/, refused);
  for (const allowed of ["ls 2>&1", "ls -la 2>/dev/null", "cat < /etc/hosts", "ls >&2", "grep -c x f 2>&1 | sort", "sed -n \"s/a\\/b/c/p\" f"]) {
    assert.equal(bashReadOnlyProblem(allowed), null, allowed);
  }
  assert.match(bashReadOnlyProblem("echo 'open"), /an unclosed quote/);
  assert.match(bashReadOnlyProblem("cat <<<x"), /a here-document/);
  assert.match(bashReadOnlyProblem("ls {a,b}"), /brace expansion/);
});

test("the read-only gate for remote bash takes no $ expansion in the arguments of a program it checks (#627)", () => {
  for (const refused of [
    // An unset variable expands to nothing and leaves the bare option.
    "find /var/www $u-delete", 'find /var/www "$u"-delete', "find /var/www ${u}-delete", "find /var/www $@-delete", "find /var/www ${IFS}-delete",
    "sort $u-o /etc/motd /etc/hostname", "dmesg $u-C", "journalctl $u--rotate", "journalctl $u--vacuum-time=1s", "ss $u-K dst 10.0.0.1",
    "awk $u-e 'BEGIN{system(\"touch /tmp/x\")}'", "find . -name x $u-exec rm '{}' +",
    // ... or completes one, or a function's name.
    "sort --outp$u=/tmp/x f", "rpm -q $u--setperms pkg", "file $u-C -m x", "test $u-v 'a[x]'", 'awk "BEGIN{sys${u}tem(\\"id\\")}"',
    // $IFS splits one word into several.
    "find . -name${IFS}x${IFS}-delete",
    // A word that vanishes makes the next one the script or the verb.
    "sed $x '1e id' /etc/hostname", "sed -n $x '1e id' /etc/hostname", "awk $x 'BEGIN{system(\"id\")}'", "systemctl $x --property status isolate rescue.target",
    // Inside a sed script: delimiters that vanish, and a line break that ends a comment.
    'sed "s$u/a/b/e$u$g" f', 'sed "p#$IFS e id" f', 'sed -n "$p" f', 'sed -n "$!p" f',
    // A value the check cannot see is not read as harmless either.
    'find "$HOME" -name x', "sort $HOME/names.txt", "env $u", "date -d $when", "uniq $a", "ip $x addr",
  ]) assert.match(bashReadOnlyProblem(refused) ?? "accepted", /^Refused/, refused);
  assert.match(bashReadOnlyProblem("find /var/www $u-delete"), /find \$u-delete \(an expansion in an argument; write the value out\)/);
  for (const allowed of [
    // Programs that only report, whatever they are given.
    "echo $HOME", "ls $HOME/logs", 'cat "$HOME/.profile"', "ls -l $u-x", "grep $USER /etc/passwd", "du -sh $HOME | sort -h", "ps -u $USER", "cat < $HOME/x | sort",
    // Not an expansion: single quotes, an escaped $, and a $ no name follows.
    "awk '{print $1}' /etc/passwd", "sed -n '$p' f", "sed -n '$!p' f", 'sed -n "\\$p" f', 'sed "s/x$/y/" f', "find . -name 'a$b'", "find ~ -name '*.log'",
  ]) assert.equal(bashReadOnlyProblem(allowed), null, allowed);
});

test("the read-only gate accepts only sed brackets every sed reads alike, and no awk line continuation (#628)", () => {
  for (const refused of [
    // GNU sed reads the delimiter inside [...] as text: its s command has the e (or w) flag.
    "sed 's/[/]/p;s/e;p;/x/p' /etc/hostname", "sed 's/[/]/p;s/w;p;/x/p' /etc/hostname", "sed 's/[]/]/p;s/e;p;/x/p' f", "sed 's/[^/]/p;s/e;p;/x/p' f",
    "sed 's/[[:alpha:]/]/p;s/e;p;/x/p' f", "sed 's,[,],p;s,e;p;,x,p' f", "sed -e 's/[/]/p;s/e;p;/x/p' f",
    // ... and its address ends after the bracket, so a command follows what looked like a comment.
    "sed '/[/p;#]/e id' f", "sed '\\,[,p;#],e id' f", "sed -n '/x/,/[/p;#]/e id' f",
    // busybox does not read [:alpha:] whole, so its bracket closes earlier and the next one swallows the delimiter.
    "sed 's/[[:a:][]/]/p;s/e;p;/x/p' f",
    // toybox closes "[^]" at once and reads brackets in y: its y ends later, and a w command follows.
    "sed 's/[^][]/]/p;s/w out/x/' f", "sed 'y/[/]/;p;/w out/p' f", "sed 'y/[]/()/' f",
    // A "[" or "]" as the delimiter, a bracket that never closes, and the forms the seds read differently.
    "sed 's[a[b[' f", "sed 's]a]b]' f", "sed 's/[a/b/' f", "sed 's/^/[/' f", "sed 's/[^/]*$//' f", "sed 's/[]x]/y/' f", "sed 's/[a\\]]/y/' f",
    "sed 's/[[.a.]]/y/' f", "sed 's/[a[]/y/' f", "sed -n '/[]/p' f", "sed 's/[\\\\/]/_/g' f",
    // awk: a backslash and a line break between system and its parenthesis.
    "awk 'BEGIN{system\\\n(\"touch /tmp/x\")}'", "awk 'BEGIN{system\\\r\n(\"touch /tmp/x\")}'", "awk 'BEGIN{system \\\n (\"touch /tmp/x\")}'",
    "awk 'BEGIN{sys\\\ntem(\"touch /tmp/x\")}'", "awk 'BEGIN{x = system}'", "awk '{print $1 \\\n}' f",
  ]) assert.match(bashReadOnlyProblem(refused) ?? "accepted", /^Refused/, refused);
  for (const allowed of [
    // Brackets every sed ends at the same delimiter.
    "sed -n '/[Ee]rror/p' app.log", "sed 's/[0-9]*//g' f", "sed 's/[\\/]/_/g' f", "sed 's/[[:space:]]*$//' f", "sed 's|[^/]*$||' f", "sed -n '/^[^#]/p' f",
    "sed 's/a/[b]/' f", "sed 's/\\[/(/' f", "sed 's/[^[:alnum:]_.-]//g' f", "sed 's/[[:alpha:][:digit:]]/x/' f", "sed 's/x]/y/' f",
    "sed -n '/[a-z]/,/[0-9]/p' f", "sed -n '\\,[a-z],p' f", "sed 'y/abc/xyz/' f",
    // awk: the letters inside another word, and a line break without a backslash.
    "awk '/systemd/ {print $5}' /var/log/syslog", "awk '{ n++ }\nEND { print n }' f",
  ]) assert.equal(bashReadOnlyProblem(allowed), null, allowed);
});

test("the PowerShell read-only gate judges assignments, longer parameter names and a function only where the parser is sure of it (#632)", () => {
  const problem = (extra) => parsedReadOnlyProblem({ commands: [], dynamic: [], ...extra }, "");
  // (a) The parser gives "script-function" only to a call that is sure to
  // reach the function; any other call is judged by its name.
  const net = (kind) => ({ name: "net", resolved: "net", kind, elements: ["stop", "w3svc"].map(element) });
  assert.match(problem({ commands: [net(null)] }), /net is not known to be read-only/);
  assert.match(problem({ commands: [net("application")] }), /net is not known to be read-only/);
  assert.equal(problem({ commands: [net("script-function")] }), null);
  // (b) An assignment is read-only when it sets a variable of the session.
  for (const [assignment, expected] of [
    [{ target: "variable", variable: "x" }, true], [{ target: "variable", variable: "global:total" }, true], [{ target: "variable", variable: "script:x" }, true],
    [{ target: "variable", variable: "variable:x" }, true], [{ target: "variable", variable: "ErrorActionPreference" }, true],
    [{ target: "variable", variable: "C:\\Users\\Public\\x.txt", text: "${C:\\Users\\Public\\x.txt} = 'hello'" }, false],
    [{ target: "other", variable: null, text: "(Get-Item 'C:\\inetpub\\wwwroot\\web.config').IsReadOnly = $true" }, false],
    [{ target: "other", variable: null, text: "$f.IsReadOnly = $true" }, false], [{ target: "other", variable: null, text: "$table['Get-Thing:Remove'] = $true" }, false],
    [{ target: "variable", variable: "env:Path" }, false], [{ target: "variable", variable: "alias:gci" }, false], [{ target: "variable", variable: "function:net" }, false],
    [{ target: "variable", variable: "HKLM:\\SOFTWARE\\X" }, false], [{ target: "variable", variable: "global:C:\\x.txt" }, false],
    [{ target: "variable", variable: "PSDefaultParameterValues" }, false], [{ target: "variable", variable: "global:psdefaultparametervalues" }, false],
    [{ target: "variable", variable: "" }, false], [{ target: "variable" }, false], [{}, false],
  ]) {
    assert.equal(problem({ assignments: [assignment] }) === null, expected, JSON.stringify(assignment));
    assert.equal(changes.classifyPreviewCommand({ ...assignment, kind: "assignment" }).blocking === false, expected, JSON.stringify(assignment));
  }
  assert.match(problem({ assignments: [{ target: "variable", variable: "C:\\Users\\Public\\x.txt" }] }), /setting \$\{C:\\Users\\Public\\x\.txt\} \(an item of a drive, not a variable\)/);
  assert.match(problem({ assignments: [{ target: "other", text: "$f.IsReadOnly = $true" }] }), /setting a property or an element \(\$f\.IsReadOnly = \$true\)/);
  // $PSDefaultParameterValues adds parameters to commands that do not show them.
  for (const refused of ["$PSDefaultParameterValues = @{ 'Test-ComputerSecureChannel:Repair' = $true }; Test-ComputerSecureChannel",
    "Set-Variable psdefaultparametervalues @{ 'Get-Thing:Remove' = $true }", "param($PSDefaultParameterValues) Get-Thing"]) {
    // The safety classifier refuses it first (#903).
    assert.match(readOnlyCommandProblem(refused), /^Refused: .*\$PSDefaultParameterValues/, refused);
  }
  assert.match(problem({ commands: [{ name: "report", resolved: "report", kind: "script-function", elements: ["-pv", "$name"].map(element) }] }), /report -pv \(write the variable's name out\)/);
  for (const words of [
    // (c) A longer parameter name that starts with a mutating one.
    ["Search-Mailbox", "-Identity", "bob", "-SearchQuery", "subject:x", "-DeleteContent", "-Force", false], ["Search-Mailbox", "-Identity", "bob", "-deletecontent", false],
    ["Get-Thing", "-RemoveSourceFiles", false], ["Test-Thing", "-RepairAll", false], ["Get-Thing", "-ResetCounters", false], ["Get-Thing", "-RestartService", false],
    ["Get-Thing", "-KillOrphans", false], ["Get-Thing", "-PurgeOld", false], ["Get-Thing", "-FixErrors", false],
    ["Search-Mailbox", "-Identity", "bob", "-SearchQuery", "subject:x", "-EstimateResultOnly", true], ["Get-Content", "app.log", "-Delimiter", ";", true],
    ["Get-ADUser", "-ResultSetSize", "5", true], ["Test-NetConnection", "-RemotePort", "443", true], ["Select-Object", "-First", "5", true],
    ["Get-NetRoute", "-DestinationPrefix", "0.0.0.0/0", true], ["Get-ChildItem", "-Filter", "*.log", true],
    // A variable's name given to Set-Variable or -PipelineVariable must be written out.
    ["Set-Variable", "total", "0", true], ["Set-Variable", "-Name", "total", "-Value", "$sum", true], ["Set-Variable", "-Value", "$sum", "-Name", "global:total", true],
    ["Set-Variable", "$name", "1", false], ["Set-Variable", "-Name", "$name", "-Value", "1", false], ["Set-Variable", "-Value", "1", false],
    ["Set-Variable", "PSDef*", "$table", false], ["Set-Variable", "PSDefaultParameterValues", "$table", false], ["Set-Variable", "-n", "psdefaultparametervalues", "-v", "$table", false],
    ["Get-Service", "-PipelineVariable", "service", true], ["Get-Service", "-pv", "service", true], ["Where-Object", "Name", "-in", "$names", true],
    ["Get-Service", "-PipelineVariable", "$name", false], ["Get-Service", "-pv", "$name", false], ["Write-Output", "$table", "-pi", "PSDefaultParameterValues", false],
    ["Write-Output", "$table", "-PipelineVariable", false],
  ]) {
    const expected = words.at(-1);
    const [name, ...args] = words.slice(0, -1);
    assert.deepEqual(verdicts(name, args), { remote: expected, preview: expected }, words.slice(0, -1).join(" "));
  }
});

test("PowerShell 7's null-conditional access and compound assignment do not pass the read-only gate", () => {
  for (const command of ["(Get-Credential).GetNetworkCredential()?.Password", "(Get-Process notepad)?.Kill()", "${p}?.Kill()",
    "$x ??= Stop-Computer", "pwsh -exec bypass -c Stop-Computer"]) {
    assert.ok(readOnlyCommandProblem(command), command);
  }
});
