// Shared renderer pieces (#263): the Settings tabs a pointer may name, the
// remembered on/off flags, and no user-facing text naming a tab that is gone.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { SETTINGS_TABS, settingsPointer } from "../src/desktop/renderer/settings-tabs.js";
import { readStoredFlag, writeStoredFlag } from "../src/desktop/renderer/stored-flag.js";

const root = fileURLToPath(new URL("..", import.meta.url));

test("a Settings pointer names a tab by its id", () => {
  assert.deepEqual(SETTINGS_TABS.map(([id]) => id), ["general", "models", "subagents", "connections", "web", "permissions", "system"]);
  assert.equal(settingsPointer("models"), "Settings, Models");
  assert.equal(settingsPointer("system"), "Settings, Storage and updates");
  assert.throws(() => settingsPointer("providers"), /Unknown Settings tab/);
  // The panel shows the same list.
  const panel = readFileSync(join(root, "src/desktop/renderer/SettingsPanel.jsx"), "utf8");
  assert.match(panel, /import \{ SETTINGS_TABS \} from '\.\/settings-tabs\.js';/);
});

test("remembered flags are '1' or '0', and survive storage that is missing or throws", () => {
  const saved = new Map();
  const storage = { getItem: (key) => (saved.has(key) ? saved.get(key) : null), setItem: (key, value) => saved.set(key, value) };
  assert.equal(readStoredFlag("edith.x", true, storage), true, "nothing saved: the fallback");
  writeStoredFlag("edith.x", false, storage);
  assert.equal(saved.get("edith.x"), "0");
  assert.equal(readStoredFlag("edith.x", true, storage), false);
  writeStoredFlag("edith.x", "yes", storage);
  assert.equal(readStoredFlag("edith.x", false, storage), true);
  assert.equal(readStoredFlag("edith.x", null, undefined), null);
  const broken = { getItem() { throw new Error("denied"); }, setItem() { throw new Error("denied"); } };
  assert.equal(readStoredFlag("edith.x", false, broken), false);
  assert.doesNotThrow(() => writeStoredFlag("edith.x", true, broken));
});

// Every source file outside the built output.
function sources(folder) {
  return readdirSync(folder).flatMap((name) => {
    const path = join(folder, name);
    if (statSync(path).isDirectory()) return name === "dist" || name === "node_modules" ? [] : sources(path);
    return /\.(jsx?|cjs|mjs)$/.test(name) ? [path] : [];
  });
}

test("no user-facing text names a Settings tab that does not exist", () => {
  const labels = SETTINGS_TABS.map(([, label]) => label);
  const stale = /Settings, (Providers|Model providers|Context and cost|Scheduling|Scheduled tasks|Dictation|Updates)\b/;
  const found = [];
  for (const file of sources(join(root, "src"))) {
    readFileSync(file, "utf8").split(/\r?\n/).forEach((line, index) => {
      if (/^\s*(\/\/|\*)/.test(line)) return; // comments name the code's areas
      if (stale.test(line)) found.push(`${file.slice(root.length)}:${index + 1}`);
    });
  }
  assert.deepEqual(found, []);
  assert.ok(labels.includes("Models") && labels.includes("General"));
});

test("pointers in the renderer are SettingsLinks to real tabs", () => {
  const folder = join(root, "src/desktop/renderer");
  const ids = new Set(SETTINGS_TABS.map(([id]) => id));
  let links = 0;
  for (const file of readdirSync(folder).filter((name) => name.endsWith(".jsx"))) {
    for (const match of readFileSync(join(folder, file), "utf8").matchAll(/<SettingsLink tab="([^"]+)"/g)) {
      links++;
      assert.ok(ids.has(match[1]), `${file}: ${match[1]}`);
    }
  }
  assert.ok(links >= 6, `found ${links}`);
});
