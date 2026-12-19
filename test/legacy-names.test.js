// Keep legacy spellings limited to data, installed versions and external
// identifiers (#764). To refresh after reviewing a deliberate change,
// set UPDATE_EDITH_MENTIONS or UPDATE_WINGMAN_MENTIONS to 1 for this test.
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { BEFORE_ORION, DUAL_READ, KEPT, PRE_5_5_MARKERS, PREVIOUS_INSTALL, WRITTEN_FOR_64, legacyStorageKey } from "../src/legacy-names.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const SOURCE = /\.(?:js|jsx|mjs|cjs)$/;
const SKIPPED = new Set(["src/desktop/dist", "src/legacy-names.js"]);

function sourceFiles(dir = join(root, "src")) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    const name = relative(root, path).split("\\").join("/");
    if (SKIPPED.has(name)) return [];
    if (entry.isDirectory()) return sourceFiles(path);
    return SOURCE.test(entry.name) ? [name] : [];
  });
}

// Code without its comments, closely enough for counting: block comments,
// whole-line comments and trailing " // " comments go.
function withoutComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n").filter((line) => !line.trim().startsWith("//"))
    .map((line) => line.replace(/\s\/\/\s.*$/, "")).join("\n");
}

const mentions = { edith: {}, wingman: {} };
for (const file of sourceFiles().sort()) {
  const code = withoutComments(readFileSync(join(root, file), "utf8"));
  for (const [name, counts] of Object.entries(mentions)) {
    const count = code.match(new RegExp(name, "gi"))?.length;
    if (count) counts[file] = count;
  }
}

for (const [name, counts] of Object.entries(mentions)) {
  test(`no file under src/ says ${name} more often than the frozen count`, () => {
    const path = join(root, "test", "fixtures", `${name}-mentions.json`);
    if (process.env[`UPDATE_${name.toUpperCase()}_MENTIONS`] === "1") {
      writeFileSync(path, `${JSON.stringify(counts, null, 2)}\n`);
      return;
    }
    const frozen = JSON.parse(readFileSync(path, "utf8"));
    const grown = Object.entries(counts).filter(([file, count]) => count > (frozen[file] ?? 0))
      .map(([file, count]) => `${file}: ${count} (frozen at ${frozen[file] ?? 0})`);
    assert.deepEqual(grown, [], `List new compatibility uses of ${name} in src/legacy-names.js or use Orion`);
  });
}

// Each listed name, and a file that still uses it.
const WHERE = [
  [KEPT.appUserModelId, "src/desktop/app-identity.js"],
  [PREVIOUS_INSTALL.environmentPrefix, "src/env-names.js"],
  [PREVIOUS_INSTALL.schedulerEntry, "src/desktop/autostart.js"],
  [PREVIOUS_INSTALL.machineFolder, "src/desktop/launch.js"],
  [PREVIOUS_INSTALL.keyService, "src/key-backends.js"],
  [PREVIOUS_INSTALL.keyEntropy, "src/key-backends.js"],
  [PREVIOUS_INSTALL.updateTask, "src/update/system-task.js"],
  [PREVIOUS_INSTALL.detectionKey, "src/update/detection.js"],
  [PREVIOUS_INSTALL.terminalCommand, "src/desktop/app-identity.js"],
  [PREVIOUS_INSTALL.dataFolder, "src/data-dir.js"],
  [PREVIOUS_INSTALL.noMove, "src/data-folder-move.js"],
  [PREVIOUS_INSTALL.folderMarker, "src/data-dir.js"],
  [KEPT.manifestName, "src/update/release.js"],
  [KEPT.manifestName, "scripts/release-build.js"],
  [KEPT.releaseRepository, "src/update/release-envelope.js"],
  [KEPT.graphSignInEntropy, "src/graph/token-store.js"],
  [KEPT.graphSignInMarker, "src/graph/token-store.js"],
  [KEPT.installerMark, "site/public/install.mjs"],
  [KEPT.installerMark, "site/public/install.ps1"],
  [KEPT.linuxMenuEntry, "scripts/install-orion.sh"],
  [KEPT.terminalCommandMark, "scripts/install-orion.ps1"],
  [KEPT.environmentPrefix, "src/env-names.js"],
  [KEPT.dataFolder, "src/data-dir.js"],
  [KEPT.runtimeCacheFolder, "src/desktop/launch.js"],
  [`${KEPT.installerForwarder}.ps1`, "scripts/install-orion.ps1"],
  [PRE_5_5_MARKERS[0], "src/agent/host-posts.js"],
  [DUAL_READ.debugPackHeader, "src/debug.js"],
  [DUAL_READ.debugPackDataField, "src/debug.js"],
  [WRITTEN_FOR_64.skillMetadataFence, "src/skill-metadata.js"],
  [WRITTEN_FOR_64.notebookHeader, "src/bots.js"],
  [WRITTEN_FOR_64.exportManifest, "src/data-transfer.js"],
  [WRITTEN_FOR_64.exportDataFolder, "src/data-transfer.js"],
  [WRITTEN_FOR_64.exportFormat, "src/data-transfer.js"],
];

test("every kept name is still where src/legacy-names.js says", () => {
  const missing = WHERE.filter(([name, file]) => {
    const source = readFileSync(join(root, file), "utf8");
    return !source.includes(file.endsWith(".js") ? name.replaceAll("\\", "\\\\") : name);
  })
    .map(([name, file]) => `${name} in ${file}`);
  assert.deepEqual(missing, []);
});

test("all earlier installer names forward to Orion", () => {
  for (const { installerForwarder } of [KEPT, PREVIOUS_INSTALL]) {
    for (const extension of ["ps1", "sh", "cmd"]) {
      const path = join(root, "scripts", `${installerForwarder}.${extension}`);
      assert.ok(readFileSync(path, "utf8").includes(`install-orion.${extension}`), path);
    }
  }
});

test("window preferences step back one name at a time", () => {
  assert.equal(legacyStorageKey("orion.sidebarCollapsed"), "wingman.sidebarCollapsed");
  assert.equal(legacyStorageKey("wingman.sidebarCollapsed"), "edith.sidebarCollapsed");
  assert.equal(legacyStorageKey("other.key"), null);
  assert.equal(legacyStorageKey(undefined), null);
});

test("the lists cannot be changed at run time", () => {
  for (const list of [KEPT, DUAL_READ, BEFORE_ORION, PREVIOUS_INSTALL, WRITTEN_FOR_64, PRE_5_5_MARKERS]) assert.ok(Object.isFrozen(list));
});
