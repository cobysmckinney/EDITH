import React, { useEffect, useRef, useState } from 'react';
import { PanelHead } from './PanelHead.jsx';
import { ToastBar, WaitingBar } from './BrowserPanel.jsx';
import { Icon } from './Icons.jsx';
import { disconnectNotice, matchingHosts } from './remote-desktop-view.js';
import { useStage } from './use-stage.js';

const api = window.wingman;
const phases = {
  confirming: 'Waiting for confirmation',
  starting: 'Starting Remote Desktop…',
  ready: 'Preparing the display…',
  connecting: 'Connecting… Choose your CAC when Windows Security opens.',
  connected: 'Connected · Signing in',
  'signed-in': 'Signed in',
};

export const isSessionOpen = view => Boolean(view && Object.hasOwn(phases, view.phase));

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
      <div>
        <strong>{view.address} · {view.port}</strong>
        <span role="status">{phases[view.phase]}</span>
      </div>
      {['connected', 'signed-in'].includes(view.phase) && <button type="button" className="outline-button small-button"
        onClick={() => setRevision(value => value + 1)}>Refresh display</button>}
      <Disconnect chatId={chatId} view={view} onError={onError} />
    </div>
    <Display key={revision} chatId={chatId} view={view} />
  </>;
}

function Connect({ chatId, hosts, view }) {
  const [address, setAddress] = useState(view?.address ?? '');
  const [port, setPort] = useState(String(view?.port ?? 3389));
  const [error, setError] = useState('');
  const [inventoryName, setInventoryName] = useState('');
  const matches = matchingHosts(hosts, address);
  const previous = address === view?.address && Number(port) === view?.port ? view : null;
  const selected = matches.find(host => host.name === inventoryName) ?? (matches.length === 1 ? matches[0] : null);
  const submit = event => {
    event.preventDefault();
    setError('');
    api.rdp.connect(chatId, address.trim(), Number(port)).catch(problem =>
      setError(problem?.message || 'Check the computer name and port, then try again.'));
  };
  return <div className="rdp-setup">
    <form onSubmit={submit} onChange={() => setError('')}>
      <Icon name="monitor" size={30} />
      <h2>Remote Desktop</h2>
      <p>Insert your CAC, then choose your smart card in Windows Security. Enter your PIN only there.</p>
      {hosts.length > 0 && <label className="field"><span>Windows inventory</span>
        <select value={selected?.name ?? ''} onChange={event => {
          setInventoryName(event.target.value);
          setAddress(hosts.find(host => host.name === event.target.value)?.address ?? '');
          setPort('3389');
        }}>
          <option value="">Enter a computer manually</option>
          {hosts.map(host => <option value={host.name} key={host.name}>{host.name} · {host.address}</option>)}
        </select>
        {(selected?.production || selected?.read_only) && <small className="rdp-policy">
          {selected.production && <strong>Production</strong>}
          {selected.read_only && <span>Wingman commands are read-only.</span>}
        </small>}
      </label>}
      <div className="rdp-target">
        <label className="field"><span>Computer</span><input id="rdp-address" required maxLength={253} autoComplete="off" spellCheck={false}
          placeholder="computer.example.org" value={address} onChange={event => { setAddress(event.target.value); setInventoryName(''); }} /></label>
        <label className="field"><span>Port</span><input id="rdp-port" type="number" required min={1} max={65535} value={port} onChange={event => setPort(event.target.value)} /></label>
      </div>
      {error ? <p role="alert">{error}</p> : previous?.phase === 'failed' ?
        <p role="alert">The Windows RDP client could not start or stopped unexpectedly. Check that your organization allows the Remote Desktop control and PowerShell.</p> :
        previous?.phase === 'ended' && <p role={previous.reason > 3 ? 'alert' : 'status'}>{disconnectNotice(previous.reason)}</p>}
      <button id="rdp-connect" className="primary-button" type="submit" disabled={!chatId || !address.trim()}>Connect <Icon name="arrow" size={16} /></button>
      <p className="rdp-info">Smart card redirection is on. Clipboard, drives and printers stay on this computer.</p>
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
    {open ? <Desktop key={view.id} chatId={chatId} view={view} onError={onError} /> : <Connect chatId={chatId} hosts={hosts ?? []} view={view} />}
    {view?.phase === 'signed-in' && hosts && <RemoteTask hosts={hosts} address={view.address} onAsk={onAsk} />}
  </section>;
}
