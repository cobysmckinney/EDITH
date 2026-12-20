import React, { useEffect, useMemo, useRef, useState, memo } from 'react';
import { LoadError } from './LoadError.jsx';
import { inputsFor, useSubmission } from './EditorForm.jsx';
import { Button, LibraryPanel, PageHeader, Field, Empty, ConfirmButton, CopyButton, ExpandableRow, SearchField, useLoader, useOfferedFilter, whenLabel } from './ui.jsx';
import {
  MEMORY_SOURCES, MEMORY_SORTS, MAX_MEMORY_DESCRIPTION, MAX_MEMORY_CONTENT,
  memorySlug, provenanceTag, scopeTags, memoryFacts, sourcesOf, scopesOf,
  visibleMemories, relatedRows, countInferredMemories, relatedMemory, willReactivateOnDelete,
  reactivatedAfterDelete, canConfirmMemory, confirmMemoryPayload, prepareMemorySave,
} from './memory-view.js';

const api = window.orion;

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
  const [duplicateName, setDuplicateName] = useState('');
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

  const input = inputsFor(fields, change);
  const previewSlug = editing ? fields.name : memorySlug(fields.name.trim() || fields.description.trim());
  const scope = editing ? scopeTags(memory) : [];
  const replacedBy = editing && memory.replacedBy ? memories.find(item => item.name === memory.replacedBy) : null;

  const { submit, saving, error, setError } = useSubmission(() => {
    if (changed) return;
    const prepared = prepareMemorySave(fields, { editing, existingMemories: memories, allowedTypes: MEMORY_TYPE_IDS });
    setDuplicateName(prepared.duplicateName ?? '');
    if (prepared.error) { setError(prepared.error); return; }
    return onSave(prepared.payload);
  });

  const onKeyDown = event => {
    if (event.key === 'Escape') {
      event.preventDefault();
      if (!saving) onCancel();
    }
  };

  const duplicateMemory = duplicateName ? memories.find(item => item.name === duplicateName) : null;

  return <form ref={formRef} className={inline ? 'editor memory-inline-editor' : 'editor'} onSubmit={submit} onKeyDown={onKeyDown}
    aria-busy={saving} aria-label={editing ? `Edit ${fields.name}` : 'Add a memory'}>
    <h2>{editing ? `Edit ${fields.name}` : 'Add a memory'}</h2>
    <fieldset className="editor-grid" disabled={saving}>
      <Field label="Summary" hint="One line to help Orion find the right memory.">
        <input {...input('description')} maxLength={MAX_MEMORY_DESCRIPTION} required autoFocus />
      </Field>
      <Field label="Kind">
        <select {...input('type')}>
          {MEMORY_TYPES.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
        </select>
      </Field>
      {!editing && <Field label="Short name"
        hint={previewSlug
          ? `Optional. Lowercase words joined by dashes; will save as ${previewSlug}.md.`
          : 'Optional. Lowercase words joined by dashes; made from the summary if left empty.'}>
        <input {...input('name')} maxLength={64} placeholder="prefers-short-replies" />
      </Field>}
      <div className="wide"><Field label="Details"
        hint={`What Orion should know, with enough context to be useful months from now. No passwords or keys. (${fields.content.length.toLocaleString()} / ${MAX_MEMORY_CONTENT.toLocaleString()} characters)`}>
        <textarea rows={5} {...input('content')} maxLength={MAX_MEMORY_CONTENT} required />
      </Field></div>
    </fieldset>
    {editing && memory.provenance === 'inferred' && <p className="memory-editor-meta">Orion inferred this memory. Saving your edit marks it as something you told Orion.</p>}
    {editing && memory.status === 'replaced' && <p className="memory-editor-meta memory-editor-warning">
      Replaced by {memoryLabel(replacedBy) || memory.replacedBy}. Editing updates this archived copy, while Orion keeps using the newer memory until that one is forgotten.
    </p>}
    {editing && scope.length > 0 && <p className="memory-editor-meta">Applies to {scope.join(', ')}. Scope stays unchanged when editing.</p>}
    {changed && <div className="memory-editor-error wrap-row" role="alert">
      <p className="form-error">This memory changed elsewhere. Compare your draft with the latest saved version before saving.</p>
      <strong>{memory.description}</strong>
      <p className="row-text">{memory.content}</p>
      <Button small onClick={() => { setError(''); onReview(); }}>Keep editing my draft</Button>
    </div>}
    {error && !changed && <div className="memory-editor-error wrap-row" role="alert">
      <p className="form-error">{error}</p>
      {duplicateMemory && onEditExisting && <Button small onClick={() => onEditExisting(duplicateMemory)}>Edit existing memory</Button>}
    </div>}
    <div className="editor-actions">
      <Button onClick={onCancel} disabled={saving}>Cancel</Button>
      <Button type="submit" variant="primary" disabled={saving || changed}>{saving ? 'Saving…' : 'Save memory'}</Button>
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
    <p className="memory-file caption">Saved as <code>{memory.name}.md</code></p>
    <div className="row-actions">
      <Button small icon="pencil" disabled={busy} onClick={() => onEdit(memory)}> Edit</Button>
      {canConfirmMemory(memory) && <Button small icon="check" disabled={busy} onClick={() => onConfirm(memory)}> Confirm</Button>}
      <CopyButton text={memory.content} label="Copy" />
      {memory.learnedFrom?.sessionId && <Button small onClick={() => onOpenSession(memory.learnedFrom.sessionId)}>Open the conversation</Button>}
      {related && onJump && <Button small onClick={() => onJump(related.memory.name)}>
        {related.kind === 'replacedBy' ? 'View newer memory' : 'View replaced memory'}
      </Button>}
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

// A memory Orion proposes while learning is set to "suggest": nothing is saved until approved.
export function SuggestedMemory({ item, pending = false, onDecide }) {
  return <ExpandableRow meta={whenLabel(item.createdAt)}
    title={<><span>{item.title || item.name}</span><span className="tag tag-brass">Suggested</span></>}
    sub={<div className="row-sub row-preview">{item.preview}</div>}
    footer={<div className="row-actions">
      <Button variant="primary" small disabled={pending} onClick={() => onDecide(item.id, 'approve')}>Remember this</Button>
      <Button variant="text" small disabled={pending} onClick={() => onDecide(item.id, 'reject')}>Reject</Button>
    </div>}>
    <p className="row-text">{item.preview}</p>
    {item.reason && <dl className="row-facts"><dt>Why</dt><dd>{item.reason}</dd></dl>}
  </ExpandableRow>;
}

// Feedback banner after confirming, editing or forgetting (including reactivated replacements).
export function MemoryNotice({ notice, onJump, onDelete, onDismiss }) {
  if (!notice) return null;
  const attention = notice.kind === 'reactivated';
  return <div className={attention ? 'memory-notice spread memory-notice-attention' : 'memory-notice spread'} role="status">
    <span className="memory-notice-text">{notice.text}</span>
    <div className="memory-notice-actions wrap-row">
      {notice.targetName && onJump && <Button small onClick={() => onJump(notice.targetName)}>{notice.targetLabel || 'Show it'}</Button>}
      {notice.forgetName && onDelete && <ConfirmButton confirmLabel="Confirm: forget this too" onConfirm={() => onDelete(notice.forgetName)}>
        Forget it too
      </ConfirmButton>}
      <Button variant="text" small onClick={onDismiss}>Dismiss</Button>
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
    <div className="memory-filters wrap-row">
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
    <div className="memory-status-bar spread caption">
      <span>{countText}</span>
      <div className="memory-status-actions wrap-row">
        {showSource && inferredCount > 0 && source !== 'inferred' && <Button variant="text" small onClick={onReviewInferred}>
          Review inferred ({inferredCount})
        </Button>}
        {hasFilters && <Button variant="text" small onClick={onClear}>Clear filters</Button>}
      </div>
    </div>
  </>;
}

// Literal filtering remains immediate. Only ask for related results after
// typing stops. A previous search or a refresh cannot replace a newer one.
function useRelatedMemories(botId, query, data) {
  const [result, setResult] = useState(null);
  const request = useMemo(() => data?.length && query && query.length <= 512 ? { botId, query } : null, [botId, data, query]);
  useEffect(() => {
    if (!request) return;
    let active = true;
    const timer = setTimeout(() => {
      api.relatedMemories(request.botId, request.query).then(hits => {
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
export const MemoryPage = memo(function MemoryPage({ botId, refresh, focus, onError, onChanged, onOpenSession, embedded }) {
  const memories = useLoader(() => api.memories(botId), refresh, botId);
  const lessons = useLoader(() => api.learning.view(botId), refresh, botId);
  const { data, setData, reload } = memories;
  const { data: learning, reload: reloadLearning } = lessons;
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
  const hits = useRelatedMemories(botId, literal.length ? '' : query.trim(), data);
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

  const save = fields => api.saveMemory(botId, { ...fields, revision: editing?.revision }).catch(problem => {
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
          ? `Saved "${fields.description}". Orion now treats this as something you told it.`
          : `Updated "${fields.description}".`,
      targetName: fields.name,
      targetLabel: 'Show it',
    });
  });

  const confirmInferred = memory => {
    if (busyNames.has(memory.name)) return;
    const payload = confirmMemoryPayload(memory);
    withBusy(memory.name, () => api.saveMemory(botId, { ...payload, revision: memory.revision }).then(next => {
      setData(next);
      onChanged();
      setNotice({
        kind: 'confirmed',
        text: `Confirmed "${payload.description}". Orion now treats this as something you told it.`,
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
    withBusy(name, () => api.deleteMemory(botId, name, removed?.revision).then(next => {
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
    api.learning.decide(botId, id, decision)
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

  return <LibraryPanel label="Memory" embedded={embedded}>
    <PageHeader description="Review what Orion remembers. Project and app memories apply only in that context.">
      <Button variant="primary" icon="plus" iconSize={16} disabled={Boolean(editing && !editing.name)} onClick={() => edit({})}> Add memory</Button>
    </PageHeader>
    {editing && !editing.name && <MemoryEditor key="new" memory={null} memories={data ?? []} onSave={save} onCancel={() => setEditing(null)} onDraft={rememberDraft}
      onEditExisting={existing => jumpToMemory(existing.name, { edit: true })} />}
    <LoadError request={memories} label="memories" />
    <LoadError request={lessons} label="suggestions" />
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
    {editingHidden && <div className="memory-notice spread" role="status">
      <span className="memory-notice-text">Editing "{memoryLabel(editing)}" (hidden by current filters).</span>
      <div className="memory-notice-actions wrap-row">
        <Button small onClick={() => jumpToMemory(editing.name)}>Show memory</Button>
        <Button variant="text" small onClick={() => setEditing(null)}>Cancel edit</Button>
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
              {hasFilters && <div className="memory-empty-action"><Button small onClick={clearFilters}>Clear filters</Button></div>}
            </>
            : 'Ask your bot to remember something, or add a memory here. Orion also saves lasting preferences it learns along the way.'}
        </Empty>)}
    {replaced.length > 0 && <details className="archived-skills subtext" open={replacedOpen} onToggle={event => setReplacedOpen(event.currentTarget.open)}>
      <summary>Replaced by a newer memory ({replaced.length})</summary>
      <div className="rows">{replaced.map(rowFor)}</div>
    </details>}
    <p className="page-note">Memories are Markdown files you own. <button type="button" onClick={() => api.openFolder('memory', botId).catch(onError)}>Open the memory folder</button></p>
  </LibraryPanel>;
});
