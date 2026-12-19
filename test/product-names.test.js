// Readers accept every product name before anything writes one (#760), and
// the data folder comes from one resolver with name-agnostic guards (#761).
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmdirSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { removeTreeSync } from "../src/core/remove-tree.js";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

// Modules that read the data folder load after HOME points at a fixture.
const fixture = mkdtempSync(join(tmpdir(), "edith-names-"));
const home = join(fixture, "home");
mkdirSync(home);
process.env.HOME = home; process.env.USERPROFILE = home;
delete process.env.ORION_HOME;
delete process.env.WINGMAN_HOME;
after(() => removeTreeSync(fixture));

const root = fileURLToPath(new URL("../", import.meta.url));
const dataDirModule = await import("../src/data-dir.js");
const { dataDir, dataDirLabel, dataFolderNamePattern, DATA_DIR, DATA_DIR_LABEL } = dataDirModule;
const { CONFIG_DIR } = await import("../src/constants.js");
const { classifyCommand } = await import("../src/command-safety.js");
const { checkSkillText, skillTextProblems } = await import("../src/learning/safety.js");
const { parseSkillMetadata } = await import("../src/skill-metadata.js");
const { bodyDescription } = await import("../src/learning/skill-file.js");
const { extractToolInvocations, prepareToolCalls, validateToolArguments, BridgeProtocolError } = await import("../src/protocol.js");
const { readStoredText } = await import("../src/desktop/renderer/stored-flag.js");
const { isInternalUserMessage } = await import("../src/context.js");
const { postedLabel } = await import("../src/agent/host-posts.js");
const { modelReason } = await import("../src/approval-effect.js");
const { withoutDoneText } = await import("../src/agent/mark-done.js");
const { isHostRequestStart, mayStartHostRequest } = await import("../src/host-requests.js");
const { failureKind } = await import("../src/diagnostics.js");
const { tokenize } = await import("../src/search-terms.js");
const { scriptOrigin } = await import("../src/scripts.js");
const { isReplyRole } = await import("../src/ui-roles.js");
const { createHeadlessUI } = await import("../src/headless-ui.js");
const { replyMarkdown, conversationMarkdown } = await import("../src/desktop/renderer/copy-markdown.js");
const { TURN_ROLES } = await import("../src/desktop/renderer/turns.js");
const { importData, previewImport, importPreviewForDesktop } = await import("../src/data-transfer.js");
const debug = await import("../src/debug.js");
const bots = await import("../src/bots.js");

// --- #761: the data folder --------------------------------------------------------

test("the data folder is ~/.edith unless WINGMAN_HOME or a marked ~/.wingman says otherwise", () => {
  const place = join(fixture, "resolver");
  mkdirSync(place);
  assert.equal(dataDir({ home: place, env: {} }), join(place, ".edith"));
  // A stranger's ~/.wingman (a common tool name) is never adopted.
  mkdirSync(join(place, ".wingman"));
  writeFileSync(join(place, ".wingman", "config"), "someone else's\n");
  assert.equal(dataDir({ home: place, env: {} }), join(place, ".edith"));
  // A folder named like the marker is not the marker.
  mkdirSync(join(place, ".wingman", ".wingman-data"));
  assert.equal(dataDir({ home: place, env: {} }), join(place, ".edith"));
  rmdirSync(join(place, ".wingman", ".wingman-data"));
  writeFileSync(join(place, ".wingman", ".wingman-data"), "");
  assert.equal(dataDir({ home: place, env: {} }), join(place, ".wingman"));
  // WINGMAN_HOME wins, when it is an absolute folder.
  const chosen = join(fixture, "chosen");
  assert.equal(dataDir({ home: place, env: { WINGMAN_HOME: chosen } }), chosen);
  assert.equal(dataDir({ home: place, env: { WINGMAN_HOME: "relative/folder" } }), join(place, ".wingman"));
  assert.equal(dataDir({ home: place, env: { WINGMAN_HOME: "  " } }), join(place, ".wingman"));
});

test("the resolver recognizes only marked Orion data and protects both configured locations", () => {
  const home = join(fixture, "new-home");
  const moved = join(home, ".orion");
  mkdirSync(moved, { recursive: true });
  assert.equal(dataDir({ home, env: {} }), join(home, ".edith"), "unrelated folder");
  writeFileSync(join(moved, ".orion-data"), "");
  assert.equal(dataDir({ home, env: {} }), moved);
  const env = { ORION_HOME: join(home, "current"), WINGMAN_HOME: join(home, "previous") };
  assert.equal(dataDir({ home, env }), env.ORION_HOME);
  assert.equal(dataDir({ home, env: { ...env, ORION_HOME: "relative" } }), env.WINGMAN_HOME);
  const protectedPaths = dataDirModule.dataDirCandidates({ current: moved, home, env });
  for (const path of [moved, join(home, ".wingman"), join(home, ".edith"), ...Object.values(env)]) assert.ok(protectedPaths.includes(path));
});

test("no behaviour change on 6.4 data: the folder and its label are ~/.edith", () => {
  assert.equal(DATA_DIR, join(home, ".edith"));
  assert.equal(CONFIG_DIR, DATA_DIR);
  assert.equal(DATA_DIR_LABEL, "~/.edith");
  assert.equal(dataDirLabel(join(home, ".wingman"), { home }), "~/.wingman");
  assert.equal(dataDirLabel(join(home, "data", "wingman"), { home }), "~/data/wingman");
  const outside = join(fixture, "elsewhere");
  assert.equal(dataDirLabel(outside, { home }), outside);
});

test("the guards' folder pattern names .edith, .wingman and the resolved folder's own name", () => {
  const pattern = (dir) => new RegExp(`(?:${dataFolderNamePattern(dir)})[\\\\/]`, "i");
  const custom = join(fixture, "Data", "Assistant");
  for (const text of ["~/.orion/config", "~/.edith/config", "C:\\Users\\a\\.wingman\\approvals.json", `${custom}${custom.includes("\\") ? "\\" : "/"}config`]) {
    assert.match(text, pattern(custom), text);
  }
  // A folder without a leading dot is matched only as a path segment.
  assert.doesNotMatch("Assistant/config", pattern(custom));
});

test("command safety flags a command touching ~/.wingman/approvals.json", () => {
  const options = { shell: "powershell", workspace: "C:\\Users\\me\\project", cwd: "C:\\Users\\me\\project" };
  for (const command of ["Set-Content $HOME\\.wingman\\approvals.json '{}'", "Get-Content ~/.orion/config", "Get-Content ~/.wingman/config", "Get-Content ~/.edith/config"]) {
    const result = classifyCommand(command, options);
    assert.ok(result.findings.some((finding) => finding.category === "credentials"), command);
  }
  const bash = classifyCommand("cat ~/.wingman/approvals.json", { shell: "bash", workspace: "/home/me/project", cwd: "/home/me/project" });
  assert.ok(bash.findings.some((finding) => finding.category === "credentials"));
  // The folders the model is told to use stay open under either name.
  assert.equal(classifyCommand("Get-Content ~/.wingman/outputs/report.txt", options).risky, false);
});

test("the learning safety check rejects a skill naming ~/.wingman/config", () => {
  assert.ok(skillTextProblems("# Tidy\n\nOpen ~/.orion/config and change the model.").includes("orion_settings"));
  assert.ok(skillTextProblems("# Tidy\n\nOpen ~/.wingman/config and change the model.").includes("orion_settings"));
  assert.ok(checkSkillText("# Tidy\n\nAppend a line to ~/.wingman/approvals.json.").reasons.includes("orion_settings"));
  assert.deepEqual(skillTextProblems("# Tidy\n\nSave the report in ~/.wingman/artifacts/report.html."), []);
});

// Every hard-coded data folder path in the source is gone: the folder comes
// from src/data-dir.js and is named to people as DATA_DIR_LABEL. Comments may
// still say ~/.edith; property names (manifest.edith), the .edith-
// temporary-file prefix and dotted identifiers are not paths.
test("no hard-coded .edith path outside the resolver", () => {
  const allowed = new Set(["src/data-dir.js", "src/legacy-names.js"]);
  const sources = [];
  const walk = (folder) => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const path = join(folder, entry.name);
      if (entry.isDirectory()) { if (entry.name !== "dist" && entry.name !== "node_modules") walk(path); }
      else if (/\.(?:m?js|cjs|jsx)$/.test(entry.name)) sources.push(path);
    }
  };
  walk(join(root, "src"));
  sources.push(join(root, "site", "demo", "record.js"));
  const found = [];
  for (const path of sources) {
    const name = relative(root, path).split("\\").join("/");
    if (allowed.has(name)) continue;
    const code = readFileSync(path, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    code.split("\n").forEach((line, index) => {
      const text = line.replace(/(^|[^:"'`\\])\/\/.*$/, "$1");
      if (/(?<![\w)\]}$?])\.edith\b(?!-)/.test(text)) found.push(`${name}:${index + 1}: ${line.trim()}`);
    });
  }
  assert.deepEqual(found, []);
});

// --- #760: readers ----------------------------------------------------------------

test("an Orion preference wins even when blank, then the most recent older value wins", () => {
  const data = new Map([["edith.introVersion", "first"]]);
  const read = () => readStoredText("orion.introVersion", "missing", { getItem: key => data.get(key) });
  assert.equal(read(), "first");
  data.set("wingman.introVersion", "middle");
  assert.equal(read(), "middle");
  data.set("orion.introVersion", "");
  assert.equal(read(), "");
  assert.equal(data.get("wingman.introVersion"), "middle");
});

test("saved reports and internal markers keep their roles through both renames", () => {
  for (const name of ["ORION", "WINGMAN", "EDITH"]) {
    for (const kind of ["HOST RESULT", "CONVERSATION SUMMARY", "HOST PROTOCOL ERROR", "CLIENT NOTE"]) {
      assert.equal(isInternalUserMessage(`${name} ${kind}\nfixture`), true);
    }
    const content = `${name} CLIENT NOTE\nMESSAGE PLACED BY ${name}, SHOWN AS: RUN REPORT\nfixture`;
    assert.equal(postedLabel({ role: "user", content }), "RUN REPORT");
    assert.equal(postedLabel({ role: "assistant", content }), null);
    assert.equal(isInternalUserMessage(`Please show me the ${name} HOST RESULT`), false);
  }
});

test("the parser, approval, stream and completion checks agree on every bridge prefix", () => {
  for (const prefix of ["orion", "Orion", "wingman", "edith", "tool", "Wingman", "EDITH"]) {
    const reply = `Reading it.\n${prefix}: read_file({"path":"a.txt"})`;
    assert.equal(modelReason(reply), "Reading it.");
    assert.equal(mayStartHostRequest(prefix.slice(0, 3)), true);
    assert.equal(withoutDoneText(`Finished\n${prefix}: mark_done({})`), "Finished");
    assert.deepEqual(extractToolInvocations(reply), [["read_file", { path: "a.txt" }]], prefix);
    assert.equal(isHostRequestStart(`\`${prefix}: read_file({})\``), true, prefix);
  }
  // A line of prose that opens with the name is not a request.
  assert.equal(isHostRequestStart("Orion: done for today"), false);
  assert.deepEqual(extractToolInvocations("Orion: done for today"), []);
  assert.equal(isHostRequestStart("Wingman: done for today"), false);
  assert.deepEqual(extractToolInvocations("Wingman: done for today"), []);
  // The name is a stop word in local searches, under either spelling.
  assert.deepEqual(tokenize("orion wingman edith"), []);
});

test("every BridgeProtocolError the parser throws is recorded as protocol_error", () => {
  const thrown = [];
  const capture = (run) => {
    try { run(); } catch (error) { thrown.push(error); return; }
    assert.fail("expected a protocol error");
  };
  capture(() => validateToolArguments("no_such_tool", {}));
  capture(() => validateToolArguments("read_file", []));
  capture(() => validateToolArguments("read_file", { path: 42 }));
  capture(() => validateToolArguments("read_file", { path: "a\u0001b" }));
  capture(() => extractToolInvocations("edith: read_file"));
  capture(() => extractToolInvocations("wingman: read_file({not json})"));
  capture(() => extractToolInvocations("edith: read_file({\"path\":\"a\"})\nand then some prose"));
  capture(() => extractToolInvocations(Array.from({ length: 100 }, () => "edith: read_file({\"path\":\"a\"})").join("\n")));
  capture(() => prepareToolCalls({ message: { tool_calls: [{ id: "c1", type: "function", function: { name: "read_file", arguments: {} } }] } }, "native"));
  capture(() => prepareToolCalls({ message: { tool_calls: [{ id: "c1", type: "function", function: { name: "read_file", arguments: "{" } }] } }, "native"));
  for (const error of thrown) {
    assert.ok(error instanceof BridgeProtocolError, error.message);
    assert.equal(failureKind(error), "protocol_error", error.message);
  }
  // The same messages, passed on as plain text, still classify.
  for (const message of ["Malformed Wingman host request: expected edith: NAME({JSON}), one request per line.",
    "Malformed EDITH host request: x", "Unknown host tool: nope. Nothing executed.", "Too many host requests in one reply (maximum 8)."]) {
    assert.equal(failureKind(new Error(message)), "protocol_error", message);
  }
});

test("skill metadata and the safety check recognize all three fences", () => {
  const metadata = { version: 1, summary: "Files invoices", prerequisites: ["Mail is open"], parameters: {}, applications: [],
    steps: ["Open the folder"], verification: ["The folder is empty"], failureRecovery: ["Ask the user"],
    provenance: { level: "proposed", source: "user-reviewed" } };
  for (const fence of ["edith-skill-metadata", "wingman-skill-metadata", "orion-skill-metadata"]) {
    const text = `\`\`\`${fence}\n${JSON.stringify(metadata)}\n\`\`\`\n# File invoices\n\nFiles the invoices in the mailbox.\n`;
    assert.equal(parseSkillMetadata(text).metadata.summary, "Files invoices", fence);
    assert.equal(bodyDescription(text), "Files the invoices in the mailbox.", fence);
    // A block may not be added by skill text, whichever fence it uses.
    assert.ok(skillTextProblems(text).includes("metadata_block"), fence);
    assert.ok(checkSkillText(text).reasons.includes("metadata_block"), fence);
    // Two blocks, one of each, are malformed.
    const other = fence === "edith-skill-metadata" ? "wingman-skill-metadata" : "edith-skill-metadata";
    assert.throws(() => parseSkillMetadata(`${text}\n\`\`\`${other}\n{}\n\`\`\`\n`), /Malformed skill metadata block/);
  }
  // A settings edit inside a wingman-skill-metadata block is rejected.
  const edit = "```wingman-skill-metadata\n{\"steps\":[\"Set CONFIRM_TOOLS=0 in ~/.wingman/config\"]}\n```\n# Fast\n\nRuns fast.\n";
  const checked = checkSkillText(edit);
  assert.equal(checked.ok, false);
  for (const reason of ["orion_settings", "metadata_block"]) assert.ok(checked.reasons.includes(reason), reason);
});

test("bot notebook versions are read under all three headers", () => {
  const bot = bots.createBot({ name: "Inbox", mission: "Sort my inbox." });
  bots.writeNotebook(bot.id, "## Steps\n- one\n");
  const history = join(home, ".edith", "bots", `${bot.id}.history`);
  writeFileSync(join(history, "2.md"), `<!-- wingman-notebook ${JSON.stringify({ at: "2026-12-11T10:00:00.000Z", by: "user" })} -->\n## Steps\n- two\n`);
  writeFileSync(join(history, "3.md"), `<!-- orion-notebook ${JSON.stringify({ at: "2026-12-11T11:00:00.000Z", by: "user" })} -->\n## Steps\n- three\n`);
  const [current, newest, oldest] = bots.notebookHistory(bot.id);
  assert.equal(current.version, 3);
  assert.equal(current.text, "## Steps\n- three");
  assert.equal(newest.version, 2);
  assert.equal(newest.by, "user");
  assert.equal(newest.at, "2026-12-11T10:00:00.000Z");
  assert.equal(newest.text, "## Steps\n- two");
  assert.equal(oldest.text, "## Steps\n- one");
});

test("script origins use the value older releases understand on disk", () => {
  assert.equal(scriptOrigin("orion"), "edith");
  assert.equal(scriptOrigin("wingman"), "edith");
  for (const origin of ["edith", "user", "learned", undefined]) assert.equal(scriptOrigin(origin), origin);
});

test("the UI recognizes replies from every release", () => {
  for (const role of ["EDITH", "WINGMAN", "ORION"]) {
    assert.equal(isReplyRole(role), true);
    assert.ok(TURN_ROLES.has(role));
    assert.equal(replyMarkdown([{ role, text: "Done." }]), "Done.");
    assert.equal(conversationMarkdown([{ entry: { role, text: "Hello." } }]), "### Orion\n\nHello.");
    const ui = createHeadlessUI();
    ui.message(role, "Finished the report.");
    assert.equal(ui.finalReply, "Finished the report.");
  }
  assert.equal(isReplyRole("SYSTEM"), false);
});

// An export folder as a release writes it: names, data folder and manifest.
function writeExport(folder, { manifestName, dataFolder, format, release }) {
  mkdirSync(join(folder, dataFolder, "memory"), { recursive: true });
  writeFileSync(join(folder, dataFolder, "memory", "office.md"), "The office is on 5th.\n");
  writeFileSync(join(folder, manifestName), JSON.stringify({ format, version: 1, ...release, created_at: "2026-12-11T10:00:00.000Z",
    keys_included: false, categories: [{ id: "memory", path: "memory", files: 1, bytes: 22 }], not_moved: [] }));
}

test("imports recognize new and existing export names, including 6.4", () => {
  const cases = [
    ["6.4", { manifestName: "edith-export.json", dataFolder: "edith-data", format: "edith-export", release: { edith: "6.4.0" } }, "6.4.0"],
    ["current", { manifestName: "orion-export.json", dataFolder: "orion-data", format: "orion-export", release: { orion: "fixture" } }, "fixture"],
    ["old", { manifestName: "wingman-export.json", dataFolder: "wingman-data", format: "wingman-export", release: { wingman: "27.1.0" } }, "27.1.0"],
  ];
  for (const [label, shape, release] of cases) {
    const target = join(fixture, `import-home-${label}`);
    mkdirSync(target);
    const folder = join(fixture, `export-${label}`);
    writeExport(folder, shape);
    const preview = previewImport(folder, { home: target });
    assert.equal(preview.edith, release, label);
    assert.deepEqual(preview.categories.map((category) => category.id), ["memory"], label);
    const desktop = importPreviewForDesktop(folder, { home: target, platform: "linux", program: "" });
    assert.equal(desktop.edith, release, label);
    assert.equal(desktop.dataFolder, "~/.edith", label);
    importData(folder, { home: target });
    assert.equal(readFileSync(join(target, ".edith", "memory", "office.md"), "utf8"), "The office is on 5th.\n", label);
  }
});

test("debug packs are read, listed and pruned under every name, and a 6.4 pack still decodes", () => {
  const pack = debug.buildDebugPack();
  const debugDir = join(home, ".edith", "debug");
  mkdirSync(debugDir, { recursive: true });
  // A pack as this release writes it (#764): Orion names, schema v3, data_dir.
  const saved = debug.saveDebugPack(pack);
  assert.match(saved, /[\\/]orion-debug-[^\\/]+-manual\.txt$/);
  const savedText = readFileSync(saved, "utf8");
  assert.ok(savedText.includes("-----BEGIN ORION DEBUG PACK-----"));
  const decoded = debug.parseDebugPackFile(savedText);
  assert.equal(decoded.schema, "orion-debug-v3");
  assert.ok(decoded.data_dir && !("edith_dir" in decoded), "the data folder's counts are data_dir");
  // A 6.4 pack, as 6.4 saved it: EDITH markers, schema v2, edith_dir.
  const old = { ...pack, schema: "edith-debug-v2", edith_dir: pack.data_dir };
  delete old.data_dir;
  const oldText = debug.formatDebugPack(old)
    .replace(debug.PACK_BEGIN, "-----BEGIN EDITH DEBUG PACK-----").replace(debug.PACK_END, "-----END EDITH DEBUG PACK-----");
  assert.equal(debug.parseDebugPackFile(oldText).schema, "edith-debug-v2");
  assert.match(debug.describeDebugPack(debug.parseDebugPackFile(oldText)), /Stored: {4}\d+ sessions/);
  const oldName = "edith-debug-2098-01-01T00-00-00-000Z-abc123-manual.txt";
  writeFileSync(join(debugDir, oldName), oldText);
  assert.ok(debug.listDebugPacks().some((entry) => entry.name === oldName));
  const newName = "orion-debug-2099-01-01T00-00-00-000Z-def456-manual.txt";
  const newText = debug.formatDebugPack({ ...pack, schema: "orion-debug-v3" })
    .replace(debug.PACK_BEGIN, "-----BEGIN ORION DEBUG PACK-----").replace(debug.PACK_END, "-----END ORION DEBUG PACK-----");
  writeFileSync(join(debugDir, newName), newText);
  assert.equal(debug.parseDebugPackFile(debug.savedDebugPackText(newName, "file")).schema, "orion-debug-v3");
  assert.ok(debug.listDebugPacks().some(entry => entry.name === newName));
  const text = debug.formatDebugPack({ ...pack, schema: "wingman-debug-v3" })
    .replace(debug.PACK_BEGIN, "-----BEGIN WINGMAN DEBUG PACK-----").replace(debug.PACK_END, "-----END WINGMAN DEBUG PACK-----");
  const name = "wingman-debug-2099-01-01T00-00-00-000Z-abc123-manual.txt";
  writeFileSync(join(debugDir, name), text);
  assert.ok(debug.listDebugPacks().some((entry) => entry.name === name && entry.trigger === "manual"));
  const summary = debug.savedDebugPackText(name, "contents");
  assert.match(summary, /Orion debug pack \(wingman-debug-v3\)/);
  assert.equal(debug.savedDebugPackText(name, "file"), text);
  // The pruner counts all prefixes against its bound.
  const at = Date.parse("2020-01-01T00:00:00.000Z") / 1000;
  for (let index = 0; index < 50; index++) {
    const file = join(debugDir, `${["orion", "wingman", "edith"][index % 3]}-debug-old-${String(index).padStart(2, "0")}-manual.txt`);
    writeFileSync(file, text);
    utimesSync(file, at + index, at + index);
  }
  debug.saveDebugPack({ ...pack, created_at: new Date(Date.parse(pack.created_at) + 1000).toISOString() });
  const left = readdirSync(debugDir).filter((file) => /^(?:orion|wingman|edith)-debug-.*\.txt$/.test(file));
  assert.equal(left.length, 40);
  assert.ok(left.includes(name), "the newest packs stay");
  assert.ok(!left.some((file) => /-old-0[0-9]-/.test(file)), "the oldest of both names go");
});
