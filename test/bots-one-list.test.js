// Bots and scheduled tasks in one list (#757, board M9): the Bots page and
// the sidebar list both, while each stays its own kind of job in
// schedule.json with its own view and actions.
import test from "node:test";
import assert from "node:assert/strict";
import { botListEntries, entryKindText, entryKindLabel, upcomingDays, upcomingDayLabel, taskSidebarView, botsPageNotice, botChatAfterSave }
  from "../src/desktop/renderer/bots-view.js";
import { schedulerNotice, backgroundOfferText, NETWORK_WAIT_LABEL } from "../src/desktop/renderer/schedule-view.js";

const bot = (id, over = {}) => ({ id, name: `Bot ${id}`, mission: "Do it", schedule: null, enabled: true, nextRunAt: null, runs: 0, recentRuns: [], ...over });
const task = (id, over = {}) => ({ id, name: `Task ${id}`, prompt: "Do it", schedule: "0 8 * * *", enabled: true, nextRunAt: null, runs: 0, newResults: 0, ...over });

test("every bot and task is listed exactly once: bots first, each in its store's order", () => {
  const entries = botListEntries([bot("b2"), bot("b1")], [task("t1"), task("t2"), { id: 7 }, null]);
  assert.deepEqual(entries.map(entry => `${entry.type}:${entry.id}`), ["bot:b2", "bot:b1", "task:t1", "task:t2"]);
  // A task made a bot between the two reads is listed once, as the bot.
  const converted = botListEntries([bot("x1")], [task("x1"), task("t9")]);
  assert.deepEqual(converted.map(entry => `${entry.type}:${entry.id}`), ["bot:x1", "task:t9"]);
  assert.deepEqual(botListEntries(null, undefined), []);
});

test("each entry says what it is and whether it learns", () => {
  assert.equal(entryKindText({ type: "bot", item: bot("b") }), "Bot · learns from each run");
  assert.equal(entryKindText({ type: "task", item: task("t") }), "Scheduled task · learns from each run: off");
  assert.equal(entryKindText({ type: "task", item: task("h", { kind: "health" }) }), "Health check");
  assert.deepEqual([bot("b"), task("t"), task("h", { kind: "health" })].map((item, index) => entryKindLabel({ type: index ? "task" : "bot", item })),
    ["Bot", "Scheduled task", "Health check"]);
});

test("a day in Upcoming is Today, Tomorrow, a weekday within the week, or a date", () => {
  const now = new Date(2026, 11, 12, 10, 0).getTime(); // a Saturday
  assert.equal(upcomingDayLabel(new Date(2026, 11, 12, 23, 59).getTime(), now), "Today");
  assert.equal(upcomingDayLabel(new Date(2026, 11, 12, 8, 0).getTime(), now), "Today", "a run that is due already");
  assert.equal(upcomingDayLabel(new Date(2026, 11, 13, 0, 0).getTime(), now), "Tomorrow");
  assert.equal(upcomingDayLabel(new Date(2026, 11, 18, 15, 0).getTime(), now), new Date(2026, 11, 18).toLocaleDateString(undefined, { weekday: "long" }));
  assert.equal(upcomingDayLabel(new Date(2026, 11, 19, 8, 0).getTime(), now), new Date(2026, 11, 19).toLocaleDateString(undefined, { day: "numeric", month: "long" }));
  assert.equal(upcomingDayLabel(new Date(2027, 0, 1, 8, 0).getTime(), now),
    new Date(2027, 0, 1).toLocaleDateString(undefined, { day: "numeric", month: "long", year: "numeric" }), "next year says the year");
});

test("Upcoming lists what is on and has a next run, soonest first, by day", () => {
  const now = new Date(2026, 11, 12, 10, 0).getTime();
  const at = (day, hour) => new Date(2026, 11, day, hour, 0).toISOString();
  const entries = botListEntries([
    bot("b1", { nextRunAt: at(13, 7), schedule: "0 7 * * *" }),
    bot("b2", { nextRunAt: null }), // on demand
    bot("b3", { nextRunAt: at(12, 9), enabled: false }), // paused
  ], [
    task("t1", { nextRunAt: at(12, 15) }),
    task("t2", { nextRunAt: at(13, 6), kind: "health" }),
    task("t3", { nextRunAt: "not a time" }),
  ]);
  const days = upcomingDays(entries, now);
  assert.deepEqual(days.map(day => [day.day, day.entries.map(entry => `${entry.id}:${entry.kind}`)]),
    [["Today", ["t1:Scheduled task"]], ["Tomorrow", ["t2:Health check", "b1:Bot"]]]);
  const first = days[0].entries[0];
  assert.equal(first.name, "Task t1");
  assert.equal(first.at, at(12, 15));
  assert.equal(first.time, new Date(2026, 11, 12, 15, 0).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }));
  assert.deepEqual(upcomingDays([], now), []);
});

test("a task's sidebar row is toned like a bot's, with its new results", () => {
  const when = iso => `at ${iso}`;
  assert.deepEqual(taskSidebarView(task("t", { nextRunAt: "N" }), when), { tone: "idle", sub: "Next at N" });
  assert.deepEqual(taskSidebarView(task("t", { lastStatus: "running" }), when), { tone: "working", sub: "Running" });
  assert.deepEqual(taskSidebarView(task("t", { enabled: false }), when), { tone: "paused", sub: "Paused" });
  assert.deepEqual(taskSidebarView(task("t", { enabled: false, newResults: 1 }), when), { tone: "unread", sub: "New result" });
  assert.deepEqual(taskSidebarView(task("t", { newResults: 3, nextRunAt: "N" }), when), { tone: "unread", sub: "3 new results" });
  assert.equal(taskSidebarView(task("t", { waitingForNetwork: true }), when).sub, NETWORK_WAIT_LABEL);
  assert.equal(taskSidebarView(task("t", { lastStatus: "failed", lastError: "boom" }), when).tone, "error");
  assert.deepEqual(taskSidebarView(task("t", { lastRunAt: "L" }), when), { tone: "idle", sub: "Last ran at L" });
  assert.deepEqual(taskSidebarView(task("t"), when), { tone: "idle", sub: "Not run yet" });
});

test("the Bots page's one footnote names bots and scheduled tasks, and keeps the Settings group's name", () => {
  const tray = { supported: true, enabled: false, tray: "the notification area" };
  const running = botsPageNotice(schedulerNotice({ enabled: true, running: true, here: true }, tray).text);
  assert.match(running, /^This window runs bots and scheduled tasks while it is open\. Closing the window keeps Wingman running in the notification area while one is scheduled\./);
  assert.equal(botsPageNotice(schedulerNotice({ enabled: false }).text), "Bots and scheduled tasks are turned off (Settings, General, Scheduled tasks).");
  assert.match(botsPageNotice(schedulerNotice({ blocked: true, reason: "locked" }).text), /^Bots and scheduled tasks can't run right now: locked$/);
  assert.match(botsPageNotice(schedulerNotice({ enabled: true, running: false }, tray).text), /^Bots and scheduled tasks run while Wingman is open\./);
  assert.match(botsPageNotice(backgroundOfferText({})), /^Run bots and scheduled tasks when Wingman is closed\?/);
  assert.equal(botsPageNotice("Run scheduled tasks and bots when Wingman is closed"), "Run scheduled tasks and bots when Wingman is closed");
});

test("Create bot and Save as a bot open the new bot's chat; every other save stays on the Bots page", () => {
  // A task made a bot: its chat, by the id make-bot answered (the task's own).
  assert.equal(botChatAfterSave({ type: "task", id: "t1" }, { jobs: [], bot: "t1" }), "t1");
  assert.equal(botChatAfterSave({ type: "task", id: "t1" }, { jobs: [] }), "t1", "an answer without the bot's id falls back to the task's");
  // A task saved as a task, a bot edited, a new task: stay.
  assert.equal(botChatAfterSave({ type: "task", id: "t1" }, null), null);
  assert.equal(botChatAfterSave({ type: "bot", id: "b1" }, null), null);
  assert.equal(botChatAfterSave("new", null), null, "a new task opens nothing");
  assert.equal(botChatAfterSave("new", { bots: [], created: "b9" }), "b9", "Create bot opens the new bot's chat");
  assert.equal(botChatAfterSave("new", { bots: [] }), null, "an answer without the new bot's id stays on the page");
  assert.equal(botChatAfterSave({ type: "bot", id: "b1" }, { bots: [], created: "b1" }), null, "an edited bot stays");
  assert.equal(botChatAfterSave(null, { bot: "x" }), null);
});
