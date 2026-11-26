// Load balancing one model across the saved API providers that serve it.
// The routes come from providers.json (see balanceRoutes); this module
// decides the order to try them in. State is in memory and process-wide:
//   - least expected wait: each request goes to the provider with the fewest
//     requests in flight, weighted by how fast it usually starts answering;
//   - rate limits: a provider whose headers say its window is used up, or
//     that failed, rests until it resets (a hint, or a short default);
//   - affinity: later model rounds of the same request (its tool loop) stay
//     on the provider that answered, which keeps prompt caches warm and lets
//     reasoning metadata go back to the provider that produced it;
//   - hedging: api.js also asks a second free provider when the first is
//     slow to start, and keeps whichever starts first.
// The single retry loop in api.js walks this order; there is no second budget.
import { executeLlmCall } from "./api.js";
import { readProviders, balanceRoutes, disableProvider, isProviderDisabled, providerToolMode } from "./providers.js";
import { normalizeToolMode } from "./config.js";
import { nextDayStart, unstatedLimitEnd, untilLabel, usageLimitResetAt } from "./usage-limits.js";
import { recordDiagnostic } from "./diagnostics.js";

export const MAX_COOLDOWN_MS = 10 * 60_000;
// How long a provider rests after a failure, by kind, when it gives no
// retry-after: rate limits clear quickly, a wrong key or model does not.
const COOLDOWN_MS = { rateLimit: 20_000, server: 30_000, network: 15_000, provider: MAX_COOLDOWN_MS };
const DEFAULT_LATENCY_MS = 2_000;
export const MIN_HEDGE_MS = 4_000;
export const MAX_HEDGE_MS = 15_000;

// "6m0s", "1.5s", "250ms" (OpenAI reset headers) in milliseconds.
export function parseDuration(text) {
  const value = String(text ?? "").trim();
  if (/^\d+(\.\d+)?$/.test(value)) return Number(value) * 1000;
  let total = 0, matched = false;
  for (const [, amount, unit] of value.matchAll(/(\d+(?:\.\d+)?)(ms|h|m|s)/g)) {
    matched = true;
    total += Number(amount) * { ms: 1, s: 1000, m: 60_000, h: 3_600_000 }[unit];
  }
  return matched ? total : null;
}

// A reset given as a duration, a date, or epoch seconds/milliseconds.
function resetIn(value, time) {
  if (value == null || value === "") return null;
  const duration = parseDuration(value);
  if (duration !== null && !/^\d{10,}$/.test(String(value).trim())) return duration;
  const number = Number(value);
  if (Number.isFinite(number) && number > 1e9) return Math.max(0, (number > 1e12 ? number : number * 1000) - time);
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - time) : null;
}

// How long a provider has no requests or tokens left in its current window,
// from the rate-limit headers OpenAI, Anthropic and OpenRouter send; 0 when
// it has capacity or does not say.
export function exhaustedFor(headers, time = Date.now()) {
  const get = (name) => headers?.get?.(name) ?? null;
  const windows = [
    ["x-ratelimit-remaining-requests", "x-ratelimit-reset-requests"],
    ["x-ratelimit-remaining-tokens", "x-ratelimit-reset-tokens"],
    ["x-ratelimit-remaining", "x-ratelimit-reset"],
    ["anthropic-ratelimit-requests-remaining", "anthropic-ratelimit-requests-reset"],
    ["anthropic-ratelimit-tokens-remaining", "anthropic-ratelimit-tokens-reset"],
  ];
  let wait = 0;
  for (const [remaining, reset] of windows) {
    const left = get(remaining);
    if (left === null || Number(left) > 0) continue;
    wait = Math.max(wait, resetIn(get(reset), time) ?? 1_000);
  }
  return Math.min(wait, MAX_COOLDOWN_MS);
}

// Process-wide state per provider (shared by every chat):
//   inFlight: requests waiting on or streaming from it;
//   latency:  how long it takes to start answering (moving average);
//   until:    resting after a failure or an exhausted rate-limit window.
// order() puts the provider expected to answer soonest first: the fewest
// requests in flight times its usual start time. A request's later model
// rounds stay on the provider that answered while it stays available.
export function createBalancer({ now = Date.now } = {}) {
  let cursor = 0;
  const stats = new Map();
  const affinity = new WeakMap();
  const stat = (route) => {
    if (!stats.has(route.id)) stats.set(route.id, { inFlight: 0, latency: null, until: 0, strikes: 0 });
    return stats.get(route.id);
  };
  const availableIn = (route, time = now()) => Math.max(0, stat(route).until - time);
  const isAvailable = (route) => availableIn(route) === 0;
  const typicalLatency = () => {
    const known = [...stats.values()].map((entry) => entry.latency).filter(Number.isFinite);
    return known.length ? known.reduce((sum, value) => sum + value, 0) / known.length : DEFAULT_LATENCY_MS;
  };
  const expected = (route) => (stat(route).inFlight + 1) * (stat(route).latency ?? typicalLatency()) * (1 + stat(route).strikes);

  function order(routes, owner) {
    if (!routes.length) return [];
    const time = now();
    const offset = cursor++;
    const ranked = routes.map((route, index) => ({ route, tie: (index - (offset % routes.length) + routes.length) % routes.length }));
    const ready = ranked.filter(({ route }) => availableIn(route, time) === 0)
      .sort((a, b) => expected(a.route) - expected(b.route) || a.tie - b.tie).map(({ route }) => route);
    const resting = ranked.filter(({ route }) => availableIn(route, time) > 0)
      .sort((a, b) => availableIn(a.route, time) - availableIn(b.route, time)).map(({ route }) => route);
    const pinnedId = owner && typeof owner === "object" ? affinity.get(owner) : undefined;
    const pinned = ready.find((route) => route.id === pinnedId);
    return pinned ? [pinned, ...ready.filter((route) => route !== pinned), ...resting] : [...ready, ...resting];
  }

  // Returns the function that ends the request.
  function begin(route) {
    const entry = stat(route);
    entry.inFlight++;
    let done = false;
    return () => { if (!done) { done = true; entry.inFlight--; } };
  }

  // The response started after `ms`; its headers may say the window is used up.
  function responded(route, ms, headers) {
    const entry = stat(route);
    entry.latency = entry.latency === null ? ms : entry.latency * 0.7 + ms * 0.3;
    const exhausted = exhaustedFor(headers, now());
    if (exhausted > 0) entry.until = Math.max(entry.until, now() + exhausted);
  }

  function succeeded(route, owner) {
    const entry = stat(route);
    entry.strikes = Math.max(0, entry.strikes - 1);
    if (owner && typeof owner === "object") affinity.set(owner, route.id);
  }

  // kind: "rateLimit", "server", "network" or "provider" (see COOLDOWN_MS).
  function failed(route, { retryAfterMs = null, headers = null, kind = "server" } = {}) {
    const entry = stat(route);
    entry.strikes = Math.min(entry.strikes + 1, 4);
    const hinted = Number.isFinite(retryAfterMs) && retryAfterMs > 0 ? retryAfterMs : exhaustedFor(headers, now()) || COOLDOWN_MS[kind] || COOLDOWN_MS.server;
    entry.until = Math.max(entry.until, now() + Math.min(hinted, MAX_COOLDOWN_MS));
  }

  // How long to wait for a provider to start answering before also asking
  // another: about three times its usual start time, within limits.
  function hedgeDelay(route) {
    return Math.min(MAX_HEDGE_MS, Math.max(MIN_HEDGE_MS, 3 * (stat(route).latency ?? typicalLatency())));
  }

  function snapshot() {
    return Object.fromEntries([...stats].map(([id, entry]) => [id, { ...entry, restingMs: Math.max(0, entry.until - now()) }]));
  }

  return { order, begin, responded, succeeded, failed, isAvailable, availableIn, hedgeDelay, snapshot };
}

export const providerBalancer = createBalancer();

// A broken providers.json never blocks a request.
function safeRead(read) {
  try { return read(); } catch { return null; }
}

// A chat's own provider as the request's endpoint, or null to use the
// process-wide default from the environment.
function selectedEndpoint(state, selection) {
  const provider = selection && state?.providers.find((entry) => entry.id === selection.providerId);
  if (!provider) return null;
  return { id: provider.id, name: provider.name, kind: provider.kind ?? "api", apiUrl: provider.apiUrl, apiKey: provider.apiKey,
    model: selection.model, toolMode: providerToolMode(provider) };
}

// The plan for one request:
//   endpoint: the chat's own provider (null: the process-wide default);
//   routes:   balanced or fallback providers (see balanceRoutes);
//   blocked:  the provider, when it is switched off by a usage limit and no
//             other provider serves the model (the request fails at once).
export function requestPlan(env = process.env, read = readProviders, selection = null) {
  const state = safeRead(read);
  if (!state) return { state: null, activeId: null, endpoint: null, model: env.MODEL, routes: [], blocked: null };
  const endpoint = selectedEndpoint(state, selection);
  const view = endpoint ? { ...state, active: endpoint.id } : state;
  const model = endpoint?.model ?? env.MODEL;
  const routes = balanceRoutes(view, endpoint
    ? { model, toolMode: endpoint.toolMode, kind: endpoint.kind }
    : { model, toolMode: normalizeToolMode(env.TOOL_MODE || "bridge"), kind: env.MODEL_RUNTIME || "api" });
  const active = view.providers.find((provider) => provider.id === view.active);
  return { state, activeId: view.active, endpoint, model, routes, blocked: isProviderDisabled(active) && !routes.length ? active : null };
}

export function currentRoutes(env = process.env, read = readProviders, selection = null) {
  return requestPlan(env, read, selection).routes;
}

// What the model picker shows for a chat: the providers its requests use
// and whether its own provider is switched off. No keys.
export function routingView(selection, { env = process.env, read = readProviders } = {}) {
  const plan = requestPlan(env, read, selection);
  const active = plan.state?.providers.find((provider) => provider.id === plan.activeId);
  return { providerId: plan.activeId, model: plan.model, activeDisabled: isProviderDisabled(active),
    providers: plan.routes.map(({ id, name, model }) => ({ id, name, model })) };
}

// A usage limit switches the provider off until resetAt: the time the
// provider gave (usageLimitResetAt) or the default for a limit that gives
// none (unstatedLimitEnd). Without a resetAt, the start of the next day.
export function recordUsageLimit(id, { now = new Date(), resetAt = null, disable = disableProvider } = {}) {
  if (!id) return null;
  const until = resetAt instanceof Date && resetAt > now ? resetAt : nextDayStart(now);
  try { disable(id, until, "Usage limit reached"); } catch { return null; }
  recordDiagnostic("provider_usage_limit", { ok: true });
  return until;
}

// resumeAt: when the model can be asked again (the provider is back), so a
// task can pause and continue then (src/agent/quota-pause.js).
function blockedError(provider, model) {
  return Object.assign(new Error(`${provider.name} reached its usage limit and is off until ${untilLabel(provider.disabledUntil)}. ` +
    `No other saved provider serves ${model || "this model"}. Choose another provider or model in the model picker, or re-enable ` +
    `${provider.name} in Settings, Model providers.`), { usageLimit: true, resumeAt: new Date(provider.disabledUntil) });
}

// executeLlmCall with the current routes attached. The agent uses this as its
// model client; an explicit options.routes (even empty) wins.
// options.selection: the chat's own { providerId, model }, if any.
export async function balancedLlmCall(messages, onText, signal, options = {}, { env = process.env, read = readProviders, record = recordUsageLimit } = {}) {
  const { selection = null, ...rest } = options;
  const plan = rest.routes
    ? { ...requestPlan(env, read, selection), routes: rest.routes, blocked: null }
    : requestPlan(env, read, selection);
  if (plan.blocked) throw blockedError(plan.blocked, plan.model);
  const limited = [];
  const onUsageLimit = (target, error) => {
    const id = target?.id ?? plan.activeId;
    const name = target?.name ?? plan.state?.providers.find((provider) => provider.id === id)?.name ?? "The provider";
    const stated = usageLimitResetAt(error);
    limited.push({ name, until: record(id, { resetAt: stated ?? unstatedLimitEnd(error) }) ?? stated });
  };
  const routed = plan.routes.length ? { routes: plan.routes, balancer: rest.balancer ?? providerBalancer } : {};
  const endpoint = plan.endpoint ? { endpoint: plan.endpoint, mode: rest.mode ?? plan.endpoint.toolMode } : {};
  try {
    return await executeLlmCall(messages, onText, signal, { ...rest, ...endpoint, ...routed, onUsageLimit });
  } catch (error) {
    const last = limited.at(-1);
    if (!error.usageLimit || !last) throw error;
    // Every provider asked is out: the model is usable again when the first
    // of them resets.
    const resets = limited.map((entry) => entry.until).filter((until) => until instanceof Date && Number.isFinite(until.getTime()));
    const resumeAt = resets.length ? new Date(Math.min(...resets.map((until) => until.getTime()))) : null;
    const others = limited.length > 1 ? ` (as did ${limited.length - 1} other provider${limited.length === 2 ? "" : "s"} for this model)` : "";
    throw Object.assign(new Error(`${last.name} reached its usage limit${others}${last.until ? `, so EDITH switched it off until ${untilLabel(last.until)}` : ""}. ` +
      "Choose another provider in the model picker, or re-enable it in Settings, Model providers, if the limit was raised."), { cause: error, usageLimit: true, resumeAt });
  }
}
