import React, { useCallback, useState } from 'react';
import { Icon } from './Icons.jsx';
import { Markdown } from './Markdown.jsx';
import { PageHeader, Empty, useLoader } from './ui.jsx';
import { skillBadge, skillStatsText, skillSourceText, LEARNING_MODE_LABELS } from './learning-view.js';

const api = window.edith;

function summary(skill) {
  if (skill.description) return skill.description;
  const paragraph = skill.content.split(/\n\s*\n/).map(part => part.replace(/^#+\s.*$/m, '').trim()).find(Boolean);
  return paragraph?.replace(/\s+/g, ' ').slice(0, 160) || 'Your workflow.';
}

// Versions of a learned skill, each with a plain-text diff against the one
// before it, and a button to bring an earlier version back.
function History({ name, refresh, onChanged, onError }) {
  const fetchHistory = useCallback(() => api.learning.history(name), [name]);
  const { data, error } = useLoader(fetchHistory, refresh);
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
      {shown === entry.version && <pre className="skill-diff" aria-label={`Changes in version ${entry.version}`}>{entry.diff}</pre>}
    </div>)}
  </div>;
}

function SkillRow({ skill, onUse, onChanged, onError }) {
  const [open, setOpen] = useState(false);
  const [history, setHistory] = useState(false);
  const badge = skillBadge(skill);
  const stats = skillStatsText(skill);
  const source = skillSourceText(skill);
  const undo = () => api.learning.undo(skill.name).then(onChanged).catch(onError);
  const archive = () => api.learning.archive(skill.name).then(onChanged).catch(onError);
  return <div className="row">
    <button type="button" className="row-head" aria-expanded={open} onClick={() => setOpen(value => !value)}>
      <div className="row-main">
        <div className="row-title"><span>{skill.name}</span>{badge && <span className={`tag ${badge.tone}`}>{badge.label}</span>}</div>
        <div className="row-sub">{summary(skill)}</div>
        {stats && <div className="row-sub skill-stats">{stats}</div>}
        {source && <div className="row-sub skill-stats">{source}</div>}
      </div>
    </button>
    {open && <div className="row-body">
      {skill.example && <p className="page-note">For example: {skill.example}</p>}
      <div className="report"><Markdown text={skill.content} /></div>
      <div className="row-actions">
        <button type="button" className="primary-button small-button" onClick={() => onUse(skill)}>Use in chat</button>
        {skill.learned && <button type="button" className="outline-button small-button" aria-expanded={history} onClick={() => setHistory(value => !value)}>History</button>}
        {skill.learned && skill.learned.version > 0 && <button type="button" className="text-button small-button" onClick={undo}>Undo last change</button>}
        {skill.learned?.origin === 'learned' && <button type="button" className="text-button small-button" onClick={archive}>Archive</button>}
      </div>
      {history && <History name={skill.name} refresh={skill.learned?.version} onChanged={onChanged} onError={onError} />}
    </div>}
  </div>;
}

function Suggestion({ item, onDecide }) {
  const [open, setOpen] = useState(false);
  return <div className="row">
    <button type="button" className="row-head" aria-expanded={open} onClick={() => setOpen(value => !value)}>
      <div className="row-main">
        <div className="row-title"><span>{item.name}</span><span className="tag tag-brass">{item.kind === 'skill' ? (item.mode === 'update' ? 'Update' : 'New skill') : item.kind}</span></div>
        <div className="row-sub">{item.title}</div>
        {item.reason && <div className="row-sub">{item.reason}</div>}
      </div>
    </button>
    {open && item.preview && <div className="row-body"><pre className="skill-diff">{item.preview}</pre></div>}
    <div className="row-actions">
      <button type="button" className="primary-button small-button" onClick={() => onDecide(item.id, 'approve')}>Approve</button>
      <button type="button" className="text-button small-button" onClick={() => onDecide(item.id, 'reject')}>Reject</button>
    </div>
  </div>;
}

function Learning({ view, onChanged, onError }) {
  const setMode = mode => api.learning.setMode(mode).then(onChanged).catch(onError);
  const decide = (id, decision) => api.learning.decide(id, decision).then(onChanged).catch(onError);
  const unarchive = name => api.learning.unarchive(name).then(onChanged).catch(onError);
  return <>
    <h2 className="section-title">Learning</h2>
    <div className="field learning-mode">
      <span>After multi-step tasks, EDITH reviews what it did and keeps what is reusable.</span>
      <select value={view.mode} onChange={event => setMode(event.target.value)} aria-label="Learning mode">
        {Object.entries(LEARNING_MODE_LABELS).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
      </select>
    </div>
    {view.suggestions.length > 0 && <div className="rows">{view.suggestions.map(item => <Suggestion key={item.id} item={item} onDecide={decide} />)}</div>}
    {view.archived.length > 0 && <details className="archived-skills">
      <summary>Archived skills ({view.archived.length})</summary>
      <div className="rows">{view.archived.map(item => <div className="rule-row" key={item.name}>
        <div className="row-main"><strong>{item.name}</strong> <span className="row-sub">{item.description}</span></div>
        <button type="button" className="text-button small-button" onClick={() => unarchive(item.name)}>Restore</button>
      </div>)}</div>
    </details>}
  </>;
}

export function SkillsPage({ refresh, onError, onCompose }) {
  const [version, setVersion] = useState(0);
  const { data, error } = useLoader(api.skills, `${refresh}:${version}`);
  const { data: learning } = useLoader(api.learning.view, `${refresh}:${version}`);
  const changed = () => setVersion(value => value + 1);
  const personal = data?.filter(skill => !skill.builtIn) ?? [];
  const builtIn = data?.filter(skill => skill.builtIn) ?? [];
  const use = skill => onCompose(`/skills run ${skill.name} `);
  return <main className="page" aria-label="Skills">
    <PageHeader title="Skills" description="Step-by-step workflows EDITH follows. It picks a matching one on its own, or you can start one here.">
      <button className="outline-button" onClick={() => api.openFolder('skills').catch(onError)}><Icon name="folder" size={15} /> Open folder</button>
      <button className="outline-button" title="Point EDITH at a folder of SOPs, a document or a web page and it saves a skill for each procedure" onClick={() => onCompose('/learn ')}><Icon name="layers" size={15} /> Learn from documents</button>
      <button className="primary-button" onClick={() => onCompose('/author-skill ')}><Icon name="plus" size={16} /> Teach a new skill</button>
    </PageHeader>
    {error && <p className="load-error">{error}</p>}
    {learning && <Learning view={learning} onChanged={changed} onError={onError} />}
    {data && <>
      <h2 className="section-title">Yours</h2>
      {personal.length
        ? <div className="rows">{personal.map(skill => <SkillRow key={skill.name} skill={skill} onUse={use} onChanged={changed} onError={onError} />)}</div>
        : <Empty title="No skills of your own yet">Teach one by describing a task you repeat, have EDITH learn your SOPs from a folder or a web page, or let it learn from your work. Either way the steps are written down for next time.</Empty>}
      <h2 className="section-title">Built in</h2>
      <div className="rows">{builtIn.map(skill => <SkillRow key={skill.name} skill={skill} onUse={use} onChanged={changed} onError={onError} />)}</div>
    </>}
  </main>;
}
