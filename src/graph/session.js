// The Microsoft 365 sign-in of this Wingman process: who is signed in, the
// current access token, and silent renewal. Every chat, bot and scheduled run
// in the process shares it; other Wingman processes share it through the token
// store. Tokens stay in this module and the store. Nothing here returns one
// to a tool result.
import {
  cloudNamed, normalizeClientId, normalizeTenant, normalizePermissions, scopeParameter, grantedOnlyScope, grantedPermissions,
  cloudForGraphHost, rescope, CLOUD_NAMES, DEFAULT_CLIENT_ID, DEFAULT_PERMISSIONS,
} from "./clouds.js";
import {
  GraphAuthError, createPkce, createState, authorizeUrl, listenForRedirect, redeemCode, refreshTokens, signInWithDeviceCode,
  tenantGraphHost,
} from "./oauth.js";
import { accountSummary } from "./token-store.js";

// An access token this close to expiry is renewed before use.
const RENEW_MARGIN_MS = 5 * 60_000;
const MAX_SIGN_IN_URL_CHARS = 2_000;
const CHANGING_SIGN_IN = "The Microsoft 365 sign-in was being updated by another Wingman process. Nothing is wrong with it; try again.";
export const SIGN_IN_METHODS = ["browser", "device_code"];

// The public sign-in summary stays the same through silent renewals. An
// interactive sign-in, even to the same mailbox, starts a new approval scope.
export function sameGraphAccount(first, second) {
  if (!first || !second) return !first && !second;
  return first.cloud === second.cloud && first.tenant === second.tenant
    && first.username === second.username && first.signed_in_at === second.signed_in_at;
}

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
  let unreadVersion = -1;   // the store version that could not be read (`problem` says why)
  let problem = "";         // why the saved sign-in stopped working
  let syncing = null;
  let renewing = null;
  let signInController = null;
  let signingOut = null;
  let saving = Promise.resolve();
  let writing = false;

  // Reading a protected record can take a while. A sign-out or replacement
  // during that read supersedes even a successfully decrypted record.
  async function readCurrentSignIn() {
    for (let attempt = 0; attempt < 2; attempt++) {
      const version = store.version();
      let loaded = null;
      let failure = "";
      try { loaded = version ? await store.load() : null; } catch (error) { failure = error.message; }
      if (version === store.version()) return { version, loaded, failure };
    }
    return { version: -1, loaded: null, failure: CHANGING_SIGN_IN };
  }

  // Picks up a sign-in, renewal or sign-out made by another Wingman process.
  // While this process is writing the store, the change on disk is its own.
  // A read that failed (the PowerShell or keyring call can time out once) is
  // tried again at the next call.
  function sync() {
    if (!store.persistent || writing || store.version() === loadedVersion) return Promise.resolve();
    syncing ??= (async () => {
      const held = record;
      const { version, loaded, failure } = await readCurrentSignIn();
      // A sign-in made here while the store was being read is newer than what was read.
      if (record !== held) return;
      record = loaded;
      problem = failure;
      access = null;
      renewedAt = 0;
      unreadVersion = failure ? version : -1;
      loadedVersion = failure ? -1 : version;
    })().finally(() => { syncing = null; });
    return syncing;
  }

  // Saves are serialized. A new sign-in stays pending until saved, while a
  // renewal of a record replaced or signed out meanwhile is skipped.
  // `renewal` saves only over the store this process last loaded or wrote:
  // another process may have signed out or saved its own renewal since, and
  // a renewal must never bring back a sign-in the user removed. The store
  // checks that and writes under one lock (null: it wrote nothing).
  function save(target, { renewal = false, signal } = {}) {
    const run = saving.then(async () => {
      signal?.throwIfAborted();
      if ((renewal && record !== target) || !store.persistent) return;
      writing = true;
      try {
        const written = await store.save(target, renewal ? { over: loadedVersion } : { signal });
        if (written !== null) loadedVersion = written;
      } finally { writing = false; }
    });
    saving = run.catch(() => {});
    return run;
  }

  function status() {
    const version = store.persistent && !writing ? store.version() : loadedVersion;
    const stale = version !== loadedVersion && version !== unreadVersion;
    const account = stale ? store.readAccount() : accountSummary(record);
    return { signedIn: Boolean(account) && !(problem && !stale), account, problem: stale ? "" : problem, persistent: store.persistent, ...(store.description ? { storage: store.description } : {}), signingIn: Boolean(signInController), renewedAt: stale ? 0 : renewedAt };
  }

  // GCC High (USGov) and DoD (USGovDoD) share one sign-in host, so signing in
  // as the wrong one succeeds, but its tokens are for the other cloud's Graph
  // and every mail or calendar call answers 401. The tenant's own discovery
  // document says which it is. Returns the cloud the tenant belongs to when
  // that is not `cloud`, otherwise null (also when it cannot be learned).
  const sharesSignIn = (cloud) => CLOUD_NAMES.some((name) => name !== cloud.name && cloudNamed(name).login === cloud.login);
  async function tenantsOtherCloud(cloud, tenant, signal) {
    if (!sharesSignIn(cloud)) return null;
    const actual = cloudForGraphHost(cloud.login, await tenantGraphHost(cloud, tenant, { fetch, signal }));
    return actual && actual.name !== cloud.name ? actual : null;
  }

  // A sign-in saved under the wrong one of those clouds (before Wingman
  // checked) moves to its tenant's cloud before its next renewal. Checked
  // once per cloud and tenant in this process.
  const checkedTenants = new Set();
  async function inTenantsCloud(current) {
    const key = `${current.cloud}|${current.tenant}`;
    if (checkedTenants.has(key)) return current;
    checkedTenants.add(key);
    const from = cloudNamed(current.cloud);
    const actual = await tenantsOtherCloud(from, current.tenant);
    if (!actual || !stillCurrent(current)) return current;
    const next = { ...current, cloud: actual.name, scope: rescope(current.scope, from, actual) };
    checkedTenants.add(`${next.cloud}|${next.tenant}`);
    record = next;
    access = null;
    // Only over the store this process loaded: discovery took a network
    // round trip, during which another process may have signed out.
    save(next, { renewal: true }).catch(() => { /* corrected again by the next process that renews */ });
    return next;
  }

  // No other caller need have noticed a sign-out or replacement yet. Drop
  // that answer and let accessToken pick up the new state after the renewal.
  function stillCurrent(current) {
    return record === current && (!store.persistent || writing || store.version() === loadedVersion);
  }

  // One renewal against `current`.
  async function renew(current) {
    current = await inTenantsCloud(current);
    if (!stillCurrent(current)) return;
    let tokens;
    try {
      tokens = await refreshTokens({ cloud: cloudNamed(current.cloud), tenant: current.tenant, clientId: current.client_id,
        refreshToken: current.refresh_token, scope: current.scope }, { fetch, now });
    } catch (error) {
      if (!stillCurrent(current)) return;
      if (!(error instanceof GraphAuthError) || !error.interactionRequired) throw error;
      access = null;
      problem = `Microsoft needs ${current.account?.username || "the user"} to sign in again (${error.code}): ${error.message}`;
      throw new SignInRequired(problem, { expired: true });
    }
    if (!stillCurrent(current)) return;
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
  // the renewal is in flight, even a lone caller must pick up another
  // process's rotated token. Retry once against the replacement record.
  async function renewCurrent() {
    const first = record;
    try { await renew(first); } catch (error) {
      if (!record || stillCurrent(first)) throw error;
    }
    if (record && !stillCurrent(record)) await sync();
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
  async function accessToken({ force = false, expectedAccount } = {}) {
    if (signingOut) await signingOut;
    await sync();
    requireSignIn();
    const checkAccount = () => {
      if (expectedAccount !== undefined && !sameGraphAccount(expectedAccount, accountSummary(record))) {
        throw new Error("The Microsoft 365 sign-in changed. Check the current account and review the request again.");
      }
    };
    checkAccount();
    if (force || !access || access.expiresAt - now() <= RENEW_MARGIN_MS) {
      // One renewal serves every caller waiting for it. It is bounded by the
      // token request's own timeout, not by any one caller's cancellation.
      if (!renewing) {
        const attempt = renewCurrent().finally(() => { if (renewing === attempt) renewing = null; });
        renewing = attempt;
      }
      await renewing;
      await sync();
      requireSignIn();
      checkAccount();
    }
    // The record changed again during the second renewal. The sign-in is still
    // there, so this is not a reason to send the user through a new one.
    if (!access) throw new Error(CHANGING_SIGN_IN);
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

  // A sign-in just made in the wrong one of two clouds that share a sign-in
  // host: its refresh token is exchanged for tokens of the tenant's own
  // cloud, with the same permissions. { tokens, cloud, scope }.
  async function inTenantsCloudAtSignIn(signedIn, request, signal) {
    const actual = await tenantsOtherCloud(request.cloud, request.tenant, signal);
    if (!actual) return { tokens: signedIn, cloud: request.cloud, scope: request.scope };
    const scope = rescope(request.scope, request.cloud, actual);
    let renewed;
    try {
      renewed = await refreshTokens({ cloud: actual, tenant: request.tenant, clientId: request.clientId, refreshToken: signedIn.refreshToken, scope }, { fetch, signal, now });
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new GraphAuthError(`This account's organization uses the ${actual.name} cloud, not ${request.cloud.name}, and Wingman could not move the sign-in there ` +
        `(${error.message}). Nothing was saved; sign in again with cloud ${actual.name}.`, { code: error.code || "wrong_cloud" });
    }
    return { cloud: actual, scope, tokens: { ...renewed, refreshToken: renewed.refreshToken || signedIn.refreshToken, account: signedIn.account } };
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
    if (signInController) throw new Error("A Microsoft 365 sign-in is already waiting to be finished. Finish or cancel it first.");
    signInController = new AbortController();
    try {
      signal = signal ? AbortSignal.any([signal, signInController.signal]) : signInController.signal;
      if (signingOut) await signingOut;
      await sync();
      signal.throwIfAborted();
      const settings = defaults();
      const cloud = cloudNamed(cloudName ?? settings.cloud ?? record?.cloud);
      const asked = normalizePermissions(permissions);
      const adding = addingToAccount({ cloud, tenant: tenant ?? settings.tenant, permissions: asked, grantedOnly });
      const request = {
        cloud, tenant: adding?.tenant ?? normalizeTenant(tenant ?? settings.tenant, cloud), clientId: normalizeClientId(clientId()),
        scope: grantedOnly ? grantedOnlyScope(cloud) : scopeParameter(cloud, normalizePermissions([...DEFAULT_PERMISSIONS, ...(adding?.permissions ?? []), ...asked])),
        loginHint: adding?.loginHint ?? "",
      };
      const signedIn = method === "device_code"
        ? await signInWithDeviceCode(request, { fetch, signal, now, announce: (code) => announce({ method: "device_code", ...code }) })
        : await browserSignIn(request, { signal, announce });
      if (!signedIn.refreshToken) {
        throw new GraphAuthError("Microsoft signed you in but issued no refresh token, so Wingman cannot keep the sign-in. Nothing was saved.", { code: "no_refresh_token" });
      }
      const tenantId = signedIn.account?.tenant_id || request.tenant;
      const { tokens, cloud: used, scope } = await inTenantsCloudAtSignIn(signedIn, { ...request, tenant: tenantId }, signal);
      // Discovery or the token exchange can finish even after cancellation.
      signal.throwIfAborted();
      const next = {
        version: 1, cloud: used.name, tenant: tenantId, client_id: request.clientId, scope,
        permissions: grantedPermissions(tokens.scope),
        account: { username: tokens.account?.username ?? "", name: tokens.account?.name ?? "", object_id: tokens.account?.object_id ?? "" },
        refresh_token: tokens.refreshToken, signed_in_at: new Date(now()).toISOString(),
      };
      // Until the store commits the sign-in, cancellation keeps the old
      // account. A storage failure still allows a process-only sign-in.
      const before = store.version();
      let saveError = "";
      try { await save(next, { signal }); }
      catch (error) {
        signal.throwIfAborted();
        saveError = error.message;
        loadedVersion = before;
      }
      signInController.signal.throwIfAborted();
      checkedTenants.add(`${used.name}|${tenantId}`);
      // A forced renewal (for example after a 401) must check this sign-in
      // even while a request against the previous account is finishing.
      renewing = null;
      record = next;
      access = { token: tokens.accessToken, expiresAt: tokens.expiresAt };
      renewedAt = now();
      problem = "";
      unreadVersion = -1;
      return { account: accountSummary(next), saved: store.persistent && !saveError, saveError };
    } finally { signInController = null; }
  }

  // Forgets the sign-in on this computer. Microsoft's own session and the
  // consent given to the app are not touched.
  function signOut() {
    signInController?.abort(new Error("The Microsoft 365 sign-in was cancelled by sign-out."));
    signingOut ??= clearSignIn().finally(() => { signingOut = null; });
    return signingOut;
  }

  async function clearSignIn() {
    await sync();
    const { account } = status();
    renewing = null;
    record = null;
    access = null;
    renewedAt = 0;
    problem = "";
    await saving;
    let removed;
    // The store is read again at the next call, whether or not removing worked.
    try { removed = await store.clear(); } finally { loadedVersion = -1; }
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
