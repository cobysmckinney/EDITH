import React, { useState } from 'react';
import { useSubmission } from './EditorForm.jsx';
import { Button, SettingsGroup, Toggle, CopyButton, FormError, SettingsLink } from './ui.jsx';
import { displayVersion } from '../../update/version-scheme.js';

const api = window.orion;

// The host chooses the folders and asks for confirmation before any
// replacement. The only value passed back on import is the review id.
export function DataTransferSettings({ onError }) {
  const [withKeys, setWithKeys] = useState(false);
  const [exported, setExported] = useState(null);
  const [preview, setPreview] = useState(null);
  const [restarting, setRestarting] = useState(false);
  const { run, saving, error } = useSubmission(async action => {
    if (action === 'import') {
      if (await api.dataImport(preview.id)) setRestarting(true);
      return;
    }
    const exporting = action === 'export';
    const result = await (exporting ? api.dataExport(withKeys) : api.dataImportPreview());
    if (result) {
      setExported(exporting ? result : null);
      setPreview(exporting ? null : result);
    }
  });
  const busy = saving || restarting;
  return <SettingsGroup id="settings-transfer" title="Move to another computer"
    description="Move your bots, their skills and memory, conversations, scheduled tasks, tools, rules and settings in one folder. Choose your own export on the new computer to review it before importing."
    action={<span className="folder-list">
      <Button small icon="folder" disabled={busy} onClick={() => run('export')}> Export…</Button>
      <Button small disabled={busy} onClick={() => run('preview')}>Import…</Button>
    </span>}>
    <Toggle id="export-keys" label="Include API keys" checked={withKeys} disabled={busy} onChange={setWithKeys}
      description="Off by default. When on, your provider and search keys are saved in the export in plain text: keep the folder private and delete it once imported." />
    <FormError>{error}</FormError>
    {busy && <p className="settings-empty" role="status">{restarting ? 'Importing your setup and restarting Orion…' : 'Preparing the transfer…'}</p>}
    {exported && <div className="transfer-result" role="status">
      <p><strong>Exported to</strong> <code>{exported.folder}</code></p>
      <ul>{exported.categories.map(category => <li key={category.label}>{category.label} ({category.files} {category.files === 1 ? 'file' : 'files'})</li>)}</ul>
      <p className="settings-empty">{exported.keysIncluded ? 'Any API keys in this export are in plain text. Keep the folder private.' : 'API keys were left out.'}</p>
      <p><strong>Left out of this export</strong></p>
      <ul>{exported.notMoved.map(item => <li key={item}>{item}</li>)}</ul>
    </div>}
    {preview && <div className="transfer-result">
      <p><strong>{preview.folder}</strong>{preview.createdAt && ` · exported ${preview.createdAt.slice(0, 10)}`}{preview.edith && ` from Orion ${displayVersion(preview.edith)}`}</p>
      <ul>{preview.categories.map(category => <li key={category.label}>{category.label}{category.conflict && <span className="tag tag-rose">replaces data here</span>}</li>)}</ul>
      {preview.categories.some(category => category.conflict) && <p className="settings-empty">Orion backs up the items marked above in <code>{preview.dataFolder}/import-backup-…</code> before replacing them.</p>}
      <p className="settings-empty">{preview.keysIncluded ? 'This export includes API keys.' : <>Re-enter your keys in <SettingsLink tab="models" /> after importing.</>} Reconnect GitHub, Microsoft 365 and websites on this computer.</p>
      <Button small variant="primary" disabled={busy} onClick={() => run('import')}>Import and restart…</Button>
      <details>
        <summary>What stays on this computer</summary>
        <ul>{preview.notMoved.map(item => <li key={item}>{item}</li>)}</ul>
      </details>
      <details>
        <summary>Import from a terminal</summary>
        <p className="settings-empty">Quit Orion, let background tasks finish, then run this command in {preview.terminal ?? 'a terminal'}.</p>
        <div className="transfer-command hstack"><code>{preview.command}</code>
          <CopyButton key={preview.id} text={preview.command} onError={onError} resetMs={null} /></div>
      </details>
    </div>}
  </SettingsGroup>;
}
