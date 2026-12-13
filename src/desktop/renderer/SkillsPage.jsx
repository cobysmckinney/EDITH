import React, { memo, useState } from 'react';
import { Icon } from './Icons.jsx';
import { Markdown } from './Markdown.jsx';
import { PageHeader, Empty, ExpandableRow, SearchField, SettingsLink, useLoader, LineDiff } from './ui.jsx';
import { skillBadge, skillStatsText, skillSourceText, canEditSkill, suggestionChanges, filterSkills, skippedSkillFiles, LEARNING_MODE_LABELS,
  skillTitle, skillIdText, skillSummaryText } from './learning-view.js';

const api = window.wingman;

// A text editor for skill Markdown with Save and Cancel. onSave resolves when
// the text was saved; main checks it and its refusal is shown here.
function SkillTextEditor({ initial, label, saveLabel, note, onSave, onCancel }) {
  const [draft, setDraft] = useState(initial);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const save = () => {
    setSaving(true);
    onSave(draft).catch(problem => { setError(problem?.message || String(problem)); setSaving(false); });
  };
  return <div className="skill-editor">
    <textarea rows={16} value={draft} aria-label={label} spellCheck={false} onChange={event => { setDraft(event.target.value); setError(''); }} />
    <p className="page-note">{draft.length.toLocaleString()} characters. {note}</p>
    {error && <p className="form-error" role="alert">{error}</p>}
    <div className="row-actions">
      <button type="button" className="outline-button small-button" onClick={onCancel}>Cancel</button>
      <button type="button" className="primary-button small-button" disabled={saving || !draft.trim() || draft === initial} onClick={save}>{saveLabel}</button>
    </div>
  </div>;
}

// Opens a personal skill's Markdown and saves the edit as its next version.
function SkillEditor({ name, onSaved, onCancel }) {
  const { data, error } = useLoader(() => api.learning.source(name), 0, name);
  if (error) return <p className="load-error">{error}</p>;
  if (!data) return <p className="page-note">Loading…</p>;
  return <SkillTextEditor initial={data.text} label={`Edit the skill ${name}`} saveLabel="Save as new version"
    note="Saving keeps the current version in History, and Undo brings it back."
    onSave={text => api.learning.edit(name, text, data.version).then(onSaved)} onCancel={onCancel} />;
}

// Versions of a learned skill, each with a plain-text diff against the one
// it replaced, and a button to bring an earlier version back.
function History({ name, refresh, onChanged, onError }) {
  const { data, error } = useLoader(() => api.learning.history(name), refresh, name);
  const [shown, setShown] = useState(null);
  if (error) return <p className="load-error">{error}</p>;
  if (!data) return <p className="page-note">Loading history…</p>;
  const restore = version => api.learning.restore(name, version).then(onChanged).catch(onError);
  return <div className="skill-history">
    {data.map(entry => <div key={entry.version} className="history-version">
      <div className="row-actions">
        <button type="button" className="text-button small-button" aria-expanded={shown === entry.version}
          onClick={() => setShown(value => (value === entry.version ? null : entry.version))}>
          Version {entry.version}{entry.current ? ' (current)' : ''}{entry.updated ? ` · ${new Date(entry.updated).toLocaleString()}` : ''}
        </button>
        {!entry.current && <button type="button" className="outline-button small-button" onClick={() => restore(entry.version)}>Restore</button>}
      </div>
      {shown === entry.version && <LineDiff diff={entry.diff} label={`Changes in version ${entry.version}`} />}
    </div>)}
  </div>;
}

function SkillRow({ skill, onUse, onChanged, onError }) {
  const [history, setHistory] = useState(false);
  const [editing, setEditing] = useState(false);
  const saved = () => { setEditing(false); onChanged(); };
  const badge = skillBadge(skill);
  const stats = skillStatsText(skill);
  const source = skillSourceText(skill);
  const undo = () => api.learning.undo(skill.name).then(onChanged).catch(onError);
  const archive = () => api.learning.archive(skill.name).then(onChanged).catch(onError);
  // The title and summary are for people (#753); the id is what /skills run
  // and the model use, shown when the title does not already say it.
  const id = skillIdText(skill);
  return <ExpandableRow data-skill-name={skill.name}
    title={<><span>{skillTitle(skill)}</span>{id && <code className="skill-id">{id}</code>}{badge && <span className={`tag ${badge.tone}`}>{badge.label}</span>}</>}
    sub={<>
      <div className="row-sub">{skillSummaryText(skill)}</div>
      {stats && <div className="row-sub skill-stats">{stats}</div>}
      {source && <div className="row-sub skill-stats">{source}</div>}
    </>}>
    {skill.example && <p className="page-note">For example: {skill.example}</p>}
    {editing
      ? <SkillEditor name={skill.name} onSaved={saved} onCancel={() => setEditing(false)} />
      : <div className="report"><Markdown text={skill.content} /></div>}
    <div className="row-actions">
      <button type="button" className="primary-button small-button" onClick={() => onUse(skill)}>Use in chat</button>
      {canEditSkill(skill) && !editing && <button type="button" className="outline-button small-button" onClick={() => setEditing(true)}>Edit</button>}
      {skill.learned && <button type="button" className="outline-button small-button" aria-expanded={history} onClick={() => setHistory(value => !value)}>History</button>}
      {skill.learned && skill.learned.version > 0 && <button type="button" className="text-button small-button" onClick={undo}>Undo last change</button>}
      {skill.learned?.origin === 'learned' && <button type="button" className="text-button small-button" onClick={archive}>Archive</button>}
    </div>
    {history && <History name={skill.name} refresh={skill.learned?.version} onChanged={onChanged} onError={onError} />}
  </ExpandableRow>;
}

// A queued suggestion. An update or merge shows the lines it adds and removes
// against the current skill; a suggested skill can be edited before approval.
function Suggestion({ item, onDecide, onError }) {
  const [editing, setEditing] = useState(false);
  const changes = suggestionChanges(item);
  const decide = decision => onDecide(item.id, decision).catch(onError);
  return <ExpandableRow
    title={<><span>{item.name}</span><span className="tag tag-brass">{item.kind === 'skill' ? (item.mode === 'update' ? 'Update' : 'New skill') : item.kind}</span></>}
    sub={<>
      <div className="row-sub">{item.title}</div>
      {item.reason && <div className="row-sub">{item.reason}</div>}
    </>}
    footer={editing
      ? <SkillTextEditor initial={item.preview} label={`Edit the suggestion for ${item.name}`} saveLabel="Approve edited"
        note="Your text is saved instead of the suggested one."
        onSave={text => onDecide(item.id, 'approve', text)} onCancel={() => setEditing(false)} />
      : <div className="row-actions">
        <button type="button" className="primary-button small-button" onClick={() => decide('approve')}>Approve</button>
        {item.editable && <button type="button" className="outline-button small-button" onClick={() => setEditing(true)}>Edit, then approve</button>}
        <button type="button" className="text-button small-button" onClick={() => decide('reject')}>Reject</button>
      </div>}>
    {!editing && changes.text && (changes.isDiff
      ? <>
        <p className="page-note">Against the current skill: {changes.added} added, {changes.removed} removed.</p>
        <LineDiff diff={changes.text} label={`Changes suggested for ${item.name}`} />
      </>
      : <pre className="skill-diff">{changes.text}</pre>)}
  </ExpandableRow>;
}

// The learning mode is set in one place, Settings, Learning details (#753, #756): here it is
// named, with a link there.
function LearningMode({ mode }) {
  return <p className="page-note learning-mode">
    Learning from your work: <strong>{LEARNING_MODE_LABELS[mode] ?? mode}</strong>. After multi-step tasks Wingman reviews what it did and keeps what is reusable.
    Change it in <SettingsLink tab="learning" />.
  </p>;
}

// Learning's suggestions waiting for a decision, and the archived skills.
function Learning({ view, onChanged, onError }) {
  // Resolves when the decision was applied; the caller shows a refusal.
  const decide = (id, decision, text = null) => api.learning.decide(id, decision, text).then(onChanged);
  const unarchive = name => api.learning.unarchive(name).then(onChanged).catch(onError);
  if (!view.suggestions.length && !view.archived.length) return null;
  return <>
    <h2 className="section-title">Learning</h2>
    {view.suggestions.length > 0 && <div className="rows">{view.suggestions.map(item => <Suggestion key={item.id} item={item} onDecide={decide} onError={onError} />)}</div>}
    {view.archived.length > 0 && <details className="archived-skills">
      <summary>Archived skills ({view.archived.length})</summary>
      <div className="rows">{view.archived.map(item => <div className="rule-row" key={item.name}>
        <div className="row-main"><strong>{item.name}</strong> <span className="row-sub">{item.description}</span></div>
        <button type="button" className="text-button small-button" onClick={() => unarchive(item.name)}>Restore</button>
      </div>)}</div>
    </details>}
  </>;
}

// Files in the skills folder that Wingman left out, each with the reason. The
// names and reasons are shown as text.
function SkippedFiles({ files }) {
  if (!files.length) return null;
  return <div role="status" aria-label="Skipped files">
    <p className="page-note">Skipped files: Wingman could not load {files.length === 1 ? 'this file' : 'these files'} from your skills folder.</p>
    <dl className="row-facts">{files.map(({ file, reason }) => <React.Fragment key={file}><dt>{file}</dt><dd>{reason}</dd></React.Fragment>)}</dl>
  </div>;
}

export const SkillsPage = memo(function SkillsPage({ refresh, onError, onCompose }) {
  const [version, setVersion] = useState(0);
  const { data, error } = useLoader(api.skills, `${refresh}:${version}`);
  const { data: learning } = useLoader(api.learning.view, `${refresh}:${version}`);
  const [query, setQuery] = useState('');
  const changed = () => setVersion(value => value + 1);
  const searching = Boolean(query.trim());
  const shown = filterSkills(data, query);
  const personal = shown.filter(skill => !skill.builtIn);
  const builtIn = shown.filter(skill => skill.builtIn);
  const use = skill => onCompose(`/skills run ${skill.name} `);
  return <main className="page" aria-label="Skills">
    <PageHeader title="Skills" description="Step-by-step workflows Wingman follows. It picks a matching one on its own, or you can start one here.">
      <button className="outline-button" onClick={() => api.openFolder('skills').catch(onError)}><Icon name="folder" size={15} /> Open folder</button>
      <button className="outline-button" title="Point Wingman at a folder of SOPs, a document or a web page and it saves a skill for each procedure" onClick={() => onCompose('/learn ')}><Icon name="layers" size={15} /> Learn from documents</button>
      <button className="primary-button" onClick={() => onCompose('/author-skill ')}><Icon name="plus" size={16} /> Teach a new skill</button>
    </PageHeader>
    {learning && <LearningMode mode={learning.mode} />}
    {error && <p className="load-error">{error}</p>}
    {learning && <Learning view={learning} onChanged={changed} onError={onError} />}
    {data?.length > 0 && <div className="page-toolbar">
      <SearchField value={query} onChange={setQuery} placeholder="Search skills" label="Search skills" />
    </div>}
    {data && searching && !shown.length && <Empty title="Nothing matches">Try other words.</Empty>}
    {data && (!searching || personal.length > 0) && <>
      <h2 className="section-title">Yours</h2>
      <SkippedFiles files={skippedSkillFiles(learning)} />
      {personal.length
        ? <div className="rows">{personal.map(skill => <SkillRow key={skill.name} skill={skill} onUse={use} onChanged={changed} onError={onError} />)}</div>
        : <Empty title="No skills of your own yet">Teach one by describing a task you repeat, have Wingman learn your SOPs from a folder or a web page, or let it learn from your work. Either way the steps are written down for next time.</Empty>}
    </>}
    {data && (!searching || builtIn.length > 0) && <>
      <h2 className="section-title">Built in</h2>
      <div className="rows">{builtIn.map(skill => <SkillRow key={skill.name} skill={skill} onUse={use} onChanged={changed} onError={onError} />)}</div>
    </>}
  </main>;
});
