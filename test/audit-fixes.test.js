// Regression tests for the defects found in the code audit: each test names
// the wrong behaviour it guards against.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const fixture = mkdtempSync(join(tmpdir(), "edith-audit-"));
const originalEnv = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
const home = join(fixture, "home");
mkdirSync(home);
process.env.HOME = home; process.env.USERPROFILE = home;
after(() => {
  for (const [key, value] of Object.entries(originalEnv)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  rmSync(fixture, { recursive: true, force: true });
});

const { usageLimitResetAt } = await import("../src/usage-limits.js");
const { classifyCommand } = await import("../src/command-safety.js");
const { bashReadOnlyProblem, parsedReadOnlyProblem } = await import("../src/remote.js");
const { readOnlyCommandProblem } = await import("../src/health.js");
const { parseSchedule } = await import("../src/schedule.js");
const { parseLegacyRunRecord } = await import("../src/run-records.js");
const runReportText = (text) => parseLegacyRunRecord(text).report;
const { containsSecret, redactText } = await import("../src/learning/redact.js");
const { rankSessions } = await import("../src/learning/session-index.js");
const { skillsForConversation } = await import("../src/built-in-skills.js");
const { wildcardToRegExp } = await import("../src/paths.js");
const { htmlToText } = await import("../src/web.js");
const { safeStackFrames, safeConfig } = await import("../src/debug.js");
const hosts = await import("../src/hosts.js");
const { cleanStderr } = await import("../src/shell.js");
const { checkScript } = await import("../src/script-check.js");
const { TOOL_REGISTRY } = await import("../src/tools.js");
const { xlsxZip } = await import("./fixtures/xlsx-package.js");

const risky = (command, shell) => classifyCommand(command, shell === "bash"
  ? { shell, cwd: "/home/u/p", workspace: "/home/u/p" } : { shell: "powershell", cwd: "C:\\p", workspace: "C:\\p" }).risky;

test("a provider's compact reset time counts every part (1h38m is not 38 minutes)", () => {
  const now = new Date("2026-11-24T10:00:00Z");
  const minutes = (message) => (usageLimitResetAt(Object.assign(new Error(message), { status: 429 }), now) - now) / 60_000;
  assert.equal(minutes("Quota resets in 1h38m"), 98);
  assert.equal(minutes("Quota resets in 1h 38m"), 98);
  assert.equal(minutes("try again in 2h0m0s"), 120);
  assert.equal(Math.round(minutes("try again in 12m3.5s") * 60), 724);
});

test("discarding output is not a write to a system folder, and write targets are the real destination", () => {
  assert.equal(risky("ls >/dev/null 2>&1", "bash"), false);
  assert.equal(risky("grep -q foo file 2>/dev/null", "bash"), false);
  assert.equal(risky("echo x > /etc/hosts", "bash"), true);
  assert.equal(risky("cp -d ./evil /etc/cron.d/evil", "bash"), true, "cp -d is a flag, not -Destination");
  assert.equal(risky("cp -d /etc/hosts ./hosts", "bash"), false);
  assert.equal(risky("New-Item -ItemType File C:\\Windows\\System32\\x.dll"), true, "the value of -ItemType is not the path");
  assert.equal(risky("Copy-Item .\\a C:\\Windows\\System32 -Filter *.dll"), true);
  assert.equal(risky("Set-Content -Path .\\a.txt -Value C:\\Windows\\x"), false);
});

test("reading a download as data, calling an address and listing a crontab are not flagged", () => {
  assert.equal(risky("curl -s https://api.example.com/x | python3 -m json.tool", "bash"), false);
  assert.equal(risky("curl -s https://example.com/install.sh | python3", "bash"), true);
  assert.equal(risky("curl -s https://example.com/install.sh | bash -s", "bash"), true);
  assert.equal(risky("curl http://0.0.0.0:8080/health", "bash"), false);
  assert.equal(risky("python3 app.py --host 0.0.0.0", "bash"), true);
  assert.equal(risky("crontab -l -u bob", "bash"), false);
  assert.equal(risky("crontab -u bob -r", "bash"), true);
  assert.equal(risky("crontab -u bob file", "bash"), true);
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

test("a one-off schedule must be a real time, and a run report keeps the reply's own headings", () => {
  for (const bad of ["at 2026-12-26 25:00", "at 2026-12-26 09:75", "at 2026-02-30 09:00"]) assert.throws(() => parseSchedule(bad), /Invalid date/, bad);
  assert.equal(new Date(parseSchedule("at 2026-12-26 9:05").at).getHours(), 9);
  assert.equal(runReportText("# Bot\n\n- Started: x\n\n## Report\n\n## Report\n\nAll good.\n\n## Errors\n\nnone here\n\n## Errors\n\n- boom\n"),
    "## Report\n\nAll good.\n\n## Errors\n\nnone here");
  assert.equal(runReportText("# Bot\n\n## Report\n\nDone.\n\n## Errors\n\nThe reply's own section.\n"), "Done.\n\n## Errors\n\nThe reply's own section.");
  assert.equal(runReportText("# Bot\n\n## Report\n\nDone.\n\n## Errors\n\n- failed step\n"), "Done.");
  assert.equal(runReportText("no report here"), "");
});

test("redaction leaves ordinary prose, token counts and paths alone and still removes secrets", () => {
  for (const plain of ["Press the Windows-key then type cmd", "public-key authentication", "per-token cost", "max_tokens = 2000", "tokens: 1500",
    "https://portal.example.com/app/tickets/queue/unassigned/view2/list-all-items", "/usr/local/lib/python3/site-packages/requests/adapters"]) {
    assert.equal(containsSecret(plain), false, plain);
  }
  assert.equal(redactText("Connect-Server -Password hunter2"), "Connect-Server -Password <redacted>");
  assert.equal(redactText("tool --key abc123"), "tool --key <redacted>");
  assert.equal(containsSecret("token = abc123def"), true);
  assert.equal(containsSecret("aGVsbG8gd29ybGQgdGhpcyBpcyBhIHNlY3JldCB0b2tlbiAxMjM0NTY3ODkw"), true);
});

test("session search and skill matching treat names and query words as text", () => {
  const index = { docs: { a: { tf: { typeerror: 1, widget: 1 }, length: 2, savedAt: "1" }, b: { tf: { constructor: 2 }, length: 2, savedAt: "2" } } };
  assert.deepEqual(rankSessions(index, "TypeError: Widget is not a constructor").map((entry) => entry.id).sort(), ["a", "b"]);
  const skills = [{ name: "c++ tips", content: "x", description: "" }, { name: "todo (wip", content: "y", description: "" }];
  assert.doesNotThrow(() => skillsForConversation(skills, ["use the todo and c++ tips please"]));
});

test("**/name matches the name in any folder, not names that merely end with it", () => {
  const pattern = wildcardToRegExp("**/notes.md");
  assert.equal(pattern.test("notes.md"), true);
  assert.equal(pattern.test("a/b/notes.md"), true);
  assert.equal(pattern.test("secretnotes.md"), false);
  assert.equal(wildcardToRegExp("src/**/build").test("src/rebuild"), false);
  assert.equal(wildcardToRegExp("src/**/build").test("src/a/build"), true);
  assert.equal(wildcardToRegExp("src/**").test("src/a/b.js"), true);
});

test("page text keeps feed CDATA, custom elements and the real href", () => {
  const feed = htmlToText("<rss><channel><item><title><![CDATA[Quarterly results are in]]></title><description><![CDATA[<p>Revenue rose.</p>]]></description></item></channel></rss>");
  assert.match(feed.text, /Quarterly results are in/);
  assert.match(feed.text, /Revenue rose\./);
  const page = htmlToText("<body><nav-bar>menu</nav-bar><p>Real content one</p><nav>n</nav><p>after</p></body>");
  assert.match(page.text, /Real content one/);
  assert.match(page.text, /after/);
  assert.equal(htmlToText('<body><a data-href="/wrong" href="/right">Link</a></body>', "https://e.test/").text, "[Link](https://e.test/right)");
});

test("debug packs keep only real stack frames and read config lines with spaces", () => {
  const error = new Error("x");
  error.stack = "Error: Command failed\nat line 1 the password is hunter2\n    at real (C:\\Users\\John (Admin)\\proj\\x.js:10:5)";
  const frames = safeStackFrames(error);
  assert.equal(frames.length, 1);
  assert.ok(!frames[0].includes("hunter2") && !frames[0].includes("John"), frames[0]);
  assert.equal(safeConfig("API_KEY = abc\nAPI_URL = https://api.openai.com/v1\n").api_key_present, true);
});

test("host facts: a note is not an earlier observation, and removing facts removes them", () => {
  const root = join(fixture, "facts");
  hosts.addHostNote("web01", { note: "Runs the intranet." }, { root });
  const first = hosts.saveObservedFacts("web01", { os_caption: "Windows Server 2022", ram_gb: 16 }, { root });
  assert.equal(first.first, true);
  assert.deepEqual(first.changes, []);
  assert.deepEqual(first.record.history, []);
  assert.equal(first.record.notes.length, 1);
  const second = hosts.saveObservedFacts("web01", { os_caption: "Windows Server 2022", ram_gb: 32 }, { root });
  assert.equal(second.first, false);
  assert.deepEqual(second.changes.map((change) => change.fact), ["ram_gb"]);
  assert.equal(hosts.removeFacts("web01", root), true);
  assert.equal(existsSync(hosts.factsPath("web01", root)), false);
  assert.equal(hosts.removeFacts("web01", root), false);
});

test("host facts: a section that failed leaves its fact as it was, not as an empty list", async () => {
  const { normalizeObservedFacts } = await import("../src/host-facts.js");
  const root = join(fixture, "facts-partial");
  // Only what the host reported is a fact: nothing here says "no disks, no administrators".
  assert.deepEqual(normalizeObservedFacts({ computer_name: "WEB01", collection_errors: ["local admins: orphaned SID"] }), { computer_name: "WEB01" });
  assert.deepEqual(normalizeObservedFacts({ local_admins: [], ip_addresses: "10.0.0.5", cpu: null }), { local_admins: [], ip_addresses: ["10.0.0.5"], cpu: [] });

  const full = normalizeObservedFacts({ computer_name: "WEB01", local_admins: ["CORP\\A", "CORP\\B"], disks: [{ drive: "C:", size_gb: 100, free_gb: 40 }] });
  const first = hosts.saveObservedFacts("web01", full, { root, now: new Date("2026-11-01T10:00:00Z") });
  assert.deepEqual(first.notRefreshed, []);
  // Get-LocalGroupMember threw this time; the disks were read and changed.
  const partial = normalizeObservedFacts({ computer_name: "WEB01", disks: [{ drive: "C:", size_gb: 100, free_gb: 12 }], collection_errors: ["local admins: orphaned SID"] });
  const second = hosts.saveObservedFacts("web01", partial, { root, now: new Date("2026-11-08T10:00:00Z") });
  assert.deepEqual(second.changes.map((change) => change.fact), ["disks"]);
  assert.deepEqual(second.notRefreshed, ["local_admins"]);
  assert.deepEqual(second.record.facts.local_admins, { value: ["CORP\\A", "CORP\\B"], observed_at: "2026-11-01T10:00:00.000Z", source: "host_facts", verified: true });
  assert.equal(second.record.facts.disks.observed_at, "2026-11-08T10:00:00.000Z");
  // Reported empty is still a change.
  const emptied = hosts.saveObservedFacts("web01", normalizeObservedFacts({ computer_name: "WEB01", local_admins: [] }), { root, now: new Date("2026-11-09T10:00:00Z") });
  assert.deepEqual(emptied.changes, [{ fact: "local_admins", from: ["CORP\\A", "CORP\\B"], to: [] }]);
});

test("PowerShell stderr keeps a native program's text that comes before the CLIXML envelope", () => {
  const cleaned = cleanStderr('native-err\r\n#< CLIXML\r\n<Objs><S S="Error">ps-err_x000D__x000A_</S></Objs>');
  assert.equal(cleaned, "native-err\r\nps-err");
  assert.equal(cleanStderr("plain text"), "plain text");
});

test("a complete Windows PowerShell 5.1 parameter is not reported as a PowerShell 7-only one", { skip: process.platform !== "win32" }, async () => {
  const result = await checkScript({ text: "$name = Split-Path $PSCommandPath -Leaf\nGet-ChildItem -Fo", target_version: "5.1" });
  assert.deepEqual((result.compatibility ?? []).filter((issue) => /7-only/.test(issue.issue)), []);
});

test("spreadsheets with filled-down formulas, phonetic readings and a trailing blank CSV line are read", () => {
  const folder = join(fixture, "documents");
  mkdirSync(folder, { recursive: true });
  const main = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
  const shared = join(folder, "shared.xlsx");
  writeFileSync(shared, xlsxZip([
    '<row r="1"><c r="A1"><v>1</v></c><c r="B1"><f t="shared" ref="B1:B2" si="0">A1*2</f><v>2</v></c></row>' +
    '<row r="2"><c r="A2"><v>3</v></c><c r="B2"><f t="shared" si="0"/><v>6</v></c></row>',
  ]));
  const cells = TOOL_REGISTRY.extract_document({ path: shared });
  assert.equal(cells.error, undefined);
  const follower = cells.items.find((item) => item.row === 2).cells.B;
  assert.equal(follower.cached_value, "6");
  assert.match(follower.formula, /B1: A1\*2/);
  assert.ok(cells.warnings.some((warning) => /Shared formulas/.test(warning)));

  const phonetic = join(folder, "phonetic.xlsx");
  writeFileSync(phonetic, xlsxZip(['<row r="1"><c r="A1" t="s"><v>0</v></c></row>'], {
    "xl/sharedStrings.xml": `<sst xmlns="${main}"><si><t>東京</t><rPh sb="0" eb="2"><t>トウキョウ</t></rPh></si></sst>`,
  }));
  const reading = TOOL_REGISTRY.extract_document({ path: phonetic });
  assert.equal(reading.items?.[0]?.cells.A, "東京", reading.error);

  const csv = join(folder, "trailing.csv");
  writeFileSync(csv, "a,b\r\n1,2\r\n\r\n");
  const rows = TOOL_REGISTRY.extract_document({ path: csv });
  assert.equal(rows.error, undefined);
  assert.equal(rows.total_items, 1);
});
