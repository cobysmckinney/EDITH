import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// Isolated home: debug packs and the event log are written below it.
const home = mkdtempSync(join(tmpdir(), "edith-debug-"));
// The stack frame tests: Wingman's own folder, and a folder outside it.
const root = fileURLToPath(new URL("../", import.meta.url));
const fixture = home;
process.env.HOME = home; process.env.USERPROFILE = home; process.env.EDITH_LOG = "1";
const { safeConfig, encodeDebugPack, decodeDebugPack, collectDebugPack, buildDebugPack, formatDebugPack, parseDebugPackFile,
  saveDebugPack, listDebugPacks, safeStackFrames, setDebugStateProvider } = await import("../src/debug.js");
const { recordDiagnostic, diagnosticEvents } = await import("../src/diagnostics.js");
const { reportIncident } = await import("../src/incidents.js");
const { readRecentEvents } = await import("../src/event-log.js");
test.after(() => rmSync(home, { recursive: true, force: true }));

test("configuration diagnostics exclude credentials, endpoint paths and arbitrary settings", () => {
  const safe = safeConfig("API_KEY=secret-key\nAPI_URL=https://user:password@example.com/private?token=secret\nMODEL=private-model\nARBITRARY=private-value\nSEARCH_API_KEY=secret-search\nSEARCH_PROVIDER=brave\nMAX_CONTEXT_CHARS=300000");
  assert.equal(safe.api_key_present, true);
  assert.equal(safe.search_api_key_present, true);
  assert.equal(safe.SEARCH_PROVIDER, "brave");
  assert.equal(safe.MAX_CONTEXT_CHARS, 300000);
  assert.equal(safe.endpoint.protocol, "https:");
  assert.doesNotMatch(JSON.stringify(safe), /secret|password|private|example.com/);
});

test("diagnostic events retain failure categories without arguments or error payloads", () => {
  recordDiagnostic("test_failure", { tool: "computer", action: "click", error: "ECONNREFUSED secret-key https://private", args: { password: "secret" }, content: "private" });
  const event = diagnosticEvents().at(-1);
  assert.equal(event.failure, "connection_refused");
  assert.equal(event.tool, "computer");
  assert.doesNotMatch(JSON.stringify(event), /secret|private|args|content/);
});

test("UIA diagnostics classify the warning and retain only its source location", () => {
  recordDiagnostic("uia_failure", { script_line: 1042, error: "UI Automation failed for this window: private content",
    script: "private script", args: { text: "private" } });
  const event = diagnosticEvents().at(-1);
  assert.equal(event.failure, "uia_failure");
  assert.equal(event.script_line, 1042);
  assert.doesNotMatch(JSON.stringify(event), /private|args/);
});

test("diagnostic events are appended to the persistent event log", () => {
  recordDiagnostic("log_probe", { tool: "read_file", duration_ms: 12 });
  const logged = readRecentEvents(50).filter((entry) => entry.event === "log_probe");
  assert.equal(logged.length, 1);
  assert.equal(logged[0].duration_ms, 12);
  assert.ok(logged[0].run);
});

test("debug packs round-trip and snapshots include source/runtime diagnostics", async () => {
  const pack = await collectDebugPack({ probeCua: false });
  const decoded = decodeDebugPack(encodeDebugPack(pack));
  assert.deepEqual(decoded, JSON.parse(JSON.stringify(pack)));
  assert.equal(decoded.schema, "edith-debug-v2");
  assert.ok(decoded.sources["src/computer.js"]);
  assert.equal(decoded.interface, "terminal");
  assert.ok(decoded.recent_log.length > 0);
  assert.ok(Number.isInteger(decoded.edith_dir.sessions));
  assert.deepEqual(parseDebugPackFile(formatDebugPack(pack)), decoded);
});

test("stack frames keep Wingman-relative locations and drop the error message and outside paths", () => {
  const error = new Error("secret message");
  error.stack = "Error: secret message\n    at run (/home/someone/private/app.js:1:2)\n    at step (" + join(process.cwd(), "src", "agent.js") + ":10:4)";
  const frames = safeStackFrames(error);
  assert.deepEqual(frames, ["at run (<external>:1:2)", "at step (src/agent.js:10:4)"]);
});

test("incidents save a debug pack in ~/.edith/debug with agent state, and are throttled per kind", () => {
  setDebugStateProvider(() => ({ active_request: { id: 3 }, tool_timeline: [{ tool: "read_file", ok: false }] }));
  const path = reportIncident("request_failed", { error: new Error("API Error: 500 private body"), phase: "turn" });
  assert.ok(path && path.startsWith(join(home, ".edith", "debug")));
  const pack = parseDebugPackFile(readFileSync(path, "utf8"));
  assert.equal(pack.trigger, "incident");
  assert.equal(pack.incident.kind, "request_failed");
  assert.equal(pack.incident.error.failure, "server_error");
  assert.equal(pack.agent.active_request.id, 3);
  assert.doesNotMatch(JSON.stringify(pack), /private body/);
  assert.equal(reportIncident("request_failed", { error: new Error("again") }), null);
  assert.equal(listDebugPacks()[0].kind, "request_failed");
  setDebugStateProvider(null);
});

test("synthetic debug pack excludes credentials, page text, conversation and tool arguments", () => {
  const secrets = ['synthetic-api-key-DO-NOT-EXPORT', 'synthetic-page-DO-NOT-EXPORT',
    'synthetic-conversation-DO-NOT-EXPORT', 'synthetic-tool-arg-DO-NOT-EXPORT'];
  recordDiagnostic('synthetic_probe', { tool: 'computer', args: { text: secrets[3] },
    content: secrets[1], error: new Error(secrets.join(' ')) });
  setDebugStateProvider(() => ({ active_request: { id: 3 }, tool_timeline: [{ tool: 'computer', ok: false }] }));
  const pack = parseDebugPackFile(formatDebugPack(buildDebugPack({ incident: {
    kind: 'request_failed', phase: secrets[2], error: new Error(secrets[0]),
  } })));
  setDebugStateProvider(null);
  const serialized = JSON.stringify(pack);
  for (const secret of secrets) assert.equal(serialized.includes(secret), false, `Leaked ${secret}`);
  assert.equal(pack.incident.phase, undefined);
  assert.equal(pack.incident.error.failure, 'other');
  assert.equal(pack.agent.active_request.id, 3);
});

test("manual packs are listed newest first and bounded", () => {
  for (let index = 0; index < 3; index++) saveDebugPack({ ...buildDebugPack(), created_at: `2026-01-0${index + 1}T00:00:00.000Z` });
  const packs = listDebugPacks();
  assert.ok(packs.length >= 4);
  assert.ok(readdirSync(join(home, ".edith", "debug")).length <= 40);
});

test("a saved pack's text is read by its listed name, never by a path", async () => {
  const { savedDebugPackText } = await import("../src/debug.js");
  const { writeFileSync } = await import("node:fs");
  const path = saveDebugPack({ ...buildDebugPack(), created_at: "2026-02-01T00:00:00.000Z" });
  const name = path.split(/[\\/]/).pop();
  const contents = savedDebugPackText(name, "contents");
  assert.match(contents, /Events:/);
  assert.doesNotMatch(contents, /BEGIN EDITH DEBUG PACK/);
  const file = savedDebugPackText(name, "file");
  assert.equal(file, readFileSync(path, "utf8"));
  for (const bad of ["../config", join(home, ".edith", "debug", name), "edith-debug-x/../../config.txt", 42, null]) {
    assert.throws(() => savedDebugPackText(bad, "contents"), /Unknown debug pack/);
  }
  assert.throws(() => savedDebugPackText("edith-debug-missing-manual.txt"), /no longer saved/);
  assert.throws(() => savedDebugPackText(name, "path"), /contents or its file/);
  // A file with a pack's name that holds no pack is refused, not shown.
  writeFileSync(join(home, ".edith", "debug", "edith-debug-2099-manual.txt"), "not a pack");
  assert.throws(() => savedDebugPackText("edith-debug-2099-manual.txt", "file"), /readable Wingman debug pack/);
  assert.throws(() => savedDebugPackText("edith-debug-2099-manual.txt", "contents"), /readable Wingman debug pack/);
});

test("a debug pack sends this run's events once: in recent_log while the file log is written", async () => {
  recordDiagnostic("dedupe_probe", { tool: "read_file" });
  const pack = await collectDebugPack({ probeCua: false });
  assert.equal(pack.events, undefined);
  assert.ok(pack.recent_log.some((entry) => entry.event === "dedupe_probe"));
  const previous = process.env.EDITH_LOG;
  process.env.EDITH_LOG = "0";
  try {
    const offline = await collectDebugPack({ probeCua: false });
    assert.ok(offline.events.some((entry) => entry.event === "dedupe_probe"));
  } finally { process.env.EDITH_LOG = previous; }
});

test("debug packs keep only real stack frames and read config lines with spaces", () => {
  const error = new Error("x");
  error.stack = "Error: Command failed\nat line 1 the password is hunter2\n    at real (C:\\Users\\John (Admin)\\proj\\x.js:10:5)";
  const frames = safeStackFrames(error);
  assert.equal(frames.length, 1);
  assert.ok(!frames[0].includes("hunter2") && !frames[0].includes("John"), frames[0]);
  assert.equal(safeConfig("API_KEY = abc\nAPI_URL = https://api.openai.com/v1\n").api_key_present, true);
});

test('collectDebugPack reports Cua state without initializing the driver', async () => {
  const pack = await collectDebugPack();
  assert.equal(typeof pack.cua.state.driver, 'string');
  assert.equal(pack.cua.failure, undefined);
  assert.equal(pack.cua.available, undefined);
});

test('file:// stack frames with percent-encoded spaces map to Wingman-relative paths', () => {
  const inside = pathToFileURL(join(root, 'src', 'dir with space', 'tool.js')).href;
  const outside = pathToFileURL(join(fixture, 'private dir', 'app.js')).href;
  assert.match(inside, /%20/);
  const error = new Error('secret');
  error.stack = `Error: secret\n    at run (${inside}:12:5)\n    at ${pathToFileURL(join(root, 'src', 'agent.js')).href}:3:1\n    at other (${outside}:1:2)`;
  assert.deepEqual(safeStackFrames(error), ['at run (src/dir with space/tool.js:12:5)', 'at src/agent.js:3:1', 'at other (<external>:1:2)']);
});
