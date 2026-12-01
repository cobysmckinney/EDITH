import React, { useEffect, useMemo, useRef, useState, memo } from 'react';
import { Icon } from './Icons.jsx';
import { PageHeader, Empty, SettingsLink, ConfirmButton, SearchField, useFocusAfterRender } from './ui.jsx';
import { groupHistory, rowDate, rowDetails, searchRows } from './history-view.js';
import { searchWords, highlightParts, plainExcerpt } from './history-search.js';

const SCHEDULED_PREFIX = '[Scheduled] ';
// Words inside conversations are searched once typing pauses; while older
// conversations are still being indexed the search is repeated a few times.
const SEARCH_DELAY_MS = 300;
const PENDING_RETRY_MS = 1000;
const MAX_PENDING_RETRIES = 20;

// onDone(name or null, byKey): byKey when Enter or Escape ended it, so focus
// goes back to the row (a click elsewhere keeps the focus it moved).
function RenameField({ title, onDone }) {
  const [value, setValue] = useState(title);
  const field = useRef(null);
  const done = useRef(false);
  useEffect(() => { field.current?.focus(); field.current?.select(); }, []);
  const finish = (save, byKey) => {
    if (done.current) return;
    done.current = true;
    onDone(save && value.trim() && value.trim() !== title ? value.trim() : null, byKey);
  };
  return <input ref={field} className="session-rename" value={value} maxLength={80} aria-label="Conversation name"
    onChange={event => setValue(event.target.value)} onBlur={() => finish(true, false)}
    onKeyDown={event => {
      if (event.key === 'Enter') { event.preventDefault(); finish(true, true); }
      if (event.key === 'Escape') { event.preventDefault(); finish(false, true); }
    }} />;
}

// The text with the searched words marked, as React text nodes.
function Highlighted({ text, words }) {
  return highlightParts(text, words).map((part, index) => (part.hit ? <mark key={index}>{part.text}</mark> : part.text));
}

// words: the searched words, marked in the title and the snippet.
function SessionRow({ item, open, words = [], onResume, onDelete, onRename, onKeep }) {
  const [renaming, setRenaming] = useState(false);
  const scheduled = item.title?.startsWith(SCHEDULED_PREFIX);
  const title = (scheduled ? item.title.slice(SCHEDULED_PREFIX.length) : item.title) || 'Untitled conversation';
  const details = rowDetails(item);
  const openRef = useRef(null);
  const focusOpen = useFocusAfterRender(openRef);
  return <li className={`session-row${open ? ' selected' : ''}`}>
    {renaming
      ? <RenameField title={item.title || ''} onDone={(value, byKey) => { setRenaming(false); if (byKey) focusOpen(); if (value) onRename(item.id, value); }} />
      : <button ref={openRef} type="button" className="session-open" onClick={() => onResume(item.id)} title={item.title}>
        {scheduled && <span className="session-kind" title="Scheduled task run"><Icon name="clock" size={13} /></span>}
        <span className="session-text">
          <span className="session-heading">
            <span className="session-title"><Highlighted text={title} words={words} /></span>
            {open && <span className="tag tag-sage">Open</span>}
          </span>
          {details.length > 0 && <span className="session-details">{details.join(' · ')}</span>}
          {item.snippet && <span className="session-snippet"><Highlighted text={plainExcerpt(item.snippet)} words={words} /></span>}
        </span>
        <small>{rowDate(item.savedAt)}</small>
      </button>}
    <button type="button" className={`session-keep icon-button${item.kept ? ' kept' : ''}`} aria-pressed={item.kept === true}
      aria-label={item.kept ? `Stop keeping ${title}` : `Keep ${title}`}
      title={item.kept ? 'Kept: never removed to make room. Click to stop keeping it.' : 'Keep: never remove this conversation to make room'}
      onClick={() => onKeep(item.id, !item.kept)}><Icon name="pin" size={14} /></button>
    <button type="button" className="session-action icon-button" aria-label={`Rename ${title}`} title="Rename" onClick={() => setRenaming(true)}>
      <Icon name="pencil" size={14} />
    </button>
    <ConfirmButton className="session-delete session-action icon-button" label={`Delete ${title}`} title="Delete conversation"
      confirmLabel="Confirm delete" onConfirm={() => onDelete(item.id)}><Icon name="trash" size={14} /></ConfirmButton>
  </li>;
}

// Words inside conversations: { query, results, pending } for the query
// typed, from the main process, once typing pauses. null until then.
function useContentSearch(query, onSearch) {
  const [content, setContent] = useState(null);
  useEffect(() => {
    if (!query.trim() || query.length > 500 || !onSearch) { setContent(null); return undefined; }
    let live = true, timer = 0, retries = 0;
    const run = () => onSearch(query).then(found => {
      if (!live) return;
      setContent({ query, results: found?.results ?? [], pending: found?.pending ?? 0 });
      if (found?.pending > 0 && retries++ < MAX_PENDING_RETRIES) timer = setTimeout(run, PENDING_RETRY_MS);
    }).catch(() => { if (live) setContent({ query, results: [], pending: 0, failed: true }); });
    timer = setTimeout(run, SEARCH_DELAY_MS);
    return () => { live = false; clearTimeout(timer); };
  }, [query, onSearch]);
  return content;
}

// Saved conversations: resume, rename, keep or delete one, and search them
// by title and by what was said in them.
// focusSearch: changes when the search field should take the keyboard (Ctrl+K).
export const HistoryPage = memo(function HistoryPage({ sessions, openSessionIds, onResume, onDelete, onRename, onKeep, onSearch, focusSearch = 0 }) {
  const [query, setQuery] = useState('');
  const search = useRef(null);
  useEffect(() => { if (focusSearch) { search.current?.focus(); search.current?.select(); } }, [focusSearch]);
  const content = useContentSearch(query, onSearch);
  const groups = useMemo(() => groupHistory(searchRows(sessions, query, content)), [sessions, query, content]);
  const words = useMemo(() => searchWords(query), [query]);
  const isOpen = item => (item.ids ?? [item.id]).some(id => openSessionIds.has(id));
  // A conversation found by a search opens at the words searched.
  const open = id => onResume(id, query.trim());
  const searching = query.trim() && content?.query === query && content.pending > 0;
  return <main className="page" aria-label="History">
    <PageHeader title="History" description={<>Every conversation stays here until you delete it. Kept ones are never removed to make room; past the limit in <SettingsLink tab="system" />, the oldest others go first. A bot's conversation and its runs are with the bot.</>} />
    <div className="page-toolbar">
      <SearchField inputRef={search} value={query} onChange={setQuery} placeholder="Search titles and conversations" label="Search conversations" />
    </div>
    {searching && <p className="session-search-note" role="status">Older conversations are still being indexed ({content.pending} left); results will fill in.</p>}
    {groups.map(group => <section key={group.name} className="session-group" aria-label={group.name}>
      <h2 className="section-title">{group.name}</h2>
      <ul className="session-list">{group.items.map(item => <SessionRow key={item.id} item={item} open={isOpen(item)} words={words}
        onResume={open} onDelete={onDelete} onRename={onRename} onKeep={onKeep} />)}</ul>
    </section>)}
    {!groups.length && <Empty title={query ? 'Nothing matches' : 'No saved conversations yet'}>
      {query ? 'Try other words.' : 'Conversations appear here once you have sent a message.'}
    </Empty>}
  </main>;
});
