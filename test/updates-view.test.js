// Settings, Updates: one status for each state of the update service's view.
import test from "node:test";
import assert from "node:assert/strict";
import { fallbackHeadline, updateStatus, progressPercent, progressText } from "../src/desktop/renderer/updates-view.js";

const current = { version: "6.1.1", commit: "aaaaaaa1", releasedAt: "2026-11-28T00:00:00Z", checkout: false };
const latest = { version: "6.2.0", commit: "bbbbbbb2", releasedAt: "2026-11-30T00:00:00Z", channel: "stable", notes: "Faster updates." };
const view = (changes = {}) => ({ phase: "idle", available: false, blocker: "", error: "", progress: null, checkedAt: null,
  channel: "stable", current, latest: null, ready: null, server: "https://example.test/content/", last: null, ...changes });

test("before any check, the installed release and when the check comes", () => {
  const status = updateStatus(view());
  assert.equal(status.state, "unchecked");
  assert.equal(status.title, "Wingman 6.1.1");
  assert.equal(updateStatus(view({ blocker: "Update this copy with git." })).detail, "Update this copy with git.");
});

test("checked with nothing newer: up to date on the chosen channel", () => {
  const status = updateStatus(view({ latest: { ...latest, version: "6.1.1" }, checkedAt: "2026-11-30T10:00:00Z" }));
  assert.equal(status.state, "current");
  assert.equal(status.tone, "success");
  assert.match(status.detail, /newest stable release/);
  assert.equal(status.notes, null);
  assert.match(updateStatus(view({ latest, channel: "beta" })).detail, /newest beta release/);
});

test("a newer release: downloading, then ready with its notes", () => {
  const downloading = updateStatus(view({ phase: "downloading", latest, available: true }));
  assert.equal(downloading.state, "downloading");
  assert.equal(downloading.title, "Downloading Wingman 6.2.0");
  assert.deepEqual(downloading.notes, { version: "6.2.0", text: "Faster updates." });
  const ready = updateStatus(view({ latest, ready: { version: "6.2.0", commit: latest.commit } }));
  assert.equal(ready.state, "ready");
  assert.equal(ready.title, "Wingman 6.2.0 is ready");
  assert.ok(ready.notes);
  // Notes of a different release than the one ready are not shown with it.
  assert.equal(updateStatus(view({ latest, ready: { version: "6.1.9", commit: "ccccccc3" } })).notes, null);
  // A later failed check does not hide the ready release.
  const failed = updateStatus(view({ phase: "error", error: "offline", ready: { version: "6.2.0", commit: latest.commit } }));
  assert.equal(failed.state, "ready");
  assert.match(failed.detail, /offline/);
});

test("a release this copy cannot install says why; an error says what failed", () => {
  const blocked = updateStatus(view({ latest, available: true, blocker: "This copy runs from a git checkout." }));
  assert.equal(blocked.state, "blocked");
  assert.equal(blocked.detail, "This copy runs from a git checkout.");
  const error = updateStatus(view({ phase: "error", error: "The signature did not verify." }));
  assert.equal(error.state, "error");
  assert.equal(error.tone, "danger");
  assert.equal(error.detail, "The signature did not verify.");
  assert.equal(updateStatus(view({ phase: "checking" })).state, "checking");
});

test("download progress: a percentage when the size is known", () => {
  assert.equal(progressPercent(null), null);
  assert.equal(progressPercent({ phase: "downloading", received: 5, total: 0 }), null);
  assert.equal(progressPercent({ phase: "downloading", received: 250, total: 1000 }), 25);
  assert.equal(progressPercent({ phase: "downloading", received: 2000, total: 1000 }), 100);
  assert.equal(progressText({ phase: "downloading", received: 4_000_000, total: 8_000_000 }), "Downloading changed files… 50% of 8 MB");
  assert.equal(progressText({ phase: "unpacking" }), "Unpacking…");
  assert.equal(progressText(null), "Preparing…");
});

// Installed under Program Files: nothing downloads by itself, and the user
// is told why installing asks for an administrator.
test("a release that needs an administrator waits for Install update, then installs", () => {
  const waiting = updateStatus(view({ latest, available: true, needsAdmin: "install-folder" }));
  assert.equal(waiting.state, "needs-admin");
  assert.equal(waiting.title, "Wingman 6.2.0 is available");
  assert.match(waiting.detail, /installed under Program Files.*Windows asks first/);
  assert.equal(waiting.notes.version, "6.2.0");
  const installing = updateStatus(view({ phase: "installing", latest, available: true, needsAdmin: "install-folder" }));
  assert.equal(installing.state, "installing");
  assert.equal(installing.title, "Installing Wingman 6.2.0");
  assert.match(installing.detail, /administrator prompt/);
  assert.equal(progressText({ phase: "installing" }), "Installing as an administrator…");
});

test("a release that did not start: this one runs instead, and it can be tried again", () => {
  const fellBack = view({ fallback: { from: { version: "6.2.0", commit: "bbbbbbb2" }, notice: true }, latest: { ...latest, version: "6.2.0" } });
  const status = updateStatus(fellBack);
  assert.deepEqual([status.state, status.tone, status.title], ["fallback", "attention", "Wingman 6.2.0 did not start, so you are on Wingman 6.1.1"]);
  assert.match(status.detail, /newer release is installed/);
  assert.equal(fallbackHeadline(view({ fallback: { from: { version: null, commit: "bbbbbbb2" }, notice: false } })), "Wingman did not start, so you are on Wingman 6.1.1");
  assert.equal(updateStatus(view({ ...fellBack, phase: "downloading" })).state, "downloading", "a newer release on its way comes first");
});
