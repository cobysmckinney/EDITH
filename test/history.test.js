// Bot recall, conversation retention and desktop launch timings.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fixtureHome, removeTree } from "./helpers/fixture-home.js";

const { workspace } = fixtureHome("history", { workspace: true });
const { SESSION_DIR } = await import("../src/constants.js");
const sessions = await import("../src/sessions.js");
const { searchConversations } = await import("../src/learning/session-index.js");
const { installHistoryHandlers } = await import("../src/desktop/history.js");
const { createLaunchTimings, launchOrigin, LAUNCHED_AT_ENV } = await import("../src/desktop/launch-timings.js");
const view = await import("../src/unreadable-sessions.js");
const { sanitizeDiagnostic } = await import("../src/diagnostics.js");
beforeEach(() => removeTree(SESSION_DIR));

const conversation = (text, reply = "Done.", extra = {}) => ({ messages: [{ role: "user", content: text }, { role: "assistant", content: reply }], workspace, ...extra });

// The rows History lists, as main.js builds them: bots' sessions left out.
const rows = (exclude = new Set()) => sessions.groupSessionsByConversation(sessions.listSessions().filter((entry) => !exclude.has(entry.id)))
  .map(({ id, ids, title, kept }) => ({ id, ids, title, kept }));

// main.js's handlers: name -> function.
function handlers(chats = {}) {
  const registered = new Map();
  installHistoryHandlers({ handle: (name, fn) => registered.set(name, fn), chats, sessionList: rows });
  return { call: (name, ...args) => registered.get(name)(...args), registered };
}

test("the renderer cannot enumerate or search stored conversations or change them by session id", () => {
  assert.deepEqual([...handlers().registered.keys()], ["chats:keep", "sessions:storage"]);
});

test("a word that appears only inside an old conversation finds it, with a snippet (#209)", () => {
  const vpn = sessions.saveSession(conversation("can you help me with something", "Restart the Contoso VPN client, then sign in again.")).id;
  sessions.saveSession(conversation("Plan the offsite", "Book the venue."));
  const found = searchConversations("contoso vpn");
  assert.deepEqual(found.results.map((result) => result.id), [vpn]);
  assert.match(found.results[0].snippet, /Contoso VPN/);
  assert.equal(found.pending, 0);
  // Every word must be in the conversation; a prefix of four or more letters matches.
  assert.deepEqual(searchConversations("contoso venue").results, []);
  assert.deepEqual(searchConversations("restar").results.map((result) => result.id), [vpn]);
  assert.throws(() => searchConversations(""), /1 to 500/);
  assert.throws(() => searchConversations("x".repeat(501)), /1 to 500/);
  assert.throws(() => searchConversations(42), /1 to 500/);
});

test("search shows one row per conversation and never a bot's sessions (#209)", () => {
  const conversationId = sessions.makeSessionId();
  const older = sessions.saveSession(conversation("Fabrikam invoice", "Paid.", { conversationId })).id;
  const newer = sessions.saveSession(conversation("Fabrikam invoice", "Paid, and filed.", { conversationId })).id;
  const bot = sessions.saveSession(conversation("Fabrikam invoice from the bot", "Bot run.")).id;
  const grouped = new Map(rows(new Set([bot])).flatMap(row => row.ids.map(id => [id, row.id])));
  const found = searchConversations("fabrikam", { group: id => grouped.get(id) ?? null }).results.map((result) => result.id);
  const row = rows().find((item) => item.ids.includes(older)).id;
  assert.equal(row, newer, "the row is its newest record");
  assert.deepEqual(found, [row]);
  assert.ok(!found.includes(bot), "a bot's conversation is reached from the bot");
});

test("search over a large history indexes a bounded number of sessions per call", () => {
  for (let index = 0; index < 6; index++) sessions.saveSession(conversation(`Northwind shipment ${index}`));
  const first = searchConversations("northwind", { maxReindex: 4 });
  assert.equal(first.pending, 2);
  assert.equal(first.results.length, 4);
  const second = searchConversations("northwind", { maxReindex: 4 });
  assert.equal(second.pending, 0);
  assert.equal(second.results.length, 6);
});

test("renaming a saved conversation makes its name available to recall (#209)", () => {
  const id = sessions.saveSession(conversation("can you help me with something", "Sure.", { kept: false }), { automatic: true }).id;
  sessions.updateSavedConversation([id], { title: "Q3 vendor review" });
  assert.equal(rows().find((row) => row.id === id).title, "Q3 vendor review");
  assert.equal(sessions.loadSession(id).customTitle, true);
  // And search finds it by its name once the index sees the change.
  assert.deepEqual(searchConversations("vendor review").results.map((result) => result.id), [id]);
  assert.throws(() => sessions.cleanConversationTitle(" "), /1 to 80/);
});

test("letting go through the current chat clears every record and leaves other owners alone (#210)", () => {
  const conversationId = sessions.makeSessionId();
  const legacy = sessions.saveSession(conversation("Taxes", "Filed.", { conversationId })).id;
  const later = sessions.saveSession(conversation("Taxes", "Filed and paid.", { conversationId, kept: false }), { automatic: true }).id;
  const { call } = handlers({ keep: () => ({ sessionId: later }), get: () => ({ agent: { reopenSessionId: later } }) });
  const row = () => rows().find((item) => item.ids.includes(legacy));
  assert.equal(row().kept, true, "a save from before Keep counts as kept");
  call("chats:keep", "chat-000000000001", false);
  assert.equal(row().kept, false);
  assert.deepEqual([legacy, later].map((id) => sessions.loadSession(id).kept), [false, false]);
  sessions.updateSavedConversation(row().ids, { kept: true });
  assert.equal(row().kept, true);
  // A conversation another Orion process is working in.
  sessions.saveRecovery(conversation("Held"), "recovery-held-elsewhere", "another-process");
  assert.ok(sessions.updateSavedConversation(["recovery-held-elsewhere"], { title: "Mine" }).held);
});

test("Settings shows History's budget and what it holds (#210)", () => {
  sessions.saveSession(conversation("One", "1", { kept: true }));
  sessions.saveSession(conversation("Two", "2", { kept: false }), { automatic: true });
  sessions.saveSession({ ...conversation("Scheduled", "run"), title: "[Scheduled] Digest" }, { scheduledJob: "digest01" });
  const { call } = handlers();
  const storage = call("sessions:storage");
  assert.equal(storage.conversations, 2, "a scheduled run's session is not a conversation");
  assert.equal(storage.kept, 1);
  assert.ok(storage.bytes > 0);
  assert.deepEqual(Object.keys(storage.limits).sort(), ["bytes", "conversations"]);
  assert.ok(storage.limits.conversations >= 1000 && storage.limits.bytes >= 1_000_000_000);
});

test("closing 30 chats in a row leaves 30 conversations (#210)", () => {
  for (let index = 0; index < 30; index++) {
    const id = `recovery-${sessions.makeSessionId()}`;
    sessions.saveRecovery({ ...conversation(`Closed chat ${index}`), kept: false }, id, "owner-token");
    sessions.releaseRecovery(id, "owner-token");
  }
  assert.equal(rows().length, 30);
});

// --- Launch timings (#261) ----------------------------------------------------------

test("launch timings count from the launcher, once per phase, with no content", () => {
  const env = { [LAUNCHED_AT_ENV]: "1000" };
  const recorded = [];
  let clock = 1500;
  const mark = createLaunchTimings({ env, now: () => clock, record: (event, fields) => recorded.push([event, fields]) });
  assert.equal(env[LAUNCHED_AT_ENV], undefined, "a window started later does not count from this launch");
  mark("window_shown");
  clock = 2300;
  mark("active_chat_ready");
  mark("active_chat_ready");
  assert.deepEqual(recorded, [["desktop_launch", { phase: "window_shown", duration_ms: 500 }], ["desktop_launch", { phase: "active_chat_ready", duration_ms: 1300 }]]);
  const entry = sanitizeDiagnostic(...recorded[0]);
  assert.equal(entry.phase, "window_shown");
  assert.equal(entry.duration_ms, 500);
  // An inherited or unusable value falls back to this process's start.
  assert.equal(launchOrigin({ [LAUNCHED_AT_ENV]: "0" }, 10 * 60_000 + 1, 42), 42);
  assert.equal(launchOrigin({ [LAUNCHED_AT_ENV]: "not a time" }, 5000, 42), 42);
  assert.equal(launchOrigin({ [LAUNCHED_AT_ENV]: "6000" }, 5000, 42), 42);
});

test("the launcher passes its start time to the desktop process", () => {
  const source = readFileSync(new URL("../src/desktop/launch.js", import.meta.url), "utf8");
  assert.match(source, /\[LAUNCHED_AT_ENV\]: String\(launchedAt\)/);
});

test("Storage notice for conversations that could not be read (#778)", () => {
  assert.equal(view.unreadableSessionsText(undefined), "");
  assert.equal(view.unreadableSessionsText({ count: 0, folder: "~/.edith/sessions/unreadable" }), "");
  assert.equal(view.unreadableSessionsText({ count: 1, folder: "~/.edith/sessions/unreadable" }), "1 conversation could not be read (kept in ~/.edith/sessions/unreadable)");
  assert.equal(view.unreadableSessionsText({ count: 3, folder: "~/.edith/sessions/unreadable" }), "3 conversations could not be read (kept in ~/.edith/sessions/unreadable)");
  assert.equal(view.unreadableSessionsText({ count: 2 }), "2 conversations could not be read (kept in sessions/unreadable)");
});
