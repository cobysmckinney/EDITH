import React, { useState } from 'react';
import { fallbackHeadline, releaseName } from './updates-view.js';

const api = window.edith;

// A downloaded update, ready to start. Restarting keeps working chats going
// in the background; they open in the new window when their tasks end.
export function UpdateReadyBar({ view, onError }) {
  const [hidden, setHidden] = useState('');
  const [restarting, setRestarting] = useState(false);
  const ready = view?.ready;
  if (!ready || hidden === ready.commit) return null;
  const restart = () => { setRestarting(true); api.updates.restart().catch(error => { setRestarting(false); onError(error); }); };
  return <div className="update-ready-bar" role="status">
    <span><strong>{releaseName(ready)} is ready.</strong> Restart to use it; running tasks keep going and open here when they finish.</span>
    <button type="button" className="primary-button small-button" onClick={restart} disabled={restarting}>{restarting ? 'Restarting…' : 'Restart to update'}</button>
    <button type="button" className="icon-button" onClick={() => setHidden(ready.commit)} aria-label="Later">×</button>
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
