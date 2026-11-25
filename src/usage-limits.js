// Telling a provider's usage limit (quota, credits, a daily cap) apart from a
// short rate limit. A usage limit will not clear by retrying in a few
// seconds, so the provider is switched off until it resets: the time the
// provider gives ("Quota resets in 1h 38m", a reset header), or else the
// start of the next day.

// Provider wording for exhausted quota or credit, or a daily cap.
const LIMIT_TEXT = new RegExp([
  /insufficient[_ ]quota|exceeded your (?:current )?quota|quota (?:has been )?exceeded|usage[_ ]?limit|limit (?:has been )?reached/.source,
  /out of credits|insufficient (?:credits?|balance|funds)|credit balance|billing|per[-_ ]?day/.source,
  // "Daily credit limit exceeded", "daily token quota", "daily request cap"
  /daily(?: [a-z]+){0,2} (?:limit|quota|cap|allowance)/.source,
  // "credit limit exceeded", "5000000/5000000 credits used", "credits exhausted"
  /credit (?:limit|quota)|credits? (?:used|exhausted|depleted|spent)|\bquota resets?\b|(?:token|credit) (?:budget|allowance) (?:exceeded|exhausted)/.source,
].join("|"), "i");
// A per-minute limit says so and clears quickly; it is retried instead.
const SHORT_LIMIT = /per[-_ ]?minute|per[-_ ]?second|requests per min|tokens per min|\b[RT]PM\b/i;
const LONG_LIMIT = /per[-_ ]?day|daily|credit|quota resets?/i;

function errorText(error) {
  const parts = [error.message, error.code, error.type, error.cause?.message, error.cause?.code, error.cause?.type];
  for (const body of [error.error, error.cause?.error]) {
    if (body) { try { parts.push(JSON.stringify(body)); } catch { /* not serializable */ } }
  }
  return parts.filter(Boolean).join(" ");
}

export function isUsageLimitError(error) {
  if (!error || typeof error !== "object") return false;
  if (error.usageLimit === true) return true;
  const status = error.status ?? error.cause?.status;
  // 402 Payment Required: out of credit (OpenRouter and others).
  if (status === 402) return true;
  const text = errorText(error);
  if (status !== 429 && status !== 403 && status !== undefined) return false;
  if (status === undefined && !/usage[_ ]?limit|limit (?:has been )?reached|insufficient[_ ]quota/i.test(text)) return false;
  return LIMIT_TEXT.test(text) && !(SHORT_LIMIT.test(text) && !LONG_LIMIT.test(text));
}

const UNIT_MS = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1_000 };
const MIN_RESET_MS = 60_000;
const MAX_RESET_MS = 7 * 86_400_000;

// "1h 38m", "1h38m", "2 hours and 5 minutes", "90 seconds", "1d 2h" ->
// milliseconds. A unit ends where its letters do, so "12m3.5s" is two parts.
function durationMs(text) {
  let total = 0;
  let matched = false;
  for (const [, amount, unit] of text.matchAll(/(\d+(?:\.\d+)?)\s*(d(?:ays?)?|h(?:ours?|rs?)?|m(?:in(?:ute)?s?)?|s(?:ec(?:ond)?s?)?)(?![a-z])/gi)) {
    matched = true;
    total += Number(amount) * UNIT_MS[unit[0].toLowerCase()];
  }
  return matched ? total : null;
}

// When the provider says its limit resets: from the error text ("Quota
// resets in 1h 38m", "try again in 2 hours", "resets at 2026-11-24T15:00Z")
// or a retry-after header. Null when it does not say. Bounded to between a
// minute and a week from now.
export function usageLimitResetAt(error, now = new Date()) {
  if (!error || typeof error !== "object") return null;
  const text = errorText(error);
  let ms = null;
  const relative = /(?:resets?|reset|available again|try again|retry)\s+(?:in|after)\s+((?:\d+(?:\.\d+)?\s*[a-z]+[\s,]*(?:and\s+)?){1,4})/i.exec(text);
  if (relative) ms = durationMs(relative[1]);
  if (ms === null) {
    const absolute = /resets?\s+(?:at|on)\s+(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)/i.exec(text);
    const at = absolute ? Date.parse(absolute[1]) : NaN;
    if (Number.isFinite(at)) ms = at - now.getTime();
  }
  if (ms === null) {
    const header = error.headers?.get?.("retry-after") ?? error.cause?.headers?.get?.("retry-after");
    const seconds = Number(header);
    if (header != null && Number.isFinite(seconds)) ms = seconds * 1000;
    else if (header) { const at = Date.parse(header); if (Number.isFinite(at)) ms = at - now.getTime(); }
  }
  if (ms === null || !Number.isFinite(ms)) return null;
  return new Date(now.getTime() + Math.min(MAX_RESET_MS, Math.max(MIN_RESET_MS, ms)));
}

// Start of the next day on this computer's clock.
export function nextDayStart(now = new Date()) {
  const next = new Date(now);
  next.setHours(24, 0, 0, 0);
  return next;
}

export function untilLabel(iso, now = new Date()) {
  const date = new Date(iso);
  const sameDay = date.toDateString() === now.toDateString();
  const time = date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  return sameDay ? time : `${date.toLocaleDateString(undefined, { weekday: "short" })} ${time}`;
}
