import React from 'react';
import { Button } from './ui.jsx';
import { Icon, IconButton, CloseButton } from './Icons.jsx';
import { SidebarOpener } from './Sidebar.jsx';
import { withShortcut } from '../shortcuts.js';
import { IS_MAC } from './app-shortcuts.js';

// The active bot's browser and files share a panel and the controls
// for placing it beside the messages or across the window.
export function PanelHead({ head, scope }) {
  const { kind, files, solo, canSplit, wide, onKind, onWide, onClose, onChat } = head;
  return <div className="panel-head hstack">
    {solo && <><SidebarOpener />
      <Button id="panel-chat" variant="text" className="panel-chat" icon="back" iconSize={15} onClick={() => onChat(null)} title="Back to bot">Bot</Button></>}
    <div id="panel-switch" className="panel-switch" role="group" aria-label="Show in the panel">
      <button type="button" id="panel-browser" aria-pressed={kind === 'browser'} onClick={() => onKind('browser')}><Icon name="globe" size={15} />Browser</button>
      <button type="button" id="panel-files" aria-pressed={kind === 'files'} onClick={() => onKind('files')}
        aria-label={files ? `Files (${files})` : 'Files'}><Icon name="doc" size={15} />Files{files > 0 && <span className="panel-count" aria-hidden="true">{files}</span>}</button>
    </div>
    <span className="panel-scope truncate caption">{scope}</span>
    {!solo && <span className="panel-head-actions hstack">
      {canSplit && <IconButton id="panel-wide" icon="expand" label="Use the whole window" onClick={onWide} aria-pressed={wide} />}
      <CloseButton id="panel-close" label="Close the panel" title={withShortcut('Close the panel', 'close-tab', { mac: IS_MAC })} onClick={onClose} />
    </span>}
  </div>;
}
