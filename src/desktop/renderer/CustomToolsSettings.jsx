import React from 'react';
import { Icon } from './Icons.jsx';
import { SettingsGroup, useLoader } from './ui.jsx';

const api = window.wingman;

// Settings, Custom tools: every file in ~/.edith/tools with the tool it
// defines, or why it did not load. The renderer only reads this view; tool
// files are written by the user (or /tools new <name>).
export function CustomToolsSettings({ onError }) {
  const { data, error, reload } = useLoader(api.customTools);
  const open = () => api.openFolder('tools').catch(onError);
  const tools = data?.tools ?? [];
  return <SettingsGroup id="settings-custom-tools" title="Custom tools"
    description="JavaScript modules in your tools folder that give Wingman extra tools. Send /tools new <name> to Wingman for a template."
    action={<span className="folder-list">
      <button type="button" className="text-button small-button" onClick={() => reload()}>Refresh</button>
      <button type="button" className="outline-button small-button" onClick={open}><Icon name="folder" size={14} /> Open folder</button>
    </span>}>
    {tools.length ? tools.map(tool => <div className="rule-row custom-tool-row" key={tool.file}>
      <div className="row-main">
        <span className={`tag ${tool.error ? 'tag-rose' : ''}`}>{tool.error ? 'Did not load' : tool.effect === 'read-only' ? 'Read-only' : 'Can change things'}</span>
        {tool.name && <strong>{tool.name}</strong>}
        <code>{tool.file}</code>
        {tool.error && <span className="form-error custom-tool-error">{tool.error}</span>}
      </div>
    </div>) : data && <p className="settings-empty">No custom tools yet.</p>}
    {error && <p className="form-error">{error}</p>}
  </SettingsGroup>;
}
