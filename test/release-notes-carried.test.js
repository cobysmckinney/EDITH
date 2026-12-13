// What's new reads the notes the installed release carries (#736): a
// stable's own docs/releases/<X.Y>.md, else the release-note fragments in its
// tree. The window gets them through tour.status; nothing is fetched, and
// release.json keeps the shape 6.4 reads. And the settings file's problems reach
// the window as plain, bounded text (#756).
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTreeSync } from "../src/core/remove-tree.js";
import { releaseNotesOf, MAX_NOTES_CHARS } from "../src/update/release.js";
import { writeReleaseStamp } from "../src/update/updater.js";
import { createTourStore } from "../src/desktop/tour.js";
import { configWarningList, MAX_CONFIG_WARNINGS } from "../src/desktop/config-warnings.js";
import { createDesktopUI } from "../src/desktop/ui.js";

const manifest = { version: "27.2.0", commit: "b".repeat(40), releasedAt: "2026-12-10T00:00:00Z", channel: "stable" };

function withFolder(run) {
  const folder = mkdtempSync(join(tmpdir(), "wingman-notes-"));
  try { return run(folder); } finally { removeTreeSync(folder); }
}

test("a stable's own notes file, without its title line", () => withFolder((folder) => {
  mkdirSync(join(folder, "docs", "releases", "unreleased"), { recursive: true });
  writeFileSync(join(folder, "docs", "releases", "27.2.md"), "\uFEFF# Wingman 27.2\r\n\r\n- Settings, regrouped.\r\n");
  writeFileSync(join(folder, "docs", "releases", "unreleased", "later.md"), "Something for the next release.\n");
  writeReleaseStamp(folder, { ...manifest, notes: "From the manifest." });
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(folder, "release.json"), "utf8"))), ["version", "commit", "releasedAt", "channel"],
    "release.json keeps the shape 6.4 reads");
  assert.equal(releaseNotesOf(folder), "- Settings, regrouped.");
  writeFileSync(join(folder, "docs", "releases", "27.2.1.md"), "# Wingman 27.2.1\n\nOne fix.\n");
  writeReleaseStamp(folder, { ...manifest, version: "27.2.1" });
  assert.equal(releaseNotesOf(folder), "One fix.");
}));

test("a beta or nightly: the fragments its tree carries, one list item each", () => withFolder((folder) => {
  assert.equal(releaseNotesOf(folder), "", "no release.json, no notes: nothing");
  const fragments = join(folder, "docs", "releases", "unreleased");
  mkdirSync(fragments, { recursive: true });
  writeFileSync(join(fragments, "README.md"), "# Release-note fragments\n\nNot a fragment.\n");
  writeFileSync(join(fragments, "b-update-line.md"), "One update line at the foot of the sidebar\nwaits for you.\n");
  writeFileSync(join(fragments, "a-settings.md"), "Settings are regrouped.\r\n");
  writeFileSync(join(fragments, "notes.txt"), "Not a fragment either.");
  writeReleaseStamp(folder, { ...manifest, version: "27.2.0-beta.20261210" });
  assert.equal(releaseNotesOf(folder), "- Settings are regrouped.\n- One update line at the foot of the sidebar waits for you.");
  // A stable whose notes file is missing falls back to them too.
  writeReleaseStamp(folder, manifest);
  assert.equal(releaseNotesOf(folder), "- Settings are regrouped.\n- One update line at the foot of the sidebar waits for you.");
  writeFileSync(join(fragments, "c-long.md"), "x".repeat(MAX_NOTES_CHARS));
  assert.equal(releaseNotesOf(folder).length, MAX_NOTES_CHARS);
}));

test("this repository's releases have notes What's new can read", () => {
  assert.equal(typeof releaseNotesOf(process.cwd()), "string");
});

test("tour.status carries the installed release's notes; markSeen records the version only", () => withFolder((folder) => {
  const path = join(folder, "desktop-tour.json");
  const store = createTourStore(path, "27.2.0", "- Settings, regrouped.");
  assert.deepEqual(store.view(), { version: "27.2.0", seenVersion: null, notes: "- Settings, regrouped." });
  store.markSeen();
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { version: 1, seenVersion: "27.2.0" }, "the file 6.4 reads, unchanged");
  assert.equal(createTourStore(path, "27.2.0").view().notes, "");
}));

test("the settings file's problems reach the window as plain, bounded text", () => {
  assert.deepEqual(configWarningList(null), []);
  assert.deepEqual(configWarningList(["A\u0000B\nC", "", 5, "  ", "ok"]), ["A B C", "ok"]);
  assert.equal(configWarningList(Array.from({ length: 50 }, (_, i) => `w${i}`)).length, MAX_CONFIG_WARNINGS);
  assert.equal(configWarningList(["x".repeat(2000)])[0].length, 500);
});

test("the desktop chat UI sends the list only when it changes", () => {
  const events = [];
  const ui = createDesktopUI((event) => events.push(event));
  const sent = () => events.filter((event) => event.type === "config-warnings").map((event) => event.warnings);
  ui.configWarnings(["CONTEXT_TOKENS=lots is not a number."]);
  ui.configWarnings(["CONTEXT_TOKENS=lots is not a number."]);
  ui.configWarnings([]);
  ui.configWarnings([]);
  assert.deepEqual(sent(), [["CONTEXT_TOKENS=lots is not a number."], []]);
});
