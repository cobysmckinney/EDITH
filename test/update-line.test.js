// The update line at the foot of the sidebar, the restart that brings the
// open chat back, and the What's new card after an update (#736, board M7).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { markup } from "./fixtures/renderer-components.js";
import { createUpdateActions, updateControls } from "../src/desktop/renderer/update-actions.js";
import { saveRestartRestore, takeRestartRestore, RESTART_RESTORE_KEY, RESTORE_MAX_AGE_MS } from "../src/desktop/renderer/restart-restore.js";
import { startupNotice, whatsNewLines, whatsNewTitle, WHATS_NEW_LINES } from "../src/desktop/renderer/whats-new-view.js";

const { UpdateLine } = await import("../src/desktop/renderer/UpdateLine.jsx");
const { UpdatesSettings } = await import("../src/desktop/renderer/UpdatesSettings.jsx");
const { FallbackBar } = await import("../src/desktop/renderer/UpdateBars.jsx");
const { Sidebar } = await import("../src/desktop/renderer/Sidebar.jsx");
const { WhatsNewCard } = await import("../src/desktop/renderer/Welcome.jsx");

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-12-12T12:00:00Z");
const latest = { version: "27.2.0", commit: "bbbbbbb2", releasedAt: "2026-12-10T00:00:00Z", channel: "stable", notes: "" };
const current = { version: "27.1.0", commit: "aaaaaaa1", releasedAt: "2026-12-01T00:00:00Z", checkout: false };
const view = (changes = {}) => ({ phase: "idle", available: false, blocker: "", error: "", progress: null, checkedAt: null,
  channel: "stable", current, latest: null, ready: null, ...changes });
const readyView = (daysAgo) => view({ latest, ready: { version: "27.2.0", commit: latest.commit, since: new Date(NOW - daysAgo * DAY).toISOString() } });
const draw = (value, props = {}) => markup(UpdateLine, { view: value, now: NOW, snooze: null, ...props });

test("the update line says to restart after current tasks finish", () => {
  const html = draw(readyView(0));
  assert.match(html, /^<div id="update-line" class="update-line" role="status" data-state="ready" data-level="0">/);
  assert.match(html, /Orion 27\.2 is ready<small>Restart after tasks finish\.<\/small>/);
  assert.match(html, /<button type="button" class="primary-button small-button">Restart<\/button>/);
  assert.match(html, /aria-label="Remind me in 3 days"/);
  assert.doesNotMatch(html, /Install…/);
});

test("needs an administrator: Install…", () => {
  const html = draw(view({ latest, available: true, needsAdmin: "install-folder" }));
  assert.match(html, /data-state="needs-admin"/);
  assert.match(html, /Orion 27\.2 is available<small>An administrator needs to install it\.<\/small>/);
  assert.match(html, /<button type="button" class="outline-button small-button">Install…<\/button>/);
  assert.doesNotMatch(html, />Restart</);
});

test("in progress: Updating… 40%, with a meter and no buttons", () => {
  const html = draw(view({ phase: "installing", latest, available: true, needsAdmin: "install-folder",
    progress: { phase: "installing", step: "Desktop runtime", percent: 40 } }));
  assert.match(html, /class="update-line working"[^>]*data-state="installing"/);
  assert.match(html, /Updating to Orion 27\.2…<small>Desktop runtime · 40%<\/small>/);
  assert.match(html, /<span class="update-line-meter" aria-hidden="true"><span style="width:40%"><\/span><\/span>/);
  assert.doesNotMatch(html, /<button/);
});

test("snoozed: nothing until three days have passed", () => {
  const snooze = { key: latest.commit, until: NOW + 3 * DAY };
  assert.equal(draw(readyView(0), { snooze }), "");
  assert.match(draw(readyView(0), { snooze, now: NOW + 3 * DAY }), /data-state="ready"/);
});

test("escalated: amber after two days, and no × after seven", () => {
  const amber = draw(readyView(2));
  assert.match(amber, /class="update-line insist"[^>]*data-level="1"/);
  assert.match(amber, /Ready for 2 days\. Restart after tasks finish\./);
  assert.match(amber, /Remind me in 3 days/);
  const firm = draw(readyView(8), { snooze: { key: latest.commit, until: NOW + DAY } });
  assert.match(firm, /class="update-line insist"[^>]*data-level="2"/);
  assert.doesNotMatch(firm, /Remind me in 3 days/);
  assert.match(firm, />Restart</);
});

test("nothing to say: no line", () => {
  for (const quiet of [null, view(), view({ latest, available: true }), view({ phase: "downloading", latest, available: true })]) {
    assert.equal(draw(quiet), "");
  }
});

// It never takes the keyboard from the composer: it is a polite status, and
// neither it nor the sidebar foot moves focus when it appears.
test("the update line never takes focus", () => {
  const source = readFileSync(new URL("../src/desktop/renderer/UpdateLine.jsx", import.meta.url), "utf8");
  const code = source.split(/\r?\n/).filter((line) => !/^\s*\/\//.test(line)).join("\n");
  assert.doesNotMatch(code, /\.focus\(|autoFocus|tabIndex=\{?["']?[0-9]/);
  assert.doesNotMatch(code, /role="alert"|aria-live="assertive"/);
  for (const html of [draw(readyView(0)), draw(readyView(8)), draw(view({ latest, available: true, needsAdmin: "install-folder" }))]) {
    assert.match(html, /role="status"/);
    assert.doesNotMatch(html, /autofocus|tabindex="[0-9]/i);
  }
  // The bar above the conversation is gone; the sidebar shows the line.
  const app = readFileSync(new URL("../src/desktop/renderer/App.jsx", import.meta.url), "utf8");
  assert.doesNotMatch(app, /<UpdateBar\b/);
  const bars = readFileSync(new URL("../src/desktop/renderer/UpdateBars.jsx", import.meta.url), "utf8");
  assert.doesNotMatch(bars, /export function UpdateBar\b/);
});

test("the sidebar shows the line at its foot, below the places", () => {
  const NOOP = () => {};
  const props = { list: [], selectedChatId: null, page: "chat", bots: [], featurePacks: { windowsAdmin: false }, collapsed: false,
    onToggle: NOOP, onSearch: NOOP, onNewChat: NOOP, onSelect: NOOP, onRename: NOOP, onSettle: NOOP, onPin: NOOP, onNavigate: NOOP,
    onOpenBot: NOOP, onRunBot: NOOP, onManageBot: NOOP, onNewBot: NOOP };
  // The real clock: a release staged just now is ready, and nothing is snoozed in this test's storage.
  const ready = view({ latest, ready: { version: "27.2.0", commit: latest.commit, since: new Date().toISOString() } });
  const html = markup(Sidebar, { ...props, update: { view: ready } });
  assert.ok(html.indexOf('id="update-line"') > html.indexOf('id="settings"'), "after the Settings button");
  assert.doesNotMatch(markup(Sidebar, props), /update-line/);
  // A reason for the dot on Settings.
  assert.match(markup(Sidebar, { ...props, settingsDot: "your settings file has a problem" }), /your settings file has a problem/);
});

test("a restart saves the open chat and its draft, and the next window takes them once", () => {
  const saved = new Map();
  const storage = { getItem: (key) => (saved.has(key) ? saved.get(key) : null), setItem: (key, value) => saved.set(key, value) };
  saveRestartRestore({ chatId: "chat-00000000000a", text: "half a thought" }, storage, NOW);
  assert.deepEqual(JSON.parse(saved.get(RESTART_RESTORE_KEY)), { chatId: "chat-00000000000a", text: "half a thought", at: NOW });
  assert.deepEqual(takeRestartRestore(storage, NOW + 5000), { chatId: "chat-00000000000a", text: "half a thought" });
  assert.equal(takeRestartRestore(storage, NOW + 6000), null, "once");
  // No chat open: nothing saved.
  saveRestartRestore({ chatId: null, text: "x" }, storage, NOW);
  assert.equal(takeRestartRestore(storage, NOW), null);
  // A restart that did not happen within a day is not brought back later.
  saveRestartRestore({ chatId: "chat-00000000000a", text: "old" }, storage, NOW);
  assert.equal(takeRestartRestore(storage, NOW + RESTORE_MAX_AGE_MS + 1), null);
  assert.equal(saved.get(RESTART_RESTORE_KEY), "", "and it is cleared");
  for (const bad of ["{not json", "[]", JSON.stringify({ chatId: 5, at: NOW }), JSON.stringify({ chatId: "c" })]) {
    saved.set(RESTART_RESTORE_KEY, bad);
    assert.equal(takeRestartRestore(storage, NOW), null, bad);
  }
});

test("App saves the restore before Restart and brings the chat and draft back", () => {
  const app = readFileSync(new URL("../src/desktop/renderer/App.jsx", import.meta.url), "utf8");
  assert.match(app, /saveRestartRestore\(/);
  assert.match(app, /restoreToApply\(handed\)/);
  assert.match(app, /restoreUnsent\(/);
});

function controlsFor(status, updates) {
  const errors = [], draft = { chatId: "chat-00000000000a", text: "Keep this thought" };
  let pending, saves = 0;
  const actions = createUpdateActions({ updates }, {
    current: () => status,
    beforeRestart() { saves++; return saveRestartRestore(draft); },
    onStatus: next => { status = next; },
    onPending: next => { pending = next; },
    onError: error => errors.push(error.message),
  });
  return { get: () => updateControls(status, pending, actions), publish: next => { status = next; },
    get saves() { return saves; }, errors, draft };
}

test("all restart buttons share one request and forget the fallback draft after rejection", async () => {
  const calls = [];
  const hold = Promise.withResolvers();
  const controls = controlsFor(readyView(0), {
    restart: draft => { calls.push(["restart", draft]); return hold.promise; },
    retry: draft => { calls.push(["retry", draft]); return Promise.resolve(); },
  });
  const first = controls.get().restart();
  await controls.get().restart();
  await controls.get().retry();
  assert.deepEqual(calls, [["restart", controls.draft]]);
  assert.equal(controls.saves, 1);
  for (const component of [UpdateLine, UpdatesSettings]) {
    assert.match(markup(component, { ...controls.get(), now: NOW }), /disabled=""[^>]*>(?:<svg.*?<\/svg>)?\s*Restarting…<\/button>/);
  }
  hold.reject(new Error("A bot is still working."));
  await first;
  assert.deepEqual(controls.errors, ["A bot is still working."]);
  assert.equal(controls.get().working, false);
  assert.equal(takeRestartRestore(), null, "ordinary launch cannot revive a rejected restart");
  controls.publish(view({ fallback: { from: latest, notice: true } }));
  controls.draft.text = "After editing";
  await controls.get().retry();
  assert.equal(controls.saves, 2);
  assert.equal(controls.get().restarting, true, "remain disabled until the window closes");
  assert.deepEqual(calls[1], ["retry", controls.draft]);
  assert.deepEqual(takeRestartRestore(), controls.draft);
  assert.match(markup(FallbackBar, controls.get()), /disabled=""[^>]*>Restarting…/);
});

test("a slow install shares progress, rejects duplicate changes and releases the controls", async () => {
  const hold = Promise.withResolvers();
  const calls = [];
  const controls = controlsFor(view({ available: true, needsAdmin: true, latest }), {
    install() { calls.push("install"); return hold.promise; },
    setChannel(channel) { calls.push(channel); return view({ channel }); },
  });
  const first = controls.get().install();
  await controls.get().install();
  await controls.get().choose("beta");
  assert.equal(controls.get().view.phase, "installing");
  assert.deepEqual(calls, ["install"]);
  const progress = view({ phase: "installing", progress: { percent: 30 } });
  controls.publish(progress);
  assert.equal(controls.get().view, progress);
  hold.resolve(readyView(0));
  await first;
  assert.ok(controls.get().view.ready);
  assert.equal(controls.get().working, false);
  await controls.get().choose("beta");
  assert.deepEqual(calls, ["install", "beta"]);
  assert.equal(controls.get().view.channel, "beta");
});

test("opening Updates during startup shares the query and a later event wins", async () => {
  let reads = 0;
  const hold = Promise.withResolvers();
  const controls = controlsFor(null, { status() { reads++; return hold.promise; } });
  const both = Promise.all([controls.get().load(), controls.get().load()]);
  const fresh = readyView(0);
  controls.publish(fresh);
  hold.resolve(view());
  await both;
  assert.equal(reads, 1);
  assert.equal(controls.get().view, fresh);
});

const NOTES = `# Orion 27.2

## New

- **Settings** are regrouped into five plain tabs and [Advanced](https://example.test/docs). Search still finds every setting.
- One update line at the foot of the sidebar waits for you.
- Dictation works offline.

Changes:

- A fourth thing that is new in this release.
- A fifth one, which the card leaves out.
- …and 12 more
`;

test("What's new: up to four plain lines from the notes the release carries", () => {
  assert.deepEqual(whatsNewLines(NOTES), [
    "Settings are regrouped into five plain tabs and Advanced.",
    "One update line at the foot of the sidebar waits for you.",
    "Dictation works offline.",
    "A fourth thing that is new in this release.",
  ].slice(0, WHATS_NEW_LINES));
  assert.equal(whatsNewLines("- one\n- two\n- …and 3 more", 4).length, 2);
  assert.deepEqual(whatsNewLines(""), []);
  assert.deepEqual(whatsNewLines(null), []);
  const long = whatsNewLines(`- ${"word ".repeat(80)}`)[0];
  assert.ok(long.length <= 160 && long.endsWith("…"));
  assert.equal(whatsNewTitle("27.2.0"), "What's new in Orion 27.2");
});

test("What's new shows once per release: the tour's offer first, then a card after an update, then nothing", () => {
  // The tour is only ever offered (#755): the very first launch offers it.
  assert.deepEqual(startupNotice({ version: "27.2.0", seenVersion: null, notes: NOTES }), { kind: "offer" }, "the very first launch");
  const card = startupNotice({ version: "27.2.0", seenVersion: "27.1.0", notes: NOTES });
  assert.equal(card.kind, "card");
  assert.equal(card.card.title, "What's new in Orion 27.2");
  assert.equal(card.card.lines.length, 4);
  // Dismissed (markSeen records 27.2.0): it stays dismissed.
  assert.equal(startupNotice({ version: "27.2.0", seenVersion: "27.2.0", notes: NOTES }), null);
  // A nightly of the same line is not a new release.
  assert.equal(startupNotice({ version: "27.2.0-beta.20261213", seenVersion: "27.2.0", notes: NOTES }), null);
  // Nothing to say: recorded as seen without a card.
  assert.deepEqual(startupNotice({ version: "27.3.0", seenVersion: "27.2.0", notes: "" }), { kind: "seen" });
  // An update from before 27.1 also offers the steps this release added.
  const fromOld = startupNotice({ version: "27.1.0", seenVersion: "6.4.0", notes: "" });
  assert.equal(fromOld.kind, "card");
  assert.ok(fromOld.card.tour?.steps?.length || fromOld.card.tour?.length, "Show me");
  assert.equal(startupNotice({}), null);
});

test("no launch starts a tour by itself: the card and the offer replace it (#736, #755)", () => {
  const launches = [[null, "27.2.0"], ["27.1.0", "27.2.0"], ["6.4.0", "27.1.0"], ["27.2.0", "27.2.0"], ["27.2.0", "27.3.0"]];
  for (const [seenVersion, version] of launches) {
    for (const notes of [NOTES, ""]) {
      const notice = startupNotice({ version, seenVersion, notes });
      assert.ok(notice === null || ["offer", "card", "seen"].includes(notice.kind), `${seenVersion} → ${version}: ${notice?.kind}`);
    }
  }
  const app = readFileSync(new URL("../src/desktop/renderer/App.jsx", import.meta.url), "utf8");
  const startup = /function useStartupNotice[\s\S]*?\n}\n/.exec(app)?.[0] ?? "";
  assert.ok(startup, "App's startup notice");
  assert.doesNotMatch(startup, /startTour/, "the startup notice never starts a tour");
});

test("the What's new card: the lines as text, All release notes, and ×", () => {
  const card = { version: "27.2.0", title: "What's new in Orion 27.2", lines: ["<b>One</b>", "Two"], tour: null };
  const html = markup(WhatsNewCard, { card, onDismiss() {}, onTour() {}, onNotes() {} });
  assert.match(html, /<section id="whats-new" class="whats-new" aria-labelledby="whats-new-title"><h2 id="whats-new-title">What&#x27;s new in Orion 27\.2<\/h2>/);
  assert.match(html, /<li>&lt;b&gt;One&lt;\/b&gt;<\/li><li>Two<\/li>/);
  assert.match(html, />All release notes</);
  assert.match(html, /aria-label="Dismiss What&#x27;s new"/);
  assert.doesNotMatch(html, /Show me/);
  assert.match(markup(WhatsNewCard, { card: { ...card, tour: { steps: [] } } }), />Show me</);
  assert.equal(markup(WhatsNewCard, { card: null }), "");
  // Notes come with the installed release; the renderer fetches nothing.
  for (const file of ["whats-new-view.js", "Welcome.jsx", "UpdateLine.jsx", "App.jsx"]) {
    assert.doesNotMatch(readFileSync(new URL(`../src/desktop/renderer/${file}`, import.meta.url), "utf8"), /\bfetch\(|XMLHttpRequest/, file);
  }
});

// The next window hands the draft back as soon as it knows the chats; the
// chat's snapshot may come later and must not drop it.
test("a draft handed back before the chat's snapshot came survives it", async () => {
  const { createStore, receiveEvents, hydrate, unsentInput } = await import("../src/desktop/renderer/chat-store.js");
  let store = receiveEvents(createStore(), [{ type: "chats:status", chats: [{ id: "chat-00000000000a", title: "A", status: "idle" }], activeChatId: "chat-00000000000a" }]);
  store = unsentInput(store, "chat-00000000000a", "half a thought", 7);
  store = hydrate(store, "chat-00000000000a", { seq: 3, events: [] });
  assert.deepEqual(store.chats["chat-00000000000a"].restoreInput, { text: "half a thought", nonce: 7, ifEmpty: true });
  assert.equal(store.chats["chat-00000000000a"].hydrated, true);
});
