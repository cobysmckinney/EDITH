// Token accounting: per turn and per session in memory, and a daily ledger in
// ~/.edith/usage.json. Costs are estimates from the PRICE_* settings.
import { readFileSync, writeFileSync, renameSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { USAGE_PATH } from "./constants.js";

const LEDGER_DAYS = 400;
const EMPTY = { requests: 0, input: 0, cached: 0, output: 0, reasoning: 0, cost: 0, priced: true };

// Providers report the same numbers under different names.
export function normalizeUsage(usage) {
  if (!usage || typeof usage !== "object") return null;
  const number = (...values) => values.find((value) => Number.isFinite(value) && value >= 0) ?? 0;
  const input = number(usage.prompt_tokens, usage.input_tokens);
  const output = number(usage.completion_tokens, usage.output_tokens);
  if (!input && !output) return null;
  return {
    input,
    output,
    cached: number(usage.prompt_tokens_details?.cached_tokens, usage.cache_read_input_tokens, usage.input_tokens_details?.cached_tokens),
    reasoning: number(usage.completion_tokens_details?.reasoning_tokens, usage.output_tokens_details?.reasoning_tokens),
  };
}

export function estimateCost(usage, prices = {}) {
  if (!Number.isFinite(prices.input) || !Number.isFinite(prices.output)) return null;
  const cachedPrice = Number.isFinite(prices.cachedInput) ? prices.cachedInput : prices.input;
  const uncached = Math.max(0, usage.input - usage.cached);
  return (uncached * prices.input + usage.cached * cachedPrice + usage.output * prices.output) / 1_000_000;
}

function add(total, usage, cost) {
  return {
    requests: total.requests + 1,
    input: total.input + usage.input,
    cached: total.cached + usage.cached,
    output: total.output + usage.output,
    reasoning: total.reasoning + usage.reasoning,
    cost: total.cost + (cost ?? 0),
    priced: total.priced && cost !== null,
  };
}

export function formatTokens(count) {
  if (count < 1000) return String(count);
  if (count < 1_000_000) return `${(count / 1000).toFixed(count < 10_000 ? 1 : 0)}k`;
  return `${(count / 1_000_000).toFixed(1)}M`;
}

export function formatUsage(total) {
  if (!total?.requests) return "";
  const parts = [`${formatTokens(total.input + total.output)} tokens`];
  if (total.cached) parts.push(`${Math.round((total.cached / Math.max(1, total.input)) * 100)}% cached`);
  if (total.priced && total.cost > 0) parts.push(`$${total.cost < 0.01 ? total.cost.toFixed(4) : total.cost.toFixed(2)}`);
  return parts.join(" · ");
}

function readLedger(path) {
  try {
    const ledger = JSON.parse(readFileSync(path, "utf8"));
    return ledger && typeof ledger.days === "object" ? ledger : { days: {} };
  } catch { return { days: {} }; }
}

// Adds one reply to today's totals. Failures are ignored: accounting must
// never break a request.
export function recordLedger(usage, cost, { model = "", path = USAGE_PATH, date = new Date() } = {}) {
  try {
    const ledger = readLedger(path);
    const day = date.toISOString().slice(0, 10);
    const entry = ledger.days[day] ?? { ...EMPTY, models: {} };
    const updated = add(entry, usage, cost);
    const models = { ...entry.models };
    if (model) models[model] = (models[model] ?? 0) + usage.input + usage.output;
    ledger.days[day] = { ...updated, models };
    const days = Object.keys(ledger.days).sort();
    for (const old of days.slice(0, Math.max(0, days.length - LEDGER_DAYS))) delete ledger.days[old];
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const temporary = `${path}.${randomUUID()}.tmp`;
    writeFileSync(temporary, JSON.stringify(ledger), { mode: 0o600 });
    renameSync(temporary, path);
  } catch {}
}

export function ledgerTotals(days = 7, { path = USAGE_PATH, now = new Date() } = {}) {
  const ledger = readLedger(path);
  const cutoff = new Date(now.getTime() - (days - 1) * 86_400_000).toISOString().slice(0, 10);
  return Object.entries(ledger.days).filter(([day]) => day >= cutoff)
    .reduce((total, [, entry]) => ({
      requests: total.requests + (entry.requests ?? 0), input: total.input + (entry.input ?? 0),
      cached: total.cached + (entry.cached ?? 0), output: total.output + (entry.output ?? 0),
      reasoning: total.reasoning + (entry.reasoning ?? 0), cost: total.cost + (entry.cost ?? 0),
      priced: total.priced && entry.priced !== false,
    }), { ...EMPTY });
}

export function createUsageTracker({ ledger = true } = {}) {
  let session = { ...EMPTY };
  let turn = { ...EMPTY };
  // Characters of serialized request per prompt token, from recent replies.
  let charsPerToken = null;

  return {
    startTurn() { turn = { ...EMPTY }; },
    reset() { session = { ...EMPTY }; turn = { ...EMPTY }; },
    record(rawUsage, { prices, requestChars, model } = {}) {
      const usage = normalizeUsage(rawUsage);
      if (!usage) return null;
      const cost = estimateCost(usage, prices);
      session = add(session, usage, cost);
      turn = add(turn, usage, cost);
      if (requestChars && usage.input > 100) {
        const ratio = Math.min(8, Math.max(2, requestChars / usage.input));
        charsPerToken = charsPerToken ? charsPerToken * 0.7 + ratio * 0.3 : ratio;
      }
      if (ledger) recordLedger(usage, cost, { model });
      return usage;
    },
    // MAX_CONTEXT_CHARS equivalent of a token budget, leaving 10% headroom.
    contextChars(contextTokens) {
      return Math.floor(contextTokens * (charsPerToken ?? 4) * 0.9);
    },
    get charsPerToken() { return charsPerToken; },
    get turn() { return { ...turn }; },
    get session() { return { ...session }; },
  };
}
