import React, { useEffect, useState } from 'react';
import { Icon } from './Icons.jsx';
import { PageHeader, Empty, useLoader, whenLabel } from './ui.jsx';
import {
  filterChanges, hostsOf, statusesOf, statusLabel, statusTone, rollbackRequestText, verifyRequestText,
  diffLines, historyLines, outcomeLines, STATUS_LABELS,
} from './changes-view.js';

const api = window.edith;

// Everything here is rendered as text: scripts, diffs and titles never
// become HTML. The page only reads records; verify and roll back are chat
// requests the user then approves.
function StatusBadge({ status }) {
  return <span className={`script-badge script-badge-${statusTone(status)}`}>{statusLabel(status)}</span>;
}

function Script({ label, text }) {
  if (!text) return null;
  return <>
    <h3 className="section-title">{label}</h3>
    <pre className="script-code" aria-label={label}><code>{text}</code></pre>
  </>;
}

function ChangeDiff({ diff }) {
  if (!diff) return <p className="page-note">No before → after diff yet: the change has not been applied with both snapshots.</p>;
  const lines = diffLines(diff);
  if (!diff.count && !lines.some(line => line.kind !== 'hunk')) return <p className="page-note">The after snapshot matches the before snapshot.</p>;
  return <pre className="script-code script-diff" aria-label="Before and after">
    {lines.map((line, index) => <span key={index} className={`diff-${line.kind}`}>{line.text}{'\n'}</span>)}
  </pre>;
}

function ChangeDetail({ id, onCompose, onError }) {
  const [detail, setDetail] = useState(null);
  useEffect(() => {
    let live = true;
    api.change(id).then(value => { if (live) setDetail(value); }, onError);
    return () => { live = false; };
  }, [id, onError]);
  if (!detail) return <div className="row-body"><p className="page-note">Loading…</p></div>;
  const outcome = outcomeLines(detail);
  return <div className="row-body">
    {detail.reason && <p className="page-note">{detail.reason}</p>}
    <p className="page-note">On {detail.host}{detail.requires_admin ? ' · needs administrator rights' : ''} · planned {whenLabel(detail.created_at)} · updated {whenLabel(detail.updated_at)}</p>
    <h3 className="section-title">Targets</h3>
    <ul className="change-targets">{(detail.targets ?? []).map((label, index) => <li key={index}>{label}</li>)}</ul>
    {outcome.length > 0 && <ul className="change-outcome">{outcome.map((line, index) => <li key={index}>{line}</li>)}</ul>}
    <h3 className="section-title">Before → after{detail.diff ? ` (${detail.diff.count} change${detail.diff.count === 1 ? '' : 's'})` : ''}</h3>
    <ChangeDiff diff={detail.diff} />
    <Script label="Apply script" text={detail.scripts?.apply} />
    <Script label="Verify script" text={detail.scripts?.verify} />
    {detail.scripts?.rollback
      ? <Script label="Rollback script" text={detail.scripts.rollback} />
      : <p className="page-note">Rollback restores every target from its before snapshot.</p>}
    <h3 className="section-title">History</h3>
    <pre className="script-code change-history">{historyLines(detail.history, whenLabel).join('\n')}</pre>
    <p className="page-note">Record: <code>{detail.record_path}</code></p>
    <div className="row-actions">
      {detail.can_rollback && <button type="button" className="primary-button small-button" onClick={() => onCompose(rollbackRequestText(detail))}>Ask EDITH to roll back</button>}
      {detail.can_verify && <button type="button" className="outline-button small-button" onClick={() => onCompose(verifyRequestText(detail))}>Ask EDITH to verify</button>}
      <button type="button" className="outline-button small-button" onClick={() => api.openChangeFolder(detail.id).catch(onError)}><Icon name="folder" size={14} /> Open record folder</button>
    </div>
  </div>;
}

function ChangeRow({ change, onCompose, onError }) {
  const [open, setOpen] = useState(false);
  return <div className="row">
    <button type="button" className="row-head" aria-expanded={open} onClick={() => setOpen(value => !value)}>
      <div className="row-main">
        <div className="row-title"><span>{change.title || change.id}</span> <StatusBadge status={change.status} /></div>
        <div className="row-sub">{change.id} · {change.host} · {whenLabel(change.updated_at || change.created_at)}</div>
        <div className="row-sub">{(change.targets ?? []).join(', ')}</div>
      </div>
    </button>
    {open && <ChangeDetail id={change.id} onCompose={onCompose} onError={onError} />}
  </div>;
}

export function ChangesPage({ refresh, onError, onCompose }) {
  const { data, error } = useLoader(api.changes, refresh);
  const [host, setHost] = useState('');
  const [status, setStatus] = useState('');
  const [query, setQuery] = useState('');
  const changes = data?.changes ?? [];
  const shown = filterChanges(changes, { host, status, query });
  const hosts = hostsOf(changes);
  const statuses = statusesOf(changes);
  return <main className="page" aria-label="Changes">
    <PageHeader title="Changes" description="What EDITH changed on this computer and your hosts, with the before → after diff. Rolling back is a request to EDITH, which asks you first.">
      <button className="outline-button" onClick={() => api.openFolder('changes').catch(onError)}><Icon name="folder" size={15} /> Open folder</button>
    </PageHeader>
    {error && <p className="load-error">{error}</p>}
    {data && (changes.length
      ? <>
        <div className="script-filters">
          <input type="search" className="script-search" placeholder="Search changes" aria-label="Search changes" value={query} maxLength={200}
            onChange={event => setQuery(event.target.value)} />
          {hosts.length > 1 && <select aria-label="Filter by host" value={host} onChange={event => setHost(event.target.value)}>
            <option value="">All hosts</option>
            {hosts.map(value => <option key={value} value={value}>{value}</option>)}
          </select>}
          <select aria-label="Filter by status" value={status} onChange={event => setStatus(event.target.value)}>
            <option value="">All statuses</option>
            <option value="attention">Needs attention</option>
            {statuses.map(value => <option key={value} value={value}>{STATUS_LABELS[value]}</option>)}
          </select>
        </div>
        {data.total > changes.length && <p className="page-note">Showing the newest {changes.length} of {data.total} changes.</p>}
        {shown.length
          ? <div className="rows">{shown.map(change => <ChangeRow key={change.id} change={change} onCompose={onCompose} onError={onError} />)}</div>
          : <Empty title="No matching changes">Try another host, status or words.</Empty>}
      </>
      : <Empty title="No recorded changes yet">When EDITH changes system configuration (the registry, services, policies, scheduled tasks, firewall rules), it records the change here with a snapshot before and after, so it can be checked and rolled back.</Empty>)}
  </main>;
}
