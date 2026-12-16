// Remote hosts: inventory, DPAPI credentials and the secure prompt,
// run_remote (fake transports and a real PowerShell session with stand-in
// remoting cmdlets), the read-only/production/fan-out/unattended policies,
// ssh argument construction, host facts and the ENVIRONMENT context block.
// Real remoting against localhost runs only when Test-WSMan localhost works;
// this suite never enables or configures WinRM.
import test, { after, mock } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { removeTree } from "./helpers/fixture-home.js";

const windows = process.platform === "win32";
const root = mkdtempSync(join(tmpdir(), "edith-remote-hosts-"));
// Folders of the host facts tests that name them under fixture, apart from
// the other tests' facts folders.
const fixture = join(root, "facts-records");
mkdirSync(fixture, { recursive: true });
const home = join(root, "home");
mkdirSync(home, { recursive: true });
const realEnv = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
process.env.HOME = home; process.env.USERPROFILE = home;
const { CONFIG_DIR } = await import("../src/constants.js");
const hosts = await import("../src/hosts.js");
const credentials = await import("../src/credentials.js");
const remote = await import("../src/remote.js");
const { checkRemoteCall, desktopTarget, remoteSession } = await import("../src/remote-approval.js");
const facts = await import("../src/host-facts.js");
const feature = (await import("../src/features/remote-hosts.js")).default;
const features = await import("../src/features/index.js");
const { decideApproval, parseRules } = await import("../src/approvals.js");
const { formatToolApproval } = await import("../src/ui-helpers.js");
const { createDesktopUI } = await import("../src/desktop/ui.js");
const { approvalView } = await import("../src/desktop/renderer/chat-store.js");
const { buildRuntimeContext } = await import("../src/protocol.js");
const { PowerShellSession } = await import("../src/ps-session.js");
const { psQuote } = await import("../src/powershell-quote.js");
const { writeOutputFile } = await import("../src/output-files.js");
const { parsePowerShell, disposeScriptCheck } = await import("../src/script-check.js");
const events = await import("../src/windows-events.js");
const health = await import("../src/health.js");
// The PowerShell Wingman itself starts (PowerShell 7 when installed).
const { powerShellPath } = await import("../src/windows-system.js");
const { remotePowerShellBody } = await import("../src/powershell-json.js");
for (const [key, value] of Object.entries(realEnv)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }

const sessions = [];
after(async () => {
  await Promise.allSettled(sessions.map((session) => session.dispose()));
  disposeScriptCheck();
  removeTree(root);
});

const winHost = (name, extra = {}) => hosts.normalizeHost({ name, address: `${name}.corp.example`, ...extra });
const sshHost = (name, extra = {}) => hosts.normalizeHost({ name, address: `${name}.corp.example`, transport: "ssh", ...extra });
// A parser stand-in for platforms without PowerShell: always "unavailable".
const parse = windows ? parsePowerShell : async () => ({ available: false });

// ---------------------------------------------------------------------------
// Inventory

test("inventory paths live in the temp home", () => {
  assert.ok(CONFIG_DIR.startsWith(home));
  assert.ok(hosts.HOSTS_PATH.startsWith(home));
  assert.ok(credentials.CREDENTIALS_DIR.startsWith(home));
});

test("inventory add/update/remove with validation", () => {
  const path = join(root, "inventory-crud.json");
  const web = hosts.addHost({ name: "Web01", address: "web01.corp.example", tags: ["IIS", "prod"], production: true }, path);
  assert.deepEqual(web, { name: "web01", address: "web01.corp.example", transport: "winrm", os: "windows", use_ssl: false, auth: "default",
    tags: ["iis", "prod"], read_only: false, production: true, notes: "" });
  assert.throws(() => hosts.addHost({ name: "web01", address: "10.0.0.5" }, path), /already exists/);
  const lin = hosts.addHost({ name: "lin01", address: "10.0.0.7", transport: "ssh", user: "ops", port: 2222 }, path);
  assert.equal(lin.os, "linux");
  assert.equal(lin.auth, "key");
  const dc = hosts.addHost({ name: "dc01", address: "dc01.corp.example", auth: "credential", read_only: true }, path);
  assert.equal(dc.credential_ref, "host-dc01");

  for (const [input, pattern] of [
    [{ name: "bad", address: "-oProxyCommand=calc" }, /address/],
    [{ name: "bad", address: "a b" }, /address/],
    [{ name: "bad", address: "root@web" }, /address/],
    [{ name: "bad", address: "http://web" }, /address/],
    [{ name: "bad name", address: "web" }, /name/],
    [{ name: "localhost", address: "web" }, /reserved/],
    [{ name: "x", address: "web", transport: "ssh", auth: "credential" }, /key authentication/],
    [{ name: "x", address: "web", transport: "winrm", os: "linux" }, /WinRM hosts must be Windows/],
    [{ name: "x", address: "web", port: 70000 }, /port/],
    [{ name: "x", address: "web", tags: ["has space"] }, /tags/],
    [{ name: "x", address: "web", user: "ops" }, /SSH hosts only/],
    [{ name: "x", address: "web", password: "nope" }, /Unknown host field/],
    [{ name: "x", address: "web", transport: "ssh", user: "ops;rm" }, /user/],
  ]) assert.throws(() => hosts.normalizeHost(input), pattern, JSON.stringify(input));

  const updated = hosts.updateHost("web01", { tags: ["iis"], read_only: true }, path);
  assert.deepEqual(updated.tags, ["iis"]);
  assert.equal(updated.read_only, true);
  assert.equal(updated.production, true);
  assert.throws(() => hosts.updateHost("web01", { name: "web02" }, path), /renamed/);
  assert.throws(() => hosts.updateHost("nope", { tags: [] }, path), /No host named/);
  const switched = hosts.updateHost("dc01", { transport: "ssh" }, path);
  assert.equal(switched.auth, "key");
  assert.equal(switched.credential_ref, undefined);
  assert.equal(hosts.removeHost("lin01", path).name, "lin01");
  assert.deepEqual(hosts.readHosts(path).map((host) => host.name), ["web01", "dc01"]);
  assert.throws(() => hosts.removeHost("lin01", path), /No host named/);
});

test("open_remote_desktop asks through the foreground chat and reports only sign-in", async t => {
  hosts.addHost(winHost("rdplab", { port: 5986, production: true, read_only: true, notes: "private" }));
  t.after(() => hosts.removeHost("rdplab"));
  const open = feature.handlers.open_remote_desktop;
  const signal = new AbortController().signal;
  const calls = [];
  const context = { chatId: "chat-aaaaaaaaaaaa", signal,
    prompt: async (show, options) => { assert.equal(options.signal, signal); return show(); },
    ui: { requestRemoteDesktop: (...args) => { calls.push(args); return "signed-in"; } } };
  const args = { name: "rdplab" };
  for (const extra of [{ headless: () => true }, { subagent: true }, { chatId: null }, { ui: {} }, { signal: AbortSignal.abort() }]) {
    assert.equal((await open(args, { ...context, ...extra })).not_executed, true);
  }
  assert.equal((await open({ ...args, port: 0 }, context)).not_executed, true);
  assert.equal((await open({ name: "unknown" }, context)).not_executed, true);
  assert.equal(calls.length, 0);
  const result = await open(args, context);
  assert.equal(result.signed_in, true);
  assert.equal(result.control, "user");
  assert.deepEqual(calls, [[context.chatId, "rdplab.corp.example", 3389, signal]]);
  assert.doesNotMatch(JSON.stringify(result), /private|corp\.example/);
  const { target, ...view } = feature.actions.remoteDesktopHosts().find(item => item.name === "rdplab");
  assert.match(target, /^Remote Desktop target: rdplab @ rdplab\.corp\.example · WinRM 5986 · current Windows identity · [0-9a-f]{20}$/);
  assert.deepEqual(view, { name: "rdplab", address: "rdplab.corp.example", transport: "winrm", production: true, read_only: true,
    connection: "WinRM 5986 · current Windows identity" });
  assert.ok((await open(args, { ...context, ui: { requestRemoteDesktop: () => "cancelled" } })).error);
});

test("tag expansion resolves names and tags without duplicates", () => {
  const list = [winHost("web01", { tags: ["iis", "prod"] }), winHost("web02", { tags: ["iis"] }), winHost("dc01", { tags: ["dc", "prod"] }), sshHost("lin01", { tags: ["linux"] })];
  assert.deepEqual(hosts.resolveTargets(["tag:iis", "web01", "tag:prod"], list).map((host) => host.name), ["web01", "web02", "dc01"]);
  assert.deepEqual(hosts.resolveTargets("TAG:linux", list).map((host) => host.name), ["lin01"]);
  assert.throws(() => hosts.resolveTargets(["web09", "tag:nothing"], list), /unknown host web09; no host has tag:nothing/);
  assert.throws(() => hosts.resolveTargets([], list), /hosts must list/);
});

test("a remote command stays bound to the approved endpoints, accounts, flags and tag membership", async () => {
  const inventory = [winHost("desk", { tags: ["floor"] }), winHost("office")];
  const args = { hosts: ["tag:floor"], command: "Get-Date" };
  const assess = async () => ({ findings: [] });
  const check = (hosts, executing = true) => checkRemoteCall(args, args.hosts, assess, { hosts }, { executing });
  assert.deepEqual(await check(inventory, false), { findings: [] });
  for (const fields of [{ address: "new.example.invalid" }, { port: 5986 }, { use_ssl: true }, { auth: "credential" },
    { read_only: true }, { production: true }, { endpoint: "PowerShell.7" }, { transport: "ssh", os: "windows" }]) {
    const updated = [winHost("desk", { tags: ["floor"], ...fields }), inventory[1]];
    assert.equal((await check(updated)).blocked.not_executed, true, JSON.stringify(fields));
  }
  assert.equal((await check([inventory[0], winHost("office", { tags: ["floor"] })])).blocked.not_executed, true);
  const unrelated = [winHost("desk", { notes: "updated", tags: ["floor"] }), winHost("office", { port: 5555 })];
  assert.deepEqual((await check(unrelated)).hosts, unrelated);
  const changedDuringParse = async () => { inventory[0].port = 5555; return {}; };
  const result = await checkRemoteCall(args, args.hosts, changedDuringParse, { hosts: inventory }, { executing: true });
  assert.equal(result.blocked.not_executed, true);
});

test("desktop draft restrictions survive recovery, reject changed settings and end on a new task", async () => {
  const host = winHost("desk", { auth: "credential", credential_ref: "desk-account", notes: "private" });
  const line = desktopTarget(host);
  assert.doesNotMatch(line, /desk-account|private/);
  const state = {};
  const taskId = "task-1";
  remoteSession.userMessage(state, { taskId, userText: `unfinished draft\r\n\r\n${line}\nCheck the time` });
  const saved = structuredClone(remoteSession.save(state));
  assert.throws(() => remoteSession.validate(saved, { taskId: "task-2" }));
  remoteSession.restore(state, remoteSession.validate(saved, { taskId }), { taskId });
  const assess = (hosts) => feature.assess.run_remote({ hosts: hosts.map(h => h.name), command: "Get-Date" },
    { hosts, featureStates: { "remote-hosts": state }, parse: async () => ({ available: false }) });
  assert.match((await assess([host])).policy.reasons[0], /separate command/);
  for (const list of [[{ ...host, credential_ref: "other" }], [{ ...host, production: true }], [host, winHost("other")]]) {
    assert.equal((await assess(list)).blocked.not_executed, true);
  }
  assert.equal(feature.dispatch.prepare({ name: "host_update" }, { state }).refuse.not_executed, true);
  remoteSession.userMessage(state, { taskId, userText: `${line}\n${line}` });
  assert.equal((await assess([host])).blocked.not_executed, true);
  remoteSession.restore(state, null, { taskId: "task-2" });
  assert.equal(remoteSession.save(state), null);
  assert.equal((await assess([winHost("other")])).policy, null);
});

test("host tools: add, list, update and remove through the feature handlers", () => {
  const added = feature.handlers.host_add({ name: "app01", address: "app01.corp.example", auth: "credential", tags: ["app"] });
  assert.equal(added.action, "host_added");
  assert.match(added.next, /host_credential_set/);
  assert.equal(added.host.credential_stored, false);
  feature.handlers.host_add({ name: "app02", address: "10.1.1.2", tags: ["app"] });
  const listed = feature.handlers.host_list({ tag: "app" });
  assert.deepEqual(listed.hosts.map((host) => host.name), ["app01", "app02"]);
  assert.equal(feature.handlers.host_update({ name: "app02", production: true, clear: ["notes"] }).host.production, true);
  assert.match(feature.handlers.host_add({ name: "x", address: "bad address" }).error, /address/);
  assert.equal(feature.handlers.host_remove({ name: "app02" }).action, "host_removed");
  assert.ok(!JSON.stringify(hosts.readHosts()).includes("password"));
});

test("an entry of hosts.json that fails validation is kept by every write, listed as skipped and still protects its machine (#652)", () => {
  const stored = [
    { name: "dc01", address: "dc01.corp.example", read_only: true, production: true, port: "5986" },
    { name: "web01", address: "web01.corp.example", comment: "from a newer build" },
    { name: "db01", address: "db01.corp.example" },
  ];
  const path = join(root, "inventory-unreadable.json");
  writeFileSync(path, JSON.stringify({ hosts: stored }));
  const onDisk = () => JSON.parse(readFileSync(path, "utf8")).hosts;
  assert.deepEqual(hosts.readHosts(path).map((host) => host.name), ["db01"]);
  assert.deepEqual(hosts.readInventory(path).skipped, [
    { name: "dc01", reason: "port must be an integer 1-65535.", address: "dc01.corp.example", read_only: true, production: true },
    { name: "web01", reason: "Unknown host field(s): comment.", address: "web01.corp.example", read_only: false, production: false },
  ]);

  // Each write replaces only the entry it touches.
  hosts.addHost({ name: "new01", address: "new01.corp.example" }, path);
  hosts.updateHost("db01", { tags: ["sql"] }, path);
  assert.deepEqual(onDisk().map((host) => host.name), ["dc01", "web01", "db01", "new01"]);
  hosts.removeHost("new01", path);
  assert.deepEqual(onDisk().slice(0, 2), stored.slice(0, 2), "the unreadable entries are stored as they were");
  assert.deepEqual(onDisk()[2].tags, ["sql"]);
  assert.equal(onDisk().length, 3);

  // Its name cannot be taken, changed or removed until the entry is corrected.
  const unreadable = /dc01 is in hosts\.json but its entry cannot be read \(port must be an integer 1-65535\.\) It is kept as it is/;
  assert.throws(() => hosts.addHost({ name: "DC01", address: "10.0.0.9" }, path), unreadable);
  assert.throws(() => hosts.updateHost("dc01", { read_only: false }, path), unreadable);
  assert.throws(() => hosts.removeHost("dc01", path), unreadable);
  assert.deepEqual(onDisk().slice(0, 2), stored.slice(0, 2));

  // The tools: host_list names what was skipped, and a new name for the
  // skipped machine still asks because its protection still counts.
  const live = existsSync(hosts.HOSTS_PATH) ? readFileSync(hosts.HOSTS_PATH, "utf8") : null;
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeFileSync(hosts.HOSTS_PATH, JSON.stringify({ hosts: stored }));
  try {
    const listed = feature.handlers.host_list({ tag: "nothing" });
    assert.deepEqual(listed.hosts, []);
    assert.deepEqual(listed.skipped, [{ name: "dc01", reason: "port must be an integer 1-65535." }, { name: "web01", reason: "Unknown host field(s): comment." }]);
    assert.match(listed.note, /^2 entries in hosts\.json could not be read/);
    assert.deepEqual(feature.handlers.host_list().hosts.map((host) => host.name), ["db01"]);
    assert.deepEqual(feature.assess.host_add({ name: "dc01b", address: "DC01.corp.example" }, { credentialStored: () => false }).policy.reasons,
      ["dc01b has the address of dc01 without its read-only and production protection"]);
    assert.match(feature.handlers.host_add({ name: "dc01", address: "10.0.0.9", read_only: true, production: true }).error, unreadable);
    assert.deepEqual(JSON.parse(readFileSync(hosts.HOSTS_PATH, "utf8")).hosts, stored);
  } finally {
    if (live === null) rmSync(hosts.HOSTS_PATH, { force: true }); else writeFileSync(hosts.HOSTS_PATH, live);
  }
  // A readable inventory reports nothing skipped.
  assert.equal("skipped" in feature.handlers.host_list(), false);
});

// ---------------------------------------------------------------------------
// Credentials

const SECRET = "Dummy-Pa55word!";
const USER = "CORP\\svc-edith";

test("DPAPI credential store/load round trip; the file is not plaintext and only the ref reaches results", { skip: !windows, timeout: 120_000 }, async () => {
  feature.handlers.host_add({ name: "sql01", address: "sql01.corp.example", auth: "credential", credential_ref: "sql-admin" });
  const prompts = [];
  const ui = { requestCredential: async (request) => { prompts.push(request); return { username: USER, password: SECRET }; } };
  const result = await feature.handlers.host_credential_set({ name: "sql01" }, { ui, headless: () => false });
  assert.equal(result.action, "credential_stored", JSON.stringify(result));
  assert.equal(result.credential_ref, "sql-admin");
  const resultText = JSON.stringify(result);
  assert.ok(!resultText.includes(SECRET) && !resultText.includes("svc-edith"), "the tool result names the ref only");
  assert.deepEqual(prompts.map((prompt) => prompt.host), ["sql01"]);

  const path = credentials.credentialPath("sql-admin");
  assert.ok(path.startsWith(home));
  const bytes = readFileSync(path);
  for (const encoding of ["utf8", "utf16le"]) assert.ok(!bytes.toString(encoding).includes(SECRET), `password is not stored as ${encoding} text`);
  // Export-Clixml writes UTF-16 in Windows PowerShell 5.1 and UTF-8 in PowerShell 7.
  const clixml = bytes[0] === 0xff && bytes[1] === 0xfe ? bytes.toString("utf16le") : bytes.toString("utf8");
  assert.match(clixml, /System\.Management\.Automation\.PSCredential/);
  assert.ok(!JSON.stringify(hosts.readHosts()).includes(SECRET));
  assert.equal(hosts.getHost("sql01").auth, "credential");
  assert.equal(feature.handlers.host_list({}).hosts.find((host) => host.name === "sql01").credential_stored, true);

  // Loading by path (as remote scripts do) gives back the same credential;
  // the check prints only booleans. The expected value travels by stdin.
  const script = `$c = Import-Clixml -LiteralPath ${psQuote(credentials.credentialPath("sql-admin"))}
$expected = [Console]::In.ReadToEnd()
$acl = Get-Acl -LiteralPath '${path.replace(/'/g, "''")}'
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$rules = @($acl.Access)
Write-Output ([string]($c.GetNetworkCredential().Password -ceq $expected) + ' ' + [string]($c.UserName -eq '${USER.replace(/'/g, "''")}') + ' ' + [string]$acl.AreAccessRulesProtected + ' ' + $rules.Count + ' ' + [string]($rules[0].IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value -eq $sid))`;
  const verify = spawnSync(powerShellPath(), ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { input: SECRET, encoding: "utf8" });
  assert.equal(verify.stdout.trim(), "True True True 1 True", verify.stderr);

  // Validation never echoes the value and rejects malformed answers.
  for (const bad of [null, "x", { username: "a" }, { username: "a", password: "b", extra: 1 }, { username: "", password: "p" }, { username: "a\nb", password: "p" }, { username: "a", password: "" }, { username: "a", password: "x".repeat(2000) }]) {
    assert.throws(() => credentials.validateCredentialAnswer(bad), (error) => !String(error.message).includes("x".repeat(50)));
  }
  assert.equal(credentials.removeCredential("sql-admin"), true);
  assert.equal(existsSync(path), false);
});

test("host_credential_set refuses SSH hosts, unattended runs and cancelled prompts", async () => {
  feature.handlers.host_add({ name: "ssh01", address: "ssh01.corp.example", transport: "ssh" });
  feature.handlers.host_add({ name: "win05", address: "win05.corp.example" });
  assert.match((await feature.handlers.host_credential_set({ name: "ssh01" }, {})).error, /never stores SSH passwords/);
  const headless = await feature.handlers.host_credential_set({ name: "win05" }, { ui: { requestCredential: async () => ({ username: "u", password: "p" }) }, headless: () => true });
  assert.match(headless.error, /unattended/);
  const cancelled = await feature.handlers.host_credential_set({ name: "win05" }, { ui: { requestCredential: async () => null }, headless: () => false });
  assert.match(cancelled.error, /cancelled/);
  assert.equal(hosts.getHost("win05").auth, "default");
});

test("host_credential_set shows its prompt through the chat's prompt queue (deadline held)", { skip: !windows }, async () => {
  feature.handlers.host_add({ name: "win06", address: "win06.corp.example" });
  const queued = [];
  const order = [];
  // The agent's promptSerially: holds the deadline and runs one prompt at a time.
  const prompt = async (show, options) => { queued.push(options); order.push("hold"); try { return await show(); } finally { order.push("release"); } };
  const ui = { requestCredential: async () => { order.push("shown"); return null; } };
  const bound = features.bindFeatureHandlers({}, "agent-1", { ui, headless: () => false, prompt });
  const signal = new AbortController().signal;
  const cancelled = await bound.host_credential_set({ name: "win06" }, { signal });
  assert.match(cancelled.error, /cancelled/);
  assert.deepEqual(order, ["hold", "shown", "release"]);
  assert.equal(queued[0].signal, signal);
});

test("credential prompt: the renderer gets no secret back and only answerCredential answers it", async () => {
  const sent = [];
  const ui = createDesktopUI((event) => sent.push(structuredClone(event)));
  const pending = ui.requestCredential({ host: "sql01", address: "sql01.corp.example" });
  const prompt = sent.find((event) => event.type === "prompt");
  assert.equal(prompt.kind, "credential");
  assert.equal(prompt.host, "sql01");
  assert.ok(!("password" in prompt) && !("initial" in prompt));
  assert.equal(ui.answer(prompt.id, "approve"), false, "a plain answer cannot satisfy a credential prompt");
  for (const bad of ["text", { username: "u" }, { username: "u", password: 5 }, { username: "u", password: "p", extra: true }, { username: "u".repeat(300), password: "p" }]) {
    assert.equal(ui.answerCredential(prompt.id, bad), false);
  }
  assert.equal(ui.answerCredential(prompt.id + 99, { username: "u", password: SECRET }), false);
  assert.equal(ui.answerCredential(prompt.id, { username: "CORP\\u", password: SECRET }), true);
  assert.deepEqual(await pending, { username: "CORP\\u", password: SECRET });
  assert.ok(!JSON.stringify(sent).includes(SECRET), "no event carries the password");
  assert.ok(sent.some((event) => event.type === "dismiss-prompt" && event.id === prompt.id));

  // A confirm prompt cannot be answered through the credential channel; a
  // cancelled credential prompt resolves null.
  const confirm = ui.confirmTool({ name: "run_remote", args: { hosts: ["web01"], command: "Get-Date" } });
  const confirmEvent = sent.filter((event) => event.type === "prompt").at(-1);
  assert.equal(ui.answerCredential(confirmEvent.id, { username: "u", password: "p" }), false);
  ui.answer(confirmEvent.id, null);
  assert.equal(await confirm, false);
  const cancelled = ui.requestCredential({ host: "x" });
  ui.cancelModal();
  assert.equal(await cancelled, null);

  // The bridge's table, main handler and chat manager all expose the narrow channel.
  const { methodForChannel } = await import("../src/desktop/ipc/index.js");
  const declared = methodForChannel("chats:answer-credential");
  assert.equal(declared.path, "chats.answerCredential");
  assert.deepEqual(declared.params.map((param) => param.name), ["chatId", "requestId", "value"]);
  assert.deepEqual(declared.params[2].check, ["credential"], "only { username, password } or null leaves the window");
  const main = readFileSync(new URL("../src/desktop/main.js", import.meta.url), "utf8");
  assert.match(main, /handle\('chats:answer-credential'/);
});

// ---------------------------------------------------------------------------
// run_remote with fake transports

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("run_remote builds a per-host table and saves every host's full output", async () => {
  const list = [winHost("web01"), winHost("web02"), sshHost("lin01")];
  const requests = [];
  const winrm = async (request) => {
    requests.push(request);
    return [
      { host: "web01", output: `${"A".repeat(5_000)}MIDDLE${"Z".repeat(5_000)}`, exit_code: 0, had_errors: false, duration_ms: 12, session: "created" },
      { host: "web02", output: "", exit_code: 1, had_errors: true, error: "Access is denied.", duration_ms: 8, session: "reused" },
    ];
  };
  const ssh = async (host, command) => ({ host: host.name, output: `${host.name}: ${command}\n`, exit_code: 0, duration_ms: 5 });
  const writeOutput = (entry) => writeOutputFile({ ...entry, root: join(root, "outputs") });
  const result = await remote.runRemote({ hosts: ["web01", "lin01", "web02"], command: "hostname", parallel: 4, timeout_ms: 5_000 },
    { winrm, ssh, hosts: list, writeOutput });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].parallel, 4);
  assert.equal(requests[0].timeoutMs, 5_000);
  assert.deepEqual(requests[0].hosts.map((host) => host.name), ["web01", "web02"]);
  assert.deepEqual(result.results.map((row) => [row.host, row.ok]), [["web01", true], ["lin01", true], ["web02", false]]);
  const web01 = result.results[0];
  assert.equal(web01.session, "created");
  assert.ok(web01.output_tail && web01.output_omitted_chars > 0 && !web01.output_head.includes("MIDDLE"));
  assert.equal(result.results[2].error, "Access is denied.");
  assert.equal(result.results[2].had_errors, true);
  assert.match(result.error, /1 of 3 hosts failed.*Do not repeat successful/);
  assert.deepEqual({ ...result.summary, duration_ms: 0 }, { hosts: 3, ok: 2, failed: 1, timed_out: 0, duration_ms: 0 });
  const full = readFileSync(result.full_output_path, "utf8");
  assert.ok(full.includes("MIDDLE") && full.includes("lin01: hostname") && full.includes("error: Access is denied."));
  assert.ok(!full.split("\n").slice(0, 3).join("\n").includes("hostname"), "the header never repeats the command");
});

test("run_remote limits parallel hosts and times out each host separately", async () => {
  const list = Array.from({ length: 7 }, (_, index) => sshHost(`lin${index}`));
  let running = 0;
  let peak = 0;
  const ssh = async (host, command, { signal }) => {
    running++; peak = Math.max(peak, running);
    try {
      if (host.name === "lin3") {
        await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
        return { host: host.name, cancelled: true, error: "stopped" };
      }
      await delay(40);
      return { host: host.name, output: "ok", exit_code: 0, duration_ms: 40 };
    } finally { running--; }
  };
  const started = Date.now();
  const result = await remote.runRemote({ hosts: list.map((host) => host.name), command: "uptime", parallel: 3, timeout_ms: 200 }, { ssh, hosts: list });
  assert.equal(peak, 3);
  assert.equal(result.summary.ok, 6);
  const slow = result.results.find((row) => row.host === "lin3");
  assert.equal(slow.timed_out, true);
  assert.equal(slow.outcome_unknown, true);
  assert.equal(result.outcome_unknown, true);
  assert.equal(slow.ok, false);
  assert.ok(Date.now() - started < 5_000);
});

test("Stop prevents queued SSH operations and preserves uncertainty only for started work", async () => {
  const controller = new AbortController();
  const called = [];
  const list = [sshHost("queued1"), sshHost("queued2"), sshHost("queued3")];
  const ssh = async host => {
    called.push(host.name);
    controller.abort();
    return { host: host.name, cancelled: true, error: "stopped" };
  };
  const result = await remote.runRemote({ hosts: list.map(host => host.name), parallel: 1, command: "date" },
    { hosts: list, ssh, signal: controller.signal });
  assert.deepEqual(called, ["queued1"]);
  assert.equal(result.results[0].outcome_unknown, true);
  for (const row of result.results.slice(1)) {
    assert.equal(row.not_executed, true);
    assert.equal(row.outcome_unknown, undefined);
  }
});

test("a missing transport result cannot be mistaken for a definite failure", async () => {
  const list = [winHost("missing")];
  for (const winrm of [async () => [], async () => { throw new Error("lost reply"); }]) {
    const result = await remote.runRemote({ hosts: ["missing"], command: "Get-Date" }, { hosts: list, winrm });
    assert.equal(result.outcome_unknown, true);
    assert.equal(result.results[0].outcome_unknown, true);
    assert.match(result.error, /unknown/);
  }
});

test("uncertain WinRM results reach the tool receipt, including partial results", async () => {
  const list = [winHost("lab01"), winHost("lab02")];
  const winrm = async ({ hosts }) => hosts.map(({ name }) => name === "lab01"
    ? { host: name, started: true, outcome_unknown: true, error: "Cannot read the result." }
    : { host: name, output: "done", exit_code: 0 });
  const run = hosts => remote.runRemote({ hosts, command: "'done'" }, { winrm, hosts: list });
  const all = await run(["lab01"]);
  assert.equal(all.outcome_unknown, true);
  assert.match(all.error, /unknown.*before retrying/);
  const mixed = await run(["lab01", "lab02"]);
  assert.equal(mixed.outcome_unknown, true);
  assert.match(mixed.error, /Do not repeat successful/);
  assert.match(mixed.error_summary, /unknown.*before retrying/);
  assert.equal(mixed.results[0].outcome_unknown, true);
  assert.equal(mixed.results[1].ok, true);
  assert.equal(mixed.results[1].outcome_unknown, undefined);
});

test("run_remote validates its arguments before anything runs", async () => {
  const list = [winHost("web01")];
  let called = false;
  const winrm = async () => { called = true; return []; };
  assert.match((await remote.runRemote({ hosts: ["nope"], command: "x" }, { winrm, hosts: list })).error, /unknown host nope/);
  assert.match((await remote.runRemote({ hosts: ["web01"], command: "  " }, { winrm, hosts: list })).error, /nonempty command/);
  assert.match((await remote.runRemote({ hosts: ["web01"], command: "x", parallel: 99 }, { winrm, hosts: list })).error, /parallel/);
  assert.equal(called, false);
});

// ---------------------------------------------------------------------------
// WinRM script in a real PowerShell session, with stand-in remoting cmdlets

// Shadow New-PSSession, Remove-PSSession and Invoke-Command with functions:
// sessions are plain objects and commands run as local background jobs, so
// the real session-cache, throttling, timeout and recreation logic runs
// without WinRM.
const FAKE_REMOTING = String.raw`
$global:FakeCreated = 0
$global:FakeRemoved = 0
function global:New-PSSession {
  [CmdletBinding()] param([string[]]$ComputerName, [string]$ConfigurationName, $SessionOption, $ThrottleLimit, $Port, [switch]$UseSSL, $Credential)
  foreach ($c in $ComputerName) {
    if ($c -like 'down*') { Write-Error -Message ('[' + $c + '] Connecting to remote server ' + $c + ' failed: WinRM cannot complete the operation.') -TargetObject $c; continue }
    $global:FakeCreated += 1
    [pscustomobject]@{ ComputerName = $c; ConfigurationName = $ConfigurationName; State = 'Opened'; Availability = 'Available'; Fail = ($c -like 'flaky*'); Account = [string]$Credential }
  }
}
function global:Remove-PSSession { [CmdletBinding()] param($Session) $global:FakeRemoved += 1 }
function global:Invoke-Command {
  [CmdletBinding()] param($Session, [scriptblock]$ScriptBlock, $ArgumentList, [switch]$AsJob)
  if ($Session.Fail) { $Session.State = 'Broken'; return (Start-Job -ScriptBlock { throw 'The connection to the remote host was lost.' }) }
  Start-Job -ScriptBlock $ScriptBlock -ArgumentList $ArgumentList
}
`;

test("WinRM run: sessions are created, reused, recreated when broken; per-host timeout and connect errors", { skip: !windows, timeout: 240_000 }, async () => {
  const session = new PowerShellSession({ cwd: root, stopGraceMs: 2_000 });
  sessions.push(session);
  const setup = await session.run({ command: FAKE_REMOTING });
  assert.equal(setup.exit_code, 0, setup.stderr);
  const winrm = remote.createWinRmTransport({ sessionFor: () => session });
  const list = [winHost("web01"), winHost("web02"), hosts.normalizeHost({ name: "down01", address: "down01.corp.example" }), hosts.normalizeHost({ name: "flaky01", address: "flaky01.corp.example" })];
  const run = (names, command, extra = {}) => remote.runRemote({ hosts: names, command, ...extra }, { winrm, hosts: list, state: {} });

  const first = await run(["web01", "web02", "down01"], "Write-Output ('hello ' + (2 + 3)); cmd /c exit 3");
  const byName = Object.fromEntries(first.results.map((row) => [row.host, row]));
  assert.equal(byName.web01.session, "created", JSON.stringify(first));
  assert.match(byName.web01.output_head, /hello 5/);
  assert.equal(byName.web01.exit_code, 3);
  assert.equal(byName.web01.ok, false);
  assert.equal(byName.down01.connect_failed, true);
  assert.match(byName.down01.error, /down01/);

  const second = await run(["web01", "web02"], "Get-Item -LiteralPath 'C:\\does-not-exist-edith'; Write-Output 'after'");
  for (const row of second.results) {
    assert.equal(row.session, "reused");
    assert.equal(row.had_errors, true, "non-terminating errors are reported");
    assert.match(row.output_head, /after/);
    assert.equal(row.exit_code, 0);
  }

  // A broken cached session is replaced on the next call.
  await session.run({ command: "$global:EdithRemoteSessions['web01'].State = 'Broken'" });
  const third = await run(["web01", "web02"], "Write-Output ok");
  assert.deepEqual(third.results.map((row) => [row.host, row.session, row.ok]), [["web01", "recreated", true], ["web02", "reused", true]]);

  // A connection lost during the command drops the session for next time.
  const lost = await run(["flaky01"], "Write-Output ok");
  assert.equal(lost.results[0].ok, false);
  assert.match(lost.results[0].error, /connection to the remote host was lost/);
  assert.equal(lost.results[0].session_broken, true);
  const cache = await session.run({ command: "Write-Output ([string]$global:EdithRemoteSessions.ContainsKey('flaky01') + ' ' + $global:FakeCreated)" });
  assert.match(cache.stdout, /^False \d+/);

  // Each host gets its own timeout; the others finish normally.
  const timed = await run(["web01", "web02"], "if ($env:COMPUTERNAME) { Start-Sleep -Seconds 30 }; 'done'", { timeout_ms: 2_000, parallel: 1 });
  assert.ok(timed.results.every((row) => row.timed_out), JSON.stringify(timed.results));
  assert.equal(timed.summary.timed_out, 2);
});

test("a WinRM fan-out has the budget of all its waves, past run_shell's 300 s, and internal callers may raise a session's limit", async () => {
  const { normalizeShellTimeout } = await import("../src/shell.js");
  // 30 hosts, 8 at a time, 90 s each: four waves.
  assert.ok(remote.winRmRunBudget(30, 8, 90_000) > 4 * 90_000);
  assert.ok(remote.winRmRunBudget(1, 1, 300_000) > 300_000, "one host at the maximum is not cut off by the outer limit");
  assert.equal(normalizeShellTimeout(900_000), 300_000, "tool arguments stay capped");
  assert.equal(normalizeShellTimeout(900_000, 1_200_000), 900_000);
  // runRemoteChild (safe changes) passes a long timeout through.
  const seen = [];
  const winrm = async ({ hosts: targets, timeoutMs }) => { seen.push(timeoutMs); return targets.map((host) => ({ host: host.name, exit_code: 0, output: "" })); };
  await remote.runRemoteChild(winHost("long01"), { files: { "main.ps1": "exit 0" }, timeoutMs: 1_800_000, winrm, state: {} });
  assert.deepEqual(seen, [1_800_000]);
});

// Invoke-Command -AsJob as a job inside the session's own process, which is
// what a real remoting job is. FAKE_REMOTING's Start-Job gives each host a
// child process instead, and stopping a command ends the processes it started
// before it stops the script: the script then sees the host's job fail, not
// the stop.
const IN_PROCESS_JOBS = String.raw`
Add-Type -TypeDefinition @'
using System;
using System.Management.Automation;
public class FakeRemotingJob : Job {
  private readonly PowerShell shell = PowerShell.Create();
  public FakeRemotingJob(string script, object[] arguments) : base(script) {
    shell.AddScript(script);
    foreach (object argument in arguments) shell.AddArgument(argument);
    SetJobState(JobState.Running);
    shell.BeginInvoke<PSObject, PSObject>(null, Output, null, InvocationEnded, null);
  }
  private void InvocationEnded(IAsyncResult result) {
    JobState state = JobState.Completed;
    try { shell.EndInvoke(result); } catch (Exception) { state = JobState.Failed; }
    if (JobStateInfo.State == JobState.Running) SetJobState(state);
  }
  public override void StopJob() { SetJobState(JobState.Stopped); shell.BeginStop(null, null); }
  public override bool HasMoreData { get { return Output.Count > 0; } }
  public override string Location { get { return "localhost"; } }
  public override string StatusMessage { get { return ""; } }
}
'@
function global:Invoke-Command {
  [CmdletBinding()] param($Session, [scriptblock]$ScriptBlock, $ArgumentList, [switch]$AsJob)
  $job = New-Object FakeRemotingJob ($ScriptBlock.ToString(), [object[]]@($ArgumentList))
  $PSCmdlet.JobRepository.Add($job)
  $job
}
`;

test("a local Receive-Job failure reports the uncertain host without cancelling the rest", { skip: !windows, timeout: 90_000 }, async () => {
  const session = new PowerShellSession({ cwd: root, stopGraceMs: 2_000 });
  sessions.push(session);
  const setup = await session.run({ command: FAKE_REMOTING + IN_PROCESS_JOBS + String.raw`
$global:attempts = 0
function global:Receive-Job {
  [CmdletBinding()] param($Job)
  $global:attempts++
  if ($global:attempts -eq 1) { throw 'private job store error' }
  Microsoft.PowerShell.Core\Receive-Job -Job $Job
}
` });
  assert.equal(setup.exit_code, 0, setup.stderr);
  const winrm = remote.createWinRmTransport({ sessionFor: () => session });
  const rows = await winrm({ hosts: [winHost("lab01"), winHost("lab02")], command: "'done'", timeoutMs: 30_000, parallel: 1 });
  assert.equal(rows[0].started, true);
  assert.match(rows[0].error, /could not read the WinRM result.*may have run/);
  assert.doesNotMatch(rows[0].error, /private/);
  assert.equal(rows[0].outcome_unknown, true);
  assert.equal(rows[0].cancelled, undefined);
  assert.equal(rows[1].exit_code, 0, JSON.stringify(rows));
  assert.match(rows[1].output, /done/);
});

test("a stopped WinRM fan-out keeps finished hosts and says which hosts never started", { skip: !windows, timeout: 240_000 }, async () => {
  const session = new PowerShellSession({ cwd: root, stopGraceMs: 5_000 });
  sessions.push(session);
  assert.equal((await session.run({ command: FAKE_REMOTING })).exit_code, 0);
  const jobs = await session.run({ command: IN_PROCESS_JOBS });
  assert.equal(jobs.exit_code, 0, jobs.stderr);
  const winrm = remote.createWinRmTransport({ sessionFor: () => session });
  const marks = mkdtempSync(join(root, "fanout-"));
  const list = [winHost("wave01"), winHost("wave02"), winHost("wave03")];
  // The first host to run finishes at once; the next one waits.
  const command = `$d = ${psQuote(marks)}; $n = @(Get-ChildItem -LiteralPath $d).Count; New-Item -ItemType File -Path (Join-Path $d ([guid]::NewGuid().ToString())) | Out-Null; if ($n -ge 1) { Start-Sleep -Seconds 120 }; 'done'`;
  const controller = new AbortController();
  const pending = remote.runRemote({ hosts: list.map((host) => host.name), command, parallel: 1, timeout_ms: 200_000 }, { winrm, hosts: list, state: {}, signal: controller.signal });
  const deadline = Date.now() + 120_000;
  while (readdirSync(marks).length < 2 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 250));
  controller.abort();
  const result = await pending;
  const byName = Object.fromEntries(result.results.map((row) => [row.host, row]));
  assert.equal(byName.wave01.ok, true, JSON.stringify(result.results));
  assert.equal(byName.wave02.cancelled, true, JSON.stringify(result.results));
  assert.equal(byName.wave02.outcome_unknown, true);
  assert.equal(result.outcome_unknown, true);
  assert.equal(byName.wave03.not_executed, true, JSON.stringify(result.results));
  assert.match(byName.wave03.error, /Not started/);
});

test("a remote child sends its files back in name order within the budget", { skip: !windows, timeout: 180_000 }, async () => {
  const session = new PowerShellSession({ cwd: root, stopGraceMs: 2_000 });
  sessions.push(session);
  assert.equal((await session.run({ command: FAKE_REMOTING })).exit_code, 0);
  const winrm = remote.createWinRmTransport({ sessionFor: () => session });
  // Safe changes name the state out-0-state.json so it comes back before the
  // artifact, which holds the same text and is optional.
  const main = [
    "[System.IO.File]::WriteAllText((Join-Path $PSScriptRoot 'out-artifact-t0-custom-output.txt'), ('x' * 800))",
    "[System.IO.File]::WriteAllText((Join-Path $PSScriptRoot 'out-0-state.json'), ('{\"output\":\"' + ('x' * 800) + '\"}'))",
  ].join("\r\n");
  const run = await remote.runRemoteChild(winHost("order01"), { files: { "main.ps1": main }, collect: "out-", maxCollectBytes: 1_000, winrm, state: {} });
  assert.ok(run.files["out-0-state.json"], JSON.stringify(run).slice(0, 1000));
  assert.deepEqual(run.skipped, ["out-artifact-t0-custom-output.txt"]);
});

// Puts a credential file in place the way host_credential_set does: a new
// file replaces the old one. The content stands in for the DPAPI export.
function writeCredentialFile(directory, ref, content) {
  mkdirSync(directory, { recursive: true });
  const path = credentials.credentialPath(ref, directory);
  writeFileSync(`${path}.new.tmp`, content);
  renameSync(`${path}.new.tmp`, path);
  return path;
}

test("the session key follows the stored credential file, not only its name", () => {
  const directory = join(root, "key-credentials");
  const host = winHost("web01", { auth: "credential" });
  const key = () => remote.winRmHostSpec(host, { credentialDir: directory }).key;
  const none = key();
  assert.equal(none, "web01.corp.example||0|credential|host-web01|", "nothing stored yet");
  const path = writeCredentialFile(directory, "host-web01", "the domain admin");
  const first = key();
  assert.notEqual(first, none);
  assert.equal(key(), first, "unchanged while the file is");
  // Replaced under the same credential_ref: the key must not stay the same.
  writeCredentialFile(directory, "host-web01", "a restricted account");
  const second = key();
  assert.notEqual(second, first);
  assert.ok(!second.includes("restricted"), "the key says nothing about the content");
  rmSync(path);
  assert.equal(key(), none, "a removed credential is not the one a session was opened with");
  // Hosts that connect as the current Windows identity have no file to follow.
  assert.equal(remote.winRmHostSpec(winHost("web02"), { credentialDir: directory }).key, "web02.corp.example||0|default||");
  assert.equal(credentials.credentialStamp("not a ref", directory), "");
});

test("a host's PowerShell endpoint: validated, stored only when chosen, part of the session key and of every connection", () => {
  // Validation: WinRM endpoints and Windows SSH shells, any case, stored as listed.
  assert.equal(winHost("e1").endpoint, undefined, "auto is the default and is not stored");
  assert.equal(winHost("e2", { endpoint: "auto" }).endpoint, undefined);
  assert.equal(winHost("e3", { endpoint: "powershell.7" }).endpoint, "PowerShell.7");
  assert.equal(winHost("e4", { endpoint: "Microsoft.PowerShell" }).endpoint, "Microsoft.PowerShell");
  assert.throws(() => winHost("e5", { endpoint: "JEA.Admin" }), /endpoint must be one of auto, PowerShell\.7, Microsoft\.PowerShell/);
  assert.throws(() => sshHost("e6", { endpoint: "PowerShell.7" }), /endpoint applies to WinRM hosts only/);
  assert.equal(sshHost("s1", { os: "windows", shell: "PWSH" }).shell, "pwsh");
  assert.equal(sshHost("s2", { os: "windows", shell: "auto" }).shell, undefined);
  assert.throws(() => sshHost("s3", { shell: "pwsh" }), /shell applies to SSH hosts running Windows only/);
  assert.throws(() => winHost("s4", { shell: "pwsh" }), /shell applies to SSH hosts running Windows only/);
  assert.throws(() => sshHost("s5", { os: "windows", shell: "cmd" }), /shell must be one of/);
  // A transport or OS switch drops the choice that no longer applies; clear resets it.
  const pinned = winHost("e7", { endpoint: "Microsoft.PowerShell" });
  assert.equal(hosts.applyHostChanges(pinned, { transport: "ssh" }).endpoint, undefined);
  assert.equal(hosts.applyHostChanges(pinned, { endpoint: null }).endpoint, undefined);
  assert.equal(hosts.applyHostChanges(sshHost("s6", { os: "windows", shell: "powershell" }), { os: "linux" }).shell, undefined);

  // The endpoints tried, in order.
  assert.deepEqual(remote.winRmEndpoints(undefined), ["PowerShell.7", "Microsoft.PowerShell"]);
  assert.deepEqual(remote.winRmEndpoints("auto"), ["PowerShell.7", "Microsoft.PowerShell"]);
  assert.deepEqual(remote.winRmEndpoints("Microsoft.PowerShell"), ["Microsoft.PowerShell"]);
  // Session key: auto keeps the key sessions were cached under before; a
  // chosen endpoint is part of it, so switching opens a new session.
  const key = (host) => remote.winRmHostSpec(host, { credentialDir: join(root, "no-credentials") }).key;
  assert.equal(key(winHost("web02")), "web02.corp.example||0|default||");
  assert.equal(key(winHost("web02", { endpoint: "PowerShell.7" })), "web02.corp.example||0|default|||PowerShell.7");
  assert.notEqual(key(winHost("web02", { endpoint: "PowerShell.7" })), key(winHost("web02", { endpoint: "Microsoft.PowerShell" })));
  assert.deepEqual(remote.winRmHostSpec(winHost("web02", { endpoint: "Microsoft.PowerShell" })).endpoints, ["Microsoft.PowerShell"]);

  // One-off collection (health, events, facts): a chosen endpoint is named in
  // the splat; auto opens the session itself, falling back only when the
  // host has no PowerShell.7 configuration.
  const fixed = remote.connectScript(winHost("web03", { endpoint: "PowerShell.7" }));
  assert.match(fixed, /\$__connect\.ConfigurationName = 'PowerShell\.7'/);
  assert.doesNotMatch(fixed, /New-PSSession @/);
  const auto = remote.connectScript(winHost("web03"));
  assert.match(auto, /\$__connectEndpoints = @\('PowerShell\.7', 'Microsoft\.PowerShell'\)/);
  assert.match(auto, /New-PSSession @__connect -ConfigurationName/);
  assert.match(auto, /Test-EdithMissingEndpoint \$_/);
  assert.match(auto, /\$__connect = @\{ Session = \$__connectSession; ErrorAction = 'Stop' \}/);
  // remotePowerShellBody closes a session connectScript opened.
  assert.match(remotePowerShellBody("Write-EdithResult 1", { connect: auto }), /finally \{[\s\S]*Remove-PSSession -Session \$__connectSession/);
});

test("host_test reports the endpoint and the edition a WinRM host runs", async () => {
  const seen = [];
  const runJson = (value) => async (script, options) => { seen.push(options.params); return { value }; };
  const probe = async () => ({ open: true });
  const host = winHost("web04");
  const seven = await remote.hostTest(host, { probe, runJson: runJson({ wsman: true, authenticated: true, endpoint: "PowerShell.7", ps_edition: "Core", ps_version: "7.4.6" }) });
  assert.deepEqual(seen[0].endpoints, ["PowerShell.7", "Microsoft.PowerShell"]);
  assert.equal(seven.ok, true);
  assert.equal(seven.endpoint, "PowerShell.7");
  assert.equal(seven.ps_edition, "Core");
  assert.equal(seven.ps_version, "7.4.6");
  assert.equal(seven.endpoint_choice, "auto");
  const fallback = await remote.hostTest(host, { probe, runJson: runJson({ wsman: true, authenticated: true, endpoint: "Microsoft.PowerShell", endpoints_missing: ["PowerShell.7"], ps_edition: "Desktop", ps_version: "5.1.20348.1" }) });
  assert.equal(fallback.ok, true);
  assert.match(fallback.note, /no PowerShell\.7 remoting endpoint/);
  const refused = await remote.hostTest(winHost("web05", { endpoint: "PowerShell.7" }), { probe, runJson: runJson({ wsman: true, authenticated: true, session_error: "Access is denied." }) });
  assert.deepEqual(seen[2].endpoints, ["PowerShell.7"]);
  assert.equal(refused.ok, false, "authenticated but no session on the endpoint is not ok");
  assert.match(refused.error, /session could not be opened: Access is denied/);
});

test("a cached session is not reused after the host's stored credential is replaced or removed", { skip: !windows, timeout: 240_000 }, async () => {
  const session = new PowerShellSession({ cwd: root, stopGraceMs: 2_000 });
  sessions.push(session);
  assert.equal((await session.run({ command: FAKE_REMOTING })).exit_code, 0);
  const directory = join(root, "session-credentials");
  // Import-Clixml reads these stand-ins as plain strings naming the account.
  const clixml = (account) => `<Objs Version="1.1.0.0" xmlns="http://schemas.microsoft.com/powershell/2004/04"><S>${account}</S></Objs>`;
  const path = writeCredentialFile(directory, "web-admin", clixml("CORP-domain-admin"));
  const winrm = remote.createWinRmTransport({ sessionFor: () => session, credentialDir: directory });
  const list = [winHost("cred01", { auth: "credential", credential_ref: "web-admin" }), winHost("cred02", { auth: "credential", credential_ref: "web-admin" }), winHost("plain01")];
  const run = () => remote.runRemote({ hosts: ["cred01", "cred02", "plain01"], command: "Write-Output ok" }, { winrm, hosts: list, state: {} });
  const sessionsOf = async (results) => Object.fromEntries(results.results.map((row) => [row.host, row.session]));
  const accounts = async () => (await session.run({ command: "Write-Output ((@('cred01', 'cred02', 'plain01') | ForEach-Object { [string]$global:EdithRemoteSessions[$_].Account }) -join '|')" })).stdout.trim();

  assert.deepEqual(await sessionsOf(await run()), { cred01: "created", cred02: "created", plain01: "created" });
  assert.equal(await accounts(), "CORP-domain-admin|CORP-domain-admin|");
  assert.deepEqual(await sessionsOf(await run()), { cred01: "reused", cred02: "reused", plain01: "reused" });

  // The user replaces the domain admin with a restricted account under the
  // same credential_ref: every host that shares it reconnects as that account.
  writeCredentialFile(directory, "web-admin", clixml("CORP-restricted"));
  assert.deepEqual(await sessionsOf(await run()), { cred01: "recreated", cred02: "recreated", plain01: "reused" });
  assert.equal(await accounts(), "CORP-restricted|CORP-restricted|");
  assert.deepEqual(await sessionsOf(await run()), { cred01: "reused", cred02: "reused", plain01: "reused" });

  // A removed credential ends the session instead of leaving it usable.
  rmSync(path);
  const removed = await run();
  const byName = Object.fromEntries(removed.results.map((row) => [row.host, row]));
  assert.equal(byName.cred01.ok, false);
  assert.match(byName.cred01.error, /stored credential could not be loaded/);
  assert.equal(byName.cred02.ok, false);
  assert.equal(byName.plain01.ok, true);
  const cache = await session.run({ command: "Write-Output ([string]$global:EdithRemoteSessions.ContainsKey('cred01') + ' ' + [string]$global:EdithRemoteSessions.ContainsKey('plain01'))" });
  assert.match(cache.stdout, /^False True/);
});

test("runRemoteChild sends files as data, runs main.ps1 with -File exit codes and brings back bounded files", { skip: !windows, timeout: 180_000 }, async () => {
  const session = new PowerShellSession({ cwd: root, stopGraceMs: 2_000 });
  sessions.push(session);
  assert.equal((await session.run({ command: FAKE_REMOTING })).exit_code, 0);
  const winrm = remote.createWinRmTransport({ sessionFor: () => session });
  const host = winHost("files01");
  const payload = "'; Remove-Item C:\\ -Recurse; $(calc) ✓";
  const main = [
    "$text = [System.IO.File]::ReadAllText((Join-Path $PSScriptRoot 'in-data.txt'), [System.Text.Encoding]::UTF8)",
    "[System.IO.File]::WriteAllText((Join-Path $PSScriptRoot 'out-copy.txt'), $text)",
    "[System.IO.File]::WriteAllBytes((Join-Path $PSScriptRoot 'out-big.bin'), (New-Object byte[] 5000))",
    "Write-Output ('length ' + $text.Length)",
    "exit 5",
  ].join("\r\n");
  const run = await remote.runRemoteChild(host, { files: { "main.ps1": main, "in-data.txt": payload }, collect: "out-", maxCollectBytes: 1_000, winrm, state: {} });
  assert.equal(run.exit_code, 5, JSON.stringify(run).slice(0, 1500));
  assert.match(run.output, new RegExp(`length ${payload.length}`));
  assert.equal(run.files["out-copy.txt"].toString("utf8"), payload, "data arrives unchanged");
  assert.deepEqual(run.skipped, ["out-big.bin"], "files over the budget are reported, not sent");
  assert.doesNotMatch(run.output, /EDITH-FILE/);

  const failing = await remote.runRemoteChild(host, { files: { "main.ps1": "Write-Output 'before'\r\nthrow 'remote boom'" }, winrm, state: {} });
  assert.equal(failing.exit_code, 1);
  assert.match(failing.output, /before[\s\S]*remote boom/);

  // run_remote itself is unchanged by the data channel.
  const plain = await remote.runRemote({ hosts: ["files01"], command: "Write-Output ('args ' + $args.Count)" }, { winrm, hosts: [host], state: {} });
  assert.match(plain.results[0].output_head, /args 0/);
});

test("runRemoteScript refuses non-WinRM hosts and passes parameters as data", { skip: !windows, timeout: 180_000 }, async () => {
  const list = [winHost("scr01"), sshHost("lin01")];
  const refused = await remote.runRemoteScript({ hosts: ["lin01"], script: "Write-Output 1" }, { hosts: list });
  assert.equal(refused.not_executed, true);
  assert.match(refused.error, /WinRM/);
  const session = new PowerShellSession({ cwd: root, stopGraceMs: 2_000 });
  sessions.push(session);
  assert.equal((await session.run({ command: FAKE_REMOTING })).exit_code, 0);
  const winrm = remote.createWinRmTransport({ sessionFor: () => session });
  const value = "x'; exit 9; '\"$(whoami)\"";
  const result = await remote.runRemoteScript({ hosts: ["scr01"], script: "param([string]$Value, [int]$Count)\r\nWrite-Output ('V=' + $Value + '|C=' + ($Count + 1))", parameters: { Value: value, Count: 4 } },
    { winrm, hosts: list, state: {} });
  assert.equal(result.results[0].ok, true, JSON.stringify(result).slice(0, 1500));
  assert.match(result.results[0].output_head, new RegExp(`V=${value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\|C=5`));
});

// ---------------------------------------------------------------------------
// Policies: read-only hosts, production, fan-out, unattended runs

test("read-only hosts refuse mutating or risky commands and allow read-only ones", { timeout: 120_000 }, async () => {
  const list = [winHost("dc01", { read_only: true }), sshHost("lin01", { read_only: true })];
  const assess = (command, names = ["dc01"]) => remote.assessRemoteCommand({ hosts: names, command }, { hosts: list, parse });
  for (const command of ["Restart-Service W3SVC", "Get-Process notepad | Stop-Process", "Remove-Item C:\\temp\\x -Recurse -Force", "sc.exe stop spooler",
    "Get-Service | Export-Csv C:\\x.csv", "Set-ItemProperty HKLM:\\Software\\X -Name a -Value 1", "Get-Date > C:\\out.txt", "& (Get-Command Remove-Item) C:\\x"]) {
    const result = await assess(command);
    assert.ok(result.blocked, command);
    assert.match(result.blocked.error, /dc01 is marked read-only/, command);
    assert.equal(result.blocked.not_executed, true);
  }
  if (windows) {
    for (const command of ["Get-Service W3SVC | Format-Table -AutoSize", "Get-WinEvent -LogName System -MaxEvents 5", "ipconfig /all", "Get-CimInstance Win32_OperatingSystem | Select-Object Caption"]) {
      const result = await assess(command);
      assert.equal(result.blocked, undefined, `${command}: ${result.blocked?.error}`);
      assert.equal(result.readOnly, true);
    }
  }
  for (const command of ["systemctl restart nginx", "rm -rf /tmp/x", "cat /etc/hosts > /tmp/copy", "sed -i s/a/b/ /etc/x", "find / -name x -delete", "sudo cat /etc/shadow"]) {
    assert.ok((await assess(command, ["lin01"])).blocked, command);
  }
  for (const command of ["systemctl status nginx", "df -h | grep sda", "journalctl -u nginx --since today | tail -n 50", "cat /etc/os-release"]) {
    const result = await assess(command, ["lin01"]);
    assert.equal(result.blocked, undefined, `${command}: ${result.blocked?.error}`);
  }
  // The feature handler re-checks, so a read-only host is safe even if the
  // dispatcher's check were skipped.
  hosts.addHost({ name: "ro01", address: "ro01.corp.example", read_only: true });
  const handled = await feature.handlers.run_remote({ hosts: ["ro01"], command: "Stop-Computer -Force" }, { headless: () => false });
  assert.match(handled.error, /read-only/);
});

test("remote commands parse as Windows PowerShell 5.1 unless every host is pinned to PowerShell 7", () => {
  assert.equal(remote.remoteSyntaxTarget([winHost("web01")]), "5.1");
  assert.equal(remote.remoteSyntaxTarget([winHost("web01", { endpoint: "Microsoft.PowerShell" })]), "5.1");
  assert.equal(remote.remoteSyntaxTarget([winHost("web01", { endpoint: "PowerShell.7" })]), "7");
  assert.equal(remote.remoteSyntaxTarget([winHost("web01", { endpoint: "PowerShell.7" }), winHost("web02")]), "5.1");
  assert.equal(remote.remoteSyntaxTarget([winHost("web01", { endpoint: "PowerShell.7" }), sshHost("lin01", { os: "linux" })]), "7");
});

test("syntax errors are refused before any remote run", { skip: !windows, timeout: 60_000 }, async () => {
  const result = await remote.assessRemoteCommand({ hosts: ["web01"], command: "Get-Service | Where-Object { $_.Status -eq " }, { hosts: [winHost("web01")], parse });
  assert.match(result.blocked.error, /syntax error/);
});

test("production hosts always ask, even with approval rules or autonomous mode; deny rules still win", async () => {
  const list = [winHost("web01", { production: true }), winHost("web02")];
  const assessment = await remote.assessRemoteCommand({ hosts: ["web01", "web02"], command: "Get-Date" }, { hosts: list, parse });
  assert.equal(assessment.blocked, undefined);
  assert.match(assessment.policy.reasons[0], /production host: web01/);
  assert.equal(assessment.targets.count, 2);
  const tool = { name: "run_remote", args: { hosts: ["web01", "web02"], command: "Get-Date" } };
  const allowAll = parseRules({ rules: [{ tool: "run_remote", decision: "allow" }] }).rules;
  for (const options of [{ confirmTools: false }, { confirmTools: true, rules: allowAll }, { confirmTools: false, approval: "never" }]) {
    const decision = decideApproval(tool, { readOnly: false, ...options, policy: assessment.policy, toolFindings: assessment.findings });
    assert.equal(decision.decision, "ask", JSON.stringify(options));
    assert.equal(decision.source, "policy");
  }
  assert.equal(decideApproval(tool, { readOnly: false, confirmTools: false, rules: parseRules({ rules: [{ tool: "run_remote", decision: "deny" }] }).rules, policy: assessment.policy }).decision, "deny");
  // Without production/fan-out, the normal rules apply.
  const plain = await remote.assessRemoteCommand({ hosts: ["web02"], command: "Get-Date" }, { hosts: list, parse });
  assert.equal(plain.policy, null);
  assert.equal(decideApproval(tool, { readOnly: false, confirmTools: false, policy: plain.policy }).decision, "allow");
  // Risky remote commands ask with their findings; an exact allow rule does not skip them.
  const risky = await remote.assessRemoteCommand({ hosts: ["web02"], command: "Remove-Item C:\\inetpub\\logs -Recurse -Force" }, { hosts: list, parse });
  assert.ok(risky.findings.length);
  const exact = parseRules({ rules: [{ tool: "run_remote", command: "^Remove-Item C:\\\\inetpub\\\\logs -Recurse -Force$", decision: "allow" }] }).rules;
  assert.equal(exact.length, 1);
  const riskyTool = { name: "run_remote", args: { hosts: ["web02"], command: "Remove-Item C:\\inetpub\\logs -Recurse -Force" } };
  const riskyDecision = decideApproval(riskyTool, { readOnly: false, confirmTools: false, rules: exact, toolFindings: risky.findings, policy: risky.policy });
  assert.equal(riskyDecision.decision, "ask");
  assert.ok(riskyDecision.risk.findings.length);

  // The approval card and terminal text lead with the targets.
  const text = formatToolApproval({ ...tool, targets: assessment.targets });
  assert.match(text.split("\n")[0], /^Targets \(2 hosts\): web01 \[PRODUCTION\], web02$/);
  assert.match(text, /Always asks: production host: web01/);
  const sent = [];
  const ui = createDesktopUI((event) => sent.push(structuredClone(event)));
  const pending = ui.confirmTool({ ...tool, targets: assessment.targets }, { targets: assessment.targets, allowAlways: false });
  const prompt = sent.find((event) => event.type === "prompt");
  assert.deepEqual(prompt.targets, { count: 2, hosts: list.map(({ name, production, address }) => ({
    name, production, read_only: false, destination: `${address} · WinRM 5985 · current Windows identity`,
  })), reasons: assessment.targets.reasons });
  const view = approvalView(prompt);
  assert.equal(view.targets.hosts[0].destination, prompt.targets.hosts[0].destination);
  assert.equal(view.targets.count, 2);
  assert.equal(view.targets.production, 1);
  assert.equal(view.defaultAction, "deny");
  assert.equal(view.allowAlways, false);
  assert.ok(!/^Targets/m.test(view.details), "targets are shown once, as a block");
  ui.answer(prompt.id, "approve");
  assert.equal(await pending, true);
});

test("fan-out above the threshold always asks", async () => {
  const list = Array.from({ length: remote.FANOUT_ASK_THRESHOLD + 1 }, (_, index) => winHost(`srv${index}`, { tags: ["fleet"] }));
  const many = await remote.assessRemoteCommand({ hosts: ["tag:fleet"], command: "Get-Date" }, { hosts: list, parse });
  assert.match(many.policy.reasons.join(" "), new RegExp(`fan-out to ${remote.FANOUT_ASK_THRESHOLD + 1} hosts`));
  const few = await remote.assessRemoteCommand({ hosts: list.slice(0, remote.FANOUT_ASK_THRESHOLD).map((host) => host.name), command: "Get-Date" }, { hosts: list, parse });
  assert.equal(few.policy, null);
});

test("host_update and host_add always ask before protection is dropped, and are refused unattended", async () => {
  const list = [winHost("dc01", { read_only: true, production: true, auth: "credential" }), winHost("web01", { production: true }), winHost("test01")];
  const update = (args, extra = {}) => feature.assess.host_update(args, { hosts: list, ...extra });
  // run_remote was refused on read-only dc01; the model must not be able to
  // clear the flags on its own and repeat the command.
  const lowered = update({ name: "dc01", read_only: false, production: false });
  assert.deepEqual(lowered.policy.reasons, ["removes the read-only protection of dc01", "removes the production protection of dc01"]);
  assert.deepEqual(lowered.targets, { count: 1, hosts: [{ name: "dc01", transport: "winrm", production: true, read_only: true }], reasons: lowered.policy.reasons });
  const tool = { name: "host_update", args: { name: "dc01", read_only: false, production: false } };
  const allowAll = parseRules({ rules: [{ tool: "host_update", decision: "allow" }] }).rules;
  for (const options of [{ confirmTools: false }, { confirmTools: true, rules: allowAll }, { confirmTools: false, confirmToolsSkip: new Set(["host_update"]) }]) {
    const decision = decideApproval(tool, { readOnly: false, ...options, policy: lowered.policy, toolFindings: lowered.findings });
    assert.deepEqual([decision.decision, decision.source], ["ask", "policy"], JSON.stringify(options));
  }
  assert.equal(decideApproval(tool, { readOnly: false, confirmTools: false, rules: parseRules({ rules: [{ tool: "host_update", decision: "deny" }] }).rules, policy: lowered.policy }).decision, "deny");
  assert.match(formatToolApproval({ ...tool, targets: lowered.targets }), /Always asks: removes the read-only protection of dc01/);
  const unattended = update({ name: "dc01", read_only: false }, { headless: true });
  assert.equal(unattended.blocked.not_executed, true);
  assert.match(unattended.blocked.error, /host_update removes the read-only protection of dc01\..*unattended run has no one to ask/);

  // Pointing a name at another machine, or at another account, asks too:
  // test01 with dc01's address would reach dc01 without its protection.
  for (const [args, fields] of [
    [{ name: "test01", address: "dc01.corp.example" }, "address"], [{ name: "test01", port: 5999 }, "port"], [{ name: "test01", use_ssl: true }, "use_ssl"],
    [{ name: "test01", auth: "credential", credential_ref: "host-dc01" }, "auth, credential_ref"], [{ name: "dc01", credential_ref: "other-admin" }, "credential_ref"],
    [{ name: "dc01", auth: "default", clear: ["credential_ref"] }, "auth, credential_ref"], [{ name: "test01", transport: "ssh", user: "root" }, "transport, use_ssl, auth, user"],
  ]) assert.deepEqual(update(args).policy.reasons, [`changes where Wingman connects for ${args.name}, or as which account (${fields})`], JSON.stringify(args));

  // Adding protection, and changes that move nothing, run as before.
  for (const args of [{ name: "test01", read_only: true }, { name: "test01", production: true, tags: ["lab"] }, { name: "dc01", notes: "PDC emulator" },
    { name: "dc01", read_only: true, production: true }, { name: "web01", address: "WEB01.corp.example." }, { name: "test01", clear: ["notes", "port"] }]) {
    assert.equal(update(args), null, JSON.stringify(args));
  }
  // An invalid call is reported by the handler, which changes nothing.
  assert.equal(update({ name: "nope", read_only: false }), null);
  assert.equal(update({ name: "dc01", address: "bad address" }), null);

  // host_add: the same address under a new name, with less protection.
  const add = (args, extra = {}) => feature.assess.host_add(args, { hosts: list, credentialStored: () => false, ...extra });
  assert.deepEqual(add({ name: "dc01b", address: "DC01.corp.example" }).policy.reasons, ["dc01b has the address of dc01 without its read-only and production protection"]);
  assert.deepEqual(add({ name: "dc01b", address: "dc01.corp.example", read_only: true }).policy.reasons, ["dc01b has the address of dc01 without its production protection"]);
  assert.equal(add({ name: "dc01b", address: "dc01.corp.example", read_only: true, production: true }), null);
  // An IP address may be the same machine: Wingman cannot tell, so it asks.
  assert.deepEqual(add({ name: "new01", address: "10.0.0.5" }).policy.reasons,
    ["10.0.0.5 may be another address of a protected host (dc01, web01), and new01 would not have that protection"]);
  assert.equal(add({ name: "new01", address: "10.0.0.5", read_only: true, production: true }), null);
  assert.equal(add({ name: "new01", address: "10.0.0.5" }, { hosts: [winHost("test01")] }), null, "no protected host to get around");
  // A stored credential is not sent to a new address unasked.
  assert.deepEqual(add({ name: "new02", address: "10.0.0.6", auth: "credential", credential_ref: "host-dc01" }, { hosts: [winHost("dc01", { auth: "credential" })] }).policy.reasons,
    ["uses the stored credential host-dc01 for a new address"]);
  assert.deepEqual(add({ name: "new03", address: "10.0.0.7", auth: "credential" }, { hosts: [], credentialStored: (ref) => ref === "host-new03" }).policy.reasons,
    ["uses the stored credential host-new03 for a new address"]);
  assert.equal(add({ name: "new03", address: "10.0.0.7", auth: "credential" }, { hosts: [] }), null);
  assert.match(add({ name: "dc01b", address: "dc01.corp.example" }, { headless: true }).blocked.error, /host_add dc01b has the address of dc01.*unattended run has no one to ask/);
  assert.equal(add({ name: "bad name", address: "x" }), null);

  // The handlers refuse again in an unattended run, and change nothing.
  hosts.addHost({ name: "guard01", address: "guard01.corp.example", read_only: true, production: true });
  const refused = feature.handlers.host_update({ name: "guard01", read_only: false }, { headless: () => true });
  assert.equal(refused.not_executed, true);
  assert.match(refused.error, /removes the read-only protection of guard01/);
  assert.equal(feature.handlers.host_add({ name: "guard01b", address: "guard01.corp.example" }, { headless: () => true }).not_executed, true);
  assert.equal(hosts.getHost("guard01").read_only, true);
  assert.equal(hosts.getHost("guard01b"), null);
  assert.equal(feature.handlers.host_update({ name: "guard01", notes: "kept" }, { headless: () => true }).action, "host_updated");
  // Removing the host and adding it again would drop its protection too.
  const removal = feature.assess.host_remove({ name: "guard01" });
  assert.deepEqual(removal.policy.reasons, ["removes guard01 and with it its read-only protection", "removes guard01 and with it its production protection"]);
  assert.equal(decideApproval({ name: "host_remove", args: { name: "guard01" } }, { readOnly: false, confirmTools: false, policy: removal.policy }).decision, "ask");
  assert.match(feature.handlers.host_remove({ name: "guard01" }, { headless: () => true }).error, /host_remove removes guard01.*unattended run has no one to ask/);
  assert.equal(hosts.getHost("guard01").production, true);
  hosts.addHost({ name: "plain01", address: "plain01.corp.example" });
  assert.equal(feature.assess.host_remove({ name: "plain01" }, { headless: true }), null);
  assert.equal(feature.handlers.host_remove({ name: "plain01" }, { headless: () => true }).action, "host_removed");
  // The dispatcher asks the feature about both tools (Windows: the admin pack is loaded).
  if (windows) {
    assert.deepEqual((await features.assessFeatureTool({ name: "host_update", args: { name: "guard01", production: false } })).policy.reasons, ["removes the production protection of guard01"]);
    assert.match((await features.assessFeatureTool({ name: "host_add", args: { name: "guard01b", address: "guard01.corp.example" } })).policy.reasons[0], /address of guard01/);
    assert.equal(await features.assessFeatureTool({ name: "host_update", args: { name: "guard01", notes: "x" } }), null);
  }
  hosts.removeHost("guard01");
});

test("unattended runs refuse non-read-only remote commands and allow read-only ones", { timeout: 60_000 }, async () => {
  const list = [winHost("web01", { production: true }), sshHost("lin01")];
  const mutating = await remote.assessRemoteCommand({ hosts: ["web01"], command: "Restart-Service W3SVC" }, { hosts: list, headless: true, parse });
  assert.match(mutating.blocked.error, /unattended/);
  const bash = await remote.assessRemoteCommand({ hosts: ["lin01"], command: "systemctl restart nginx" }, { hosts: list, headless: true, parse });
  assert.match(bash.blocked.error, /unattended/);
  if (windows) {
    const reading = await remote.assessRemoteCommand({ hosts: ["web01"], command: "Get-Service W3SVC" }, { hosts: list, headless: true, parse });
    assert.equal(reading.blocked, undefined);
    assert.equal(reading.policy, null, "nobody can answer; read-only monitoring goes ahead");
  }
  const handled = await feature.handlers.run_remote({ hosts: ["win05"], command: "Restart-Computer -Force" }, { headless: () => true });
  assert.match(handled.error, /unattended/);
});

test("feature assessment hook is wired for run_remote only", { skip: !windows && "the Windows admin pack is loaded only on Windows" }, async () => {
  assert.equal(await features.assessFeatureTool({ name: "run_shell", args: { command: "x" } }), null);
  const result = await features.assessFeatureTool({ name: "run_remote", args: { hosts: ["nope"], command: "Get-Date" } }, { parse });
  assert.match(result.blocked.error, /unknown host nope/);
});

// ---------------------------------------------------------------------------
// SSH

test("ssh arguments are an array with a validated address after --", () => {
  const linux = sshHost("lin01", { user: "ops", port: 2222 });
  const args = remote.sshArguments(linux, "echo 'it''s'; uptime && df -h $HOME");
  assert.deepEqual(args.slice(0, 5), ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-T"]);
  assert.deepEqual(args.slice(5, 9), ["-p", "2222", "-l", "ops"]);
  assert.equal(args.at(-3), "--");
  assert.equal(args.at(-2), "lin01.corp.example");
  assert.equal(args.at(-1), `bash -c 'echo '\\''it'\\'''\\''s'\\''; uptime && df -h $HOME'`);
  const windowsTarget = hosts.normalizeHost({ name: "win10", address: "10.0.0.10", transport: "ssh", os: "windows" });
  const winArgs = remote.sshArguments(windowsTarget, "Get-Date");
  assert.match(winArgs.at(-1), /^pwsh -NoProfile -NonInteractive -EncodedCommand [A-Za-z0-9+/=]+$/, "PowerShell 7 unless told otherwise");
  assert.equal(Buffer.from(winArgs.at(-1).split(" ").at(-1), "base64").toString("utf16le"), "Get-Date");
  assert.match(remote.sshArguments(windowsTarget, "Get-Date", { shell: "powershell" }).at(-1), /^powershell -NoProfile -NonInteractive -EncodedCommand /);
  assert.throws(() => remote.sshArguments(windowsTarget, "Get-Date", { shell: "cmd /c calc &" }), /Invalid shell/);
  assert.throws(() => remote.sshArguments({ name: "x", address: "-oProxyCommand=calc", transport: "ssh" }, "id"), /Invalid address/);
  assert.throws(() => remote.sshArguments({ name: "x", address: "ok.example", user: "a b", transport: "ssh" }, "id"), /Invalid user/);
});

test("runSsh spawns ssh without a shell and reports exit codes and auth failures", async () => {
  const calls = [];
  const fakeSpawn = (exe, args, options) => {
    calls.push({ exe, args, options });
    const child = new EventEmitter();
    child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.kill = () => {};
    setImmediate(() => {
      if (args.at(-2) === "denied.example") { child.stderr.end("Permission denied (publickey).\n"); child.stdout.end(); child.emit("close", 255); }
      else { child.stdout.end("edith-ok\n"); child.stderr.end(); child.emit("close", 0); }
    });
    return child;
  };
  const ok = await remote.runSsh(sshHost("lin01"), "echo edith-ok", { spawnProcess: fakeSpawn });
  assert.equal(ok.exit_code, 0);
  assert.equal(ok.output, "edith-ok\n");
  assert.equal(calls[0].exe, "ssh");
  assert.ok(Array.isArray(calls[0].args));
  assert.equal(calls[0].options.shell, undefined);
  assert.deepEqual(calls[0].options.stdio, ["ignore", "pipe", "pipe"]);
  const denied = await remote.runSsh({ ...sshHost("x"), address: "denied.example" }, "id", { spawnProcess: fakeSpawn });
  assert.equal(denied.exit_code, 255);
  assert.match(denied.error, /key authentication only/);
});

test("Windows SSH hosts run pwsh, fall back to powershell only when pwsh is missing, and remember it", async () => {
  // A fake ssh: pwsh is missing on old*, the command fails on fail*.
  const calls = [];
  const fakeSpawn = (exe, args) => {
    const remoteCommand = args.at(-1);
    calls.push({ address: args.at(-2), shell: remoteCommand.split(" ")[0] });
    const child = new EventEmitter();
    child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.kill = () => {};
    setImmediate(() => {
      if (args.at(-2).startsWith("old") && remoteCommand.startsWith("pwsh ")) {
        child.stdout.end(); child.stderr.end("'pwsh' is not recognized as an internal or external command,\r\noperable program or batch file.\r\n"); child.emit("close", 1);
      } else if (args.at(-2).startsWith("fail")) {
        child.stdout.end(); child.stderr.end("Get-Thing : The term 'Get-Thing' is not recognized as the name of a cmdlet\r\n"); child.emit("close", 1);
      } else { child.stdout.end("edith-ok\n"); child.stderr.end(); child.emit("close", 0); }
    });
    return child;
  };
  const windowsHost = (name, extra = {}) => sshHost(name, { os: "windows", ...extra });
  const modern = await remote.runSsh(windowsHost("new01"), "Get-Date", { spawnProcess: fakeSpawn });
  assert.equal(modern.shell, "pwsh");
  assert.deepEqual(calls.map((call) => call.shell), ["pwsh"]);
  calls.length = 0;
  const live = [];
  const old = await remote.runSsh(windowsHost("old01"), "Get-Date", { spawnProcess: fakeSpawn, onOutput: (text) => live.push(text) });
  assert.equal(old.shell, "powershell");
  assert.equal(old.exit_code, 0);
  assert.deepEqual(calls.map((call) => call.shell), ["pwsh", "powershell"]);
  assert.ok(!live.join("").includes("not recognized"), "the missing-pwsh message is not shown as the command's output");
  assert.deepEqual(remote.sshShells(windowsHost("old01")), ["powershell"], "found once per host");
  calls.length = 0;
  await remote.runSsh(windowsHost("old01"), "Get-Date", { spawnProcess: fakeSpawn });
  assert.deepEqual(calls.map((call) => call.shell), ["powershell"]);
  // A command that fails in pwsh is the command's failure: never run again in powershell.
  calls.length = 0;
  const failed = await remote.runSsh(windowsHost("fail01"), "Get-Thing", { spawnProcess: fakeSpawn });
  assert.equal(failed.exit_code, 1);
  assert.deepEqual(calls.map((call) => call.shell), ["pwsh"]);
  // A host's own choice is used as it is.
  calls.length = 0;
  await remote.runSsh(windowsHost("new02", { shell: "powershell" }), "Get-Date", { spawnProcess: fakeSpawn });
  assert.deepEqual(calls.map((call) => call.shell), ["powershell"]);
  assert.equal(remote.pwshMissing({ output: "", stderr: "pwsh : The term 'pwsh' is not recognized as the name of a cmdlet" }), true);
  assert.equal(remote.pwshMissing({ output: "", stderr: "x", error: "ssh could not connect" }), false);
  assert.equal(remote.pwshMissing({ output: "something ran", stderr: "'pwsh' is not recognized" }), false);
});

// ---------------------------------------------------------------------------
// Connectivity and real remoting

function wsmanLocalhost() {
  if (!windows) return false;
  const probe = spawnSync(powerShellPath(), ["-NoProfile", "-NonInteractive", "-Command", "try { Test-WSMan localhost -ErrorAction Stop | Out-Null; 'yes' } catch { 'no' }"], { encoding: "utf8", timeout: 60_000 });
  return probe.stdout.trim() === "yes";
}
const wsman = wsmanLocalhost();

test("forgetting a remote transport fixture cannot start a live connection", async () => {
  const blocked = /A test cannot start a live .* connection/;
  const signal = AbortSignal.abort();
  await assert.rejects(remote.chatWinRm({ hosts: [], state: null, signal }), blocked);
  await assert.rejects(remote.runSsh(sshHost("fixture"), "echo fixture", { signal }), blocked);
  await assert.rejects(remote.hostTest(winHost("fixture"), { signal }), blocked);
  await assert.rejects(remote.hostTest(winHost("fixture"), { signal, probe: async () => ({ open: true }) }), blocked);
  const { runPowerShellJson } = await import("../src/powershell-json.js");
  const refused = await runPowerShellJson("", { signal, remote: { connect: "" } });
  assert.match(refused.error, blocked);
  assert.equal(refused.not_executed, true);
});

test("host_test reports an unreachable WinRM port without changing anything", { skip: !windows, timeout: 60_000 }, async () => {
  const result = await remote.hostTest(hosts.normalizeHost({ name: "closed", address: "127.0.0.1", port: 1 }), {});
  assert.equal(result.tcp_open, false);
  assert.equal(result.ok, false);
  assert.match(result.error, /not reachable/);
});

test("real WinRM to localhost (only when WinRM is already enabled here)", { skip: !wsman ? "Test-WSMan localhost fails; WinRM is not enabled on this machine (not changed by tests)" : false, timeout: 180_000 }, async () => {
  const session = new PowerShellSession({ cwd: root });
  sessions.push(session);
  const winrm = remote.createWinRmTransport({ sessionFor: () => session });
  const list = [hosts.normalizeHost({ name: "local", address: "localhost" })];
  const result = await remote.runRemote({ hosts: ["local"], command: "$env:COMPUTERNAME" }, { winrm, hosts: list, state: {} });
  assert.equal(result.results[0].ok, true, JSON.stringify(result));
  const again = await remote.runRemote({ hosts: ["local"], command: "$PSVersionTable.PSVersion.Major" }, { winrm, hosts: list, state: {} });
  assert.equal(again.results[0].session, "reused");
  const tested = await remote.hostTest(list[0], {});
  assert.equal(tested.ok, true, JSON.stringify(tested));
});

// On GitHub's Windows runners, Windows PowerShell 5.1's in-process
// Invoke-Command hangs at random (since 2026-12-12; #875). It still runs here
// with 5.1 and on CI with PowerShell 7.
const { powerShellHost } = await import("../src/windows-system.js");
const loopbackSkip = !windows ? true
  : process.env.GITHUB_ACTIONS === "true" && !powerShellHost().path.toLowerCase().endsWith("pwsh.exe") ? "hangs at random on CI runners in Windows PowerShell 5.1 (#875)" : false;

test("remote collection wrapper runs the same scripts through Invoke-Command (in-process loopback)", { skip: loopbackSkip, timeout: 240_000 }, async () => {
  // An empty connection splat makes Invoke-Command run the script block in
  // the local process: the remote wrapper (temp folder, result and file
  // return) runs for real without WinRM.
  const loopback = { name: "loopback", connect: "$__connect = @{}" };
  // Only the event log service's own start and uptime events: what the
  // test checks is the wrapper, and rendering a whole System log's messages
  // in Windows PowerShell 5.1 outran the time limit on CI runners.
  const query = events.normalizeQuery({ log: "System", since_hours: 72, max_events: 20, event_ids: [6005, 6013] });
  const fetched = await events.fetchEvents(query, { remote: loopback });
  assert.equal(fetched.error, undefined, fetched.error);
  assert.ok(Array.isArray(fetched.events));
  const run = await health.runHealthChecks({ checks: ["disk_space", "uptime_reboot"], remote: loopback });
  assert.equal(run.computer, "loopback");
  assert.ok(run.results.every((result) => result.status !== "error"), JSON.stringify(run.results));
  const gathered = await facts.collectFacts({ remote: loopback });
  assert.equal(gathered.error, undefined, gathered.error);
  assert.match(gathered.facts.os_caption, /Windows/);
  // A refused connection becomes a per-host error in the tool.
  hosts.addHost({ name: "gone01", address: "127.0.0.1", port: 1 });
  const viaTool = await (await import("../src/features/windows-events.js")).default.handlers.event_log_query({ log: "System", host: "gone01", max_events: 5 });
  assert.equal(viaTool.hosts, 1);
  assert.equal(viaTool.results[0].host, "gone01");
  assert.match(viaTool.results[0].error, /cannot start a live remote PowerShell/);
});

// ---------------------------------------------------------------------------
// Facts

const NOW = Date.parse("2026-11-24T12:00:00Z");

test("facts: normalization, provenance, change history and staleness", () => {
  const factsRoot = join(root, "facts");
  const raw = { computer_name: "WEB01", os_caption: "Microsoft Windows Server 2019 Standard", os_build: 17763, roles: "Web-Server", ip_addresses: "10.0.0.5",
    disks: { drive: "C:", size_gb: 100, free_gb: 40 }, uptime_hours: 10, pending_reboot: false, local_admins: ["CORP\\Domain Admins"], software: "7-Zip 23.01", ignored: "x" };
  const normalized = facts.normalizeObservedFacts(raw);
  assert.deepEqual(normalized.roles, ["Web-Server"]);
  assert.deepEqual(normalized.ip_addresses, ["10.0.0.5"]);
  assert.deepEqual(normalized.disks, [{ drive: "C:", size_gb: 100, free_gb: 40 }]);
  assert.equal(normalized.os_build, "17763");
  assert.equal(normalized.ignored, undefined);

  const first = hosts.saveObservedFacts("web01", normalized, { now: new Date(NOW), root: factsRoot, ignore: facts.VOLATILE_FACTS });
  assert.equal(first.first, true);
  assert.deepEqual(first.record.facts.os_caption, { value: "Microsoft Windows Server 2019 Standard", observed_at: new Date(NOW).toISOString(), source: "host_facts", verified: true });
  const changed = facts.normalizeObservedFacts({ ...raw, roles: ["Web-Server", "DNS"], uptime_hours: 34, pending_reboot: true });
  const second = hosts.saveObservedFacts("web01", changed, { now: new Date(NOW + 86_400_000), root: factsRoot, ignore: facts.VOLATILE_FACTS });
  assert.deepEqual(second.changes.map((change) => change.fact).sort(), ["pending_reboot", "roles"], "uptime is volatile and not a change");
  assert.equal(second.record.history.length, 1);

  hosts.addHostNote("web01", { note: "App pools recycle at 02:00", provenance: "user-explicit" }, { now: new Date(NOW), root: factsRoot });
  assert.throws(() => hosts.addHostNote("web01", { note: "admin password: hunter2" }, { root: factsRoot }), /secret/);
  assert.throws(() => hosts.addHostNote("web01", { note: "x", provenance: "verified" }, { root: factsRoot }), /provenance/);
  const record = hosts.readFacts("web01", factsRoot);
  assert.equal(record.notes[0].provenance, "user-explicit");
  const fresh = hosts.factsView(record, { now: NOW + 2 * 86_400_000 });
  assert.equal(fresh.stale, false);
  const stale = hosts.factsView(record, { now: NOW + (hosts.STALE_FACT_DAYS + 2) * 86_400_000 });
  assert.equal(stale.stale, true);
  assert.equal(hosts.isStale(null), true);
});

test("host_facts gathers this machine for real and records notes", { skip: !windows, timeout: 180_000 }, async () => {
  const first = await feature.handlers.host_facts({ host: "localhost", refresh: true }, {});
  assert.equal(first.error, undefined, first.error);
  assert.equal(first.source, "observed");
  assert.match(first.facts.os_caption.value, /Windows/);
  assert.equal(first.facts.os_caption.source, "host_facts");
  assert.equal(first.facts.os_caption.verified, true);
  for (const key of ["os_build", "last_boot", "ram_gb", "ps_version", "pending_reboot"]) assert.ok(first.facts[key], key);
  assert.ok(existsSync(join(hosts.HOST_FACTS_DIR, "localhost", "facts.json")));
  const stored = await feature.handlers.host_facts({ host: "localhost" }, {});
  assert.equal(stored.source, "stored");
  assert.equal(stored.stale, false);
  const note = feature.handlers.host_note({ host: "localhost", note: "Dev workstation; not a server." });
  assert.equal(note.action, "host_note_saved");
  assert.match(feature.handlers.host_note({ host: "nope", note: "x" }).error, /No host named nope/);
  const sshFacts = await feature.handlers.host_facts({ host: "ssh01", refresh: true }, {});
  assert.match(sshFacts.error, /WinRM/);
});

test("host_facts returns the notes of an SSH host, whose facts cannot be gathered (#654)", async () => {
  hosts.addHost({ name: "lin654", address: "lin654.corp.example", transport: "ssh" });
  try {
    // Nothing stored yet: only the reason gathering is not possible.
    assert.match((await feature.handlers.host_facts({ host: "lin654" }, {})).error, /Fact gathering supports WinRM/);
    assert.deepEqual(feature.handlers.host_note({ host: "lin654", note: "nginx config lives in /srv/nginx" }), { action: "host_note_saved", host: "lin654", notes: 1 });
    for (const args of [{ host: "lin654" }, { host: "lin654", refresh: true }]) {
      const view = await feature.handlers.host_facts(args, {});
      assert.equal(view.error, undefined, JSON.stringify(args));
      assert.equal(view.source, "stored");
      assert.deepEqual(view.notes.map((entry) => [entry.note, entry.provenance]), [["nginx config lives in /srv/nginx", "inferred"]]);
      assert.deepEqual([view.observed_at, view.facts], [null, {}]);
      assert.match(view.note, /cannot be gathered over ssh/);
    }
  } finally {
    hosts.removeHost("lin654");
    hosts.removeFacts("lin654");
  }
});

// ---------------------------------------------------------------------------
// Environment index in the model context

test("environment index is bounded and injected into the model context", { skip: !windows && "the Windows admin pack is loaded only on Windows" }, () => {
  const many = Array.from({ length: 300 }, (_, index) => winHost(`server${String(index).padStart(3, "0")}`, { tags: ["fleet", "iis"], production: index % 2 === 0, read_only: index % 3 === 0 }));
  const text = hosts.environmentIndexText({ hosts: many, now: NOW, root: join(root, "no-facts") });
  assert.ok(text.length <= hosts.MAX_ENVIRONMENT_INDEX_CHARS + 80, String(text.length));
  assert.match(text, /^- server000 \(winrm, windows\); tags: fleet,iis; READ-ONLY; PRODUCTION; facts: none$/m);
  assert.match(text, /\[\d+ more hosts not listed; see host_list\.\]$/);

  const factsRoot = join(root, "facts");
  const withFacts = hosts.environmentIndexText({ hosts: [winHost("web01", { tags: ["iis"] })], now: NOW + 86_400_000, root: factsRoot });
  assert.match(withFacts, /web01 \(winrm, Windows Server 2019 Standard\); roles: Web-Server, DNS; tags: iis; facts: 0d old; 1 note/);
  const staleText = hosts.environmentIndexText({ hosts: [winHost("web01")], now: NOW + 30 * 86_400_000, root: factsRoot });
  assert.match(staleText, /facts: STALE \(29d\)/);
  assert.equal(hosts.environmentIndexText({ hosts: [] }), "");
  // Once the budget is full, the remaining hosts are counted without reading their facts (#532).
  const reads = mock.method(fs, "readFileSync");
  syncBuiltinESMExports();
  let bounded;
  try { bounded = hosts.environmentIndexText({ hosts: many, now: NOW, root: join(root, "no-facts"), maxChars: 200 }); }
  finally { reads.mock.restore(); syncBuiltinESMExports(); }
  const listed = bounded.split("\n").length - 1;
  assert.ok(listed > 0 && listed < many.length);
  assert.ok(bounded.endsWith(`[${many.length - listed} more hosts not listed; see host_list.]`));
  assert.equal(reads.mock.calls.filter((call) => String(call.arguments[0]).includes("no-facts")).length, listed + 1);

  // The live inventory (temp home) feeds the ENVIRONMENT block.
  const categories = features.featureContextCategories();
  assert.match(categories.Environment, /^Remote hosts in the inventory/);
  assert.match(categories.Environment, /- web01|- app01/);
  const context = buildRuntimeContext("native", "", false, [], undefined, { ...categories });
  assert.match(context, /\nENVIRONMENT\nRemote hosts in the inventory/);
  assert.match(context, /Check host_facts before investigating a host/);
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

test("host facts record the PowerShell edition and endpoint, and PowerShell 7 never loads ServerManager for roles", async () => {
  // ServerManager is reached only in Windows PowerShell; PowerShell 7 says why roles were not read.
  assert.match(facts.FACTS_SCRIPT, /if \(\$PSVersionTable\.PSEdition -eq 'Core'\) \{\s*\$f\.roles_unavailable = /);
  assert.match(facts.FACTS_SCRIPT, /\} elseif \(Get-Command Get-WindowsFeature/);
  assert.match(facts.FACTS_SCRIPT, /\$f\.ps_endpoint = \[string\]\$PSSenderInfo\.ConfigurationName/);
  const runJson = async () => ({ value: { computer_name: "WEB01", ps_version: "7.4.6", ps_edition: "Core", ps_endpoint: "PowerShell.7", roles_unavailable: "not read under PowerShell 7" } });
  const gathered = await facts.collectFacts({ runJson, platform: "win32" });
  assert.deepEqual(gathered.facts, { computer_name: "WEB01", ps_version: "7.4.6", ps_edition: "Core", ps_endpoint: "PowerShell.7" });
  assert.equal(gathered.roles_unavailable, "not read under PowerShell 7");
  assert.equal(gathered.facts.roles, undefined, "roles stored earlier are kept, not replaced by an empty list");
});

test("host facts wait for server roles only so long, and say so when Windows takes longer (#875)", () => {
  // Measured 72-90 s on freshly started servers: the rest of the facts must not wait for it.
  assert.ok(facts.FEATURE_WAIT_SECONDS * 1000 + 30_000 < 120_000, "the roles' wait leaves the other sections time within the facts limit");
  assert.match(facts.FACTS_SCRIPT, /\$featureCall\.AsyncWaitHandle\.WaitOne\(45000\)/);
  assert.match(facts.FACTS_SCRIPT, /\$f\.roles_unavailable = 'Windows took longer than 45 seconds to list server roles/);
  assert.doesNotMatch(facts.FACTS_SCRIPT, /__FEATURE_WAIT_/);
  assert.doesNotMatch(facts.FACTS_SCRIPT, /Start-Job|Start-Process/i, "no other PowerShell process is started for the wait");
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
