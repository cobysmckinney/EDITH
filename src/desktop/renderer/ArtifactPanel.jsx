import React, { useEffect, useRef, useState, memo } from 'react';
import { Icon } from './Icons.jsx';
import { ToastBar, WaitingBar } from './BrowserPanel.jsx';
import { PanelHead } from './PanelHead.jsx';
import { useStage } from './use-stage.js';
import { artifactDetail, kindIcon, kindLabel, linkView, openLabel, opensInOwnApp } from './artifact-view.js';

const api = window.wingman;
const SAVED_NOTICE_MS = 5000;

// A card for an artifact in the conversation: opens it in the panel. People
// read "Files" for the panel and its documents; "artifact" stays in code.
export function ArtifactCard({ artifact, onOpen }) {
  return <button type="button" className="artifact-card" data-artifact-id={artifact.id} onClick={() => onOpen(artifact.id)}
    title="Show in the Files panel">
    <span className={`artifact-kind artifact-kind-${artifact.kind}`} aria-hidden="true"><Icon name={kindIcon(artifact.kind)} size={18} /></span>
    <span className="artifact-card-text">
      <span className="artifact-card-title">{artifact.title}</span>
      <span className="artifact-card-detail">{artifactDetail(artifact)}{artifact.version > 1 ? ` · version ${artifact.version}` : ''}</span>
    </span>
    <span className="artifact-card-open">Open <Icon name="arrow" size={14} /></span>
  </button>;
}

// Loads the artifact into the panel's page (a native view owned by the main
// process) whenever it, its version or its file changes. Returns the view's state:
// { note, problem } once loaded, null while loading.
function useArtifactPage(chatId, artifact, onError) {
  const [view, setView] = useState(null);
  const request = useRef(0);
  const load = (action) => {
    const mine = ++request.current;
    setView(null);
    action().then(state => { if (request.current === mine) setView(state ?? { note: '', problem: '' }); },
      error => { if (request.current === mine) { setView({ note: '', problem: error?.message || 'The document could not be shown.' }); onError(error); } });
  };
  useEffect(() => { load(() => api.artifacts.show(chatId, artifact.id)); }, [chatId, artifact.id, artifact.version, artifact.updatedAt, artifact.name]);
  // The panel closed: the page shows nothing.
  useEffect(() => () => { request.current++; api.artifacts.clear().catch(() => {}); }, []);
  useEffect(() => api.chats.onEvent(event => {
    if (event?.type === 'artifact-view' && event.state && event.state.chatId === chatId && event.state.id === artifact.id) setView(event.state);
  }), [chatId, artifact.id]);
  return { view, reload: () => load(() => api.artifacts.reload()) };
}

// A link the page asked to open. The page itself cannot go anywhere: the
// user decides, seeing where it leads.
function useRequestedLink(artifactKey) {
  const [link, setLink] = useState(null);
  useEffect(() => { setLink(null); }, [artifactKey]);
  useEffect(() => api.chats.onEvent(event => { if (event?.type === 'artifact-link') { const next = linkView(event.url); if (next) setLink(next); } }), []);
  return [link, () => setLink(null)];
}

// The Files panel (board M1): the documents the chat in view made, one row
// of them, then the one picked. head: the panel's switch and buttons
// (PanelHead). artifact: the one shown, or null when the chat has none;
// artifacts: every artifact of the chat, for switching between them.
// waiting, onShowChat: as for the browser (WaitingBar); toast,
// onDismissToast: the window's toast while the panel has the whole place (ToastBar).
export const FilesPanel = memo(function FilesPanel({ chatId, conversation, artifact, artifacts, head, waiting = null, toast = '', onDismissToast, onShowChat, onPick, onOpenLink, onError }) {
  return <section id="artifact-panel" className="browser-panel artifact-panel" aria-label="This chat's files">
    <PanelHead head={head} scope="Documents this chat made" />
    {artifacts.length > 1 && <div id="files-list" className="files-list" role="group" aria-label="Files">
      {artifacts.map(item => <button key={item.id} type="button" className="files-item" data-artifact-id={item.id} aria-pressed={item.id === artifact?.id}
        onClick={() => onPick(item.id)} title={item.title}><Icon name={kindIcon(item.kind)} size={15} /><span>{item.title}</span></button>)}
    </div>}
    {artifact
      ? <FileView key={`${chatId}:${conversation}`} chatId={chatId} artifact={artifact} waiting={waiting} toast={toast} onDismissToast={onDismissToast}
        onShowChat={onShowChat} onOpenLink={onOpenLink} onError={onError} />
      : <>
        <ToastBar text={toast} onDismiss={onDismissToast} />
        <WaitingBar waiting={waiting} onShowChat={onShowChat} />
        <div className="browser-empty files-empty">
          <Icon name="doc" size={30} />
          <h2>No files in this chat yet</h2>
          <p>Ask for a report, a one-pager, a slide deck or a spreadsheet: Wingman makes it as a real file, and it shows here beside the conversation.</p>
        </div>
      </>}
  </section>;
});

// One document of the chat, shown in the panel's page (a native view).
function FileView({ chatId, artifact, waiting, toast, onDismissToast, onShowChat, onOpenLink, onError }) {
  const stage = useRef(null);
  const covered = useStage(stage, true, api.artifacts.setBounds);
  const { view, reload } = useArtifactPage(chatId, artifact, onError);
  const [link, dismissLink] = useRequestedLink(`${chatId}:${artifact.id}`);
  const [saved, setSaved] = useState('');
  useEffect(() => {
    if (!saved) return undefined;
    const timer = setTimeout(() => setSaved(''), SAVED_NOTICE_MS);
    return () => clearTimeout(timer);
  }, [saved]);
  const act = name => () => api.artifacts[name](chatId, artifact.id).catch(onError);
  const saveCopy = () => api.artifacts.saveAs(chatId, artifact.id).then(name => { if (name) setSaved(`Saved a copy as ${name}`); }, onError);
  const note = view?.problem || view?.note || '';
  return <>
    <header className="artifact-head">
      <span className={`artifact-kind artifact-kind-${artifact.kind}`} aria-hidden="true"><Icon name={kindIcon(artifact.kind)} size={17} /></span>
      <div className="artifact-heading">
        <h2 id="artifact-title" className="artifact-title">{artifact.title}</h2>
        <span className="artifact-detail">{artifactDetail(artifact)} · {artifact.name}</span>
      </div>
      <div className="browser-head-actions">
        <button type="button" id="artifact-reload" className="icon-button" onClick={reload} aria-label="Reload from the file" title="Reload from the file"><Icon name="reload" size={16} /></button>
        <button type="button" id="artifact-save" className="icon-button" onClick={saveCopy} aria-label="Save a copy" title="Save a copy…"><Icon name="download" size={16} /></button>
        {opensInOwnApp(artifact.kind) && <button type="button" id="artifact-open" className="icon-button" onClick={act('open')} aria-label={openLabel(artifact.kind)} title={openLabel(artifact.kind)}><Icon name="external" size={16} /></button>}
        <button type="button" id="artifact-reveal" className="icon-button" onClick={act('reveal')} aria-label="Show in its folder" title="Show in its folder"><Icon name="folder" size={16} /></button>
      </div>
    </header>
    <ToastBar text={toast} onDismiss={onDismissToast} />
    <WaitingBar waiting={waiting} onShowChat={onShowChat} />
    {note && <p className={`artifact-note${view?.problem ? ' artifact-problem' : ''}`} role={view?.problem ? 'alert' : 'note'}>{note}</p>}
    {saved && <p className="artifact-note" role="status">{saved}</p>}
    {link && <div className="artifact-link" role="status">
      <span className="artifact-link-text">This {kindLabel(artifact.kind).toLowerCase()} links to <strong>{link.host}</strong><span className="artifact-link-url">{link.shown}</span></span>
      <button type="button" className="outline-button small-button" onClick={() => { onOpenLink(link.url); dismissLink(); }}>Open in Wingman's browser</button>
      <button type="button" className="icon-button" onClick={dismissLink} aria-label="Dismiss">×</button>
    </div>}
    <div ref={stage} id="artifact-stage" className="browser-stage artifact-stage" aria-busy={view === null}>
      <p className="browser-stage-note">{covered ? 'The document is hidden while something is open over it.' : view === null ? 'Opening…' : ''}</p>
    </div>
  </>;
}
