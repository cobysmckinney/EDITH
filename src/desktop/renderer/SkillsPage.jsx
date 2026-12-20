import React, { memo, useState } from 'react';
import { MAIN_BOT } from './bot-appearance.js';
import { Markdown } from './Markdown.jsx';
import { EditorDialog, useSubmission } from './EditorForm.jsx';
import { LoadError } from './LoadError.jsx';
import { Button, FormError, LibraryPanel, PageHeader, Empty, ExpandableRow, SearchField, SettingsLink, useLoader, LineDiff } from './ui.jsx';
import { skillBadge, skillStatsText, skillSourceText, canEditSkill, suggestionChanges, filterSkills, skippedSkillFiles, LEARNING_MODE_LABELS,
  skillTitle, skillIdText, skillSummaryText } from './learning-view.js';

const api = window.orion;

// A text editor for skill Markdown with Save and Cancel. onSave resolves when
// the text was saved; main checks it and its refusal is shown here.
function SkillTextEditor({ initial, label, saveLabel, note, onSave, onCancel }) {
  const [draft, setDraft] = useState(initial);
  const { run: save, saving, error, setError } = useSubmission(() => onSave(draft));
  return <div className="skill-editor" aria-busy={saving}>
    <textarea rows={16} value={draft} aria-label={label} disabled={saving} spellCheck={false} onChange={event => { setDraft(event.target.value); setError(''); }} />
    <p className="page-note">{draft.length.toLocaleString()} characters. {note}</p>
    <FormError>{error}</FormError>
    <div className="row-actions">
      <Button small disabled={saving} onClick={onCancel}>Cancel</Button>
      <Button variant="primary" small disabled={saving || !draft.trim() || draft === initial} onClick={save}>{saveLabel}</Button>
    </div>
  </div>;
}

// Opens a personal skill's Markdown and saves the edit as its next version.
function SkillEditor({ botId, name, onSaved, onCancel }) {
  const source = useLoader(() => api.learning.source(botId, name), 0, name);
  const data = source.data;
  if (!data) return <LoadError request={source} label="this skill" loading />;
  return <SkillTextEditor initial={data.text} label={`Edit the skill ${name}`} saveLabel="Save as new version"
    note="Saving keeps the current version in Versions, and Undo brings it back."
    onSave={text => api.learning.edit(botId, name, text, data.version, data.revision).then(onSaved)} onCancel={onCancel} />;
}

// Versions of a learned skill, each with a plain-text diff against the one
// it replaced, and a button to bring an earlier version back.
function History({ botId, name, refresh, onChanged, onError }) {
  const history = useLoader(() => api.learning.history(botId, name), refresh, name);
  const [shown, setShown] = useState(null);
  const { run: restore, saving } = useSubmission(version => api.learning.restore(botId, name, version).then(onChanged), onError);
  if (!history.data || history.error) return <LoadError request={history} label="skill history" loading />;
  return <div className="skill-history">
    {history.data.map(entry => <div key={entry.version} className="history-version">
      <div className="row-actions">
        <Button variant="text" small aria-expanded={shown === entry.version}
          onClick={() => setShown(value => (value === entry.version ? null : entry.version))}>
          Version {entry.version}{entry.current ? ' (current)' : ''}{entry.updated ? ` · ${new Date(entry.updated).toLocaleString()}` : ''}
        </Button>
        {!entry.current && <Button small disabled={saving} onClick={() => restore(entry.version)}>Restore</Button>}
      </div>
      {shown === entry.version && <LineDiff diff={entry.diff} label={`Changes in version ${entry.version}`} />}
    </div>)}
  </div>;
}

function SkillRow({ botId, skill, onUse, onChanged, onError }) {
  const [history, setHistory] = useState(false);
  const [editing, setEditing] = useState(false);
  const saved = () => { setEditing(false); onChanged(); };
  const badge = skillBadge(skill);
  const stats = skillStatsText(skill);
  const source = skillSourceText(skill);
  const undo = () => api.learning.undo(botId, skill.name, skill.learned.version).then(onChanged).catch(onError);
  const archive = () => api.learning.archive(botId, skill.name, skill.learned.version).then(onChanged).catch(onError);
  // The title and summary are for people (#753); the id is what /skills run
  // and the model use, shown when the title does not already say it.
  const id = skillIdText(skill);
  return <ExpandableRow data-skill-name={skill.name}
    title={<><span>{skillTitle(skill)}</span>{id && <code className="skill-id truncate caption">{id}</code>}{badge && <span className={skill.builtIn ? 'sr-only' : `tag ${badge.tone}`}>{badge.label}</span>}</>}
    sub={<>
      <div className="row-sub">{skillSummaryText(skill)}</div>
      {stats && <div className="row-sub skill-stats">{stats}</div>}
      {source && <div className="row-sub skill-stats">{source}</div>}
    </>}>
    {skill.example && <p className="page-note">For example: {skill.example}</p>}
    {editing
      ? <SkillEditor botId={botId} name={skill.name} onSaved={saved} onCancel={() => setEditing(false)} />
      : <div className="report"><Markdown text={skill.content} /></div>}
    <div className="row-actions">
      <Button variant="primary" small onClick={() => onUse(skill)}>Use skill</Button>
      {canEditSkill(skill) && !editing && <Button small onClick={() => setEditing(true)}>Edit</Button>}
      {skill.learned && <Button small aria-expanded={history} onClick={() => setHistory(value => !value)}>Versions</Button>}
      {skill.learned && skill.learned.version > 0 && <Button variant="text" small onClick={undo}>Undo last change</Button>}
      {skill.learned?.origin === 'learned' && <Button variant="text" small onClick={archive}>Archive</Button>}
    </div>
    {history && <History botId={botId} name={skill.name} refresh={skill.learned?.version} onChanged={onChanged} onError={onError} />}
  </ExpandableRow>;
}

// A queued suggestion. An update or merge shows the lines it adds and removes
// against the current skill; a suggested skill can be edited before approval.
function Suggestion({ item, onDecide, onError }) {
  // Keep the revision the editor opened, even if the list reloads while
  // the user is correcting the suggested procedure.
  const [editing, setEditing] = useState(null);
  const changes = suggestionChanges(item);
  const decide = decision => onDecide(item, decision).catch(onError);
  return <ExpandableRow
    title={<><span>{item.name}</span><span className="tag tag-brass">{item.kind === 'skill' ? (item.mode === 'update' ? 'Update' : 'New skill') : item.kind}</span></>}
    sub={<>
      <div className="row-sub">{item.title}</div>
      {item.reason && <div className="row-sub">{item.reason}</div>}
    </>}
    footer={editing
      ? <SkillTextEditor initial={editing.preview} label={`Edit the suggestion for ${item.name}`} saveLabel="Approve edited"
        note="Your text is saved instead of the suggested one."
        onSave={text => onDecide(editing, 'approve', text)} onCancel={() => setEditing(null)} />
      : <div className="row-actions">
        <Button variant="primary" small onClick={() => decide('approve')}>Approve</Button>
        {item.editable && <Button small onClick={() => setEditing(item)}>Edit, then approve</Button>}
        <Button variant="text" small onClick={() => decide('reject')}>Reject</Button>
      </div>}>
    {!editing && changes.text && (changes.isDiff
      ? <>
        <p className="page-note">Against the current skill: {changes.added} added, {changes.removed} removed.</p>
        <LineDiff diff={changes.text} label={`Changes suggested for ${item.name}`} />
      </>
      : <pre className="skill-diff">{changes.text}</pre>)}
  </ExpandableRow>;
}

// The learning mode is set in one place, Settings, Behavior (#753, #756): here it is
// named, with a link there.
function LearningMode({ mode }) {
  return <p className="page-note learning-mode">
    Learning from your work · <strong>{LEARNING_MODE_LABELS[mode] ?? mode}</strong> · <SettingsLink tab="behavior" anchor="learning" />
  </p>;
}

// Learning's suggestions waiting for a decision, and the archived skills.
function Learning({ botId, view, onChanged, onError }) {
  // Resolves when the decision was applied; the caller shows a refusal.
  const decide = async (item, decision, text = null) => {
    const result = await api.learning.decide(botId, item.id, decision, text, item.revision);
    onChanged();
    if (result.warning) onError(new Error(result.warning));
  };
  const unarchive = name => api.learning.unarchive(botId, name).then(onChanged).catch(onError);
  if (!view.suggestions.length && !view.archived.length) return null;
  return <>
    <h2 className="section-title">Learning</h2>
    {view.suggestions.length > 0 && <div className="rows">{view.suggestions.map(item => <Suggestion key={item.id} item={item} onDecide={decide} onError={onError} />)}</div>}
    {view.archived.length > 0 && <details className="archived-skills subtext">
      <summary>Archived skills ({view.archived.length})</summary>
      <div className="rows">{view.archived.map(item => <div className="rule-row hstack" key={item.name}>
        <div className="row-main"><strong>{item.name}</strong> <span className="row-sub">{item.description}</span></div>
        <Button variant="text" small onClick={() => unarchive(item.name)}>Restore</Button>
      </div>)}</div>
    </details>}
  </>;
}

// Files in the skills folder that Orion left out, each with the reason. The
// names and reasons are shown as text.
function SkippedFiles({ files }) {
  if (!files.length) return null;
  return <div role="status" aria-label="Skipped files">
    <p className="page-note">Skipped files: Orion could not load {files.length === 1 ? 'this file' : 'these files'} from your skills folder.</p>
    <dl className="row-facts">{files.map(({ file, reason }) => <React.Fragment key={file}><dt>{file}</dt><dd>{reason}</dd></React.Fragment>)}</dl>
  </div>;
}

// Open only on request. Show the exact Markdown main will save as plain text.
function PstackDialog({ botId, onClose, onChanged }) {
  const catalog = useLoader(() => api.learning.pstackCatalog());
  const [review, setReview] = useState(null);
  const { run, saving, error } = useSubmission(async name => {
    if (name) {
      setReview(null);
      setReview(await api.learning.pstackPreview(botId, name));
    } else {
      await api.learning.pstackInstall(botId, review.id);
      onChanged();
      onClose();
    }
  });
  return <EditorDialog className="task-dialog" label="Add a pstack skill" onCancel={onClose}>
    <div className="skill-editor" aria-busy={saving}>
      <h2>Add a pstack skill</h2>
      <p className="page-note">Review the Markdown from Cursor’s public pstack repository on GitHub. Only this bot gets the skill. Start it by name. Scripts, plugins and linked files are not installed.</p>
      <LoadError request={catalog} label="pstack skills" loading />
      {catalog.data && <select aria-label="pstack skill" disabled={saving} defaultValue="" onChange={event => run(event.target.value)}>
        <option value="" disabled>Choose a skill…</option>
        {catalog.data.map(name => <option key={name}>{name}</option>)}
      </select>}
      {review && <>
        <p className="page-note">{review.name}</p>
        <textarea readOnly rows={12} value={review.content} aria-label="Skill instructions" />
        <FormError>{review.problem}</FormError>
      </>}
      <FormError>{error}</FormError>
      <div className="row-actions">
        <Button small disabled={saving} onClick={onClose}>Cancel</Button>
        <Button small variant="primary" disabled={saving || !review || Boolean(review.problem)} onClick={() => run()}>
          {saving ? 'Working…' : 'Add to this bot'}
        </Button>
      </div>
    </div>
  </EditorDialog>;
}

export const SkillsPage = memo(function SkillsPage({ botId, refresh, onError, onCompose, onChanged, embedded }) {
  const [pstack, setPstack] = useState(false);
  const [version, setVersion] = useState(0);
  const revision = `${refresh}:${version}`;
  const skills = useLoader(() => api.skills(botId), revision, botId);
  const lessons = useLoader(() => api.learning.view(botId), revision, botId);
  const data = skills.data;
  const learning = lessons.data;
  const [query, setQuery] = useState('');
  const changed = () => { setVersion(value => value + 1); onChanged?.(); };
  const searching = Boolean(query.trim());
  const shown = filterSkills(data, query);
  const personal = shown.filter(skill => !skill.builtIn);
  const builtIn = shown.filter(skill => skill.builtIn);
  const compose = text => onCompose(botId ?? MAIN_BOT, text);
  const use = skill => compose(`/skills run ${skill.name} `);
  return <LibraryPanel label="Skills" embedded={embedded}>
    <PageHeader description="Orion can pick a matching skill. Start pstack skills here or ask for one by name.">
      <Button icon="download" iconSize={15} onClick={() => setPstack(true)}> Add from pstack</Button>
      <Button icon="folder" iconSize={15} onClick={() => api.openFolder('skills', botId).catch(onError)}> Open folder</Button>
      <Button icon="layers" iconSize={15} title="Point Orion at a folder of SOPs, a document or a web page and it saves a skill for each procedure"
        onClick={() => compose('/learn ')}> Learn from documents</Button>
      <Button variant="primary" icon="plus" iconSize={16} onClick={() => compose('/author-skill ')}> Teach a new skill</Button>
    </PageHeader>
    {pstack && <PstackDialog botId={botId} onChanged={changed} onClose={() => setPstack(false)} />}
    {learning && <LearningMode mode={learning.mode} />}
    <LoadError request={skills} label="skills" />
    <LoadError request={lessons} label="suggestions" />
    {learning && <Learning botId={botId} view={learning} onChanged={changed} onError={onError} />}
    {data?.length > 0 && <div className="page-toolbar">
      <SearchField value={query} onChange={setQuery} placeholder="Search skills" label="Search skills" />
    </div>}
    {data && searching && !shown.length && <Empty title="Nothing matches">Try other words.</Empty>}
    {data && (!searching || personal.length > 0) && <>
      <h2 className="section-title">Yours</h2>
      <SkippedFiles files={skippedSkillFiles(learning)} />
      {personal.length
        ? <div className="rows">{personal.map(skill => <SkillRow botId={botId} key={skill.name} skill={skill} onUse={use} onChanged={changed} onError={onError} />)}</div>
        : <Empty title="No skills of your own yet">Describe a task you repeat, or teach Orion from a document, folder or web page.</Empty>}
    </>}
    {data && (!searching || builtIn.length > 0) && <>
      <h2 className="section-title">Built in</h2>
      <div className="rows">{builtIn.map(skill => <SkillRow botId={botId} key={skill.name} skill={skill} onUse={use} onChanged={changed} onError={onError} />)}</div>
    </>}
  </LibraryPanel>;
});
