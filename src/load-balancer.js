// Load balancing one model across the saved API providers that serve it.
// The routes come from providers.json (see balanceRoutes); this module only
// decides the order to try them in. State is in memory and process-wide:
//   - round robin: each new request starts on the next provider;
//   - affinity: later model rounds of the same request (its tool loop) stay
//     on the provider that answered, which keeps prompt caches warm and lets
//     reasoning metadata go back to the provider that produced it;
//   - cooldown: a provider that failed is tried last until its cooldown ends.
// The single retry loop in api.js walks this order; there is no second budget.
import { executeLlmCall } from "./api.js";
import { readProviders, balanceRoutes, disableProvider, isProviderDisabled } from "./providers.js";
import { normalizeToolMode } from "./config.js";
import { nextDayStart, untilLabel } from "./usage-limits.js";
import { recordDiagnostic } from "./diagnostics.js";

export const DEFAULT_COOLDOWN_MS = 60_000;
export const MAX_COOLDOWN_MS = 10 * 60_000;

export function createBalancer({ now = Date.now } = {}) {
  let cursor = 0;
  const cooldowns = new Map();
  const affinity = new WeakMap();
  const healthy = (route, time) => (cooldowns.get(route.id) ?? 0) <= time;

  // Routes in the order to try: the request's own provider (or the next in
  // the rotation) first, providers cooling down last.
  function order(routes, owner) {
    if (!routes.length) return [];
    const time = now();
    const pinned = owner && typeof owner === "object" ? affinity.get(owner) : undefined;
    const pinnedIndex = routes.findIndex((route) => route.id === pinned);
    const start = pinnedIndex >= 0 && healthy(routes[pinnedIndex], time) ? pinnedIndex : cursor++ % routes.length;
    const rotated = [...routes.slice(start), ...routes.slice(0, start)];
    return [...rotated.filter((route) => healthy(route, time)), ...rotated.filter((route) => !healthy(route, time))];
  }

  function succeeded(route, owner) {
    cooldowns.delete(route.id);
    if (owner && typeof owner === "object") affinity.set(owner, route.id);
  }

  function failed(route, retryAfterMs = null) {
    const wait = Number.isFinite(retryAfterMs) && retryAfterMs > 0 ? retryAfterMs : DEFAULT_COOLDOWN_MS;
    cooldowns.set(route.id, now() + Math.min(wait, MAX_COOLDOWN_MS));
  }

  return { order, succeeded, failed };
}

export const providerBalancer = createBalancer();

// A broken providers.json never blocks a request.
function safeRead(read) {
  try { return read(); } catch { return null; }
}

// The routes for one request (see balanceRoutes) and, when the active
// provider is switched off with no other provider for the model, that
// provider, so the request fails at once with a clear reason.
export function requestPlan(env = process.env, read = readProviders) {
  const state = safeRead(read);
  if (!state) return { state: null, routes: [], blocked: null };
  const routes = balanceRoutes(state, { model: env.MODEL, toolMode: normalizeToolMode(env.TOOL_MODE || "bridge"), kind: env.MODEL_RUNTIME || "api" });
  const active = state.providers.find((provider) => provider.id === state.active);
  return { state, routes, blocked: isProviderDisabled(active) && !routes.length ? active : null };
}

export function currentRoutes(env = process.env, read = readProviders) {
  return requestPlan(env, read).routes;
}

// A usage limit switches the provider off until the next day.
export function recordUsageLimit(id, { now = new Date(), disable = disableProvider } = {}) {
  if (!id) return null;
  const until = nextDayStart(now);
  try { disable(id, until, "Usage limit reached"); } catch { return null; }
  recordDiagnostic("provider_usage_limit", { ok: true });
  return until;
}

function blockedError(provider, model) {
  return Object.assign(new Error(`${provider.name} reached its usage limit and is off until ${untilLabel(provider.disabledUntil)}. ` +
    `No other saved provider serves ${model || "this model"}. Choose another provider or model in the model picker, or re-enable ` +
    `${provider.name} in Settings, Model providers.`), { usageLimit: true });
}

// executeLlmCall with the current routes attached. The agent uses this as its
// model client; an explicit options.routes (even empty) wins.
export async function balancedLlmCall(messages, onText, signal, options = {}, { env = process.env, read = readProviders, record = recordUsageLimit } = {}) {
  const plan = options.routes ? { state: safeRead(read), routes: options.routes, blocked: null } : requestPlan(env, read);
  if (plan.blocked) throw blockedError(plan.blocked, env.MODEL);
  const limited = [];
  const onUsageLimit = (target) => {
    const id = target?.id ?? plan.state?.active;
    const name = target?.name ?? plan.state?.providers.find((provider) => provider.id === id)?.name ?? "The provider";
    limited.push({ name, until: record(id) });
  };
  const routed = plan.routes.length ? { routes: plan.routes, balancer: options.balancer ?? providerBalancer } : {};
  try {
    return await executeLlmCall(messages, onText, signal, { ...options, ...routed, onUsageLimit });
  } catch (error) {
    const last = limited.at(-1);
    if (!error.usageLimit || !last) throw error;
    throw Object.assign(new Error(`${last.name} reached its usage limit${last.until ? `, so EDITH switched it off until ${untilLabel(last.until)}` : ""}. ` +
      "Choose another provider in the model picker, or re-enable it in Settings, Model providers, if the limit was raised."), { cause: error, usageLimit: true });
  }
}
