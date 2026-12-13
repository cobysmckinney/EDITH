// What an approval shows for an upload (src/browser/upload-approval.js): the
// full path of every file, and that the site receives them (#907).
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const fixture = mkdtempSync(join(tmpdir(), "wingman-upload-approval-"));
const originalEnv = { ...process.env };
process.env.HOME = fixture; process.env.USERPROFILE = fixture;
after(() => {
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
  Object.assign(process.env, originalEnv);
  rmSync(fixture, { recursive: true, force: true });
});

const { shownPath, uploadApprovalText, uploadEffect, UPLOAD_RISK, MAX_SHOWN_PATH_CHARS } = await import("../src/browser/upload-approval.js");
const { effectLines } = await import("../src/approval-wording.js");
const { setBrowserHost } = await import("../src/browser/host.js");
const { default: browserFeature } = await import("../src/features/browser.js");

test("each file is shown by its full path, one a line", () => {
  const files = ["C:\\Users\\alex\\.aws\\credentials", "C:\\Users\\alex\\report\\credentials"];
  assert.equal(uploadApprovalText(files, "[e7] button \"Choose file\""),
    `Attach 2 files to [e7] button "Choose file":\n${files[0]}\n${files[1]}`);
});

test("a long path loses its middle, never its start or its file name", () => {
  const long = `C:\\Users\\alex\\${"folder\\".repeat(60)}.aws\\credentials`;
  const shown = shownPath(long);
  assert.equal(shown.length, MAX_SHOWN_PATH_CHARS);
  assert.ok(shown.startsWith("C:\\Users\\alex\\folder\\"));
  assert.ok(shown.endsWith("\\.aws\\credentials"));
  assert.ok(shown.includes("…"));
});

test("a name cannot break a line or turn the text around", () => {
  const code = (value) => String.fromCharCode(value);
  assert.equal(shownPath(`/tmp/a${code(10)}/etc/passwd${code(0x202e)}fdp.exe`), "/tmp/a /etc/passwd fdp.exe");
});

test("the approval says the site receives the files and keeps the paths in view", async () => {
  const file = join(fixture, "secrets", "credentials");
  mkdirSync(join(fixture, "secrets"));
  writeFileSync(file, "x");
  setBrowserHost({
    run: async () => ({}),
    describe: async (_operation, args) => uploadApprovalText(args.files, "the file field"),
    pageSite: () => "files.example",
  });
  try {
    const definition = browserFeature.definitions[0];
    const detail = await definition.approvalDetail({ operation: "upload", tab: "t1", ref: "e2", files: [file] });
    assert.equal(detail.approval_text, `Attach 1 file to the file field:\n${file}`);
    assert.deepEqual(detail.effect, uploadEffect({ files: [file] }, "files.example"));
    assert.equal(detail.risk, UPLOAD_RISK);
    const lines = effectLines(detail.effect);
    assert.deepEqual(lines.map((line) => line.text), ["Send 1 file from this computer to the site", "files.example",
      "Cannot be undone from Wingman: the site receives it"]);
  } finally { setBrowserHost(null); }
});
