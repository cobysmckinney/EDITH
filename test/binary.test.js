// Text encodings (src/binary.js): BOMs, UTF-16 and windows-1252, and how the
// file tools read, search, edit and extract files in them.

import test from "node:test";
import assert from "node:assert/strict";
import fs, {
  mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, readdirSync, realpathSync, linkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// A home directory with spaces gets its own 8.3 short name on Windows.
const home = mkdtempSync(join(tmpdir(), "edith binary "));
process.env.HOME = home; process.env.USERPROFILE = home;
const workspace = join(home, "workspace");
mkdirSync(workspace);
process.chdir(workspace);
const { decodeText, encodeText, isProbablyBinaryFile } = await import("../src/binary.js");
const { TOOL_REGISTRY, readFileTool, editFileTool } = await import("../src/tools.js");
const { searchFilesTool } = await import("../src/file-tools.js");
const { storeAttachmentFromPath, describeAttachments } = await import("../src/attachments.js");
test.after(() => { process.chdir(tmpdir()); rmSync(home, { recursive: true, force: true, maxRetries: 5 }); });
const windows = process.platform === "win32";
function file(name, content) {
  const path = join(workspace, name);
  writeFileSync(path, content);
  return path;
}

// 4. One decoder for UTF-8, UTF-16 and legacy ANSI text.
test("decodeText handles BOMs, UTF-16 and windows-1252 and encodeText round-trips", () => {
  const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("héllo\r\n", "utf16le")]);
  assert.deepEqual(decodeText(utf16), { text: "héllo\r\n", encoding: "utf-16le", bom: true });
  assert.ok(encodeText("héllo\r\n", decodeText(utf16)).equals(utf16));
  const be = Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from("hi", "utf16le").swap16()]);
  assert.equal(decodeText(be).text, "hi");
  assert.ok(encodeText("hi", decodeText(be)).equals(be));
  const bom8 = Buffer.from("\uFEFFtext", "utf8");
  assert.deepEqual(decodeText(bom8), { text: "text", encoding: "utf-8", bom: true });
  assert.ok(encodeText("text", decodeText(bom8)).equals(bom8));
  assert.deepEqual(decodeText(Buffer.from([0x80, 0x41])), { text: "€A", encoding: "windows-1252", bom: false });
  assert.throws(() => decodeText(Buffer.from([0x80]), { fallback: null }), /not valid UTF-8/);
});

test("UTF-16 files are text for read_file, search_files, edit_file and attachments", () => {
  const path = file("ps-output.txt", Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("first line\r\nneedle here\r\n", "utf16le")]));
  assert.equal(isProbablyBinaryFile(path), false);
  const read = readFileTool({ path });
  assert.equal(read.error, undefined, JSON.stringify(read));
  assert.equal(read.content, "first line\r\nneedle here\r\n");
  assert.equal(read.encoding, "utf-16le");
  assert.equal(read.bom, true);
  assert.deepEqual(searchFilesTool({ path: workspace, pattern: "needle", glob: "ps-output.txt" }).matches.map((match) => match.line), [2]);
  const edit = editFileTool({ path, old_str: "needle here", new_str: "needle moved", expected_revision: read.revision });
  assert.equal(edit.action, "modified", JSON.stringify(edit));
  const bytes = readFileSync(path);
  assert.deepEqual([...bytes.subarray(0, 2)], [0xff, 0xfe]);
  assert.equal(bytes.subarray(2).toString("utf16le"), "first line\r\nneedle moved\r\n");
  assert.equal(readFileTool({ path }).revision, edit.revision);
  const attachment = storeAttachmentFromPath(path);
  assert.equal(attachment.kind, "text");
  assert.match(describeAttachments([attachment]), /needle moved/);
  const binary = file("real.bin1", Buffer.from([0xff, 0xfe, 0, 0, 1, 2]));
  assert.equal(isProbablyBinaryFile(binary), true);
});

test("windows-1252 files can be read and searched but edits are refused, not corrupted", () => {
  const original = Buffer.from([0x43, 0x61, 0x66, 0xe9, 0x0a]); // "Café\n"
  const path = file("ansi.txt", original);
  const read = readFileTool({ path });
  assert.equal(read.content, "Café\n");
  assert.equal(read.encoding, "windows-1252");
  assert.equal(searchFilesTool({ path, pattern: "Café" }).matches.length, 1);
  assert.match(editFileTool({ path, old_str: "Café", new_str: "Cafe" }).error, /windows-1252/);
  assert.ok(readFileSync(path).equals(original));
});

test("edit_file preserves a UTF-8 byte order mark", () => {
  const path = file("bom.txt", Buffer.from("\uFEFFalpha\n", "utf8"));
  assert.equal(readFileTool({ path }).content, "alpha\n");
  assert.equal(editFileTool({ path, old_str: "alpha", new_str: "beta" }).action, "modified");
  assert.ok(readFileSync(path).equals(Buffer.from("\uFEFFbeta\n", "utf8")));
});

test("CSV exported by Excel in the ANSI code page is extracted with a warning", () => {
  const path = file("excel.csv", Buffer.concat([Buffer.from("name,city\nJos"), Buffer.from([0xe9]), Buffer.from(",M"), Buffer.from([0xfc]), Buffer.from("nchen\n")]));
  const result = TOOL_REGISTRY.extract_document({ path });
  assert.equal(result.error, undefined, JSON.stringify(result));
  assert.deepEqual(result.items[0].cells, ["José", "München"]);
  assert.ok(result.warnings.some((warning) => /windows-1252/.test(warning)));
});
