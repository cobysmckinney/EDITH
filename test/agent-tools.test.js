// Agent tool handlers (src/agent-tools.js).

import test from "node:test";
import assert from "node:assert/strict";
import fs, { writeFileSync, readFileSync, existsSync, readdirSync, linkSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { fixtureHome } from "./helpers/fixture-home.js";
// A home directory with spaces gets its own 8.3 short name on Windows.
const { workspace } = fixtureHome("test agent-tools", { workspace: true });
const { createAgentToolHandlers } = await import("../src/agent-tools.js");
function file(name, content) {
  const path = join(workspace, name);
  writeFileSync(path, content);
  return path;
}
function spyOn(t, name) {
  const spy = t.mock.method(fs, name);
  syncBuiltinESMExports();
  return { spy, restore() { spy.mock.restore(); syncBuiltinESMExports(); } };
}

test("view_image reads the image file once", (t) => {
  const png = Buffer.alloc(33);
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(png);
  png.writeUInt32BE(13, 8); png.write("IHDR", 12, "ascii"); png.writeUInt32BE(2, 16); png.writeUInt32BE(3, 20);
  const path = file("tiny.png", png);
  const queued = [];
  const handlers = createAgentToolHandlers({ setPlan() {}, findSkill() {}, activateSkill() {}, queueImage: (message) => queued.push(message), delegate() {} });
  const reads = spyOn(t, "readFileSync");
  let result;
  try { result = handlers.view_image({ path }); } finally { reads.restore(); }
  assert.equal(result.action, "image_queued", JSON.stringify(result));
  assert.equal(reads.spy.mock.callCount(), 1);
  assert.equal(result.width, 2);
  assert.match(queued[0].content[1].image_url.url, /^data:image\/png;base64,/);
});
