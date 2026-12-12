// History (#209, #210): searching inside conversations, naming and keeping
// one through the desktop's IPC handlers, the renderer's grouping and row
// details, and the launch timings of the desktop (#261). No Electron: the
// handlers run against an isolated home and a stand-in chat manager.
import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const fixture = mkdtempSync(join(tmpdir(), "edith-history-"));
const originalCwd = process.cwd();
const originalEnv = { ...process.env };
const home = join(fixture, "home");
const workspace = join(fixture, "workspace");
mkdirSync(home); mkdirSync(workspace);
process.env.HOME = home; process.env.USERPROFILE = home;
process.chdir(workspace);
const { SESSION_DIR } = await import("../src/constants.js");
const sessions = await import("../src/sessions.js");
const { searchConversations } = await import("../src/learning/session-index.js");
const { installHistoryHandlers, validSearchQuery } = await import("../src/desktop/history.js");
const { createLaunchTimings, launchOrigin, LAUNCHED_AT_ENV } = await import("../src/desktop/launch-timings.js");
const view = await import("../src/desktop/renderer/history-view.js");
const { sanitizeDiagnostic } = await import("../src/diagnostics.js");
after(() => {
  process.chdir(originalCwd);
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
  Object.assign(process.env, originalEnv);
  rmSync(fixture, { recursive: true, force: true });
});
beforeEach(() => rmSync(SESSION_DIR, { recursive: true, force: true }));

const conversation = (text, reply = "Done.", extra = {}) => ({ messages: [{ role: "user", content: text }, { role: "assistant", content: reply }], workspace, ...extra });

// The rows History lists, as main.js builds them: bots' sessions left out.
const rows = (exclude = new Set()) => sessions.groupSessionsByConversation(sessions.listSessions().filter((entry) => !exclude.has(entry.id)))
  .map(({ id, ids, title, kept }) => ({ id, ids, title, kept }));

// main.js's handlers: name -> function.
function handlers({ chats = { chatWithSession: () => null }, exclude = new Set() } = {}) {
  const registered = new Map();
  let sent = 0;
  installHistoryHandlers({ handle: (name, fn) => registered.set(name, fn), chats, sessionList: () => rows(exclude), sendSessions: () => { sent++; },
    checkSessionId: (id) => { if (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,96}$/.test(id)) throw new Error("Invalid session ID."); } });
  return { call: (name, ...args) => registered.get(name)(...args), sent: () => sent };
}

test("a word that appears only inside an old conversation finds it, with a snippet (#209)", () => {
  const vpn = sessions.saveSession(conversation("can you help me with something", "Restart the Contoso VPN client, then sign in again.")).id;
  sessions.saveSession(conversation("Plan the offsite", "Book the venue."));
  const { call } = handlers();
  const found = call("sessions:search", "contoso vpn");
  assert.deepEqual(found.results.map((result) => result.id), [vpn]);
  assert.match(found.results[0].snippet, /Contoso VPN/);
  assert.equal(found.pending, 0);
  // Every word must be in the conversation; a prefix of four or more letters matches.
  assert.deepEqual(call("sessions:search", "contoso venue").results, []);
  assert.deepEqual(call("sessions:search", "restar").results.map((result) => result.id), [vpn]);
  assert.throws(() => call("sessions:search", ""), /1 to 500/);
  assert.throws(() => call("sessions:search", "x".repeat(501)), /1 to 500/);
  assert.throws(() => validSearchQuery(42), /1 to 500/);
});

test("search shows one row per conversation and never a bot's sessions (#209)", () => {
  const conversationId = sessions.makeSessionId();
  const older = sessions.saveSession(conversation("Fabrikam invoice", "Paid.", { conversationId })).id;
  const newer = sessions.saveSession(conversation("Fabrikam invoice", "Paid, and filed.", { conversationId })).id;
  const bot = sessions.saveSession(conversation("Fabrikam invoice from the bot", "Bot run.")).id;
  const { call } = handlers({ exclude: new Set([bot]) });
  const found = call("sessions:search", "fabrikam").results.map((result) => result.id);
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

test("renaming in History keeps the name after the conversation closes and in a new listing (#209)", () => {
  const id = sessions.saveSession(conversation("can you help me with something", "Sure.", { kept: false }), { automatic: true }).id;
  const { call, sent } = handlers();
  assert.equal(call("sessions:rename", id, "Q3 vendor review"), true);
  assert.equal(rows().find((row) => row.id === id).title, "Q3 vendor review");
  assert.equal(sessions.loadSession(id).customTitle, true);
  assert.equal(sent(), 1);
  // And search finds it by its name once the index sees the change.
  assert.deepEqual(call("sessions:search", "vendor review").results.map((result) => result.id), [id]);
  assert.throws(() => call("sessions:rename", id, " "), /1 to 80/);
  assert.throws(() => call("sessions:rename", "../x", "Name"), /Invalid session ID/);
});

test("a conversation open in a chat is renamed and kept through that chat (#209, #210)", () => {
  const id = sessions.saveSession(conversation("Errands", "Done.", { kept: false }), { automatic: true }).id;
  const calls = [];
  const chat = { id: "chat-000000000001", agent: { ready: true, conversation: [{}], reopenSessionId: id } };
  const chats = { chatWithSession: () => chat, rename: (chatId, title) => calls.push(["rename", chatId, title]),
    keep: (chatId, kept) => { calls.push(["keep", chatId, kept]); return { sessionId: id }; }, get: () => chat };
  const { call } = handlers({ chats });
  call("sessions:rename", id, "Weekend errands");
  call("sessions:keep", id, true);
  assert.deepEqual(calls, [["rename", chat.id, "Weekend errands"], ["keep", chat.id, true]]);
  assert.equal(sessions.loadSession(id).title, "Errands", "the chat saves its own conversation");
  assert.equal(sessions.loadSession(id).kept, true, "older records of it are kept too");
});

test("Keep in History marks every record; letting go clears them, and a record held elsewhere is refused (#210)", () => {
  const conversationId = sessions.makeSessionId();
  const legacy = sessions.saveSession(conversation("Taxes", "Filed.", { conversationId })).id;
  const later = sessions.saveSession(conversation("Taxes", "Filed and paid.", { conversationId, kept: false }), { automatic: true }).id;
  const { call } = handlers();
  const row = () => rows().find((item) => item.ids.includes(legacy));
  assert.equal(row().kept, true, "a save from before Keep counts as kept");
  call("sessions:keep", later, false);
  assert.equal(row().kept, false);
  assert.deepEqual([legacy, later].map((id) => sessions.loadSession(id).kept), [false, false]);
  call("sessions:keep", later, true);
  assert.equal(row().kept, true);
  assert.throws(() => call("sessions:keep", later, "yes"), /Invalid keep/);
  // A conversation another Wingman process is working in.
  sessions.saveRecovery(conversation("Held"), "recovery-held-elsewhere", "another-process");
  assert.throws(() => call("sessions:rename", "recovery-held-elsewhere", "Mine"), /open in another Wingman/);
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

// --- The renderer's view of History -----------------------------------------------

test("History groups pinned conversations first, then by period (#748)", () => {
  const now = new Date(2026, 10, 27, 15); // Friday 27 November 2026
  const at = (...date) => new Date(...date).toISOString();
  const items = [
    { id: "today", savedAt: at(2026, 10, 27, 9) },
    { id: "kept", savedAt: at(2026, 10, 27, 8), kept: true },
    { id: "yesterday", savedAt: at(2026, 10, 26, 9) },
    { id: "week", savedAt: at(2026, 10, 23, 9) },
    { id: "month", savedAt: at(2026, 10, 3, 9) },
    { id: "october", savedAt: at(2026, 9, 20, 9) },
    { id: "last-year", savedAt: at(2025, 9, 20, 9) },
  ];
  const groups = view.groupHistory(items, now);
  assert.deepEqual(groups.map((group) => group.name).slice(0, 5), ["Pinned", "Today", "Yesterday", "This week", "This month"]);
  assert.deepEqual(groups.map((group) => group.items.map((item) => item.id)),
    [["kept"], ["today"], ["yesterday"], ["week"], ["month"], ["october"], ["last-year"]]);
  assert.match(groups[5].name, /2026/);
  assert.match(groups[6].name, /2025/);
  assert.match(view.rowDate(at(2025, 9, 20, 9), now), /2025/);
  assert.doesNotMatch(view.rowDate(at(2026, 9, 20, 9), now), /2026/);
  // A row still in Chats says so; one Done by itself after idle days says that.
  assert.equal(view.rowPlace({ done: false }), "In Chats");
  assert.equal(view.rowPlace({ done: true, auto: true }), "Done automatically after idle days");
  assert.equal(view.rowPlace({ done: true }), "");
  assert.equal(view.rowPlace(undefined), "", "a conversation in no open chat");
});

test("History rows show folder, model and length; a search adds content matches with their snippet", () => {
  assert.deepEqual(view.rowDetails({ directory: "C:\\Work\\Contoso\\", workspace: "C:\\Wingman", model: "gpt-5", messageCount: 12 }), ["Contoso", "gpt-5", "12 messages"]);
  assert.deepEqual(view.rowDetails({ workspace: "/home/me/edith", messageCount: 1 }), ["edith", "1 message"]);
  const items = [{ id: "a", title: "VPN fix" }, { id: "b", title: "can you help me" }, { id: "c", title: "Offsite" }];
  assert.deepEqual(view.searchRows(items, "vpn").map((item) => item.id), ["a"], "titles match at once");
  const content = { query: "vpn", results: [{ id: "b", snippet: "…restart the VPN client…" }] };
  const found = view.searchRows(items, "vpn", content);
  assert.deepEqual(found.map((item) => item.id), ["a", "b"]);
  assert.equal(found[1].snippet, "…restart the VPN client…");
  assert.deepEqual(view.searchRows(items, "vpn client", content).map((item) => item.id), [], "results for another query are not used");
  assert.equal(view.searchRows(items, "  "), items);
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

test("History's row for conversations that could not be read (#778)", () => {
  assert.equal(view.unreadableSessionsText(undefined), "");
  assert.equal(view.unreadableSessionsText({ count: 0, folder: "~/.edith/sessions/unreadable" }), "");
  assert.equal(view.unreadableSessionsText({ count: 1, folder: "~/.edith/sessions/unreadable" }), "1 conversation could not be read (kept in ~/.edith/sessions/unreadable)");
  assert.equal(view.unreadableSessionsText({ count: 3, folder: "~/.edith/sessions/unreadable" }), "3 conversations could not be read (kept in ~/.edith/sessions/unreadable)");
  assert.equal(view.unreadableSessionsText({ count: 2 }), "2 conversations could not be read (kept in sessions/unreadable)");
});
