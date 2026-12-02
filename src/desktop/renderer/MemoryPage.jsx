import React, { useMemo, useState, memo } from 'react';
import { Icon } from './Icons.jsx';
import { PageHeader, Field, Empty, ConfirmButton, ExpandableRow, SearchField, useLoader, whenLabel } from './ui.jsx';
import { provenanceTag, scopeTags, splitMemories, memoryFacts, matchesMemory } from './memory-view.js';

const api = window.edith;

export const MEMORY_TYPES = [
  ['user', 'About you'], ['preference', 'Preference'], ['project', 'Project'], ['reference', 'Reference'], ['fact', 'Fact'],
];
const typeLabel = type => MEMORY_TYPES.find(([id]) => id === type)?.[1] ?? type;
const slug = text => text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64);

function MemoryEditor({ memory, onSave, onCancel }) {
  const editing = Boolean(memory);
  const [fields, setFields] = useState(memory ?? { name: '', description: '', type: 'preference', content: '' });
  const [error, setError] = useState('');
  const change = (key, value) => setFields(previous => ({ ...previous, [key]: value }));
  const submit = event => {
    event.preventDefault();
    const name = editing ? fields.name : slug(fields.name || fields.description);
    // create: main refuses a name that is taken instead of replacing that memory.
    onSave({ name, description: fields.description, type: fields.type, content: fields.content, create: !editing }).catch(problem => setError(problem.message));
  };
  return <form className="editor" onSubmit={submit}>
    <h2>{editing ? `Edit ${fields.name}` : 'Add a memory'}</h2>
    <div className="editor-grid">
      <Field label="Summary" hint="One line, shown in the list and in every request.">
        <input value={fields.description} onChange={event => change('description', event.target.value)} maxLength={200} required autoFocus />
      </Field>
      <Field label="Kind">
        <select value={fields.type} onChange={event => change('type', event.target.value)}>
          {MEMORY_TYPES.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
        </select>
      </Field>
      {!editing && <Field label="Short name" hint="Optional. Lowercase words joined by dashes; made from the summary if left empty.">
        <input value={fields.name} onChange={event => change('name', event.target.value)} maxLength={64} placeholder="prefers-short-replies" />
      </Field>}
      <div className="wide"><Field label="Details" hint="What Wingman should know, with enough context to be useful months from now. No passwords or keys.">
        <textarea rows={5} value={fields.content} onChange={event => change('content', event.target.value)} maxLength={8000} required />
      </Field></div>
    </div>
    {editing && memory.provenance === 'inferred' && <p className="page-note">Wingman inferred this memory. Saving your edit marks it as something you told Wingman.</p>}
    {error && <p className="form-error" role="alert">{error}</p>}
    <div className="editor-actions">
      <button type="button" className="outline-button" onClick={onCancel}>Cancel</button>
      <button type="submit" className="primary-button">Save memory</button>
    </div>
  </form>;
}

// An open memory's text, facts and actions.
function MemoryDetails({ memory, memories, onEdit, onDelete, onOpenSession }) {
  const facts = memoryFacts(memory, memories, whenLabel);
  return <>
    <p className="row-text">{memory.content}</p>
    {facts.length > 0 && <dl className="row-facts">{facts.map(([label, text]) => <React.Fragment key={label}><dt>{label}</dt><dd>{text}</dd></React.Fragment>)}</dl>}
    <div className="row-actions">
      <button type="button" className="outline-button small-button" onClick={() => onEdit(memory)}><Icon name="pencil" size={14} /> Edit</button>
      {memory.learnedFrom?.sessionId && <button type="button" className="outline-button small-button" onClick={() => onOpenSession(memory.learnedFrom.sessionId)}>Open the conversation</button>}
      <ConfirmButton confirmLabel="Confirm: forget this" onConfirm={() => onDelete(memory.name)}>Forget</ConfirmButton>
    </div>
  </>;
}

// focused: a nonce when the page was opened on this memory (View on its chat notice).
function MemoryRow({ memory, memories, focused, onEdit, onDelete, onOpenSession }) {
  const origin = provenanceTag(memory);
  return <ExpandableRow focused={focused} meta={whenLabel(memory.updated)}
    title={<>
      <span>{memory.description || memory.name}</span><span className="tag">{typeLabel(memory.type)}</span>
      {origin && <span className={`tag ${origin.tone}`}>{origin.label}</span>}
      {scopeTags(memory).map(label => <span className="tag" key={label}>{label}</span>)}
    </>}
    sub={<div className="row-sub row-preview">{memory.content}</div>}>
    <MemoryDetails memory={memory} memories={memories} onEdit={onEdit} onDelete={onDelete} onOpenSession={onOpenSession} />
  </ExpandableRow>;
}

// A memory Wingman proposes while learning is set to "suggest": nothing is saved until approved.
function SuggestedMemory({ item, onDecide }) {
  return <ExpandableRow meta={whenLabel(item.createdAt)}
    title={<><span>{item.title || item.name}</span><span className="tag tag-brass">Suggested</span></>}
    sub={<div className="row-sub row-preview">{item.preview}</div>}
    footer={<div className="row-actions">
      <button type="button" className="primary-button small-button" onClick={() => onDecide(item.id, 'approve')}>Remember this</button>
      <button type="button" className="text-button small-button" onClick={() => onDecide(item.id, 'reject')}>Reject</button>
    </div>}>
    <p className="row-text">{item.preview}</p>
    {item.reason && <dl className="row-facts"><dt>Why</dt><dd>{item.reason}</dd></dl>}
  </ExpandableRow>;
}

// focus: { name, nonce } opens the page on one memory. onOpenSession(id) resumes a saved conversation.
export const MemoryPage = memo(function MemoryPage({ refresh, focus, onError, onChanged, onOpenSession }) {
  const { data, error, setData, reload } = useLoader(api.memories, refresh);
  const { data: learning, reload: reloadLearning } = useLoader(api.learning.view, refresh);
  const [query, setQuery] = useState('');
  const [type, setType] = useState('all');
  const [editing, setEditing] = useState(null);
  const suggestions = learning?.memorySuggestions ?? [];
  const { current, replaced } = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return splitMemories((data ?? []).filter(memory => (type === 'all' || memory.type === type) && matchesMemory(memory, needle)));
  }, [data, query, type]);
  const save = fields => api.saveMemory(fields).then(next => { setData(next); setEditing(null); onChanged(); });
  const remove = name => api.deleteMemory(name).then(next => { setData(next); onChanged(); }).catch(onError);
  // The list is read again either way: a refused approval leaves the suggestion listed.
  const decide = (id, decision) => api.learning.decide(id, decision).catch(onError).then(() => { reload(); reloadLearning(); onChanged(); });
  const focusedNonce = name => (focus?.name === name ? focus.nonce : 0);
  const rowFor = memory => <MemoryRow key={memory.name} memory={memory} memories={data} focused={focusedNonce(memory.name)}
    onEdit={setEditing} onDelete={remove} onOpenSession={onOpenSession} />;

  return <main className="page" aria-label="Memory">
    <PageHeader title="Memory" description="What Wingman knows about you across conversations. It sees these summaries before every reply and reads the details when they matter.">
      <button className="primary-button" onClick={() => setEditing({})}><Icon name="plus" size={16} /> Add memory</button>
    </PageHeader>
    {editing && <MemoryEditor key={editing.name ?? 'new'} memory={editing.name ? editing : null} onSave={save} onCancel={() => setEditing(null)} />}
    {error && <p className="load-error">{error}</p>}
    {suggestions.length > 0 && <section aria-label="Suggested memories">
      <h2 className="section-title">Suggested</h2>
      <div className="rows">{suggestions.map(item => <SuggestedMemory key={item.id} item={item} onDecide={decide} />)}</div>
      <h2 className="section-title">Remembered</h2>
    </section>}
    {data && data.length > 0 && <div className="page-toolbar">
      <SearchField value={query} onChange={setQuery} placeholder="Search memories" label="Search memories" />
      <div className="segmented" role="group" aria-label="Kind">
        {[['all', 'All'], ...MEMORY_TYPES].map(([id, label]) => <button key={id} type="button" aria-pressed={type === id} onClick={() => setType(id)}>{label}</button>)}
      </div>
    </div>}
    {data && (current.length
      ? <div className="rows">{current.map(rowFor)}</div>
      : !replaced.length && <Empty title={data.length ? 'Nothing matches' : 'Nothing remembered yet'}>
          {data.length ? 'Try another search or kind.' : 'Say "remember that…" in a conversation, or add a memory here. Wingman also saves lasting preferences it learns along the way.'}
        </Empty>)}
    {replaced.length > 0 && <details className="archived-skills" open={replaced.some(memory => focusedNonce(memory.name)) || undefined}>
      <summary>Replaced by a newer memory ({replaced.length})</summary>
      <div className="rows">{replaced.map(rowFor)}</div>
    </details>}
    <p className="page-note">Memories are Markdown files you own. <button type="button" onClick={() => api.openFolder('memory').catch(onError)}>Open the memory folder</button></p>
  </main>;
});
