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
import { readProviders, balanceRoutes, disableProvider, isProviderDisabled, providerToolMode, providerTransport, endpointProvider } from "./providers.js";
import { normalizeToolMode } from "./config.js";
import { nextDayStart, unstatedLimitEnd, untilLabel, usageLimitResetAt } from "./usage-limits.js";
import { recordDiagnostic } from "./diagnostics.js";
import { modelProfile } from "./model-profiles.js";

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
//   until:    resting after a failure or an exhausted rate-limit window;
//   cause:    why it rests ("rateLimit", "server", "network", "provider").
// order() puts the provider expected to answer soonest first: the fewest
// requests in flight times its usual start time. A request's later model
// rounds stay on the provider that answered while it stays available.
export function createBalancer({ now = Date.now } = {}) {
  let cursor = 0;
  const stats = new Map();
  // The endpoint and key each provider was last asked with. Kept apart from
  // stats so that snapshot() can never show a key.
  const configs = new Map();
  const affinity = new WeakMap();
  const clearRest = (entry) => Object.assign(entry, { until: 0, strikes: 0, cause: null });
  const stat = (route) => {
    if (!stats.has(route.id)) stats.set(route.id, { inFlight: 0, latency: null, until: 0, strikes: 0, cause: null });
    const entry = stats.get(route.id);
    // A provider saved with another endpoint or key starts without the rest
    // and strikes its old settings earned.
    const config = `${route.apiUrl ?? ""}\n${route.apiKey ?? ""}`;
    if (configs.has(route.id) && configs.get(route.id) !== config) clearRest(entry);
    configs.set(route.id, config);
    return entry;
  };
  const rest = (entry, ms, cause) => {
    const until = now() + Math.min(ms, MAX_COOLDOWN_MS);
    if (until > entry.until) Object.assign(entry, { until, cause });
  };
  const availableIn = (route, time = now()) => Math.max(0, stat(route).until - time);
  const isAvailable = (route) => availableIn(route) === 0;
  const restCause = (route) => (availableIn(route) > 0 ? stat(route).cause : null);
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
    if (exhausted > 0) rest(entry, exhausted, "rateLimit");
  }

  // A complete reply. A provider resting because of its key or model has
  // evidently been fixed, so that rest ends.
  function succeeded(route, owner) {
    const entry = stat(route);
    if (entry.cause === "provider") clearRest(entry);
    entry.strikes = Math.max(0, entry.strikes - 1);
    if (owner && typeof owner === "object") affinity.set(owner, route.id);
  }

  // kind: "rateLimit", "server", "network" or "provider" (see COOLDOWN_MS).
  // Only for failures that say something about the provider: a request it
  // rejects as malformed (400, 422) is not reported here.
  function failed(route, { retryAfterMs = null, headers = null, kind = "server" } = {}) {
    const entry = stat(route);
    entry.strikes = Math.min(entry.strikes + 1, 4);
    const hinted = Number.isFinite(retryAfterMs) && retryAfterMs > 0 ? retryAfterMs : exhaustedFor(headers, now()) || COOLDOWN_MS[kind] || COOLDOWN_MS.server;
    rest(entry, hinted, COOLDOWN_MS[kind] ? kind : "server");
  }

  // Ends a provider's rest: it was switched back on.
  function clear(id) {
    const entry = stats.get(id);
    if (entry) clearRest(entry);
  }

  // How long to wait for a provider to start answering before also asking
  // another: about three times its usual start time, within limits.
  function hedgeDelay(route) {
    return Math.min(MAX_HEDGE_MS, Math.max(MIN_HEDGE_MS, 3 * (stat(route).latency ?? typicalLatency())));
  }

  function snapshot() {
    return Object.fromEntries([...stats].map(([id, entry]) => [id, { ...entry, restingMs: Math.max(0, entry.until - now()) }]));
  }

  return { order, begin, responded, succeeded, failed, clear, isAvailable, availableIn, restCause, hedgeDelay, snapshot };
}

export const providerBalancer = createBalancer();

// A broken providers.json never blocks a request that uses the default
// endpoint; its error is kept for a chat that chose its own provider.
function safeRead(read) {
  try { return { state: read(), error: null }; } catch (error) { return { state: null, error }; }
}

// The saved provider the process-wide default endpoint belongs to: the one
// at API_URL for the API runtime, else the active provider when it is of
// the runtime's kind. null when no saved provider is that endpoint (an
// API_URL set in the environment, or a session started before a switch).
function defaultProvider(state, env) {
  const kind = env.MODEL_RUNTIME || "api";
  if (kind === "api") return endpointProvider(state, { apiUrl: env.API_URL });
  const active = state?.providers.find((provider) => provider.id === state.active);
  return active && (active.kind ?? "api") === kind ? active : null;
}

// A chat's own provider as the request's endpoint, or null to use the
// process-wide default from the environment.
function selectedEndpoint(state, selection) {
  const provider = selection && state?.providers.find((entry) => entry.id === selection.providerId);
  if (!provider) return null;
  return { ...providerTransport(provider), id: provider.id, name: provider.name, kind: provider.kind ?? "api", apiUrl: provider.apiUrl, apiKey: provider.apiKey,
    model: selection.model, toolMode: providerToolMode(provider) };
}

// The plan for one request:
//   endpoint: the chat's own provider (null: the process-wide default);
//   routes:   balanced or fallback providers (see balanceRoutes);
//   blocked:  the provider, when it is switched off by a usage limit and no
//             other provider serves the model (the request fails at once);
//   provider: the saved provider the request's endpoint is (null: none is);
//   readError: why providers.json could not be read, if it could not;
//   selectionMissing: the chat chose a provider that is no longer saved
//             (deleted while it worked); the plan shows the default.
export function requestPlan(env = process.env, read = readProviders, selection = null) {
  const { state, error: readError } = safeRead(read);
  if (!state) return { state: null, activeId: null, endpoint: null, model: env.MODEL, routes: [], blocked: null, provider: null, readError, selectionMissing: false };
  const endpoint = selectedEndpoint(state, selection);
  const view = endpoint ? { ...state, active: endpoint.id } : state;
  const model = endpoint?.model ?? env.MODEL;
  const active = view.providers.find((provider) => provider.id === view.active);
  const dialect = endpoint ? endpoint.dialect : env.API_DIALECT;
  const routes = (active?.dialect ?? "openai") !== (dialect ?? "openai") ? [] : balanceRoutes(view, endpoint
    ? { model, toolMode: endpoint.toolMode, kind: endpoint.kind }
    : { model, toolMode: normalizeToolMode(env.TOOL_MODE || "bridge"), kind: env.MODEL_RUNTIME || "api" });
  // Without routes the request goes to its own endpoint: the chat's provider or the default one.
  const target = endpoint ? view.providers.find((provider) => provider.id === endpoint.id) : defaultProvider(state, env);
  return { state, activeId: view.active, endpoint, model, routes, blocked: isProviderDisabled(target) && !routes.length ? target : null,
    provider: target ?? null, readError: null, selectionMissing: Boolean(selection && !endpoint) };
}

// The model profile (src/model-profiles.js) of a request with this plan:
// its endpoint's, with the profile chosen for that provider in Settings,
// Models. Balanced routes are API providers in the same tool mode; the
// request is built once for the chat's own endpoint, so its profile decides.
// When the endpoint's provider is switched off and the request goes to
// other providers in its place (a Claude Code or Codex sign-in off for its
// usage limit, served by an API provider), the first of them decides: a
// runtime's layout is not an API's (#991).
//   toolMode: the chat's tool mode (by default the endpoint's);
//   promptCaching: PROMPT_CACHING;
//   refusesInstructions: whether this endpoint refused a system or
//   developer message in this process (#791); the provider's own flag from
//   the connection check counts too.
export function planProfile(plan, env = process.env, { toolMode, promptCaching = false, refusesInstructions = false } = {}) {
  const standIn = standInRoute(plan);
  if (standIn) return routeProfile(plan, standIn, env, { toolMode, promptCaching, refusesInstructions });
  const kind = plan?.endpoint?.kind ?? (env.MODEL_RUNTIME || "api");
  const own = (plan?.provider?.kind ?? "api") === kind;
  const endpoint = { kind, dialect: plan?.endpoint ? plan.endpoint.dialect : env.API_DIALECT, apiUrl: plan?.endpoint?.apiUrl ?? env.API_URL ?? "", model: plan?.model ?? env.MODEL ?? "",
    profile: own ? plan?.provider?.profile ?? null : null,
    instructionRole: refusesInstructions || (own && plan?.provider?.instructionRole === "user") ? "user" : null };
  return modelProfile(endpoint, { toolMode: toolMode ?? plan?.endpoint?.toolMode ?? normalizeToolMode(env.TOOL_MODE || "bridge"), promptCaching });
}

// The route a request goes to in place of its own provider, which is
// switched off (not among the routes): the first route, or null.
function standInRoute(plan) {
  const routes = Array.isArray(plan?.routes) ? plan.routes : [];
  if (!routes.length || !plan.provider || routes.some((route) => route.id === plan.provider.id)) return null;
  return routes[0];
}

// planProfile for a route: an API provider, with its own chosen profile and
// instruction role.
function routeProfile(plan, route, env, { toolMode, promptCaching, refusesInstructions }) {
  const provider = plan.state?.providers?.find((entry) => entry.id === route.id) ?? null;
  const endpoint = { kind: "api", dialect: route.dialect, apiUrl: route.apiUrl ?? "", model: route.model ?? plan.model ?? env.MODEL ?? "",
    profile: provider?.profile ?? null,
    instructionRole: refusesInstructions || provider?.instructionRole === "user" ? "user" : null };
  return modelProfile(endpoint, { toolMode: toolMode ?? plan?.endpoint?.toolMode ?? normalizeToolMode(env.TOOL_MODE || "bridge"), promptCaching });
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
    `${provider.name} in Settings, AI model.`), { usageLimit: true, resumeAt: new Date(provider.disabledUntil) });
}

function unreadableProvidersError(cause) {
  const reason = cause?.message ? `${cause.message} ` : "The saved providers could not be read. ";
  return new Error(`${reason}This chat uses its own provider, so the request was not sent to the default one.`, { cause });
}

function missingProviderError() {
  return new Error("The provider this chat uses is no longer saved (it was deleted in Settings, AI model), so the request was not " +
    "sent to the default one. Choose a provider and model for this chat in the model picker.");
}

// The saved provider whose usage limit an endpoint reported: a route or a
// chat's provider by id, the default endpoint by its address (or runtime).
function limitedProvider(state, target, env) {
  if (target?.id) return state?.providers.find((provider) => provider.id === target.id) ?? target;
  return target ? endpointProvider(state, target) : defaultProvider(state, env);
}

// Providers this process switched off after a usage limit (see balancedLlmCall).
const switchedOff = new Set();

// executeLlmCall with the current routes attached. The agent uses this as its
// model client; an explicit options.routes (even empty) wins.
// options.selection: the chat's own { providerId, model }, if any.
export async function balancedLlmCall(messages, onText, signal, options = {}, { env = process.env, read = readProviders, record = recordUsageLimit } = {}) {
  const { selection = null, ...rest } = options;
  const plan = rest.routes
    ? { ...requestPlan(env, read, selection), routes: rest.routes, blocked: null }
    : requestPlan(env, read, selection);
  // A chat that chose its own provider is never sent to the default one
  // (perhaps a cloud service instead of a local model) because the saved
  // providers could not be read or its provider was deleted while it worked.
  if (selection && plan.readError) throw unreadableProvidersError(plan.readError);
  if (plan.selectionMissing) throw missingProviderError();
  if (plan.blocked) throw blockedError(plan.blocked, plan.model);
  const balancer = rest.balancer ?? providerBalancer;
  // A provider this process switched off is among the routes again: its limit
  // ended or the user re-enabled it, so its rest in the balancer ends too.
  for (const route of plan.routes) if (switchedOff.delete(route.id)) balancer.clear?.(route.id);
  const limited = [];
  const onUsageLimit = (target, error) => {
    // The saved provider at the endpoint that answered; none is switched off
    // when no saved provider is at that address.
    const owner = limitedProvider(plan.state, target, env);
    const id = owner?.id ?? null;
    const name = owner?.name ?? target?.name ?? "The provider";
    const stated = usageLimitResetAt(error);
    const saved = id ? record(id, { resetAt: stated ?? unstatedLimitEnd(error) }) : null;
    if (saved && id) switchedOff.add(id);
    limited.push({ name, until: saved ?? stated });
  };
  const routed = plan.routes.length ? { routes: plan.routes, balancer } : {};
  const selected = plan.endpoint ?? (env.API_DIALECT === "envision" ? {
    kind: "api", dialect: env.API_DIALECT, apiUrl: env.API_URL, apiKey: env.API_KEY, model: env.MODEL,
    timeoutSeconds: plan.provider?.timeoutSeconds, toolMode: "bridge",
  } : null);
  const endpoint = selected ? { endpoint: selected, mode: rest.mode ?? selected.toolMode } : {};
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
    throw Object.assign(new Error(`${last.name} reached its usage limit${others}${last.until ? `, so Wingman switched it off until ${untilLabel(last.until)}` : ""}. ` +
      "Choose another provider in the model picker, or re-enable it in Settings, AI model, if the limit was raised."), { cause: error, usageLimit: true, resumeAt });
  }
}
