// Wingman's own configuration never leaves the computer through an upload
// (src/shareable-files.js), whether to a web page or to Microsoft 365.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const fixture = mkdtempSync(join(tmpdir(), "edith-shareable-"));
const realEnv = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
process.env.HOME = fixture; process.env.USERPROFILE = fixture;
after(() => {
  process.env.HOME = realEnv.HOME; process.env.USERPROFILE = realEnv.USERPROFILE;
  rmSync(fixture, { recursive: true, force: true });
});

const { CONFIG_DIR } = await import("../src/constants.js");
const { isWingmanPrivateFile } = await import("../src/shareable-files.js");
const { checkLocalFiles } = await import("../src/operation-catalog.js");
const { validateBrowserCall } = await import("../src/browser/operations.js");

const write = (path) => { mkdirSync(join(path, ".."), { recursive: true }); writeFileSync(path, "x"); return path; };

test("an upload never takes Wingman's own configuration, but outputs and other files go", () => {
  const providers = write(join(CONFIG_DIR, "providers.json"));
  const config = write(join(CONFIG_DIR, "config"));
  const output = write(join(CONFIG_DIR, "outputs", "2026-11-30", "report.txt"));
  const own = write(join(fixture, "Documents", "resume.pdf"));
  assert.equal(isWingmanPrivateFile(providers), true);
  assert.equal(isWingmanPrivateFile(config), true);
  assert.equal(isWingmanPrivateFile(output), false);
  assert.equal(isWingmanPrivateFile(own), false);

  assert.throws(() => checkLocalFiles([own, providers], "upload"),
    { message: "upload: file 2 is one of Wingman's own configuration or session files, which are never uploaded." });
  assert.throws(() => checkLocalFiles([config], "browser_upload"), /browser_upload: file 1 is one of Wingman's own/);
  assert.doesNotThrow(() => checkLocalFiles([own, output], "upload"));
  assert.throws(() => validateBrowserCall({ operation: "upload", tab: "t1", ref: "e1", files: [providers] }), /never uploaded/);
});
