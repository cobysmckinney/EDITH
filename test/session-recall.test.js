import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { fixtureHome, removeTree, spyOnFs } from "./helpers/fixture-home.js";

fixtureHome("session-recall");
const { CONFIG_DIR, SESSION_DIR } = await import("../src/constants.js");
const { withBotKnowledge } = await import("../src/bot-knowledge.js");
const { default: learning } = await import("../src/features/learning.js");
const { loadSession, saveRecovery, saveSession, sessionPath, updateSavedConversation } = await import("../src/sessions.js");
const { recallFilter } = await import("../src/learning/recall.js");
const { refreshSessionIndex, searchSessions } = await import("../src/learning/session-index.js");
const { INDEX_DIR, INDEX_PATH, INDEX_VERSION } = await import("../src/learning/session-index-store.js");
const { session_read, session_search } = learning.handlers;

beforeEach(() => {
  removeTree(CONFIG_DIR);
  mkdirSync(SESSION_DIR, { recursive: true });
});

const chat = (content, extra = {}) => ({ messages: [{ role: "user", content }], ...extra });
const otherBot = "01020304";

test("both recall tools and indexed terms redact automatic, renamed and imported titles before shortening", async () => {
  const generated = saveSession(chat("Beacon password=RedDoor75"));
  const long = saveSession(chat("Beacon " + "note ".repeat(8) + "sk-CedarBirch2928291Repeated"));
  const renamed = saveSession(chat("An unrelated message"));
  updateSavedConversation([renamed.id], { title: "Beacon password=Quartz925" });
  const legacy = saveSession(chat("Another unrelated message"));
  const raw = JSON.parse(readFileSync(legacy.file, "utf8"));
  raw.title = "Beacon " + "note ".repeat(8) + "sk-Trillium39383746Example";
  writeFileSync(legacy.file, JSON.stringify(raw));

  assert.match(loadSession(generated.id).title, /RedDoor75/);
  assert.match(loadSession(long.id).title, /Cedar.*\.\.\./);
  assert.equal(loadSession(renamed.id).title, "Beacon password=Quartz925");
  const search = await session_search({ query: "Beacon" });
  assert.equal(search.results.length, 4);
  const secrets = /RedDoor|Quartz|Cedar|Trillium/i;
  assert.doesNotMatch(JSON.stringify(search), secrets);
  for (const result of search.results) {
    const excerpt = await session_read({ session_id: result.session_id });
    assert.match(result.title, /Beacon.*<redacted>/);
    assert.equal(excerpt.title, result.title);
    assert.doesNotMatch(JSON.stringify(excerpt), secrets);
  }
  assert.doesNotMatch(readFileSync(INDEX_PATH, "utf8"), secrets);
  assert.deepEqual(searchSessions("RedDoor75").results, []);
});

test("old unredacted titles leave the cache even on a first search by an empty bot", async () => {
  const saved = saveSession(chat("Beacon password=RedDoor75"));
  mkdirSync(INDEX_DIR, { recursive: true });
  writeFileSync(INDEX_PATH, JSON.stringify({ version: INDEX_VERSION - 1, docs: {
    [saved.id]: { title: "Beacon password=RedDoor75", tf: { reddoor75: 3 } },
  } }));
  await withBotKnowledge(otherBot, async () => {
    assert.deepEqual(await session_search({ query: "Beacon" }), { query: "Beacon", indexed: 0, results: [] });
    assert.match((await session_read({ session_id: saved.id })).error, /No readable saved session/);
  });
  assert.equal(existsSync(INDEX_PATH), false);
  assert.equal(searchSessions("Beacon").results[0].title, "Beacon password=<redacted>");
  assert.doesNotMatch(readFileSync(INDEX_PATH, "utf8"), /RedDoor75/i);
});

test("the index cap and pending count prioritize this bot's distinct conversations, then older copies", () => {
  const oldest = saveSession(chat("Old decision"));
  const repeated = chat("Repeated checkpoint", { conversationId: "same-chat" });
  saveRecovery(repeated, "recovery-zzz", "owner");
  const latest = saveRecovery(repeated, "recovery-aaa", "owner");
  const manual = saveSession(chat("Beacon"));
  const other = saveSession(chat("Digest"), { scheduledJob: "testjob", scheduledBot: otherBot });
  const options = { allowed: recallFilter(), maxDocs: 3, maxReindex: 1 };
  const first = refreshSessionIndex(options);
  assert.deepEqual(Object.keys(first.index.docs), [manual.id]);
  assert.equal(first.pending, 2);
  assert.equal(first.omitted, 1);
  assert.equal(refreshSessionIndex(options).pending, 1);
  const third = refreshSessionIndex(options);
  assert.equal(third.pending, 0);
  assert.deepEqual(Object.keys(third.index.docs).sort(), [manual.id, latest.id, oldest.id].sort());
  withBotKnowledge(otherBot, () => {
    const search = searchSessions("Digest");
    assert.equal(search.indexed, 1);
    assert.equal(search.results[0].session_id, other.id);
    assert.equal(search.pending, undefined);
    assert.equal(search.omitted, undefined);
  });
});

test("a cold metadata listing reads in bounded steps, then uses saved time for selection", t => {
  const ids = ["recovery-older", "recovery-newer", "manual"];
  for (const [index, id] of ids.entries()) {
    const file = sessionPath(id);
    const savedAt = new Date(Date.UTC(2025, 0, index + 1)).toISOString();
    writeFileSync(file, JSON.stringify({ version: 1, savedAt, ...chat("Beacon " + id) }));
    utimesSync(file, 10, 10 + index);
  }
  const reads = spyOnFs(t, "readFileSync");
  try {
    const first = refreshSessionIndex({ maxReindex: 1 });
    assert.equal(first.incomplete, true);
    assert.deepEqual(Object.keys(first.index.docs), ["manual"]);
    const paths = reads.spy.mock.calls.map(call => call.arguments[0]);
    assert.ok(!paths.includes(sessionPath(ids[0])) && !paths.includes(sessionPath(ids[1])));
  } finally { reads.restore(); }
  assert.equal(refreshSessionIndex({ maxReindex: 1 }).incomplete, true);
  assert.equal(refreshSessionIndex({ maxReindex: 1 }).incomplete, false);
  assert.equal(searchSessions("Beacon").indexed, 3);
});
