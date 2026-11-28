// History's search in the window: the searched words highlighted where the
// search matches them, snippets as text rather than Markdown, and the message
// a conversation found by a search opens at.
import test from "node:test";
import assert from "node:assert/strict";
import { searchWords, highlightParts, bestMatch, plainExcerpt } from "../src/desktop/renderer/history-search.js";

test("the searched words are the ones the search reads: common words dropped, a plural s removed", () => {
  assert.deepEqual(searchWords("Spool  the printers, spool!"), ["printer", "spool"]);
  assert.deepEqual(searchWords("   "), []);
});

test("words are highlighted where the search matches them, never inside a word", () => {
  assert.deepEqual(highlightParts("Restarted the Spooler; printers fine", ["spool", "printer"]), [
    { text: "Restarted the ", hit: false }, { text: "Spool", hit: true }, { text: "er; ", hit: false },
    { text: "printer", hit: true }, { text: "s fine", hit: false },
  ]);
  assert.deepEqual(highlightParts("start", ["art"]), [{ text: "start", hit: false }], "never inside a word");
  // A word too short to be a prefix (termMatches) matches only as a whole word.
  assert.deepEqual(highlightParts("pr printer", ["pr"]), [{ text: "pr", hit: true }, { text: " printer", hit: false }]);
  assert.deepEqual(highlightParts("axb a.b", ["a.b"]), [{ text: "axb ", hit: false }, { text: "a.b", hit: true }], "a word is text, not a pattern");
  assert.deepEqual(highlightParts("", ["x"]), []);
  assert.deepEqual(highlightParts("plain", []), [{ text: "plain", hit: false }]);
});

test("snippets read as text, not Markdown; code and words stay", () => {
  assert.equal(plainExcerpt("## Ready A **clean** reply with [the docs](https://example.com/docs) and ![x](a.png). | Name | Count | | --- | ---: | | alpha | 1 | ```js const ready = true; ```"),
    "Ready A clean reply with the docs and x. | Name | Count | alpha | 1 | const ready = true;");
  assert.equal(plainExcerpt("Run `Get-Service spooler` on run_shell #2"), "Run Get-Service spooler on run_shell #2");
  assert.equal(plainExcerpt("and [bad](javascript:alert(1)). | alpha | 1 | | beta | 2 |"), "and bad. | alpha | 1 | beta | 2 |");
  assert.equal(plainExcerpt(undefined), "");
});

test("a found conversation opens at the message with most of the words", () => {
  assert.equal(bestMatch(["Plan my week", "The printer jammed", "Restarted the printer spooler"], ["printer", "spool"]), 2);
  assert.equal(bestMatch(["printer", "printer again"], ["printer"]), 0, "the first of equals");
  assert.equal(bestMatch(["Plan my week", "start over"], ["art"]), -1);
  assert.equal(bestMatch([], ["printer"]), -1);
});
