import test from "node:test";
import assert from "node:assert/strict";
import { schedulerNotice, scheduleLoadError, jobErrorText, describeSchedule, scheduleFrom, whenFromSchedule, DEFAULT_WHEN, DAYS,
  scheduleFileNoticeText, scheduleFileNoticeDismissed, dismissScheduleFileNotice } from "../src/desktop/renderer/schedule-view.js";

// --- A schedule's text and the When fields (#263) ------------------------------

const clock = (hour, minute) => new Date(2000, 0, 1, hour, minute).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });

test("a schedule's text survives the When fields: text -> form -> text", () => {
  for (const spec of ["0 8 * * 1-5", "30 7 * * *", "5 21 * * 0", "0 9 * * 6", "every 2h", "every 15m", "every 1d", "at 2026-12-01 09:05", "*/5 * * * *", "0 8 1 * *"]) {
    assert.equal(scheduleFrom(whenFromSchedule(spec)), spec, spec);
  }
  // Other spellings come back in the form's own.
  assert.equal(scheduleFrom(whenFromSchedule("every 15 M")), "every 15m");
  assert.equal(scheduleFrom(whenFromSchedule("once 2026-12-01T9:05")), "at 2026-12-01 09:05");
  assert.equal(scheduleFrom(whenFromSchedule(null)), null, "only when I run it");
  assert.equal(scheduleFrom(whenFromSchedule("")), null);
});

test("the When fields' form for a schedule text", () => {
  assert.deepEqual(whenFromSchedule(null), { ...DEFAULT_WHEN, kind: "manual" });
  assert.deepEqual(whenFromSchedule("5 7 * * 1-5"), { ...DEFAULT_WHEN, kind: "weekdays", time: "07:05" });
  assert.deepEqual(whenFromSchedule("0 18 * * 3"), { ...DEFAULT_WHEN, kind: "weekly", time: "18:00", day: "3" });
  assert.deepEqual(whenFromSchedule("every 3h"), { ...DEFAULT_WHEN, kind: "interval", every: "3", unit: "h" });
  assert.deepEqual(whenFromSchedule("at 2027-01-02 8:30"), { ...DEFAULT_WHEN, kind: "once", at: "2027-01-02T08:30" });
  assert.deepEqual(whenFromSchedule("0 0 1 1 *"), { ...DEFAULT_WHEN, kind: "cron", cron: "0 0 1 1 *" });
  // A new form: weekdays at 08:00; an empty one-off date is not a schedule yet.
  assert.equal(scheduleFrom(DEFAULT_WHEN), "0 8 * * 1-5");
  assert.equal(scheduleFrom({ ...DEFAULT_WHEN, kind: "once", at: "" }), "");
  assert.equal(scheduleFrom({ ...DEFAULT_WHEN, kind: "daily", time: "" }), "0 8 * * *", "no time means 08:00");
  assert.equal(scheduleFrom({ ...DEFAULT_WHEN, kind: "cron", cron: "  0 6 * * *  " }), "0 6 * * *");
});

test("a schedule in words", () => {
  assert.equal(describeSchedule("every 1h"), "Every hour");
  assert.equal(describeSchedule("every 2h"), "Every 2 hours");
  assert.equal(describeSchedule("every 15m"), "Every 15 minutes");
  assert.equal(describeSchedule("every 1d"), "Every day");
  assert.equal(describeSchedule("0 8 * * *"), `Every day at ${clock(8, 0)}`);
  assert.equal(describeSchedule("30 7 * * 1-5"), `Weekdays at ${clock(7, 30)}`);
  assert.equal(describeSchedule("0 9 * * 2"), `Tuesdays at ${clock(9, 0)}`);
  assert.equal(DAYS[2], "Tuesday");
  assert.match(describeSchedule("at 2026-12-01 09:05"), /^Once, /);
  assert.equal(describeSchedule("0 0 1 1 *"), "0 0 1 1 *", "anything else shows as written");
});

test("blocked scheduler shows a warning with its reason instead of the default note", () => {
  const notice = schedulerNotice({ enabled: true, running: false, blocked: true, reason: "another scheduler holds the lock" });
  assert.equal(notice.tone, "warning");
  assert.match(notice.text, /another scheduler holds the lock/);
  assert.doesNotMatch(notice.text, /run while Orion is open/);
  assert.equal(schedulerNotice({ blocked: true, reason: null }).tone, "warning");
});

test("the scheduler distinguishes paused tasks from a working bot and names the active host", () => {
  // Scheduling off pauses them in every Orion process (SCHEDULER_ENABLED is shared).
  const paused = schedulerNotice({ enabled: false });
  assert.equal(paused.tone, "note");
  assert.match(paused.text, /Scheduled tasks are paused.*still message your bots/);
  assert.match(schedulerNotice({ enabled: true, running: true, here: true }).text, /This window runs/);
  assert.match(schedulerNotice({ enabled: true, running: true, here: false }).text, /Another Orion window or terminal/);
  assert.match(schedulerNotice({ enabled: true, running: false }).text, /run while Orion is open/);
  assert.equal(schedulerNotice(undefined).tone, "note");
});

test("schedule load error is read defensively", () => {
  assert.equal(scheduleLoadError({ error: "schedule.json is not valid JSON", jobs: [] }), "schedule.json is not valid JSON");
  assert.equal(scheduleLoadError({ jobs: [] }), "");
  assert.equal(scheduleLoadError({ error: 42 }), "");
  assert.equal(scheduleLoadError(null), "");
});

test("job error text appears only for failed or interrupted jobs", () => {
  assert.equal(jobErrorText({ lastStatus: "Interrupted", lastError: "Orion stopped mid-run; it won't be re-run automatically." }),
    "Orion stopped mid-run; it won't be re-run automatically.");
  assert.equal(jobErrorText({ lastStatus: "Failed", lastError: "<b>boom</b>" }), "<b>boom</b>");
  assert.equal(jobErrorText({ lastStatus: "Finished", lastError: "stale" }), "");
  assert.equal(jobErrorText({ lastStatus: "Failed", lastError: null }), "");
});

// --- A damaged schedule.json (#778) ----------------------------------------------

test("a damaged schedule file gets one quiet banner that names the kept copy, until dismissed", () => {
  assert.equal(scheduleFileNoticeText(null), "");
  assert.equal(scheduleFileNoticeText({ kept: "" }), "");
  const notice = { kept: "schedule.json.unreadable-20261211T101500123Z", at: "2026-12-11T10:15:00.123Z", folder: "~/.edith" };
  const text = scheduleFileNoticeText(notice);
  assert.match(text, /^The scheduled tasks file could not be read on .+, so Orion carried on from its last good copy\. /);
  assert.ok(text.endsWith("The damaged file is kept as schedule.json.unreadable-20261211T101500123Z in ~/.edith."));
  assert.match(scheduleFileNoticeText({ kept: notice.kept }), /could not be read, so Orion/, "no time: none is said");
  const values = new Map();
  const storage = { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) };
  assert.equal(scheduleFileNoticeDismissed(notice, storage), false);
  dismissScheduleFileNotice(notice, storage);
  assert.equal(scheduleFileNoticeDismissed(notice, storage), true);
  assert.equal(scheduleFileNoticeDismissed({ ...notice, kept: "schedule.json.unreadable-20261212T000000000Z" }, storage), false, "a newer damaged copy shows again");
});
