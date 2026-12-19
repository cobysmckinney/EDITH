import React, { useCallback, useEffect, useState } from 'react';
import { Icon } from './Icons.jsx';
import { useSubmission } from './EditorForm.jsx';
import { LoadError } from './LoadError.jsx';
import { Button, FormError, SettingsGroup, SettingRow, SettingSelect, ConfirmButton, Toggle, CopyButton, useLatest, useLoader, usePoll } from './ui.jsx';
import { CLOUD_LABELS, GH_INSTALL_URL, SIGN_IN_DEFAULTS, abilitiesNote, accountLabel, accountSummary, cloudLabel, connectionState, githubAccountNote, githubAccounts,
  githubFromEnvironment, githubScopes, githubState, githubWaitingText, isBusy, isGitHubBusy, refreshNote, signInOptionsChanged, signInRequest, waitingText } from './connections-view.js';

const api = window.orion;
const POLL_MS = 700;

// The choices for a new sign-in: which cloud, and the rarely needed extras.
// options ({ tenant, grantedOnly }) are the page's: this form is not shown
// while a sign-in waits, and a failed or cancelled attempt must find them
// as they were left. "Only permissions already approved" is on by default:
// asking only for what the organization already approved avoids the
// "administrator must approve" page most work accounts show.
function SignInForm({ view, expired, options, onOptions, onSignIn }) {
  const [cloud, setCloud] = useState(view.cloud);
  // Open again when the form comes back with a changed option.
  const [optionsOpen] = useState(() => signInOptionsChanged(options));
  useEffect(() => { setCloud(view.cloud); }, [view.cloud]);
  const change = (key, value) => onOptions(previous => ({ ...previous, [key]: value }));
  const start = method => onSignIn(signInRequest(cloud, method, options));
  return <>
    <SettingSelect label="Cloud" setting="GRAPH_CLOUD" description="Where your organization's Microsoft 365 lives. A government account cannot sign in to the commercial cloud."
      value={cloud} onChange={setCloud} choices={view.clouds.map(name => [name, CLOUD_LABELS[name] ?? name])} />
    <details className="connection-options" open={optionsOpen}>
      <summary>More options</summary>
      <SettingRow label="Organization (tenant)" setting="GRAPH_TENANT" description="Only for a guest account in another organization: its tenant ID or domain.">
        <input value={options.tenant} onChange={event => change('tenant', event.target.value)} maxLength={253} placeholder="contoso.onmicrosoft.com" aria-label="Organization (tenant)" autoComplete="off" />
      </SettingRow>
      <Toggle label="Only permissions already approved" description="Asks only for permissions your organization has already approved, so no administrator approval is needed. Turn it off to ask for everything Orion can use."
        checked={options.grantedOnly} onChange={value => change('grantedOnly', value)} />
    </details>
    <div className="connection-block">
      <div className="update-row">
        <Button variant="primary" small className="connection-sign-in" onClick={() => start('browser')}>{expired ? 'Sign in again' : 'Sign in'}</Button>
        <Button variant="text" small onClick={() => start('device_code')}>Sign in with a code instead</Button>
      </div>
      <p className="settings-empty">Sign-in opens Microsoft's page in your browser, so your password, smart card and verification stay there.</p>
    </div>
  </>;
}

// A sign-in in progress: the browser, or a code to enter elsewhere.
function Waiting({ view, onCancel, onError }) {
  const code = view.method === 'device_code' ? view.code : null;
  return <div className="connection-block" role="status">
    <p className="update-progress inline-row subtext"><span className="spinner" /> {waitingText(view)}</p>
    {code?.userCode && <div className="update-row">
      <code className="connection-code">{code.userCode}</code>
      <CopyButton text={code.userCode} label="Copy code" className="outline-button small-button" onError={onError} resetMs={null} />
      {code.verificationUri && <Button small icon="arrow" onClick={() => api.openExternal(code.verificationUri).catch(onError)}> Open the sign-in page</Button>}
    </div>}
    {view.phase === 'signing-in' && <div className="update-row"><Button variant="text" small onClick={onCancel}>Cancel</Button></div>}
  </div>;
}

// Signed in: who, where, and the two things to do about it. What the
// sign-in lets Orion do is one click away.
function Connected({ view, onRefresh, onSignOut }) {
  const { account } = view;
  const abilities = abilitiesNote(account);
  return <div className="connection-block">
    <div className="connection-account">
      <div>
        <strong>{accountLabel(account)}</strong>
        <small>{accountSummary(view)}</small>
      </div>
      <span className="tag tag-sage">Connected</span>
    </div>
    <div className="update-row">
      <Button small onClick={onRefresh} disabled={view.phase === 'refreshing'}>
        {view.phase === 'refreshing' ? <><span className="spinner" /> Checking…</> : <><Icon name="arrow" size={14} /> Check now</>}
      </Button>
      <ConfirmButton className="text-button small-button" confirmLabel="Confirm sign out" onConfirm={onSignOut}>Sign out</ConfirmButton>
    </div>
    <p className="settings-empty">{refreshNote(view)}</p>
    {view.refreshError && <p className="form-error" role="alert">The last check could not reach Microsoft: {view.refreshError}</p>}
    {abilities && <details className="connection-options">
      <summary>What Orion can do with this sign-in</summary>
      <p className="settings-empty">{abilities}</p>
    </details>}
  </div>;
}

// Settings, Accounts, Microsoft 365: sign in and out, and see that the
// connection is being kept fresh.
function MicrosoftSettings({ onError }) {
  const [view, setView] = useState(null);
  const [signInOptions, setSignInOptions] = useState(SIGN_IN_DEFAULTS);
  const show = useCallback(next => setView(next.microsoft), []);
  const reportError = useLatest(onError);
  const load = useCallback(() => api.connections.status().then(show, error => reportError.current(error)), [show]);
  useEffect(() => { load(); }, [load]);
  usePoll(isBusy(view), load, POLL_MS);
  const act = request => request.then(show, error => { onError(error); load(); });
  const state = connectionState(view);

  return <SettingsGroup id="settings-connection-microsoft" title="Microsoft 365"
    description="Mail, calendar, contacts, To Do and OneDrive for your bots. Sending, deleting and sharing always ask you first.">
    {!view && <p className="settings-empty">Loading…</p>}
    {view && state === 'waiting' && <Waiting view={view} onCancel={() => act(api.connections.cancelSignIn())} onError={onError} />}
    {view && state === 'connected' && <Connected view={view} onRefresh={() => act(api.connections.refresh())} onSignOut={() => act(api.connections.signOut())} />}
    {view && state === 'expired' && <div className="connection-block">
      <div className="connection-account">
        <div><strong>{accountLabel(view.account)}</strong><small>{cloudLabel(view.account.cloud)}</small></div>
        <span className="tag tag-rose">Sign-in expired</span>
      </div>
      {view.problem && <p className="settings-empty">{view.problem}</p>}
    </div>}
    {view && state === 'none' && view.problem && <p className="settings-empty">{view.problem}</p>}
    {view && (state === 'none' || state === 'expired') && <SignInForm view={view} expired={state === 'expired'} options={signInOptions} onOptions={setSignInOptions} onSignIn={options => act(api.connections.signIn(options))} />}
    {view && state === 'expired' && <div className="update-row">
      <ConfirmButton className="text-button small-button" confirmLabel="Confirm sign out" onConfirm={() => act(api.connections.signOut())}>Remove this sign-in</ConfirmButton>
    </div>}
    {view && <FormError>{view.error}</FormError>}
  </SettingsGroup>;
}

// One account GitHub CLI is signed in to, with what can be done about it.
function GitHubAccount({ account, onSwitch, onSignOut, disabled }) {
  const scopes = githubScopes(account);
  const fixed = githubFromEnvironment(account);
  return <div className="connection-block">
    <div className="connection-account">
      <div>
        <strong>{account.login}</strong>
        <small>{githubAccountNote(account)}</small>
      </div>
      {!account.ok ? <span className="tag tag-rose">Not working</span> : account.active ? <span className="tag tag-sage">Active</span> : null}
    </div>
    {!account.ok && account.problem && <p className="settings-empty">{account.problem}</p>}
    {scopes && <details className="connection-options">
      <summary>Permissions</summary>
      <p className="settings-empty">{scopes}</p>
    </details>}
    {fixed
      ? <p className="settings-empty">Set by an environment variable, so GitHub CLI cannot switch or remove it here.</p>
      : <div className="update-row">
        {!account.active && account.ok && <Button small disabled={disabled} onClick={onSwitch}>Use this account</Button>}
        <ConfirmButton className="text-button small-button" confirmLabel="Confirm sign out" disabled={disabled} onConfirm={onSignOut}>Sign out on this computer</ConfirmButton>
      </div>}
  </div>;
}

// Settings, Accounts, GitHub: the accounts of the user's own GitHub CLI.
// Signing in happens on GitHub's page in the browser; Orion never sees a token.
function GitHubSettings({ onError }) {
  const request = useLoader(() => api.connections.github.status());
  const { data: view, reload, setData } = request;
  const { run: act, saving } = useSubmission(async change => setData(await change()), error => {
    onError(error);
    reload();
  });
  usePoll(!saving && isGitHubBusy(view), reload, POLL_MS);
  const state = githubState(view);
  const openPage = url => api.openExternal(url).catch(onError);

  return <SettingsGroup id="settings-connection-github" title="GitHub"
    description={state === 'signed-in' ? 'Bots and your terminal share the active GitHub CLI account.' : 'Connect through GitHub CLI (gh). Your sign-in stays with gh.'}>
    <LoadError request={request} label="GitHub accounts" loading />
    {state === 'missing' && <div className="connection-block">
      <p className="settings-empty">{view.problem}</p>
      <div className="update-row">
        <Button small icon="arrow" onClick={() => openPage(GH_INSTALL_URL)}> Get GitHub CLI</Button>
        <Button variant="text" small disabled={saving} onClick={reload}>Check again</Button>
      </div>
    </div>}
    {state === 'waiting' && <div className="connection-block" role="status">
      <p className="update-progress inline-row subtext"><span className="spinner" /> {githubWaitingText(view)}</p>
      {view.code && <div className="update-row">
        <code className="connection-code">{view.code}</code>
        <CopyButton text={view.code} label="Copy code" className="outline-button small-button" onError={onError} resetMs={null} />
        {view.url && <Button small icon="arrow" onClick={() => openPage(view.url)}> Open the sign-in page</Button>}
      </div>}
      <div className="update-row"><Button variant="text" small disabled={saving} onClick={() => act(api.connections.github.cancelSignIn)}>Cancel</Button></div>
    </div>}
    {state !== 'waiting' && githubAccounts(view).map(account => <GitHubAccount key={`${account.host}/${account.login}`} account={account} disabled={saving}
      onSwitch={() => act(() => api.connections.github.switchAccount(account.host, account.login))}
      onSignOut={() => act(() => api.connections.github.signOut(account.host, account.login))} />)}
    {view && (state === 'none' || state === 'signed-in') && <div className="connection-block">
      {view.problem && <p className="settings-empty">{view.problem}</p>}
      <div className="update-row">
        <Button variant={state === 'none' ? 'primary' : 'outline'} small disabled={saving} onClick={() => act(api.connections.github.signIn)}>
          {state === 'none' ? 'Sign in to GitHub' : 'Add another account'}
        </Button>
        <Button variant="text" small disabled={saving} onClick={reload}>Check again</Button>
      </div>
      {state === 'none' && <p className="settings-empty">Sign-in opens GitHub’s page in your browser, so your password and two-factor check stay there.</p>}
    </div>}
    {view && <FormError>{view.error}</FormError>}
  </SettingsGroup>;
}

// Settings, Accounts: the services bots act on for you.
export function ConnectionsSettings({ onError }) {
  return <>
    <MicrosoftSettings onError={onError} />
    <GitHubSettings onError={onError} />
  </>;
}
