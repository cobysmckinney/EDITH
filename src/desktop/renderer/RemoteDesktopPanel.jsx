import React, { useEffect, useRef, useState } from 'react';
import { PanelHead } from './PanelHead.jsx';
import { ToastBar, WaitingBar } from './BrowserPanel.jsx';
import { Icon } from './Icons.jsx';
import { mayTakeFocus } from './focus-policy.js';
import { disconnectNotice, failureNotice, isCleanDisconnect, matchingHosts, parseRdpTarget, splitRdpAddress } from './remote-desktop-view.js';
import { useStage } from './use-stage.js';

const api = window.wingman;
const DEFAULT_PORT = '3389';
const phases = {
  confirming: 'Waiting for confirmation',
  starting: 'Starting Remote Desktop…',
  ready: 'Preparing the display…',
  connecting: 'Connecting… Choose your CAC when Windows Security opens.',
  connected: 'Connected · Signing in',
  'signed-in': 'Signed in',
};

export const isSessionOpen = view => Boolean(view && Object.hasOwn(phases, view.phase));

function previousNoticeFor(view) {
  if (view.phase === 'failed') {
    return { text: failureNotice(view.failedAt), alert: true, actionLabel: view.failedAt === 'signed-in' ? 'Reconnect' : 'Try again' };
  }
  if (view.phase !== 'ended') return null;
  const clean = isCleanDisconnect(view.reason);
  // Avoid urging another attempt after a rejected PIN or a lockout.
  const locked = [7175, 8711, 3335].includes(view.reason);
  return { text: disconnectNotice(view.reason), alert: !clean, actionLabel: locked ? 'Connect' : clean ? 'Reconnect' : 'Try again' };
}

function Disconnect({ chatId, view, onError }) {
  return <button type="button" className="outline-button small-button" onClick={() => api.rdp.disconnect(chatId, view.id).catch(onError)}>
    {['connected', 'signed-in'].includes(view.phase) ? 'Disconnect' : 'Cancel'}
  </button>;
}

export function HiddenDesktop({ chatId, view, onShow, onError }) {
  return <section className="rdp-hidden" aria-label="Hidden Remote Desktop">
    <Icon name="monitor" size={16} />
    <div role="status">
      <strong>{view.address} · {view.port}</strong>
      <span>{phases[view.phase]}{view.phase === 'signed-in' && ' · Smart card redirection on'}</span>
    </div>
    <button type="button" className="outline-button small-button" onClick={onShow}>Show desktop</button>
    <Disconnect chatId={chatId} view={view} onError={onError} />
  </section>;
}

function Display({ chatId, view }) {
  const stage = useRef(null);
  // Queue the initial rectangle while the native helper loads. A refresh
  // remounts only this measurement, never the authenticated session.
  const [small, setSmall] = useState(false);
  const covered = useStage(stage, view.phase !== 'confirming', box => {
    setSmall(!box);
    return api.rdp.setBounds(chatId, view.id, box);
  });
  return <>
    <div className="browser-stage rdp-stage">
      <div ref={stage} className="rdp-screen">
        <p className="browser-stage-note">{covered ? 'Desktop hidden while a menu or dialog is open.' : phases[view.phase]}</p>
      </div>
    </div>
    <p className="rdp-foot">{small && !covered ? 'Enlarge the window or expand the panel to show the desktop.' :
      'You control this desktop. Hiding it keeps the connection open. Switching chats disconnects it.'}</p>
  </>;
}

function Desktop({ chatId, view, onError }) {
  const [revision, setRevision] = useState(0);
  return <>
    <div className="rdp-bar">
      <div className="rdp-bar-target">
        <strong>{view.address} · {view.port}</strong>
        <span role="status">{phases[view.phase]}</span>
      </div>
      <div className="rdp-bar-actions">
        {['connected', 'signed-in'].includes(view.phase) && <button type="button" className="outline-button small-button"
          onClick={() => setRevision(value => value + 1)}>Refresh display</button>}
        <Disconnect chatId={chatId} view={view} onError={onError} />
      </div>
    </div>
    <Display key={revision} chatId={chatId} view={view} />
  </>;
}

function PolicyNotice({ host, matches }) {
  if (host && (host.production || host.read_only)) {
    return <small className="rdp-policy">
      {host.production && <strong className="tag tag-brass">Production</strong>}
      {host.read_only && <span>Wingman commands are read-only.</span>}
    </small>;
  }
  if (!host && matches.length > 1 && matches.some(entry => entry.production)) {
    return <small className="rdp-policy">
      <strong className="tag tag-brass">Production</strong>{' '}
      <span>Matches {matches.length} inventory entries.</span>
    </small>;
  }
  return null;
}

function Connect({ chatId, hosts, view }) {
  const [address, setAddress] = useState(view?.address ?? '');
  const [port, setPort] = useState(String(view?.port ?? DEFAULT_PORT));
  const [error, setError] = useState('');
  const [inventoryName, setInventoryName] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const addressInput = useRef(null);
  const submittingRef = useRef(false);
  useEffect(() => {
    if (mayTakeFocus(document.activeElement)) addressInput.current?.focus();
  }, []);

  const [computer, inlinePort] = splitRdpAddress(address);
  const matches = matchingHosts(hosts, computer);
  const selected = matches.find(host => host.name === inventoryName) ?? (matches.length === 1 ? matches[0] : null);
  const target = parseRdpTarget(address, port);
  const previous = view && target.address?.toLowerCase() === view.address.toLowerCase() && target.port === view.port;
  const notice = previous ? previousNoticeFor(view) : null;
  const actionLabel = submitting ? 'Connecting…' : notice?.actionLabel ?? 'Connect';

  const submit = async event => {
    event.preventDefault();
    if (submittingRef.current || !chatId) return;
    if (target.error) {
      setError(target.error);
      return;
    }
    setError('');
    submittingRef.current = true;
    setSubmitting(true);
    try {
      await api.rdp.connect(chatId, target.address, target.port);
    } catch (problem) {
      setError(problem?.message || 'Check the computer name and port, then try again.');
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  return <div className="rdp-setup">
    <form noValidate onSubmit={submit} onChange={() => setError('')}>
      <div className="rdp-head">
        <Icon name="monitor" size={26} />
        <div>
          <h2>Remote Desktop</h2>
          <p>Insert your CAC. Choose your card and enter your PIN only in Windows Security.</p>
        </div>
      </div>

      <div className="rdp-target">
        <label className="field"><span>Computer</span>
          <input ref={addressInput} id="rdp-address" type="text" autoComplete="off" autoCapitalize="off" spellCheck={false}
            placeholder="Name, IP address or host:port" value={address}
            onChange={event => { setAddress(event.target.value); setInventoryName(''); }} />
        </label>
        <label className="field"><span>Port</span>
          <input id="rdp-port" type="text" inputMode="numeric" autoComplete="off" spellCheck={false}
            value={inlinePort ?? port} onChange={event => {
              // Editing the port replaces a pasted suffix, so the two fields never disagree.
              if (inlinePort != null) setAddress(computer);
              setPort(event.target.value);
            }} />
        </label>
      </div>

      {hosts.length > 0 && <div className="field rdp-inventory">
        <label htmlFor="rdp-inventory">Windows inventory</label>
        <select id="rdp-inventory" value={selected?.name ?? ''} onChange={event => {
          const name = event.target.value;
          setInventoryName(name);
          setAddress(hosts.find(host => host.name === name)?.address ?? '');
          setPort(DEFAULT_PORT);
        }}>
          <option value="">Choose a saved computer</option>
          {hosts.map(host => <option value={host.name} key={host.name}>{host.name} · {host.address}</option>)}
        </select>
      </div>}

      <PolicyNotice host={selected} matches={matches} />

      {error ? <p className="rdp-notice" role="alert">{error}</p>
        : notice && <p className="rdp-notice" role={notice.alert ? 'alert' : 'status'}>{notice.text}</p>}

      <button id="rdp-connect" className="primary-button rdp-submit" type="submit"
        aria-busy={submitting || undefined} disabled={submitting || !chatId || !address.trim()}>
        {actionLabel}
        {!submitting && <Icon name={actionLabel === 'Connect' ? 'arrow' : 'reload'} size={16} />}
      </button>

      <p className="rdp-info">Your smart card is redirected. Clipboard, drives and printers stay local.</p>
    </form>
  </div>;
}

function RemoteTask({ hosts, address, onAsk }) {
  const matches = matchingHosts(hosts, address);
  if (matches.length > 1) return <div className="rdp-work"><span>Several hosts use this address. Name the inventory host in chat to request a task.</span></div>;
  const [host] = matches;
  if (!host) return <div className="rdp-work">
    <span>To run commands separately, set up this computer in Wingman’s inventory.</span>
    <button type="button" className="outline-button small-button" onClick={() => onAsk(`Help me set up ${address} in the Windows host inventory. Ask me about the name, transport and permissions before adding it.`)}>Draft setup</button>
  </div>;
  return <div className="rdp-work">
    <span>Separate connection · {host.connection} · {host.name}{host.read_only ? ' (read-only)' : ''}{host.production ? ' (production)' : ''}. Each command needs approval.</span>
    <button type="button" className="outline-button small-button" onClick={() => onAsk(`${host.target}\nUse run_remote on inventory host ${host.name} to `)}>Draft task</button>
  </div>;
}

export function RemoteDesktopPanel({ head, chatId, view, onAsk, waiting, onShowChat, toast, onDismissToast, onError, refresh }) {
  const [hosts, setHosts] = useState(null);
  useEffect(() => {
    if (!chatId) return undefined;
    let disposed = false;
    api.rdp.hosts(chatId).then(list => { if (!disposed) setHosts(list); }, () => { if (!disposed) setHosts(null); });
    return () => { disposed = true; };
  }, [chatId, refresh]);
  const open = isSessionOpen(view);
  return <section id="rdp-panel" className="browser-panel rdp-panel" aria-label="Remote Desktop">
    <PanelHead head={head} scope={open ? view.address : 'This chat’s remote desktop'} />
    <ToastBar text={toast} onDismiss={onDismissToast} />
    <WaitingBar waiting={waiting} onShowChat={onShowChat} />
    {open ? <Desktop key={view.id} chatId={chatId} view={view} onError={onError} /> : <Connect key={view?.id} chatId={chatId} hosts={hosts ?? []} view={view} />}
    {view?.phase === 'signed-in' && hosts && <RemoteTask hosts={hosts} address={view.address} onAsk={onAsk} />}
  </section>;
}
