import React, { useState } from 'react';
import { Icon } from './Icons.jsx';
import { SettingsGroup, Toggle, CopyButton, SettingsLink } from './ui.jsx';
import { displayVersion } from '../../update/version-scheme.js';

const api = window.wingman;

// Settings, Tools and folders: moving Wingman's data to another computer.
// Export writes a folder chosen in the main process's dialog. Import refuses
// while Wingman runs, so choosing an export shows what it holds and the
// command that imports it once Wingman is closed.
export function DataTransferSettings({ onError }) {
  const [withKeys, setWithKeys] = useState(false);
  const [exported, setExported] = useState(null);
  const [preview, setPreview] = useState(null);
  // Each preview gets its own Copy button (it says Copied until the next one).
  const [previews, setPreviews] = useState(0);
  const runExport = () => api.dataExport(withKeys).then(result => { if (result) { setExported(result); setPreview(null); } }, onError);
  const runPreview = () => api.dataImportPreview().then(result => { if (result) { setPreview(result); setExported(null); setPreviews(count => count + 1); } }, onError);
  return <SettingsGroup id="settings-transfer" title="Move to another computer"
    description="Export copies your memories, skills, custom tools, subagents, scripts, conversations, schedule, bots, permission rules, usage totals, browser bookmarks and history, and settings into a folder. Import it with Wingman on the other computer."
    action={<span className="folder-list">
      <button type="button" className="outline-button small-button" onClick={runExport}><Icon name="folder" size={14} /> Export…</button>
      <button type="button" className="outline-button small-button" onClick={runPreview}>Import…</button>
    </span>}>
    <Toggle id="export-keys" label="Include API keys" checked={withKeys} onChange={setWithKeys}
      description="Off by default. When on, your provider and search keys are saved in the export in plain text: keep the folder private and delete it once imported." />
    {exported && <div className="transfer-result" role="status">
      <p><strong>Exported to</strong> <code>{exported.folder}</code></p>
      <ul>{exported.categories.map(category => <li key={category.label}>{category.label} ({category.files} {category.files === 1 ? 'file' : 'files'})</li>)}</ul>
      <p className="settings-empty">{exported.keysIncluded ? 'Any API keys in this export are in plain text. Keep the folder private.' : 'API keys were left out.'}</p>
      <p><strong>Left out of this export</strong></p>
      <ul>{exported.notMoved.map(item => <li key={item}>{item}</li>)}</ul>
    </div>}
    {preview && <div className="transfer-result">
      <p><strong>{preview.folder}</strong>{preview.createdAt && ` · exported ${preview.createdAt.slice(0, 10)}`}{preview.edith && ` from Wingman ${displayVersion(preview.edith)}`}</p>
      <ul>{preview.categories.map(category => <li key={category.label}>{category.label}{category.conflict && <span className="tag tag-rose">replaces data here</span>}</li>)}</ul>
      <p className="settings-empty">Close Wingman (and let chats finishing in the background end), then run this in {preview.terminal ?? 'a terminal'}:</p>
      <div className="transfer-command"><code>{preview.command}</code>
        <CopyButton key={previews} text={preview.command} onError={onError} resetMs={null} /></div>
      {preview.categories.some(category => category.conflict) && <p className="settings-empty">With --replace, the data it replaces is moved to {preview.dataFolder ?? 'your Wingman data folder'}/import-backup-…, not deleted.</p>}
      <p className="settings-empty">Afterwards: {preview.keysIncluded ? '' : <>enter your API keys again in <SettingsLink tab="models" />; </>}sign in to Microsoft 365 and to websites in Wingman's browser again. Not in an export: {preview.notMoved.join('; ')}.</p>
    </div>}
  </SettingsGroup>;
}
