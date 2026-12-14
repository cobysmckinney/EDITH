import React, { useState } from 'react';
import { fallbackHeadline } from './updates-view.js';

const api = window.wingman;

// The active release did not start, so the boot guard started this one
// (src/update/boot-guard.js). Shown once; Try again starts that release.
// The update line in the sidebar (UpdateLine.jsx) took over the update bar (#736).
export function FallbackBar({ view, onError, onBeforeRestart }) {
  const [restarting, setRestarting] = useState(false);
  if (!view?.fallback?.notice) return null;
  const retry = () => {
    setRestarting(true);
    let restore = null;
    try { restore = onBeforeRestart?.() ?? null; } catch { /* restart anyway */ }
    api.updates.retry(restore).catch(error => { setRestarting(false); onError(error); });
  };
  const dismiss = () => { api.updates.dismissFallback().catch(onError); };
  return <div className="update-ready-bar is-fallback" role="status">
    <span><strong>{fallbackHeadline(view)}.</strong> It starts again when a newer release is installed.</span>
    <button type="button" className="primary-button small-button" onClick={retry} disabled={restarting}>{restarting ? 'Restarting…' : 'Try again'}</button>
    <button type="button" className="icon-button" onClick={dismiss} aria-label="Close">×</button>
  </div>;
}
