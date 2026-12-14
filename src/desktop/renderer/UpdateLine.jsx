import React, { useEffect, useState } from 'react';
import { readSnooze, snoozeFor, updateLine } from './updates-view.js';
import { readStoredText, writeStoredText } from './stored-flag.js';

const api = window.wingman;

export const UPDATE_SNOOZE_KEY = 'wingman.updateSnooze';
// How often the line looks at the clock again: it grows more insistent by the day.
const CLOCK_MS = 60 * 60 * 1000;

// One update line at the foot of the sidebar (#736, board M7), in place of
// the bar above the conversation: a release ready to start (Restart), one
// an administrator needs to install (Install…), or that install under way.
// It never takes the keyboard: nothing here calls focus() or autoFocus, and
// it is a polite status. × hides it for three days; after two days it turns
// amber, after seven it keeps no ×. With a window open Wingman restarts
// only on a click (decision D4).
// view: the update view; onStatus(view) takes a view a request returned;
// onBeforeRestart() saves what the next window brings back and returns it
// for Restart to hand to main (restart-restore.js).
// now and snooze: for tests; otherwise the clock and the stored snooze.
export function UpdateLine({ view, onStatus, onError, onBeforeRestart, now: fixedNow, snooze: fixedSnooze }) {
  const [clock, setClock] = useState(() => Date.now());
  const [snooze, setSnooze] = useState(() => fixedSnooze ?? readSnooze(readStoredText(UPDATE_SNOOZE_KEY)));
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (fixedNow !== undefined) return undefined;
    const timer = setInterval(() => setClock(Date.now()), CLOCK_MS);
    return () => clearInterval(timer);
  }, []);
  const now = fixedNow ?? clock;
  const line = updateLine(view, { now, snooze });
  if (!line) return null;
  const dismiss = () => {
    const next = snoozeFor(line, Date.now());
    writeStoredText(UPDATE_SNOOZE_KEY, JSON.stringify(next));
    setSnooze(next);
  };
  const restart = () => {
    setBusy(true);
    let restore = null;
    try { restore = onBeforeRestart?.() ?? null; } catch { /* restart anyway */ }
    api.updates.restart(restore).catch(error => { setBusy(false); onError(error); });
  };
  // Windows asks first; the line follows the install's progress.
  const install = () => { setBusy(true); api.updates.install().then(onStatus, onError).finally(() => setBusy(false)); };
  const className = `update-line${line.level > 0 ? ' insist' : ''}${line.state === 'installing' ? ' working' : ''}`;
  return <div id="update-line" className={className} role="status" data-state={line.state} data-level={line.level}>
    <span className="update-line-text">{line.title}<small>{line.detail}</small>
      {line.state === 'installing' && line.percent !== null && <span className="update-line-meter" aria-hidden="true"><span style={{ width: `${line.percent}%` }} /></span>}
    </span>
    {line.state === 'ready' && <button type="button" className="primary-button small-button" onClick={restart} disabled={busy}>{busy ? 'Restarting…' : 'Restart'}</button>}
    {line.state === 'needs-admin' && <button type="button" className="outline-button small-button" onClick={install} disabled={busy}>Install…</button>}
    {line.dismissible && <button type="button" className="icon-button update-line-dismiss" onClick={dismiss} aria-label="Remind me in 3 days" title="Remind me in 3 days">×</button>}
  </div>;
}
