import test from "node:test";
import assert from "node:assert/strict";
import { showsModelPicker } from "../src/desktop/renderer/model-picker-view.js";

const provider = (fields) => ({ id: "p", name: "P", models: ["model-a"], catalogSize: 0, modelCount: null, ...fields });
const view = (...providers) => ({ active: "p", model: "model-a", providers });

test("the composer hides its model picker only when the one provider's full list has one model (#749)", () => {
  assert.equal(showsModelPicker(view(provider({ catalogSize: 1, modelCount: 1 }))), false, "one provider, one model in all");
});

test("a provider with a longer catalog keeps the picker after the user chose one of its models", () => {
  // The user has used one model, but the provider lists more: Show all models
  // and typing a model ID must stay within reach.
  assert.equal(showsModelPicker(view(provider({ models: ["model-a"], catalogSize: 40, modelCount: 40 }))), true);
  assert.equal(showsModelPicker(view(provider({ models: ["model-a", "typed-id"], catalogSize: 1, modelCount: 2 }))), true,
    "a model typed beside a one-model catalog counts too");
});

test("a provider whose catalog was never listed keeps the picker", () => {
  assert.equal(showsModelPicker(view(provider({}))), true);
  assert.equal(showsModelPicker(view(provider({ modelCount: undefined }))), true, "a view from before the count existed");
  assert.equal(showsModelPicker(view(provider({ kind: "claude", toolMode: "bridge" }))), true, "local sign-in runtimes list no catalog");
});

test("a second provider, no provider, or no view yet keeps the picker", () => {
  assert.equal(showsModelPicker(view(provider({ modelCount: 1 }), provider({ id: "q", modelCount: 1 }))), true);
  assert.equal(showsModelPicker(view()), true, "it offers to add a provider");
  assert.equal(showsModelPicker(null), true);
});
