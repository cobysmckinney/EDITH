// First-run setup (src/agent/setup.js).

import test from "node:test";
import assert from "node:assert/strict";
import { fixtureHome } from "./helpers/fixture-home.js";
// Modules that read ~/.edith load after HOME points at a fixture.
fixtureHome("setup");
for (const key of ["API_URL", "API_KEY", "MODEL", "MODEL_RUNTIME"]) delete process.env[key];
const { interactiveSetup } = await import("../src/agent/setup.js");

test("dismissing the first-run runtime choice cancels setup instead of continuing as API setup", async () => {
  // HOME is an empty fixture, so setup asks which runtime to use first.
  const asked = [];
  const ui = { pickSetting: async () => null, ask: async (label) => { asked.push(label); return "x"; }, setState() {}, activity() {}, message() {} };
  await assert.rejects(interactiveSetup(ui), /Setup cancelled/);
  assert.deepEqual(asked, [], "no API question follows a dismissed choice");
  // Choosing a runtime still continues setup.
  const chosen = { ...ui, pickSetting: async () => "api", ask: async () => { throw new Error("Cancelled."); } };
  await assert.rejects(interactiveSetup(chosen), /Cancelled/);
});
