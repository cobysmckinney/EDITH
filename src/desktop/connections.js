// Settings, Accounts: the Microsoft 365 sign-in, driven from the window.
// The renderer starts, cancels and removes the sign-in and reads a plain,
// bounded view of it. It never sees a token, and nothing it sends reaches the
// sign-in without being checked here.
import { sharedGraphConnection, configuredCloud } from '../graph/connection.js';
import { PUBLIC_CLOUD_NAMES, publicCloudName, cloudNamed, normalizeTenant } from '../graph/clouds.js';
import { SIGN_IN_METHODS } from '../graph/session.js';
import { describePermissions } from '../graph/permissions.js';
import { isAdminConsentError } from '../graph/oauth.js';

const SIGN_IN_FIELDS = new Set(['cloud', 'tenant', 'method', 'grantedOnly']);
const text = (value, limit) => (typeof value === 'string' ? value.slice(0, limit) : '');
const isoTime = ms => (Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null);

function httpsAddress(value) {
  try { const url = new URL(value); return url.protocol === 'https:' ? url.href.slice(0, 200) : ''; } catch { return ''; }
}

// Why a sign-in did not finish, with the way forward when an organization
// requires its administrator to approve permissions.
function failureText(problem, { grantedOnly = false } = {}) {
  const message = problem?.message || 'The sign-in did not finish.';
  if (!isAdminConsentError({ code: problem?.code, message })) return message;
  return grantedOnly
    ? `${message} Your organization's administrator needs to approve Orion before it can sign in.`
    : `${message} If your organization requires an administrator's approval, try again with "Only permissions already approved" under More options.`;
}

// What the page needs to know about the account, as plain data. `abilities`
// says in plain words what each granted permission lets Orion do; it is for
// display only, and the page never chooses permissions.
function accountView(account) {
  if (!account) return null;
  const permissions = (Array.isArray(account.permissions) ? account.permissions : []).slice(0, 100).map(name => text(name, 80));
  return { username: text(account.username, 256), name: text(account.name, 256), cloud: text(publicCloudName(account.cloud), 20), tenant: text(account.tenant, 256),
    permissions, abilities: describePermissions(permissions).map(phrase => text(phrase, 120)), signedInAt: text(account.signed_in_at, 40) };
}

// Checked options for a sign-in started from Settings.
export function signInOptions(options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options) || Object.keys(options).some(key => !SIGN_IN_FIELDS.has(key))) throw new Error('Invalid sign-in request.');
  const cloud = cloudNamed(typeof options.cloud === 'string' ? options.cloud : configuredCloud());
  const method = options.method ?? 'browser';
  if (!SIGN_IN_METHODS.includes(method)) throw new Error('Invalid sign-in method.');
  if (options.tenant !== undefined && typeof options.tenant !== 'string') throw new Error('Invalid tenant.');
  if (options.grantedOnly !== undefined && typeof options.grantedOnly !== 'boolean') throw new Error('Invalid sign-in request.');
  const tenant = options.tenant?.trim() ? normalizeTenant(options.tenant, cloud) : undefined;
  return { cloud: cloud.name, method, tenant, grantedOnly: options.grantedOnly === true };
}

export function createConnectionsController({ connection = sharedGraphConnection() } = {}) {
  let attempt = null;   // { controller, method, code, cancelled } while a sign-in started here waits
  let error = '';
  let lastCloud = '';

  const waiting = () => (attempt && !attempt.cancelled ? attempt : null);

  function phase(signingIn) {
    // A cancelled sign-in is over for the page while it winds down.
    if (attempt) return attempt.cancelled ? 'idle' : 'signing-in';
    // Started by graph_sign_in in a chat: shown, but that chat owns it.
    if (signingIn) return 'signing-in-chat';
    return connection.refreshing ? 'refreshing' : 'idle';
  }

  function microsoftView() {
    const { signedIn, account, problem, persistent, signingIn, renewedAt } = connection.session.status();
    const check = connection.lastCheck;
    // The cloud last signed in to stays chosen after a sign-out or a lost sign-in.
    if (account?.cloud) lastCloud = account.cloud;
    return {
      signedIn, account: accountView(account), problem: text(problem, 600), saved: persistent,
      phase: phase(signingIn), method: waiting()?.method ?? null, code: waiting()?.code ?? null, error: text(error, 600),
      refreshedAt: isoTime(renewedAt), refreshHours: Math.round(connection.intervalMs / 360_000) / 10,
      refreshError: check?.state === 'unreachable' ? text(check.message, 300) : '',
      clouds: [...PUBLIC_CLOUD_NAMES], cloud: publicCloudName(lastCloud || configuredCloud()),
    };
  }

  const view = () => ({ microsoft: microsoftView() });

  // Starts a sign-in and returns at once; the page polls view() while it waits.
  function signIn(options) {
    const checked = signInOptions(options);
    if (attempt || connection.session.status().signingIn) throw new Error('A Microsoft 365 sign-in is already waiting to be finished.');
    const current = attempt = { controller: new AbortController(), method: checked.method, code: null, cancelled: false };
    error = '';
    lastCloud = checked.cloud;
    const announce = step => {
      if (step.method !== 'device_code') return;
      current.code = { userCode: text(step.userCode, 40), verificationUri: httpsAddress(step.verificationUri) };
    };
    connection.signIn({ ...checked, signal: current.controller.signal, announce }, 'settings').then(outcome => {
      if (outcome.saveError) error = `You are signed in, but the sign-in could not be saved and ends when Orion closes: ${outcome.saveError}`;
    }, problem => {
      if (!current.controller.signal.aborted) error = failureText(problem, checked);
    }).finally(() => { if (attempt === current) attempt = null; });
    return view();
  }

  function cancelSignIn() {
    if (attempt && !attempt.cancelled) {
      attempt.cancelled = true;
      attempt.controller.abort(new Error('The sign-in was cancelled.'));
    }
    return view();
  }

  async function signOut() {
    cancelSignIn();
    error = '';
    await connection.signOut('settings');
    return view();
  }

  // "Check now": renews the sign-in at once.
  async function refresh() {
    error = '';
    await connection.refresh('settings');
    return view();
  }

  return { view, signIn, cancelSignIn, signOut, refresh };
}
