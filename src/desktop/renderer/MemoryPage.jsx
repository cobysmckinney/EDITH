import React, { useEffect, useMemo, useRef, useState, memo } from 'react';
import { Icon } from './Icons.jsx';
import { PageHeader, Field, Empty, ConfirmButton, CopyButton, ExpandableRow, SearchField, useLoader, useOfferedFilter, whenLabel } from './ui.jsx';
import {
  MEMORY_SOURCES, MEMORY_SORTS, MAX_MEMORY_DESCRIPTION, MAX_MEMORY_CONTENT,
  memorySlug, provenanceTag, scopeTags, memoryFacts, sourcesOf, scopesOf,
  visibleMemories, relatedRows, countInferredMemories, relatedMemory, willReactivateOnDelete,
  reactivatedAfterDelete, canConfirmMemory, confirmMemoryPayload, prepareMemorySave,
} from './memory-view.js';

const api = window.wingman;

export const MEMORY_TYPES = [
  ['user', 'About you'], ['preference', 'Preference'], ['project', 'Project'], ['reference', 'Reference'], ['fact', 'Fact'],
];
const MEMORY_TYPE_IDS = MEMORY_TYPES.map(([id]) => id);
const typeLabel = type => MEMORY_TYPES.find(([id]) => id === type)?.[1] ?? type;
const sourceLabel = source => MEMORY_SOURCES.find(([id]) => id === source)?.[1] ?? source;
const memoryLabel = memory => memory?.description || memory?.name || '';

export function MemoryEditor({ memory, memories = [], inline = false, draft, onDraft, onSave, onCancel, onEditExisting, changed, onReview }) {
  const editing = Boolean(memory);
  const [fields, setFields] = useState(draft ?? (memory
    ? { name: memory.name, description: memory.description ?? '', type: memory.type ?? 'fact', content: memory.content ?? '' }
    : { name: '', description: '', type: 'preference', content: '' }));
  const [error, setError] = useState('');
  const [duplicateName, setDuplicateName] = useState('');
  const [saving, setSaving] = useState(false);
  const formRef = useRef(null);

  useEffect(() => {
    formRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, []);

  const change = (key, value) => {
    setError('');
    setDuplicateName('');
    const next = { ...fields, [key]: value };
    setFields(next);
    onDraft?.(next);
  };

  const previewSlug = editing ? fields.name : memorySlug(fields.name.trim() || fields.description.trim());
  const scope = editing ? scopeTags(memory) : [];
  const replacedBy = editing && memory.replacedBy ? memories.find(item => item.name === memory.replacedBy) : null;

  const submit = event => {
    event.preventDefault();
    if (saving || changed) return;
    const prepared = prepareMemorySave(fields, { editing, existingMemories: memories, allowedTypes: MEMORY_TYPE_IDS });
    if (prepared.error) {
      setError(prepared.error);
      setDuplicateName(prepared.duplicateName ?? '');
      return;
    }
    setSaving(true);
    setError('');
    setDuplicateName('');
    Promise.resolve()
      .then(() => onSave(prepared.payload))
      .catch(problem => {
        setError(problem?.message || String(problem));
        setSaving(false);
      });
  };

  const onKeyDown = event => {
    if (event.key === 'Escape') {
      event.preventDefault();
      if (!saving) onCancel();
    }
  };

  const duplicateMemory = duplicateName ? memories.find(item => item.name === duplicateName) : null;

  return <form ref={formRef} className={inline ? 'editor memory-inline-editor' : 'editor'} onSubmit={submit} onKeyDown={onKeyDown}
    aria-label={editing ? `Edit ${fields.name}` : 'Add a memory'}>
    <h2>{editing ? `Edit ${fields.name}` : 'Add a memory'}</h2>
    <div className="editor-grid">
      <Field label="Summary" hint="One line to help Wingman find the right memory.">
        <input value={fields.description} onChange={event => change('description', event.target.value)} maxLength={MAX_MEMORY_DESCRIPTION} required autoFocus />
      </Field>
      <Field label="Kind">
        <select value={fields.type} onChange={event => change('type', event.target.value)}>
          {MEMORY_TYPES.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
        </select>
      </Field>
      {!editing && <Field label="Short name"
        hint={previewSlug
          ? `Optional. Lowercase words joined by dashes; will save as ${previewSlug}.md.`
          : 'Optional. Lowercase words joined by dashes; made from the summary if left empty.'}>
        <input value={fields.name} onChange={event => change('name', event.target.value)} maxLength={64} placeholder="prefers-short-replies" />
      </Field>}
      <div className="wide"><Field label="Details"
        hint={`What Wingman should know, with enough context to be useful months from now. No passwords or keys. (${fields.content.length.toLocaleString()} / ${MAX_MEMORY_CONTENT.toLocaleString()} characters)`}>
        <textarea rows={5} value={fields.content} onChange={event => change('content', event.target.value)} maxLength={MAX_MEMORY_CONTENT} required />
      </Field></div>
    </div>
    {editing && memory.provenance === 'inferred' && <p className="memory-editor-meta">Wingman inferred this memory. Saving your edit marks it as something you told Wingman.</p>}
    {editing && memory.status === 'replaced' && <p className="memory-editor-meta memory-editor-warning">
      Replaced by {memoryLabel(replacedBy) || memory.replacedBy}. Editing updates this archived copy, while Wingman keeps using the newer memory until that one is forgotten.
    </p>}
    {editing && scope.length > 0 && <p className="memory-editor-meta">Applies to {scope.join(', ')}. Scope stays unchanged when editing.</p>}
    {changed && <div className="memory-editor-error" role="alert">
      <p className="form-error">This memory changed elsewhere. Compare your draft with the latest saved version before saving.</p>
      <strong>{memory.description}</strong>
      <p className="row-text">{memory.content}</p>
      <button type="button" className="outline-button small-button" onClick={() => { setError(''); onReview(); }}>Keep editing my draft</button>
    </div>}
    {error && !changed && <div className="memory-editor-error" role="alert">
      <p className="form-error">{error}</p>
      {duplicateMemory && onEditExisting && <button type="button" className="outline-button small-button" onClick={() => onEditExisting(duplicateMemory)}>
        Edit existing memory
      </button>}
    </div>}
    <div className="editor-actions">
      <button type="button" className="outline-button" onClick={onCancel} disabled={saving}>Cancel</button>
      <button type="submit" className="primary-button" disabled={saving || changed}>{saving ? 'Saving…' : 'Save memory'}</button>
    </div>
  </form>;
}

// An open memory's text, facts and actions.
export function MemoryDetails({ memory, memories, busy = false, onEdit, onConfirm, onDelete, onOpenSession, onJump }) {
  const facts = memoryFacts(memory, memories, whenLabel);
  const related = relatedMemory(memory, memories);
  const predecessor = willReactivateOnDelete(memory, memories);
  return <>
    <p className="row-text">{memory.content}</p>
    {facts.length > 0 && <dl className="row-facts">{facts.map(([label, text]) => <React.Fragment key={label}><dt>{label}</dt><dd>{text}</dd></React.Fragment>)}</dl>}
    <p className="memory-file">Saved as <code>{memory.name}.md</code></p>
    <div className="row-actions">
      <button type="button" className="outline-button small-button" disabled={busy} onClick={() => onEdit(memory)}><Icon name="pencil" size={14} /> Edit</button>
      {canConfirmMemory(memory) && <button type="button" className="outline-button small-button" disabled={busy} onClick={() => onConfirm(memory)}>
        <Icon name="check" size={14} /> Confirm
      </button>}
      <CopyButton text={memory.content} label="Copy" />
      {memory.learnedFrom?.sessionId && <button type="button" className="outline-button small-button" onClick={() => onOpenSession(memory.learnedFrom.sessionId)}>Open the conversation</button>}
      {related && onJump && <button type="button" className="outline-button small-button" onClick={() => onJump(related.memory.name)}>
        {related.kind === 'replacedBy' ? 'View newer memory' : 'View replaced memory'}
      </button>}
      <ConfirmButton disabled={busy} confirmLabel={predecessor ? 'Confirm: forget & restore older' : 'Confirm: forget this'} onConfirm={() => onDelete(memory.name)}>Forget</ConfirmButton>
    </div>
  </>;
}

// focused: a nonce when the page was opened on this memory (View on its chat notice).
export function MemoryRow({ memory, memories, focused, isEditing = false, busy = false, draft, onDraft, onEdit, onSave, onCancelEdit, onConfirm, onDelete, onOpenSession, onJump, changed, onReview }) {
  const origin = provenanceTag(memory);
  return <ExpandableRow focused={focused} meta={whenLabel(memory.updated)} data-memory-name={memory.name}
    title={<>
      <span>{memory.description || memory.name}</span><span className="tag">{typeLabel(memory.type)}</span>
      {origin && <span className={`tag ${origin.tone}`}>{origin.label}</span>}
      {scopeTags(memory).map(label => <span className="tag" key={label}>{label}</span>)}
    </>}
    sub={<div className="row-sub row-preview">{memory.content}</div>}>
    {isEditing
      ? <MemoryEditor key={memory.name} inline memory={memory} memories={memories} draft={draft} onDraft={onDraft} onSave={onSave} onCancel={onCancelEdit} changed={changed} onReview={onReview} />
      : <MemoryDetails memory={memory} memories={memories} busy={busy} onEdit={onEdit} onConfirm={onConfirm} onDelete={onDelete}
          onOpenSession={onOpenSession} onJump={onJump} />}
  </ExpandableRow>;
}

// A memory Wingman proposes while learning is set to "suggest": nothing is saved until approved.
export function SuggestedMemory({ item, pending = false, onDecide }) {
  return <ExpandableRow meta={whenLabel(item.createdAt)}
    title={<><span>{item.title || item.name}</span><span className="tag tag-brass">Suggested</span></>}
    sub={<div className="row-sub row-preview">{item.preview}</div>}
    footer={<div className="row-actions">
      <button type="button" className="primary-button small-button" disabled={pending} onClick={() => onDecide(item.id, 'approve')}>Remember this</button>
      <button type="button" className="text-button small-button" disabled={pending} onClick={() => onDecide(item.id, 'reject')}>Reject</button>
    </div>}>
    <p className="row-text">{item.preview}</p>
    {item.reason && <dl className="row-facts"><dt>Why</dt><dd>{item.reason}</dd></dl>}
  </ExpandableRow>;
}

// Feedback banner after confirming, editing or forgetting (including reactivated replacements).
export function MemoryNotice({ notice, onJump, onDelete, onDismiss }) {
  if (!notice) return null;
  const attention = notice.kind === 'reactivated';
  return <div className={attention ? 'memory-notice memory-notice-attention' : 'memory-notice'} role="status">
    <span className="memory-notice-text">{notice.text}</span>
    <div className="memory-notice-actions">
      {notice.targetName && onJump && <button type="button" className="outline-button small-button" onClick={() => onJump(notice.targetName)}>
        {notice.targetLabel || 'Show it'}
      </button>}
      {notice.forgetName && onDelete && <ConfirmButton confirmLabel="Confirm: forget this too" onConfirm={() => onDelete(notice.forgetName)}>
        Forget it too
      </ConfirmButton>}
      <button type="button" className="text-button small-button" onClick={onDismiss}>Dismiss</button>
    </div>
  </div>;
}

// Secondary filter bar (source, scope, sort) and review/count summary.
export function MemoryFilters({ sources, source, onSource, scopes, scope, onScope, sort, onSort,
  totalActive, shownActive, shownReplaced, inferredCount, hasFilters, onReviewInferred, onClear }) {
  const showSource = sources.length > 1;
  const showScope = scopes.choices.length > 1;
  const countText = hasFilters
    ? `Showing ${shownActive} of ${totalActive} active ${totalActive === 1 ? 'memory' : 'memories'}${shownReplaced ? ` · ${shownReplaced} replaced` : ''}`
    : `${totalActive} active ${totalActive === 1 ? 'memory' : 'memories'}`;
  return <>
    <div className="memory-filters">
      {showSource && <select aria-label="Filter by source" value={source} onChange={event => onSource(event.target.value)}>
        <option value="">All sources</option>
        {sources.map(id => <option key={id} value={id}>{sourceLabel(id)}</option>)}
      </select>}
      {showScope && <select aria-label="Filter by scope" value={scope} onChange={event => onScope(event.target.value)}>
        <option value="">All scopes</option>
        {scopes.choices.map(id => <option key={id} value={id}>{scopes.labels[id]}</option>)}
      </select>}
      <select aria-label="Sort memories" value={sort} onChange={event => onSort(event.target.value)}>
        {MEMORY_SORTS.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
      </select>
    </div>
    <div className="memory-status-bar">
      <span>{countText}</span>
      <div className="memory-status-actions">
        {showSource && inferredCount > 0 && source !== 'inferred' && <button type="button" className="text-button small-button" onClick={onReviewInferred}>
          Review inferred ({inferredCount})
        </button>}
        {hasFilters && <button type="button" className="text-button small-button" onClick={onClear}>Clear filters</button>}
      </div>
    </div>
  </>;
}

// Literal filtering remains immediate. Only ask for related results after
// typing stops. A previous search or a refresh cannot replace a newer one.
function useRelatedMemories(query, data) {
  const [result, setResult] = useState(null);
  const request = useMemo(() => data?.length && query && query.length <= 512 ? { query } : null, [data, query]);
  useEffect(() => {
    if (!request) return;
    let active = true;
    const timer = setTimeout(() => {
      api.relatedMemories(request.query).then(hits => {
        if (active) setResult({ request, hits });
      }, () => {
        if (active) setResult({ request, hits: [] });
      });
    }, 200);
    return () => { active = false; clearTimeout(timer); };
  }, [request]);
  if (!request) return [];
  return result?.request === request ? result.hits : null;
}

// focus: { name, nonce } opens the page on one memory. onOpenSession(id) resumes a saved conversation.
export const MemoryPage = memo(function MemoryPage({ refresh, focus, onError, onChanged, onOpenSession }) {
  const { data, error, setData, reload } = useLoader(api.memories, refresh);
  const { data: learning, error: learningError, reload: reloadLearning } = useLoader(api.learning.view, refresh);
  const [query, setQuery] = useState('');
  const [type, setType] = useState('all');
  const [sort, setSort] = useState('newest');
  const [editing, setEditing] = useState(null);
  const [notice, setNotice] = useState(null);
  const [busyNames, setBusyNames] = useState(() => new Set());
  const [pendingSuggestions, setPendingSuggestions] = useState(() => new Set());
  const [localFocus, setLocalFocus] = useState({ name: '', nonce: 0 });
  const [replacedOpen, setReplacedOpen] = useState(false);

  const sources = useMemo(() => sourcesOf(data), [data]);
  const scopes = useMemo(() => scopesOf(data), [data]);
  const [source, setSource] = useOfferedFilter(sources.length > 1 ? sources : []);
  const [scope, setScope] = useOfferedFilter(scopes.choices.length > 1 ? scopes.choices : []);

  const suggestions = learning?.memorySuggestions ?? [];
  const totalActive = useMemo(() => (data ?? []).filter(memory => memory.status !== 'replaced').length, [data]);
  const inferredCount = useMemo(() => countInferredMemories(data), [data]);
  const hasFilters = Boolean(query.trim()) || type !== 'all' || Boolean(source) || Boolean(scope);

  const { current: literal, replaced } = useMemo(
    () => visibleMemories(data, { query, type, source, scope, sort }),
    [data, query, type, source, scope, sort],
  );
  const hits = useRelatedMemories(literal.length ? '' : query.trim(), data);
  const current = literal.length || !hits?.length ? literal : relatedRows(data, hits, { type, source, scope, sort });

  const clearFilters = () => {
    setQuery('');
    setType('all');
    setSource('');
    setScope('');
  };

  // External focus (e.g. "View" on a chat notice): clear active filters so the target is visible.
  useEffect(() => {
    if (!focus?.nonce || !focus?.name) return;
    clearFilters();
    setLocalFocus(previous => ({ name: focus.name, nonce: previous.nonce + 1 }));
  }, [focus?.nonce, focus?.name]);

  const { name: activeFocusName, nonce: activeFocusNonce } = localFocus;
  const focusedNonce = name => (activeFocusName === name ? activeFocusNonce : 0);

  // Open Replaced disclosure when a focused memory lives there, or when filtering matches only replaced items.
  useEffect(() => {
    if (replaced.some(memory => focusedNonce(memory.name))) setReplacedOpen(true);
    else if (hasFilters && !current.length && replaced.length > 0) setReplacedOpen(true);
  }, [activeFocusName, activeFocusNonce, hasFilters, current.length, replaced.length]);

  // If the memory being edited was deleted externally, close the stale editor.
  useEffect(() => {
    if (editing?.name && data && !data.some(memory => memory.name === editing.name)) setEditing(null);
  }, [data, editing?.name]);

  const jumpToMemory = (name, { edit = false } = {}) => {
    const target = (data ?? []).find(memory => memory.name === name);
    if (!target) return;
    const isVisible = current.some(item => item.name === name) || replaced.some(item => item.name === name);
    if (!isVisible) clearFilters();
    if (target.status === 'replaced') setReplacedOpen(true);
    setLocalFocus(previous => ({ name, nonce: previous.nonce + 1 }));
    if (edit) setEditing(target);
  };

  const withBusy = (name, run) => {
    setBusyNames(previous => new Set(previous).add(name));
    return Promise.resolve().then(run).finally(() => {
      setBusyNames(previous => {
        if (!previous.has(name)) return previous;
        const next = new Set(previous);
        next.delete(name);
        return next;
      });
    });
  };

  const save = fields => api.saveMemory({ ...fields, revision: editing?.revision }).catch(problem => {
    reload();
    throw problem;
  }).then(next => {
    const wasInferred = editing?.provenance === 'inferred';
    const isNew = Boolean(fields.create);
    setData(next);
    setEditing(active => active?.name === editing?.name ? null : active);
    onChanged();
    setNotice({
      kind: 'saved',
      text: isNew
        ? `Saved "${fields.description}".`
        : wasInferred
          ? `Saved "${fields.description}". Wingman now treats this as something you told it.`
          : `Updated "${fields.description}".`,
      targetName: fields.name,
      targetLabel: 'Show it',
    });
  });

  const confirmInferred = memory => {
    if (busyNames.has(memory.name)) return;
    const payload = confirmMemoryPayload(memory);
    withBusy(memory.name, () => api.saveMemory({ ...payload, revision: memory.revision }).then(next => {
      setData(next);
      onChanged();
      setNotice({
        kind: 'confirmed',
        text: `Confirmed "${payload.description}". Wingman now treats this as something you told it.`,
        targetName: memory.name,
        targetLabel: 'Show it',
      });
    }).catch(problem => { reload(); onError(problem); }));
  };

  const remove = name => {
    if (busyNames.has(name)) return;
    const before = data ?? [];
    const removed = before.find(memory => memory.name === name);
    if (!removed) return;
    withBusy(name, () => api.deleteMemory(name, removed?.revision).then(next => {
      setData(next);
      if (editing?.name === name) setEditing(null);
      onChanged();
      const reactivated = reactivatedAfterDelete(before, next, name);
      if (reactivated) {
        setNotice({
          kind: 'reactivated',
          text: `Forgot "${memoryLabel(removed) || name}". "${memoryLabel(reactivated)}" is active again.`,
          targetName: reactivated.name,
          targetLabel: 'Review it',
          forgetName: reactivated.name,
        });
      } else {
        setNotice({
          kind: 'deleted',
          text: `Forgot "${memoryLabel(removed) || name}".`,
        });
      }
    }).catch(problem => { reload(); onError(problem); }));
  };

  // The list is read again either way: a refused approval leaves the suggestion listed.
  const decide = (id, decision) => {
    if (pendingSuggestions.has(id)) return;
    setPendingSuggestions(previous => new Set(previous).add(id));
    api.learning.decide(id, decision)
      .catch(onError)
      .then(() => { reload(); reloadLearning(); onChanged(); })
      .finally(() => {
        setPendingSuggestions(previous => {
          if (!previous.has(id)) return previous;
          const next = new Set(previous);
          next.delete(id);
          return next;
        });
      });
  };

  const editingHidden = Boolean(
    editing?.name
    && data?.some(memory => memory.name === editing.name)
    && !current.some(memory => memory.name === editing.name)
    && !replaced.some(memory => memory.name === editing.name),
  );

  const edit = target => {
    if (editing?.draft) {
      setNotice({ text: 'Save or cancel your current draft before editing another memory.', targetName: editing.name, targetLabel: 'Show draft' });
      return;
    }
    setEditing(target);
  };
  const rememberDraft = draft => setEditing(previous => previous && { ...previous, draft });
  const rowFor = memory => <MemoryRow key={memory.name} memory={memory} memories={data ?? []} focused={focusedNonce(memory.name)}
    isEditing={editing?.name === memory.name} busy={busyNames.has(memory.name)}
    draft={editing?.draft} onDraft={rememberDraft}
    changed={Boolean(editing?.revision && editing.revision !== memory.revision)}
    onReview={() => setEditing(previous => ({ ...memory, draft: previous.draft }))}
    onEdit={edit} onSave={save} onCancelEdit={() => setEditing(null)}
    onConfirm={confirmInferred} onDelete={remove} onOpenSession={onOpenSession} onJump={jumpToMemory} />;

  return <main className="page" aria-label="Memory">
    <PageHeader title="Memory" description="Review what Wingman remembers across conversations. Scoped memories apply only to their project or app.">
      <button type="button" className="primary-button" disabled={Boolean(editing && !editing.name)} onClick={() => edit({})}><Icon name="plus" size={16} /> Add memory</button>
    </PageHeader>
    {editing && !editing.name && <MemoryEditor key="new" memory={null} memories={data ?? []} onSave={save} onCancel={() => setEditing(null)} onDraft={rememberDraft}
      onEditExisting={existing => jumpToMemory(existing.name, { edit: true })} />}
    {error && <div className="load-error memory-load-error">
      <span>{error}</span>
      <button type="button" className="outline-button small-button" onClick={reload}>Retry</button>
    </div>}
    {learningError && <p className="load-error">{learningError}</p>}
    {suggestions.length > 0 && <section aria-label="Suggested memories">
      <h2 className="section-title">Suggested</h2>
      <div className="rows">{suggestions.map(item => <SuggestedMemory key={item.id} item={item} pending={pendingSuggestions.has(item.id)} onDecide={decide} />)}</div>
      <h2 className="section-title">Remembered</h2>
    </section>}
    {data && data.length > 0 && <>
      <div className="page-toolbar">
        <SearchField value={query} onChange={setQuery} placeholder="Search memories" label="Search memories" />
        <div className="segmented" role="group" aria-label="Kind">
          {[['all', 'All'], ...MEMORY_TYPES].map(([id, label]) => <button key={id} type="button" aria-pressed={type === id} onClick={() => setType(id)}>{label}</button>)}
        </div>
      </div>
      <MemoryFilters
        sources={sources} source={source} onSource={setSource}
        scopes={scopes} scope={scope} onScope={setScope}
        sort={sort} onSort={setSort}
        totalActive={totalActive} shownActive={current.length} shownReplaced={replaced.length}
        inferredCount={inferredCount} hasFilters={hasFilters}
        onReviewInferred={() => { clearFilters(); setSource('inferred'); }} onClear={clearFilters}
      />
    </>}
    <MemoryNotice notice={notice} onJump={name => jumpToMemory(name)} onDelete={remove} onDismiss={() => setNotice(null)} />
    {editingHidden && <div className="memory-notice" role="status">
      <span className="memory-notice-text">Editing "{memoryLabel(editing)}" (hidden by current filters).</span>
      <div className="memory-notice-actions">
        <button type="button" className="outline-button small-button" onClick={() => jumpToMemory(editing.name)}>Show memory</button>
        <button type="button" className="text-button small-button" onClick={() => setEditing(null)}>Cancel edit</button>
      </div>
    </div>}
    {!literal.length && current.length > 0 && <h2 className="section-title">Related by meaning</h2>}
    {hits === null && <p className="page-note" role="status">Looking for related memories…</p>}
    {data && hits !== null && (current.length
      ? <div className="rows">{current.map(rowFor)}</div>
      : !replaced.length && <Empty title={data.length ? 'Nothing matches' : 'Nothing remembered yet'}>
          {data.length
            ? <>
              <span>Try another search, kind or filter.</span>
              {hasFilters && <div className="memory-empty-action"><button type="button" className="outline-button small-button" onClick={clearFilters}>Clear filters</button></div>}
            </>
            : 'Say "remember that…" in a conversation, or add a memory here. Wingman also saves lasting preferences it learns along the way.'}
        </Empty>)}
    {replaced.length > 0 && <details className="archived-skills" open={replacedOpen} onToggle={event => setReplacedOpen(event.currentTarget.open)}>
      <summary>Replaced by a newer memory ({replaced.length})</summary>
      <div className="rows">{replaced.map(rowFor)}</div>
    </details>}
    <p className="page-note">Memories are Markdown files you own. <button type="button" onClick={() => api.openFolder('memory').catch(onError)}>Open the memory folder</button></p>
  </main>;
});
