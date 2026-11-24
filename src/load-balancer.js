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
import { readProviders, balanceRoutes } from "./providers.js";
import { normalizeToolMode } from "./config.js";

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

// The routes for the current model, or none when balancing is off or only
// one provider serves it. A broken providers.json never blocks a request.
export function currentRoutes(env = process.env, readState = readProviders) {
  try {
    return balanceRoutes(readState(), { model: env.MODEL, toolMode: normalizeToolMode(env.TOOL_MODE || "bridge"), kind: env.MODEL_RUNTIME || "api" });
  } catch {
    return [];
  }
}

// executeLlmCall with the current routes attached. The agent uses this as its
// model client; an explicit options.routes (even empty) wins.
export function balancedLlmCall(messages, onText, signal, options = {}) {
  const routes = options.routes ?? currentRoutes();
  return executeLlmCall(messages, onText, signal, routes.length ? { ...options, routes, balancer: options.balancer ?? providerBalancer } : options);
}
