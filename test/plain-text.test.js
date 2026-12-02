import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The bots and schedule modules resolve ~/.edith on load: point HOME at a fixture.
const home = mkdtempSync(join(tmpdir(), "edith-plain-text-"));
const originalHome = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
process.env.HOME = home; process.env.USERPROFILE = home;
test.after(() => {
  for (const [key, value] of Object.entries(originalHome)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  rmSync(home, { recursive: true, force: true });
});

const { oneLine, clipLine, firstProseParagraph } = await import("../src/plain-text.js");
const { checkJobName, checkJobPrompt } = await import("../src/schedule.js");
const { BOT_ID_PATTERN, isBotId } = await import("../src/bots.js");
const { BOT_ID_PATTERN: DESKTOP_BOT_ID_PATTERN } = await import("../src/desktop/ids.js");
const { validBotId } = await import("../src/desktop/bots-data.js");

test("oneLine puts text on one line and cuts it at the limit", () => {
  assert.equal(oneLine("  a\n\tb   c  "), "a b c");
  assert.equal(oneLine("a\u0000b\u0007c\u007fd\u0085e\u009ff"), "a b c d e f");
  assert.equal(oneLine("abcdef", 3), "abc");
  // Trimmed first, then cut: as every earlier copy did.
  assert.equal(oneLine("ab   cd", 3), "ab ");
  assert.equal(oneLine(null), "");
  assert.equal(oneLine(undefined, 5), "");
  assert.equal(oneLine(42), "42");
});

test("clipLine marks a cut line with an ellipsis within the limit", () => {
  assert.equal(clipLine("short\nline", 20), "short line");
  assert.equal(clipLine("exactly10!", 10), "exactly10!");
  assert.equal(clipLine("eleven char", 10), "eleven ch…");
  assert.equal(clipLine("eleven char", 10).length, 10);
  assert.equal(clipLine("a\u0001b", 10), "a b");
  assert.equal(clipLine(undefined, 10), "");
});

test("firstProseParagraph skips headings and finds the first prose", () => {
  assert.equal(firstProseParagraph("# Title\n\nDoes the thing.\nOn two lines.\n\nMore."), "Does the thing. On two lines.");
  assert.equal(firstProseParagraph("# Title\n## When\nOnly on Mondays.\n"), "Only on Mondays.");
  assert.equal(firstProseParagraph("# Title\r\n\r\n## Section\r\n\r\nBody text\r\n"), "Body text");
  assert.equal(firstProseParagraph("# Title\n \t\nAfter a blank line of spaces."), "After a blank line of spaces.");
  assert.equal(firstProseParagraph("# Only a heading\n"), "");
  assert.equal(firstProseParagraph(""), "");
  assert.equal(firstProseParagraph(null), "");
  assert.equal(firstProseParagraph("# T\n\nabcdefgh", 4), "abcd");
});

test("checkJobName and checkJobPrompt are the scheduled task and bot checks", () => {
  assert.equal(checkJobName("  Morning\n inbox  "), "Morning inbox");
  assert.equal(checkJobName("x".repeat(100)).length, 80);
  assert.throws(() => checkJobName("   "), /^Error: name is required\.$/);
  assert.throws(() => checkJobName(7), /^Error: name is required\.$/);
  assert.throws(() => checkJobName("", "name must not be empty."), /^Error: name must not be empty\.$/);

  assert.equal(checkJobPrompt("  do it \n"), "do it");
  assert.throws(() => checkJobPrompt(" "), /^Error: prompt must be 1-8000 characters\.$/);
  assert.throws(() => checkJobPrompt("x".repeat(8_001)), /^Error: prompt must be 1-8000 characters\.$/);
  assert.throws(() => checkJobPrompt(null, { field: "mission", max: 10 }), /^Error: mission must be 1-10 characters\.$/);
  assert.throws(() => checkJobPrompt("x".repeat(11), { field: "mission", max: 10 }), /mission must be 1-10/);
});

test("one bot id pattern for the bots store, its feature and the desktop", () => {
  assert.equal(DESKTOP_BOT_ID_PATTERN, BOT_ID_PATTERN);
  assert.equal(validBotId, isBotId);
  assert.equal(isBotId("0a1b2c3d"), true);
  for (const bad of ["0A1B2C3D", "0a1b2c3", "0a1b2c3d4", "../etc00", "", null, 12345678]) assert.equal(isBotId(bad), false, String(bad));
});
