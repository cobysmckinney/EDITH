import React, { useCallback, useEffect, useState } from 'react';
import { Icon } from './Icons.jsx';
import { SettingsGroup, SettingRow, ConfirmButton, Toggle, CopyButton, useLatest, usePoll } from './ui.jsx';
import { CLOUD_LABELS, SIGN_IN_DEFAULTS, abilitiesNote, accountLabel, cloudLabel, connectionState, isBusy, refreshNote, signInOptionsChanged, signInRequest, storageNote, waitingText } from './connections-view.js';

const api = window.wingman;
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
    <SettingRow label="Cloud" setting="GRAPH_CLOUD" description="Where your organization's Microsoft 365 lives. A government account cannot sign in to the commercial cloud.">
      <select value={cloud} onChange={event => setCloud(event.target.value)} aria-label="Cloud">
        {view.clouds.map(name => <option key={name} value={name}>{CLOUD_LABELS[name] ?? name}</option>)}
      </select>
    </SettingRow>
    <details className="connection-options" open={optionsOpen}>
      <summary>More options</summary>
      <SettingRow label="Organization (tenant)" setting="GRAPH_TENANT" description="Only for a guest account in another organization: its tenant ID or domain.">
        <input value={options.tenant} onChange={event => change('tenant', event.target.value)} maxLength={253} placeholder="contoso.onmicrosoft.com" aria-label="Organization (tenant)" autoComplete="off" />
      </SettingRow>
      <Toggle label="Only permissions already approved" description="Asks only for permissions your organization has already approved, so no administrator approval is needed. Turn it off to ask for everything Wingman can use."
        checked={options.grantedOnly} onChange={value => change('grantedOnly', value)} />
    </details>
    <div className="connection-block">
      <div className="update-row">
        <button type="button" className="primary-button small-button connection-sign-in" onClick={() => start('browser')}>{expired ? 'Sign in again' : 'Sign in'}</button>
        <button type="button" className="text-button small-button" onClick={() => start('device_code')}>Sign in with a code instead</button>
      </div>
      <p className="settings-empty">Sign-in opens Microsoft's page in your browser, so your password, smart card and verification stay there.</p>
    </div>
  </>;
}

// A sign-in in progress: the browser, or a code to enter elsewhere.
function Waiting({ view, onCancel, onError }) {
  const code = view.method === 'device_code' ? view.code : null;
  return <div className="connection-block" role="status">
    <p className="update-progress"><span className="spinner" /> {waitingText(view)}</p>
    {code?.userCode && <div className="update-row">
      <code className="connection-code">{code.userCode}</code>
      <CopyButton text={code.userCode} label="Copy code" className="outline-button small-button" onError={onError} resetMs={null} />
      {code.verificationUri && <button type="button" className="outline-button small-button" onClick={() => api.openExternal(code.verificationUri).catch(onError)}>
        <Icon name="arrow" size={14} /> Open the sign-in page</button>}
    </div>}
    {view.phase === 'signing-in' && <div className="update-row"><button type="button" className="text-button small-button" onClick={onCancel}>Cancel</button></div>}
  </div>;
}

function Connected({ view, onRefresh, onSignOut }) {
  const { account } = view;
  return <>
    <div className="connection-block">
      <div className="connection-account">
        <div>
          <strong>{accountLabel(account)}</strong>
          <small>{cloudLabel(account.cloud)}</small>
        </div>
        <span className="tag tag-sage">Connected</span>
      </div>
      {abilitiesNote(account) && <p className="settings-empty">{abilitiesNote(account)}</p>}
      <p className="settings-empty">{storageNote(view)}</p>
    </div>
    <div className="connection-block">
      <div className="update-row">
        <button type="button" className="outline-button small-button" onClick={onRefresh} disabled={view.phase === 'refreshing'}>
          {view.phase === 'refreshing' ? <><span className="spinner" /> Checking…</> : <><Icon name="arrow" size={14} /> Check now</>}
        </button>
        <small className="settings-empty">{refreshNote(view)}</small>
      </div>
      {view.refreshError && <p className="form-error" role="alert">The last check could not reach Microsoft: {view.refreshError}</p>}
    </div>
    <div className="update-row">
      <ConfirmButton className="text-button small-button" confirmLabel="Confirm sign out" onConfirm={onSignOut}>Sign out</ConfirmButton>
    </div>
  </>;
}

// Settings, Accounts: sign in to and out of Microsoft 365, and see that
// the connection is being kept fresh.
export function ConnectionsSettings({ onError }) {
  const [view, setView] = useState(null);
  const [signInOptions, setSignInOptions] = useState(SIGN_IN_DEFAULTS);
  const show = useCallback(next => setView(next.microsoft), []);
  const reportError = useLatest(onError);
  const load = useCallback(() => api.connections.status().then(show, error => reportError.current(error)), [show]);
  useEffect(() => { load(); }, [load]);
  const busy = isBusy(view);
  usePoll(busy, load, POLL_MS);
  if (!view) return <p className="page-note">Loading connections…</p>;
  const act = request => request.then(show, error => { onError(error); load(); });
  const state = connectionState(view);

  return <SettingsGroup id="settings-connection-microsoft" title="Microsoft 365"
    description="Lets Wingman read and work with your mail, calendar, contacts, To Do tasks and OneDrive. Sending, deleting and sharing always ask you first.">
    {state === 'waiting' && <Waiting view={view} onCancel={() => act(api.connections.cancelSignIn())} onError={onError} />}
    {state === 'connected' && <Connected view={view} onRefresh={() => act(api.connections.refresh())} onSignOut={() => act(api.connections.signOut())} />}
    {state === 'expired' && <div className="connection-block">
      <div className="connection-account">
        <div><strong>{accountLabel(view.account)}</strong><small>{cloudLabel(view.account.cloud)}</small></div>
        <span className="tag tag-rose">Sign-in expired</span>
      </div>
      {view.problem && <p className="settings-empty">{view.problem}</p>}
    </div>}
    {state === 'none' && view.problem && <p className="settings-empty">{view.problem}</p>}
    {(state === 'none' || state === 'expired') && <SignInForm view={view} expired={state === 'expired'} options={signInOptions} onOptions={setSignInOptions} onSignIn={options => act(api.connections.signIn(options))} />}
    {state === 'expired' && <div className="update-row">
      <ConfirmButton className="text-button small-button" confirmLabel="Confirm sign out" onConfirm={() => act(api.connections.signOut())}>Remove this sign-in</ConfirmButton>
    </div>}
    {view.error && <p className="form-error" role="alert">{view.error}</p>}
  </SettingsGroup>;
}
