import React, { useState } from 'react';
import { Icon } from './Icons.jsx';
import { Markdown } from './Markdown.jsx';
import { PageHeader, Empty, useLoader } from './ui.jsx';

const api = window.edith;

function summary(skill) {
  if (skill.description) return skill.description;
  const paragraph = skill.content.split(/\n\s*\n/).map(part => part.replace(/^#+\s.*$/m, '').trim()).find(Boolean);
  return paragraph?.replace(/\s+/g, ' ').slice(0, 160) || 'Your workflow.';
}

function SkillRow({ skill, onUse }) {
  const [open, setOpen] = useState(false);
  return <div className="row">
    <button type="button" className="row-head" aria-expanded={open} onClick={() => setOpen(value => !value)}>
      <div className="row-main">
        <div className="row-title"><span>{skill.name}</span></div>
        <div className="row-sub">{summary(skill)}</div>
      </div>
    </button>
    {open && <div className="row-body">
      {skill.example && <p className="page-note">For example: {skill.example}</p>}
      <div className="report"><Markdown text={skill.content} /></div>
      <div className="row-actions">
        <button type="button" className="primary-button small-button" onClick={() => onUse(skill)}>Use in chat</button>
      </div>
    </div>}
  </div>;
}

export function SkillsPage({ refresh, onError, onCompose }) {
  const { data, error } = useLoader(api.skills, refresh);
  const personal = data?.filter(skill => !skill.builtIn) ?? [];
  const builtIn = data?.filter(skill => skill.builtIn) ?? [];
  const use = skill => onCompose(`/skills run ${skill.name} `);
  return <main className="page" aria-label="Skills">
    <PageHeader title="Skills" description="Step-by-step workflows EDITH follows. It picks a matching one on its own, or you can start one here.">
      <button className="outline-button" onClick={() => api.openFolder('skills').catch(onError)}><Icon name="folder" size={15} /> Open folder</button>
      <button className="primary-button" onClick={() => onCompose('/author-skill ')}><Icon name="plus" size={16} /> Teach a new skill</button>
    </PageHeader>
    {error && <p className="load-error">{error}</p>}
    {data && <>
      <h2 className="section-title">Yours</h2>
      {personal.length
        ? <div className="rows">{personal.map(skill => <SkillRow key={skill.name} skill={skill} onUse={use} />)}</div>
        : <Empty title="No skills of your own yet">Teach one by describing a task you repeat. EDITH asks questions, then writes the steps down for next time.</Empty>}
      <h2 className="section-title">Built in</h2>
      <div className="rows">{builtIn.map(skill => <SkillRow key={skill.name} skill={skill} onUse={use} />)}</div>
    </>}
  </main>;
}
