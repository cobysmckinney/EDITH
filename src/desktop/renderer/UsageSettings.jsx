import React, { memo, useState } from 'react';
import { LoadError } from './LoadError.jsx';
import { Empty, useLoader, onMenuKeys, SettingsLink } from './ui.jsx';
import { cachedPercent, formatCost, formatTokens } from '../../usage-format.js';

const api = window.orion;
const PERIODS = [['24h', '24 hours'], ['7d', '7 days'], ['30d', '30 days'], ['90d', '90 days']];

// Hours use local time. Daily totals cover a UTC calendar day.
function bucketLabel(start, unit, long = false) {
  const date = new Date(start);
  if (unit === 'hour') {
    const hour = date.toLocaleTimeString(undefined, { hour: 'numeric' });
    return long ? `${date.toLocaleDateString(undefined, { weekday: 'short' })} ${hour}` : hour;
  }
  return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });
}

function StatTiles({ report }) {
  const { totals } = report;
  const tiles = [
    ['Total tokens', formatTokens(totals.input + totals.output)],
    ['Input', formatTokens(totals.input)],
    ['Output', formatTokens(totals.output)],
    ['Cached input', totals.input ? `${cachedPercent(totals)}%` : '—'],
    ['Requests', totals.requests.toLocaleString()],
    ...(report.priced ? [['Estimated cost', formatCost(totals)]] : []),
  ];
  return <dl className="usage-tiles">
    {tiles.map(([label, value]) => <div key={label} className="usage-tile"><dt>{label}</dt><dd>{value}</dd></div>)}
  </dl>;
}

// The share of a bucket's input read from a prompt cache ("0% cached" is
// worth showing: input that is never cached costs the most).
function cacheShareText(bucket, prefix = '') {
  const percent = cachedPercent(bucket);
  return percent === null ? '' : `${prefix}${percent}% cached (${formatTokens(bucket.cached)})`;
}

// Tokens per hour or day, one series. Each bar has a hover/focus tooltip
// with its breakdown; the axis shows the period's peak and a few dates.
function UsageChart({ report }) {
  const [hover, setHover] = useState(null);
  const [focused, setFocused] = useState(null);
  const values = report.series.map(bucket => bucket.input + bucket.output);
  const peak = Math.max(...values, 0);
  const active = hover ?? focused;
  const shown = report.series[active];
  const last = values.length - 1;
  return <figure className="usage-chart" aria-label={`Tokens per ${report.unit}, ${report.label.toLowerCase()}`}>
    <figcaption>Tokens per {report.unit} <span>peak {formatTokens(peak)}</span></figcaption>
    <div className="usage-plot" role="toolbar" aria-label={`Explore by ${report.unit}`} onMouseLeave={() => setHover(null)}
      onKeyDown={event => onMenuKeys(event, { selector: '.usage-bar', horizontal: true })}>
      {report.series.map((bucket, index) => {
        const total = values[index];
        return <button key={bucket.start} type="button" className={`usage-bar${active === index ? ' active' : ''}`}
          tabIndex={index === (focused ?? 0) ? 0 : -1}
          aria-label={`${bucketLabel(bucket.start, report.unit, true)}: ${formatTokens(total)} tokens${cacheShareText(bucket, ', ')}`}
          onMouseEnter={() => setHover(index)} onFocus={() => { setHover(null); setFocused(index); }} onBlur={() => setFocused(null)}>
          <span style={{ height: peak ? `${Math.max(total ? 2 : 0, (total / peak) * 100)}%` : 0 }} />
        </button>;
      })}
      {shown && <div className="usage-tooltip" role="status">
        <strong>{bucketLabel(shown.start, report.unit, true)}</strong>
        <span>{formatTokens(shown.input + shown.output)} tokens</span>
        <span>{formatTokens(shown.input)} in · {formatTokens(shown.output)} out</span>
        {shown.input > 0 && <span>{cacheShareText(shown)}</span>}
        <span>{shown.requests} {shown.requests === 1 ? 'request' : 'requests'}</span>
      </div>}
    </div>
    <div className="usage-axis caption" aria-hidden="true">
      {[0, Math.round(last / 3), Math.round(2 * last / 3), last].map(index => <span key={index} style={{ gridColumn: index + 1 }}>
        {bucketLabel(report.series[index].start, report.unit)}
      </span>)}
    </div>
  </figure>;
}

function ModelTable({ report }) {
  const total = report.models.reduce((sum, entry) => sum + entry.tokens, 0);
  if (!report.models.length) return null;
  return <section aria-labelledby="usage-models-title">
    <h2 id="usage-models-title" className="section-title">By model</h2>
    <table className="usage-models">
      <thead><tr><th scope="col">Model</th><th scope="col">Tokens</th><th scope="col">Share</th></tr></thead>
      <tbody>{report.models.map(entry => <tr key={entry.model}>
        <td>{entry.model}</td>
        <td>{formatTokens(entry.tokens)}</td>
        <td><span className="usage-share"><span style={{ width: `${total ? (entry.tokens / total) * 100 : 0}%` }} /></span>
          {total ? `${Math.round((entry.tokens / total) * 100)}%` : ''}</td>
      </tr>)}</tbody>
    </table>
  </section>;
}

// Token usage across every chat and scheduled run, over a chosen period:
// Settings, Usage (a report, not a place of its own).
export const UsageSettings = memo(function UsageSettings({ refresh }) {
  const [period, setPeriod] = useState('7d');
  const usage = useLoader(() => api.usageReport(period), refresh, period);
  const report = usage.data;
  return <div id="settings-usage">
    <p className="settings-intro">Includes messages, helpers and scheduled runs. Orion estimates tokens when a provider omits them.</p>
    <div className="page-toolbar">
      <div className="segmented" role="group" aria-label="Period">
        {PERIODS.map(([id, label]) => <button key={id} type="button" aria-pressed={period === id} onClick={() => setPeriod(id)}>{label}</button>)}
      </div>
    </div>
    <LoadError request={usage} label="usage" />
    {report && report.period === period && (report.totals.requests
      ? <>
        <StatTiles report={report} />
        <UsageChart report={report} />
        <ModelTable report={report} />
        {report.totals.estimated > 0 && <p className="page-note">
          {report.totals.estimated === 1 ? 'One request' : `${report.totals.estimated.toLocaleString('en-US')} requests`} went to a provider that reports no token counts, such as Envision. Their tokens are estimated from the text, at about four characters a token.
        </p>}
        {!report.priced && <p className="page-note">Add token prices in <SettingsLink tab="model-details" /> to see cost estimates.</p>}
        {report.priced && !report.totals.priced && <p className="page-note">Some requests in this period had no prices, so the total cost is unavailable.</p>}
        {report.unit === 'hour' && <p className="page-note">Hourly totals are kept for the last four days.</p>}
      </>
      : <Empty title="No usage recorded in this period">
        Token counts appear once a provider reports them. If replies finish but nothing shows here, turn on “Ask for token counts” in <SettingsLink tab="model-details" />.
      </Empty>)}
  </div>;
});
