// OAuth 2.0 for a public client against the Microsoft identity platform:
// authorization code with PKCE through the system browser and a loopback
// redirect, the device code flow as a fallback, and refresh.
//
// Sign-in happens in the user's own browser, so smart cards, Windows Security
// prompts, MFA and device-based conditional access work as they do for any
// other site. There is no client secret. Tokens are only ever read here, in
// the main process, from the cloud's own sign-in host over TLS.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { requestSignal } from "../request-signal.js";
import { abortableSleep } from "../abortable-sleep.js";
import { networkReason } from "../http-body.js";

const TOKEN_TIMEOUT_MS = 30_000;
const SIGN_IN_TIMEOUT_MS = 10 * 60_000;
const DEVICE_CODE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
// Answers that mean "the user has to sign in again", not "try again later".
const INTERACTION_ERRORS = new Set(["invalid_grant", "interaction_required", "login_required", "consent_required"]);

// A sign-in refused because the organization's administrator has to approve
// a permission first (AADSTS65001 and relatives), by its code or wording.
export function isAdminConsentError(error) {
  return /consent|admin|AADSTS(65001|90094|900941)/i.test(`${error?.code ?? ""} ${error?.message ?? ""}`);
}

export class GraphAuthError extends Error {
  constructor(message, { code = "", codes = [], interactionRequired = false } = {}) {
    super(message);
    this.name = "GraphAuthError";
    this.code = code;
    this.codes = codes;
    this.interactionRequired = interactionRequired;
  }
}

export function createPkce() {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

export const createState = () => randomBytes(24).toString("base64url");

// A new sign-in lets the user choose the account. `loginHint` (the address
// already signed in, when permissions are being added to it) names the
// account instead, so Microsoft goes straight to what it has to ask.
export function authorizeUrl({ cloud, tenant, clientId, redirectUri, scope, state, challenge, loginHint = "" }) {
  const url = new URL(`${cloud.login}/${tenant}/oauth2/v2.0/authorize`);
  url.search = new URLSearchParams({
    client_id: clientId, response_type: "code", redirect_uri: redirectUri, response_mode: "query", scope, state,
    code_challenge: challenge, code_challenge_method: "S256", ...(loginHint ? { login_hint: loginHint } : { prompt: "select_account" }),
  }).toString();
  return url.href;
}

// --- Loopback redirect ------------------------------------------------------

// Fixed pages: nothing from the request is ever written into them.
function resultPage(title, text) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Wingman</title>` +
    `<style>body{font:16px system-ui,sans-serif;margin:15vh auto;max-width:28em;padding:0 1.5em;color:#1f2328}h1{font-size:1.3em}</style>` +
    `</head><body><h1>${title}</h1><p>${text}</p></body></html>`;
}
const SIGNED_IN_PAGE = resultPage("Signed in", "Wingman is connected to Microsoft 365. You can close this tab.");
const FAILED_PAGE = resultPage("Sign-in did not finish", "Go back to Wingman for details. You can close this tab.");
const WRONG_LINK_PAGE = resultPage("Not the page Wingman is waiting for", "Start the sign-in again from Wingman.");

function sameText(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && timingSafeEqual(left, right);
}

function sendPage(response, status, page) {
  response.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", connection: "close",
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'", "x-content-type-options": "nosniff" });
  response.end(page);
}

// Null for a request target that is not a URL ("//["): anything on this
// computer can send one, and it must not end the process.
function requestedUrl(request) {
  try { return new URL(request.url ?? "/", "http://localhost"); } catch { return null; }
}

// Listens on 127.0.0.1 for the browser's redirect. Resolves
// { redirectUri, result, close }: result settles with { code } once a request
// carrying the expected state arrives, or rejects on a sign-in error, timeout
// or cancellation. Requests with another state are answered and ignored.
export function listenForRedirect({ state, signal, timeoutMs = SIGN_IN_TIMEOUT_MS } = {}) {
  return new Promise((resolveListener, rejectListener) => {
    let settled = false;
    let finish;
    const result = new Promise((resolve, reject) => { finish = { resolve, reject }; });
    // The caller may await result later; a rejection before then is not unhandled.
    result.catch(() => {});

    const server = createServer((request, response) => {
      const url = requestedUrl(request);
      if (!url) { response.writeHead(400, { connection: "close" }).end(); return; }
      if (request.method !== "GET" || url.pathname !== "/") { response.writeHead(404, { connection: "close" }).end(); return; }
      if (settled || !sameText(url.searchParams.get("state") ?? "", state)) { sendPage(response, 400, WRONG_LINK_PAGE); return; }
      const code = url.searchParams.get("code");
      const error = url.searchParams.get("error");
      if (!code && !error) { sendPage(response, 400, WRONG_LINK_PAGE); return; }
      sendPage(response, error ? 400 : 200, error ? FAILED_PAGE : SIGNED_IN_PAGE);
      if (error) settle(() => finish.reject(describeAuthError({ error, error_description: url.searchParams.get("error_description") })));
      else settle(() => finish.resolve({ code }));
    });

    const timer = setTimeout(() => settle(() => finish.reject(new GraphAuthError(
      "Sign-in was not finished in time. Nothing changed; start it again when ready.", { code: "timeout" }))), timeoutMs);
    const onAbort = () => settle(() => finish.reject(signal.reason ?? new GraphAuthError("Sign-in was cancelled.", { code: "cancelled" })));

    function settle(complete) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      complete();
      // Let the answer page flush, then stop listening.
      setImmediate(() => { server.close(); server.closeIdleConnections?.(); });
    }

    signal?.addEventListener("abort", onAbort, { once: true });
    server.once("error", (error) => { settle(() => finish.reject(error)); rejectListener(error); });
    server.listen(0, "127.0.0.1", () => {
      if (signal?.aborted) onAbort();
      resolveListener({ redirectUri: `http://localhost:${server.address().port}`, result, close: () => settle(() => finish.reject(new GraphAuthError("Sign-in was cancelled.", { code: "cancelled" }))) });
    });
  });
}

// --- Token endpoint ---------------------------------------------------------

// Microsoft's description without its trace and correlation ids.
function cleanDescription(text) {
  return String(text ?? "").split(/\bTrace ID:/i)[0].replace(/\s+/g, " ").trim().slice(0, 400);
}

function describeAuthError(payload, status = 0) {
  const code = typeof payload?.error === "string" && payload.error ? payload.error.slice(0, 80) : `http_${status}`;
  const codes = Array.isArray(payload?.error_codes) ? payload.error_codes.filter(Number.isSafeInteger).slice(0, 5) : [];
  const description = cleanDescription(payload?.error_description);
  return new GraphAuthError(description || `Microsoft sign-in answered ${code}.`, { code, codes, interactionRequired: INTERACTION_ERRORS.has(code) });
}

async function postForm(url, form, { fetch = globalThis.fetch, signal } = {}) {
  let response;
  try {
    response = await fetch(url, { method: "POST", body: new URLSearchParams(form).toString(), signal: requestSignal(signal, TOKEN_TIMEOUT_MS),
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" } });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new GraphAuthError(`Could not reach Microsoft sign-in (${networkReason(error)}).`, { code: "network" });
  }
  let payload = null;
  try { payload = await response.json(); } catch { /* not JSON: reported by status below */ }
  if (response.ok && payload && !payload.error) return payload;
  throw describeAuthError(payload, response.status);
}

const endpoint = (cloud, tenant, name) => `${cloud.login}/${tenant}/oauth2/v2.0/${name}`;

// Display-only claims from the id token. It arrives straight from the token
// endpoint over TLS, so it is read, not verified, and never used for access.
function accountFromIdToken(idToken) {
  try {
    const claims = JSON.parse(Buffer.from(String(idToken).split(".")[1] ?? "", "base64url").toString("utf8"));
    const text = (value) => typeof value === "string" ? value.slice(0, 256) : "";
    return { username: text(claims.preferred_username) || text(claims.upn) || text(claims.email), name: text(claims.name), tenant_id: text(claims.tid), object_id: text(claims.oid) };
  } catch { return { username: "", name: "", tenant_id: "", object_id: "" }; }
}

function readTokens(payload, now) {
  if (typeof payload.access_token !== "string" || !payload.access_token) throw new GraphAuthError("Microsoft sign-in returned no access token.", { code: "invalid_response" });
  const seconds = Number.isFinite(Number(payload.expires_in)) ? Math.min(Math.max(Number(payload.expires_in), 60), 86_400) : 3_600;
  return {
    accessToken: payload.access_token,
    refreshToken: typeof payload.refresh_token === "string" ? payload.refresh_token : "",
    expiresAt: now + seconds * 1_000,
    scope: typeof payload.scope === "string" ? payload.scope : "",
    account: payload.id_token ? accountFromIdToken(payload.id_token) : null,
  };
}

export async function redeemCode({ cloud, tenant, clientId, code, verifier, redirectUri, scope }, { fetch, signal, now = Date.now } = {}) {
  const payload = await postForm(endpoint(cloud, tenant, "token"),
    { client_id: clientId, grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: redirectUri, scope }, { fetch, signal });
  return readTokens(payload, now());
}

export async function refreshTokens({ cloud, tenant, clientId, refreshToken, scope }, { fetch, signal, now = Date.now } = {}) {
  const payload = await postForm(endpoint(cloud, tenant, "token"),
    { client_id: clientId, grant_type: "refresh_token", refresh_token: refreshToken, scope }, { fetch, signal });
  return readTokens(payload, now());
}

// --- Tenant discovery -------------------------------------------------------

const SHARED_TENANTS = new Set(["common", "organizations", "consumers"]);

// Where a tenant's Graph lives, from Microsoft's public OpenID discovery
// document for it (msgraph_host). A shared endpoint describes no tenant.
// Returns the bare host, or "" when it cannot be learned; never throws
// unless the caller cancelled.
export async function tenantGraphHost(cloud, tenant, { fetch = globalThis.fetch, signal } = {}) {
  const id = String(tenant ?? "").trim();
  if (!id || SHARED_TENANTS.has(id.toLowerCase())) return "";
  try {
    const response = await fetch(`${cloud.login}/${encodeURIComponent(id)}/v2.0/.well-known/openid-configuration`,
      { signal: requestSignal(signal, TOKEN_TIMEOUT_MS), headers: { accept: "application/json" } });
    if (!response.ok) return "";
    const host = (await response.json())?.msgraph_host;
    return typeof host === "string" && /^[a-z0-9.-]{1,253}$/i.test(host) ? host.toLowerCase() : "";
  } catch (error) {
    if (signal?.aborted) throw error;
    return "";
  }
}

// --- Device code ------------------------------------------------------------

// Asks for a code, hands it to `announce` for the user, then polls until the
// user finishes on another device, declines, or the code expires.
export async function signInWithDeviceCode({ cloud, tenant, clientId, scope }, { fetch, signal, now = Date.now, announce = () => {}, wait = abortableSleep } = {}) {
  const start = await postForm(endpoint(cloud, tenant, "devicecode"), { client_id: clientId, scope }, { fetch, signal });
  if (typeof start.device_code !== "string" || typeof start.user_code !== "string" || typeof start.verification_uri !== "string") {
    throw new GraphAuthError("Microsoft sign-in returned no device code.", { code: "invalid_response" });
  }
  announce({ userCode: start.user_code.slice(0, 40), verificationUri: start.verification_uri.slice(0, 200) });
  const deadline = now() + Math.min(Number(start.expires_in) > 0 ? Number(start.expires_in) * 1_000 : SIGN_IN_TIMEOUT_MS, SIGN_IN_TIMEOUT_MS);
  let interval = Math.min(Math.max(Number(start.interval) || 5, 1), 30) * 1_000;
  while (now() < deadline) {
    await wait(interval, signal);
    try {
      const payload = await postForm(endpoint(cloud, tenant, "token"),
        { client_id: clientId, grant_type: DEVICE_CODE_GRANT, device_code: start.device_code }, { fetch, signal });
      return readTokens(payload, now());
    } catch (error) {
      if (error?.code === "authorization_pending") continue;
      if (error?.code === "slow_down") { interval += 5_000; continue; }
      throw error;
    }
  }
  throw new GraphAuthError("The sign-in code expired before it was used. Nothing changed; start again when ready.", { code: "timeout" });
}
