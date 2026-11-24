import React, { useCallback } from 'react';
import { Icon } from './Icons.jsx';
import { useLoader, formatTokens, whenLabel } from './ui.jsx';

const api = window.edith;

function money(total) {
  if (!total.priced || !total.cost) return '';
  return `$${total.cost < 0.01 ? total.cost.toFixed(4) : total.cost.toFixed(2)}`;
}

function UsageSection({ chatId, refresh }) {
  const fetchUsage = useCallback(() => (chatId ? api.chats.usage(chatId) : Promise.resolve(null)), [chatId]);
  const { data } = useLoader(fetchUsage, refresh);
  if (!data) return null;
  const rows = [['This conversation', data.session], ['Today', data.today], ['Last 7 days', data.week], ['Last 30 days', data.month]];
  return <section className="drawer-section" aria-label="Usage">
    <h3>Usage</h3>
    <table className="usage-table"><tbody>
      {rows.map(([label, total]) => <tr key={label}>
        <td>{label}</td>
        <td>{formatTokens(total.input + total.output)} tokens</td>
        <td>{total.input ? `${Math.round((total.cached / total.input) * 100)}% cached` : ''}</td>
        {data.priced && <td>{money(total)}</td>}
      </tr>)}
    </tbody></table>
    {!data.priced && <p className="drawer-note">Add token prices in Settings to see cost estimates.</p>}
  </section>;
}

function DiagnosticsSection({ refresh, onError }) {
  const { data, reload } = useLoader(api.diagnostics, refresh);
  const snapshot = () => api.debug().then(reload).catch(onError);
  return <section className="drawer-section" aria-label="Diagnostics">
    <h3>Debug packs
      <span>
        <button id="debug" className="text-button small-button" onClick={snapshot}>Save snapshot</button>
        <button id="debug-folder" className="text-button small-button" onClick={() => api.openDebugFolder().catch(onError)}><Icon name="folder" size={14} /> Open</button>
      </span>
    </h3>
    {data?.packs.length ? data.packs.slice(0, 6).map(pack => <div className="pack-row" key={pack.name}>
      <span>{pack.trigger === 'incident' ? (pack.kind || 'problem').replaceAll('_', ' ') : 'Snapshot'}</span>
      <span className={`tag ${pack.trigger === 'incident' ? 'tag-rose' : ''}`}>{pack.trigger === 'incident' ? 'Automatic' : 'Manual'}</span>
      <span>{whenLabel(pack.modified)}</span>
    </div>) : <p className="drawer-note">None yet. EDITH saves one on its own whenever something goes wrong.</p>}
  </section>;
}

export function ActivityDrawer({ open, chatId, onClose, entries, reasoning, onReasoningChange, refresh, onError }) {
  return <aside id="activity" className="drawer" hidden={!open} aria-label="Activity">
    <div className="drawer-head">
      <h2>Activity</h2>
      <button className="icon-button" onClick={onClose} aria-label="Close activity">×</button>
    </div>
    {open && <div className="drawer-body">
      <UsageSection chatId={chatId} refresh={refresh} />
      <section className="drawer-section" aria-label="Live log">
        <h3>Log</h3>
        <div className="activity-tools">
          <label><input id="reasoning" type="checkbox" checked={reasoning} onChange={event => onReasoningChange(event.target.checked)} /> Show reasoning in replies</label>
        </div>
        <div id="activity-log">
          {entries.length ? entries.slice().reverse().map(entry => <div key={entry.id} className="activity-entry">
            {entry.role !== 'ACTIVITY' && <strong>{entry.role}</strong>}<span>{entry.text}</span>
          </div>) : <p className="drawer-note">Tool calls, retries and warnings appear here while EDITH works.</p>}
        </div>
      </section>
      <DiagnosticsSection refresh={refresh} onError={onError} />
    </div>}
  </aside>;
}
