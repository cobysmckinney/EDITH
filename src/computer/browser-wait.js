// browser_wait_for: the pinned Cua SDK has no wait primitive for a page, so
// EDITH polls its read-only get_browser_state on the exact target and tab
// until one condition is observed or a bounded timeout passes. Nothing is
// dispatched to the page. A timeout is reported as "not observed", never as
// proof that the text is absent or that the page is still loading.
// The deadline is checked between samples and a sample is never cut short,
// so a wait can overrun timeout_ms by one sample (seconds on a real page,
// measured live); the 120 s Cua action deadline still bounds the whole call.

export const WAIT_POLL_MS = 400;
export const DEFAULT_WAIT_MS = 5_000;

const lower = (value) => (typeof value === "string" ? value.toLowerCase() : "");

// Case-insensitive substring match over the semantic snapshot's outline and
// the names and values of its action and content refs.
export function snapshotHasText(data, text) {
  const needle = lower(text);
  if (lower(data?.outline).includes(needle)) return true;
  const refs = [...(Array.isArray(data?.refs) ? data.refs : []), ...(Array.isArray(data?.content_refs) ? data.content_refs : [])];
  return refs.some((ref) => lower(ref?.name).includes(needle) || lower(ref?.value).includes(needle));
}

export function snapshotUrl(data) {
  return typeof data?.page?.url === "string" ? data.page.url : typeof data?.url === "string" ? data.url : undefined;
}

// What must stay equal between two samples for the page to count as settled.
function settleFingerprint(data) {
  return JSON.stringify([snapshotUrl(data), data?.outline ?? null, data?.snapshot?.total_nodes ?? null]);
}

function conditionOf(args) {
  if (args.text !== undefined) return "text";
  if (args.url_contains !== undefined) return "url_contains";
  return "settled";
}

function sampleArguments(args) {
  const request = { target_id: args.target_id, tab_id: args.tab_id, snapshot_format: "semantic_v2" };
  if (args.text !== undefined) request.query = args.text;
  return request;
}

function abortableSleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) { resolve(); return; }
    const onAbort = () => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

// sample(request) returns { data } for a usable snapshot or { failure } with a
// finished error result; the caller owns the driver, session and queue.
export async function waitForBrowserCondition({ args, sample, signal, now = Date.now, sleep = abortableSleep }) {
  const condition = conditionOf(args);
  const started = now();
  const deadline = started + (args.timeout_ms ?? DEFAULT_WAIT_MS);
  const base = { source: "cua", operation: "browser_wait_for", target_id: args.target_id, tab_id: args.tab_id, condition,
    note: "Each check took a new page snapshot, so refs from earlier snapshots are stale. Call get_browser_state before acting." };
  if (condition === "settled") base.note += ` Settled means two snapshots ${WAIT_POLL_MS} ms apart matched; it is not a network-idle signal.`;
  let previous;
  for (let samples = 1; ; samples += 1) {
    const { data, failure } = await sample(sampleArguments(args));
    if (failure) return failure;
    const elapsed = now() - started;
    const url = snapshotUrl(data);
    const fingerprint = settleFingerprint(data);
    const satisfied = condition === "text" ? snapshotHasText(data, args.text)
      : condition === "url_contains" ? typeof url === "string" && url.includes(args.url_contains)
        : previous === fingerprint && data?.snapshot?.complete !== false;
    if (satisfied) return { ok: true, ...base, satisfied: true, samples, elapsed_ms: elapsed, ...(url ? { url } : {}) };
    if (signal?.aborted) return { error: "browser_wait_for cancelled.", ...base, diagnostic: "incomplete_observation", complete: false };
    if (now() + WAIT_POLL_MS > deadline) {
      return { ok: true, ...base, satisfied: false, timed_out: true, samples, elapsed_ms: elapsed, ...(url ? { url } : {}),
        diagnostic: "incomplete_observation",
        result_notice: "The condition was not observed before the timeout. This does not prove it is false; observe the page before deciding." };
    }
    previous = fingerprint;
    await sleep(WAIT_POLL_MS, signal);
  }
}
