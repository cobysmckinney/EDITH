import React, { useState, memo } from 'react';
import { LoadError } from './LoadError.jsx';
import { useFields, useSubmission } from './EditorForm.jsx';
import { Button, FormError, LineDiff, PageHeader, Empty, ConfirmButton, ExpandableRow, Field, SearchField, useLoader, useOfferedFilter, whenLabel } from './ui.jsx';
import {
  filterScripts, allTags, scriptBadges, runRequestText, runStatsText, diffLineKind, importFileLine, importedNotice, restoredNotice,
  SCRIPT_NAME_INPUT_PATTERN,
} from './scripts-view.js';

const api = window.orion;

// Everything here is rendered as text: script code, diffs and descriptions
// never become HTML.
function Badges({ script }) {
  const badges = scriptBadges(script);
  if (!badges.length) return null;
  return <span className="script-badges">{badges.map(badge =>
    <span key={badge.label} className={`script-badge script-badge-${badge.tone}`} title={badge.title}>{badge.label}</span>)}</span>;
}

function DiffView({ diff }) {
  if (!diff) return null;
  if (!diff.text) return <p className="page-note">{diff.note || 'No differences.'}</p>;
  const lines = diff.text.split('\n').map(text => ({ text, kind: diffLineKind(text) }));
  return <LineDiff lines={lines} className="script-code script-diff" label={`Changes from version ${diff.from} to ${diff.to}`} />;
}

function Parameters({ parameters }) {
  if (!parameters?.length) return <p className="page-note">No parameters.</p>;
  return <table className="script-params">
    <thead><tr><th>Parameter</th><th>Type</th><th>Required</th><th>Details</th></tr></thead>
    <tbody>{parameters.map(parameter => <tr key={parameter.name}>
      <td><code>-{parameter.name}</code></td>
      <td>{parameter.type || 'any'}</td>
      <td>{parameter.mandatory ? 'Yes' : 'No'}</td>
      <td>{[parameter.help, parameter.validate_set ? `One of: ${parameter.validate_set.join(', ')}` : '',
        parameter.default != null ? `Default: ${parameter.default}` : ''].filter(Boolean).join(' · ')}</td>
    </tr>)}</tbody>
  </table>;
}

// The form for a file the user chose in the main process's dialog: where it
// is, what the check found and the whole text, then a name and description.
// It holds a token for that file, never a path; a file with syntax errors has
// no token and cannot be imported.
function ImportForm({ preview, onImported, onCancel }) {
  const { values: { name, description }, input } = useFields({ name: preview.name, description: preview.description });
  // The name of an existing script this import would add a version to.
  const [taken, setTaken] = useState(preview.exists ? preview.name : '');
  const importable = Boolean(preview.token);
  const replaces = taken !== '' && taken === name.trim();
  const { submit, saving, error, setError } = useSubmission(async () => {
    if (!importable) return;
    const result = await api.importScript(preview.token, { name: name.trim(), description: description.trim(), overwrite: replaces });
    if (result.exists) setTaken(name.trim());
    else if (result.error) setError(result.error);
    else onImported(result);
  });
  return <form className="editor" onSubmit={submit} aria-busy={saving} aria-label="Import a script">
    <h2>Import {preview.file}</h2>
    <p className="page-note">{importFileLine(preview)}</p>
    {!importable && <>
      <p className="load-error" role="alert">This file has syntax errors, so it was not imported.</p>
      <ul className="script-risks">{preview.errors.map((problem, index) => <li key={index}>Line {problem.line}, column {problem.column}: {problem.message}</li>)}</ul>
    </>}
    {preview.admin && <p className="page-note">Needs administrator rights{preview.admin.length ? `: ${preview.admin.join('; ')}` : ''}</p>}
    {preview.risks.length > 0 && <ul className="script-risks">{preview.risks.map(risk => <li key={`${risk.category}-${risk.label}`}>⚠ {risk.label}{risk.reason ? ` — ${risk.reason}` : ''}</li>)}</ul>}
    {importable && <fieldset className="editor-grid" disabled={saving}>
      <Field label="Name" hint="Letters, digits, - and _. This is how Orion and you refer to the script.">
        <input {...input('name')} maxLength={64} pattern={SCRIPT_NAME_INPUT_PATTERN} required autoFocus />
      </Field>
      <div className="wide"><Field label="Description" hint="What the script does. Taken from the script's own help when it has some.">
        <textarea rows={3} {...input('description')} maxLength={2000} required />
      </Field></div>
    </fieldset>}
    <pre className="script-code" aria-label={`Contents of ${preview.file}`}><code>{preview.text}</code></pre>
    {replaces && <p className="page-note" role="status">A script named {taken} already exists. Importing saves this file as its next version; earlier versions are kept.</p>}
    <FormError>{error}</FormError>
    <div className="editor-actions">
      <Button disabled={saving} onClick={onCancel}>{importable ? 'Cancel' : 'Close'}</Button>
      {importable && <Button type="submit" variant="primary" disabled={saving}>{replaces ? 'Import as a new version' : 'Import'}</Button>}
    </div>
  </form>;
}

function ScriptDetail({ name, onCompose, onChanged, onError }) {
  // Keep the picker focused while the selected version loads. Never show
  // the previous version's code, risk notes or actions under the new number.
  const [choice, setChoice] = useState(null);
  const [showDiff, setShowDiff] = useState(false);
  const [notice, setNotice] = useState('');
  const request = useLoader(() => api.script(name, choice?.version), null, choice?.version);
  const detail = request.data;
  const versions = detail?.versions ?? choice?.versions;
  const choose = version => { setChoice(version ? { version, versions } : null); setNotice(''); };
  const { saving, run } = useSubmission(action => action(), onError);
  const exportScript = async () => {
    const result = await api.exportScript(name);
    if (result) setNotice(`Exported to ${result.path}`);
  };
  const restore = async () => {
    const value = await api.restoreScript(name, detail.version);
    setNotice(restoredNotice(detail, value));
    setShowDiff(false);
    setChoice(null);
    await onChanged();
  };
  const remove = () => api.deleteScript(name).then(onChanged);
  const previous = detail && detail.version < detail.current_version;
  return <>
    {versions && <div className="script-versions wrap-row">
      <label>Version{' '}
        <select value={detail?.version ?? choice?.version} disabled={saving} onChange={event => choose(Number(event.target.value))} aria-label="Version">
          {[...versions].reverse().map(record => <option key={record.version} value={record.version}>
            v{record.version} · {whenLabel(record.at)}</option>)}
        </select>
      </label>
      {detail?.version > 1 && <Button small onClick={() => setShowDiff(value => !value)} aria-pressed={showDiff}>
        {showDiff ? 'Hide changes' : `Changes from v${detail.version - 1}`}</Button>}
      {previous && <Button small disabled={saving} onClick={() => run(restore)}>Restore this version</Button>}
    </div>}
    {notice && <p className="page-note" role="status">{notice}</p>}
    {!detail ? <LoadError request={request} label="this script" loading /> : <>
      <p className="page-note">{detail.description}</p>
      <p className="page-note">{runStatsText(detail, whenLabel)} · version {detail.version} of {detail.current_version} · {detail.origin === 'user' ? 'written by you' : detail.origin === 'learned' ? 'learned' : 'saved by Orion'}</p>
      {detail.modified_outside_orion && <p className="load-error">script.ps1 was changed outside Orion after it was saved.</p>}
      {detail.requires?.admin?.required && <p className="page-note">Needs administrator rights: {detail.requires.admin.reasons.join('; ')}</p>}
      {detail.risks?.length > 0 && <ul className="script-risks">{detail.risks.map(risk => <li key={`${risk.category}-${risk.label}`}>⚠ {risk.label}{risk.reason ? ` — ${risk.reason}` : ''}</li>)}</ul>}
      <h3 className="section-title">Parameters</h3>
      <Parameters parameters={detail.parameters} />
      {showDiff && <DiffView diff={detail.diff} />}
      <pre className="script-code" aria-label={`${detail.name} version ${detail.version}`}><code>{detail.text}</code></pre>
      <div className="row-actions">
        {previous ? <Button small disabled={saving} onClick={() => choose(null)}>View current version</Button> : <>
          <Button variant="primary" small disabled={saving} onClick={() => onCompose(runRequestText(detail))}>Ask Orion to run</Button>
          <Button small disabled={saving} onClick={() => run(exportScript)}>Export…</Button>
          <ConfirmButton disabled={saving} confirmLabel="Delete? Click again" onConfirm={() => run(remove)}>Delete</ConfirmButton>
        </>}
      </div>
    </>}
  </>;
}

function ScriptRow({ script, onCompose, onChanged, onError }) {
  return <ExpandableRow title={<><span>{script.name}</span> <span className="script-version caption">v{script.version}</span> <Badges script={script} /></>}
    sub={<>
      <div className="row-sub">{script.description}</div>
      <div className="row-sub">{runStatsText(script, whenLabel)}{script.tags?.length ? ` · ${script.tags.join(', ')}` : ''}</div>
    </>}>
    <ScriptDetail name={script.name} onCompose={onCompose} onChanged={onChanged} onError={onError} />
  </ExpandableRow>;
}

export const ScriptsPage = memo(function ScriptsPage({ refresh, onError, onCompose }) {
  const library = useLoader(api.scripts, refresh);
  const { data, reload } = library;
  const [query, setQuery] = useState('');
  const [preview, setPreview] = useState(null);
  const [notice, setNotice] = useState('');
  const chooseImport = () => api.chooseScriptImport().then(value => { if (value) { setNotice(''); setPreview(value); } }, onError);
  const imported = result => { setPreview(null); setNotice(importedNotice(result)); reload(); };
  const scripts = data?.scripts ?? [];
  const tags = allTags(scripts);
  const [tag, setTag] = useOfferedFilter(tags);
  const shown = filterScripts(scripts, query, tag);
  return <main className="page" aria-label="Scripts">
    <PageHeader description="Reuse saved PowerShell scripts. Orion checks parameters and asks before running them.">
      <Button icon="plus" iconSize={15} onClick={chooseImport}> Import…</Button>
      <Button icon="folder" iconSize={15} onClick={() => api.openFolder('scripts').catch(onError)}> Open folder</Button>
    </PageHeader>
    <LoadError request={library} label="scripts" />
    {preview && <ImportForm key={preview.token ?? preview.path} preview={preview} onImported={imported} onCancel={() => setPreview(null)} />}
    {notice && <p className="form-ok" role="status">{notice}</p>}
    {data && (scripts.length
      ? <>
        <div className="script-filters">
          <SearchField value={query} onChange={setQuery} maxLength={200} placeholder="Search scripts" label="Search scripts" />
          {tags.length > 0 && <select aria-label="Filter by tag" value={tag} onChange={event => setTag(event.target.value)}>
            <option value="">All tags</option>
            {tags.map(value => <option key={value} value={value}>{value}</option>)}
          </select>}
        </div>
        {shown.length
          ? <div className="rows">{shown.map(script => <ScriptRow key={script.name} script={script} onCompose={onCompose} onChanged={reload} onError={onError} />)}</div>
          : <Empty title="No matching scripts">Try other words or another tag.</Empty>}
      </>
      : <Empty title="No saved scripts yet">When a script Orion wrote works for you, ask it to save the script, or import a .ps1 file you already have. Saved scripts keep every version and can be run again with new parameters.</Empty>)}
  </main>;
});
