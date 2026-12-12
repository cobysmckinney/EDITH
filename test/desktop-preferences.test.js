// The desktop's own preferences (src/desktop/preferences.js, #748, #749):
// automatic Done and whether usage figures show. A new install starts with
// usage off; an install used before keeps the figures it always showed.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPreferences, existingInstall, preferencesView, checkPreferenceChanges, DEFAULT_AUTO_DONE_DAYS } from "../src/desktop/preferences.js";

const fixture = mkdtempSync(join(tmpdir(), "edith-preferences-"));
after(() => rmSync(fixture, { recursive: true, force: true }));
let serial = 0;
// A data folder of its own: files names what is in it before the first start.
function dataFolder(files = {}) {
  const folder = join(fixture, `data-${++serial}`);
  mkdirSync(join(folder, "sessions"), { recursive: true });
  for (const [name, text] of Object.entries(files)) writeFileSync(join(folder, name), text);
  const paths = { config: join(folder, "config"), providers: join(folder, "providers.json"), usage: join(folder, "usage.json"), sessions: join(folder, "sessions") };
  return { folder, path: join(folder, "desktop-preferences.json"), isExisting: () => existingInstall(paths) };
}

test("a new install starts with usage hidden and idle chats Done after seven days", async () => {
  const data = dataFolder();
  const preferences = createPreferences(data);
  assert.deepEqual(await preferences.ensure(), { autoDoneDays: DEFAULT_AUTO_DONE_DAYS, showUsage: false, modelDone: true });
  assert.equal(DEFAULT_AUTO_DONE_DAYS, 7);
  // Setup and a first conversation later make the folder look used; the
  // choice was written on the first start and stays.
  writeFileSync(join(data.folder, "config"), "MODEL=fixture\n");
  writeFileSync(join(data.folder, "sessions", "s-1.json"), "{}");
  assert.deepEqual(await createPreferences(data).ensure(), { autoDoneDays: 7, showUsage: false, modelDone: true });
});

test("an upgraded install keeps its usage figures on", async () => {
  for (const files of [{ config: "MODEL=fixture\n" }, { "usage.json": "{}" }, { "providers.json": "{}" }]) {
    const data = dataFolder(files);
    assert.equal((await createPreferences(data).ensure()).showUsage, true, Object.keys(files)[0]);
  }
  const withSessions = dataFolder();
  writeFileSync(join(withSessions.folder, "sessions", "recovery-1.json"), "{}");
  assert.equal((await createPreferences(withSessions).ensure()).showUsage, true, "saved conversations");
});

test("changes are checked whole, saved, and keep fields another release wrote", async () => {
  const data = dataFolder();
  const preferences = createPreferences(data);
  await preferences.ensure();
  writeFileSync(data.path, JSON.stringify({ ...JSON.parse(readFileSync(data.path, "utf8")), laterField: "kept" }));
  assert.deepEqual(await preferences.set({ showUsage: true, autoDoneDays: 0 }), { autoDoneDays: 0, showUsage: true, modelDone: true });
  assert.deepEqual(preferences.read(), { autoDoneDays: 0, showUsage: true, modelDone: true });
  assert.equal(JSON.parse(readFileSync(data.path, "utf8")).laterField, "kept");
  for (const bad of [{ autoDoneDays: 5 }, { autoDoneDays: "7" }, { showUsage: "yes" }, { other: 1 }, null, []]) {
    assert.throws(() => checkPreferenceChanges(bad), Error, JSON.stringify(bad));
  }
  await assert.rejects(preferences.set({ showUsage: false, autoDoneDays: 2 }));
  assert.deepEqual(preferences.read(), { autoDoneDays: 0, showUsage: true, modelDone: true }, "nothing of a refused change is saved");
});

test("unusable saved values read as the defaults", () => {
  assert.deepEqual(preferencesView({ autoDoneDays: 9, showUsage: "on" }, { fresh: true }), { autoDoneDays: 7, showUsage: false, modelDone: true });
  assert.deepEqual(preferencesView({}, { fresh: false }), { autoDoneDays: 7, showUsage: true, modelDone: true });
});
