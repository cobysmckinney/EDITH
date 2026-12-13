import React, { memo, useEffect, useRef, useState } from 'react';
import { trappedTabTarget } from './focus-policy.js';
import { escapeClosesDrawer } from './place-keys.js';
import { Icon } from './Icons.jsx';
import { useLoader, formatTokens, whenLabel, CopyButton, SettingsLink } from './ui.jsx';
import { cachedPercent, clockLabel, contextSegments, entryParts, formatCost, logView } from './activity-view.js';
import { plural } from './text-format.js';

const api = window.wingman;

// How full the next request is against the model's context window, and
// what fills it. Numbers only; the main process never sends content here.
function ContextSection({ chatId, refresh }) {
  const { data } = useLoader(() => (chatId ? api.chats.context(chatId) : Promise.resolve(null)), refresh, chatId);
  if (!data) return null;
  const { request } = data;
  const segments = contextSegments(request);
  const facts = [
    data.compactions ? `Compacted ${plural(data.compactions, 'time', 'times')}` : '',
    request?.promptTokens ? `last prompt ${formatTokens(request.promptTokens)} tokens by the provider's count` : '',
  ].filter(Boolean).join(', ');
  return <section className="drawer-section" aria-label="Context">
    <h3>Context{request && <span className={request.percent >= 85 ? 'context-full' : ''}>{request.percent}% used</span>}</h3>
    {request && <>
      <div className="context-meter" role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={request.percent} aria-label="Context used">
        {segments.map(segment => <span key={segment.id} className={`context-${segment.id}`} style={{ width: `${segment.width}%` }} />)}
      </div>
      <ul className="context-legend">
        {segments.map(segment => <li key={segment.id}>
          <span className={`context-dot context-${segment.id}`} aria-hidden="true" />
          <span>{segment.label}</span>
          <span>≈{formatTokens(segment.tokens)}</span>
        </li>)}
      </ul>
    </>}
    <p className="drawer-note">{data.description}{facts ? ` ${facts[0].toUpperCase()}${facts.slice(1)}.` : ''}</p>
  </section>;
}

function StatTile({ value, label }) {
  return <div className="stat-tile"><strong>{value}</strong><span>{label}</span></div>;
}

// This conversation at a glance, then the totals of every period.
function UsageSection({ chatId, refresh, onOpenUsage }) {
  const { data } = useLoader(() => (chatId ? api.chats.usage(chatId) : Promise.resolve(null)), refresh, chatId);
  if (!data) return null;
  const { session } = data;
  const cached = cachedPercent(session);
  return <section className="drawer-section" aria-label="Usage">
    <h3>Usage<button type="button" className="drawer-link" onClick={onOpenUsage}>Full report <Icon name="arrow" size={12} /></button></h3>
    <div className="stat-tiles">
      <StatTile value={formatTokens(session.input + session.output)} label="chat tokens" />
      <StatTile value={cached === null ? '–' : `${cached}%`} label="cached" />
      {data.priced ? <StatTile value={formatCost(session.cost)} label="estimated" />
        : <StatTile value={session.requests ?? 0} label={session.requests === 1 ? 'request' : 'requests'} />}
    </div>
    <table className="usage-table"><tbody>
      {data.periods.map(period => <tr key={period.id ?? period.label}>
        <td>{period.label}</td>
        <td>{formatTokens(period.total.input + period.total.output)}</td>
        {data.priced && <td>{formatCost(period.total.cost)}</td>}
      </tr>)}
    </tbody></table>
    {!data.priced && <p className="drawer-note">Add token prices in <SettingsLink tab="model-details" /> to see cost estimates.</p>}
  </section>;
}

const LogLine = memo(function LogLine({ entry }) {
  const { title, detail } = entryParts(entry.text);
  return <li className={`log-line log-${entry.level ?? 'info'}`}>
    <time dateTime={new Date(entry.at).toISOString()}>{clockLabel(entry.at)}</time>
    <span className="log-dot" aria-hidden="true" />
    <span className="log-text">
      {entry.role !== 'ACTIVITY' && <strong>{entry.role} </strong>}
      {entry.level === 'warning' && <span className="sr-only">Warning: </span>}
      {entry.level === 'error' && <span className="sr-only">Error: </span>}
      {title}
      {detail && <small>{detail}</small>}
    </span>
  </li>;
});

// What happened, newest first. Warnings and errors can be shown on their
// own; low-level lines (startup paths, tool calls, raw usage) fold away.
function LogSection({ entries, reasoning, onReasoningChange }) {
  const [filter, setFilter] = useState('all');
  const view = logView(entries, filter);
  const chip = (id, label, count) => <button type="button" className="chip" aria-pressed={filter === id} onClick={() => setFilter(id)}>
    {label}{count > 0 && <span className="chip-count">{count}</span>}
  </button>;
  return <section className="drawer-section" aria-label="What Wingman did">
    <h3>What Wingman did<span className="chips" role="group" aria-label="Show">{chip('all', 'All')}{chip('problems', 'Problems', view.problems)}</span></h3>
    {view.lines.length ? <ol id="activity-log" className="log-list">{view.lines.map(entry => <LogLine key={entry.id} entry={entry} />)}</ol>
      : <p className="drawer-note">{filter === 'problems' ? 'No warnings or errors.' : 'Retries, warnings and changes appear here while Wingman works.'}</p>}
    {view.details.length > 0 && <details className="log-fold">
      <summary>Details<span>startup, tool calls and raw usage · {view.details.length}</span></summary>
      <ol className="log-list">{view.details.map(entry => <LogLine key={entry.id} entry={entry} />)}</ol>
    </details>}
    <label className="activity-tools"><input id="reasoning" type="checkbox" checked={reasoning} onChange={event => onReasoningChange(event.target.checked)} /> Show reasoning in replies</label>
  </section>;
}

// One saved pack: what it is, when, and its Copy and View contents actions.
// Both read the pack by its listed name; the text is shown as plain text.
function PackRow({ pack, viewing, onView, onError }) {
  return <div className="pack-row">
    <span>{pack.trigger === 'incident' ? (pack.kind || 'problem').replaceAll('_', ' ') : 'Snapshot'}</span>
    <span className={`tag ${pack.trigger === 'incident' ? 'tag-rose' : ''}`}>{pack.trigger === 'incident' ? 'Automatic' : 'Manual'}</span>
    <span>{whenLabel(pack.modified)}</span>
    <CopyButton text={() => api.debugPack(pack.name, 'file')} onError={onError} />
    <button type="button" className="text-button small-button" aria-pressed={viewing} onClick={onView}>View contents</button>
  </div>;
}

// Debug packs stay one click away at the foot of the drawer; the list of
// saved packs opens above the buttons. packRequest ({ name, nonce }) opens
// the list on that pack's contents (the unclean-exit notice's Details);
// onPackShown() then forgets the request.
function DiagnosticsBar({ refresh, packRequest, onPackShown, onError }) {
  const { data, reload } = useLoader(api.diagnostics, refresh);
  const [open, setOpen] = useState(false);
  const [shown, setShown] = useState(null);
  const packs = data?.packs ?? [];
  const snapshot = () => api.debug().then(reload).then(() => setOpen(true)).catch(onError);
  const show = name => api.debugPack(name, 'contents').then(text => setShown({ name, text: String(text) }), onError);
  const view = name => {
    if (shown?.name === name) { setShown(null); return; }
    show(name);
  };
  useEffect(() => {
    if (!packRequest) return;
    setOpen(true);
    show(packRequest.name);
    onPackShown();
  }, [packRequest]);
  return <section className="drawer-foot" aria-label="Diagnostics">
    {open && <div id="debug-packs" className="pack-list">
      {packs.length ? packs.slice(0, 6).map(pack => <PackRow key={pack.name} pack={pack} viewing={shown?.name === pack.name}
        onView={() => view(pack.name)} onError={onError} />) : <p className="drawer-note">None yet. Wingman saves one on its own whenever something goes wrong.</p>}
      {shown && <pre className="pack-contents" aria-label="Debug pack contents">{shown.text}</pre>}
    </div>}
    <div className="drawer-foot-bar">
      <button type="button" className="text-button small-button" aria-expanded={open} aria-controls="debug-packs" onClick={() => setOpen(value => !value)}>
        Debug packs<span className="tag">{packs.length}</span>
      </button>
      <span className="drawer-foot-space" />
      <button id="debug-folder" type="button" className="text-button small-button" onClick={() => api.openFolder('debug').catch(onError)}><Icon name="folder" size={14} /> Open folder</button>
      <button id="debug" type="button" className="outline-button small-button" onClick={snapshot}>Save snapshot</button>
    </div>
  </section>;
}

// The widths at which style.css lays the drawer over the window.
const OVERLAY_QUERY = '(max-width: 1100px)';
const TABBABLE = 'button:not(:disabled), input:not(:disabled), summary, a[href], [tabindex]:not([tabindex="-1"])';

// Tab goes round the drawer while it covers the window.
function trapOverlayTab(event, drawer) {
  if (event.key !== 'Tab' || !window.matchMedia(OVERLAY_QUERY).matches) return;
  const focusable = [...drawer.querySelectorAll(TABBABLE)];
  const active = document.activeElement;
  // Something else that takes Tab (a scrolling box) goes on as it would.
  if (active !== drawer && !focusable.includes(active)) return;
  const target = trappedTabTarget(focusable, active, event.shiftKey);
  if (target) { event.preventDefault(); target.focus(); }
}

// Opening the drawer moves the keyboard into it (the menu item that opened it
// is gone), and Escape closes it.
function useDrawerKeys(open, drawer, first, onClose) {
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    if (!open) return undefined;
    first.current?.focus();
    const onKey = event => {
      if (!escapeClosesDrawer(event, drawer.current, document)) return;
      event.preventDefault();
      close.current();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);
}

export const ActivityDrawer = memo(function ActivityDrawer({ open, chatId, onClose, onOpenUsage, entries, reasoning, onReasoningChange, refresh, packRequest, onPackShown, onError }) {
  const drawer = useRef(null);
  const closeButton = useRef(null);
  useDrawerKeys(open, drawer, closeButton, onClose);
  return <aside ref={drawer} id="activity" className="drawer" hidden={!open} tabIndex={-1} aria-label="Activity" onKeyDown={event => trapOverlayTab(event, drawer.current)}>
    <div className="drawer-head">
      <h2>Activity</h2>
      <button ref={closeButton} className="icon-button" onClick={onClose} aria-label="Close activity">×</button>
    </div>
    {open && <>
      <div className="drawer-body">
        {/* What Wingman did first; the context and usage figures last (#749). */}
        <LogSection entries={entries} reasoning={reasoning} onReasoningChange={onReasoningChange} />
        <ContextSection chatId={chatId} refresh={refresh} />
        <UsageSection chatId={chatId} refresh={refresh} onOpenUsage={onOpenUsage} />
      </div>
      <DiagnosticsBar refresh={refresh} packRequest={packRequest} onPackShown={onPackShown} onError={onError} />
    </>}
  </aside>;
});
