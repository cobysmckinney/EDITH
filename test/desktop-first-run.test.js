// First run in three screens (#755): what Connect offers and sends, what
// "I don't have a key" says, and what the last screen saves.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  FIRST_RUN_SCREENS, FIRST_RUN_SERVICES, BLANK_CONNECTION, serviceOf, connectionAddress, missingForCheck, checkFields, saveFields, checkPassed, modelQueryReady,
  NO_KEY_REQUEST, FIRST_RUN_MODES, DEFAULT_FIRST_RUN_MODE, PLANS_FIRST_NOTE, modeSettings,
} from "../src/desktop/renderer/first-run-view.js";
import { PROVIDER_PRESETS, PLACEHOLDER_KEY, OFFERED_PRESETS } from "../src/provider-presets.js";

const connection = (changes) => ({ ...BLANK_CONNECTION, ...changes });

test("first run is three screens, and Connect offers the listed services, another server and both local sign-ins", () => {
  assert.deepEqual(FIRST_RUN_SCREENS, ["welcome", "connect", "ask"]);
  assert.deepEqual(FIRST_RUN_SERVICES.map((service) => service.id), [...OFFERED_PRESETS, "other", "codex", "claude"]);
  assert.equal(FIRST_RUN_SERVICES.find((service) => service.id === "other").name, "Other (OpenAI- or Google-compatible)");
  // The Google format of Other, and services no longer offered, are still known by id.
  assert.deepEqual([serviceOf("google-other").id, serviceOf("google-other").kind], ["google-other", "api"]);
  assert.equal(serviceOf("azure").id, "azure");
  assert.deepEqual(FIRST_RUN_SERVICES.filter((service) => service.kind !== "api").map((service) => [service.id, service.kind]), [["codex", "codex"], ["claude", "claude"]]);
  assert.equal(BLANK_CONNECTION.service, PROVIDER_PRESETS[0].id);
  assert.equal(serviceOf("nope").id, PROVIDER_PRESETS[0].id, "an unknown service is the first preset");
});

test("a preset needs only its key; Azure its resource; another server its address", () => {
  assert.equal(missingForCheck(connection({ service: "openai" })), "Paste the key.");
  assert.equal(missingForCheck(connection({ service: "openai", apiKey: " sk-1 " })), "");
  assert.equal(connectionAddress(connection({ service: "openai" })), "https://api.openai.com/v1");
  assert.equal(missingForCheck(connection({ service: "azure", apiKey: "k" })), "Enter the resource name.");
  assert.equal(missingForCheck(connection({ service: "azure", apiKey: "k", resource: "bad name" })), "Enter the resource name.");
  assert.equal(connectionAddress(connection({ service: "azure", resource: "Contoso-AI" })), "https://contoso-ai.openai.azure.com/openai/v1");
  assert.match(missingForCheck(connection({ service: "envision", apiKey: "k" })), /query URL/);
  assert.equal(connectionAddress(connection({ service: "envision", apiUrl: " https://fixture.invalid/query?version=1 " })), "https://fixture.invalid/query?version=1");
  assert.equal(missingForCheck(connection({ service: "other", apiKey: "k" })), "Enter the server address.");
  assert.equal(missingForCheck(connection({ service: "other", apiKey: "k", apiUrl: " https://models.example/v1 " })), "");
  assert.equal(missingForCheck(connection({ service: "ollama" })), "", "a local server needs no key");
  assert.equal(missingForCheck(connection({ service: "codex" })), "");
  assert.equal(missingForCheck(connection({ service: "claude" })), "");
});

test("the check sends only what a check takes; the save adds what the check found (#791)", () => {
  const values = connection({ service: "openai", apiKey: "sk-1", model: "gpt-x" });
  assert.deepEqual(checkFields(values), { kind: "api", name: "OpenAI", model: "", apiUrl: "https://api.openai.com/v1", apiKey: "sk-1" });
  assert.deepEqual(checkFields(values, " gpt-x "), { kind: "api", name: "OpenAI", model: "gpt-x", apiUrl: "https://api.openai.com/v1", apiKey: "sk-1" });
  assert.deepEqual(saveFields(values, { toolMode: "bridge", instructionRole: "user" }),
    { kind: "api", name: "OpenAI", model: "gpt-x", apiUrl: "https://api.openai.com/v1", apiKey: "sk-1", dialect: "openai", toolMode: "bridge", instructionRole: "user" });
  assert.deepEqual(saveFields(values, { toolMode: "native", instructionRole: "" }).instructionRole, "", "a provider that takes system messages says so");
  assert.equal("instructionRole" in saveFields(values, null), false, "nothing found, nothing saved");
  assert.equal(saveFields(values, null).toolMode, "native", "the preset's tool mode until a check says otherwise");
  // A keyless local server is sent the placeholder key.
  assert.equal(checkFields(connection({ service: "lmstudio" })).apiKey, PLACEHOLDER_KEY);
  // Another server is named by its address (src/providers.js), not by the form.
  assert.equal(checkFields(connection({ service: "other", apiUrl: "https://models.example/v1", apiKey: "k" })).name, "");
  // The local sign-ins send no address or key, and use the text bridge.
  assert.deepEqual(saveFields(connection({ service: "claude", model: "sonnet" }), null), { kind: "claude", name: "Claude Code", model: "sonnet", toolMode: "bridge" });
  assert.deepEqual(checkFields(connection({ service: "codex", apiKey: "typed by mistake" })), { kind: "codex", name: "Codex", model: "" });
});

test("Connect lists the models on its own once the connection is complete, and Other asks for its format", () => {
  // A keyless local server and a local sign-in at once; a keyed service once its key is in.
  assert.equal(modelQueryReady(connection({ service: "ollama" })), true);
  assert.equal(modelQueryReady(connection({ service: "codex" })), true);
  assert.equal(modelQueryReady(connection({ service: "openai" })), false);
  assert.equal(modelQueryReady(connection({ service: "openai", apiKey: "k" })), true);
  // Another server needs a whole address; Foundry generates by RID and lists nothing.
  assert.equal(modelQueryReady(connection({ service: "other", apiUrl: "https://", apiKey: "k" })), false);
  assert.equal(modelQueryReady(connection({ service: "other", apiUrl: "https://models.example/v1", apiKey: "k" })), true);
  assert.equal(modelQueryReady(connection({ service: "palantir", apiUrl: "https://foundry.example", apiKey: "k" })), false);
  // The Google format of Other sends the Google dialect to the typed address.
  const google = checkFields(connection({ service: "google-other", apiUrl: " https://models.example/v1beta ", apiKey: "k" }));
  assert.deepEqual([google.apiUrl, google.dialect, google.name], ["https://models.example/v1beta", "google", ""]);
  assert.equal(missingForCheck(connection({ service: "google-other", apiKey: "k" })), "Enter the server address.");
  assert.equal(modelQueryReady(connection({ service: "google-other", apiUrl: "https://models.example/v1beta", apiKey: "k" })), true);
});

test("Continue goes on only after a check that reached the service with the key", () => {
  assert.equal(checkPassed(null), false);
  assert.equal(checkPassed({ running: "Checking…" }), false);
  assert.equal(checkPassed({ error: "Unreachable" }), false);
  assert.equal(checkPassed({ reachable: false }), false);
  assert.equal(checkPassed({ reachable: true, auth: "rejected" }), false);
  assert.equal(checkPassed({ reachable: true, auth: "ok", models: [] }), true);
});

test("\"I don't have a key\" says what to ask for, and nothing about an employer", () => {
  for (const words of ["address", "key", "which model", "keeps the key on this computer"]) assert.match(NO_KEY_REQUEST, new RegExp(words));
  assert.doesNotMatch(NO_KEY_REQUEST, /help desk|employer|government|organization/i);
});

test("the last screen offers Settings' two choices, Asks first preselected, and says where Plans first is", () => {
  assert.equal(DEFAULT_FIRST_RUN_MODE, "ask");
  // The same choices as Settings' "Default approval mode": Plans first is a
  // chat's mode, chosen in its message box, never a saved default.
  assert.deepEqual(FIRST_RUN_MODES.map((mode) => [mode.id, mode.label]), [["ask", "Asks first"], ["auto", "Works on its own"]]);
  assert.match(FIRST_RUN_MODES[0].description, /Recommended\.$/);
  assert.match(PLANS_FIRST_NOTE, /^Plans first\b.*below the message box\.$/);
  assert.deepEqual(modeSettings("ask"), { confirmTools: true });
  assert.deepEqual(modeSettings("auto"), { confirmTools: false });
  const app = readFileSync(new URL("../src/desktop/renderer/App.jsx", import.meta.url), "utf8");
  assert.doesNotMatch(app, /setMode\([^)]*'plan'|firstChatMode/, "setup puts no chat in Plans first");
});
