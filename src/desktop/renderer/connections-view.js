// Pure view logic for Settings, Accounts, kept out of JSX so it can be tested in Node.

export const CLOUD_LABELS = {
  Global: 'Microsoft 365 (commercial)',
  USGov: 'US Government (GCC High)',
  USGovDedicated: 'US Government (dedicated)',
  USGovDoD: 'US Government (dedicated)',
};

export const cloudLabel = cloud => CLOUD_LABELS[cloud] ?? String(cloud ?? '');

const text = value => (typeof value === 'string' ? value.trim() : '');

// The rarely needed choices of a sign-in, as the page keeps them across
// attempts: the form is gone while a sign-in waits.
export const SIGN_IN_DEFAULTS = Object.freeze({ tenant: '', grantedOnly: true });

// Whether "More options" holds something the user changed.
export const signInOptionsChanged = options => Boolean(text(options?.tenant)) || options?.grantedOnly === false;

// What a sign-in asks the main process for.
export function signInRequest(cloud, method, options) {
  const tenant = text(options?.tenant);
  return { cloud, method, grantedOnly: options?.grantedOnly !== false, ...(tenant ? { tenant } : {}) };
}

// Where the connection stands: 'waiting' (a sign-in is in progress),
// 'expired' (Microsoft wants the user again), 'connected' or 'none'.
export function connectionState(view) {
  if (!view || typeof view !== 'object') return 'none';
  if (view.phase === 'signing-in' || view.phase === 'signing-in-chat') return 'waiting';
  if (view.account && (view.problem || !view.signedIn)) return 'expired';
  return view.account && view.signedIn ? 'connected' : 'none';
}

// Whether the page should keep asking the main process for news.
export const isBusy = view => ['signing-in', 'signing-in-chat', 'refreshing'].includes(view?.phase);

// "Ada Lovelace (ada@contoso.example)", or whichever part is known.
export function accountLabel(account) {
  const name = text(account?.name);
  const username = text(account?.username);
  if (name && username && name !== username) return `${name} (${username})`;
  return username || name || 'Signed in';
}

function clockTime(iso) {
  const date = new Date(iso);
  if (!iso || Number.isNaN(date.getTime())) return '';
  const time = date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  return date.toDateString() === new Date().toDateString() ? time : `${date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}, ${time}`;
}

// What the sign-in lets Orion do, in plain words: "Orion can read your mail;
// send mail as you." Falls back to the permission names, and to nothing when
// neither is known.
export function abilitiesNote(account) {
  const list = value => (Array.isArray(value) ? value.map(text).filter(Boolean) : []);
  const abilities = list(account?.abilities);
  const phrases = abilities.length ? abilities : list(account?.permissions);
  return phrases.length ? `Orion can ${phrases.join('; ')}.` : '';
}

// One sentence about the periodic refresh and when it last worked.
export function refreshNote(view) {
  const hours = Number(view?.refreshHours);
  const every = Number.isFinite(hours) && hours > 0 ? `every ${hours === 1 ? 'hour' : `${hours} hours`}` : 'regularly';
  const last = clockTime(view?.refreshedAt);
  return `Orion renews this sign-in ${every} while it is running${last ? `. Last renewed ${last}.` : ' and before each use.'}`;
}

// What to tell the user while a sign-in waits.
export function waitingText(view) {
  if (view?.phase === 'signing-in-chat') return 'A bot started a sign-in. Finish it in your browser or stop the bot’s task.';
  if (view?.method === 'device_code') return view.code?.userCode ? 'Enter this code on the Microsoft sign-in page, on any device:' : 'Getting a code from Microsoft…';
  return 'Finish signing in in your browser. Orion is waiting.';
}

// Microsoft 365, signed in: the cloud and where the sign-in is kept, in one line.
export const accountSummary = view => [cloudLabel(view?.account?.cloud), view?.saved ? 'Saved on this computer' : 'Kept until Orion closes']
  .filter(Boolean).join(' · ');

// GitHub, through the user's own GitHub CLI (src/github/accounts.js).
export const GH_INSTALL_URL = 'https://cli.github.com/';

// Where GitHub stands: 'missing' (no gh), 'waiting' (a sign-in is in
// progress), 'signed-in' (gh knows at least one account) or 'none'.
export function githubState(view) {
  if (!view || typeof view !== 'object') return 'none';
  if (view.phase === 'signing-in') return 'waiting';
  if (view.installed === false) return 'missing';
  return Array.isArray(view.accounts) && view.accounts.length ? 'signed-in' : 'none';
}

export const isGitHubBusy = view => view?.phase === 'signing-in';

// The accounts in the order shown: github.com first, then by host, the
// active account of each host before the others.
export function githubAccounts(view) {
  const list = Array.isArray(view?.accounts) ? view.accounts.filter(account => account && typeof account.login === 'string') : [];
  const hostRank = host => (host === 'github.com' ? '' : String(host ?? ''));
  return [...list].sort((a, b) => hostRank(a.host).localeCompare(hostRank(b.host)) || Number(b.active) - Number(a.active) || a.login.localeCompare(b.login));
}

const SOURCE_LABELS = { keyring: 'system keyring', oauth_token: 'gh config file', GH_TOKEN: 'GH_TOKEN variable', GITHUB_TOKEN: 'GITHUB_TOKEN variable',
  GH_ENTERPRISE_TOKEN: 'GH_ENTERPRISE_TOKEN variable', GITHUB_ENTERPRISE_TOKEN: 'GITHUB_ENTERPRISE_TOKEN variable' };

// "github.com · HTTPS · system keyring": where the account is and how gh keeps it.
export function githubAccountNote(account) {
  const protocol = text(account?.protocol).toUpperCase();
  const source = text(account?.source);
  return [text(account?.host), protocol, SOURCE_LABELS[source] ?? source].filter(Boolean).join(' · ');
}

// An account set by an environment variable cannot be switched or removed by gh.
export const githubFromEnvironment = account => /_TOKEN$/.test(text(account?.source));

// What the signed-in token may do, shortly: "Scopes: repo, workflow".
export function githubScopes(account) {
  const scopes = Array.isArray(account?.scopes) ? account.scopes.map(text).filter(Boolean) : [];
  return scopes.length ? `Scopes: ${scopes.join(', ')}` : '';
}

export function githubWaitingText(view) {
  return view?.code ? 'Enter this code on GitHub’s sign-in page, then approve GitHub CLI:' : 'Starting GitHub CLI’s sign-in…';
}
