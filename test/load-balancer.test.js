import test, { beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { executeLlmCall } from "../src/api.js";
import { balanceRoutes, matchModel } from "../src/providers.js";
import { createBalancer } from "../src/load-balancer.js";

const provider = (id, fields = {}) => ({ id, kind: "api", name: id.toUpperCase(), apiUrl: `https://${id}.invalid/v1`, apiKey: `${id}-key`,
  toolMode: "native", models: [], catalog: [], ...fields });

test("a model matches by exact ID or by its name without the vendor prefix", () => {
  assert.equal(matchModel(provider("a", { catalog: ["gpt-5"] }), "gpt-5"), "gpt-5");
  assert.equal(matchModel(provider("a", { catalog: ["openai/GPT-5"] }), "gpt-5"), "openai/GPT-5");
  assert.equal(matchModel(provider("a", { models: ["gpt-5"] }), "openai/gpt-5"), "gpt-5");
  assert.equal(matchModel(provider("a", { catalog: ["gpt-5-mini"] }), "gpt-5"), null);
});

test("routes include only API providers with a key, the model and the active tool mode", () => {
  const state = {
    active: "a", balance: { enabled: true },
    providers: [
      provider("a"),
      provider("b", { catalog: ["vendor/m1"] }),
      provider("c", { catalog: ["m1"], toolMode: "bridge" }),
      provider("d", { catalog: ["m1"], apiKey: "" }),
      provider("e", { catalog: ["m2"] }),
      { ...provider("f"), kind: "codex", apiUrl: "", apiKey: "", models: ["m1"] },
    ],
  };
  const routes = balanceRoutes(state, { model: "m1", toolMode: "native" });
  assert.deepEqual(routes.map((route) => [route.id, route.model]), [["a", "m1"], ["b", "vendor/m1"]]);
  assert.deepEqual(balanceRoutes({ ...state, balance: { enabled: false } }, { model: "m1", toolMode: "native" }), []);
  assert.deepEqual(balanceRoutes(state, { model: "m3", toolMode: "native" }), [], "one provider is not a pool");
  assert.deepEqual(balanceRoutes(state, { model: "m1", toolMode: "native", kind: "codex" }), []);
});

test("the balancer rotates new requests, keeps a request on one provider and tries failed providers last", () => {
  let time = 0;
  const balancer = createBalancer({ now: () => time });
  const routes = [{ id: "a" }, { id: "b" }, { id: "c" }];
  const ids = (list) => list.map((route) => route.id).join("");
  assert.equal(ids(balancer.order(routes, {})), "abc");
  assert.equal(ids(balancer.order(routes, {})), "bca");
  const turn = {};
  const first = balancer.order(routes, turn);
  assert.equal(ids(first), "cab");
  balancer.succeeded(first[0], turn);
  assert.equal(ids(balancer.order(routes, turn)), "cab", "the same request stays on its provider");
  balancer.failed(routes[2], 5_000);
  assert.equal(ids(balancer.order(routes, turn)), "abc", "a cooling provider moves to the end");
  time = 6_000;
  assert.equal(ids(balancer.order(routes, {}))[0], "b", "cooldown ends");
});

let previousFetch;
beforeEach(() => { previousFetch = globalThis.fetch; });
afterEach(() => { globalThis.fetch = previousFetch; });
const sse = (text) => new Response(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
  { headers: { "content-type": "text/event-stream" } });
const routes = [
  { id: "a", name: "A", apiUrl: "https://a.invalid/v1", apiKey: "a-key", model: "m1" },
  { id: "b", name: "B", apiUrl: "https://b.invalid/v1", apiKey: "b-key", model: "vendor/m1" },
];

test("a rate-limited provider hands the request to the next one at once, with its own key and model ID", async () => {
  const seen = []; const retries = [];
  globalThis.fetch = async (url, request) => {
    const body = JSON.parse(request.body);
    seen.push([new URL(url).host, new Headers(request.headers).get("authorization"), body.model]);
    if (seen.length === 1) return Response.json({ error: { message: "Busy" } }, { status: 429 });
    return sse("Done");
  };
  const balancer = createBalancer();
  const reply = await executeLlmCall([], () => {}, undefined,
    { mode: "bridge", retries: 1, timeoutMs: 1000, routes, balancer, onRetry: (retry) => retries.push(retry) });
  assert.equal(reply.text, "Done");
  assert.equal(reply.provider, "B");
  assert.deepEqual(seen, [["a.invalid", "Bearer a-key", "m1"], ["b.invalid", "Bearer b-key", "vendor/m1"]]);
  assert.equal(retries[0].delay, 0);
  assert.match(retries[0].reason, /HTTP 429 from A; trying B/);
  assert.equal(balancer.order(routes, {})[0].id, "b", "A cools down after its failure");
});

test("a provider-specific failure moves on, but a malformed request and the retry budget still stop", async () => {
  let calls = 0;
  globalThis.fetch = async () => { calls++; return calls === 1 ? Response.json({ error: { message: "No such model" } }, { status: 404 }) : sse("Fine"); };
  assert.equal((await executeLlmCall([], () => {}, undefined, { mode: "bridge", retries: 1, timeoutMs: 1000, routes, balancer: createBalancer() })).text, "Fine");
  calls = 0;
  globalThis.fetch = async () => { calls++; return Response.json({ error: { message: "Bad request" } }, { status: 400 }); };
  await assert.rejects(executeLlmCall([], () => {}, undefined, { mode: "bridge", retries: 3, timeoutMs: 1000, routes, balancer: createBalancer() }), /400/);
  assert.equal(calls, 1);
  calls = 0;
  globalThis.fetch = async () => { calls++; return Response.json({ error: { message: "Busy" } }, { status: 503 }); };
  await assert.rejects(executeLlmCall([], () => {}, undefined, { mode: "bridge", retries: 0, timeoutMs: 1000, routes, balancer: createBalancer() }), /503/);
  assert.equal(calls, 1, "failover uses the one retry budget");
});
