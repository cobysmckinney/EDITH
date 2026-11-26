import React, { useCallback, useEffect, useState } from 'react';
import { Icon } from './Icons.jsx';
import { SettingsGroup, SettingRow, ConfirmButton, Toggle } from './ui.jsx';
import { copyText } from './clipboard.js';
import { CLOUD_LABELS, accountLabel, cloudLabel, connectionState, isBusy, refreshNote, storageNote, waitingText } from './connections-view.js';

const api = window.edith;
const POLL_MS = 700;

// The choices for a new sign-in: which cloud, and the rarely needed extras.
function SignInForm({ view, expired, onSignIn }) {
  const [cloud, setCloud] = useState(view.cloud);
  const [tenant, setTenant] = useState('');
  const [grantedOnly, setGrantedOnly] = useState(false);
  useEffect(() => { setCloud(view.cloud); }, [view.cloud]);
  const start = method => onSignIn({ cloud, method, grantedOnly, ...(tenant.trim() ? { tenant: tenant.trim() } : {}) });
  return <>
    <SettingRow label="Cloud" description="Where your organization's Microsoft 365 lives. A government account cannot sign in to the commercial cloud.">
      <select value={cloud} onChange={event => setCloud(event.target.value)} aria-label="Cloud">
        {view.clouds.map(name => <option key={name} value={name}>{CLOUD_LABELS[name] ?? name}</option>)}
      </select>
    </SettingRow>
    <details className="connection-options">
      <summary>More options</summary>
      <SettingRow label="Tenant" description="Only for a guest account in another organization: its tenant ID or domain.">
        <input value={tenant} onChange={event => setTenant(event.target.value)} maxLength={253} placeholder="contoso.onmicrosoft.com" aria-label="Tenant" autoComplete="off" />
      </SettingRow>
      <Toggle label="Only permissions already approved" description="Use this if the sign-in page says an administrator must approve."
        checked={grantedOnly} onChange={setGrantedOnly} />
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
  const [copied, setCopied] = useState(false);
  const code = view.method === 'device_code' ? view.code : null;
  const copy = () => copyText(code.userCode).then(() => setCopied(true), onError);
  return <div className="connection-block" role="status">
    <p className="update-progress"><span className="spinner" /> {waitingText(view)}</p>
    {code?.userCode && <div className="update-row">
      <code className="connection-code">{code.userCode}</code>
      <button type="button" className="outline-button small-button" onClick={copy}>{copied ? 'Copied' : 'Copy code'}</button>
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
      {account.permissions.length > 0 && <p className="settings-empty">Can use: {account.permissions.join(', ')}</p>}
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

// Settings, Connections: sign in to and out of Microsoft 365, and see that
// the connection is being kept fresh.
export function ConnectionsSettings({ onError }) {
  const [view, setView] = useState(null);
  const show = useCallback(next => setView(next.microsoft), []);
  const load = useCallback(() => api.connections.status().then(show, onError), [show, onError]);
  useEffect(() => { load(); }, [load]);
  const busy = isBusy(view);
  useEffect(() => {
    if (!busy) return undefined;
    const timer = setInterval(load, POLL_MS);
    return () => clearInterval(timer);
  }, [busy, load]);
  if (!view) return <p className="page-note">Loading connections…</p>;
  const act = request => request.then(show, error => { onError(error); load(); });
  const state = connectionState(view);

  return <SettingsGroup id="settings-connection-microsoft" title="Microsoft 365"
    description="Lets EDITH read and work with your mail, calendar, contacts, To Do tasks and OneDrive. Sending, deleting and sharing always ask you first.">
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
    {(state === 'none' || state === 'expired') && <SignInForm view={view} expired={state === 'expired'} onSignIn={options => act(api.connections.signIn(options))} />}
    {state === 'expired' && <div className="update-row">
      <ConfirmButton className="text-button small-button" confirmLabel="Confirm sign out" onConfirm={() => act(api.connections.signOut())}>Remove this sign-in</ConfirmButton>
    </div>}
    {view.error && <p className="form-error" role="alert">{view.error}</p>}
  </SettingsGroup>;
}
