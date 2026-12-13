// The EDITH names that stay are listed in src/legacy-names.js (#764). This
// checks that each one is still where its comment says, and freezes how often
// the code under src/ says "edith" outside comments, file by file
// (test/fixtures/edith-mentions.json): a new use fails until it is listed in
// src/legacy-names.js and the count is raised on purpose. After removing
// uses, lower the counts with
//   UPDATE_EDITH_MENTIONS=1 node --test test/legacy-names.test.js
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { DUAL_READ, KEPT, PRE_5_5_MARKERS, WRITTEN_FOR_64, legacyStorageKey } from "../src/legacy-names.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const countsPath = join(root, "test", "fixtures", "edith-mentions.json");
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

function mentionCounts() {
  const counts = {};
  for (const file of sourceFiles()) {
    const count = withoutComments(readFileSync(join(root, file), "utf8")).match(/edith/gi)?.length ?? 0;
    if (count) counts[file] = count;
  }
  return counts;
}

test("no file under src/ says edith more often than the frozen count", () => {
  const counts = mentionCounts();
  if (process.env.UPDATE_EDITH_MENTIONS === "1") {
    writeFileSync(countsPath, `${JSON.stringify(counts, null, 2)}\n`);
    return;
  }
  const frozen = JSON.parse(readFileSync(countsPath, "utf8"));
  const grown = Object.entries(counts).filter(([file, count]) => count > (frozen[file] ?? 0))
    .map(([file, count]) => `${file}: ${count} (frozen at ${frozen[file] ?? 0})`);
  assert.deepEqual(grown, [], "a new EDITH name: list it in src/legacy-names.js and raise its count in test/fixtures/edith-mentions.json, or say Wingman");
});

// Each listed name, and a file that still uses it.
const WHERE = [
  [KEPT.appUserModelId, "src/desktop/app-identity.js"],
  [KEPT.manifestName, "src/update/release.js"],
  [KEPT.manifestName, "scripts/release-build.js"],
  [KEPT.releaseRepository, "src/update/release-envelope.js"],
  [KEPT.graphSignInEntropy, "src/graph/token-store.js"],
  [KEPT.graphSignInMarker, "src/graph/token-store.js"],
  [KEPT.installerMark, "site/public/install.mjs"],
  [KEPT.installerMark, "site/public/install.ps1"],
  [KEPT.linuxMenuEntry, "scripts/install-wingman.sh"],
  [KEPT.terminalCommandMark, "scripts/install-wingman.ps1"],
  [KEPT.environmentPrefix, "src/env-names.js"],
  [KEPT.dataFolder, "src/data-dir.js"],
  [`window.${KEPT.rendererBridge}`, "src/desktop/preload.cjs"],
  [KEPT.runtimeCacheFolder, "src/desktop/launch.js"],
  [`${KEPT.installerForwarder}.ps1`, "scripts/install-wingman.ps1"],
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
  const missing = WHERE.filter(([name, file]) => !readFileSync(join(root, file), "utf8").includes(name))
    .map(([name, file]) => `${name} in ${file}`);
  assert.deepEqual(missing, []);
});

test("the installer scripts by both names exist", () => {
  for (const extension of ["ps1", "sh", "cmd"]) {
    assert.ok(readFileSync(join(root, "scripts", `${KEPT.installerForwarder}.${extension}`), "utf8").includes("install-wingman"));
  }
});

test("a wingman.* window preference falls back to its edith.* key", () => {
  assert.equal(legacyStorageKey("wingman.sidebarCollapsed"), "edith.sidebarCollapsed");
  assert.equal(legacyStorageKey("other.key"), null);
  assert.equal(legacyStorageKey(undefined), null);
});

test("the lists cannot be changed at run time", () => {
  for (const list of [KEPT, DUAL_READ, WRITTEN_FOR_64, PRE_5_5_MARKERS]) assert.ok(Object.isFrozen(list));
});
