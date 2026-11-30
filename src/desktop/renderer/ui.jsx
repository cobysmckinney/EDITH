import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { Icon } from './Icons.jsx';
import { copyText } from './clipboard.js';
import { settingsPointer } from './settings-tabs.js';
import { readStoredFlag, writeStoredFlag } from './stored-flag.js';
import { latestOnly } from './latest-only.js';
import { offeredFilter } from './search-view.js';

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
// Only the newest request's reply is shown: after a quick switch (another
// chat's figures) an older reply arriving last is dropped.
export function useLoader(fetcher, refresh) {
  const [state, setState] = useState({ data: null, error: '' });
  const requests = useRef(null);
  requests.current ??= latestOnly();
  const reload = useCallback(() => {
    const newest = requests.current.start();
    return fetcher().then(
      data => { if (newest()) setState({ data, error: '' }); },
      error => { if (newest()) setState(previous => ({ ...previous, error: error.message || String(error) })); },
    );
  }, [fetcher]);
  useEffect(() => { reload(); }, [reload, refresh]);
  return { ...state, reload, setData: data => setState({ data, error: '' }) };
}

// A list filter whose choices come from the page's data ('' is "All").
// When the chosen value is no longer offered (the change it matched has
// finished) the filter applies as "All" at once and is then cleared, so it
// does not come back later. Returns [value, setValue] like useState.
export function useOfferedFilter(choices) {
  const [value, setValue] = useState('');
  const applied = offeredFilter(value, choices);
  useEffect(() => { if (value !== applied) setValue(''); }, [value, applied]);
  return [applied, setValue];
}

// An on/off state remembered across launches (./stored-flag.js).
export function useStoredFlag(key, fallback) {
  const [value, setValue] = useState(() => readStoredFlag(key, fallback));
  useEffect(() => { writeStoredFlag(key, value); }, [value]);
  return [value, setValue];
}

// Calls poll every ms while active (a download, a sign-in in progress).
export function usePoll(active, poll, ms) {
  useEffect(() => {
    if (!active) return undefined;
    const timer = setInterval(poll, ms);
    return () => clearInterval(timer);
  }, [active, poll, ms]);
}

// While active: a press outside ref's element calls onClose, and with
// escape, so does the Escape key anywhere.
export function useDismiss(active, ref, onClose, { escape = false } = {}) {
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    if (!active) return undefined;
    const outside = event => { if (!ref.current?.contains(event.target)) close.current(); };
    const key = event => { if (event.key === 'Escape') close.current(); };
    // contextmenu also comes from the keyboard (the Menu key, Shift+F10),
    // with no press before it. Caught on the way down, before a menu it
    // opens has a listener of its own.
    document.addEventListener('mousedown', outside);
    document.addEventListener('contextmenu', outside, true);
    if (escape) document.addEventListener('keydown', key);
    return () => {
      document.removeEventListener('mousedown', outside);
      document.removeEventListener('contextmenu', outside, true);
      document.removeEventListener('keydown', key);
    };
  }, [active, escape]);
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

// What a copy button shows after a click ('Copied', 'Copy failed'), or null:
// back to null after resetMs, or never with resetMs null.
export function useCopied(resetMs = 1500) {
  const [shown, setShown] = useState(null);
  useEffect(() => {
    if (shown === null || resetMs === null) return undefined;
    const timer = setTimeout(() => setShown(null), resetMs);
    return () => clearTimeout(timer);
  }, [shown, resetMs]);
  return [shown, setShown];
}

// Copies text from a user click and says so for a moment. text: a string,
// or a function giving one (or a promise of one). A failure shows "Copy
// failed", or goes to onError when there is one.
export function CopyButton({ text, label = 'Copy', title, className = 'text-button small-button', onError, resetMs = 1500 }) {
  const [shown, setShown] = useCopied(resetMs);
  const copy = () => {
    let copying;
    try {
      const value = typeof text === 'function' ? text() : text;
      copying = typeof value?.then === 'function' ? value.then(copyText) : copyText(value);
    } catch (error) { copying = Promise.reject(error); }
    copying.then(() => setShown('Copied'), error => (onError ? onError(error) : setShown('Copy failed')));
  };
  return <button type="button" className={className} onClick={copy} title={title}>{shown ?? label}</button>;
}

// A link to a Settings tab, by its id: "Settings, Models". It opens there
// through the app's navigate (NavigationContext, provided by App.jsx).
export const NavigationContext = createContext(null);
export function SettingsLink({ tab }) {
  const navigate = useContext(NavigationContext);
  return <button type="button" className="settings-link" onClick={() => navigate?.('settings', tab)}>{settingsPointer(tab)}</button>;
}

// Two clicks: the first arms the button, the second confirms. Armed, it
// shows confirmLabel and has the class "armed". label and title: for a
// button whose children are only an icon.
export function ConfirmButton({ children, confirmLabel, onConfirm, className = 'danger-button small-button', label, title }) {
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!armed) return undefined;
    const timer = setTimeout(() => setArmed(false), 4000);
    return () => clearTimeout(timer);
  }, [armed]);
  return <button type="button" className={armed ? `${className} armed` : className} aria-label={armed ? undefined : label} title={title}
    onClick={() => (armed ? (setArmed(false), onConfirm()) : setArmed(true))}>
    {armed ? confirmLabel : children}
  </button>;
}

// A search box with its magnifier. inputRef: to focus it (Ctrl+K).
export function SearchField({ value, onChange, label, placeholder, maxLength, inputRef }) {
  return <label className="search-field"><Icon name="search" size={15} />
    <input ref={inputRef} type="search" value={value} onChange={event => onChange(event.target.value)} maxLength={maxLength}
      placeholder={placeholder} aria-label={label} />
  </label>;
}

// A list row whose head opens and closes it. title: the row title's
// contents; sub: the lines under it; meta: the note on the right (left out
// when undefined); children: the body, shown while open; footer: shown under
// it, open or closed. onOpen: called as the row opens. focused: a nonce;
// each new one opens the row and brings it into view. Other props (data-*)
// go to the row.
export function ExpandableRow({ title, sub, meta, children, footer, onOpen, focused, ...rest }) {
  const [open, setOpen] = useState(false);
  const row = useRef(null);
  useEffect(() => { if (focused) { setOpen(true); row.current?.scrollIntoView?.({ block: 'nearest' }); } }, [focused]);
  const toggle = () => { if (!open) onOpen?.(); setOpen(!open); };
  const body = open && children;
  return <div className="row" ref={row} {...rest}>
    <button type="button" className="row-head" aria-expanded={open} onClick={toggle}>
      <div className="row-main"><div className="row-title">{title}</div>{sub}</div>
      {meta !== undefined && <div className="row-meta">{meta}</div>}
    </button>
    {(body || footer) && <div className="row-body">{body}{footer}</div>}
  </div>;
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
