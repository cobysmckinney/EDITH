// The session index is kept parsed between searches and deletes while its
// file is unchanged (#526), and a search redacts only the messages it quotes.
import test, { after, mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

const fixture = fs.mkdtempSync(join(tmpdir(), "edith-session-index-cache-"));
const home = join(fixture, "home");
fs.mkdirSync(home);
process.env.HOME = home; process.env.USERPROFILE = home; process.env.EDITH_LOG = "1";
const { CONFIG_DIR } = await import("../src/constants.js");
const { saveSession } = await import("../src/sessions.js");
const { searchConversations, searchSessions } = await import("../src/learning/session-index.js");
const { INDEX_PATH, INDEX_VERSION, readIndex, forgetIndexedSessions } = await import("../src/learning/session-index-store.js");
fs.mkdirSync(CONFIG_DIR, { recursive: true });
after(() => fs.rmSync(fixture, { recursive: true, force: true }));

const conversation = (text) => ({ messages: [{ role: "user", content: text }, { role: "assistant", content: `Done: ${text}` }], model: "m", toolMode: "native" });

// Counts reads of the index file while fn runs.
function indexReads(fn) {
  const reads = mock.method(fs, "readFileSync");
  syncBuiltinESMExports();
  try { fn(); } finally { reads.mock.restore(); syncBuiltinESMExports(); }
  return reads.mock.calls.filter((call) => String(call.arguments[0]) === INDEX_PATH).length;
}

test("searches and deletes reuse the parsed index while its file is unchanged", () => {
  const printer = saveSession(conversation("the printer spooler keeps crashing"));
  const mail = saveSession(conversation("mailbox permission for the shared inbox"));
  assert.equal(searchConversations("printer").results[0].id, printer.id);
  assert.equal(indexReads(() => {
    assert.equal(searchConversations("printer").results[0].id, printer.id);
    assert.equal(searchSessions("mailbox").results[0].session_id, mail.id);
  }), 0, "an unchanged index is not read again");
  assert.equal(indexReads(() => assert.equal(forgetIndexedSessions(["never-indexed"]), 0)), 0);
  assert.equal(indexReads(() => assert.equal(forgetIndexedSessions([mail.id]), 1)), 0);
  assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(INDEX_PATH, "utf8")).docs, mail.id), false, "the entry left the file");
  assert.equal(Object.hasOwn(readIndex().docs, mail.id), false, "and the kept copy");
});

test("an index another process wrote is read again", () => {
  saveSession(conversation("a conversation about invoices"));
  searchConversations("invoices");
  assert.ok(Object.keys(readIndex().docs).length > 0);
  fs.writeFileSync(INDEX_PATH, JSON.stringify({ version: INDEX_VERSION, docs: {} }));
  assert.deepEqual(readIndex().docs, {});
  fs.rmSync(INDEX_PATH);
  assert.deepEqual(readIndex().docs, {}, "a removed index is not served from memory");
  assert.equal(forgetIndexedSessions(["anything"]), 0);
});

test("a snippet is redacted, and a match only in redacted text quotes nothing", () => {
  saveSession({ messages: [
    { role: "user", content: "the router setup: $env:GITHUB_TOKEN = 'routersecretvalue'" },
    { role: "assistant", content: "Configured." },
  ], model: "m", toolMode: "native" });
  const [found] = searchSessions("router").results;
  assert.ok(found.snippets.length > 0);
  for (const snippet of found.snippets) assert.doesNotMatch(snippet.text, /routersecretvalue/);
  assert.match(found.snippets[0].text, /router setup/);
});
