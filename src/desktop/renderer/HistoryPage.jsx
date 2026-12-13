import React, { useEffect, useMemo, useRef, useState, memo } from 'react';
import { Icon } from './Icons.jsx';
import { PageHeader, Empty, SettingsLink, ConfirmButton, SearchField, useFocusAfterRender, RenameField, useLoader } from './ui.jsx';
import { groupHistory, rowDate, rowDetails, rowPlace, searchRows, contentSearchNote, unreadableSessionsText } from './history-view.js';
import { searchWords, highlightParts, plainExcerpt } from './history-search.js';

const api = window.wingman;
const SCHEDULED_PREFIX = '[Scheduled] ';
// Words inside conversations are searched once typing pauses; while older
// conversations are still being indexed the search is repeated a few times.
const SEARCH_DELAY_MS = 300;
const PENDING_RETRY_MS = 1000;
const MAX_PENDING_RETRIES = 20;

// The text with the searched words marked, as React text nodes.
function Highlighted({ text, words }) {
  return highlightParts(text, words).map((part, index) => (part.hit ? <mark key={index}>{part.text}</mark> : part.text));
}

// words: the searched words, marked in the title and the snippet.
// place: where it is (rowPlace): in Chats, or Done by itself.
function SessionRow({ item, place, words = [], onResume, onDelete, onRename, onKeep }) {
  const open = place === 'In Chats';
  const [renaming, setRenaming] = useState(false);
  const scheduled = item.title?.startsWith(SCHEDULED_PREFIX);
  const title = (scheduled ? item.title.slice(SCHEDULED_PREFIX.length) : item.title) || 'Untitled conversation';
  const details = [...(place && !open ? [place] : []), ...rowDetails(item)];
  const openRef = useRef(null);
  const focusOpen = useFocusAfterRender(openRef);
  return <li className={`session-row${open ? ' selected' : ''}`} data-session-id={item.id}>
    {renaming
      ? <RenameField className="session-rename" label="Conversation name" title={item.title || ''} onDone={(value, byKey) => { setRenaming(false); if (byKey) focusOpen(); if (value) onRename(item.id, value); }} />
      : <button ref={openRef} type="button" className="session-open" onClick={() => onResume(item.id)} title={item.title}>
        {scheduled && <span className="session-kind" title="Scheduled task run"><Icon name="clock" size={13} /><span className="sr-only">Scheduled task run: </span></span>}
        <span className="session-text">
          <span className="session-heading">
            <span className="session-title"><Highlighted text={title} words={words} /></span>
            {item.kept && <span className="session-pin" role="img" aria-label="Pinned"><Icon name="pin" size={13} /></span>}
            {open && <span className="tag tag-sage">In Chats</span>}
          </span>
          {details.length > 0 && <span className="session-details">{details.join(' · ')}</span>}
          {item.snippet && <span className="session-snippet"><Highlighted text={plainExcerpt(item.snippet)} words={words} /></span>}
        </span>
        <small>{rowDate(item.savedAt)}</small>
      </button>}
    <button type="button" className={`session-keep text-button small-button${item.kept ? ' kept' : ''}`} aria-pressed={item.kept === true}
      aria-label={item.kept ? `Unpin ${title}` : `Pin ${title}`}
      title={item.kept ? 'Pinned: first in Chats and never removed from History. Click to unpin it.' : 'Pin: first in Chats and never removed from History to make room'}
      onClick={() => onKeep(item.id, !item.kept)}><Icon name="pin" size={14} /> {item.kept ? 'Unpin' : 'Pin'}</button>
    <button type="button" className="session-action icon-button" aria-label={`Rename ${title}`} title="Rename" onClick={() => setRenaming(true)}>
      <Icon name="pencil" size={14} />
    </button>
    <ConfirmButton className="session-delete session-action icon-button" label={`Delete ${title}`} title="Delete this conversation for good"
      confirmLabel="Delete? Yes" onConfirm={() => onDelete(item.id)}><Icon name="trash" size={14} /></ConfirmButton>
  </li>;
}

// Words inside conversations: { query, results, pending } for the query
// typed, from the main process, once typing pauses (failed: the search could
// not be run). null until then.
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

// Saved conversations: open, rename, pin or delete one, and search them
// by title and by what was said in them.
// focusSearch: changes when the search field should take the keyboard (Ctrl+K).
export const HistoryPage = memo(function HistoryPage({ sessions, openSessionIds, onResume, onDelete, onRename, onKeep, onSearch, focusSearch = 0 }) {
  const [query, setQuery] = useState('');
  const search = useRef(null);
  useEffect(() => { if (focusSearch) { search.current?.focus(); search.current?.select(); } }, [focusSearch]);
  const content = useContentSearch(query, onSearch);
  const groups = useMemo(() => groupHistory(searchRows(sessions, query, content)), [sessions, query, content]);
  const words = useMemo(() => searchWords(query), [query]);
  // openSessionIds: session id -> { done, auto } for the conversations a chat has.
  const placeOf = item => rowPlace((item.ids ?? [item.id]).map(id => openSessionIds.get(id)).find(Boolean));
  // A conversation found by a search opens at the words searched.
  const open = id => onResume(id, query.trim());
  const searchNote = contentSearchNote(query, content);
  // Conversations that could not be read, counted again when the list changes.
  const { data: storage } = useLoader(api.historyStorage, sessions);
  const unreadable = unreadableSessionsText(storage?.unreadable);
  return <main className="page" aria-label="History">
    <PageHeader title="History" description={<>Chats you marked Done, and every other conversation, until you delete it. Send a message in one to bring it back to Chats. Pinned ones are never removed to make room; past the limit in <SettingsLink tab="system" />, the oldest others go first. A bot's conversation and its runs are with the bot.</>} />
    <div className="page-toolbar">
      <SearchField inputRef={search} value={query} onChange={setQuery} placeholder="Search titles and conversations" label="Search conversations" />
    </div>
    {searchNote && <p className="session-search-note" role="status">{searchNote}</p>}
    {groups.map(group => <section key={group.name} className="session-group" aria-label={group.name}>
      <h2 className="section-title">{group.name}</h2>
      <ul className="session-list">{group.items.map(item => <SessionRow key={item.id} item={item} place={placeOf(item)} words={words}
        onResume={open} onDelete={onDelete} onRename={onRename} onKeep={onKeep} />)}</ul>
    </section>)}
    {unreadable && !query && <p className="store-notice" role="status"><span>{unreadable}</span></p>}
    {!groups.length && <Empty title={query ? 'Nothing matches' : 'No saved conversations yet'}>
      {query ? 'Try other words.' : 'Conversations appear here once you have sent a message.'}
    </Empty>}
  </main>;
});
