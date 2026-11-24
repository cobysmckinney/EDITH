import test, { beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { executeLlmCall } from "../src/api.js";
import { balanceRoutes, matchModel } from "../src/providers.js";
import { createBalancer, balancedLlmCall, exhaustedFor, parseDuration, routingView, MIN_HEDGE_MS, MAX_HEDGE_MS } from "../src/load-balancer.js";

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

test("the balancer spreads equal providers, keeps a request on one provider and rests failed ones", () => {
  let time = 0;
  const balancer = createBalancer({ now: () => time });
  const routes = [{ id: "a" }, { id: "b" }, { id: "c" }];
  const ids = (list) => list.map((route) => route.id).join("");
  assert.equal(ids(balancer.order(routes, {})), "abc");
  assert.equal(ids(balancer.order(routes, {})), "bca", "equal providers take turns");
  const turn = {};
  const first = balancer.order(routes, turn);
  assert.equal(ids(first), "cab");
  balancer.succeeded(first[0], turn);
  assert.equal(ids(balancer.order(routes, turn))[0], "c", "the same request stays on its provider");
  balancer.failed(routes[2], { retryAfterMs: 5_000, kind: "rateLimit" });
  assert.equal(ids(balancer.order(routes, turn)).at(-1), "c", "a resting provider goes last, even for its own request");
  assert.equal(balancer.availableIn(routes[2]), 5_000);
  time = 6_000;
  assert.equal(balancer.isAvailable(routes[2]), true, "the rest ends");
});

test("new requests go to the provider expected to answer soonest: fewest in flight, fastest to start", () => {
  let time = 0;
  const balancer = createBalancer({ now: () => time });
  const routes = [{ id: "a" }, { id: "b" }, { id: "c" }];
  const ids = (list) => list.map((route) => route.id).join("");
  balancer.responded(routes[0], 3_000);
  balancer.responded(routes[1], 500);
  balancer.responded(routes[2], 1_000);
  assert.equal(ids(balancer.order(routes, {})), "bca", "fastest first");
  const endB = balancer.begin(routes[1]);
  const endB2 = balancer.begin(routes[1]);
  assert.equal(ids(balancer.order(routes, {}))[0], "c", "a busy fast provider yields to a free one");
  endB(); endB(); endB2();
  assert.equal(balancer.snapshot().b.inFlight, 0, "ending twice counts once");
  assert.equal(balancer.hedgeDelay(routes[1]), MIN_HEDGE_MS, "a fast provider is hedged after the minimum");
  balancer.responded(routes[0], 20_000);
  assert.equal(balancer.hedgeDelay(routes[0]), MAX_HEDGE_MS, "and a slow one after the maximum");
});

test("rate-limit headers rest a provider before it returns 429", () => {
  let time = Date.parse("2026-11-24T12:00:00Z");
  const balancer = createBalancer({ now: () => time });
  const route = { id: "a" };
  balancer.responded(route, 400, new Headers({ "x-ratelimit-remaining-requests": "5", "x-ratelimit-reset-requests": "1s" }));
  assert.equal(balancer.isAvailable(route), true);
  balancer.responded(route, 400, new Headers({ "x-ratelimit-remaining-requests": "0", "x-ratelimit-reset-requests": "6m0s" }));
  assert.equal(balancer.availableIn(route), 360_000);
  assert.equal(parseDuration("1m30.5s"), 90_500);
  assert.equal(parseDuration("250ms"), 250);
  assert.equal(exhaustedFor(new Headers({ "x-ratelimit-remaining-tokens": "0", "x-ratelimit-reset-tokens": "20ms" }), time), 20);
  assert.equal(exhaustedFor(new Headers({ "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(time + 3_000) }), time), 3_000, "OpenRouter: epoch milliseconds");
  assert.equal(exhaustedFor(new Headers({ "anthropic-ratelimit-requests-remaining": "0", "anthropic-ratelimit-requests-reset": "2026-11-24T12:00:10Z" }), time), 10_000);
  assert.equal(exhaustedFor(new Headers({ "x-ratelimit-remaining-requests": "3" }), time), 0);
  assert.equal(exhaustedFor(null, time), 0);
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

// A provider whose response headers arrive after `ms`.
const delayed = (ms, text, signal) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => resolve(sse(text)), ms);
  signal?.addEventListener("abort", () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
});

test("a provider that is slow to start is hedged: a free provider is asked too, the first to start wins, the other is cancelled", async () => {
  const asked = [], cancelled = [], notices = [];
  globalThis.fetch = async (url, request) => {
    const host = new URL(url).host;
    asked.push(host);
    request.signal?.addEventListener("abort", () => cancelled.push(host), { once: true });
    return host === "a.invalid" ? delayed(30_000, "From A", request.signal) : delayed(10, "From B", request.signal);
  };
  const balancer = createBalancer();
  balancer.responded(routes[0], 1); // A looks fast, so it is asked first
  const started = Date.now();
  const reply = await executeLlmCall([], () => {}, undefined, { mode: "bridge", retries: 0, timeoutMs: 60_000, routes, balancer,
    onNotice: (text) => notices.push(text) });
  assert.equal(reply.text, "From B");
  assert.equal(reply.provider, "B");
  assert.deepEqual(asked, ["a.invalid", "b.invalid"]);
  assert.equal(cancelled[0], "a.invalid", "the slower request is cancelled as soon as B starts");
  assert.ok(Date.now() - started < MIN_HEDGE_MS + 2_000, "it did not wait for the slow provider");
  assert.match(notices[0], /A is slow to answer; also asking B/);
  assert.equal(balancer.snapshot().a.inFlight + balancer.snapshot().b.inFlight, 0, "nothing is left counted in flight");
});

test("with every provider rate limited, the request waits only until the first one frees up", async () => {
  const retries = [];
  // The clock moves with real time so the 40 ms rest actually ends.
  const base = Date.now();
  const timed = createBalancer({ now: () => Date.now() - base });
  timed.failed(routes[0], { retryAfterMs: 40, kind: "rateLimit" });
  timed.failed(routes[1], { retryAfterMs: 60_000, kind: "rateLimit" });
  const hosts = [];
  globalThis.fetch = async (url) => { hosts.push(new URL(url).host); return sse("ok"); };
  const reply = await executeLlmCall([], () => {}, undefined, { mode: "bridge", retries: 0, timeoutMs: 1000, routes, balancer: timed,
    onRetry: (retry) => retries.push(retry) });
  assert.equal(reply.provider, "A");
  assert.deepEqual(hosts, ["a.invalid"]);
  assert.ok(retries[0].delay <= 40 && retries[0].delay > 0);
  assert.match(retries[0].reason, /Every provider for this model is rate limited; waiting for A/);
  assert.equal(timed.availableIn(routes[1]) > 0, true, "B keeps resting");
});

test("each chat's own provider is used for its requests, with that provider's key, model and tool mode", async () => {
  const state = {
    active: "a", balance: { enabled: false },
    providers: [
      { id: "a", kind: "api", name: "A", apiUrl: "https://a.invalid/v1", apiKey: "a-key", toolMode: "native", models: ["m1"], catalog: [] },
      { id: "b", kind: "api", name: "B", apiUrl: "https://b.invalid/v1", apiKey: "b-key", toolMode: "bridge", models: ["m2"], catalog: [] },
    ],
  };
  const env = { MODEL: "m1", TOOL_MODE: "native", MODEL_RUNTIME: "api", API_URL: "https://a.invalid/v1", API_KEY: "a-key" };
  const seen = [];
  globalThis.fetch = async (url, request) => {
    const body = JSON.parse(request.body);
    seen.push([new URL(url).host, new Headers(request.headers).get("authorization"), body.model, Boolean(body.tools)]);
    return sse("ok");
  };
  await balancedLlmCall([], () => {}, undefined, { retries: 0, timeoutMs: 1000, selection: { providerId: "b", model: "m2" } }, { env, read: () => state });
  assert.deepEqual(seen, [["b.invalid", "Bearer b-key", "m2", false]], "B's key and model, in B's bridge tool mode");
  assert.deepEqual(routingView({ providerId: "b", model: "m2" }, { env, read: () => state }), { providerId: "b", model: "m2", activeDisabled: false, providers: [] });
  // A provider deleted since falls back to the default.
  seen.length = 0;
  process.env.API_URL = "https://a.invalid/v1"; process.env.API_KEY = "a-key"; process.env.MODEL = "m1"; process.env.MODEL_RUNTIME = "api";
  await balancedLlmCall([], () => {}, undefined, { mode: "bridge", retries: 0, timeoutMs: 1000, selection: { providerId: "gone", model: "x" } }, { env, read: () => state });
  assert.equal(seen[0][0], "a.invalid");
});
