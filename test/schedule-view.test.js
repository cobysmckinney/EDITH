import test from "node:test";
import assert from "node:assert/strict";
import { schedulerNotice, scheduleLoadError, jobErrorText } from "../src/desktop/renderer/schedule-view.js";

test("blocked scheduler shows a warning with its reason instead of the default note", () => {
  const notice = schedulerNotice({ enabled: true, running: false, blocked: true, reason: "another scheduler holds the lock" });
  assert.equal(notice.tone, "warning");
  assert.match(notice.text, /another scheduler holds the lock/);
  assert.doesNotMatch(notice.text, /run while EDITH is open/);
  assert.equal(schedulerNotice({ blocked: true, reason: null }).tone, "warning");
});

test("unblocked scheduler keeps the existing notes", () => {
  // Scheduling off pauses them in every EDITH process (SCHEDULER_ENABLED is shared).
  assert.match(schedulerNotice({ enabled: false }).text, /turned off \(Settings/);
  assert.match(schedulerNotice({ enabled: true, running: true, here: true }).text, /This window runs/);
  assert.match(schedulerNotice({ enabled: true, running: true, here: false }).text, /Another EDITH window or terminal/);
  assert.match(schedulerNotice({ enabled: true, running: false }).text, /run while EDITH is open/);
  assert.equal(schedulerNotice(undefined).tone, "note");
});

test("schedule load error is read defensively", () => {
  assert.equal(scheduleLoadError({ error: "schedule.json is not valid JSON", jobs: [] }), "schedule.json is not valid JSON");
  assert.equal(scheduleLoadError({ jobs: [] }), "");
  assert.equal(scheduleLoadError({ error: 42 }), "");
  assert.equal(scheduleLoadError(null), "");
});

test("job error text appears only for failed or interrupted jobs", () => {
  assert.equal(jobErrorText({ lastStatus: "Interrupted", lastError: "EDITH stopped mid-run; it won't be re-run automatically." }),
    "EDITH stopped mid-run; it won't be re-run automatically.");
  assert.equal(jobErrorText({ lastStatus: "Failed", lastError: "<b>boom</b>" }), "<b>boom</b>");
  assert.equal(jobErrorText({ lastStatus: "Finished", lastError: "stale" }), "");
  assert.equal(jobErrorText({ lastStatus: "Failed", lastError: null }), "");
});
