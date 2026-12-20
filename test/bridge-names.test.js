// The desktop bridge carries Orion's name (#766): window.orion, the
// orion: IPC channels, the orion-artifact: scheme and the artifact
// sessions' partitions, with no alias under the old name. Code written
// against the old names (another branch merged later, say) fails here; run
// `node scripts/rename-bridge.js` and `npm run build:ipc` to fix it.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { bridgeFiles, findOldBridgeNames, renamed, ROOT } from "../scripts/rename-bridge.js";
import { BRIDGE_NAME, CHANNEL_PREFIX, EVENT_CHANNEL } from "../src/desktop/ipc/contract.js";

const BEFORE = ["edith", "wingman"];

test("no old bridge name is left outside src/legacy-names.js", () => {
  const left = Object.entries(findOldBridgeNames()).flatMap(([file, found]) => found.map(({ rule, line, text }) => `${file}:${line} (${rule}) ${text}`));
  assert.deepEqual(left, [], "run node scripts/rename-bridge.js, then npm run build:ipc");
});

test("the check looks at the renderer, the demo, the smoke test and the docs, not at build output", () => {
  const files = new Set(bridgeFiles());
  for (const file of ["src/desktop/renderer/App.jsx", "src/desktop/preload.cjs", "src/desktop/PROTOCOL.md", "site/demo/backend.js",
    "test/desktop-smoke.js", "AGENTS.md"]) assert.ok(files.has(file), file);
  assert.ok(![...files].some((file) => file.startsWith("src/desktop/dist/") || file.startsWith("site/public/") ||
    file.startsWith("release/") || file.startsWith("node_modules/")));
  assert.ok(!files.has("src/legacy-names.js"));
});

test("the bridge's names are Orion's", () => {
  assert.equal(BRIDGE_NAME, "orion");
  assert.equal(CHANNEL_PREFIX, "orion:");
  assert.equal(EVENT_CHANNEL, "orion:event");
  const session = readFileSync(join(ROOT, "src", "desktop", "artifact-session.js"), "utf8");
  assert.match(session, /const ARTIFACT_SCHEME = "orion-artifact";/);
  assert.match(session, /createArtifactSession\(partition = "orion-artifacts"\)/);
});

for (const OLD of BEFORE) test(`the rename changes the ${OLD} bridge without touching other names`, () => {
  const file = "src/example.js";
  const pairs = [
    [`const api = window.${OLD};`, "const api = window.orion;"],
    [`window.${OLD}.chats.list()`, "window.orion.chats.list()"],
    [`bridge = globalThis.window?.${OLD}`, "bridge = globalThis.window?.orion"],
    [`window['${OLD}'].ready()`, "window['orion'].ready()"],
    [`/\\b(?:api|window\\.${OLD})\\./`, "/\\b(?:api|window\\.orion)\\./"],
    [`ipcRenderer.invoke('${OLD}:sessions')`, "ipcRenderer.invoke('orion:sessions')"],
    [`"${OLD}:renderer-error"`, '"orion:renderer-error"'],
    [`child.send({ type: '${OLD}:quit' })`, "child.send({ type: 'orion:quit' })"],
    [`'${OLD}-artifact://'`, "'orion-artifact://'"],
    [`partition = "${OLD}-artifacts"`, 'partition = "orion-artifacts"'],
  ];
  for (const [before, after] of pairs) assert.equal(renamed(before, file), after, before);
  // The model's tool-call prefix, the data folder, the command, stored keys
  // and the Graph marker are other names (src/legacy-names.js).
  for (const kept of [`${OLD}: read_file({"filename":"a.txt"})`, `${OLD}:read_file({})`, `["orion:", "${OLD}:", "tool:"]`,
    `hidden.write('${OLD}:')`, `~/.${OLD}/config`, `C:\\Users\\a\\.${OLD}:`, `"${OLD}-data:"`, `${OLD}.theme`, `{ edith: version }`,
    `'${OLD}'`, `${OLD}-skill-metadata`, `EDITH: here is the plan`]) {
    assert.equal(renamed(kept, file), kept, kept);
  }
  assert.equal(renamed(renamed(`window.${OLD}`, file), file), "window.orion", "running it again changes nothing");
});
