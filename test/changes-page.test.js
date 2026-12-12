// The desktop Changes page: the read-only record views in src/changes.js,
// src/desktop/changes-data.js and the renderer helpers in
// src/desktop/renderer/changes-view.js. Records are written by hand under a
// temp HOME, so nothing here runs PowerShell or touches the system.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const fixture = mkdtempSync(join(tmpdir(), "edith-changes-page-"));
const home = join(fixture, "home");
mkdirSync(home);
const realEnv = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
process.env.HOME = home; process.env.USERPROFILE = home;
const { CHANGES_DIR } = await import("../src/constants.js");
const changes = await import("../src/changes.js");
const records = await import("../src/change-records.js");
const data = await import("../src/desktop/changes-data.js");
const desktopData = await import("../src/desktop/data.js");
const view = await import("../src/desktop/renderer/changes-view.js");
const { navLayout } = await import("../src/desktop/renderer/nav-view.js");
const { TOOL_DEFINITIONS } = await import("../src/tool-definitions.js");
for (const [key, value] of Object.entries(realEnv)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }

after(() => rmSync(fixture, { recursive: true, force: true }));

const windows = process.platform === "win32";
const source = (path) => readFileSync(new URL(path, import.meta.url), "utf8");

function writeRecord(fields, { scripts = {}, diff = null } = {}) {
  const record = {
    title: "A change", reason: "test", host: "localhost", status: "planned", requires_admin: false,
    created_at: "2026-11-20T10:00:00.000Z", updated_at: "2026-11-20T10:00:00.000Z",
    targets: [{ index: 0, type: "registry", path: "HKCU:\\Software\\X", label: "registry HKCU:\\Software\\X" }],
    scripts: { apply: "scripts/apply.ps1", verify: "scripts/verify.ps1", rollback: scripts.rollback ? "scripts/rollback.ps1" : null },
    snapshots: {}, history: [{ at: "2026-11-20T10:00:00.000Z", event: "planned", status: "planned" }],
    ...fields,
  };
  const dir = join(CHANGES_DIR, record.id);
  mkdirSync(join(dir, "scripts"), { recursive: true });
  writeFileSync(join(dir, "change.json"), JSON.stringify(record));
  writeFileSync(join(dir, "scripts", "apply.ps1"), scripts.apply ?? "Set-ItemProperty -Path HKCU:\\Software\\X -Name Mode -Value 2");
  writeFileSync(join(dir, "scripts", "verify.ps1"), scripts.verify ?? "exit 0");
  if (scripts.rollback) writeFileSync(join(dir, "scripts", "rollback.ps1"), scripts.rollback);
  if (diff) writeFileSync(join(dir, "diff.json"), JSON.stringify(diff));
  return record;
}

const longApply = Array.from({ length: 90 }, (_, index) => `Write-Output ${index}`).join("\n");
writeRecord({ id: "CHG-20261120-001", title: "Disable SMBv1", status: "applied", updated_at: "2026-11-21T09:00:00.000Z",
  snapshots: { before: { at: "2026-11-21T08:59:00.000Z", complete: true }, after: { at: "2026-11-21T09:00:00.000Z", complete: true } },
  apply: { at: "2026-11-21T09:00:00.000Z", exit_code: 0 }, verify: { at: "2026-11-21T09:00:00.000Z", passed: true, exit_code: 0 },
  history: [
    { at: "2026-11-20T10:00:00.000Z", event: "planned", status: "planned" },
    { at: "2026-11-21T09:00:00.000Z", event: "applied", status: "applied" },
  ] }, {
  scripts: { apply: longApply },
  diff: { from: "before", to: "after", at: "2026-11-21T09:00:00.000Z", count: 2, targets: [
    { index: 0, label: "registry HKCU:\\Software\\X", comparable: true, changes: [
      { field: "[(key)] Mode", before: "DWord: 1", after: "DWord: 2" },
      { field: "[(key)] Note", before: null, after: "String: " + "x".repeat(900) },
    ] },
  ] },
});
writeRecord({ id: "CHG-20261121-001", title: "Stop the spooler", host: "srv-01", status: "verify_failed", created_at: "2026-11-21T07:00:00.000Z", updated_at: "2026-11-21T08:00:00.000Z",
  targets: [{ index: 0, type: "service", name: "Spooler", label: "service Spooler" }] }, { scripts: { rollback: "Start-Service Spooler" } });
writeRecord({ id: "CHG-20261122-001", title: "Planned only", status: "planned", created_at: "2026-11-22T10:00:00.000Z", updated_at: "2026-11-22T10:00:00.000Z" });
mkdirSync(join(CHANGES_DIR, "not-a-change"), { recursive: true });

test("the list has every record with its status, host and targets, newest first", () => {
  const list = data.changesView();
  assert.equal(list.total, 3);
  assert.equal(list.folder, records.changesDir());
  assert.equal(list.folder, CHANGES_DIR);
  assert.deepEqual(list.changes.map((change) => change.id), ["CHG-20261122-001", "CHG-20261121-001", "CHG-20261120-001"]);
  const spooler = list.changes.find((change) => change.id === "CHG-20261121-001");
  assert.deepEqual({ status: spooler.status, host: spooler.host, targets: spooler.targets }, { status: "verify_failed", host: "srv-01", targets: ["service Spooler"] });
});

test("a record shows its full scripts, diff and history without a model request", () => {
  const detail = data.changeView("CHG-20261120-001");
  assert.equal(detail.scripts.apply, longApply, "the whole apply script, not the first lines");
  assert.equal(detail.scripts.verify, "exit 0");
  assert.equal(detail.scripts.rollback, null);
  assert.equal(detail.diff.count, 2);
  assert.equal(detail.diff.targets[0].details[0].after, "DWord: 2");
  assert.ok(detail.diff.targets[0].details[1].after.length > 200, "wider bounds than a tool result");
  assert.ok(detail.diff.targets[0].details[1].after.length <= 2000);
  assert.deepEqual(detail.history.map((event) => event.event), ["planned", "applied"]);
  assert.equal(detail.record_path, join(CHANGES_DIR, "CHG-20261120-001"));
  assert.equal(detail.can_rollback, true);
  assert.equal(detail.can_verify, true);
  const planned = data.changeView("CHG-20261122-001");
  assert.equal(planned.can_rollback, false);
  assert.equal(planned.can_verify, false);
  assert.equal(planned.diff, null);
  assert.equal(data.changeView("CHG-20261121-001").scripts.rollback, "Start-Service Spooler");
});

test("the data module refuses anything but an existing change id", () => {
  for (const bad of ["../x", "CHG-1", "", null, 7, "CHG-20261120-001/../../x"]) {
    assert.throws(() => data.changeView(bad), /Invalid change id/);
    assert.throws(() => data.changeFolder(bad), /Invalid change id/);
  }
  assert.throws(() => data.changeView("CHG-20991231-001"), /No change record/);
  assert.throws(() => data.changeFolder("CHG-20991231-001"), /No change record/);
  assert.equal(data.changeFolder("CHG-20261120-001"), join(CHANGES_DIR, "CHG-20261120-001"));
});

test("Changes is in the sidebar only with the Windows admin pack, and its folder opens only there", () => {
  assert.ok(navLayout({ windowsAdmin: true }).places.some((page) => page.id === "changes"));
  assert.ok(!navLayout({}).places.some((page) => page.id === "changes"));
  assert.equal(desktopData.FOLDERS.changes, windows ? CHANGES_DIR : undefined);
  // main.js reaches the records only through changesData(), which refuses
  // off the pack's platforms, and the preload offers no way to change one.
  const main = source("../src/desktop/main.js").replace(/\r\n/g, "\n");
  assert.match(main, /function changesData\(\) \{\n {2}if \(!windowsAdminAvailable\(\)\) return Promise\.reject/);
  assert.match(main, /handle\('change-folder', async id => \{\n[^\n]*\(await changesData\(\)\)\.changeFolder\(id\)/);
  for (const channel of ["changes", "change"]) assert.match(main, new RegExp(`handle\\('${channel}', async [^\\n]*changesData\\(\\)`));
  const preload = source("../src/desktop/preload.cjs");
  const channels = [...preload.matchAll(/invoke\('(change[a-z-]*)'/g)].map((match) => match[1]).sort();
  assert.deepEqual(channels, ["change", "change-folder", "changes"]);
});

test("attention statuses come first; filters by host, status and words", () => {
  const list = data.changesView().changes;
  const sorted = view.sortChanges(list);
  assert.equal(sorted[0].id, "CHG-20261121-001", "verify_failed before newer records");
  assert.deepEqual(view.hostsOf(list), ["localhost", "srv-01"]);
  assert.deepEqual(view.statusesOf(list), ["planned", "applied", "verify_failed"]);
  assert.deepEqual(view.filterChanges(list, { host: "srv-01" }).map((change) => change.id), ["CHG-20261121-001"]);
  assert.deepEqual(view.filterChanges(list, { status: "attention" }).map((change) => change.id), ["CHG-20261121-001"]);
  assert.deepEqual(view.filterChanges(list, { status: "planned" }).map((change) => change.id), ["CHG-20261122-001"]);
  assert.deepEqual(view.filterChanges(list, { query: "smb" }).map((change) => change.id), ["CHG-20261120-001"]);
  assert.deepEqual(view.filterChanges(list, { query: "spooler service" }).map((change) => change.id), ["CHG-20261121-001"]);
  for (const status of ["applying", "rolling_back", "rollback_failed", "failed"]) assert.ok(view.ATTENTION_STATUSES.includes(status));
  assert.equal(view.statusTone("rollback_failed"), "danger");
  assert.equal(view.statusTone("applying"), "warning");
  assert.equal(view.statusLabel("verify_failed"), "Verify failed");
});

test("Ask Wingman to roll back puts a change_rollback request for that id in the composer; the tool still always asks", () => {
  const text = view.rollbackRequestText({ id: "CHG-20261121-001", host: "srv-01" });
  assert.match(text, /\bCHG-20261121-001\b/);
  assert.match(text, /\bchange_rollback\b/);
  assert.match(text, /on srv-01/);
  assert.doesNotMatch(view.rollbackRequestText({ id: "CHG-20261120-001", host: "localhost" }), / on /);
  assert.match(view.verifyRequestText({ id: "CHG-20261120-001" }), /CHG-20261120-001 .*\bchange_verify\b/);
  assert.equal(view.rollbackRequestText({ id: "CHG-1; Remove-Item C:\\" }), "");
  assert.equal(view.verifyRequestText({}), "");
  // The request is only text: the rollback itself keeps its always-ask approval.
  if (windows) assert.equal(TOOL_DEFINITIONS.find((definition) => definition.function.name === "change_rollback").approval, "always");
});

test("the diff renders as plain text lines, before then after", () => {
  const lines = view.diffLines(data.changeView("CHG-20261120-001").diff);
  assert.deepEqual(lines.slice(0, 3), [
    { kind: "hunk", text: "registry HKCU:\\Software\\X: 2 changes" },
    { kind: "remove", text: "- [(key)] Mode: DWord: 1" },
    { kind: "add", text: "+ [(key)] Mode: DWord: 2" },
  ]);
  assert.deepEqual(lines[3], { kind: "remove", text: "- [(key)] Note: (absent)" });
  const text = view.diffLines({ targets: [{ label: "task \\T", comparable: true, changes: 3,
    details: [{ field: "xml", before: "10 lines", after: "11 lines", removed: ["<a/>"], added: ["<b/>", "<c/>"] }] }] });
  assert.deepEqual(text.map((line) => line.kind), ["hunk", "context", "remove", "add", "add", "context"]);
  assert.match(text.at(-1).text, /2 more/);
  assert.match(view.diffLines({ targets: [{ label: "x", comparable: false, changes: 0, details: [] }] })[0].text, /not comparable/);
  const detail = data.changeView("CHG-20261120-001");
  assert.deepEqual(view.historyLines(detail.history), ["2026-11-20T10:00:00.000Z  planned (Planned)", "2026-11-21T09:00:00.000Z  applied (Applied)"]);
  assert.ok(view.outcomeLines(detail).some((line) => line.startsWith("Verify: passed")));
});
