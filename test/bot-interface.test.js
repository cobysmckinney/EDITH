// What the bot roster and editor derive from existing jobs and open chats.
// The desktop smoke test exercises real saves through the sandboxed window.
import test from "node:test";
import assert from "node:assert/strict";
import { botLook, COLORS, SHAPES, MAIN_BOT, colorHex, facePaint } from "../src/desktop/renderer/bot-appearance.js";
import { fromHex, readHex, toHex, wheelKey, wheelPick } from "../src/desktop/renderer/color-wheel.js";
import { shapeSettings, faceShape, SHAPE_CONTROLS } from "../src/desktop/renderer/bot-shape.js";
import { BOT_STARTERS, DEFAULT_MISSION, briefingTask, editorForm, randomLook, starterProfiles } from "../src/desktop/renderer/bot-editor.js";
import { botChatStarters, botForShortcut, botForSummary, botPresence, botRoster, findBots, libraryOwnerProps, mainConversation, orion, filterEntries, upcomingDays } from "../src/desktop/renderer/bots-view.js";
import { scheduleFrom } from "../src/desktop/renderer/schedule-view.js";
import { panelLayout, sidebarForPanel } from "../src/desktop/renderer/panel-view.js";
import { COMPACT_SIDEBAR_WIDTH, SIDE_BY_SIDE_MIN_WIDTH } from "../src/desktop/renderer/browser-panel-view.js";

const scout = { id: "d4350aee", name: "Scout", enabled: true, mission: "Compare quotes" };
const bots = [scout, { ...scout, id: "d4350aef", name: "Ledger" }];
const regular = { id: "chat-a", lastActivity: 100, status: "idle", createdAt: 1 };
const newer = { ...regular, id: "chat-b", lastActivity: 110, createdAt: 2 };
const specialist = { ...regular, id: "chat-c", botId: scout.id, lastActivity: 200 };

test("the bot's library uses its own id and only Orion refreshes the main overview", () => {
  let calls = 0;
  const changed = () => { calls++; };
  const main = libraryOwnerProps(MAIN_BOT, changed);
  const specialist = libraryOwnerProps(scout.id, changed);
  assert.equal(main.botId, null);
  assert.equal(specialist.botId, scout.id);
  specialist.onChanged();
  assert.equal(calls, 0);
  main.onChanged();
  assert.equal(calls, 1);
});

test("Orion keeps the last general conversation while a specialist is selected", () => {
  const list = [newer, regular, specialist];
  assert.equal(mainConversation(list, bots, regular.id), regular);
  assert.equal(mainConversation(list, bots, specialist.id, regular), regular);
  assert.equal(mainConversation(list, bots, specialist.id, { id: "chat-gone" }), newer);
  const finished = { ...regular, settled: true };
  assert.equal(mainConversation([finished, newer], bots, null, regular), newer, "finished automatically while away");
  assert.equal(mainConversation([finished, newer], bots, specialist.id, finished), finished, "explicitly opened in History");
  assert.equal(mainConversation([specialist], null, specialist.id), null, "waits for the bot directory");
  assert.equal(mainConversation([specialist], [], specialist.id), specialist, "a deleted bot leaves a usable conversation");
  assert.equal(botForSummary(specialist, bots, "Locked"), scout);
  assert.equal(botForSummary(specialist, null).id, scout.id);
  assert.equal(botForSummary(specialist, [], "Locked").id, scout.id);
  assert.equal(botForSummary(specialist, []), null);
  assert.equal(botForSummary(regular, null), null);
  assert.equal(orion.id, MAIN_BOT);
  assert.equal(orion.schedule, undefined);
});

test("bot search ranks an exact name first and can select either duplicate by @handle", () => {
  const list = [{ ...bots[1], mission: "Work with Scout" }, { ...scout, id: "cded0123", name: "Scout Team" }, scout];
  const ids = query => findBots(orion, list, query).map(bot => bot.id);
  assert.deepEqual(ids(" SCOUT "), [scout.id, list[1].id, list[0].id]);
  assert.deepEqual(ids("@Scout-Team"), [list[1].id]);
  assert.deepEqual(ids("team compare"), [list[1].id]);
  assert.deepEqual(ids("@orion"), [orion.id]);
  assert.deepEqual(ids("missing"), []);
  list.push({ ...scout, id: "1234beef" });
  list[0].mission = "Ask @scout~1234beef to check the price";
  assert.deepEqual(ids("@scout~1234beef"), ["1234beef"]);
  assert.deepEqual(ids("ask @scout~1234beef"), [list[0].id], "plain text still searches instructions");
  assert.deepEqual(ids(""), [orion.id, ...list.map(bot => bot.id)]);
  assert.deepEqual(findBots(orion, null, "Orion"), [orion]);
});

test("the roster, task search, runs and Upcoming agree on ownership during a refresh", () => {
  const first = { id: "a1234567", name: "Compare suppliers", botId: scout.id, enabled: true, lastStatus: "running", nextRunAt: "2026-10-21T16:30:00.000Z" };
  const main = { id: "b1234567", name: "Check mail", newResults: 2, recentRuns: [{ started: "2026-12-18" }, { started: "2026-12-17" }] };
  const other = { id: "c1234567", name: "Scan calendar", recentRuns: [{ started: "2026-12-19" }] };
  const jobs = [first, main, other];
  const loading = botRoster(null, jobs);
  assert.equal(loading.bots, null);
  assert.equal(loading.entries[0].owner, undefined);
  assert.deepEqual(loading.mainBot.tasks, [main, other]);
  const roster = botRoster({ bots, workspace: "/team" }, [...jobs, { id: scout.id, name: "An older copy of Scout" }]);
  assert.equal(roster.profiles.length, 3);
  assert.equal(roster.bots[0], roster.profiles[1]);
  assert.deepEqual(roster.bots[0].tasks, [first]);
  assert.equal(roster.mainBot.workspace, "/team");
  assert.equal(roster.mainBot.unreadReports, 2);
  assert.deepEqual(roster.mainBot.recentRuns.map(run => run.taskName), ["Scan calendar", "Check mail", "Check mail"]);
  assert.equal(main.recentRuns[0].taskId, undefined, "row data stays unchanged");
  assert.equal(scout.tasks, undefined, "the saved profile stays unchanged");
  assert.equal(botPresence(roster.bots[0], specialist).state, "working");
  assert.deepEqual(filterEntries(roster.entries, "scout suppliers").map(row => row.id), [first.id]);
  assert.equal(upcomingDays(roster.entries, 1)[0].entries[0].kind, "Scout");
  assert.equal(upcomingDays(roster.entries, 1)[0].entries[0].owner, roster.bots[0]);
  const otherScout = { ...scout, id: "0000aaaa" };
  const copies = botRoster({ bots: [scout, otherScout] }, [first]);
  assert.deepEqual(copies.bots.map(bot => bot.qualifiedName), [`Scout (@Scout~${scout.id})`, "Scout (@Scout~0000aaaa)"]);
  assert.equal(upcomingDays(copies.entries, 1)[0].entries[0].kind, copies.bots[0].qualifiedName);
  const tagged = { ...first, id: "fa234567", botId: otherScout.id, prompt: "Ask @" + copies.bots[0].handle };
  const owned = botRoster({ bots: [scout, otherScout] }, [first, tagged, main]).entries;
  const find = text => filterEntries(owned, text).map(row => row.id);
  assert.deepEqual(find(" @" + copies.bots[0].handle + " suppliers"), [first.id], "match only the owner, even if another prompt mentions it");
  assert.deepEqual(find("@SCOUT~0000AAAA"), [otherScout.id, tagged.id]);
  assert.deepEqual(find("@orion mail"), [main.id]);
});

test("number keys and cycling visit the same bots in roster order without stopping on older work", () => {
  const next = id => botForShortcut(bots, id, "next-chat");
  const previous = id => botForShortcut(bots, id, "previous-chat");
  assert.deepEqual([0, 1, 2, 3, 8].map(index => botForShortcut(bots, scout.id, "chat-number", index)),
    [MAIN_BOT, scout.id, bots[1].id, null, null]);
  assert.equal(next(MAIN_BOT), scout.id);
  assert.equal(next(scout.id), bots[1].id);
  assert.equal(previous(scout.id), MAIN_BOT);
  assert.equal(next(bots[1].id), MAIN_BOT);
  assert.equal(previous(MAIN_BOT), bots[1].id);
  assert.equal(next("missing"), scout.id);
  assert.equal(botForShortcut(null, null, "next-chat"), MAIN_BOT);
  assert.equal(botForShortcut([], MAIN_BOT, "previous-chat"), MAIN_BOT);
});

test("a compact roster gives up only its own width for Browser or Files", () => {
  const room = SIDE_BY_SIDE_MIN_WIDTH + COMPACT_SIDEBAR_WIDTH;
  for (const kind of ["browser", "files"]) {
    const panel = { kind, open: true, wide: false };
    assert.equal(panelLayout(panel, { windowWidth: room, compact: true }).beside, true);
    assert.equal(panelLayout(panel, { windowWidth: room, compact: false }).solo, true);
    assert.equal(panelLayout(panel, { windowWidth: room - 1, compact: true }).solo, true);
  }
  const beside = { wantsBeside: true, compact: true, windowWidth: room };
  assert.equal(sidebarForPanel(beside), null);
  assert.equal(sidebarForPanel({ ...beside, windowWidth: room - 1 }), "hide");
  assert.equal(sidebarForPanel({ ...beside, collapsed: true, hiddenForPanel: true }), "show");
  assert.equal(sidebarForPanel({ ...beside, collapsed: true, hiddenForPanel: false }), null);
});

test("live prompts, browser handoffs and unattended reports take priority over drafts", () => {
  const draft = { text: "  Check the quote  " };
  const presence = (over, bot = scout) => botPresence(bot, { ...specialist, ...over }, undefined, draft);
  for (const profile of [orion, scout]) {
    for (const [state, detail] of [
      [{ status: "awaiting_approval" }, "Needs approval"],
      [{ status: "awaiting_approval", promptKind: "question" }, "Needs your answer"],
      [{ status: "working", browserWait: "certificate" }, "Choose a certificate in its browser"],
      [{ status: "working", browserPaused: true }, "Paused: you have the browser"],
    ]) {
      const current = presence(state, profile);
      assert.equal(current.state, "waiting");
      assert.equal(current.sub, detail);
      assert.equal(current.draft, undefined);
    }
    assert.equal(presence({ status: "working", phase: "Thinking" }, profile).state, "thinking");
    assert.equal(presence({ status: "working", phase: "Writing" }, profile).state, "working");
    assert.equal(presence({ status: "done" }, profile).state, "done");
    assert.equal(presence({ status: "error" }, profile).state, "waiting");
    assert.deepEqual(presence({}, profile), { state: "idle", tone: "idle", sub: "Check the quote", draft: true });
  }
  assert.equal(botPresence(scout, null).sub, scout.mission);
  assert.equal(presence({}, { ...scout, lastStatus: "running" }).state, "working");
  assert.equal(presence({}, { ...scout, unreadReports: 2 }).sub, "2 new reports");
  assert.equal(botPresence(scout, null, undefined, { attachments: [{}] }).sub, "Attachment");
});

test("adding colors preserves assigned faces, saved indices and random looks", () => {
  const plain = botLook(scout.id);
  assert.deepEqual(plain, { shape: 3, color: 5 });
  assert.equal(colorHex(plain.color), "#f13966");
  assert.equal(new Set(COLORS.map(([, hex]) => hex)).size, COLORS.length);
  for (let i = 0; i < 8; i++) assert.equal(facePaint(i).eyes, "white");
  for (const invalid of [null, [], { shape: -1, color: 1 }, { shape: "1", color: 4 },
    { shape: 0, color: 1.5 }, { shape: SHAPES.length, color: 0 }, { shape: 1, color: COLORS.length }]) {
    assert.deepEqual(botLook(scout.id, invalid), plain);
  }
  assert.deepEqual(botLook(MAIN_BOT), { shape: 0, color: 0 });
  assert.deepEqual(botLook(scout.id, { shape: 4, color: 1, svg: "<script>" }), { shape: 4, color: 1 });
  for (let shape = 0; shape < SHAPES.length; shape++) {
    for (let color = 0; color < COLORS.length; color++) {
      const next = randomLook({ shape, color });
      assert.notEqual(next.shape, shape);
      assert.notEqual(next.color, color);
      assert.deepEqual(botLook(MAIN_BOT, next), next);
    }
  }
});

test("all presets are editable and keep the eyes on a finite face at the slider limits", () => {
  for (let base = 0; base < SHAPES.length; base++) {
    const preset = shapeSettings(base);
    assert.deepEqual(faceShape(preset), faceShape(base));
    for (let mask = 0; mask < 2 ** SHAPE_CONTROLS.length; mask++) {
      const shape = { base };
      SHAPE_CONTROLS.forEach(([key, , min, max], i) => { shape[key] = mask & (1 << i) ? min : max; });
      const saved = botLook(scout.id, { shape: { ...shape, path: "<svg>" }, color: "#facade" });
      assert.deepEqual(saved.shape, shape);
      const { path, eyes, x, y } = faceShape(saved.shape);
      assert.match(path, /^M[0-9. LCM-]+Z$/);
      assert.ok(eyes > .45 && eyes <= 1 && x > 20 && x < 44 && y > 20 && y < 44);
      assert.notEqual(randomLook(saved).shape, base);
    }
  }
});

test("saved custom shapes accept only known bases and bounded whole-number controls", () => {
  for (const patch of [{ base: -1 }, { base: SHAPES.length }, { tilt: Infinity }, { slant: "0" }, { taper: 4.5 }, { width: 9999 }]) {
    const shape = { ...shapeSettings(2), ...patch };
    assert.equal(shapeSettings(shape), null);
    assert.deepEqual(botLook(scout.id, { shape, color: 0 }), botLook(scout.id));
  }
});

test("the wheel and keyboard share a hue, saturation and brightness, with exact hex input", () => {
  for (const color of ["#000000", "#ffffff", "#888888", "#110001", ...COLORS.map(([, hex]) => hex)]) {
    assert.equal(toHex(fromHex(color)), color);
  }
  assert.equal(readHex("  #a9E "), "#aa99ee");
  assert.equal(readHex("A4BB01"), "#a4bb01");
  for (const invalid of ["##f00", "4444", "black", "#+1f3", "##", "#fff0000a", "#a1b2cZ"]) assert.equal(readHex(invalid), null);
  const red = fromHex("#ff0000");
  assert.equal(toHex(wheelPick(red, 0, -1)), "#ff0000");
  assert.equal(toHex(wheelPick(red, 0, 3)), "#00ffff");
  assert.equal(toHex(wheelPick(red, 0, 0)), "#ffffff");
  assert.equal(toHex(wheelPick(fromHex("#000000"), 0, -1)), "#ff0000");
  assert.equal(toHex(wheelPick(fromHex("#666666"), 0, -1)), "#660000");
  assert.equal(wheelKey(red, "ArrowLeft").hue, 359);
  assert.equal(wheelKey(red, "ArrowUp").saturation, 1);
  assert.equal(wheelKey(red, "ArrowDown", 10).saturation, .9);
  assert.equal(wheelKey(red, "Tab"), null);
});

test("custom colors are opaque RGB values with visible eyes, never external paints or markup", () => {
  for (const color of ["#000000", "#FFFFFF", "#Ba415C"]) {
    const saved = botLook(scout.id, { shape: 4, color });
    assert.deepEqual(saved, { shape: 4, color: color.toLowerCase() });
    const next = randomLook(saved);
    assert.ok(Number.isInteger(next.color) && colorHex(next.color));
  }
  assert.notEqual(facePaint("#ffffff").eyes, facePaint("#000000").eyes);
  for (const color of [null, "0", "#fff", "#ff0a12cc", "red", "#1234g9", "url(https://example.org)", ["#abcdef"]]) {
    assert.equal(colorHex(color), undefined);
    assert.deepEqual(botLook(scout.id, { shape: 4, color }), botLook(scout.id));
  }
});

test("only the matching instructions get a template suggestion, even after renaming", () => {
  const opening = mission => botChatStarters({ name: "Inbox", mission })[0];
  const labels = ["Prioritize mail", "Polish a draft", "Compare sources", "Today’s brief"];
  for (const [index, label] of labels.entries()) {
    const item = opening(BOT_STARTERS[index].instructions);
    assert.equal(item.label, label);
    assert.ok(item.icon && item.text.trim());
  }
  assert.equal(opening(DEFAULT_MISSION).label, "Plan a task");
  assert.equal(opening("Take meeting notes.").label, "Work with me");
});

test("suggestions keep the template identities until a name or a face is already in use", () => {
  const inbox = BOT_STARTERS[0];
  const occupied = [{ id: "old", name: "ｉｎｂｏｘ" }, { id: "two", name: "INBOX-2" }];
  const oldFace = { color: colorHex(inbox.look.color).toUpperCase(), shape: shapeSettings(inbox.look.shape) };
  const starters = starterProfiles(occupied, () => oldFace);
  assert.equal(starters[0].name, "Inbox 3");
  assert.notDeepEqual(starters[0].look, inbox.look);
  assert.deepEqual(starters.slice(1), BOT_STARTERS.slice(1));
  assert.deepEqual(starterProfiles(occupied.toReversed(), () => oldFace), starters);
  assert.equal(inbox.name, "Inbox");
  assert.deepEqual(inbox.look, { shape: 2, color: 2 });
});

test("new profiles stay visually distinct through the 40-bot limit, including repeated templates", () => {
  const key = look => `${look.shape}:${colorHex(look.color)}`;
  const profiles = [orion], saved = new Map([[orion.id, botLook()]]);
  const lookup = id => saved.get(id);
  for (let i = 0; i < 40; i++) {
    const choices = starterProfiles(profiles, lookup);
    const blank = editorForm(null, lookup, false, choices);
    const keys = [...saved.values(), ...choices.map(choice => choice.look)].map(key);
    assert.equal(new Set(keys).size, keys.length);
    const next = i % 2 ? blank : choices[2];
    const id = String(i);
    profiles.push({ id, name: next.name || `My bot ${i}` });
    saved.set(id, next.look);
  }
  assert.equal(new Set(profiles.map(bot => bot.name)).size, profiles.length);
});

test("starter profiles are on demand and a duplicate copies only its source's profile", () => {
  const fresh = editorForm(null, botLook);
  assert.deepEqual([fresh.label, fresh.name, fresh.instructions], ["Custom", "", ""]);
  assert.equal(briefingTask(fresh), null);
  assert.equal(scheduleFrom(fresh), null);
  assert.equal(fresh.learns, true);
  assert.equal(fresh.approvalMode, "auto");
  assert.deepEqual(BOT_STARTERS.map(s => s.label), ["Inbox", "Writing", "Research", "Briefing", "Custom"]);
  assert.deepEqual(BOT_STARTERS.map(s => s.name), ["Inbox", "Writing", "Research", "Briefing", ""]);
  const briefing = { ...fresh, ...BOT_STARTERS[3] };
  assert.equal(briefingTask(briefing).schedule, "0 8 * * *");
  assert.equal(briefingTask(briefing).approvalMode, "auto");
  assert.equal(briefingTask({ ...briefing, time: "14:35" }).schedule, "35 14 * * *");
  assert.equal(briefingTask({ ...briefing, daily: false }), null);
  assert.equal(briefingTask({ ...briefing, ...BOT_STARTERS[0] }), null);
  for (const { look } of BOT_STARTERS) assert.deepEqual(botLook(scout.id, look), look);
  const item = { ...scout, name: "A".repeat(80), schedule: "10 9 * * 1-5", approvalMode: "auto", notebook: "private", runs: 8 };
  const entry = { type: "bot", item, id: item.id };
  const edit = editorForm(entry, botLook);
  assert.equal(scheduleFrom(edit), item.schedule);
  assert.equal(edit.approvalMode, "auto");
  const copy = editorForm(entry, botLook, true);
  assert.equal(copy.name.length, 80);
  assert.match(copy.name, / copy$/);
  assert.equal(copy.instructions, scout.mission);
  assert.deepEqual(copy.look, botLook(scout.id));
  assert.equal(scheduleFrom(copy), null);
  assert.equal(copy.approvalMode, "auto");
  for (const key of ["id", "notebook", "runs", "session", "workspace"]) assert.ok(!(key in copy));
  const task = editorForm({ type: "task", item: { ...item, prompt: "Repeat", approvalMode: "ask" } }, botLook);
  assert.equal(task.learns, false);
  assert.equal(task.instructions, "Repeat");
  assert.equal(task.approvalMode, "ask");
  assert.equal(scheduleFrom(task), item.schedule);
});
