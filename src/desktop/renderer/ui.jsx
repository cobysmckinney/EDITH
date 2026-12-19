import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { Icon, IconButton } from './Icons.jsx';
import { copyText } from './clipboard.js';
import { settingsPointer } from './settings-tabs.js';
import { readStoredFlag, writeStoredFlag } from './stored-flag.js';
import { latestOnly } from './latest-only.js';
import { offeredFilter } from './search-view.js';
import { formatDate, formatTime } from './date-format.js';
import { diffLines } from './learning-view.js';
import { menuStep } from './focus-policy.js';

// Small pieces shared by the pages.

// Plain actions don't submit their surrounding form. A submit button opts in.
export function Button({ id, type = 'button', variant = 'outline', small, className, icon, iconSize = 14, children, ...props }) {
  const classes = [`${variant}-button`, small && 'small-button', className].filter(Boolean).join(' ');
  return <button id={id} type={type} className={classes} {...props}>
    {icon && <Icon name={icon} size={iconSize} />}{children}
  </button>;
}

export function FormError({ children }) {
  return children ? <p className="form-error" role="alert">{children}</p> : null;
}

// How a provider's tool mode is labelled in the picker and in Settings.
export const MODE_LABEL = { bridge: 'Text bridge', native: 'Native tools' };

// A provider switched off after a usage limit, until the next day.
// Whether the providers view has a context window saved for this model (a
// chat still reports it unknown until its next request).
export function savedWindow(view, { providerId, model }) {
  return Number.isInteger(view?.providers?.find(provider => provider.id === providerId)?.windows?.[model]);
}

export function providerOff(provider, now = Date.now()) {
  return Boolean(provider?.disabledUntil) && Date.parse(provider.disabledUntil) > now;
}

export function offUntilLabel(provider) {
  const until = new Date(provider.disabledUntil);
  const time = formatTime(until);
  return until.toDateString() === new Date().toDateString() ? `until ${time}` : `until ${until.toLocaleDateString(undefined, { weekday: 'short' })} ${time}`;
}

// A ref that always holds the newest value: a callback (onError, a fetcher)
// an effect calls without running again when the callback's identity changes.
export function useLatest(value) {
  const ref = useRef(value);
  ref.current = value;
  return ref;
}

// A function whose identity never changes and that calls the newest fn: a
// prop for a memoized page or panel, so it is not re-rendered on every
// streamed frame because a handler was re-created.
export function useStableCallback(fn) {
  const latest = useLatest(fn);
  return useCallback((...args) => latest.current(...args), []);
}

// Loads data from the main process; reload() fetches again. `refresh` is any
// value whose change should trigger a reload (for example, a finished run),
// and `key` names what is loaded (a chat id, a period): a new key loads again.
// Nothing else does: the fetcher may be a new function on every render (an
// inline arrow, the website demo's stand-in API), and the newest one is the
// one called. Only the newest request's reply is shown: after a quick switch
// never show the previous bot’s figures, even while the new ones load.
export function useLoader(fetcher, refresh, key) {
  const [state, setState] = useState({ key, data: null, error: '' });
  const [requests] = useState(latestOnly);
  const latest = useLatest(fetcher);
  const reload = useCallback(() => {
    const newest = requests.start();
    return Promise.resolve().then(() => latest.current()).then(
      data => { if (newest()) setState({ key, data, error: '' }); },
      error => { if (newest()) setState(previous => ({ key, data: previous.key === key ? previous.data : null, error: error?.message || String(error) })); },
    );
  }, [key]);
  useEffect(() => { reload(); }, [refresh, reload]);
  const setData = useCallback(data => {
    // A save can finish before a refresh that started before it. Never
    // replace the save's result with that older list.
    requests.start();
    setState({ key, data, error: '' });
  }, [key]);
  const data = state.key === key ? state.data : null;
  const error = state.key === key ? state.error : '';
  return React.useMemo(() => ({ data, error, reload, setData }), [data, error, reload, setData]);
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

// React to a change, skipping the value already present at mount.
export function useChange(value, effect) {
  const previous = useRef(value);
  useEffect(() => {
    if (value === previous.current) return;
    previous.current = value;
    effect(value);
  }, [value]);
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

// Keep one time value between ticks so memoized rows can skip unrelated
// renders. A finished reply passes zero and keeps no timer.
export function useClock(ms) {
  const [now, setNow] = useState(Date.now);
  const tick = useCallback(() => setNow(Date.now()), []);
  usePoll(ms > 0, tick, ms);
  return now;
}

// One timer for the date, scheduled work and relative times. Only the
// parts that read it redraw when the window is left open.
const Minute = createContext(null);
export function MinuteClock({ children }) {
  const now = useClock(60_000);
  return <Minute.Provider value={now}>{children}</Minute.Provider>;
}
export const useMinute = () => useContext(Minute) ?? Date.now();

// Menus and the horizontal usage chart share one Tab stop per group.
export function onMenuKeys(event, { selector = '[role^=menuitem]:not(:disabled)', horizontal = false } = {}) {
  const items = [...event.currentTarget.querySelectorAll(selector)];
  const direction = horizontal && { ArrowLeft: 'ArrowUp', ArrowRight: 'ArrowDown' }[event.key];
  const next = menuStep(direction || event.key, items.indexOf(document.activeElement), items.length);
  if (next === null) return;
  event.preventDefault();
  items[next].focus();
}

// Items take focus on open or with the arrow keys. Tab leaves the group.
export function MenuItem({ role = 'menuitem', className = 'header-menu-item', ...props }) {
  return <button type="button" role={role} className={className} tabIndex={-1} {...props} />;
}

// A press or Tab outside leaves focus where it lands. Return to the trigger
// on Escape, Shift+Tab or selection, before the action can open a new view.
export function useMenu() {
  const [open, setOpen] = useState(false);
  const root = useRef(null);
  const trigger = useRef(null);
  const close = useCallback(() => {
    setOpen(false);
    const focused = document.activeElement;
    if (!focused || focused === document.body || root.current?.contains(focused)) trigger.current?.focus();
  }, []);
  const act = action => () => { close(); action(); };
  useEffect(() => {
    if (!open) return undefined;
    const outside = event => { if (!root.current?.contains(event.target)) setOpen(false); };
    const key = event => {
      const focused = document.activeElement;
      const back = event.key === 'Tab' && event.shiftKey && focused?.matches('[role^=menuitem]');
      if (event.key !== 'Escape' && !back) return;
      // Taken: what listens further out (the page, the Activity drawer) leaves the key alone.
      event.preventDefault();
      close();
    };
    // contextmenu also comes from the keyboard (the Menu key, Shift+F10),
    // with no press before it. Caught on the way down, before a menu it
    // opens has a listener of its own.
    document.addEventListener('mousedown', outside);
    document.addEventListener('focusin', outside);
    document.addEventListener('contextmenu', outside, true);
    document.addEventListener('keydown', key);
    return () => {
      document.removeEventListener('mousedown', outside);
      document.removeEventListener('focusin', outside);
      document.removeEventListener('contextmenu', outside, true);
      document.removeEventListener('keydown', key);
    };
  }, [open, close]);
  return { open, setOpen, root, trigger, act, close };
}

// Focuses ref's element after the next render: for a control that comes back
// when what replaced it goes (a row's button after its rename field closes).
// Returns the function that asks for it.
export function useFocusAfterRender(ref) {
  const pending = useRef(false);
  useEffect(() => {
    if (!pending.current) return;
    pending.current = false;
    ref.current?.focus();
  });
  return useCallback(() => { pending.current = true; }, []);
}

export function PageHeader({ description, children }) {
  return <header className="page-header wrap-row">
    <p>{description}</p>
    {children && <div className="page-actions">{children}</div>}
  </header>;
}

function SettingText({ label, description }) {
  return <span className="toggle-copy"><strong>{label}</strong>{description && <small>{description}</small>}</span>;
}

// A row that already names its switch can hide the visible label.
export function Toggle({ label, description, checked, onChange, id, disabled = false, setting, hideLabel = false, title }) {
  return <label className={hideLabel ? 'setting-toggle spread switch-only' : 'setting-toggle spread'} htmlFor={id} data-setting={setting} title={title}>
    {!hideLabel && <SettingText label={label} description={description} />}
    <input id={id} type="checkbox" checked={checked} disabled={disabled} onChange={event => onChange(event.target.checked)} aria-label={hideLabel ? label : undefined} />
    <span className="toggle-track" aria-hidden="true" />
  </label>;
}

// Settings: a group of rows. action sits beside the title.
export function SettingsGroup({ id, title, description, action, children }) {
  const titleId = `${id ?? `group-${String(title).toLowerCase().replace(/[^a-z0-9]+/g, '-')}`}-title`;
  return <section id={id} className="settings-group" aria-labelledby={titleId}>
    <div className="settings-group-head spread">
      <div><h3 id={titleId}>{title}</h3>{description && <p>{description}</p>}</div>
      {action}
    </div>
    <div className="settings-card">{children}</div>
  </section>;
}

// One setting: what it is on the left, its control on the right. setting:
// the config key it shows, when it shows one (data-setting).
export function SettingRow({ label, description, children, setting, id }) {
  return <div className="setting-row spread" id={id} data-setting={setting}>
    <SettingText label={label} description={description} />
    <div className="setting-control">{children}</div>
  </div>;
}

// Match the visible and accessible names. A native select supplies a string.
export function SettingSelect({ id, label, value, onChange, choices, children, ...row }) {
  return <SettingRow label={label} {...row}>
    <select id={id} value={value} onChange={event => onChange(event.target.value)} aria-label={label}>
      {choices ? choices.map(([key, name]) => <option key={key} value={key}>{name}</option>) : children}
    </select>
  </SettingRow>;
}

export function Field({ label, hint, children }) {
  return <label className="field"><span>{label}</span>{children}{hint && <small>{hint}</small>}</label>;
}

export function Empty({ title, children }) {
  return <div className="empty subtext"><strong>{title}</strong>{children}</div>;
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

// A link to a Settings tab, by its id: "Settings, AI model". It opens there
// through the app's navigate (NavigationContext, provided by App.jsx).
export const NavigationContext = createContext(null);

// The window's own preferences (src/desktop/preferences.js), provided by
// App.jsx: { autoDoneDays, showUsage }. Until they arrive usage stays hidden.
export const PreferencesContext = createContext({ autoDoneDays: 7, showUsage: false });
export const usePreferences = () => useContext(PreferencesContext);
export function SettingsLink({ tab, anchor }) {
  const navigate = useContext(NavigationContext);
  return <button type="button" className="settings-link" onClick={() => navigate?.('settings', tab, anchor)}>{settingsPointer(tab)}</button>;
}

// Two clicks: the first arms the button, the second confirms. Armed, it
// shows confirmLabel and has the class "armed". label and title: for a
// button whose children are only an icon.
export function ConfirmButton({ children, confirmLabel, onConfirm, className = 'danger-button small-button', label, title, disabled = false }) {
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!armed) return undefined;
    if (disabled) { setArmed(false); return undefined; }
    const timer = setTimeout(() => setArmed(false), 4000);
    return () => clearTimeout(timer);
  }, [armed, disabled]);
  return <button type="button" disabled={disabled} className={armed ? `${className} armed` : className} aria-label={armed ? undefined : label} title={title}
    onClick={() => (armed ? (setArmed(false), onConfirm()) : setArmed(true))}>
    {armed ? confirmLabel : children}
  </button>;
}

// A search box with its magnifier. inputRef: to focus it (Ctrl+K).
export function SearchField({ value, onChange, label, inputRef, ...input }) {
  return <label className="search-field hstack"><Icon name="search" size={15} />
    <input {...input} ref={inputRef} type="search" value={value} onChange={event => onChange(event.target.value)} aria-label={label} />
  </label>;
}

// A line diff of text the model wrote or influenced (a skill, a bot's
// notebook): every line is a text node, nothing in it is treated as markup.
export function LineDiff({ diff, label }) {
  return <pre className="skill-diff" aria-label={label}>
    {diffLines(diff).map((line, index) => <span key={index} className={`diff-line diff-${line.kind}`}>{line.text}{'\n'}</span>)}
  </pre>;
}

// Renaming a chat or conversation in place. onDone(name or null, byKey):
// byKey when Enter or Escape ended it, so focus goes back to the row (a
// click elsewhere keeps the focus it moved).
export function RenameField({ title, onDone, className, label }) {
  const [value, setValue] = useState(title);
  const field = useRef(null);
  const done = useRef(false);
  useEffect(() => { field.current?.focus(); field.current?.select(); }, []);
  const finish = (save, byKey) => {
    if (done.current) return;
    done.current = true;
    onDone(save && value.trim() && value.trim() !== title ? value.trim() : null, byKey);
  };
  return <input ref={field} className={className} value={value} maxLength={80} aria-label={label}
    onChange={event => setValue(event.target.value)} onBlur={() => finish(true, false)}
    onKeyDown={event => {
      if (event.key === 'Enter') { event.preventDefault(); finish(true, true); }
      if (event.key === 'Escape') { event.preventDefault(); finish(false, true); }
    }} />;
}

// A list row whose head opens and closes it. title: the row title's
// contents; sub: the lines under it; meta: the note on the right (left out
// when undefined); children: the body, shown while open; footer: shown under
// it, open or closed. onOpen: called as the row opens. focused: a nonce;
// each new one opens the row and brings it into view. icon: shown before the
// title, such as what kind of thing the row is. Other props (data-*) go to
// the row. With a primary action, a separate button expands the details.
export function ExpandableRow({ title, sub, meta, icon, controls, onSelect, detailsLabel, children, footer, onOpen, focused, ...rest }) {
  const [open, setOpen] = useState(false);
  const row = useRef(null);
  useEffect(() => {
    if (!focused) return;
    if (!open) onOpen?.();
    setOpen(true);
    row.current?.scrollIntoView?.({ block: 'nearest' });
  }, [focused]);
  const toggle = () => { if (!open) onOpen?.(); setOpen(!open); };
  const body = open && children;
  const heading = <button type="button" className="row-head" aria-expanded={onSelect ? undefined : open} onClick={onSelect ?? toggle}>
    {icon}
    <div className="row-main"><div className="row-title hstack">{title}</div>{sub}</div>
    {meta !== undefined && <div className="row-meta caption">{meta}</div>}
    {!onSelect && <Icon name="chevron" size={16} />}
  </button>;
  return <div className="row" ref={row} {...rest}>
    {controls ? <div className="row-top">{heading}{controls}
      {onSelect && children && <IconButton icon="more" label={detailsLabel} aria-expanded={open} onClick={toggle} />}
    </div> : heading}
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
  if (Math.abs(days) < 7) return `${relative.format(days, 'day')}, ${formatTime(time)}`;
  const otherYear = new Date(time).getFullYear() !== new Date(now).getFullYear();
  return formatDate(new Date(time), { month: 'short', day: 'numeric', ...(otherYear ? { year: 'numeric' } : {}), hour: 'numeric', minute: '2-digit' });
}

export function formatTokens(count) {
  if (!count) return '0';
  if (count < 1000) return String(count);
  if (count < 1_000_000) return `${(count / 1000).toFixed(count < 10_000 ? 1 : 0)}k`;
  return `${(count / 1_000_000).toFixed(1)}M`;
}
