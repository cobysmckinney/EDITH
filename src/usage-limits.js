// Telling a provider's usage limit (quota, credits, a daily cap) apart from a
// short rate limit. A usage limit will not clear by retrying in a few
// seconds, so the provider is switched off until the next day instead.

// Provider wording for exhausted quota or credit, or a daily cap.
const LIMIT_TEXT = /insufficient[_ ]quota|exceeded your (?:current )?quota|quota (?:has been )?exceeded|usage[_ ]?limit|limit (?:has been )?reached|out of credits|insufficient (?:credits?|balance|funds)|credit balance|billing|per[-_ ]?day|daily (?:request |token )?(?:limit|quota|cap)/i;
// A per-minute limit says so and clears quickly; it is retried instead.
const SHORT_LIMIT = /per[-_ ]?minute|per[-_ ]?second|requests per min|tokens per min|\b[RT]PM\b/i;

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
  return LIMIT_TEXT.test(text) && !(SHORT_LIMIT.test(text) && !/per[-_ ]?day|daily/i.test(text));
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
