import React, { useState } from 'react';
import { fallbackHeadline, updateBar } from './updates-view.js';
import { Icon } from './Icons.jsx';

const api = window.wingman;

// The update bar (updates-view.js updateBar): a downloaded update ready to
// start, one that needs an administrator to install it, or that install
// under way. Restarting keeps working chats going in the background; they
// open in the new window when their tasks end. The sidebar's update line
// replaces it in a later release (#736).
export function UpdateBar({ view, onStatus, onError }) {
  const [hidden, setHidden] = useState('');
  const [busy, setBusy] = useState(false);
  const bar = updateBar(view);
  if (!bar || hidden === bar.key) return null;
  const restart = () => { setBusy(true); api.updates.restart().catch(error => { setBusy(false); onError(error); }); };
  // Windows asks first; the view follows the install's progress.
  const install = () => { setBusy(true); api.updates.install().then(onStatus, onError).finally(() => setBusy(false)); };
  const later = <button type="button" className="icon-button" onClick={() => setHidden(bar.key)} aria-label="Later">×</button>;
  if (bar.state === 'installing') {
    return <div className="update-ready-bar is-admin" role="status">
      <span><strong>{bar.title}</strong> {bar.detail}</span>
      {bar.percent !== null && <progress className="update-bar-progress" max="100" value={bar.percent} aria-label="Update progress" />}
    </div>;
  }
  if (bar.state === 'needs-admin') {
    return <div className="update-ready-bar is-admin" role="status">
      <span><strong>{bar.title}</strong> {bar.detail}</span>
      <button type="button" className="outline-button small-button" onClick={install} disabled={busy}><Icon name="shield" size={14} /> Install…</button>
      {later}
    </div>;
  }
  return <div className="update-ready-bar" role="status">
    <span><strong>{bar.title}</strong> {bar.detail}</span>
    <button type="button" className="primary-button small-button" onClick={restart} disabled={busy}>{busy ? 'Restarting…' : 'Restart to update'}</button>
    {later}
  </div>;
}

// The active release did not start, so the boot guard started this one
// (src/update/boot-guard.js). Shown once; Try again starts that release.
export function FallbackBar({ view, onError }) {
  const [restarting, setRestarting] = useState(false);
  if (!view?.fallback?.notice) return null;
  const retry = () => { setRestarting(true); api.updates.retry().catch(error => { setRestarting(false); onError(error); }); };
  const dismiss = () => { api.updates.dismissFallback().catch(onError); };
  return <div className="update-ready-bar is-fallback" role="status">
    <span><strong>{fallbackHeadline(view)}.</strong> It starts again when a newer release is installed.</span>
    <button type="button" className="primary-button small-button" onClick={retry} disabled={restarting}>{restarting ? 'Restarting…' : 'Try again'}</button>
    <button type="button" className="icon-button" onClick={dismiss} aria-label="Close">×</button>
  </div>;
}
