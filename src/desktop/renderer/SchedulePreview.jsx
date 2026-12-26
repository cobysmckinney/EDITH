// The task editor's preview of a schedule before it is saved: the next
// times on this computer's clock and what each run will be like. It runs
// nothing and calls no model (schedule-preview-view.js); Run now stays in
// the task's row.
import React, { useEffect, useMemo, useState } from 'react';
import { useMinute } from './ui.jsx';
import { previewTimes, previewFacts, previewStateText } from './schedule-preview-view.js';

const api = window.orion;

// The signed-in Microsoft 365 account, read once from the Accounts view
// (a read: it neither signs in nor renews). null while unknown or unreadable.
function useMicrosoftAccount(skip) {
  const [microsoft, setMicrosoft] = useState(null);
  useEffect(() => {
    if (skip || !api?.connections?.status) return undefined;
    let current = true;
    api.connections.status().then(view => { if (current) setMicrosoft(view?.microsoft ?? null); }, () => {});
    return () => { current = false; };
  }, [skip]);
  return microsoft;
}

// spec: the schedule the form says now; item: the task being edited, or
// null; owner: its bot; host: the Bots page's view ({ scheduler, background }).
export function SchedulePreview({ spec, item = null, owner = null, approvalMode = 'auto', direct = false, host = null, showAccount = false }) {
  const now = useMinute();
  const microsoft = useMicrosoftAccount(direct);
  const times = useMemo(() => previewTimes(spec, item, now), [spec, item, now]);
  const facts = useMemo(() => previewFacts({ owner, item, approvalMode, scheduler: host?.scheduler, background: host?.background, microsoft, direct }),
    [owner, item, approvalMode, host, microsoft, direct]);
  if (times.error) return <p className="page-warning" role="status">{times.error}</p>;
  if (!times.runs.length) return null;
  const state = previewStateText({ item, scheduler: host?.scheduler, spec });
  return <section className="schedule-preview" aria-labelledby="schedule-preview-title">
    <h3 id="schedule-preview-title">Next {times.runs.length === 1 ? 'time' : `${times.runs.length} times`}</h3>
    {state && <p className="schedule-preview-state">{state}</p>}
    <ol className="schedule-preview-times" aria-live="polite">
      {times.runs.map(run => <li key={run.at}>
        <time dateTime={run.iso}>{run.text}</time>
        {run.note && <span className="schedule-preview-clock">{run.note}</span>}
      </li>)}
    </ol>
    <details open={facts.some(fact => fact.tone === 'warning')}>
      <summary>Account, approvals and timing{showAccount && microsoft?.signedIn && microsoft.account?.username ? ` · ${microsoft.account.username}` : ''}</summary>
      <dl className="schedule-preview-facts">
        {facts.map(fact => <div key={fact.id} className={fact.tone === 'warning' ? 'is-warning' : undefined} data-fact={fact.id}>
          <dt>{fact.label}</dt><dd>{fact.text}</dd>
        </div>)}
      </dl>
    </details>
  </section>;
}
