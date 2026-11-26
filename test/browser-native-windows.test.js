// EDITH's browser opens no window for a page, and keeps what it writes and
// holds to itself: what a page asked for and did not get, screenshots, the
// profile. The tabs themselves are checked in Electron (test/desktop-smoke.js).
import test from "node:test";
import assert from "node:assert/strict";
import { pageRequestNotes, PAGE_REQUEST_KINDS } from "../src/browser/page-requests.js";

test("what a page asked for and did not get is told once each, in words", () => {
  assert.deepEqual(pageRequestNotes([]), []);
  const [limit] = pageRequestNotes(new Set(["tab_limit"]), { maxTabs: 12 });
  assert.match(limit, /already has 12 tabs open, the most allowed, so none was opened/);
  assert.match(limit, /close_tab/);
  const [address] = pageRequestNotes(["not_web", "not_web"]);
  assert.match(address, /not a web page, so none was opened/);
  // An unknown kind says nothing; the order does not depend on arrival.
  assert.deepEqual(pageRequestNotes(["something_else"]), []);
  assert.deepEqual(pageRequestNotes(["not_web", "tab_limit"], { maxTabs: 12 }), pageRequestNotes(["tab_limit", "not_web"], { maxTabs: 12 }));
  for (const kind of PAGE_REQUEST_KINDS) assert.equal(pageRequestNotes([kind], { maxTabs: 12 }).length, 1, kind);
});
