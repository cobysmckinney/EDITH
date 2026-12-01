import test, { beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { isUsageLimitError, nextDayStart, unstatedLimitEnd, UNSTATED_LIMIT_MS, usageLimitResetAt } from "../src/usage-limits.js";
import { executeLlmCall } from "../src/api.js";
import { createBalancer, balancedLlmCall, recordUsageLimit } from "../src/load-balancer.js";
import { balanceRoutes } from "../src/providers.js";

const http = (status, message, extra = {}) => Object.assign(new Error(message), { status, ...extra });

test("usage limits are told apart from short rate limits", () => {
  assert.equal(isUsageLimitError(http(429, "You exceeded your current quota, please check your plan and billing details.", { code: "insufficient_quota" })), true);
  assert.equal(isUsageLimitError(http(402, "Insufficient credits")), true);
  assert.equal(isUsageLimitError(http(429, "Rate limit exceeded: free-models-per-day")), true);
  assert.equal(isUsageLimitError(http(429, "Quota exceeded for quota metric 'Generate requests' and limit 'requests per day'")), true);
  assert.equal(isUsageLimitError(http(429, "Rate limit reached for requests per minute. Try again in 20s.")), false);
  assert.equal(isUsageLimitError(http(429, "Quota exceeded for metric: generate_content_requests_per_minute")), false);
  assert.equal(isUsageLimitError(http(429, "Too many requests")), false);
  assert.equal(isUsageLimitError(http(500, "quota service unavailable")), false);
  assert.equal(isUsageLimitError(Object.assign(new Error("Codex reached its usage limit"), { usageLimit: true })), true);
  assert.equal(isUsageLimitError(new Error("Claude did not complete the reply. Check sign-in, quota, and model access.")), false,
    "the runtimes' generic advice is not a usage limit");
  const evening = new Date(2026, 10, 24, 21, 30);
  const next = nextDayStart(evening);
  assert.deepEqual([next.getFullYear(), next.getMonth(), next.getDate(), next.getHours(), next.getMinutes()], [2026, 10, 25, 0, 0]);
});

test("a rate or concurrency limit that only says \"limit reached\" is not a usage limit", () => {
  for (const message of [
    "Rate limit reached for requests",
    "Too Many Requests. Rate limit has been reached for this API key.",
    "Concurrency limit reached for this key (2 concurrent requests).",
    "Rate limit reached for gpt-4o in organization org-1 on tokens per min (TPM): Limit 30000, Used 30000, Requested 900.",
    "Too many requests. Add a payment method at https://example.invalid/account/billing to raise your rate limit.",
  ]) assert.equal(isUsageLimitError(http(429, message)), false, message);
  for (const [message, extra] of [
    ["Usage limit reached for this key"],
    ["Monthly spending limit reached"],
    ["Billing hard limit has been reached", { code: "billing_hard_limit_reached" }],
    ["Rate limit reached for gpt-4o on requests per day (RPD): Limit 200, Used 200, Requested 1."],
    ["Limit reached", { code: "insufficient_quota" }],
  ]) assert.equal(isUsageLimitError(http(429, message, extra)), true, message);
});

test("a usage limit that gives no reset time is asked about again in an hour, a daily cap the next day", () => {
  const now = new Date(2026, 10, 24, 15, 0);
  assert.equal(unstatedLimitEnd(http(429, "You exceeded your current quota"), now).getTime() - now.getTime(), UNSTATED_LIMIT_MS);
  assert.equal(unstatedLimitEnd(Object.assign(new Error("Codex reached its usage limit for this sign-in."), { usageLimit: true }), now).getTime() - now.getTime(), 3_600_000);
  for (const message of ["Daily credit limit exceeded: 5000000/5000000 credits used.", "Rate limit exceeded: free-models-per-day", "Monthly spending limit reached"]) {
    const end = unstatedLimitEnd(http(429, message), now);
    assert.deepEqual([end.getDate(), end.getHours(), end.getMinutes()], [25, 0, 0], message);
  }
});

let previousFetch, previousEnv;
beforeEach(() => {
  previousFetch = globalThis.fetch;
  previousEnv = { ...process.env };
  Object.assign(process.env, { API_URL: "https://a.invalid/v1", API_KEY: "a-key", MODEL: "m1", TOOL_MODE: "bridge", MODEL_RUNTIME: "api" });
});
afterEach(() => {
  globalThis.fetch = previousFetch;
  for (const key of Object.keys(process.env)) if (!(key in previousEnv)) delete process.env[key];
  Object.assign(process.env, previousEnv);
});
const reply = (text) => new Response(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
  { headers: { "content-type": "text/event-stream" } });
const quota = () => Response.json({ error: { message: "You exceeded your current quota", code: "insufficient_quota" } }, { status: 429 });
const routes = [
  { id: "a", name: "A", apiUrl: "https://a.invalid/v1", apiKey: "a-key", model: "m1" },
  { id: "b", name: "B", apiUrl: "https://b.invalid/v1", apiKey: "b-key", model: "m1" },
];

test("a usage limit moves the request to the next provider at once and reports the provider", async () => {
  const hosts = [], limited = [], retries = [];
  globalThis.fetch = async (url) => { hosts.push(new URL(url).host); return hosts.length === 1 ? quota() : reply("From B"); };
  const result = await executeLlmCall([], () => {}, undefined, { mode: "bridge", retries: 1, timeoutMs: 1000, routes, balancer: createBalancer(),
    onUsageLimit: (target) => limited.push(target?.id), onRetry: (retry) => retries.push(retry) });
  assert.equal(result.text, "From B");
  assert.deepEqual(hosts, ["a.invalid", "b.invalid"]);
  assert.deepEqual(limited, ["a"]);
  assert.equal(retries[0].delay, 0);
  assert.match(retries[0].reason, /Usage limit \(HTTP 429\) from A; trying B/);
});

test("a usage limit on the only provider is not retried; a per-minute limit still is", async () => {
  let calls = 0;
  const limited = [];
  globalThis.fetch = async () => { calls++; return quota(); };
  await assert.rejects(executeLlmCall([], () => {}, undefined, { mode: "bridge", retries: 3, timeoutMs: 1000, onUsageLimit: (target) => limited.push(target) }),
    (error) => error.usageLimit === true && /quota/.test(error.message));
  assert.equal(calls, 1);
  assert.deepEqual(limited.map((target) => [target.id, target.apiUrl]), [[undefined, "https://a.invalid/v1"]], "the default endpoint (no route) hit the limit");
  calls = 0;
  globalThis.fetch = async () => (++calls === 1
    ? Response.json({ error: { message: "Rate limit reached for requests per minute" } }, { status: 429, headers: { "retry-after": "0" } })
    : reply("ok"));
  assert.equal((await executeLlmCall([], () => {}, undefined, { mode: "bridge", retries: 1, timeoutMs: 1000 })).text, "ok");
  assert.equal(calls, 2);
});

test("a gateway's \"concurrency limit reached\" is retried and never switches the provider off", async () => {
  let calls = 0;
  const recorded = [];
  globalThis.fetch = async () => (++calls === 1
    ? Response.json({ error: { message: "Concurrency limit reached for this key (2 concurrent requests)." } }, { status: 429, headers: { "retry-after": "0" } })
    : reply("ok"));
  const result = await balancedLlmCall([], () => {}, undefined, { mode: "bridge", retries: 1, timeoutMs: 1000 },
    { read: () => stateWith({ otherServes: false }), record: (id) => { recorded.push(id); return null; } });
  assert.equal(result.text, "ok");
  assert.equal(calls, 2);
  assert.deepEqual(recorded, []);
});

test("an exhausted quota with no reset time switches the provider off for an hour, not until the next day", async () => {
  globalThis.fetch = async () => quota();
  const ends = [];
  await assert.rejects(balancedLlmCall([], () => {}, undefined, { mode: "bridge", retries: 2, timeoutMs: 1000 },
    { read: () => stateWith({ otherServes: false }), record: (id, { resetAt }) => { ends.push(resetAt); return resetAt; } }),
    (error) => error.usageLimit === true && Math.abs(error.resumeAt.getTime() - (Date.now() + UNSTATED_LIMIT_MS)) < 5_000);
  assert.equal(ends.length, 1);
  // The switch-off was not saved: the error must not claim a time.
  await assert.rejects(balancedLlmCall([], () => {}, undefined, { mode: "bridge", retries: 2, timeoutMs: 1000 },
    { read: () => stateWith({ otherServes: false }), record: () => null }),
    (error) => error.usageLimit === true && error.resumeAt === null && !/switched it off/.test(error.message));
});

function stateWith({ activeOff = false, otherServes = true, balance = false } = {}) {
  const until = new Date(Date.now() + 3_600_000).toISOString();
  return {
    active: "a", balance: { enabled: balance },
    providers: [
      { id: "a", kind: "api", name: "A", apiUrl: "https://a.invalid/v1", apiKey: "a-key", toolMode: "bridge", models: ["m1"], catalog: [],
        ...(activeOff ? { disabledUntil: until, disabledReason: "Usage limit reached" } : {}) },
      { id: "b", kind: "api", name: "B", apiUrl: "https://b.invalid/v1", apiKey: "b-key", toolMode: "bridge", models: otherServes ? ["vendor/m1"] : ["m9"], catalog: [] },
    ],
  };
}

test("with the active provider switched off, requests go to another provider that serves the model, even without balancing", async () => {
  const state = stateWith({ activeOff: true });
  assert.deepEqual(balanceRoutes(state, { model: "m1", toolMode: "bridge" }).map((route) => [route.id, route.model]), [["b", "vendor/m1"]]);
  assert.deepEqual(balanceRoutes(stateWith({ balance: true, activeOff: true }), { model: "m1", toolMode: "bridge" }).map((route) => route.id), ["b"],
    "a switched-off provider is skipped while balancing too");
  const hosts = [];
  globalThis.fetch = async (url, request) => { hosts.push([new URL(url).host, JSON.parse(request.body).model]); return reply("From B"); };
  const result = await balancedLlmCall([], () => {}, undefined, { mode: "bridge", retries: 0, timeoutMs: 1000 }, { read: () => state, record: () => null });
  assert.equal(result.text, "From B");
  assert.equal(result.provider, "B");
  assert.deepEqual(hosts, [["b.invalid", "vendor/m1"]]);
});

test("with no other provider for the model, the request fails at once with when and how to continue", async () => {
  let calls = 0;
  globalThis.fetch = async () => { calls++; return reply("never"); };
  await assert.rejects(balancedLlmCall([], () => {}, undefined, { mode: "bridge" }, { read: () => stateWith({ activeOff: true, otherServes: false }) }),
    (error) => error.usageLimit === true && /A reached its usage limit and is off until .*No other saved provider serves m1.*re-enable A/s.test(error.message));
  assert.equal(calls, 0);
});

test("hitting the limit switches the provider off and explains it", async () => {
  const recorded = [];
  globalThis.fetch = async () => quota();
  await assert.rejects(balancedLlmCall([], () => {}, undefined, { mode: "bridge", retries: 2, timeoutMs: 1000 },
    { read: () => stateWith({ otherServes: false }), record: (id) => { recorded.push(id); return nextDayStart(); } }),
    (error) => error.usageLimit === true && /A reached its usage limit, so Wingman switched it off until/.test(error.message));
  assert.deepEqual(recorded, ["a"]);
  const disabled = [];
  const until = recordUsageLimit("a", { now: new Date(2026, 10, 24, 15, 0), disable: (id, date, reason) => disabled.push([id, date.getDate(), date.getHours(), reason]) });
  assert.deepEqual(disabled, [["a", 25, 0, "Usage limit reached"]]);
  assert.equal(until.getDate(), 25);
  assert.equal(recordUsageLimit(null), null);
});

test("credit-pool limits are usage limits, and the reset time the provider gives is read", async () => {
  const { usageLimitResetAt } = await import("../src/usage-limits.js");
  const now = new Date(2026, 10, 24, 12, 0);
  const credits = http(429, "API Error: 429 Daily credit limit exceeded: 5000000/5000000 credits used. Quota resets in 1h 38m. Need a higher limit? Request an increase at https://example.invalid/user-ui");
  assert.equal(isUsageLimitError(credits), true);
  assert.equal(usageLimitResetAt(credits, now).getTime() - now.getTime(), 98 * 60_000);
  assert.equal(isUsageLimitError(http(429, "Credits exhausted for this billing period")), true);
  assert.equal(isUsageLimitError(http(429, "Your daily token quota is used up")), true);
  assert.equal(isUsageLimitError(http(429, "Rate limit exceeded")), false, "a bare rate limit is still retried");
  assert.equal(usageLimitResetAt(http(429, "Quota exceeded. Try again in 2 hours and 5 minutes."), now).getTime() - now.getTime(), 125 * 60_000);
  assert.equal(usageLimitResetAt(http(429, "Limit reached; resets at 2026-11-24T20:00:00Z"), new Date("2026-11-24T18:00:00Z")).toISOString(), "2026-11-24T20:00:00.000Z");
  assert.equal(usageLimitResetAt(http(429, "quota", { headers: new Headers({ "retry-after": "7200" }) }), now).getTime() - now.getTime(), 7_200_000);
  assert.equal(usageLimitResetAt(http(429, "You exceeded your current quota"), now), null, "no hint, no guess");
  assert.equal(usageLimitResetAt(http(429, "Quota resets in 5s"), now).getTime() - now.getTime(), 60_000, "at least a minute");
});

test("a provider is switched off only until its reset, and the error says when the model is usable again", async () => {
  const disabled = [];
  const now = new Date(2026, 10, 24, 12, 0);
  const resetAt = new Date(2026, 10, 24, 13, 38);
  recordUsageLimit("a", { now, resetAt, disable: (id, date) => disabled.push([id, date.getHours(), date.getMinutes()]) });
  assert.deepEqual(disabled, [["a", 13, 38]]);
  globalThis.fetch = async () => Response.json({ error: { message: "Daily credit limit exceeded. Quota resets in 1h 38m." } }, { status: 429 });
  const recorded = [];
  await assert.rejects(balancedLlmCall([], () => {}, undefined, { mode: "bridge", retries: 2, timeoutMs: 1000 },
    { read: () => stateWith({ otherServes: false }), record: (id, { resetAt: at }) => { recorded.push(id); return at; } }),
    (error) => error.usageLimit === true && Math.abs(error.resumeAt.getTime() - (Date.now() + 98 * 60_000)) < 5_000);
  assert.deepEqual(recorded, ["a"]);
  const blocked = stateWith({ activeOff: true, otherServes: false });
  await assert.rejects(balancedLlmCall([], () => {}, undefined, { mode: "bridge" }, { read: () => blocked }),
    (error) => error.resumeAt.toISOString() === blocked.providers[0].disabledUntil);
});

test("moving off exhausted providers does not use up the retry budget", async () => {
  const many = ["a", "b", "c", "d", "e"].map((id) => ({ id, name: id.toUpperCase(), apiUrl: `https://${id}.invalid/v1`, apiKey: `${id}-key`, model: "m1" }));
  const hosts = [];
  const credits = () => Response.json({ error: { message: "Daily credit limit exceeded: 5000000/5000000 credits used." } }, { status: 429 });
  globalThis.fetch = async (url) => { hosts.push(new URL(url).host); return hosts.length < 5 ? credits() : reply("From E"); };
  const result = await executeLlmCall([], () => {}, undefined, { mode: "bridge", retries: 0, timeoutMs: 1000, routes: many, balancer: createBalancer() });
  assert.equal(result.text, "From E");
  assert.equal(hosts.length, 5);
  assert.equal(new Set(hosts).size, 5, "each exhausted provider is asked once");
});

test("a provider's compact reset time counts every part (1h38m is not 38 minutes)", () => {
  const now = new Date("2026-11-24T10:00:00Z");
  const minutes = (message) => (usageLimitResetAt(Object.assign(new Error(message), { status: 429 }), now) - now) / 60_000;
  assert.equal(minutes("Quota resets in 1h38m"), 98);
  assert.equal(minutes("Quota resets in 1h 38m"), 98);
  assert.equal(minutes("try again in 2h0m0s"), 120);
  assert.equal(Math.round(minutes("try again in 12m3.5s") * 60), 724);
});

test("a usage limit from the default endpoint switches off the provider at that address, not the active one", async () => {
  // A terminal session still on A while the desktop made B the active provider.
  const state = { ...stateWith({ otherServes: false }), active: "b" };
  globalThis.fetch = async () => quota();
  const recorded = [];
  const record = (id, { resetAt }) => { recorded.push(id); return resetAt; };
  await assert.rejects(balancedLlmCall([], () => {}, undefined, { mode: "bridge", retries: 0, timeoutMs: 1000 }, { read: () => state, record }),
    (error) => /^A reached its usage limit/.test(error.message));
  assert.deepEqual(recorded, ["a"]);
  // API_URL from the environment, at no saved provider: nothing is switched off.
  process.env.API_URL = "https://elsewhere.invalid/v1";
  await assert.rejects(balancedLlmCall([], () => {}, undefined, { mode: "bridge", retries: 0, timeoutMs: 1000 }, { read: () => state, record }),
    (error) => error.usageLimit === true && /^The provider reached its usage limit\./.test(error.message));
  assert.deepEqual(recorded, ["a"]);
});

test("a switched-off active provider does not block requests that go to another default endpoint", async () => {
  const state = stateWith({ activeOff: true, otherServes: false });
  process.env.API_URL = "https://b.invalid/v1";
  const hosts = [];
  globalThis.fetch = async (url) => { hosts.push(new URL(url).host); return reply("From B"); };
  assert.equal((await balancedLlmCall([], () => {}, undefined, { mode: "bridge", retries: 0, timeoutMs: 1000 }, { read: () => state, record: () => null })).text, "From B");
  assert.deepEqual(hosts, ["b.invalid"]);
  // The provider at the default endpoint is switched off: the request fails at once.
  process.env.API_URL = "https://a.invalid/v1";
  await assert.rejects(balancedLlmCall([], () => {}, undefined, { mode: "bridge" }, { read: () => state }), (error) => error.usageLimit === true && /^A reached/.test(error.message));
  assert.deepEqual(hosts, ["b.invalid"]);
});
