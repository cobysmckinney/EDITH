import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dataDir } from "../src/data-dir.js";
import { checkDesktopImport, finishDesktopImport, reviewDesktopImport, exportData, exportForDesktop, importData, importPreviewForDesktop, previewImport, readExport, runTransfer, CATEGORIES, MANIFEST_NAME, DATA_FOLDER } from "../src/data-transfer.js";
import { PREFERENCE_KEYS, preferencesView } from "../src/desktop/preferences.js";
import { createVisitStore } from "../src/browser/visits.js";
import { removeTree } from "./helpers/fixture-home.js";

const base = mkdtempSync(join(tmpdir(), "edith-transfer-"));
// A visit recent enough to be kept (the list keeps 90 days).
const RECENT = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
test.after(() => removeTree(base));
let serial = 0;
const fresh = (name) => { const path = join(base, `${name}-${++serial}`); mkdirSync(path, { recursive: true }); return path; };
const write = (path, text) => { mkdirSync(join(path, ".."), { recursive: true }); writeFileSync(path, text); };

// Run a concurrent change or fail just as the import creates a file.
function beforeImportCopy(t, action) {
  const open = fs.openSync;
  const mock = t.mock.method(fs, "openSync", (to, flags, ...rest) => {
    if (flags === "wx") action(to);
    return open(to, flags, ...rest);
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
}

// Machine A's ~/.edith, with everything that must and must not move.
function machineA() {
  const home = fresh("a");
  const edith = join(home, ".edith");
  write(join(edith, "memory", "office.md"), "The office is on 5th.\n");
  write(join(edith, "skills", "invoice.md"), "# Send the invoice\n");
  write(join(edith, "skills", ".history", "invoice", "1.md"), "old\n");
  write(join(edith, "bots", "bot-1", "notebook.md"), "- Flag client mail.\n");
  write(join(edith, "sessions", "2026-11-01-chat.json"), '{"messages":[]}\n');
  write(join(edith, "schedule.json"), JSON.stringify([{ id: "j1", name: "Inbox summary", workspace: join(home, "gone-folder") }]));
  write(join(edith, "config"), "API_URL=https://models.example/v1\nAPI_KEY=sk-secret-one\nSEARCH_API_KEY=search-secret-two\nMODEL=m1\n");
  write(join(edith, "providers.json"), JSON.stringify({ providers: [{ id: "p1", name: "Work", apiUrl: "https://models.example/v1", apiKey: "sk-secret-three" }] }));
  write(join(edith, "graph", "account.json"), "graph-token-marker");
  write(join(edith, "browser", "Cookies"), "cookie-marker");
  write(join(edith, "browser", "Local Storage", "leveldb", "000003.log"), "site-data-marker");
  write(join(edith, "browser", "Login Data"), "password-marker");
  write(join(edith, "bookmarks.json"), JSON.stringify({ version: 1, bookmarks: [{ url: "https://example.com/", title: "Example" }] }));
  write(join(edith, "browser-visits.json"), JSON.stringify({ version: 1, visits: [
    { url: "https://user:visit-password-marker@example.org/page#part", title: "Example page", at: RECENT, by: "user", chat: "chat-1" },
    { url: "https://old.example/", title: "Too old", at: "2020-01-01T00:00:00.000Z", by: "agent" }] }));
  write(join(edith, "desktop-preferences.json"), JSON.stringify({ autoDoneDays: 3, showUsage: false, modelDone: false, laterField: "kept" }));
  write(join(edith, "connections.json"), "connections-marker");
  write(join(edith, "credentials", "host.bin"), "credential-marker");
  write(join(edith, "scheduler.lock"), '{"pid":1}');
  write(join(edith, "background", "123.json"), "{}");
  write(join(edith, "logs", "events.jsonl"), "log-marker");
  write(join(edith, "sessions", "state.lock"), "lock-marker");
  return home;
}

function allText(folder) {
  const out = [];
  const walk = (path) => { for (const name of readdirSync(path, { withFileTypes: true })) {
    const full = join(path, name.name);
    if (name.isDirectory()) walk(full); else out.push(`${full}\n${readFileSync(full, "utf8")}`);
  } };
  walk(folder);
  return out.join("\n");
}

test("an export holds the allowlist without keys, and never reads connections.json", () => {
  const home = machineA();
  const touched = [];
  const original = { readFileSync: fs.readFileSync, copyFileSync: fs.copyFileSync, lstatSync: fs.lstatSync, readdirSync: fs.readdirSync };
  for (const name of Object.keys(original)) fs[name] = (path, ...rest) => { touched.push(String(path)); return original[name](path, ...rest); };
  syncBuiltinESMExports();
  let result;
  try { result = exportData(join(base, "export-plain"), { home, version: "5.4.0" }); }
  finally { Object.assign(fs, original); syncBuiltinESMExports(); }
  // The browser profile folder (browser/) is never read; the history beside it (browser-visits.json) is.
  assert.ok(!touched.some((path) => /connections\.json|[\\/]graph|[\\/]browser([\\/]|$)|[\\/]credentials/.test(path)), touched.filter((path) => /connections|graph|browser|credentials/.test(path)).join("\n"));
  const text = allText(result.folder);
  for (const marker of ["sk-secret-one", "search-secret-two", "sk-secret-three", "graph-token-marker", "cookie-marker", "connections-marker", "credential-marker", "log-marker", "lock-marker",
    "site-data-marker", "password-marker", "visit-password-marker", "old.example"]) {
    assert.ok(!text.includes(marker), marker);
  }
  assert.ok(!existsSync(join(result.folder, DATA_FOLDER, "browser")), "never the browser profile");
  for (const path of ["memory/office.md", "skills/invoice.md", "skills/.history/invoice/1.md", "bots/bot-1/notebook.md", "sessions/2026-11-01-chat.json", "schedule.json",
    "bookmarks.json", "browser-visits.json", "desktop-preferences.json"]) {
    assert.ok(existsSync(join(result.folder, DATA_FOLDER, path)), path);
  }
  assert.ok(!existsSync(join(result.folder, DATA_FOLDER, "scheduler.lock")));
  assert.match(readFileSync(join(result.folder, DATA_FOLDER, "config"), "utf8"), /^MODEL=m1$/m);
  const manifest = JSON.parse(readFileSync(join(result.folder, MANIFEST_NAME), "utf8"));
  assert.equal(manifest.edith, "5.4.0");
  assert.equal(manifest.keys_included, false);
  assert.ok(manifest.not_moved.some((line) => /Microsoft 365/.test(line)) && manifest.not_moved.some((line) => /API keys/.test(line)));
  assert.deepEqual(result.removedKeys.sort(), ["Model providers: Work", "Settings: API_KEY", "Settings: SEARCH_API_KEY"]);
});

test("a damaged provider file is a skipped category in both export modes and both interfaces", () => {
  for (const withKeys of [false, true]) {
    const home = fresh("broken-providers");
    write(join(home, ".edith", "providers.json"), '{"providers":[{"apiKey":"private-fixture');
    write(join(home, ".edith", "memory", "one.md"), "A note");
    const skipped = "Model providers: not exported (the file could not be read)";
    const view = exportForDesktop(fresh("desktop-skipped"), withKeys, { home });
    assert.ok(view.notMoved.includes(skipped));
    assert.equal(view.removedKeys, 0);
    assert.deepEqual(view.categories.map((entry) => entry.label), ["Memories"]);
    assert.equal(existsSync(join(view.folder, DATA_FOLDER, "providers.json")), false);
    const lines = [], folder = fresh("terminal-skipped");
    const args = withKeys ? [folder, "--with-keys"] : [folder];
    assert.equal(runTransfer("export", args, { home, write: (line) => lines.push(line) }), 0);
    assert.ok(readExport(folder).manifest.not_moved.includes(skipped));
    assert.ok(lines.join("\n").includes(`Not in the export:\n  ${skipped}`));
    assert.doesNotMatch(lines.join("\n") + allText(folder), /private-fixture|API keys are included/);
  }
});

test("a transfer rejects invalid settings and provider structures before copying them", () => {
  const source = fresh("invalid-settings");
  const config = "MODEL=one\nAPI_KEY missing-equals-sign\n";
  const providers = '{"providers":{"apiKey":"private-fixture"}}';
  write(join(source, ".edith", "config"), config);
  write(join(source, ".edith", "providers.json"), providers);
  write(join(source, ".edith", "notes.md"), "keep this");
  for (const withKeys of [false, true]) {
    const { folder, manifest } = exportData(fresh("invalid-export"), { home: source, withKeys });
    assert.deepEqual(manifest.categories.map((entry) => entry.id), ["notes"]);
    assert.doesNotMatch(allText(folder), /missing-equals-sign|private-fixture/);
    for (const label of ["Settings", "Model providers"]) assert.ok(manifest.not_moved.some((line) => line.startsWith(label)));
  }
  const { folder } = exportData(fresh("invalid-import"), { home: machineA() });
  write(join(folder, DATA_FOLDER, "config"), config);
  write(join(folder, DATA_FOLDER, "providers.json"), providers);
  const { imported } = importData(folder, { home: fresh("invalid-settings-target") });
  assert.ok(!imported.some((entry) => ["config", "providers"].includes(entry.id)));
});

test("only explicit boolean options include keys or replace existing data", () => {
  const home = machineA(), target = fresh("ambiguous");
  assert.throws(() => exportData(target, { home, withKeys: "false" }), /include API keys/);
  assert.deepEqual(readdirSync(target), []);
  exportData(target, { home });
  assert.throws(() => importData(target, { home, replace: "false" }), /replace/);
  assert.ok(!readdirSync(join(home, ".edith")).some((name) => name.startsWith("import-backup")));
});

test("an interrupted export removes the partial copy of settings with keys", (t) => {
  const home = machineA(), folder = fresh("incomplete-keys");
  const write = fs.writeFileSync;
  let copiedSettings = false;
  const mock = t.mock.method(fs, "writeFileSync", (path, ...args) => {
    if (path === join(folder, DATA_FOLDER, "providers.json")) {
      copiedSettings = existsSync(join(folder, DATA_FOLDER, "config"));
      throw new Error("disk full");
    }
    return write(path, ...args);
  });
  syncBuiltinESMExports();
  try { assert.throws(() => exportData(folder, { home, withKeys: true }), /disk full/); }
  finally { mock.mock.restore(); syncBuiltinESMExports(); }
  assert.ok(copiedSettings);
  assert.deepEqual(readdirSync(folder), []);
  assert.ok(existsSync(join(home, ".edith", "config")));
});

test("an export that cannot clean up warns about keys and leaves a replacement folder alone", (t) => {
  const home = machineA(), folder = fresh("changed-payload");
  const payload = join(folder, DATA_FOLDER);
  const write = fs.writeFileSync;
  const mock = t.mock.method(fs, "writeFileSync", (path, ...args) => {
    if (path === join(payload, "providers.json")) {
      fs.renameSync(payload, join(folder, "moved"));
      mkdirSync(payload);
      write(join(payload, "other.txt"), "unrelated");
      throw new Error("disk full");
    }
    return write(path, ...args);
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => exportData(folder, { home, withKeys: true }), (error) =>
      error.message.includes(folder) && /plain-text API keys/.test(error.message) && !/sk-secret/.test(error.message));
  } finally { mock.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(readFileSync(join(payload, "other.txt"), "utf8"), "unrelated");
});

test("a file that appeared at the manifest path during export is left alone", (t) => {
  const home = machineA(), folder = fresh("manifest-race");
  const manifest = join(folder, MANIFEST_NAME);
  const write = fs.writeFileSync;
  const mock = t.mock.method(fs, "writeFileSync", (path, ...args) => {
    if (path === join(folder, DATA_FOLDER, "config")) write(manifest, "other file");
    return write(path, ...args);
  });
  syncBuiltinESMExports();
  try { assert.throws(() => exportData(folder, { home }), { code: "EEXIST" }); }
  finally { mock.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(readFileSync(manifest, "utf8"), "other file");
  assert.deepEqual(readdirSync(folder), [MANIFEST_NAME]);
});

test("--with-keys keeps the keys, and an export refuses a folder that is not empty", () => {
  const home = machineA();
  const { folder } = exportData(join(base, "export-keys"), { home, withKeys: true, version: "5.4.0" });
  assert.match(readFileSync(join(folder, DATA_FOLDER, "config"), "utf8"), /API_KEY=sk-secret-one/);
  assert.match(readFileSync(join(folder, DATA_FOLDER, "providers.json"), "utf8"), /sk-secret-three/);
  assert.throws(() => exportData(folder, { home, version: "5.4.0" }), /not empty/);
  assert.throws(() => exportData(join(home, ".edith", "inside"), { home, version: "5.4.0" }), /outside your Orion data/);
});

test("import on a clean machine brings memories, skills, bots and conversations, and says what to redo", () => {
  const { folder } = exportData(join(base, "export-move"), { home: machineA(), version: "5.4.0" });
  const home = fresh("b");
  const { imported, backup, redo } = importData(folder, { home });
  assert.equal(backup, null);
  for (const path of ["memory/office.md", "skills/invoice.md", "bots/bot-1/notebook.md", "sessions/2026-11-01-chat.json"]) {
    assert.ok(existsSync(join(home, ".edith", path)), path);
  }
  assert.ok(imported.some((category) => category.id === "bots"));
  assert.ok(redo.some((line) => /API keys/.test(line)));
  assert.ok(redo.some((line) => /Microsoft 365/.test(line)));
  assert.ok(redo.some((line) => /Inbox summary .*gone-folder.*does not exist here/.test(line)));
  assert.equal(existsSync(join(home, ".edith", "connections.json")), false);
});

test("imports with the same timestamp keep separate backups, including when a later copy fails", (t) => {
  const source = fresh("backup-source"), home = fresh("backup-target");
  const notes = join(home, ".edith", "notes.md");
  write(join(source, ".edith", "notes.md"), "imported");
  const { folder } = exportData(fresh("same-time"), { home: source });
  const options = { home, replace: true, now: new Date("2026-11-02T02:00:00.000Z") };
  write(notes, "first");
  const first = importData(folder, options).backup;
  write(notes, "second");
  const second = importData(folder, options).backup;
  assert.notEqual(first, second);
  assert.equal(readFileSync(join(first, "notes.md"), "utf8"), "first");
  assert.equal(readFileSync(join(second, "notes.md"), "utf8"), "second");
  write(notes, "third");
  beforeImportCopy(t, to => { if (to === notes) throw new Error("disk full"); });
  assert.throws(() => importData(folder, options), /disk full/);
  assert.equal(readFileSync(notes, "utf8"), "third");
  assert.equal(readFileSync(join(first, "notes.md"), "utf8"), "first");
  assert.equal(readFileSync(join(second, "notes.md"), "utf8"), "second");
});

test("a partial or linked export cannot displace intact local categories, even with --replace", () => {
  const source = fresh("partial-source"), home = fresh("partial-target");
  write(join(source, ".edith", "memory", "first.md"), "one");
  write(join(source, ".edith", "memory", "second.md"), "two");
  write(join(source, ".edith", "skills", "lesson.md"), "a lesson");
  write(join(source, ".edith", "providers.json"), '{"providers":[]}');
  write(join(source, ".edith", "notes.md"), "usable");
  const { folder } = exportData(fresh("partial"), { home: source });
  const payload = join(folder, DATA_FOLDER);
  rmSync(join(payload, "memory", "second.md"));
  fs.renameSync(join(payload, "skills"), join(folder, "elsewhere"));
  fs.symlinkSync(join(folder, "elsewhere"), join(payload, "skills"), "junction");
  write(join(payload, "providers.json"), '{"providers":[');
  const local = join(home, ".edith");
  write(join(local, "memory", "mine.md"), "local memory");
  write(join(local, "skills", "mine.md"), "local skill");
  write(join(local, "providers.json"), '{"providers":[]}');
  const preview = importPreviewForDesktop(folder, { home });
  assert.deepEqual(preview.categories.map((entry) => entry.label), ["Notes"]);
  assert.doesNotMatch(preview.command, /--replace/);
  const result = importData(folder, { home, replace: true });
  assert.deepEqual(result.imported.map((entry) => entry.id), ["notes"]);
  assert.equal(result.backup, null);
  for (const label of ["Memories", "Skills, with their history", "Model providers"]) {
    assert.ok(preview.notMoved.some((line) => line.startsWith(label)), label);
    assert.ok(result.redo.some((line) => line.startsWith(label)), label);
  }
  assert.equal(readFileSync(join(local, "notes.md"), "utf8"), "usable");
  assert.equal(readFileSync(join(local, "memory", "mine.md"), "utf8"), "local memory");
  assert.equal(readFileSync(join(local, "skills", "mine.md"), "utf8"), "local skill");
  assert.equal(readFileSync(join(local, "providers.json"), "utf8"), '{"providers":[]}');
});

test("short copies with intact file counts cannot replace complete local data", () => {
  const source = machineA(), home = fresh("short-import");
  write(join(dataDir({ home: source }), "notes.md"), "an exported note");
  const { folder } = exportData(fresh("short-copy"), { home: source });
  const entries = ["sessions/2026-11-01-chat.json", "memory/office.md", "notes.md"];
  for (const entry of entries) {
    write(join(folder, DATA_FOLDER, entry), "");
    write(join(dataDir({ home }), entry), "keep this local copy");
  }
  const { imported, backup, redo } = importData(folder, { home, replace: true });
  assert.equal(backup, null, "an incomplete category never displaces the local one");
  assert.ok(imported.some(({ id }) => id === "skills"));
  for (const label of ["Saved and recovered conversations", "Memories", "Notes"]) {
    assert.ok(redo.some(line => line.startsWith(label)), label);
  }
  for (const entry of entries) assert.equal(readFileSync(join(dataDir({ home }), entry), "utf8"), "keep this local copy");
});

test("an export that shrinks during copying rolls back even in a terminal import", (t) => {
  const { folder } = exportData(fresh("shrinking-copy"), { home: machineA() });
  const home = fresh("shrinking-target"), local = join(dataDir({ home }), "memory", "mine.md");
  write(local, "my memory");
  beforeImportCopy(t, to => {
    if (to === join(dataDir({ home }), "memory", "office.md")) writeFileSync(join(folder, DATA_FOLDER, "memory", "office.md"), "cut");
  });
  assert.throws(() => importData(folder, { home, replace: true }), /incomplete for Memories.*Nothing was imported/);
  assert.equal(readFileSync(local, "utf8"), "my memory");
});

test("a disk error after a partial import write leaves the original file in place", (t) => {
  const source = fresh("partial-source"), home = fresh("partial-target");
  const local = join(dataDir({ home }), "notes.md");
  write(join(dataDir({ home: source }), "notes.md"), "from export");
  write(local, "original");
  const { folder } = exportData(fresh("partial-copy"), { home: source });
  const put = fs.writeSync;
  const mock = t.mock.method(fs, "writeSync", (fd, buffer, offset) => {
    if (offset) throw new Error("disk full");
    return put(fd, buffer, offset, 2);
  });
  syncBuiltinESMExports();
  try { assert.throws(() => importData(folder, { home, replace: true }), /disk full.*Nothing was imported/); }
  finally { mock.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(readFileSync(local, "utf8"), "original");
  assert.deepEqual(readdirSync(dataDir({ home })), ["notes.md"]);
});

test("earlier exports can omit sizes or report sizes from before settings were transformed", () => {
  const { folder, manifest } = exportData(fresh("earlier-sizes"), { home: machineA() });
  for (const entry of manifest.categories) {
    if (["providers", "config", "preferences", "browser-history"].includes(entry.id)) entry.bytes += 500;
    else delete entry.bytes;
  }
  writeFileSync(join(folder, MANIFEST_NAME), JSON.stringify(manifest));
  const { imported } = importData(folder, { home: fresh("earlier-target") });
  assert.deepEqual(imported.map(({ id }) => id), manifest.categories.map(({ id }) => id));
});

test("transfer accepts the same UTF-8 byte-order mark as the settings stores", () => {
  const home = fresh("bom-source");
  write(join(home, ".edith", "providers.json"), '\uFEFF{"providers":[{"apiKey":"private-fixture"}]}');
  write(join(home, ".edith", "schedule.json"), '\uFEFF[]');
  const { folder } = exportData(fresh("bom-export"), { home });
  assert.doesNotMatch(allText(folder), /private-fixture/);
  const result = importData(folder, { home: fresh("bom-target") });
  assert.deepEqual(result.imported.map((item) => item.id), ["schedule", "providers"]);
});

test("an import refuses a linked payload directory before touching local data", () => {
  const { folder } = exportData(fresh("moved-payload"), { home: machineA() });
  const outside = join(base, "payload-outside");
  fs.renameSync(join(folder, DATA_FOLDER), outside);
  fs.symlinkSync(outside, join(folder, DATA_FOLDER), "junction");
  const home = fresh("linked-payload-target");
  assert.throws(() => importData(folder, { home }), /data folder/i);
  assert.deepEqual(readdirSync(home), []);
});

test("import changes nothing where data exists, unless --replace, which moves it aside", () => {
  const { folder } = exportData(join(base, "export-conflict"), { home: machineA(), version: "5.4.0" });
  const home = fresh("c");
  write(join(home, ".edith", "memory", "local.md"), "mine\n");
  mkdirSync(join(home, ".edith", "skills"), { recursive: true }); // empty: not a conflict
  assert.equal(previewImport(folder, { home }).categories.find((category) => category.id === "memory").conflict, true);
  assert.throws(() => importData(folder, { home }), /already has data here for: Memories\. Nothing was imported/);
  assert.deepEqual(readdirSync(join(home, ".edith")).sort(), ["memory", "skills"]);
  assert.deepEqual(readdirSync(join(home, ".edith", "skills")), []);
  const { backup } = importData(folder, { home, replace: true });
  assert.equal(readFileSync(join(backup, "memory", "local.md"), "utf8"), "mine\n");
  assert.ok(existsSync(join(home, ".edith", "memory", "office.md")));
  assert.equal(existsSync(join(home, ".edith", "memory", "local.md")), false);
});

// #410: a linked category (a synced skills folder) is live data that import must not write through.
test("a linked category here is a conflict, and --replace moves the link aside, never what it points to", () => {
  const { folder } = exportData(join(base, "export-linked"), { home: machineA(), version: "5.4.0" });
  const home = fresh("linked");
  const synced = fresh("synced");
  write(join(synced, "invoice.md"), "LIVE\n");
  mkdirSync(join(home, ".edith"), { recursive: true });
  // A junction needs no rights on Windows; elsewhere it is a symlink.
  fs.symlinkSync(synced, join(home, ".edith", "skills"), "junction");
  const skills = () => previewImport(folder, { home }).categories.find((category) => category.id === "skills");
  assert.equal(skills().conflict, true);
  assert.throws(() => importData(folder, { home }), /already has data here for: Skills, with their history\. Nothing was imported/);
  assert.equal(readFileSync(join(synced, "invoice.md"), "utf8"), "LIVE\n");
  // Empty, or a link inside an otherwise empty category: still a conflict.
  rmSync(join(synced, "invoice.md"));
  assert.equal(skills().conflict, true);
  fs.unlinkSync(join(home, ".edith", "skills"));
  mkdirSync(join(home, ".edith", "skills"));
  fs.symlinkSync(synced, join(home, ".edith", "skills", "shared"), "junction");
  assert.equal(skills().conflict, true);
  fs.unlinkSync(join(home, ".edith", "skills", "shared"));
  removeTree(join(home, ".edith", "skills"));
  write(join(synced, "invoice.md"), "LIVE\n");
  fs.symlinkSync(synced, join(home, ".edith", "skills"), "junction");
  const { backup } = importData(folder, { home, replace: true });
  assert.equal(readFileSync(join(synced, "invoice.md"), "utf8"), "LIVE\n");
  assert.deepEqual(readdirSync(synced), ["invoice.md"]);
  assert.ok(fs.lstatSync(join(backup, "skills")).isSymbolicLink());
  assert.ok(!fs.lstatSync(join(home, ".edith", "skills")).isSymbolicLink());
  assert.equal(readFileSync(join(home, ".edith", "skills", "invoice.md"), "utf8"), "# Send the invoice\n");
});

test("an export ignores a session's temporary files even when they disappear during the copy", (t) => {
  const home = machineA();
  const sessions = join(home, ".edith", "sessions");
  const temporary = [join(sessions, "state.lock"), join(sessions, "save.tmp")];
  write(temporary[1], "transient");
  const read = fs.readdirSync;
  let released = false;
  const mock = t.mock.method(fs, "readdirSync", (path, ...args) => {
    const entries = read(path, ...args);
    if (path === sessions && !released) {
      released = true;
      for (const file of temporary) rmSync(file);
    }
    return entries;
  });
  syncBuiltinESMExports();
  try {
    const { folder, manifest } = exportData(fresh("vanishing"), { home });
    assert.equal(released, true);
    assert.equal(manifest.categories.find((entry) => entry.id === "sessions").files, 1);
    assert.deepEqual(readdirSync(join(folder, DATA_FOLDER, "sessions")), ["2026-11-01-chat.json"]);
  } finally { mock.mock.restore(); syncBuiltinESMExports(); }
});

test("the manifest measures exported bytes and reports skipped links inside copied folders", () => {
  const home = machineA();
  const elsewhere = fresh("shared-skill");
  write(join(elsewhere, "extra.md"), "outside the export");
  fs.symlinkSync(elsewhere, join(home, ".edith", "skills", "shared"), "junction");
  const { folder, manifest } = exportData(fresh("count-copies"), { home });
  assert.ok(manifest.not_moved.some((line) => /Skills, with their history.*link/.test(line)));
  assert.equal(manifest.categories.find((entry) => entry.id === "skills").files, 2);
  assert.ok(!existsSync(join(folder, DATA_FOLDER, "skills", "shared")));
  for (const entry of manifest.categories) {
    const path = join(folder, DATA_FOLDER, entry.path);
    if (fs.statSync(path).isFile()) assert.equal(entry.bytes, fs.statSync(path).size, entry.id);
  }
});

test("an export says which categories it left out because they are links", () => {
  const home = machineA();
  const synced = fresh("synced-export");
  write(join(synced, "shared.md"), "synced\n");
  removeTree(join(home, ".edith", "skills"));
  fs.symlinkSync(synced, join(home, ".edith", "skills"), "junction");
  const lines = [];
  assert.equal(runTransfer("export", [join(base, "export-skipped-link")], { home, write: (text) => lines.push(text) }), 0);
  const manifest = JSON.parse(readFileSync(join(base, "export-skipped-link", MANIFEST_NAME), "utf8"));
  assert.ok(!manifest.categories.some((category) => category.id === "skills"));
  assert.ok(manifest.not_moved.some((line) => /^Skills, with their history: skills is a link/.test(line)), manifest.not_moved.join("\n"));
  assert.match(lines.join("\n"), /Not in the export:\n {2}Skills, with their history: skills is a link, which an export never follows/);
  assert.equal(existsSync(join(base, "export-skipped-link", DATA_FOLDER, "skills")), false);
});

test("a manifest cannot name paths of its own, and import refuses while Orion runs", () => {
  const folder = fresh("forged");
  write(join(folder, MANIFEST_NAME), JSON.stringify({ format: "edith-export", version: 1, categories: [{ id: "memory", path: "../../escape" }, { id: "../x" }] }));
  write(join(folder, DATA_FOLDER, "memory", "a.md"), "a\n");
  write(join(folder, DATA_FOLDER, "x", "b.md"), "b\n");
  const home = fresh("d");
  assert.deepEqual(previewImport(folder, { home }).categories.map((category) => category.path), ["memory"]);
  const lines = [];
  assert.equal(runTransfer("import", [folder], { home, running: [{ pid: 7, what: "the scheduler" }], write: (text) => lines.push(text) }), 1);
  assert.match(lines.join("\n"), /Orion is running .*Nothing was imported/);
  assert.equal(existsSync(join(home, ".edith")), false);
  assert.equal(runTransfer("import", [folder], { home, running: [], write: (text) => lines.push(text) }), 0);
  assert.ok(existsSync(join(home, ".edith", "memory", "a.md")));
  assert.equal(runTransfer("import", [join(base, "nowhere")], { home, running: [], write: (text) => lines.push(text) }), 1);
  assert.match(lines.at(-1), /not an Orion export/);
  assert.equal(runTransfer("export", [], { home, write: (text) => lines.push(text) }), 2);
});

test("the desktop views: an export into a new dated folder, and an import preview with its command", async () => {
  const parent = fresh("parent");
  const now = new Date("2026-11-27T10:00:00Z");
  const first = exportForDesktop(parent, false, { home: machineA(), now });
  assert.equal(first.folder, join(parent, "Orion export 2026-11-27"));
  assert.equal(first.keysIncluded, false);
  assert.ok(first.categories.some((category) => category.label === "Memories" && category.files === 1));
  assert.equal(exportForDesktop(parent, false, { home: machineA(), now }).folder, join(parent, "Orion export 2026-11-27 (2)"));
  assert.throws(() => exportForDesktop(parent, "yes"), /Invalid export/);
  const home = fresh("e");
  write(join(home, ".edith", "memory", "local.md"), "mine\n");
  const preview = importPreviewForDesktop(first.folder, { home });
  assert.equal(preview.categories.find((category) => category.label === "Memories").conflict, true);
  assert.match(preview.command, /^node '.*main\.js' import '.*Orion export 2026-11-27' --replace$/);
  assert.ok(preview.notMoved.length > 3);
});

// #661: a Windows install has no Node.js; the desktop runtime runs the launcher as Node.
test("the import command on Windows runs the desktop runtime, not node", async () => {
  const { TRANSFER_USAGE } = await import("../src/data-transfer.js");
  const folder = join(fresh("windows"), "R&D export");
  exportData(folder, { home: machineA() });
  const runtime = "C:\\Users\\O’Neil\\AppData\\Local\\edith-electron\\v1\\electron.exe";
  const windows = importPreviewForDesktop(folder, { home: fresh("h"), platform: "win32", program: runtime });
  assert.match(windows.command, /^\$env:ELECTRON_RUN_AS_NODE='1'; & 'C:\\Users\\O’’Neil\\.*\\electron\.exe' '.*main\.js' import '.*R&D export'; Remove-Item Env:\\ELECTRON_RUN_AS_NODE$/);
  assert.doesNotMatch(windows.command, /\bnode /);
  assert.equal(windows.terminal, "PowerShell");
  // macOS and Linux keep node, whatever runs the launcher; so does a Windows process no runtime started.
  for (const [platform, program] of [["linux", "/usr/bin/node"], ["darwin", "/usr/local/bin/node"], ["win32", undefined], ["win32", "C:\\Program Files\\nodejs\\node.exe"]]) {
    assert.match(importPreviewForDesktop(folder, { home: fresh("i"), platform, program }).command, /^node '.*main\.js' import '/, platform);
  }
  assert.equal(importPreviewForDesktop(folder, { home: fresh("j"), platform: "linux" }).terminal, "a terminal");
  assert.match(TRANSFER_USAGE, /^Usage: orion export <folder>/);
});

// #405: the command is pasted into the user's shell, so a folder name must stay text.
test("the import command quotes the folder for the user's shell, so a folder name never runs", async () => {
  const { importPreviewForDesktop, shellArgument } = await import("../src/data-transfer.js");
  assert.equal(shellArgument("C:\\x$(calc)`\"'y’", "win32"), "'C:\\x$(calc)`\"''y’’'");
  assert.equal(shellArgument("/x/$(id)`id`\"'y", "linux"), "'/x/$(id)`id`\"'\\''y'");
  const parent = fresh("hostile");
  const folder = join(parent, "export$(touch PWNED)`touch PWNED2`'quoted'");
  exportData(folder, { home: machineA() });
  const windows = importPreviewForDesktop(folder, { home: fresh("f"), platform: "win32" }).command;
  assert.ok(windows.endsWith(" import '" + folder.replace(/'/g, "''") + "'"), windows);
  if (process.platform === "win32") return;
  // Run what the user would paste, with "node" standing in as a function that prints its arguments.
  const posix = importPreviewForDesktop(folder, { home: fresh("g"), platform: "linux" }).command;
  const { execFileSync } = await import("node:child_process");
  const out = execFileSync("bash", ["-c", `node() { printf '%s\\n' "$@"; }; ${posix}`], { cwd: parent, encoding: "utf8" });
  assert.deepEqual(out.trim().split("\n").slice(1), ["import", folder]);
  assert.ok(!existsSync(join(parent, "PWNED")) && !existsSync(join(parent, "PWNED2")));
});

// #511: only the data folder itself and what is inside it are refused.
test("an export may go to a folder whose name merely starts with .edith", () => {
  const home = machineA();
  for (const name of [".edith-export", join(".edith2", "out")]) {
    const { folder } = exportData(join(home, name), { home, version: "5.4.0" });
    assert.ok(existsSync(join(folder, MANIFEST_NAME)), name);
  }
  assert.throws(() => exportData(join(home, ".edith"), { home, version: "5.4.0" }), /outside your Orion data/);
  if (process.platform === "win32") assert.throws(() => exportData(join(home, ".EDITH", "out"), { home, version: "5.4.0" }), /outside your Orion data/);
});

// #572: a copy that fails partway is undone, or the error says where the backup is.
test("a replacement import moves a setting and its recovery copy together", () => {
  const home = fresh("existing-recovery");
  const local = join(home, ".edith");
  const { folder } = exportData(fresh("replace-recovery"), { home: machineA() });
  write(join(local, "providers.json"), '{"providers":[]}');
  write(join(local, "providers.json.bak"), "earlier providers");
  write(join(local, "desktop-preferences.json.bak"), "only surviving settings");
  const preview = previewImport(folder, { home });
  assert.equal(preview.categories.find((entry) => entry.id === "preferences").conflict, true);
  const { backup } = importData(folder, { home, replace: true });
  assert.equal(readFileSync(join(backup, "providers.json.bak"), "utf8"), "earlier providers");
  assert.equal(readFileSync(join(backup, "desktop-preferences.json.bak"), "utf8"), "only surviving settings");
  assert.equal(existsSync(join(local, "providers.json.bak")), false, "no stale provider list can be restored here");
  assert.equal(JSON.parse(readFileSync(join(local, "desktop-preferences.json.bak"), "utf8")).autoDoneDays, 3);
});

test("rollback restores preferences and keeps the correct backup of every store", (t) => {
  const { folder } = exportData(fresh("rollback-recovery"), { home: machineA() });
  const home = fresh("rollback-recovery"), local = join(home, ".edith");
  const settings = join(local, "desktop-preferences.json");
  write(settings, '{"autoDoneDays":14}');
  write(settings + ".bak", '{"autoDoneDays":7}');
  const untouched = join(local, "browser-visits.json.bak");
  write(untouched, "not a copy made by this import");
  const rename = fs.renameSync;
  const mock = t.mock.method(fs, "renameSync", (from, to) => {
    if (to === join(local, "browser-visits.json")) throw new Error("disk full");
    return rename(from, to);
  });
  syncBuiltinESMExports();
  try { assert.throws(() => importData(folder, { home, replace: true }), /disk full/); }
  finally { mock.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(readFileSync(settings, "utf8"), '{"autoDoneDays":14}');
  assert.equal(readFileSync(settings + ".bak", "utf8"), '{"autoDoneDays":7}');
  assert.equal(readFileSync(untouched, "utf8"), "not a copy made by this import");
});

test("a failed import removes only its own files, including inside a folder it created", (t) => {
  const source = fresh("concurrent-source"), home = fresh("concurrent-target");
  write(join(source, ".edith", "memory", "first.md"), "a note");
  write(join(source, ".edith", "memory", "second.md"), "a second note");
  write(join(source, ".edith", "notes.md"), "notes");
  const { folder } = exportData(fresh("concurrent-copy"), { home: source });
  const local = join(home, ".edith");
  beforeImportCopy(t, to => {
    if (to === join(local, "notes.md")) {
      write(join(local, "memory", "first.md"), "local edit made during import");
      write(join(local, "memory", "third.md"), "new note");
      write(to, "existing notes");
    }
  });
  assert.throws(() => importData(folder, { home }), /import/i);
  assert.equal(readFileSync(join(local, "notes.md"), "utf8"), "existing notes");
  assert.equal(readFileSync(join(local, "memory", "first.md"), "utf8"), "local edit made during import");
  assert.equal(readFileSync(join(local, "memory", "third.md"), "utf8"), "new note");
  assert.equal(existsSync(join(local, "memory", "second.md")), false);
});

test("rollback leaves a late arrival in place and identifies the backup that could not be restored", (t) => {
  const source = fresh("late-source"), home = fresh("late-target");
  write(join(source, ".edith", "notes.md"), "from export");
  const notes = join(home, ".edith", "notes.md");
  write(notes, "original");
  const { folder } = exportData(fresh("late-copy"), { home: source });
  beforeImportCopy(t, to => { if (to === notes) write(to, "new file"); });
  let failure;
  try { importData(folder, { home, replace: true }); }
  catch (error) { failure = error; }
  assert.equal(readFileSync(notes, "utf8"), "new file");
  assert.ok(failure.backup && failure.message.includes(failure.backup));
  assert.equal(readFileSync(join(failure.backup, "notes.md"), "utf8"), "original");
});

test("an import that fails partway puts the data back as it was", (t) => {
  const { folder } = exportData(join(base, "export-fail"), { home: machineA(), version: "5.4.0" });
  const home = fresh("fail");
  write(join(home, ".edith", "memory", "local.md"), "mine\n");
  let caught;
  beforeImportCopy(t, to => { if (/notebook\.md$/.test(to)) throw new Error("disk full"); });
  try { importData(folder, { home, replace: true }); } catch (error) { caught = error; }
  assert.match(caught?.message ?? "", /The import failed \(disk full\)\. Nothing was imported; your data here is as it was\./);
  assert.deepEqual(readdirSync(join(home, ".edith")), ["memory"]);
  assert.deepEqual(readdirSync(join(home, ".edith", "memory")), ["local.md"]);
});

test("when a failed import cannot be undone, the message names the backup folder", (t) => {
  const { folder } = exportData(join(base, "export-fail-backup"), { home: machineA(), version: "5.4.0" });
  const home = fresh("fail-backup");
  write(join(home, ".edith", "memory", "local.md"), "mine\n");
  const messages = [];
  const original = { renameSync: fs.renameSync };
  let failed = false;
  beforeImportCopy(t, to => { if (/notebook\.md$/.test(to)) { failed = true; throw new Error("disk full"); } });
  fs.renameSync = (...args) => { if (failed) throw new Error("busy"); return original.renameSync(...args); };
  syncBuiltinESMExports();
  let code;
  try { code = runTransfer("import", [folder, "--replace"], { home, running: [], write: (text) => messages.push(text) }); }
  finally { Object.assign(fs, original); syncBuiltinESMExports(); }
  assert.equal(code, 1);
  const backup = readdirSync(join(home, ".edith")).find((name) => name.startsWith("import-backup-"));
  assert.ok(backup);
  assert.equal(readFileSync(join(home, ".edith", backup, "memory", "local.md"), "utf8"), "mine\n");
  assert.ok(messages.join("\n").includes(`What it replaced is in ${join(home, ".edith", backup)}`), messages.join("\n"));
});

// --- Desktop preferences and browser history (#757) ----------------------------

const SECRET_LOOKING = /key|token|secret|password|passphrase|credential|cookie|auth|session/i;

test("the desktop preferences hold no secrets, so they go into an export as they are", () => {
  // A preference added to the window's view must be listed, and its name must not look like a secret.
  assert.deepEqual(Object.keys(preferencesView({})).sort(), [...PREFERENCE_KEYS].sort());
  for (const key of PREFERENCE_KEYS) assert.doesNotMatch(key, SECRET_LOOKING, key);
  const home = machineA();
  const { folder } = exportData(join(base, "export-preferences"), { home, version: "27.1.0" });
  const exported = JSON.parse(readFileSync(join(folder, DATA_FOLDER, "desktop-preferences.json"), "utf8"));
  assert.deepEqual(exported, { autoDoneDays: 3, showUsage: false, modelDone: false, laterField: "kept" });
});

test("the browser history goes into an export as the list keeps it, never the browser profile", () => {
  const { folder, manifest } = exportData(join(base, "export-history"), { home: machineA(), version: "27.1.0" });
  const exported = JSON.parse(readFileSync(join(folder, DATA_FOLDER, "browser-visits.json"), "utf8"));
  assert.deepEqual(exported.visits, [{ url: "https://example.org/page", title: "Example page", at: RECENT, by: "user", chat: "chat-1" }]);
  assert.ok(manifest.categories.some((entry) => entry.id === "browser-history") && manifest.categories.some((entry) => entry.id === "bookmarks"));
  assert.ok(CATEGORIES.every((category) => !/^browser([\\/]|$)/.test(category.path)), "no category is the browser profile");
  assert.ok(manifest.not_moved.some((line) => /browser profile/.test(line)));
});

test("an export from this release round-trips its preferences and history through their stores", async () => {
  const { folder } = exportData(join(base, "export-roundtrip"), { home: machineA(), version: "27.1.0" });
  const home = fresh("roundtrip");
  const { imported, redo } = importData(folder, { home });
  assert.ok(imported.some((category) => category.id === "preferences") && imported.some((category) => category.id === "browser-history"));
  assert.ok(!redo.some((line) => /not imported/.test(line)));
  const edith = join(home, ".edith");
  assert.deepEqual(JSON.parse(readFileSync(join(edith, "desktop-preferences.json"), "utf8")), { autoDoneDays: 3, showUsage: false, modelDone: false, laterField: "kept" });
  // Written through the preferences store: its copy is kept beside it.
  assert.ok(existsSync(join(edith, "desktop-preferences.json.bak")));
  const visits = createVisitStore({ path: join(edith, "browser-visits.json") });
  assert.deepEqual(visits.list().map(({ url, title }) => [url, title]), [["https://example.org/page", "Example page"]]);
  assert.ok(existsSync(join(edith, "bookmarks.json")));
});

test("an export from 6.4 (without preferences or history) still imports", () => {
  const { folder } = exportData(join(base, "export-64"), { home: machineA(), version: "6.4.0" });
  // What 6.4 wrote: its own categories only.
  const manifestPath = join(folder, MANIFEST_NAME);
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  manifest.categories = manifest.categories.filter((entry) => !["preferences", "browser-history"].includes(entry.id));
  writeFileSync(manifestPath, JSON.stringify(manifest));
  rmSync(join(folder, DATA_FOLDER, "desktop-preferences.json")); rmSync(join(folder, DATA_FOLDER, "browser-visits.json"));
  const home = fresh("from-64");
  const { imported } = importData(folder, { home });
  assert.ok(imported.some((category) => category.id === "memory"));
  assert.equal(existsSync(join(home, ".edith", "desktop-preferences.json")), false);
  assert.equal(existsSync(join(home, ".edith", "browser-visits.json")), false);
});

test("6.4 reading a newer export finds only the categories it knows", () => {
  // 6.4's readExport keeps the manifest's categories it has by id; the new ones have ids it does not know.
  const { folder } = exportData(join(base, "export-for-64"), { home: machineA(), version: "27.1.0" });
  const manifest = JSON.parse(readFileSync(join(folder, MANIFEST_NAME), "utf8"));
  assert.equal(manifest.format, "edith-export");
  assert.equal(manifest.version, 1);
  const ids = readExport(folder).categories.map((category) => category.id);
  assert.ok(ids.includes("preferences") && ids.includes("browser-history"));
});

test("an unusable preferences or history file in an export is left out and said, the rest imports", () => {
  const { folder } = exportData(join(base, "export-damaged"), { home: machineA(), version: "27.1.0" });
  writeFileSync(join(folder, DATA_FOLDER, "browser-visits.json"), "[not json");
  writeFileSync(join(folder, DATA_FOLDER, "desktop-preferences.json"), "[1, 2]");
  const home = fresh("damaged");
  write(join(home, ".edith", "desktop-preferences.json"), JSON.stringify({ autoDoneDays: 14 }));
  // Without --replace: the unusable preferences are not a conflict, nothing here is touched.
  const { imported, redo, backup } = importData(folder, { home });
  assert.equal(backup, null);
  assert.ok(!imported.some((category) => ["preferences", "browser-history"].includes(category.id)));
  assert.ok(imported.some((category) => category.id === "memory"));
  assert.ok(redo.includes("Browser history: not imported (the file in the export could not be read)."), redo.join("\n"));
  assert.ok(redo.includes("Desktop preferences: not imported (the file in the export could not be read)."), redo.join("\n"));
  assert.deepEqual(JSON.parse(readFileSync(join(home, ".edith", "desktop-preferences.json"), "utf8")), { autoDoneDays: 14 });
  assert.equal(existsSync(join(home, ".edith", "browser-visits.json")), false);
});

test("an unreadable history file here is not exported, and the export says so", () => {
  const home = machineA();
  write(join(home, ".edith", "browser-visits.json"), "garbage");
  const { folder, manifest } = exportData(join(base, "export-unreadable"), { home, version: "27.1.0" });
  assert.equal(existsSync(join(folder, DATA_FOLDER, "browser-visits.json")), false);
  assert.ok(manifest.not_moved.includes("Browser history: not exported (the file could not be read)"));
});

test("--replace moves this computer's preferences aside and restores the export's", () => {
  const { folder } = exportData(join(base, "export-replace-prefs"), { home: machineA(), version: "27.1.0" });
  const home = fresh("replace-prefs");
  write(join(home, ".edith", "desktop-preferences.json"), JSON.stringify({ autoDoneDays: 14, showUsage: true }));
  assert.throws(() => importData(folder, { home }), /Desktop preferences/);
  const { backup } = importData(folder, { home, replace: true });
  assert.deepEqual(JSON.parse(readFileSync(join(backup, "desktop-preferences.json"), "utf8")), { autoDoneDays: 14, showUsage: true });
  assert.equal(JSON.parse(readFileSync(join(home, ".edith", "desktop-preferences.json"), "utf8")).autoDoneDays, 3);
});

test("an import never follows a link in place of the history file", (t) => {
  const { folder } = exportData(join(base, "export-history-link"), { home: machineA(), version: "27.1.0" });
  const elsewhere = join(base, "elsewhere-visits.json");
  writeFileSync(elsewhere, JSON.stringify({ version: 1, visits: [{ url: "https://linked.example/", title: "Linked", at: RECENT }] }));
  const historyFile = join(folder, DATA_FOLDER, "browser-visits.json");
  rmSync(historyFile);
  try { fs.symlinkSync(elsewhere, historyFile, "file"); } catch { t.skip("this account cannot make links"); return; }
  const home = fresh("history-link");
  const { imported, redo } = importData(folder, { home });
  assert.ok(!imported.some((category) => category.id === "browser-history"));
  assert.ok(redo.includes("Browser history: not imported (the file in the export could not be read)."));
  assert.equal(existsSync(join(home, ".edith", "browser-visits.json")), false);
});

test("the desktop moves each bot's own skills and memory and leaves machine sign-ins behind", () => {
  const source = machineA(), home = fresh("desktop");
  const origin = dataDir({ home: source });
  write(join(origin, "bots", "bot-1", "memory", "local.md"), "first bot");
  write(join(origin, "bots", "bot-2", "skills", "pstack-how.md"), "second bot");
  write(join(origin, "scripts", "unused.ps1"), "retired script marker");
  const { folder } = exportData(fresh("move"), { home: source });
  assert.doesNotMatch(allText(folder), /retired script marker|sk-secret|graph-token-marker/);
  const { view, review } = reviewDesktopImport(folder, { home });
  assert.match(view.notMoved.join(" "), /GitHub CLI/);
  assert.doesNotMatch(JSON.stringify(view), /first bot|second bot|sk-secret|digest/);
  const running = (target, own) => { assert.equal(target, home); assert.deepEqual(own, [55]); return []; };
  const { imported, backup, redo } = finishDesktopImport({ folder, review, ownProcesses: [55] }, { home, running });
  assert.equal(backup, null);
  assert.ok(imported.some(item => item.id === "bots"));
  assert.match(redo.join(" "), /GitHub/);
  const destination = dataDir({ home });
  assert.equal(readFileSync(join(destination, "bots", "bot-1", "memory", "local.md"), "utf8"), "first bot");
  assert.equal(readFileSync(join(destination, "bots", "bot-2", "skills", "pstack-how.md"), "utf8"), "second bot");
  assert.equal(existsSync(join(destination, "bots", "bot-1", "skills")), false);
});

test("desktop import refuses other processes, new conflicts and changed bytes without losing the existing profile", () => {
  const source = machineA(), home = fresh("with-local-data");
  const { folder } = exportData(fresh("review-before-overwrite"), { home: source });
  const { review } = reviewDesktopImport(folder, { home });
  assert.throws(() => finishDesktopImport({ folder }, { home }), /Review/);
  assert.throws(() => finishDesktopImport({ folder, review }, { home, running: () => [{ pid: 1 }] }), /Another Orion/);
  assert.equal(checkDesktopImport({ folder, review }, { home }), true);
  const original = join(dataDir({ home }), "memory", "local.md");
  write(original, "my original");
  const apply = reviewed => finishDesktopImport({ folder, review: reviewed }, { home, running: () => [] });
  assert.throws(() => checkDesktopImport({ folder, review }, { home }), /changed/);
  assert.throws(() => apply(review), /changed/);
  const second = reviewDesktopImport(folder, { home });
  assert.equal(second.view.categories.find(item => item.label === "Memories").conflict, true);
  const changed = join(folder, DATA_FOLDER, "memory", "office.md");
  const content = readFileSync(changed, "utf8");
  write(changed, content.replace("5th", "8th"));
  assert.throws(() => apply(second.review), /changed after review.*Nothing was imported/);
  assert.equal(readFileSync(original, "utf8"), "my original");
  assert.equal(existsSync(join(dataDir({ home }), "schedule.json")), false);
  write(changed, content);
  const { backup } = apply(second.review);
  assert.equal(readFileSync(join(backup, "memory", "local.md"), "utf8"), "my original");
});

test("an import refuses an export that overlaps the profile it would replace", () => {
  const source = machineA(), home = machineA();
  const { folder } = exportData(join(dataDir({ home }), "memory", "export"), { home: source });
  assert.throws(() => previewImport(folder, { home }), /outside your Orion data folder/);
});
