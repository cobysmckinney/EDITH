import test, { beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { executeLlmCall } from "../src/api.js";
import { balanceRoutes, matchModel } from "../src/providers.js";
import { createBalancer, balancedLlmCall, exhaustedFor, parseDuration, routingView, planProfile, requestPlan, MIN_HEDGE_MS, MAX_HEDGE_MS, MAX_COOLDOWN_MS } from "../src/load-balancer.js";
import { buildRequestMessages } from "../src/protocol.js";
import { TURN_TAIL } from "../src/model-runtimes/common.js";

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

test("a fractional reset timestamp is an instant, and a missing capacity reading is not zero", () => {
  const time = Date.parse("2026-11-24T12:00:00Z");
  const reset = String(time / 1000 + 1.5);
  const remaining = (value) => exhaustedFor(new Headers({ "x-ratelimit-remaining": value, "x-ratelimit-reset": reset }), time);
  assert.equal(remaining("0"), 1_500);
  assert.equal(remaining(""), 0);
  assert.equal(remaining("unknown"), 0);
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

test("a request a provider rejects as malformed does not rest that provider for other requests", async () => {
  const balancer = createBalancer();
  const hosts = [];
  const send = (extra = {}) => executeLlmCall([], () => {}, undefined, { mode: "bridge", retries: 0, timeoutMs: 1000, routes, balancer, ...extra });
  globalThis.fetch = async (url) => { hosts.push(new URL(url).host); return Response.json({ error: { message: "Request too large" } }, { status: hosts.length === 1 ? 400 : 422 }); };
  await assert.rejects(send(), /400/);
  await assert.rejects(send(), /422/);
  assert.deepEqual(hosts, ["a.invalid", "b.invalid"]);
  assert.equal(balancer.isAvailable(routes[0]) && balancer.isAvailable(routes[1]), true, "neither provider rests");
  assert.equal(balancer.snapshot().a.strikes + balancer.snapshot().b.strikes, 0, "nor counts against it");
  const waits = [];
  globalThis.fetch = async () => sse("ok");
  assert.equal((await send({ onRetry: (retry) => waits.push(retry) })).text, "ok");
  assert.deepEqual(waits, [], "another chat's request is sent at once");
});

test("a provider resting for its key or model is not waited for: it is asked at once, and its rest ends when it answers", async () => {
  const balancer = createBalancer();
  const only = [routes[1]];
  const waits = [];
  const send = () => executeLlmCall([], () => {}, undefined, { mode: "bridge", retries: 0, timeoutMs: 1000, routes: only, balancer, onRetry: (retry) => waits.push(retry) });
  globalThis.fetch = async () => Response.json({ error: { message: "Invalid API key" } }, { status: 401 });
  await assert.rejects(send(), /401/);
  assert.equal(balancer.restCause(only[0]), "provider");
  const started = Date.now();
  await assert.rejects(send(), /401/, "still wrong: its own error, at once");
  globalThis.fetch = async () => sse("fixed");
  assert.equal((await send()).text, "fixed");
  assert.deepEqual(waits, [], "no request waited for the rest to end");
  assert.ok(Date.now() - started < 5_000);
  assert.equal(balancer.isAvailable(only[0]), true, "the rest ended with the answer");
});

test("a provider saved with a new key or endpoint, or switched back on, starts without its old rest", () => {
  const balancer = createBalancer({ now: () => 0 });
  balancer.failed(routes[0], { kind: "provider" });
  assert.equal(balancer.availableIn(routes[0]), MAX_COOLDOWN_MS);
  assert.equal(balancer.availableIn({ ...routes[0], model: "m2" }), MAX_COOLDOWN_MS, "another model of the same provider changes nothing");
  assert.equal(balancer.isAvailable({ ...routes[0], apiKey: "new-key" }), true);
  assert.equal(balancer.snapshot().a.strikes, 0);
  assert.equal(JSON.stringify(balancer.snapshot()).includes("key"), false, "the snapshot holds no key");
  balancer.failed(routes[1], { kind: "provider" });
  balancer.clear("b");
  assert.equal(balancer.isAvailable(routes[1]), true);
});

test("a provider switched off for a usage limit and re-enabled is not left resting", async () => {
  const state = { active: "a", balance: { enabled: true },
    providers: [provider("a", { toolMode: "bridge" }), provider("b", { toolMode: "bridge", catalog: ["m1"] })] };
  const env = { MODEL: "m1", TOOL_MODE: "bridge", MODEL_RUNTIME: "api" };
  const balancer = createBalancer();
  const [routeA] = balanceRoutes(state, { model: "m1", toolMode: "bridge" });
  const send = () => balancedLlmCall([], () => {}, undefined, { mode: "bridge", retries: 0, timeoutMs: 1000, balancer, affinity: {} },
    { env, read: () => state, record: (id, { resetAt }) => { state.providers.find((entry) => entry.id === id).disabledUntil = resetAt.toISOString(); return resetAt; } });
  globalThis.fetch = async (url) => (new URL(url).host === "a.invalid"
    ? Response.json({ error: { message: "You exceeded your current quota", code: "insufficient_quota" } }, { status: 429 }) : sse("From B"));
  // A is asked first or second (the balancer's turn-taking); either way it ends up switched off.
  while (!state.providers[0].disabledUntil) assert.equal((await send()).text, "From B");
  assert.equal(balancer.restCause(routeA), "provider");
  assert.equal((await send()).text, "From B", "while A is off, B serves");
  assert.equal(balancer.restCause(routeA), "provider", "and A keeps resting");
  delete state.providers[0].disabledUntil; // Re-enabled in Settings.
  globalThis.fetch = async () => sse("ok");
  await send();
  assert.equal(balancer.isAvailable(routeA), true);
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
  assert.match(retries[0].reason, /Every provider for this model is resting; waiting for A \(rate limited\)/);
  assert.equal(timed.availableIn(routes[1]) > 0, true, "B keeps resting");
});

test("the wait names its cause, and is for a provider that waiting can free, not one with a wrong key", async () => {
  const retries = [];
  const base = Date.now();
  const timed = createBalancer({ now: () => Date.now() - base });
  // B's rest is the shorter one, but waiting does not fix a key.
  timed.failed(routes[1], { retryAfterMs: 20, kind: "provider" });
  timed.failed(routes[0], { retryAfterMs: 60, kind: "server" });
  const hosts = [];
  globalThis.fetch = async (url) => { hosts.push(new URL(url).host); return sse("ok"); };
  const reply = await executeLlmCall([], () => {}, undefined, { mode: "bridge", retries: 0, timeoutMs: 1000, routes, balancer: timed,
    onRetry: (retry) => retries.push(retry) });
  assert.equal(reply.provider, "A");
  assert.equal(hosts[0], "a.invalid");
  assert.ok(retries[0].delay > 20 && retries[0].delay <= 60);
  assert.match(retries[0].reason, /Every provider for this model is resting; waiting for A \(server error\)/);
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
  // A provider deleted while the chat works is never replaced by the default
  // (an idle chat's selection is cleared by syncSettings instead).
  seen.length = 0;
  process.env.API_URL = "https://a.invalid/v1"; process.env.API_KEY = "a-key"; process.env.MODEL = "m1"; process.env.MODEL_RUNTIME = "api";
  await assert.rejects(balancedLlmCall([], () => {}, undefined, { mode: "bridge", retries: 0, timeoutMs: 1000, selection: { providerId: "gone", model: "x" } }, { env, read: () => state }),
    /no longer saved.*not sent to the default one/s);
  assert.deepEqual(seen, []);
  // Without a selection the default endpoint is still used.
  await balancedLlmCall([], () => {}, undefined, { mode: "bridge", retries: 0, timeoutMs: 1000 }, { env, read: () => state });
  assert.equal(seen[0][0], "a.invalid");
});

test("a chat that chose its own provider is not sent to the default endpoint when providers.json cannot be read", async () => {
  const env = { MODEL: "cloud-model", TOOL_MODE: "bridge", MODEL_RUNTIME: "api", API_URL: "https://cloud.invalid/v1", API_KEY: "cloud-key" };
  const read = () => { throw new Error("The saved providers file providers.json is not valid JSON; fix or remove it. It was left unchanged."); };
  const hosts = [];
  globalThis.fetch = async (url) => { hosts.push(new URL(url).host); return sse("ok"); };
  await assert.rejects(balancedLlmCall([], () => {}, undefined, { mode: "bridge", retries: 0, timeoutMs: 1000, selection: { providerId: "local", model: "llama" } }, { env, read }),
    /not valid JSON.*You selected a specific provider.*Orion did not send the request to the default one/s);
  assert.deepEqual(hosts, []);
  // Without a selection the default endpoint is still used.
  process.env.API_URL = env.API_URL; process.env.API_KEY = env.API_KEY; process.env.MODEL = env.MODEL; process.env.MODEL_RUNTIME = "api";
  assert.equal((await balancedLlmCall([], () => {}, undefined, { mode: "bridge", retries: 0, timeoutMs: 1000 }, { env, read })).text, "ok");
  assert.deepEqual(hosts, ["cloud.invalid"]);
});

// #991: Claude Code is off for its usage limit and an OpenRouter provider
// serves the same model in its place. The request is laid out for the API
// provider, and a request built while Claude Code was on (a frame reads its
// profile once) reaches the API without the runtime's turn-tail mark.
const runtimeOff = () => ({ active: "cc", balance: { enabled: false }, providers: [
  { id: "cc", kind: "claude", name: "Claude Code", apiUrl: "", apiKey: "", toolMode: "bridge", models: ["sonnet"], catalog: [],
    disabledUntil: new Date(Date.now() + 3_600_000).toISOString(), disabledReason: "Usage limit reached" },
  provider("or", { name: "OpenRouter", apiUrl: "https://openrouter.ai/api/v1", toolMode: "bridge", catalog: ["anthropic/sonnet"] }),
] });
const runtimeEnv = { MODEL_RUNTIME: "claude", MODEL: "sonnet", TOOL_MODE: "bridge" };

test("a runtime's fallback to an API provider is built with the API provider's profile (#991)", () => {
  const state = runtimeOff();
  const plan = requestPlan(runtimeEnv, () => state, null);
  assert.deepEqual(plan.routes.map((route) => route.id), ["or"], "the request goes to OpenRouter");
  const profile = planProfile(plan, runtimeEnv, { toolMode: "bridge" });
  assert.equal(profile.id, "openai-api");
  assert.equal(profile.turnTail, "text");
  assert.equal(profile.acceptsOutputCap, true);
  const messages = buildRequestMessages({ history: [{ role: "user", content: "Read notes.txt" }], profile, guidance: "", guidanceEnabled: false,
    skills: [], categories: {}, turnState: { now: new Date(0) } });
  assert.equal(JSON.stringify(messages).includes(TURN_TAIL), false);
  assert.equal(messages[0].role, "user", "the bridge's self-contained API layout, not the runtime's system prompt");
  // With Claude Code on, its own profile still decides.
  delete state.providers[0].disabledUntil;
  assert.equal(planProfile(requestPlan(runtimeEnv, () => state, null), runtimeEnv, { toolMode: "bridge" }).id, "runtime-claude");
});

test("a request built for a runtime reaches the API provider in its place without the turn-tail mark (#991)", async () => {
  const state = runtimeOff();
  const bodies = [];
  globalThis.fetch = async (url, init) => { bodies.push({ host: new URL(url).host, body: JSON.parse(init.body) }); return sse("From OpenRouter"); };
  const messages = [{ role: "system", content: "Orion instructions" },
    { role: "user", content: [{ type: "text", text: "Read notes.txt" }, { type: "text", text: "TURN CONTEXT", [TURN_TAIL]: true }] }];
  const reply = await balancedLlmCall(messages, () => {}, undefined, { mode: "bridge", retries: 0, timeoutMs: 1000, balancer: createBalancer(), affinity: {} },
    { env: runtimeEnv, read: () => state, record: () => null });
  assert.equal(reply.text, "From OpenRouter");
  assert.equal(bodies.length, 1);
  assert.equal(bodies[0].host, "openrouter.ai");
  assert.equal(JSON.stringify(bodies[0].body).includes(TURN_TAIL), false);
  assert.deepEqual(bodies[0].body.messages[1].content, [{ type: "text", text: "Read notes.txt" }, { type: "text", text: "TURN CONTEXT" }]);
  assert.equal(messages[1].content[1][TURN_TAIL], true, "the caller's messages are not changed");
});

// A gateway that answers 200 and then reports the provider's usage limit as
// a stream error event, before any text.
const usageLimitEvent = () => new Response(`data: ${JSON.stringify({ error: { message: "You exceeded your current quota", code: "insufficient_quota" } })}\n\n`,
  { headers: { "content-type": "text/event-stream" } });

test("a usage limit sent as a stream error event moves the request to another provider and switches the first off", async () => {
  const asked = [], limited = [];
  const balancer = createBalancer();
  balancer.responded(routes[0], 1); // A looks fast, so it is asked first
  balancer.responded(routes[1], 50);
  globalThis.fetch = async (url) => {
    const host = new URL(url).host;
    asked.push(host);
    return host === "a.invalid" ? usageLimitEvent() : sse("From B");
  };
  const retries = [];
  const reply = await executeLlmCall([], () => {}, undefined, { mode: "bridge", retries: 0, timeoutMs: 1000, routes, balancer,
    onUsageLimit: (target) => limited.push(target?.id), onRetry: (retry) => retries.push(retry) });
  assert.equal(reply.text, "From B");
  assert.match(retries[0].reason, /^Usage limit from A; trying B$/);
  assert.deepEqual(asked, ["a.invalid", "b.invalid"]);
  assert.deepEqual(limited, ["a"], "A's usage limit is reported, so it is switched off");
  assert.equal(balancer.restCause(routes[0]), "provider");
});

test("a usage limit sent as a stream error event by the only provider fails as a usage limit", async () => {
  const limited = [];
  globalThis.fetch = async () => usageLimitEvent();
  await assert.rejects(executeLlmCall([], () => {}, undefined, { mode: "bridge", retries: 2, timeoutMs: 1000,
    endpoint: { ...routes[0] }, onUsageLimit: (target) => limited.push(target?.id) }),
  (error) => error.usageLimit === true && error.failureKind === "usage_limit");
  assert.deepEqual(limited, ["a"]);
});

test("a transient error on the next provider cannot send the request back to one already out of quota", async () => {
  let time = 0;
  const balancer = createBalancer({ now: () => time });
  const asked = [], retries = [];
  globalThis.fetch = async (url) => {
    asked.push(new URL(url).host);
    const headers = { "retry-after": "0.01" };
    if (asked.length === 1) return Response.json({ error: { code: "insufficient_quota", message: "Daily limit reached" } }, { status: 429, headers });
    time += 100; // A's short rate-limit window ended, but the daily limit still applies.
    if (asked.length === 2) return Response.json({ error: { message: "busy" } }, { status: 503, headers });
    return sse("ok");
  };
  await executeLlmCall([], () => {}, undefined, { mode: "bridge", retries: 1, timeoutMs: 1000, routes, balancer,
    onRetry: (info) => retries.push(info) });
  assert.deepEqual(asked, ["a.invalid", "b.invalid", "b.invalid"]);
  assert.equal(retries[1].delay, 10);
  assert.match(retries[1].reason, /retrying B/);
});

test("a short Retry-After cannot make an exhausted provider available to another chat", async () => {
  let time = 0;
  const balancer = createBalancer({ now: () => time });
  globalThis.fetch = async (url) => new URL(url).host === "a.invalid"
    ? Response.json({ error: { code: "insufficient_quota", message: "Daily limit reached" } },
      { status: 429, headers: { "retry-after": "1" } })
    : sse("ok");
  await executeLlmCall([], () => {}, undefined, { mode: "bridge", retries: 0, timeoutMs: 1000, routes, balancer });
  time += 2_000;
  assert.equal(balancer.restCause(routes[0]), "provider");
  assert.equal(balancer.isAvailable(routes[1]), true);
  balancer.clear(routes[0].id);
  assert.equal(balancer.isAvailable(routes[0]), true, "it can still be re-enabled early");
});

test("retrying the only provider after a server error waits a backoff, not the rest that error earned", async () => {
  const retries = [];
  let calls = 0;
  globalThis.fetch = async () => (calls++ ? sse("ok") : Response.json({ error: { message: "boom" } }, { status: 500 }));
  const balancer = createBalancer();
  const reply = await executeLlmCall([], () => {}, undefined, { mode: "bridge", retries: 1, timeoutMs: 1000, routes: [routes[0]], balancer,
    onRetry: (retry) => retries.push(retry) });
  assert.equal(reply.text, "ok");
  assert.equal(retries.length, 1);
  assert.ok(retries[0].delay <= 750, `a backoff, not the ${retries[0].delay} ms server-error rest`);
});

test("retrying the only provider still honours its retry-after", async () => {
  const retries = [];
  let calls = 0;
  globalThis.fetch = async () => (calls++ ? sse("ok")
    : Response.json({ error: { message: "slow down" } }, { status: 503, headers: { "retry-after": "0.05" } }));
  const reply = await executeLlmCall([], () => {}, undefined, { mode: "bridge", retries: 1, timeoutMs: 1000, routes: [routes[0]], balancer: createBalancer(),
    onRetry: (retry) => retries.push(retry) });
  assert.equal(reply.text, "ok");
  assert.equal(retries[0].delay, 50);
});
