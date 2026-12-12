// Settings, Updates: one status for each state of the update service's view.
import test from "node:test";
import assert from "node:assert/strict";
import { fallbackHeadline, updateStatus, progressPercent, progressText, settingsDot, updateBar } from "../src/desktop/renderer/updates-view.js";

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

// The bar above the conversation (#728): today's bar for a release ready to
// start; for one that needs an administrator, the same bar says so and offers
// Install…, and the sidebar's Settings button has a dot.
test("a needsAdmin view shows the bar and the Settings dot; a ready view still shows today's bar", () => {
  const waiting = view({ latest, available: true, needsAdmin: "install-folder", checkedAt: "2026-11-30T10:00:00Z" });
  assert.deepEqual(updateBar(waiting), { state: "needs-admin", key: `needs-admin:${latest.commit}`, title: "Wingman 6.2.0 is available.",
    detail: "An administrator needs to install it." });
  assert.equal(settingsDot(waiting), true);
  // A failed install says why and still offers Install….
  const refused = updateBar({ ...waiting, phase: "error", error: "No administrator approved it, so nothing was installed." });
  assert.equal(refused.state, "needs-admin");
  assert.equal(refused.detail, "An administrator needs to install it. No administrator approved it, so nothing was installed.");
  assert.equal(settingsDot({ ...waiting, phase: "error", error: "x" }), true);

  const ready = view({ latest, ready: { version: "6.2.0", commit: latest.commit, releasedAt: latest.releasedAt } });
  assert.deepEqual(updateBar(ready), { state: "ready", key: latest.commit, title: "Wingman 6.2.0 is ready.",
    detail: "Restart to use it; running tasks keep going and open here when they finish." });
  assert.equal(settingsDot(ready), false);

  // No bar: nothing newer, a newer release downloading by itself, or one this copy cannot install.
  for (const quiet of [view(), view({ latest, available: true }), view({ phase: "downloading", latest, available: true }),
    view({ latest, available: true, needsAdmin: "install-folder", blocker: "Update this copy with git." }), null]) {
    assert.equal(updateBar(quiet), null);
    assert.equal(settingsDot(quiet), false);
  }
});

test("while an administrator installs it: Updating… with the step and percent the update wrote", () => {
  const installing = (progress) => updateBar(view({ phase: "installing", latest, available: true, needsAdmin: "install-folder", progress }));
  assert.deepEqual(installing({ phase: "installing" }), { state: "installing", key: `installing:${latest.commit}`, percent: null,
    title: "Updating to Wingman 6.2.0…", detail: "Approve the Windows administrator prompt." });
  assert.equal(installing({ phase: "installing", step: "Dependencies", percent: null }).detail, "Dependencies");
  const running = installing({ phase: "installing", step: "Desktop runtime", percent: 40 });
  assert.equal(running.detail, "Desktop runtime · 40%");
  assert.equal(running.percent, 40);
  assert.equal(settingsDot(view({ phase: "installing", latest, available: true, needsAdmin: "install-folder" })), false);
  // Settings, Updates shows the same progress.
  assert.equal(progressPercent({ phase: "installing", step: "Desktop runtime", percent: 40 }), 40);
  assert.equal(progressText({ phase: "installing", step: "Desktop runtime", percent: 40 }), "Installing as an administrator: Desktop runtime… 40%");
  assert.equal(progressText({ phase: "installing", step: "Dependencies", percent: null }), "Installing as an administrator: Dependencies…");
});
