import React from 'react';
import { Icon } from './Icons.jsx';
import { SidebarOpener } from './Sidebar.jsx';
import { withShortcut } from '../shortcuts.js';
import { IS_MAC } from './app-shortcuts.js';

// The top of the right panel (board M1, #754): the switch between Browser,
// Files and (on Windows) Remote Desktop, a line that says whose they are (always
// the chat in view), then the expand and close buttons. With the whole
// place (solo) the panel has the sidebar button and "Chat" instead, which
// brings the conversation back.
// head: { kind, files, rdp, rdpActive, solo, canSplit, wide, onKind, onWide, onClose, onChat }
// from App (one object per change, so the memoized panels keep still);
// scope: the panel's own line ("This chat's browser · 2 tabs").
export function PanelHead({ head, scope }) {
  const { kind, files, solo, canSplit, wide, onKind, onWide, onClose, onChat } = head;
  return <div className="panel-head">
    {solo && <><SidebarOpener />
      <button type="button" id="panel-chat" className="text-button panel-chat" onClick={() => onChat(null)} title="Back to the chat"><Icon name="back" size={15} />Chat</button></>}
    <div id="panel-switch" className="panel-switch" role="group" aria-label="Show in the panel">
      <button type="button" id="panel-browser" aria-pressed={kind === 'browser'} onClick={() => onKind('browser')}><Icon name="globe" size={15} />Browser</button>
      <button type="button" id="panel-files" aria-pressed={kind === 'files'} onClick={() => onKind('files')}
        aria-label={files ? `Files (${files})` : 'Files'}><Icon name="doc" size={15} />Files{files > 0 && <span className="panel-count" aria-hidden="true">{files}</span>}</button>
      {head.rdp && <button type="button" id="panel-rdp" aria-pressed={kind === 'rdp'} onClick={() => onKind('rdp')} title="Remote Desktop">
        <Icon name="monitor" size={15} />RDP{head.rdpActive && <span className="rdp-dot" />}</button>}
    </div>
    <span className="panel-scope">{scope}</span>
    {!solo && <span className="panel-head-actions">
      {canSplit && <button type="button" id="panel-wide" className="icon-button" onClick={onWide} aria-pressed={wide}
        aria-label="Use the whole window" title="Use the whole window"><Icon name="expand" size={16} /></button>}
      <button type="button" id="panel-close" className="icon-button" onClick={onClose} aria-label="Close the panel" title={withShortcut('Close the panel', 'close-tab', { mac: IS_MAC })}>×</button>
    </span>}
  </div>;
}
