import React from 'react';
import { Button } from './ui.jsx';
import { CloseButton } from './Icons.jsx';
import { fallbackHeadline } from './updates-view.js';

// The active release did not start, so the boot guard started this one
// (src/update/boot-guard.js). Shown once; Try again starts that release.
// The update line in the sidebar (UpdateLine.jsx) took over the update bar (#736).
export function FallbackBar({ view, retry, dismiss, restarting, working }) {
  if (!view?.fallback?.notice) return null;
  return <div className="update-ready-bar wrap-row is-fallback" role="status">
    <span><strong>{fallbackHeadline(view)}.</strong> It starts again when a newer release is installed.</span>
    <Button variant="primary" small onClick={retry} disabled={working}>{restarting ? 'Restarting…' : 'Try again'}</Button>
    <CloseButton onClick={dismiss} />
  </div>;
}
