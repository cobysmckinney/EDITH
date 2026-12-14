// Settings, Updates: one status for each state of the update service's view.
import test from "node:test";
import assert from "node:assert/strict";
import { automaticUpdates, fallbackHeadline, updateStatus, progressPercent, progressText, settingsDot, settingsMark, updateLine, snoozeFor, readSnooze, readyLevel, SNOOZE_MS } from "../src/desktop/renderer/updates-view.js";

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

// The update line at the foot of the sidebar (#736, board M7), which
// replaced the bar above the conversation (#728).
const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-12-12T12:00:00Z");
const readyView = (daysAgo) => view({ latest, ready: { version: "6.2.0", commit: latest.commit, releasedAt: latest.releasedAt,
  since: new Date(NOW - daysAgo * DAY).toISOString() } });
const line = (value, options = {}) => updateLine(value, { now: NOW, ...options });

test("update line, ready: Restart, and working chats keep going", () => {
  assert.deepEqual(line(readyView(0)), { state: "ready", key: latest.commit, level: 0, dismissible: true,
    title: "Wingman 6.2.0 is ready", detail: "Working chats keep going." });
  // A release staged before 27.1 recorded no time: quiet, never amber.
  assert.equal(line(view({ latest, ready: { version: "6.2.0", commit: latest.commit } })).level, 0);
  assert.equal(settingsDot(readyView(0)), false);
});

test("update line, needs an administrator: Install…, and the Settings dot", () => {
  const waiting = view({ latest, available: true, needsAdmin: "install-folder", checkedAt: "2026-11-30T10:00:00Z" });
  assert.deepEqual(line(waiting), { state: "needs-admin", key: `needs-admin:${latest.commit}`, level: 0, dismissible: true,
    title: "Wingman 6.2.0 is available", detail: "An administrator needs to install it." });
  assert.equal(settingsDot(waiting), true);
  // A failed install says why and still offers Install….
  const refused = line({ ...waiting, phase: "error", error: "No administrator approved it, so nothing was installed." });
  assert.equal(refused.state, "needs-admin");
  assert.equal(refused.detail, "An administrator needs to install it. No administrator approved it, so nothing was installed.");
  // No line: nothing newer, a newer release downloading by itself, or one this copy cannot install.
  for (const quiet of [view(), view({ latest, available: true }), view({ phase: "downloading", latest, available: true }),
    view({ latest, available: true, needsAdmin: "install-folder", blocker: "Update this copy with git." }), null]) {
    assert.equal(line(quiet), null);
    assert.equal(settingsDot(quiet), false);
  }
});

test("update line, in progress: Updating… with the step and percent the update wrote, and no ×", () => {
  const installing = (progress) => line(view({ phase: "installing", latest, available: true, needsAdmin: "install-folder", progress }));
  assert.deepEqual(installing({ phase: "installing" }), { state: "installing", key: `installing:${latest.commit}`, percent: null, level: 0,
    dismissible: false, title: "Updating to Wingman 6.2.0…", detail: "Approve the Windows administrator prompt." });
  assert.equal(installing({ phase: "installing", step: "Dependencies", percent: null }).detail, "Dependencies");
  const running = installing({ phase: "installing", step: "Desktop runtime", percent: 40 });
  assert.equal(running.detail, "Desktop runtime · 40%");
  assert.equal(running.percent, 40);
  // A snooze does not hide work under way.
  assert.equal(line(view({ phase: "installing", latest, available: true, needsAdmin: "install-folder" }),
    { snooze: { key: `installing:${latest.commit}`, until: NOW + DAY } }).state, "installing");
  assert.equal(settingsDot(view({ phase: "installing", latest, available: true, needsAdmin: "install-folder" })), false);
  // Settings, Updates shows the same progress.
  assert.equal(progressPercent({ phase: "installing", step: "Desktop runtime", percent: 40 }), 40);
  assert.equal(progressText({ phase: "installing", step: "Desktop runtime", percent: 40 }), "Installing as an administrator: Desktop runtime… 40%");
  assert.equal(progressText({ phase: "installing", step: "Dependencies", percent: null }), "Installing as an administrator: Dependencies…");
});

test("update line, snoozed: × hides that state of that release for three days", () => {
  const ready = line(readyView(0));
  const snooze = snoozeFor(ready, NOW);
  assert.deepEqual(snooze, { key: latest.commit, until: NOW + SNOOZE_MS });
  assert.equal(SNOOZE_MS, 3 * DAY);
  assert.equal(line(readyView(0), { snooze }), null);
  assert.equal(updateLine(readyView(0), { now: NOW + 3 * DAY - 1, snooze }), null, "still snoozed just before three days");
  assert.equal(updateLine(readyView(0), { now: NOW + 3 * DAY, snooze })?.state, "ready", "back after three days");
  // A snooze of another state or release does not hide this one.
  const waiting = view({ latest, available: true, needsAdmin: "install-folder" });
  assert.equal(line(readyView(0), { snooze: snoozeFor(line(waiting), NOW) }).state, "ready");
  // The stored form reads back, and anything else is no snooze.
  assert.deepEqual(readSnooze(JSON.stringify(snooze)), snooze);
  for (const bad of [null, "", "{not json", "[]", '{"key":1,"until":2}', '{"key":"x"}']) assert.equal(readSnooze(bad), null);
});

test("update line, escalated: amber after two days, and no × after seven", () => {
  assert.deepEqual([readyLevel(null, NOW), readyLevel("not a date", NOW)], [0, 0]);
  assert.equal(line(readyView(1.9)).level, 0);
  const amber = line(readyView(2));
  assert.deepEqual([amber.level, amber.dismissible, amber.detail], [1, true, "Ready for 2 days. Working chats keep going."]);
  const firm = line(readyView(7));
  assert.deepEqual([firm.level, firm.dismissible, firm.detail], [2, false, "Ready for 7 days. Working chats keep going."]);
  // An old snooze no longer hides a release ready for seven days.
  assert.equal(line(readyView(7), { snooze: { key: latest.commit, until: NOW + DAY } }).state, "ready");
  assert.equal(line(readyView(2), { snooze: { key: latest.commit, until: NOW + DAY } }), null);
});

test("the sidebar marks Settings for a problem in the settings file, then for an update waiting for an administrator", () => {
  const waiting = view({ latest, available: true, needsAdmin: "install-folder" });
  assert.equal(settingsMark(["CONTEXT_TOKENS: not a number"], waiting), "your settings file has a problem");
  assert.equal(settingsMark([], waiting), "an update needs an administrator");
  assert.equal(settingsMark(undefined, view()), "");
});

// The Wingman Update task (#729, #739): no prompt, its progress, and the
// one-time Turn on automatic updates where it is missing.
test("the update task installing a release: Updating, the downloads for it, then its steps", () => {
  const updating = (progress) => view({ phase: "updating", latest, available: true, needsAdmin: null, automatic: "on", progress });
  const status = updateStatus(updating({ phase: "downloading", received: 1, total: 4 }));
  assert.deepEqual([status.state, status.tone, status.title], ["updating", "working", "Updating to Wingman 6.2.0"]);
  assert.match(status.detail, /Wingman Update task, with no administrator prompt/);
  assert.equal(status.notes.version, "6.2.0");
  assert.deepEqual(line(updating({ phase: "downloading", received: 1, total: 4 })), { state: "installing", key: `installing:${latest.commit}`, percent: 25, level: 0, dismissible: false,
    title: "Updating to Wingman 6.2.0…", detail: "Downloading changed files… 25% of 4 B" });
  assert.equal(line(updating({ phase: "updating", step: null, percent: null })).detail, "Starting the Wingman Update task…");
  assert.equal(line(updating({ phase: "updating", step: "Dependencies", percent: 60 })).detail, "Dependencies · 60%");
  assert.equal(progressText({ phase: "updating", step: "Dependencies", percent: 60 }), "Installing: Dependencies… 60%");
  assert.equal(settingsDot(updating(null)), false);
});

test("automatic updates: on, turned off by an administrator, or offered once where they are missing", () => {
  assert.equal(automaticUpdates(view()), null, "where Wingman updates itself");
  assert.equal(automaticUpdates(view({ automatic: "missing", blocker: "A git checkout." })), null);
  assert.equal(automaticUpdates(view({ automatic: "on" })).state, "on");
  assert.match(automaticUpdates(view({ automatic: "off" })).detail, /administrator turned off the Wingman Update task/);
  assert.match(automaticUpdates(view({ automatic: "missing" })).detail, /Turn on automatic updates once/);
  const waiting = updateStatus(view({ latest, available: true, needsAdmin: "install-folder", automatic: "missing" }));
  assert.match(waiting.detail, /With automatic updates on, Windows installs updates without asking\.$/);
  // Turning them on is not installing a release.
  const turning = view({ phase: "installing", latest, available: true, needsAdmin: "install-folder", automatic: "missing", progress: { phase: "turning-on" } });
  assert.deepEqual([updateStatus(turning).state, updateStatus(turning).title], ["turning-on", "Turning on automatic updates"]);
  assert.equal(line(turning).state, "needs-admin", "the line still says the release waits");
  assert.equal(progressText({ phase: "turning-on" }), "Turning on automatic updates…");
});
