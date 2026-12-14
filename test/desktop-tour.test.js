import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TOUR_STEPS, BASELINE, compareVersions, fullTour, newsSince, startupTour, latestNews } from "../src/desktop/renderer/tour-steps.js";
import { placeCard, visibleRect } from "../src/desktop/renderer/tour-layout.js";
import { PLACES, FOOT_PLACES, BOT_PLACES, BOT_LINKS, SCHEDULE_PLACE, PLACE_IDS, USAGE_SETTINGS_TAB, isPlace, navLayout, placeOffered } from "../src/desktop/renderer/nav-view.js";
import { createTourStore } from "../src/desktop/tour.js";

const steps = [
  { id: "core", since: BASELINE, title: "Core" },
  { id: "five", since: "5.0.0", title: "Five" },
  { id: "five-news", since: "5.0.0", newsOnly: true, title: "Five news" },
  { id: "fivetwo", since: "5.2.0", title: "Five two" },
  { id: "future", since: "6.0.0", title: "Future" },
];

test("versions compare numerically and ignore suffixes", () => {
  assert.equal(compareVersions("5.10.0", "5.9.2"), 1);
  assert.equal(compareVersions("5.0.1", "5.0.1"), 0);
  assert.equal(compareVersions("5.0.0", "5.0.1"), -1);
  assert.equal(compareVersions("5.1.0-beta.1", "5.1.0"), 0);
});

test("first launch offers the tour and starts nothing; the tour is four steps (#755)", () => {
  assert.deepEqual(startupTour({ version: "5.0.1", seenVersion: null }), { kind: "offer" });
  const tour = fullTour();
  assert.equal(tour.kind, "tour");
  assert.deepEqual(tour.steps.map(step => step.id), ["composer", "conversation", "answer", "sidebar"],
    "the message box, watching it work, answering a request, the sidebar");
  assert.deepEqual(tour.steps, TOUR_STEPS.filter(step => !step.newsOnly));
  for (const step of tour.steps) {
    assert.equal(step.since, BASELINE, `${step.id} is in the tour, never in What's new`);
    assert.ok(step.target, `${step.id} points at something`);
  }
});

test("an update shows only the steps added since the seen release, up to the installed one", () => {
  assert.deepEqual(newsSince("4.2.0", "5.2.0", steps).map(step => step.id), ["five", "five-news", "fivetwo"]);
  assert.deepEqual(newsSince("5.0.0", "5.2.0", steps).map(step => step.id), ["fivetwo"]);
  assert.deepEqual(newsSince("5.2.0", "5.2.0", steps), []);
  const tour = startupTour({ version: "5.0.1", seenVersion: "4.0.0" });
  assert.equal(tour.kind, "news");
  assert.equal(tour.steps[0].id, "news");
  assert.match(tour.steps[0].title, /What's new in Wingman 5\.0/);
  assert.deepEqual(tour.steps[0].list, tour.steps.slice(1).map(step => step.title));
  assert.ok(tour.steps.slice(1).every(step => step.since !== BASELINE));
});

test("nothing shows when the installed release added no steps, or on a downgrade", () => {
  assert.equal(startupTour({ version: "5.0.1", seenVersion: "5.0.1" }), null);
  assert.equal(startupTour({ version: "5.0.0", seenVersion: "5.0.1" }), null);
  assert.equal(startupTour({ version: "", seenVersion: null }), null);
});

test("What's new on demand covers the newest release with steps that is installed", () => {
  const news = latestNews("5.3.0", steps);
  assert.deepEqual(news.steps.slice(1).map(step => step.id), ["fivetwo"]);
  assert.equal(latestNews("4.0.0", steps), null);
});

test("every step has text, and every release step names a valid version", () => {
  const ids = new Set();
  for (const step of TOUR_STEPS) {
    assert.ok(step.title && step.body, step.id);
    assert.match(step.since, /^\d+\.\d+\.\d+$/, step.id);
    assert.ok(!ids.has(step.id), `duplicate step ${step.id}`);
    ids.add(step.id);
    if (step.target) assert.ok(["chat", "sidebar"].includes(step.area), `${step.id} says where its target is`);
  }
});

test("the sidebar lists Skills, Memory and History as rows, Help and Settings at its foot, and no More menu", () => {
  const everywhere = navLayout({});
  assert.deepEqual(everywhere.places.map(page => page.id), ["skills", "memory", "history"]);
  assert.deepEqual(everywhere.foot.map(page => page.id), ["help", "settings"]);
  assert.deepEqual(navLayout(undefined), everywhere);
  const windows = navLayout({ windowsAdmin: true });
  assert.deepEqual(windows.places.map(page => page.id), ["skills", "memory", "history", "scripts", "changes"]);
  assert.ok([...windows.places, ...windows.foot].every(page => page.label && page.icon), "every row is labelled");
  // Every place has a row or a link in the sidebar; Usage is a tab of Settings now.
  assert.deepEqual([...PLACES, ...FOOT_PLACES, ...BOT_PLACES].map(page => page.id).sort(), [...PLACE_IDS].sort());
  assert.deepEqual([...PLACE_IDS].sort(), ["bots", "changes", "help", "history", "memory", "scripts", "settings", "skills"]);
  assert.equal(isPlace("usage"), false);
  // Schedule is the Bots page's Upcoming view (#757): not a place of its own,
  // but the request its link (and older callers) make.
  assert.equal(isPlace(SCHEDULE_PLACE), false);
  assert.deepEqual(BOT_LINKS.map(link => [link.id, link.label, link.request, link.view]), [["bots", "All bots", "bots", "all"], ["upcoming", "Upcoming", SCHEDULE_PLACE, "upcoming"]]);
  assert.deepEqual(BOT_PLACES.map(place => place.id), ["bots"]);
  assert.equal(USAGE_SETTINGS_TAB, "usage");
  assert.equal(placeOffered("scripts", { windowsAdmin: false }), false);
  assert.equal(placeOffered("scripts", undefined), true);
  assert.equal(placeOffered("help", { windowsAdmin: false }), true);
});

test("every tour step in the sidebar points at a row people can see, never into a menu", () => {
  // Settings keeps its id, #settings; the other places are #nav-<id>.
  const ids = new Set([...PLACE_IDS.filter(id => id !== "settings").map(id => `#nav-${id}`), ...BOT_LINKS.map(link => `#nav-${link.id}`), "#settings", "#places", "#new-chat", "#sidebar", ".bots-group", ".sidebar-top .brand"]);
  for (const step of TOUR_STEPS) {
    assert.equal(step.reveal, undefined, step.id);
    if (step.area === "sidebar") assert.ok(ids.has(step.target), `${step.id}: ${step.target}`);
    assert.doesNotMatch(step.body, /\bunder More\b|in the More menu/, step.id);
  }
});

test("the card sits beside its target and inside the window", () => {
  const viewport = { width: 1100, height: 800 };
  const card = { width: 340, height: 200 };
  const sidebarItem = { top: 300, left: 10, bottom: 336, right: 250, width: 240, height: 36 };
  assert.deepEqual(placeCard(sidebarItem, card, viewport), { side: "right", top: 218, left: 264 });
  const composer = { top: 680, left: 300, bottom: 780, right: 1080, width: 780, height: 100 };
  const above = placeCard(composer, card, viewport);
  assert.equal(above.side, "above");
  assert.ok(above.left + card.width <= viewport.width - 12);
  const whole = { top: 0, left: 0, bottom: 800, right: 1100, width: 1100, height: 800 };
  assert.equal(placeCard(whole, card, viewport).side, "center");
  assert.equal(placeCard(null, card, viewport).side, "center");
});

test("hidden or off-screen targets have no visible rectangle", () => {
  const viewport = { width: 800, height: 600 };
  assert.equal(visibleRect({ top: 0, left: 0, bottom: 0, right: 0, width: 0, height: 0 }, viewport), null);
  assert.equal(visibleRect({ top: 700, left: 0, bottom: 740, right: 100, width: 100, height: 40 }, viewport), null);
  assert.deepEqual(visibleRect({ top: 580, left: 10, bottom: 640, right: 110, width: 100, height: 60 }, viewport),
    { top: 580, left: 10, bottom: 600, right: 110, width: 100, height: 20 });
});

test("the tour store records the installed release and ignores a damaged file", () => {
  const directory = mkdtempSync(join(tmpdir(), "edith-tour-"));
  try {
    const path = join(directory, "desktop-tour.json");
    const store = createTourStore(path, "5.1.0");
    assert.deepEqual(store.view(), { version: "5.1.0", seenVersion: null, notes: "" });
    assert.deepEqual(store.markSeen(), { version: "5.1.0", seenVersion: "5.1.0", notes: "" });
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { version: 1, seenVersion: "5.1.0" });
    writeFileSync(path, "{not json");
    assert.equal(store.view().seenVersion, null);
    writeFileSync(path, JSON.stringify({ seenVersion: "<script>" }));
    assert.equal(store.view().seenVersion, null);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
