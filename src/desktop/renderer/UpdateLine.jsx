import React, { useState } from 'react';
import { CloseButton, IconButton } from './Icons.jsx';
import { Button, useMinute } from './ui.jsx';
import { readSnooze, snoozeFor, updateLine } from './updates-view.js';
import { readStoredText, writeStoredText } from './stored-flag.js';

export const UPDATE_SNOOZE_KEY = 'orion.updateSnooze';

// One update line at the foot of the sidebar (#736, board M7), in place of
// the bar above the conversation: a release ready to start (Restart), one
// an administrator needs to install (Install…), or that install under way.
// It never takes the keyboard: nothing here calls focus() or autoFocus, and
// it is a polite status. × hides it for three days; after two days it turns
// amber, after seven it keeps no ×. With a window open Orion restarts
// only on a click (decision D4).
// now and snooze: for tests; otherwise the clock and the stored snooze.
export function UpdateLine({ view, onExpand, restart, install, working, restarting, now: fixedNow, snooze: fixedSnooze }) {
  const clock = useMinute();
  const [snooze, setSnooze] = useState(() => fixedSnooze ?? readSnooze(readStoredText(UPDATE_SNOOZE_KEY)));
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
  const className = `update-line${line.level > 0 ? ' insist' : ''}${line.state === 'installing' ? ' working' : ''}`;
  return <div id="update-line" className={className} role="status" data-state={line.state} data-level={line.level}>
    <span className="update-line-text vstack">{line.title}<small>{line.detail}</small>
      {line.state === 'installing' && line.percent !== null && <span className="update-line-meter" aria-hidden="true"><span style={{ width: `${line.percent}%` }} /></span>}
    </span>
    {line.state === 'ready' && <Button variant="primary" small onClick={restart} disabled={working}>{restarting ? 'Restarting…' : 'Restart'}</Button>}
    {line.state === 'needs-admin' && <Button small onClick={install} disabled={working}>Install…</Button>}
    {line.dismissible && <CloseButton className="update-line-dismiss" label="Remind me in 3 days" onClick={dismiss} />}
  </div>;
}
