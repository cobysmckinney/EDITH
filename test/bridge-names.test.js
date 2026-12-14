// The desktop bridge carries Wingman's name (#766): window.wingman, the
// wingman: IPC channels, the wingman-artifact: scheme and the artifact
// sessions' partitions, with no alias under the old name. Code written
// against the old names (another branch merged later, say) fails here; run
// `node scripts/rename-bridge.js` and `npm run build:ipc` to fix it.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { bridgeFiles, findOldBridgeNames, renamed, ROOT } from "../scripts/rename-bridge.js";
import { BRIDGE_NAME, CHANNEL_PREFIX, EVENT_CHANNEL } from "../src/desktop/ipc/contract.js";

const OLD = ["ed", "ith"].join("");

test("no old bridge name is left outside src/legacy-names.js", () => {
  const left = Object.entries(findOldBridgeNames()).flatMap(([file, found]) => found.map(({ rule, line, text }) => `${file}:${line} (${rule}) ${text}`));
  assert.deepEqual(left, [], "run node scripts/rename-bridge.js, then npm run build:ipc");
});

test("the check looks at the renderer, the demo, the smoke test and the docs, not at build output", () => {
  const files = new Set(bridgeFiles());
  for (const file of ["src/desktop/renderer/App.jsx", "src/desktop/preload.cjs", "src/desktop/PROTOCOL.md", "site/demo/backend.js",
    "test/desktop-smoke.js", "AGENTS.md"]) assert.ok(files.has(file), file);
  assert.ok(![...files].some((file) => file.startsWith("src/desktop/dist/") || file.startsWith("site/public/") || file.startsWith("node_modules/")));
  assert.ok(!files.has("src/legacy-names.js"));
});

test("the bridge's names are Wingman's", () => {
  assert.equal(BRIDGE_NAME, "wingman");
  assert.equal(CHANNEL_PREFIX, "wingman:");
  assert.equal(EVENT_CHANNEL, "wingman:event");
  const session = readFileSync(join(ROOT, "src", "desktop", "artifact-session.js"), "utf8");
  assert.match(session, /const ARTIFACT_SCHEME = "wingman-artifact";/);
  assert.match(session, /createArtifactSession\(partition = "wingman-artifacts"\)/);
});

test("the rename changes the bridge and nothing else that shares its old name", () => {
  const file = "src/example.js";
  const pairs = [
    [`const api = window.${OLD};`, "const api = window.wingman;"],
    [`window.${OLD}.chats.list()`, "window.wingman.chats.list()"],
    [`bridge = globalThis.window?.${OLD}`, "bridge = globalThis.window?.wingman"],
    [`window['${OLD}'].ready()`, "window['wingman'].ready()"],
    [`/\\b(?:api|window\\.${OLD})\\./`, "/\\b(?:api|window\\.wingman)\\./"],
    [`ipcRenderer.invoke('${OLD}:sessions')`, "ipcRenderer.invoke('wingman:sessions')"],
    [`"${OLD}:renderer-error"`, '"wingman:renderer-error"'],
    [`child.send({ type: '${OLD}:quit' })`, "child.send({ type: 'wingman:quit' })"],
    [`'${OLD}-artifact://'`, "'wingman-artifact://'"],
    [`partition = "${OLD}-artifacts"`, 'partition = "wingman-artifacts"'],
  ];
  for (const [before, after] of pairs) assert.equal(renamed(before, file), after, before);
  // The model's tool-call prefix, the data folder, the command, stored keys
  // and the Graph marker are other names (src/legacy-names.js).
  for (const kept of [`${OLD}: read_file({"filename":"a.txt"})`, `${OLD}:read_file({})`, `["wingman:", "${OLD}:", "tool:"]`,
    `hidden.write('${OLD}:')`, `~/.${OLD}/config`, `C:\\Users\\a\\.${OLD}:`, `"${OLD}-data:"`, `${OLD}.theme`, `{ edith: version }`,
    `'${OLD}'`, `${OLD}-skill-metadata`, `EDITH: here is the plan`]) {
    assert.equal(renamed(kept, file), kept, kept);
  }
  assert.equal(renamed(renamed(`window.${OLD}`, file), file), "window.wingman", "running it again changes nothing");
});
