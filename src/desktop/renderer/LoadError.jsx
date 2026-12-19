import React from 'react';
import { useSubmission } from './EditorForm.jsx';
import { Button } from './ui.jsx';

// Reload just the read that failed. Never replay an edit or a saved action.
export function LoadError({ request, label, loading }) {
  const { run, saving } = useSubmission(request.reload);
  if (!request.error) return loading && !request.data ? <p className="page-note">Loading…</p> : null;
  return <div className="load-error spread" aria-busy={saving}>
    <span role="alert">Couldn’t {request.data ? 'refresh' : 'load'} {label}. {request.error}</span>
    <Button small onClick={() => run()} disabled={saving} aria-label={`Retry loading ${label}`}>{saving ? 'Retrying…' : 'Retry'}</Button>
  </div>;
}
