// The launcher's modes (src/cli.js): --version, --help, check, debug, and a
// first argument that names none of them. Each runs src/main.js in its own
// process with an empty home folder and no terminal attached.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { removeTreeSync } from "../src/core/remove-tree.js";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { USAGE, versionText } from "../src/cli-usage.js";
import { POWERSHELL_HOST } from "../src/constants.js";
import { DATA_DIR_LABEL, dataDir, dataDirLabel } from "../src/data-dir.js";
import { describeDebugPack, formatDebugPack, parseDebugPackFile, readDebugPackFile, powerShellFacts, PACK_BEGIN, DEBUG_USAGE } from "../src/debug.js";
import { sanitizeDiagnostic, NAME_FIELDS, NUMBER_FIELDS, ERROR_FIELDS } from "../src/diagnostics.js";

const repo = fileURLToPath(new URL("../", import.meta.url));
const mainJs = join(repo, "src", "main.js");

function folder(t, prefix = "edith-modes-") {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => removeTreeSync(directory, { maxRetries: 5, retryDelay: 200 }));
  return directory;
}

// Runs a script with Node.js: no input, and `home` as the home folder.
function run(home, script, args = [], env = {}) {
  return spawnSync(process.execPath, [script, ...args], { encoding: "utf8", timeout: 120_000, windowsHide: true, cwd: home,
    stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ORION_HOME: "", HOME: home, USERPROFILE: home, EDITH_LOG: "1", ...env } });
}

// The parent may already have moved its data folder. Help describes the
// child's empty home, where the host has not performed that move yet.
const usageAt = home => USAGE.replace(DATA_DIR_LABEL, dataDirLabel(dataDir({ home, env: {} }), { home }));

const lines = (text) => text.trim().split(/\r?\n/);
// --version's first line (src/cli-usage.js versionLine): "Orion 6.4.0" before
// 27, else the name people see and the stored version, such as "Orion 27.1
// (27.1.0)" or, in a checkout of a beta line, "Orion 27.1 dev (abc1234) (27.1.0-beta)".
const VERSION_LINE = /^Orion (?:\d+\.\d+\.\d+|\d+\.\d+\S* .*\(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?\))$/;

test("--version and --help print and end without opening the terminal interface or setup", (t) => {
  const home = folder(t);
  for (const argument of ["--version", "version", "-v"]) {
    const result = run(home, mainJs, [argument]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    const [name, commit, copy, node, ...rest] = lines(result.stdout);
    assert.match(name, VERSION_LINE);
    assert.match(commit, /^Commit:   ([0-9a-f]{7,40}, committed \d{4}-\d{2}-\d{2}|unknown)$/);
    assert.match(copy, /^Copy:     git checkout in .+ \(updated with git\)$/);
    assert.equal(node, `Node.js:  ${process.version}`);
    assert.deepEqual(rest, [], "nothing else is printed");
  }
  for (const argument of ["--help", "help", "-h"]) {
    const result = run(home, mainJs, [argument]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim().replace(/\r\n/g, "\n"), usageAt(home));
  }
  for (const mode of ["desktop", "scheduler", "run-job <id>", "check", "debug", "--version", "--help"]) assert.ok(USAGE.includes(`  ${mode} `), mode);
  assert.equal(existsSync(join(home, ".edith", "config")), false, "setup did not run");
});

test("a first argument that names no mode prints the usage and exits with 2", (t) => {
  const home = folder(t);
  for (const argument of ["bogus", "--verison", "Desktop", ""]) {
    const result = run(home, mainJs, [argument]);
    assert.equal(result.status, 2, argument);
    assert.equal(result.stdout, "", "the terminal interface did not start");
    assert.ok(result.stderr.startsWith(`Orion: unknown mode "${argument}".`), result.stderr);
    assert.ok(result.stderr.replace(/\r\n/g, "\n").includes(usageAt(home)));
  }
  // What was typed is echoed as printable characters only.
  const odd = run(home, mainJs, ["\u001b[31mred"]);
  assert.equal(odd.status, 2);
  assert.ok(odd.stderr.startsWith('Orion: unknown mode "?[31mred".'), odd.stderr);
  assert.equal(existsSync(join(home, ".edith", "config")), false);
});

// #625: a line meant for the background scheduler ended up in the terminal
// interface's start and threw "daemon is not defined" before the agent
// started. Nothing else runs this mode, so this starts it for real: the
// connection is already set (no setup questions), its input is at its end.
test("no argument starts the terminal interface, which runs until its input ends", (t) => {
  const home = folder(t);
  const result = run(home, mainJs, [], { API_URL: "https://fixture.invalid/v1", API_KEY: "fixture-not-a-secret", MODEL: "fixture", TOOL_MODE: "native",
    ORION_CLASSIC_CLI: "1" });
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stderr, /^Orion: /m, "no start or shutdown failure");
  // The splash, shown once the agent has started, names the model in use.
  assert.match(result.stdout, /fixture · native tools/, "the agent started");
  const debug = join(home, ".edith", "debug");
  assert.deepEqual(existsSync(debug) ? readdirSync(debug) : [], [], "no incident was reported");
  assert.equal(existsSync(join(home, ".edith", "scheduler.lock")), false, "its scheduler let go of the lock");
});

test("check runs the desktop runtime check, and launch.js --check keeps working", (t) => {
  const home = folder(t);
  // This Node.js stands in for the runtime: it starts and answers --version.
  const env = { EDITH_ELECTRON_PATH: process.execPath };
  const started = /^Desktop runtime v\d+\.\d+\.\d+ starts: /;
  const mode = run(home, mainJs, ["check"], env);
  assert.equal(mode.status, 0, mode.stderr);
  assert.match(mode.stdout, started);
  assert.match(mode.stderr, /Orion: starting the desktop runtime/);
  const launchJs = join(repo, "src", "desktop", "launch.js");
  for (const args of [["--check"], ["--check", "--every-percent"], ["--check", "--runtime-dir", join(home, "runtime"), "--every-percent"]]) {
    const flag = run(home, launchJs, args, env);
    assert.equal(flag.status, 0, flag.stderr);
    assert.match(flag.stdout, started);
  }
  for (const [script, args] of [[mainJs, ["check", "--runtime-dir"]], [launchJs, ["--check", "--runtime-dir"]]]) {
    const missing = run(home, script, args, env);
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /Orion: --runtime-dir needs a folder\./);
  }
  const refused = run(home, mainJs, ["check"], { EDITH_ELECTRON_PATH: join(home, "no-electron") });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /Orion: EDITH_ELECTRON_PATH does not point to an Electron executable/);
});

test("debug saves a pack, lists it, prints it and reads it back in plain text", (t) => {
  const home = folder(t);
  const saved = run(home, mainJs, ["debug"]);
  assert.equal(saved.status, 0, saved.stderr);
  assert.equal(saved.stdout, "");
  const path = /^Debug pack saved: (.+)$/m.exec(saved.stderr)?.[1].trim();
  assert.ok(path && existsSync(path), saved.stderr);
  assert.ok(path.startsWith(join(home, ".edith", "debug")));

  const listed = run(home, mainJs, ["debug", "--list"]);
  assert.ok(listed.stdout.includes(`manual  ${path}`), listed.stdout);
  const latest = run(home, mainJs, ["debug", "--latest"]);
  assert.equal(latest.stdout, readFileSync(path, "utf8"));
  assert.ok(latest.stdout.includes(PACK_BEGIN));

  const version = JSON.parse(readFileSync(join(repo, "package.json"), "utf8")).version;
  for (const args of [["debug", "--read"], ["debug", "--read", path], ["debug", "--read", path, "--events", "5"], ["debug", "--events", "5", "--read"]]) {
    const read = run(home, mainJs, args);
    assert.equal(read.status, 0, read.stderr);
    const text = lines(read.stdout);
    assert.equal(text[0], path);
    assert.equal(text[1], "Orion debug pack (orion-debug-v3)");
    assert.ok(text.includes(`Version:   Orion ${version}, terminal interface, run ${parseDebugPackFile(readFileSync(path, "utf8")).run}`), read.stdout);
    assert.ok(text.includes("Trigger:   manual"));
    assert.ok(text.some((line) => line.startsWith("Scope:     Metadata only.")));
    assert.equal(read.stdout.includes(PACK_BEGIN), false, "the encoded pack is not printed");
  }
  // npm run debug stays: src/debug.js run directly takes the same options.
  const direct = run(home, join(repo, "src", "debug.js"), ["--read", path]);
  assert.equal(direct.status, 0, direct.stderr);
  assert.equal(lines(direct.stdout)[1], "Orion debug pack (orion-debug-v3)");
  const printed = run(home, mainJs, ["debug", "--print"]);
  assert.ok(printed.stdout.includes(PACK_BEGIN));
  assert.equal(readdirSync(join(home, ".edith", "debug")).length, 2);
});

test("debug says what is wrong with its options and files, and exits with 2 or 1", (t) => {
  const home = folder(t);
  const unknown = run(home, mainJs, ["debug", "--wat"]);
  assert.equal(unknown.status, 2);
  assert.ok(unknown.stderr.replace(/\r\n/g, "\n").startsWith(`Unknown debug option: --wat\n\n${DEBUG_USAGE}`), unknown.stderr);
  assert.equal(run(home, mainJs, ["debug", "--read", "x", "--events", "many"]).status, 2);
  assert.equal(run(home, mainJs, ["debug", "--help"]).stdout.trim().replace(/\r\n/g, "\n"), DEBUG_USAGE);
  const empty = run(home, mainJs, ["debug", "--read"]);
  assert.equal(empty.status, 1);
  assert.match(empty.stderr, /^No debug packs in /);
  const missing = run(home, mainJs, ["debug", "--read", join(home, "missing.txt")]);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /^No such file: /);
  writeFileSync(join(home, "notes.txt"), "just some text");
  const other = run(home, mainJs, ["debug", "--read", join(home, "notes.txt")]);
  assert.equal(other.status, 1);
  assert.match(other.stderr, /^That file does not hold a readable Orion debug pack\./);
  assert.equal(existsSync(join(home, ".edith", "debug")), false, "a refused command saves no pack");
});

// --- The reader ---------------------------------------------------------------

function incidentPack() {
  return {
    schema: "edith-debug-v2", created_at: "2026-11-26T02:00:05.000Z", version: "5.2.2", run: "abc123", trigger: "incident", interface: "desktop",
    incident: { kind: "request_failed", phase: "turn", error: { name: "APIError", failure: "server_error", fingerprint: "0123456789abcdef", status: 500,
      frames: ["at step (src/agent.js:10:4)", "at run (<external>:1:2)"] } },
    system: { node: "v22.14.0", electron: "44.4.5", platform: "win32", arch: "x64", os_release: "10.0.26100", cpus: 8, total_memory_mb: 16000, free_memory_mb: 4000 },
    process: { uptime_s: 120, rss_mb: 300, heap_used_mb: 90 },
    config_readable: true,
    settings: { endpoint: { protocol: "https:", loopback: false, openai: false }, api_key_present: true, model_configured: true, search_api_key_present: false,
      TOOL_MODE: "bridge", MAX_TOOL_ROUNDS: 40 },
    edith_dir: { sessions: 12, memories: 3, logs: { files: 2, bytes: 4000, oldest: "2026-11-25", newest: "2026-11-26" } },
    cua: { version: "0.28.2", state: { driver: "not_started" } },
    powershell: { supported_platform: true, version: "5.1.26100.1" },
    agent: { active_request: { id: 7, kind: "user", elapsed_ms: 9000, rounds: 2, tool_calls: 3, failures: 1 }, compactions: 0, tool_mode: "bridge", messages: 14,
      tool_timeline: [{ at: "2026-11-26T02:00:01.000Z", tool: "read_file", ok: true, duration_ms: 12 },
        { at: "2026-11-26T02:00:03.000Z", tool: "browser", action: "click", ok: false, duration_ms: 3000, failure: "timeout" }] },
    sources: { "package.json": "aaaa", "src/agent.js": "bbbb" },
    recent_log: Array.from({ length: 50 }, (_, index) => ({ at: `2026-11-26T02:00:${String(index % 60).padStart(2, "0")}.000Z`, event: "tool_finished", tool: `tool${index}`, ok: true, duration_ms: index })),
    scope: "Metadata only.",
  };
}

test("the reader shows the version, the incident with its frames, settings flags, the tool timeline and the last events", () => {
  const text = describeDebugPack(incidentPack());
  for (const line of [
    "Orion debug pack (edith-debug-v2)",
    "Created:   2026-11-26T02:00:05.000Z",
    "Version:   Orion 5.2.2, desktop interface, run abc123",
    "Trigger:   incident: request_failed (while: turn)",
    "Error:     APIError, category server_error, fingerprint 0123456789abcdef, HTTP status 500",
    "  at step (src/agent.js:10:4)",
    "System:    win32 x64, OS 10.0.26100, Node.js v22.14.0, Electron 44.4.5, 8 CPUs, 16000 MB memory (4000 MB free)",
    "Settings:  endpoint https: another host; API key saved: yes; model chosen: yes; search key saved: no; MAX_TOOL_ROUNDS=40, TOOL_MODE=bridge",
    "Stored:    12 sessions, 3 memories, 2 log files (4 kB)",
    "Cua:       driver 0.28.2, not started",
    "PowerShell: 5.1.26100.1",
    "Agent:     request 7 (user): 2 rounds, 3 tool calls, 1 failed, running 9 s; tool mode bridge, messages 14, compactions 0",
    "  02:00:01  read_file                    ok      12 ms",
    "  02:00:03  browser click                FAILED  3000 ms  timeout",
    "Events:    50 in the pack; the last 30, oldest first:",
    "  02:00:49  tool_finished  tool=tool49 ok=true duration_ms=49",
    "Sources:   2 files hashed (compare with a release to see local changes)",
    "Scope:     Metadata only.",
  ]) assert.ok(text.split("\n").includes(line), `missing: ${line}\n${text}`);
  assert.equal(text.includes("tool=tool19 "), false, "only the last 30 events by default");
  assert.ok(describeDebugPack(incidentPack(), { events: 5 }).includes("the last 5, oldest first:"));
  assert.ok(describeDebugPack(incidentPack(), { events: 0 }).split("\n").includes("Events:    50 in the pack"));
  // It reads what a real pack file holds.
  assert.equal(describeDebugPack(parseDebugPackFile(formatDebugPack(incidentPack()))), text);
});

// Which PowerShell Orion uses, and which of the two is installed. Packs
// from before PowerShell 7 had only the version.
test("the reader shows the PowerShell edition, its version and which PowerShells are installed", () => {
  const line = (powershell) => describeDebugPack({ ...incidentPack(), powershell }).split("\n").find((text) => text.startsWith("PowerShell: "));
  assert.equal(line({ supported_platform: true, edition: "core", version: "7.4.6", pwsh_installed: true, windows_powershell_installed: false }),
    "PowerShell: 7.4.6 (PowerShell 7); pwsh.exe present, powershell.exe absent");
  assert.equal(line({ supported_platform: true, edition: "desktop", version: "5.1.26100.1", pwsh_installed: false, windows_powershell_installed: true }),
    "PowerShell: 5.1.26100.1 (Windows PowerShell 5.1); pwsh.exe absent, powershell.exe present");
  assert.equal(line({ supported_platform: true, edition: "desktop", failure: "not_installed", pwsh_installed: false, windows_powershell_installed: false }),
    "PowerShell: not installed (Windows PowerShell 5.1); pwsh.exe absent, powershell.exe absent");
  assert.equal(line({ supported_platform: true, edition: "core", failure: "timeout", pwsh_installed: true, windows_powershell_installed: true }),
    "PowerShell: could not be started (timeout) (PowerShell 7); pwsh.exe present, powershell.exe present");
  assert.equal(line({ supported_platform: true, version: "5.1.26100.1" }), "PowerShell: 5.1.26100.1");
  assert.equal(line({ supported_platform: false }), undefined);
});

test("diagnostics use the same resolved PowerShell as the shell tools", async () => {
  const calls = [];
  const facts = await powerShellFacts({ run: async path => { calls.push(path); return { stdout: "5.1.0" }; } });
  assert.equal(facts.edition, POWERSHELL_HOST.edition);
  assert.deepEqual(calls, POWERSHELL_HOST.installed ? [POWERSHELL_HOST.path] : []);
});

test("a debug pack starts the resolver's PowerShell by full path and keeps only its version", async () => {
  const env = { SystemRoot: "C:\\Windows", ProgramFiles: "C:\\Program Files", API_KEY: "sk-DO-NOT-PASS" };
  const pwsh = "C:\\Program Files\\PowerShell\\7\\pwsh.exe";
  const host = { edition: "core", path: pwsh, installed: true };
  const calls = [];
  const run = (reply) => async (file, args, options) => { calls.push({ file, args, options }); if (reply instanceof Error) throw reply; return { stdout: reply }; };
  const facts = await powerShellFacts({ host, env, exists: (path) => path === pwsh, run: run("7.4.6\r\n") });
  assert.deepEqual(facts, { supported_platform: true, edition: "core", pwsh_installed: true, windows_powershell_installed: false, version: "7.4.6" });
  assert.equal(calls[0].file, pwsh);
  assert.ok(calls[0].options.timeout >= 20_000, "PowerShell 7 starts slower than 5.1");
  assert.equal(calls[0].options.env.API_KEY, undefined);
  assert.equal(calls[0].options.env.POWERSHELL_TELEMETRY_OPTOUT, "1");
  assert.equal((await powerShellFacts({ host, env, exists: () => true, run: run("C:\\Users\\someone said hello") })).version, "unknown");
  assert.equal((await powerShellFacts({ host, env, exists: () => true, run: run("7.5.0-preview.3") })).version, "7.5.0-preview.3");
  assert.equal((await powerShellFacts({ host, env, exists: () => true, run: run(Object.assign(new Error("x"), { code: "ENOENT" })) })).version, undefined);
  calls.length = 0;
  const missing = await powerShellFacts({ host: { edition: "desktop", path: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", installed: false },
    env, exists: () => false, run: run("5.1") });
  assert.deepEqual(missing, { supported_platform: true, edition: "desktop", pwsh_installed: false, windows_powershell_installed: false, failure: "not_installed" });
  assert.equal(calls.length, 0, "nothing is started when no PowerShell is installed");
});

test("the reader prints a pack from anyone as bounded plain lines and shows nothing a pack is not built from", () => {
  const pack = incidentPack();
  pack.version = "5.2.2\u001b[2J\u001b[31m\nInjected: line";
  pack.incident.error.frames = Array.from({ length: 500 }, (_, index) => `at f${index} (${"x".repeat(1000)})`);
  pack.agent.tool_timeline = Array.from({ length: 5000 }, () => ({ at: "2026-11-26T02:00:01.000Z", tool: "t".repeat(500), ok: false, failure: "f".repeat(500) }));
  pack.recent_log = Array.from({ length: 5000 }, () => ({ at: "x", event: "e".repeat(500), tool: "\u0007bell", args: { text: "tool-argument-DO-NOT-SHOW" }, content: "page-text-DO-NOT-SHOW" }));
  pack.conversation = ["conversation-DO-NOT-SHOW"];
  pack.settings.API_KEY = "key-DO-NOT-SHOW";
  pack.edith_dir.secret_count = 7;
  const text = describeDebugPack(pack, { events: 100000 });
  assert.equal(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/.test(text), false, "no control characters");
  const all = text.split("\n");
  assert.ok(all.length < 25 + 40 + 400 + 30, `${all.length} lines`);
  assert.ok(all.every((line) => line.length <= 1200), "no line is unbounded");
  assert.equal(all.filter((line) => line.startsWith("Injected")).length, 0, "a value cannot start a line of its own");
  for (const hidden of ["tool-argument-DO-NOT-SHOW", "page-text-DO-NOT-SHOW", "conversation-DO-NOT-SHOW", "API_KEY", "key-DO-NOT", "secret"]) assert.equal(text.includes(hidden), false, hidden);
  for (const notAPack of [null, "text", {}, { schema: "something-else" }]) assert.throws(() => describeDebugPack(notAPack), /not an Orion debug pack/);
});

test("the reader shows every field an event is recorded with, and a source is only ever one word (#473)", () => {
  const pack = incidentPack();
  const event = { at: "2026-11-26T02:00:01.000Z", event: "model_reply" };
  for (const key of NAME_FIELDS) event[key] = "name";
  for (const key of NUMBER_FIELDS) event[key] = 7;
  for (const key of ERROR_FIELDS) event[key] = "other";
  pack.recent_log = [event];
  const line = describeDebugPack(pack).split("\n").find((text) => text.includes("model_reply"));
  for (const key of ["cached_tokens", "reasoning_tokens", "chars_before", "chars_after", "retries", "items", "cost_microusd", "failure", "error_fingerprint"]) {
    assert.ok(line.includes(` ${key}=`), key);
  }
  assert.ok(line.length <= 1100, "the line stays bounded");
  // A custom tool can return any source; only a plain word is recorded.
  for (const source of ["https://intranet/hr/reviews", "/home/me/payroll.csv", "C:/Users/me/x", "intranet.example"]) {
    assert.equal(sanitizeDiagnostic("tool_finished", { tool: "my_tool", source }).source, undefined, source);
  }
  assert.equal(sanitizeDiagnostic("tool_finished", { tool: "computer", source: "cua" }).source, "cua");
  assert.equal(sanitizeDiagnostic("cua", { tool: "mcp:server/tool" }).tool, "mcp:server/tool", "other names keep their pattern");
});

test("a file that is too large or not a pack is refused with a plain message", (t) => {
  const directory = folder(t);
  writeFileSync(join(directory, "big.txt"), Buffer.alloc(16_000_001, 65));
  assert.throws(() => readDebugPackFile(join(directory, "big.txt")), /too large to be a debug pack/);
  writeFileSync(join(directory, "broken.txt"), `${PACK_BEGIN}\nnot base64 gzip\n-----END EDITH DEBUG PACK-----\n`);
  assert.throws(() => readDebugPackFile(join(directory, "broken.txt")), /does not hold a readable Orion debug pack/);
  assert.throws(() => readDebugPackFile(join(directory, "missing.txt")), /No such file/);
});

test("--version describes a git checkout and an installed copy", (t) => {
  const [name, ...rest] = versionText(repo).split("\n");
  assert.match(name, VERSION_LINE);
  assert.match(rest.join("\n"), /^Commit:   .+\nCopy:     git checkout in .+\nNode\.js:  v/);
  const installed = join(folder(t), "EDITH");
  mkdirSync(join(installed, "versions"), { recursive: true });
  writeFileSync(join(installed, "package.json"), JSON.stringify({ version: "5.0.0" }));
  assert.match(versionText(installed), /^Orion 5\.0\.0\nCommit:   unknown\nCopy:     .+ \(no release information: /);
  writeFileSync(join(installed, "release.json"), JSON.stringify({ version: "5.0.1", commit: "abcdef1234567", releasedAt: "2026-11-20T10:00:00.000Z" }));
  writeFileSync(join(installed, "versions", "active.json"), JSON.stringify({ channel: "beta", stable: null, beta: null }));
  assert.deepEqual(versionText(installed).split("\n").slice(0, 3),
    ["Orion 5.0.1", "Commit:   abcdef1234567, released 2026-11-20", `Copy:     installed in ${installed}, beta channel`]);
});

// --- Through the launcher of an installed copy ---------------------------------

// An install folder (an old release with its launcher) whose active release,
// under versions/, is this source tree stamped as 9.9.9.
function installedCopyWithUpdate(t) {
  const parent = mkdtempSync(join(tmpdir(), "edith-modes-install-"));
  const root = join(parent, "EDITH");
  const commit = "abcdef1234567";
  const release = join(root, "versions", commit);
  // The link to this checkout's node_modules is removed by itself, before
  // the folder that holds it: cleanup must never reach through it.
  t.after(() => {
    try { unlinkSync(join(release, "node_modules")); } catch { /* never made */ }
    if (!existsSync(join(release, "node_modules"))) removeTreeSync(parent, { maxRetries: 5, retryDelay: 200 });
  });
  mkdirSync(join(root, "src", "update"), { recursive: true });
  for (const file of ["main.js", "entry-point.js", "data-dir.js", join("update", "versions.js"), join("update", "boot-guard.js")]) cpSync(join(repo, "src", file), join(root, "src", file));
  writeFileSync(join(root, "src", "cli.js"), "export function runCli(argv) { console.log(`install folder ${argv[2]}`); }\n");
  writeFileSync(join(root, "package.json"), JSON.stringify({ type: "module", version: "5.0.0" }));
  writeFileSync(join(root, "release.json"), JSON.stringify({ version: "5.0.0", commit: "1111111aaaaaa", releasedAt: "2026-11-01T10:00:00.000Z", channel: "stable" }));
  cpSync(join(repo, "src"), join(release, "src"), { recursive: true, filter: (source) => basename(source) !== "dist" });
  writeFileSync(join(release, "package.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(repo, "package.json"), "utf8")), version: "9.9.9" }));
  writeFileSync(join(release, "release.json"), JSON.stringify({ version: "9.9.9", commit, releasedAt: "2026-11-25T10:00:00.000Z", channel: "beta" }));
  writeFileSync(join(release, ".complete"), "");
  symlinkSync(join(repo, "node_modules"), join(release, "node_modules"), process.platform === "win32" ? "junction" : "dir");
  writeFileSync(join(root, "versions", "active.json"), JSON.stringify({ channel: "beta", stable: null, beta: commit }));
  return { root, release };
}

test("in an installed copy with an active update, the modes speak for the active release", (t) => {
  const { root, release } = installedCopyWithUpdate(t);
  const home = folder(t);
  const launcher = join(root, "src", "main.js");

  const version = run(home, launcher, ["--version"]);
  assert.equal(version.status, 0, version.stderr);
  const [name, commit, copy, running] = lines(version.stdout);
  assert.equal(name, "Orion 9.9.9");
  assert.equal(commit, "Commit:   abcdef1234567, released 2026-11-25");
  assert.match(copy, /^Copy:     installed in .+EDITH, beta channel$/);
  assert.ok(running.startsWith("Release:  running from ") && running.endsWith(join("versions", "abcdef1234567")), running);

  // A pack saved through the launcher names the active release, not the install folder's 5.0.0.
  const saved = run(home, launcher, ["debug"]);
  assert.equal(saved.status, 0, saved.stderr);
  const path = /^Debug pack saved: (.+)$/m.exec(saved.stderr)?.[1].trim();
  const pack = parseDebugPackFile(readFileSync(path, "utf8"));
  assert.equal(pack.version, "9.9.9");
  assert.equal(pack.sources["package.json"].length, 16);
  assert.ok(pack.sources["src/cli.js"], "the hashed sources are the active release's");
  const read = run(home, launcher, ["debug", "--read"]);
  assert.match(read.stdout, /^Version:   Orion 9\.9\.9, terminal interface, run /m);

  const unknown = run(home, launcher, ["bogus"]);
  assert.equal(unknown.status, 2);
  assert.equal(unknown.stdout, "", "neither the terminal interface nor the install folder's copy started");
  assert.equal(existsSync(join(release, "src", "cli.js")), true);
});
