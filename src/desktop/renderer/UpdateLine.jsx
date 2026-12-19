import React, { useState } from 'react';
import { CloseButton, IconButton } from './Icons.jsx';
import { useMinute } from './ui.jsx';
import { readSnooze, snoozeFor, updateLine } from './updates-view.js';
import { readStoredText, writeStoredText } from './stored-flag.js';

const api = window.wingman;

export const UPDATE_SNOOZE_KEY = 'wingman.updateSnooze';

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
export function UpdateLine({ view, onExpand, onStatus, onError, onBeforeRestart, now: fixedNow, snooze: fixedSnooze }) {
  const clock = useMinute();
  const [snooze, setSnooze] = useState(() => fixedSnooze ?? readSnooze(readStoredText(UPDATE_SNOOZE_KEY)));
  const [busy, setBusy] = useState(false);
  const now = fixedNow ?? clock;
  const line = updateLine(view, { now, snooze });
  if (!line) return null;
  if (onExpand) return <div className="update-compact" role="status">
    <IconButton icon="download" label={`${line.title}. ${line.detail}. Show update`} onClick={onExpand} />
  </div>;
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
    {line.dismissible && <CloseButton className="update-line-dismiss" label="Remind me in 3 days" onClick={dismiss} />}
  </div>;
}
