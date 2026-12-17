// First run in three screens (#755): what Connect offers and sends, what
// "I don't have a key" says, and what the last screen saves.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  FIRST_RUN_SCREENS, FIRST_RUN_SERVICES, BLANK_CONNECTION, serviceOf, connectionAddress, missingForCheck, checkFields, saveFields, checkPassed,
  NO_KEY_REQUEST, FIRST_RUN_MODES, DEFAULT_FIRST_RUN_MODE, PLANS_FIRST_NOTE, modeSettings,
} from "../src/desktop/renderer/first-run-view.js";
import { PROVIDER_PRESETS, PLACEHOLDER_KEY } from "../src/provider-presets.js";

const connection = (changes) => ({ ...BLANK_CONNECTION, ...changes });

test("first run is three screens, and Connect offers every preset, another server and both local sign-ins", () => {
  assert.deepEqual(FIRST_RUN_SCREENS, ["welcome", "connect", "ask"]);
  assert.deepEqual(FIRST_RUN_SERVICES.map((service) => service.id), [...PROVIDER_PRESETS.map((preset) => preset.id), "other", "codex", "claude"]);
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
  // The same choices as Settings' "New chats start in": Plans first is a
  // chat's mode, chosen in its message box, never a saved default.
  assert.deepEqual(FIRST_RUN_MODES.map((mode) => [mode.id, mode.label]), [["ask", "Asks first"], ["auto", "Works on its own"]]);
  assert.match(FIRST_RUN_MODES[0].description, /Recommended\.$/);
  assert.match(PLANS_FIRST_NOTE, /^Plans first\b.*each chat's message box\.$/);
  assert.deepEqual(modeSettings("ask"), { confirmTools: true });
  assert.deepEqual(modeSettings("auto"), { confirmTools: false });
  const settings = readFileSync(new URL("../src/desktop/renderer/SettingsPanel.jsx", import.meta.url), "utf8");
  const newChatMode = /<select id="new-chat-mode"[\s\S]*?<\/select>/.exec(settings)?.[0] ?? "";
  const offered = /\{\[([^\]]*)\]\.map/.exec(newChatMode)?.[1] ?? "";
  assert.deepEqual([...offered.matchAll(/'(\w+)'/g)].map((match) => match[1]), FIRST_RUN_MODES.map((mode) => mode.id),
    "Settings' New chats start in offers the same modes");
  const app = readFileSync(new URL("../src/desktop/renderer/App.jsx", import.meta.url), "utf8");
  assert.doesNotMatch(app, /setMode\([^)]*'plan'|firstChatMode/, "setup puts no chat in Plans first");
});
