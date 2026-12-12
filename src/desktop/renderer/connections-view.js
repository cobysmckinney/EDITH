// Pure view logic for Settings, Connections, kept out of JSX so it can be tested in Node.

export const CLOUD_LABELS = {
  Global: 'Microsoft 365 (commercial)',
  USGov: 'US Government (GCC High)',
  USGovDoD: 'US Government (DoD)',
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

// What the sign-in lets Wingman do, in plain words: "Wingman can read your mail;
// send mail as you." Falls back to the permission names, and to nothing when
// neither is known.
export function abilitiesNote(account) {
  const list = value => (Array.isArray(value) ? value.map(text).filter(Boolean) : []);
  const abilities = list(account?.abilities);
  const phrases = abilities.length ? abilities : list(account?.permissions);
  return phrases.length ? `Wingman can ${phrases.join('; ')}.` : '';
}

// One sentence about the periodic refresh and when it last worked.
export function refreshNote(view) {
  const hours = Number(view?.refreshHours);
  const every = Number.isFinite(hours) && hours > 0 ? `every ${hours === 1 ? 'hour' : `${hours} hours`}` : 'regularly';
  const last = clockTime(view?.refreshedAt);
  return `Wingman renews this sign-in ${every} while it is running${last ? `. Last renewed ${last}.` : ' and before each use.'}`;
}

// What to tell the user while a sign-in waits.
export function waitingText(view) {
  if (view?.phase === 'signing-in-chat') return 'A sign-in started in a chat is waiting in your browser. Finish it there, or stop that chat.';
  if (view?.method === 'device_code') return view.code?.userCode ? 'Enter this code on the Microsoft sign-in page, on any device:' : 'Getting a code from Microsoft…';
  return 'Finish signing in in your browser. Wingman is waiting.';
}

export const storageNote = view => (view?.saved
  ? 'The sign-in is saved encrypted for your account on this computer and stays after a restart.'
  : 'On this computer the sign-in is kept only until Wingman closes.');
