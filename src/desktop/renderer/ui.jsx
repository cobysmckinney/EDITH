import React, { useCallback, useEffect, useState } from 'react';

// Small pieces shared by the pages.

// How a provider's tool mode is labelled in the picker and in Settings.
export const MODE_LABEL = { bridge: 'Text bridge', native: 'Native tools' };

// A provider switched off after a usage limit, until the next day.
export function providerOff(provider, now = Date.now()) {
  return Boolean(provider?.disabledUntil) && Date.parse(provider.disabledUntil) > now;
}

export function offUntilLabel(provider) {
  const until = new Date(provider.disabledUntil);
  const time = until.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  return until.toDateString() === new Date().toDateString() ? `until ${time}` : `until ${until.toLocaleDateString(undefined, { weekday: 'short' })} ${time}`;
}

// Loads data from the main process; reload() fetches again. `refresh` is any
// value whose change should trigger a reload (for example, a finished run).
export function useLoader(fetcher, refresh) {
  const [state, setState] = useState({ data: null, error: '' });
  const reload = useCallback(() => fetcher().then(
    data => setState({ data, error: '' }),
    error => setState(previous => ({ ...previous, error: error.message || String(error) })),
  ), [fetcher]);
  useEffect(() => { reload(); }, [reload, refresh]);
  return { ...state, reload, setData: data => setState({ data, error: '' }) };
}

export function PageHeader({ title, description, children }) {
  return <header className="page-header">
    <div><h1>{title}</h1>{description && <p>{description}</p>}</div>
    {children && <div className="page-actions">{children}</div>}
  </header>;
}

export function Toggle({ label, description, checked, onChange, id, disabled = false }) {
  return <label className="setting-toggle" htmlFor={id}>
    <span className="toggle-copy"><strong>{label}</strong>{description && <small>{description}</small>}</span>
    <input id={id} type="checkbox" checked={checked} disabled={disabled} onChange={event => onChange(event.target.checked)} />
    <span className="toggle-track" aria-hidden="true" />
  </label>;
}

// Settings: a titled card of rows. action sits beside the title.
export function SettingsGroup({ id, title, description, action, children }) {
  const titleId = `${id ?? `group-${String(title).toLowerCase().replace(/[^a-z0-9]+/g, '-')}`}-title`;
  return <section id={id} className="settings-group" aria-labelledby={titleId}>
    <div className="settings-group-head">
      <div><h3 id={titleId}>{title}</h3>{description && <p>{description}</p>}</div>
      {action}
    </div>
    <div className="settings-card">{children}</div>
  </section>;
}

// One setting: what it is on the left, its control on the right.
export function SettingRow({ label, description, children }) {
  return <div className="setting-row">
    <span className="toggle-copy"><strong>{label}</strong>{description && <small>{description}</small>}</span>
    <div className="setting-control">{children}</div>
  </div>;
}

// A toggle without visible text, for a row that names it already.
export function Switch({ label, checked, onChange }) {
  return <label className="setting-toggle switch-only">
    <input type="checkbox" checked={checked} onChange={event => onChange(event.target.checked)} aria-label={label} />
    <span className="toggle-track" aria-hidden="true" />
  </label>;
}

export function Field({ label, hint, children }) {
  return <label className="field"><span>{label}</span>{children}{hint && <small>{hint}</small>}</label>;
}

export function Empty({ title, children }) {
  return <div className="empty"><strong>{title}</strong>{children}</div>;
}

// Two clicks: the first arms the button, the second confirms.
export function ConfirmButton({ children, confirmLabel, onConfirm, className = 'danger-button small-button' }) {
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!armed) return undefined;
    const timer = setTimeout(() => setArmed(false), 4000);
    return () => clearTimeout(timer);
  }, [armed]);
  return <button type="button" className={className} onClick={() => (armed ? (setArmed(false), onConfirm()) : setArmed(true))}>
    {armed ? confirmLabel : children}
  </button>;
}

const relative = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });

// "in 3 hours", "yesterday", or a date for anything further away.
export function whenLabel(iso, now = Date.now()) {
  const time = Date.parse(iso);
  if (!Number.isFinite(time)) return '';
  const minutes = Math.round((time - now) / 60_000);
  if (Math.abs(minutes) < 1) return 'now';
  if (Math.abs(minutes) < 60) return relative.format(minutes, 'minute');
  const hours = Math.round(minutes / 60);
  if (Math.abs(hours) < 24) return relative.format(hours, 'hour');
  const days = Math.round(hours / 24);
  if (Math.abs(days) < 7) {
    const clock = new Date(time).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
    return `${relative.format(days, 'day')}, ${clock}`;
  }
  const otherYear = new Date(time).getFullYear() !== new Date(now).getFullYear();
  return new Date(time).toLocaleDateString(undefined, { month: 'short', day: 'numeric', ...(otherYear ? { year: 'numeric' } : {}), hour: 'numeric', minute: '2-digit' });
}

export function formatTokens(count) {
  if (!count) return '0';
  if (count < 1000) return String(count);
  if (count < 1_000_000) return `${(count / 1000).toFixed(count < 10_000 ? 1 : 0)}k`;
  return `${(count / 1_000_000).toFixed(1)}M`;
}
