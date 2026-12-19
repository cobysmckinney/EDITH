import React from 'react';
import { BotAvatar } from './BotAvatar.jsx';
import { Icon, IconButton, CloseButton } from './Icons.jsx';
import { SidebarOpener } from './Sidebar.jsx';
import { withShortcut } from '../shortcuts.js';
import { IS_MAC } from './app-shortcuts.js';

// The active bot's browser and files share a panel and the controls
// for placing it beside the messages or across the window.
export function PanelHead({ head, scope, profile, working, expanded, onProfile }) {
  const { botName, botId, kind, files, solo, canSplit, wide, onKind, onWide, onClose, onChat } = head;
  const identity = <>
    <BotAvatar id={botId} size={28} state={working ? 'working' : 'still'} />
    <span className="panel-name vstack">
      <span className="panel-scope truncate">{scope}</span>
      {profile && <span className="caption truncate">{profile}</span>}
    </span>
  </>;
  return <div className="panel-head hstack">
    {solo && <><SidebarOpener />
      <IconButton id="panel-chat" icon="back" onClick={() => onChat(null)} label={`Back to ${botName}`} /></>}
    <div className="panel-owner hstack">
      {profile
        ? <button type="button" id="browser-profile" className="hstack" aria-expanded={expanded} aria-controls="browser-more"
          title={`${botName} · ${profile} · Browser options`} onClick={onProfile}>{identity}<Icon name="chevron" size={14} /></button>
        : identity}
    </div>
    <div id="panel-switch" className="panel-switch" role="group" aria-label="Show in the panel">
      <button type="button" id="panel-browser" aria-pressed={kind === 'browser'} onClick={() => onKind('browser')} aria-label="Browser" title="Browser">
        <Icon name="globe" size={16} /><span>Browser</span>
      </button>
      <button type="button" id="panel-files" aria-pressed={kind === 'files'} onClick={() => onKind('files')} title="Files"
        aria-label={files ? `Files (${files})` : 'Files'}><Icon name="doc" size={16} /><span>Files</span>{files > 0 && <span className="panel-count" aria-hidden="true">{files}</span>}</button>
    </div>
    {!solo && <span className="panel-head-actions hstack">
      {canSplit && <IconButton id="panel-wide" icon="expand" label="Use the whole window" onClick={onWide} aria-pressed={wide} />}
      <CloseButton id="panel-close" label="Close the panel" title={withShortcut('Close the panel', 'close-tab', { mac: IS_MAC })} onClick={onClose} />
    </span>}
  </div>;
}
