// Token accounting: per turn and per session in memory, and a ledger in
// ~/.edith/usage.json with daily totals (400 days) and hourly totals (the
// last few days, for the rolling 24-hour view). Bucket keys are UTC. Costs
// are estimates from the PRICE_* settings.
import { existsSync } from "node:fs";
import { dirname } from "node:path";
import { USAGE_PATH } from "./constants.js";
import { defineStore } from "./core/store.js";
import { isRecord as isBucketMap } from "./is-record.js";

const LEDGER_DAYS = 400;
const LEDGER_HOURS = 96;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
// The periods the usage views offer: a rolling 24 hours in hourly buckets,
// and whole days (including today) in daily buckets.
export const USAGE_PERIODS = Object.freeze({
  "24h": { label: "Last 24 hours", unit: "hour", count: 24 },
  "7d": { label: "Last 7 days", unit: "day", count: 7 },
  "30d": { label: "Last 30 days", unit: "day", count: 30 },
  "90d": { label: "Last 90 days", unit: "day", count: 90 },
});
// estimated: the requests whose tokens Wingman estimated because the
// provider reports none (Envision). Releases up to 6.4 do not keep it in a
// bucket they add to, so a total may count fewer estimated requests.
const EMPTY = { requests: 0, input: 0, cached: 0, output: 0, reasoning: 0, cost: 0, priced: true, estimated: 0 };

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
    ...(usage.estimated === true ? { estimated: true } : {}),
    cached: number(usage.prompt_tokens_details?.cached_tokens, usage.cache_read_input_tokens, usage.input_tokens_details?.cached_tokens),
    reasoning: number(usage.completion_tokens_details?.reasoning_tokens, usage.output_tokens_details?.reasoning_tokens),
  };
}

// Input tokens written to a prompt cache, when the provider says. Anthropic
// names them cache_creation_input_tokens; OpenAI-style gateways that report
// them put them in prompt_tokens_details. Undefined when not reported.
export function cacheWriteTokens(usage) {
  return [usage?.prompt_tokens_details?.cache_write_tokens, usage?.prompt_tokens_details?.cache_creation_tokens,
    usage?.cache_creation_input_tokens].find((value) => Number.isFinite(value) && value >= 0);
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
    estimated: count(total.estimated) + (usage.estimated ? 1 : 0),
  };
}

export function formatTokens(count) {
  if (count < 1000) return String(count);
  if (count < 1_000_000) return `${(count / 1000).toFixed(count < 10_000 ? 1 : 0)}k`;
  return `${(count / 1_000_000).toFixed(1)}M`;
}

export function formatUsage(total) {
  if (!total?.requests) return "";
  // Estimated counts are marked: "~" when some are, "(estimated)" when all are.
  const estimated = count(total.estimated);
  const all = estimated >= total.requests;
  const parts = [`${estimated ? "~" : ""}${formatTokens(total.input + total.output)} tokens${all && estimated ? " (estimated)" : ""}`];
  if (total.cached) parts.push(`${Math.round((total.cached / Math.max(1, total.input)) * 100)}% cached`);
  if (total.priced && total.cost > 0) parts.push(`$${total.cost < 0.01 ? total.cost.toFixed(4) : total.cost.toFixed(2)}`);
  return parts.join(" · ");
}

const emptyLedger = () => ({ days: {}, hours: {} });

// The ledger on the store layer (src/core/store.js), as a record: a file that
// is there but holds no ledger (cut short, or edited by hand) is set aside as
// usage.json.unreadable-<time>, reported, and a new ledger starts. Any other
// read failure stops a write, so the file is never replaced by one holding
// only the newest replies. Top-level fields this release does not know are kept.
function parseLedger(text) {
  const ledger = JSON.parse(text);
  if (!ledger || !isBucketMap(ledger.days)) throw new Error("Not a usage ledger.");
  return { ...ledger, hours: isBucketMap(ledger.hours) ? ledger.hours : {} };
}

const ledgerStore = (path) => defineStore({ name: "usage", path, kind: "record", parse: parseLedger,
  format: (ledger) => JSON.stringify(ledger), empty: emptyLedger });

// For showing totals: an unreadable ledger shows as empty.
function readLedger(path) {
  try { return ledgerStore(path).read(); } catch { return emptyLedger(); }
}

const dayKey = (date) => date.toISOString().slice(0, 10);
const hourKey = (date) => date.toISOString().slice(0, 13);

// Adds one reply to a bucket, with its tokens per model.
function addToBucket(entry = { ...EMPTY, models: {} }, usage, cost, model) {
  const models = { ...entry.models };
  if (model) models[model] = (models[model] ?? 0) + usage.input + usage.output;
  return { ...add(entry, usage, cost), models };
}

function keepNewest(buckets, limit) {
  const keys = Object.keys(buckets).sort();
  for (const old of keys.slice(0, Math.max(0, keys.length - limit))) delete buckets[old];
}

// How long a write waits for another Wingman process to finish its own, which
// takes that process a few milliseconds.
const LEDGER_LOCK_WAIT_MS = 1_000;
// At exit nothing can try again later, so a write waits longer.
const LEDGER_EXIT_WAIT_MS = 5_000;

// Replies waiting to be added to a ledger file, by path. They are written
// together shortly after the first one (LEDGER_FLUSH_MS), before the ledger
// is read, and when the process exits, instead of reading and rewriting the
// file for every reply. Each write still starts from the file as it is then,
// so replies other Wingman processes recorded meanwhile are kept.
const LEDGER_FLUSH_MS = 2_000;
const pendingReplies = new Map();
let ledgerTimer = null;
let ledgerExitHooked = false;

// The ledger with the replies added.
function addReplies(stored, replies) {
  const ledger = { ...stored, days: { ...stored.days }, hours: { ...stored.hours } };
  for (const { usage, cost, model, date } of replies) {
    ledger.days[dayKey(date)] = addToBucket(ledger.days[dayKey(date)], usage, cost, model);
    ledger.hours[hourKey(date)] = addToBucket(ledger.hours[hourKey(date)], usage, cost, model);
  }
  keepNewest(ledger.days, LEDGER_DAYS);
  keepNewest(ledger.hours, LEDGER_HOURS);
  return ledger;
}

// Replies that could not be written yet go back to the front of the queue,
// for the next flush.
function requeue(path, replies) {
  pendingReplies.set(path, [...replies, ...(pendingReplies.get(path) ?? [])]);
  scheduleLedgerFlush();
}

// Adds replies to the ledger file. The desktop, the scheduler and a terminal
// session record usage at the same time, so the file is read and replaced
// under its lock (the store layer's update): no process writes over what
// another just added. When the lock stays taken the replies wait for the
// next flush rather than being dropped or written without the lock.
function writeLedger(path, replies, waitMs = LEDGER_LOCK_WAIT_MS) {
  try { ledgerStore(path).update((ledger) => addReplies(ledger, replies), { waitMs }); }
  catch (error) {
    if (error.code !== "ELOCKED") throw error;
    requeue(path, replies);
  }
}

// The same from the timer: waiting for another process's lock never holds
// up this process's event loop (the desktop's main process records usage).
async function writeLedgerAsync(path, replies) {
  try { await ledgerStore(path).updateAsync((ledger) => addReplies(ledger, replies), { waitMs: LEDGER_LOCK_WAIT_MS }); }
  catch (error) {
    if (error.code !== "ELOCKED") throw error;
    requeue(path, replies);
  }
}

// The waiting replies of one ledger file, or of all of them, taken off the queue.
function takePending(path) {
  const paths = path === undefined ? [...pendingReplies.keys()] : [path];
  const taken = [];
  for (const target of paths) {
    const replies = pendingReplies.get(target);
    if (!replies) continue;
    pendingReplies.delete(target);
    taken.push([target, replies]);
  }
  if (!pendingReplies.size) { clearTimeout(ledgerTimer); ledgerTimer = null; }
  return taken;
}

// Writes the waiting replies of one ledger file, or of all of them. Failures
// are ignored: accounting must never break a request. waitMs: how long to
// wait for another process's lock (longer when the process is exiting, as
// nothing can retry later).
export function flushLedger(path, { waitMs = LEDGER_LOCK_WAIT_MS } = {}) {
  for (const [target, replies] of takePending(path)) {
    try { writeLedger(target, replies, waitMs); } catch {}
  }
}

async function flushLedgerAsync() {
  for (const [target, replies] of takePending()) {
    try { await writeLedgerAsync(target, replies); } catch {}
  }
}

function scheduleLedgerFlush() {
  if (!ledgerExitHooked) {
    ledgerExitHooked = true;
    // A folder removed meanwhile (a test's fixture home) is not created again.
    process.once("exit", () => {
      for (const target of [...pendingReplies.keys()]) if (existsSync(dirname(target))) flushLedger(target, { waitMs: LEDGER_EXIT_WAIT_MS });
    });
  }
  if (ledgerTimer) return;
  ledgerTimer = setTimeout(() => { ledgerTimer = null; flushLedgerAsync(); }, LEDGER_FLUSH_MS);
  ledgerTimer.unref?.();
}

// Adds one reply to this day's and this hour's totals.
export function recordLedger(usage, cost, { model = "", path = USAGE_PATH, date = new Date() } = {}) {
  const replies = pendingReplies.get(path) ?? [];
  replies.push({ usage, cost, model, date });
  pendingReplies.set(path, replies);
  scheduleLedgerFlush();
}

// The ledger file with every reply recorded so far in it.
export function readUsageLedger(path = USAGE_PATH) {
  flushLedger(path);
  return readLedger(path);
}

const count = (value) => (Number.isFinite(value) && value >= 0 ? value : 0);

function sumBuckets(entries) {
  return entries.reduce((total, entry) => ({
    requests: total.requests + count(entry.requests), input: total.input + count(entry.input),
    cached: total.cached + count(entry.cached), output: total.output + count(entry.output),
    reasoning: total.reasoning + count(entry.reasoning), cost: total.cost + count(entry.cost),
    priced: total.priced && entry.priced !== false, estimated: total.estimated + count(entry.estimated),
  }), { ...EMPTY });
}

// The bucket keys of a period, oldest first, ending with the current one.
function periodKeys(period, now) {
  const step = period.unit === "hour" ? HOUR_MS : DAY_MS;
  const key = period.unit === "hour" ? hourKey : dayKey;
  return Array.from({ length: period.count }, (_, index) => key(new Date(now.getTime() - (period.count - 1 - index) * step)));
}

// Totals, a per-bucket series and a per-model breakdown for one period
// ("24h", "7d", "30d" or "90d"). Hourly data starts when this version first
// recorded usage, so the 24-hour view may be shorter than the daily ones.
// ledger: one already read (readUsageLedger), for several reports in a row.
export function usageReport(periodId = "7d", { path = USAGE_PATH, now = new Date(), ledger = readUsageLedger(path) } = {}) {
  const period = USAGE_PERIODS[periodId];
  if (!period) throw new Error("Choose 24h, 7d, 30d or 90d.");
  const buckets = period.unit === "hour" ? ledger.hours : ledger.days;
  const keys = periodKeys(period, now);
  const entries = keys.map((key) => (isBucketMap(buckets[key]) ? buckets[key] : { ...EMPTY }));
  const models = new Map();
  for (const entry of entries) {
    for (const [model, tokens] of Object.entries(isBucketMap(entry.models) ? entry.models : {})) {
      models.set(model, (models.get(model) ?? 0) + count(tokens));
    }
  }
  return {
    period: periodId, label: period.label, unit: period.unit,
    totals: sumBuckets(entries),
    series: keys.map((key, index) => ({
      start: period.unit === "hour" ? `${key}:00:00.000Z` : `${key}T00:00:00.000Z`,
      input: count(entries[index].input), output: count(entries[index].output),
      cached: count(entries[index].cached), reasoning: count(entries[index].reasoning), requests: count(entries[index].requests),
    })),
    models: [...models].map(([model, tokens]) => ({ model, tokens })).sort((a, b) => b.tokens - a.tokens).slice(0, 20),
  };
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
      // Estimated tokens come from the characters themselves: never a measure of them.
      if (requestChars && usage.input > 100 && !usage.estimated) {
        const ratio = Math.min(8, Math.max(2, requestChars / usage.input));
        charsPerToken = charsPerToken ? charsPerToken * 0.7 + ratio * 0.3 : ratio;
      }
      if (ledger) recordLedger(usage, cost, { model });
      return usage;
    },
    get charsPerToken() { return charsPerToken; },
    get turn() { return { ...turn }; },
    get session() { return { ...session }; },
  };
}
