// The GitHub accounts the user's own GitHub CLI is signed in to, read and
// changed only through gh itself: status, a web sign-in the user finishes
// in their browser, switching the active account and signing out on this
// computer. Nothing here calls GitHub, changes an account on GitHub or
// reads a token; a sign-out removes only gh's local copy of the sign-in.
import { spawn } from 'node:child_process';
import { ghEnv, ghStatus, redact, runGh } from './gh-cli.js';

export const GITHUB_HOST = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
export const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
export const DEFAULT_HOST = 'github.com';
const SIGN_IN_TIMEOUT_MS = 15 * 60_000;
const MAX_ACCOUNTS = 40;
const text = (value, limit) => (typeof value === 'string' ? redact(value).trim().slice(0, limit) : '');

function account(fields) {
  // Check complete names. Truncating a malformed identity could select
  // another account when the user later switches or signs out.
  const host = typeof fields.host === 'string' ? fields.host.trim().toLowerCase() : '';
  const login = typeof fields.login === 'string' ? fields.login.trim() : '';
  if (!GITHUB_HOST.test(host) || !GITHUB_LOGIN.test(login)) return null;
  const scopes = (Array.isArray(fields.scopes) ? fields.scopes : String(fields.scopes ?? '').split(','))
    .map(scope => text(String(scope).replace(/'/g, ''), 60)).filter(Boolean).slice(0, 40);
  return { host, login, active: fields.active === true, ok: fields.ok === true, source: text(fields.source, 40),
    protocol: text(fields.protocol, 10), scopes, problem: fields.ok === true ? '' : text(fields.problem, 300) || 'This sign-in no longer works.' };
}

// `gh auth status --json hosts` (gh 2.6x and later).
export function parseStatusJson(stdout) {
  let data;
  try { data = JSON.parse(stdout); } catch { return null; }
  if (!data || typeof data.hosts !== 'object' || data.hosts === null) return null;
  return Object.values(data.hosts).flatMap(list => (Array.isArray(list) ? list : [])).map(entry => account({
    host: entry?.host, login: entry?.login, active: entry?.active === true, ok: entry?.state === 'success',
    source: entry?.tokenSource, protocol: entry?.gitProtocol, scopes: entry?.scopes, problem: entry?.error,
  })).filter(Boolean).slice(0, MAX_ACCOUNTS);
}

// The text `gh auth status` prints, for a gh too old for --json. The token
// line is never read.
export function parseStatusText(output) {
  const accounts = [];
  let current = null;
  for (const raw of String(output ?? '').split(/\r?\n/)) {
    const line = raw.trim();
    const signedIn = /Logged in to (\S+) (?:account|as) (\S+) \(([^)]*)\)/.exec(line);
    const failed = /Failed to log in to (\S+) (?:account|using token) ?(\S*)(?: \(([^)]*)\))?/.exec(line);
    if (signedIn || failed) {
      const [, host, login, source] = signedIn || failed;
      current = { host, login, source, ok: Boolean(signedIn), active: false, scopes: '', protocol: '', problem: '' };
      accounts.push(current);
    } else if (current && /^- Active account: true/.test(line)) current.active = true;
    else if (current && /^- Git operations protocol: /.test(line)) current.protocol = line.slice(line.indexOf(':') + 1).trim();
    else if (current && /^- Token scopes: /.test(line)) current.scopes = line.slice(line.indexOf(':') + 1);
    else if (current && !current.ok && !current.problem && /^- /.test(line) && !/^- (Active account|Git operations protocol|Token)/.test(line)) current.problem = line.slice(2);
  }
  return accounts.map(account).filter(Boolean).slice(0, MAX_ACCOUNTS);
}

const NOT_SIGNED_IN = /not logged in(to)? (to )?any/i;

// { installed, accounts, problem }: what gh says, read-only.
export async function readAccounts({ status = ghStatus, run = runGh } = {}) {
  const gh = status();
  if (!gh.installed) return { installed: false, accounts: [], problem: gh.problem };
  const json = await run(gh.path, ['auth', 'status', '--json', 'hosts']);
  const fromJson = json.code === 0 ? parseStatusJson(json.stdout) : null;
  if (fromJson) return { installed: true, accounts: fromJson, problem: '' };
  const plain = await run(gh.path, ['auth', 'status']);
  const output = `${plain.stdout}\n${plain.stderr}`;
  const accounts = parseStatusText(output);
  const problem = accounts.length || NOT_SIGNED_IN.test(output) ? '' : text(plain.stderr || plain.stdout, 300);
  return { installed: true, accounts, problem };
}

// Checked { host, login } of an account gh already knows.
export function accountTarget(host, login) {
  if (typeof host !== 'string' || !GITHUB_HOST.test(host) || typeof login !== 'string' || !GITHUB_LOGIN.test(login)) throw new Error('Invalid GitHub account.');
  return { host, login };
}

// What gh prints while a web sign-in waits: the one-time code and the page.
// "First copy your one-time code: ABCD-1234", or in newer gh "One-time code
// (ABCD-1234) copied to clipboard".
export function signInPrompt(output) {
  const code = /one-time code(?::\s*|\s*\()([A-Z0-9]{4}-[A-Z0-9]{4})/i.exec(output)?.[1] ?? null;
  const url = output.includes('https://github.com/login/device') ? 'https://github.com/login/device' : null;
  return { code, url };
}

// The sign-in, switch and sign-out, plus a cached status for the page.
export function createGitHubAccounts({ status = ghStatus, run = runGh, launch = spawn, env = process.env } = {}) {
  let snapshot = null;     // the last readAccounts() result
  let reading = null;      // its promise while gh runs
  let attempt = null;      // { child, code, url, cancelled } while a sign-in waits
  let error = '';

  let changing = null;

  // A sign-in can finish while an older status check is still pending.
  // Only the latest request may publish its result.
  function refresh(force = false) {
    if (reading && !force) return reading;
    const current = readAccounts({ status, run }).catch(problem => ({
      installed: true, accounts: snapshot?.accounts ?? [], problem: text(problem?.message, 300) || 'GitHub CLI could not check your accounts.',
    })).then(result => {
      if (reading === current) { snapshot = result; reading = null; }
      return result;
    });
    reading = current;
    return current;
  }

  const plain = () => ({
    installed: snapshot?.installed ?? true, accounts: snapshot?.accounts ?? [], problem: snapshot?.problem ?? '',
    phase: attempt && !attempt.cancelled ? 'signing-in' : 'idle', code: attempt?.cancelled ? null : attempt?.code ?? null, url: attempt?.cancelled ? null : attempt?.url ?? null, error: text(error, 600),
  });

  // While a sign-in waits gh is not asked again: the page polls this.
  async function view() {
    if (changing) return changing;
    if (!attempt) await refresh();
    return plain();
  }

  function signIn() {
    if (changing) throw new Error('A GitHub account change is in progress.');
    if (attempt) throw new Error('A GitHub sign-in is already waiting to be finished.');
    const gh = status();
    if (!gh.installed) throw new Error(gh.problem);
    error = '';
    const child = launch(gh.path, ['auth', 'login', '--hostname', DEFAULT_HOST, '--web', '--clipboard=false'],
      { env: ghEnv(env), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const current = attempt = { child, code: null, url: null, cancelled: false };
    let output = '';
    const read = chunk => {
      output = (output + redact(chunk)).slice(-8000);
      const prompt = signInPrompt(output);
      current.code ??= prompt.code;
      current.url ??= prompt.url ?? (prompt.code ? `https://${DEFAULT_HOST}/login/device` : null);
    };
    child.stdout?.setEncoding('utf8').on('data', read);
    child.stderr?.setEncoding('utf8').on('data', read);
    const timer = current.timer = setTimeout(() => { error = 'The GitHub sign-in took too long and was stopped.'; child.kill(); }, SIGN_IN_TIMEOUT_MS);
    const finish = code => {
      clearTimeout(timer);
      if (attempt !== current) return;
      attempt = null;
      if (!current.cancelled && code !== 0 && !error) {
        error = /unknown flag.*clipboard/i.test(output)
          ? 'Update GitHub CLI or sign in with gh auth login in your terminal.'
          : 'The GitHub sign-in did not finish. Try again or check gh auth status in your terminal.';
      }
      refresh(true);
    };
    child.on('error', problem => { error = `GitHub CLI could not be started: ${text(problem?.message, 300)}`; finish(-1); });
    child.on('close', finish);
    return plain();
  }

  function cancelSignIn() {
    if (attempt && !attempt.cancelled) { attempt.cancelled = true; attempt.child.kill(); }
    return plain();
  }

  // Do not start another status check when the pending child exits.
  function dispose() {
    const current = attempt;
    if (!current) return;
    attempt = null;
    clearTimeout(current.timer);
    if (!current.cancelled) current.child.kill();
  }

  async function applyChange(action, { host, login }) {
    const gh = status();
    if (!gh.installed) throw new Error(gh.problem);
    error = '';
    const { accounts, problem } = await refresh();
    if (problem) throw new Error(problem);
    const target = accounts.find(item => item.host === host && item.login === login);
    if (!target) throw new Error('That GitHub account is no longer listed. Check your accounts again.');
    if (/_TOKEN$/.test(target.source)) throw new Error('This GitHub account is set by an environment variable.');
    const result = await run(gh.path, ['auth', action, '--hostname', host, '--user', login]);
    if (result.code !== 0) error = text(result.stderr || result.stdout, 400) ||
      (action === 'switch' ? 'GitHub CLI could not switch accounts.' : 'GitHub CLI could not sign out.');
    await refresh(true);
    return plain();
  }

  // One change at a time across the desktop bridge and the CLI's shared store.
  async function change(action, host, login) {
    const target = accountTarget(host, login);
    if (attempt || changing) throw new Error('A GitHub account change is in progress.');
    changing = applyChange(action, target).finally(() => { changing = null; });
    return changing;
  }

  const switchAccount = (host, login) => change('switch', host, login);
  const signOut = (host, login) => change('logout', host, login);

  return { view, signIn, cancelSignIn, switchAccount, signOut, dispose };
}
