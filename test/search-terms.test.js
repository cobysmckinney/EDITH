import test from "node:test";
import assert from "node:assert/strict";
import { rankDocuments } from "../src/search-terms.js";

test("ranking counts overlapping prefixes once per term and caps each document's weight", () => {
  const first = { item: "first", head: ["printer", "printing"], body: ["print", "printer", "printing", "print"] };
  const second = { item: "second", head: new Set(["printer"]), body: ["printer", "print", "print"] };
  const other = { item: "other", head: ["reprint"], body: ["start"] };
  const weight = Math.log(1 + 4 / 2.5);
  assert.deepEqual(rankDocuments("print printers print art", [first, second, other]), [
    { item: "first", score: weight * 6 + weight * 4, matched: 2 },
    { item: "second", score: weight * 6 + weight * 4, matched: 2 },
  ]);
});

test("matching later query terms still preserves document order on equal scores", () => {
  const documents = ["dogs", "cats"].map((item) => ({ item, head: [], body: [item.slice(0, -1)] }));
  assert.deepEqual(rankDocuments("cat dog", documents).map(({ item }) => item), ["dogs", "cats"]);
  assert.deepEqual(rankDocuments("the and", documents), []);
  assert.deepEqual(rankDocuments("cats", []), []);
});

test("pasting thousands of unrelated terms preserves the short query's exact matches, scores and ties", () => {
  const docs = ["printing", "printers", "print", "printer", "unrelated"].map(item => ({
    item, head: new Set([item]), body: [item, item, item, item, "starting", "arts"],
  }));
  const query = "print start art printer printing";
  const paste = Array.from({ length: 2000 }, (_, index) => `unused${index}`).join(" ");
  assert.deepEqual(rankDocuments(query + " " + paste, docs), rankDocuments(query, docs));
});
