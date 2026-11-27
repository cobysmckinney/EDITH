import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Icon } from './Icons.jsx';
import { PageHeader, Empty, SettingsLink } from './ui.jsx';
import { groupHistory, rowDate, rowDetails, searchRows } from './history-view.js';

const SCHEDULED_PREFIX = '[Scheduled] ';
// Words inside conversations are searched once typing pauses; while older
// conversations are still being indexed the search is repeated a few times.
const SEARCH_DELAY_MS = 300;
const PENDING_RETRY_MS = 1000;
const MAX_PENDING_RETRIES = 20;

function RenameField({ title, onDone }) {
  const [value, setValue] = useState(title);
  const field = useRef(null);
  useEffect(() => { field.current?.focus(); field.current?.select(); }, []);
  const finish = save => onDone(save && value.trim() && value.trim() !== title ? value.trim() : null);
  return <input ref={field} className="session-rename" value={value} maxLength={80} aria-label="Conversation name"
    onChange={event => setValue(event.target.value)} onBlur={() => finish(true)}
    onKeyDown={event => {
      if (event.key === 'Enter') { event.preventDefault(); finish(true); }
      if (event.key === 'Escape') { event.preventDefault(); finish(false); }
    }} />;
}

function SessionRow({ item, open, onResume, onDelete, onRename, onKeep }) {
  const [confirming, setConfirming] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const scheduled = item.title?.startsWith(SCHEDULED_PREFIX);
  const title = (scheduled ? item.title.slice(SCHEDULED_PREFIX.length) : item.title) || 'Untitled conversation';
  const details = rowDetails(item);
  return <li className={`session-row${open ? ' selected' : ''}`}>
    {renaming
      ? <RenameField title={item.title || ''} onDone={value => { setRenaming(false); if (value) onRename(item.id, value); }} />
      : <button type="button" className="session-open" onClick={() => onResume(item.id)} title={item.title}>
        {scheduled && <span className="session-kind" title="Scheduled task run"><Icon name="clock" size={13} /></span>}
        <span className="session-text">
          <span className="session-heading">
            <span className="session-title">{title}</span>
            {open && <span className="tag tag-sage">Open</span>}
          </span>
          {details.length > 0 && <span className="session-details">{details.join(' · ')}</span>}
          {item.snippet && <span className="session-snippet">{item.snippet}</span>}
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
    <button type="button" className="session-delete session-action icon-button" aria-label={`Delete ${title}`} title="Delete conversation" onClick={() => setConfirming(true)}>
      <Icon name="trash" size={14} />
    </button>
    {confirming && <div className="delete-confirm" role="alertdialog" aria-label="Delete conversation">
      <span>Delete this saved conversation?</span>
      <div><button type="button" onClick={() => setConfirming(false)}>Cancel</button>
        <button type="button" onClick={() => { setConfirming(false); onDelete(item.id); }}>Delete</button></div>
    </div>}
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
export function HistoryPage({ sessions, openSessionIds, onResume, onDelete, onRename, onKeep, onSearch, focusSearch = 0 }) {
  const [query, setQuery] = useState('');
  const search = useRef(null);
  useEffect(() => { if (focusSearch) { search.current?.focus(); search.current?.select(); } }, [focusSearch]);
  const content = useContentSearch(query, onSearch);
  const groups = useMemo(() => groupHistory(searchRows(sessions, query, content)), [sessions, query, content]);
  const isOpen = item => (item.ids ?? [item.id]).some(id => openSessionIds.has(id));
  const searching = query.trim() && content?.query === query && content.pending > 0;
  return <main className="page" aria-label="History">
    <PageHeader title="History" description={<>Every conversation stays here until you delete it. Kept ones are never removed to make room; past the limit in <SettingsLink tab="system" />, the oldest others go first. A bot's conversation and its runs are with the bot.</>} />
    <div className="page-toolbar">
      <label className="session-search"><Icon name="search" size={15} />
        <input ref={search} type="search" value={query} onChange={event => setQuery(event.target.value)} placeholder="Search titles and conversations" aria-label="Search conversations" />
      </label>
    </div>
    {searching && <p className="session-search-note" role="status">Older conversations are still being indexed ({content.pending} left); results will fill in.</p>}
    {groups.map(group => <section key={group.name} className="session-group" aria-label={group.name}>
      <h2 className="section-title">{group.name}</h2>
      <ul className="session-list">{group.items.map(item => <SessionRow key={item.id} item={item} open={isOpen(item)}
        onResume={onResume} onDelete={onDelete} onRename={onRename} onKeep={onKeep} />)}</ul>
    </section>)}
    {!groups.length && <Empty title={query ? 'Nothing matches' : 'No saved conversations yet'}>
      {query ? 'Try other words.' : 'Conversations appear here once you have sent a message.'}
    </Empty>}
  </main>;
}
