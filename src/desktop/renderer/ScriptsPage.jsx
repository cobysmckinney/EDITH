import React, { useEffect, useState } from 'react';
import { Icon } from './Icons.jsx';
import { PageHeader, Empty, ConfirmButton, Field, useLoader, whenLabel } from './ui.jsx';
import {
  filterScripts, allTags, scriptBadges, runRequestText, runStatsText, diffLineKind, importFileLine, importedNotice, restoredNotice,
  SCRIPT_NAME_INPUT_PATTERN,
} from './scripts-view.js';

const api = window.edith;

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
  return <pre className="script-code script-diff" aria-label={`Changes from version ${diff.from} to ${diff.to}`}>
    {diff.text.split('\n').map((line, index) => <span key={index} className={`diff-${diffLineKind(line)}`}>{line}{'\n'}</span>)}
  </pre>;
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
  const [name, setName] = useState(preview.name);
  const [description, setDescription] = useState(preview.description);
  // The name of an existing script this import would add a version to.
  const [taken, setTaken] = useState(preview.exists ? preview.name : '');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const importable = Boolean(preview.token);
  const replaces = taken !== '' && taken === name.trim();
  const submit = event => {
    event.preventDefault();
    setError('');
    setBusy(true);
    api.importScript(preview.token, { name: name.trim(), description: description.trim(), overwrite: replaces }).then(result => {
      if (result.exists) setTaken(name.trim());
      else if (result.error) setError(result.error);
      else onImported(result);
    }, problem => setError(problem.message)).finally(() => setBusy(false));
  };
  return <form className="editor" onSubmit={submit} aria-label="Import a script">
    <h2>Import {preview.file}</h2>
    <p className="page-note">{importFileLine(preview)}</p>
    {!importable && <>
      <p className="load-error" role="alert">This file has syntax errors, so it was not imported.</p>
      <ul className="script-risks">{preview.errors.map((problem, index) => <li key={index}>Line {problem.line}, column {problem.column}: {problem.message}</li>)}</ul>
    </>}
    {preview.admin && <p className="page-note">Needs administrator rights{preview.admin.length ? `: ${preview.admin.join('; ')}` : ''}</p>}
    {preview.risks.length > 0 && <ul className="script-risks">{preview.risks.map(risk => <li key={`${risk.category}-${risk.label}`}>⚠ {risk.label}{risk.reason ? ` — ${risk.reason}` : ''}</li>)}</ul>}
    {importable && <div className="editor-grid">
      <Field label="Name" hint="Letters, digits, - and _. This is how EDITH and you refer to the script.">
        <input value={name} onChange={event => setName(event.target.value)} maxLength={64} pattern={SCRIPT_NAME_INPUT_PATTERN} required autoFocus />
      </Field>
      <div className="wide"><Field label="Description" hint="What the script does. Taken from the script's own help when it has some.">
        <textarea rows={3} value={description} onChange={event => setDescription(event.target.value)} maxLength={2000} required />
      </Field></div>
    </div>}
    <pre className="script-code" aria-label={`Contents of ${preview.file}`}><code>{preview.text}</code></pre>
    {replaces && <p className="page-note" role="status">A script named {taken} already exists. Importing saves this file as its next version; earlier versions are kept.</p>}
    {error && <p className="form-error" role="alert">{error}</p>}
    <div className="editor-actions">
      <button type="button" className="outline-button" onClick={onCancel}>{importable ? 'Cancel' : 'Close'}</button>
      {importable && <button type="submit" className="primary-button" disabled={busy}>{replaces ? 'Import as a new version' : 'Import'}</button>}
    </div>
  </form>;
}

function ScriptDetail({ name, onCompose, onDeleted, onChanged, onError }) {
  const [version, setVersion] = useState(null);
  const [detail, setDetail] = useState(null);
  const [showDiff, setShowDiff] = useState(false);
  const [notice, setNotice] = useState('');
  useEffect(() => {
    let live = true;
    api.script(name, version ?? undefined).then(value => { if (live) setDetail(value); }, onError);
    return () => { live = false; };
  }, [name, version, onError]);
  if (!detail) return <div className="row-body"><p className="page-note">Loading…</p></div>;
  const exportScript = () => api.exportScript(name).then(result => { if (result) setNotice(`Exported to ${result.path}`); }, onError);
  const remove = () => api.deleteScript(name).then(onDeleted, onError);
  // Saves the shown earlier version as the next version; nothing is removed.
  const restore = () => api.restoreScript(name, detail.version).then(value => {
    setNotice(restoredNotice(detail, value));
    setShowDiff(false);
    setDetail(value);
    setVersion(null);
    onChanged();
  }, onError);
  return <div className="row-body">
    <p className="page-note">{detail.description}</p>
    <p className="page-note">{runStatsText(detail, whenLabel)} · version {detail.version} of {detail.current_version} · {detail.origin === 'user' ? 'written by you' : detail.origin === 'learned' ? 'learned' : 'saved by EDITH'}</p>
    {detail.modified_outside_edith && <p className="load-error">script.ps1 was changed outside EDITH after it was saved.</p>}
    {detail.requires?.admin?.required && <p className="page-note">Needs administrator rights: {detail.requires.admin.reasons.join('; ')}</p>}
    {detail.risks?.length > 0 && <ul className="script-risks">{detail.risks.map(risk => <li key={`${risk.category}-${risk.label}`}>⚠ {risk.label}{risk.reason ? ` — ${risk.reason}` : ''}</li>)}</ul>}
    <h3 className="section-title">Parameters</h3>
    <Parameters parameters={detail.parameters} />
    <div className="script-versions">
      <label>Version{' '}
        <select value={detail.version} onChange={event => setVersion(Number(event.target.value))} aria-label="Version">
          {[...detail.versions].reverse().map(record => <option key={record.version} value={record.version}>
            v{record.version} · {whenLabel(record.at)}</option>)}
        </select>
      </label>
      {detail.version > 1 && <button type="button" className="outline-button small-button" onClick={() => setShowDiff(value => !value)} aria-pressed={showDiff}>
        {showDiff ? 'Hide changes' : `Changes from v${detail.version - 1}`}</button>}
      {detail.version < detail.current_version && <button type="button" className="outline-button small-button" onClick={restore}>Restore this version</button>}
    </div>
    {showDiff && <DiffView diff={detail.diff} />}
    <pre className="script-code" aria-label={`${detail.name} version ${detail.version}`}><code>{detail.text}</code></pre>
    {notice && <p className="page-note" role="status">{notice}</p>}
    <div className="row-actions">
      <button type="button" className="primary-button small-button" onClick={() => onCompose(runRequestText(detail))}>Ask EDITH to run</button>
      <button type="button" className="outline-button small-button" onClick={exportScript}>Export…</button>
      <ConfirmButton confirmLabel="Delete? Click again" onConfirm={remove}>Delete</ConfirmButton>
    </div>
  </div>;
}

function ScriptRow({ script, onCompose, onDeleted, onChanged, onError }) {
  const [open, setOpen] = useState(false);
  return <div className="row">
    <button type="button" className="row-head" aria-expanded={open} onClick={() => setOpen(value => !value)}>
      <div className="row-main">
        <div className="row-title"><span>{script.name}</span> <span className="script-version">v{script.version}</span> <Badges script={script} /></div>
        <div className="row-sub">{script.description}</div>
        <div className="row-sub">{runStatsText(script, whenLabel)}{script.tags?.length ? ` · ${script.tags.join(', ')}` : ''}</div>
      </div>
    </button>
    {open && <ScriptDetail name={script.name} onCompose={onCompose} onDeleted={onDeleted} onChanged={onChanged} onError={onError} />}
  </div>;
}

export function ScriptsPage({ refresh, onError, onCompose }) {
  const { data, error, reload } = useLoader(api.scripts, refresh);
  const [query, setQuery] = useState('');
  const [tag, setTag] = useState('');
  const [preview, setPreview] = useState(null);
  const [notice, setNotice] = useState('');
  const chooseImport = () => api.chooseScriptImport().then(value => { if (value) { setNotice(''); setPreview(value); } }, onError);
  const imported = result => { setPreview(null); setNotice(importedNotice(result)); reload(); };
  const scripts = data?.scripts ?? [];
  const shown = filterScripts(scripts, query, tag);
  const tags = allTags(scripts);
  return <main className="page" aria-label="Scripts">
    <PageHeader title="Scripts" description="PowerShell scripts that worked, saved as reusable, versioned tools. EDITH runs them with checked parameters after you approve.">
      <button className="outline-button" onClick={chooseImport}><Icon name="plus" size={15} /> Import…</button>
      <button className="outline-button" onClick={() => api.openFolder('scripts').catch(onError)}><Icon name="folder" size={15} /> Open folder</button>
    </PageHeader>
    {error && <p className="load-error">{error}</p>}
    {preview && <ImportForm key={preview.token ?? preview.path} preview={preview} onImported={imported} onCancel={() => setPreview(null)} />}
    {notice && <p className="form-ok" role="status">{notice}</p>}
    {data && (scripts.length
      ? <>
        <div className="script-filters">
          <input type="search" className="script-search" placeholder="Search scripts" aria-label="Search scripts" value={query} maxLength={200}
            onChange={event => setQuery(event.target.value)} />
          {tags.length > 0 && <select aria-label="Filter by tag" value={tag} onChange={event => setTag(event.target.value)}>
            <option value="">All tags</option>
            {tags.map(value => <option key={value} value={value}>{value}</option>)}
          </select>}
        </div>
        {shown.length
          ? <div className="rows">{shown.map(script => <ScriptRow key={script.name} script={script} onCompose={onCompose} onDeleted={reload} onChanged={reload} onError={onError} />)}</div>
          : <Empty title="No matching scripts">Try other words or another tag.</Empty>}
      </>
      : <Empty title="No saved scripts yet">When a script EDITH wrote works for you, ask it to save the script, or import a .ps1 file you already have. Saved scripts keep every version and can be run again with new parameters.</Empty>)}
  </main>;
}
