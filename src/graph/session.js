// The Microsoft 365 sign-in of this Wingman process: who is signed in, the
// current access token, and silent renewal. Every chat, bot and scheduled run
// in the process shares it; other Wingman processes share it through the token
// store. Tokens stay in this module and the store. Nothing here returns one
// to a tool result.
import {
  cloudNamed, normalizeClientId, normalizeTenant, normalizePermissions, scopeParameter, grantedOnlyScope, grantedPermissions,
  DEFAULT_CLIENT_ID, DEFAULT_PERMISSIONS,
} from "./clouds.js";
import {
  GraphAuthError, createPkce, createState, authorizeUrl, listenForRedirect, redeemCode, refreshTokens, signInWithDeviceCode,
} from "./oauth.js";
import { accountSummary } from "./token-store.js";

// An access token this close to expiry is renewed before use.
const RENEW_MARGIN_MS = 5 * 60_000;
const MAX_SIGN_IN_URL_CHARS = 2_000;
export const SIGN_IN_METHODS = ["browser", "device_code"];

// No usable sign-in: there is none, or Microsoft wants the user again
// (expired: password change, sign-in frequency policy, revoked session).
export class SignInRequired extends Error {
  constructor(message, { expired = false } = {}) {
    super(message);
    this.name = "SignInRequired";
    this.expired = expired;
  }
}

export function createGraphSession({
  store, fetch = globalThis.fetch, openBrowser, clientId = () => DEFAULT_CLIENT_ID, defaults = () => ({}), now = Date.now,
  listen = listenForRedirect,
} = {}) {
  let record = null;        // the sign-in record, refresh token included
  let access = null;        // { token, expiresAt }
  let renewedAt = 0;        // when this process last got a token from Microsoft
  let loadedVersion = -1;   // the store version `record` matches
  let problem = "";         // why the saved sign-in stopped working
  let syncing = null;
  let renewing = null;
  let signingIn = false;
  let saving = Promise.resolve();
  let writing = false;

  // Picks up a sign-in, renewal or sign-out made by another Wingman process.
  // While this process is writing the store, the change on disk is its own.
  function sync() {
    if (!store.persistent || writing || store.version() === loadedVersion) return Promise.resolve();
    syncing ??= (async () => {
      const version = store.version();
      try {
        record = version ? await store.load() : null;
        problem = "";
      } catch (error) {
        record = null;
        problem = error.message;
      }
      access = null;
      loadedVersion = version;
    })().finally(() => { syncing = null; });
    return syncing;
  }

  // Saves are serialized; a record replaced or signed out meanwhile is skipped.
  // `renewal` saves only over the store this process last loaded or wrote:
  // another process may have signed out or saved its own renewal since, and
  // a renewal must never bring back a sign-in the user removed.
  function save(target, { renewal = false } = {}) {
    const run = saving.then(async () => {
      if (record !== target || !store.persistent) return;
      if (renewal && store.version() !== loadedVersion) return;
      writing = true;
      try {
        await store.save(target);
        loadedVersion = store.version();
      } finally { writing = false; }
    });
    saving = run.catch(() => {});
    return run;
  }

  function status() {
    const stale = store.persistent && !writing && store.version() !== loadedVersion;
    const account = stale ? store.readAccount() : accountSummary(record);
    return { signedIn: Boolean(account) && !(problem && !stale), account, problem: stale ? "" : problem, persistent: store.persistent, signingIn, renewedAt };
  }

  // One renewal against `current`. An answer for a record that was replaced
  // meanwhile is dropped: it belongs to the old record.
  async function renew(current) {
    let tokens;
    try {
      tokens = await refreshTokens({ cloud: cloudNamed(current.cloud), tenant: current.tenant, clientId: current.client_id,
        refreshToken: current.refresh_token, scope: current.scope }, { fetch, now });
    } catch (error) {
      if (!(error instanceof GraphAuthError) || !error.interactionRequired || record !== current) throw error;
      access = null;
      problem = `Microsoft needs ${current.account?.username || "the user"} to sign in again (${error.code}): ${error.message}`;
      throw new SignInRequired(problem, { expired: true });
    }
    if (record !== current) return;
    access = { token: tokens.accessToken, expiresAt: tokens.expiresAt };
    renewedAt = now();
    // Microsoft replaces the refresh token on use; keep the newest one.
    if (tokens.refreshToken && tokens.refreshToken !== current.refresh_token) {
      const granted = grantedPermissions(tokens.scope);
      record = { ...current, refresh_token: tokens.refreshToken, permissions: granted.length ? granted : current.permissions };
      save(record, { renewal: true }).catch(() => { /* the older refresh token on disk still works */ });
    }
  }

  // Renews the sign-in this process holds. When the record is replaced while
  // the renewal is in flight (another Wingman process saved its rotated refresh
  // token and sync() loaded it), the sign-in is still valid: renew once more
  // against the record that replaced it.
  async function renewCurrent() {
    const first = record;
    try { await renew(first); } catch (error) {
      if (!record || record === first) throw error;
    }
    const replacement = record;
    // Unchanged, signed out, or replaced by a sign-in that brought its own token.
    if (!replacement || replacement === first || access) return;
    await renew(replacement);
  }

  // No usable sign-in: none on this computer, or one Microsoft wants renewed by the user.
  function requireSignIn() {
    if (!record) throw new SignInRequired(problem || "Not signed in to Microsoft 365.");
    if (problem) throw new SignInRequired(problem, { expired: true });
  }

  // { token, cloud, permissions, account } for one Graph request, renewed when
  // needed. `account` says who is signed in, so a path under /users/{id} can
  // be told from the user's own data.
  async function accessToken({ force = false } = {}) {
    await sync();
    requireSignIn();
    if (force || !access || access.expiresAt - now() <= RENEW_MARGIN_MS) {
      // One renewal serves every caller waiting for it. It is bounded by the
      // token request's own timeout, not by any one caller's cancellation.
      renewing ??= renewCurrent().finally(() => { renewing = null; });
      await renewing;
      requireSignIn();
    }
    // The record changed again during the second renewal. The sign-in is still
    // there, so this is not a reason to send the user through a new one.
    if (!access) throw new Error("The Microsoft 365 sign-in was being updated by another Wingman process. Nothing is wrong with it; try again.");
    return { token: access.token, cloud: cloudNamed(record.cloud), permissions: record.permissions,
      account: { username: record.account?.username ?? "", objectId: record.account?.object_id ?? "" } };
  }

  // Extra permissions asked for while an account is signed in are added to
  // that account: same tenant, the permissions asked for before, and the
  // account named to Microsoft so the user is not sent through the account
  // picker. Returns null when this sign-in is a new one: another cloud or
  // tenant, no extra permissions, or only what is already approved.
  function addingToAccount({ cloud, tenant, permissions, grantedOnly }) {
    const username = record?.account?.username;
    if (!username || !permissions.length || grantedOnly || record.cloud !== cloud.name) return null;
    if (String(tenant ?? "").trim() && normalizeTenant(tenant, cloud) !== record.tenant.toLowerCase()) return null;
    return { tenant: record.tenant, loginHint: username, permissions: grantedPermissions(record.scope) };
  }

  async function browserSignIn(request, { signal, announce }) {
    const pkce = createPkce();
    const state = createState();
    const listener = await listen({ state, signal });
    try {
      const url = authorizeUrl({ ...request, redirectUri: listener.redirectUri, state, challenge: pkce.challenge });
      // Longer addresses are cut short by some system URL handlers.
      if (url.length > MAX_SIGN_IN_URL_CHARS) {
        throw new GraphAuthError("That is too many permissions for one sign-in. Ask for fewer extra scopes, or use granted_only.", { code: "too_many_scopes" });
      }
      if (!(await openBrowser(url))) {
        throw new GraphAuthError("Wingman could not open a browser on this computer. Sign in with method \"device_code\" instead.", { code: "no_browser" });
      }
      announce({ method: "browser" });
      const { code } = await listener.result;
      return await redeemCode({ ...request, code, verifier: pkce.verifier, redirectUri: listener.redirectUri }, { fetch, signal, now });
    } finally { listener.close(); }
  }

  // Signs in and replaces any earlier sign-in. `announce` receives
  // { method: "browser" } once the browser opened, or
  // { method: "device_code", userCode, verificationUri } to show the user.
  async function signIn({ cloud: cloudName, tenant, permissions = [], grantedOnly = false, method = "browser", signal, announce = () => {} } = {}) {
    if (!SIGN_IN_METHODS.includes(method)) throw new Error(`method must be one of: ${SIGN_IN_METHODS.join(", ")}.`);
    if (signingIn) throw new Error("A Microsoft 365 sign-in is already waiting to be finished. Finish or cancel it first.");
    signingIn = true;
    try {
      await sync();
      const settings = defaults();
      const cloud = cloudNamed(cloudName ?? settings.cloud ?? record?.cloud);
      const asked = normalizePermissions(permissions);
      const adding = addingToAccount({ cloud, tenant: tenant ?? settings.tenant, permissions: asked, grantedOnly });
      const request = {
        cloud, tenant: adding?.tenant ?? normalizeTenant(tenant ?? settings.tenant, cloud), clientId: normalizeClientId(clientId()),
        scope: grantedOnly ? grantedOnlyScope(cloud) : scopeParameter(cloud, normalizePermissions([...DEFAULT_PERMISSIONS, ...(adding?.permissions ?? []), ...asked])),
        loginHint: adding?.loginHint ?? "",
      };
      const tokens = method === "device_code"
        ? await signInWithDeviceCode(request, { fetch, signal, now, announce: (code) => announce({ method: "device_code", ...code }) })
        : await browserSignIn(request, { signal, announce });
      if (!tokens.refreshToken) {
        throw new GraphAuthError("Microsoft signed you in but issued no refresh token, so Wingman cannot keep the sign-in. Nothing was saved.", { code: "no_refresh_token" });
      }
      const next = {
        version: 1, cloud: cloud.name, tenant: tokens.account?.tenant_id || request.tenant, client_id: request.clientId, scope: request.scope,
        permissions: grantedPermissions(tokens.scope),
        account: { username: tokens.account?.username ?? "", name: tokens.account?.name ?? "", object_id: tokens.account?.object_id ?? "" },
        refresh_token: tokens.refreshToken, signed_in_at: new Date(now()).toISOString(),
      };
      record = next;
      access = { token: tokens.accessToken, expiresAt: tokens.expiresAt };
      renewedAt = now();
      problem = "";
      let saveError = "";
      try { await save(next); } catch (error) { saveError = error.message; }
      return { account: accountSummary(next), saved: store.persistent && !saveError, saveError };
    } finally { signingIn = false; }
  }

  // Forgets the sign-in on this computer. Microsoft's own session and the
  // consent given to the app are not touched.
  async function signOut() {
    await sync();
    const { account } = status();
    record = null;
    access = null;
    renewedAt = 0;
    problem = "";
    await saving;
    const removed = store.clear();
    loadedVersion = store.version();
    return { signedOut: Boolean(account) || removed, account };
  }

  // Renews now, whatever the token's age, to keep the sign-in alive and to
  // learn early that Microsoft wants the user again. Never throws:
  // { state: "ok" | "signed_out" | "expired" | "unreachable", message? }.
  async function refresh() {
    try {
      await accessToken({ force: true });
      return { state: "ok" };
    } catch (error) {
      if (error instanceof SignInRequired) return { state: error.expired ? "expired" : "signed_out", message: error.message };
      return { state: "unreachable", message: error.message };
    }
  }

  return { status, signIn, signOut, accessToken, refresh };
}
