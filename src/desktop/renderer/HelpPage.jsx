import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Icon } from './Icons.jsx';
import { Markdown } from './Markdown.jsx';
import { PageHeader } from './ui.jsx';
import { IS_MAC } from './app-shortcuts.js';
import { SHORTCUTS_TOPIC_ID, shortcutsTopic, withShortcutsTopic } from './help-view.js';

const api = window.edith;
const SEARCH_DELAY_MS = 150;

// The manual, topic by topic: the commands, the keyboard shortcuts and the
// sections of the README, rendered with the safe Markdown view (never raw
// HTML). Typing narrows the topics, and the headings that mention the words.
// request: { topic, query, nonce } from /help, /docs or Ctrl+/; each new
// nonce shows that topic or search.
export function HelpPage({ request, onError }) {
  const [query, setQuery] = useState(request?.query ?? '');
  const [topics, setTopics] = useState(null);
  const [selected, setSelected] = useState(request?.topic ?? 'commands');
  const [topic, setTopic] = useState(null);
  const [jump, setJump] = useState(null); // { heading, nonce }: scroll to it
  const search = useRef(null);
  const article = useRef(null);
  useEffect(() => {
    if (!request) return;
    setQuery(request.query ?? '');
    if (request.topic) { setSelected(request.topic); setJump(null); }
    if (request.query || !request.topic) search.current?.focus();
  }, [request?.nonce]);
  useEffect(() => {
    let live = true;
    const words = query.trim();
    const timer = setTimeout(() => api.help.topics(words).then(
      list => { if (live) setTopics(withShortcutsTopic(list, words, { mac: IS_MAC })); },
      error => { if (live) { setTopics([]); onError(error); } }), words ? SEARCH_DELAY_MS : 0);
    return () => { live = false; clearTimeout(timer); };
  }, [query]);
  useEffect(() => {
    if (selected === SHORTCUTS_TOPIC_ID) { setTopic(shortcutsTopic({ mac: IS_MAC })); return undefined; }
    let live = true;
    api.help.topic(selected).then(value => { if (live) setTopic(value); }, error => { if (live) { setTopic(null); onError(error); } });
    return () => { live = false; };
  }, [selected]);
  // Shows the heading that was picked from the list, once its topic is drawn.
  useLayoutEffect(() => {
    const root = article.current;
    if (!root || !topic || topic.id !== selected) return;
    if (!jump) { root.closest('.page')?.scrollTo?.({ top: 0 }); return; }
    const target = [...root.querySelectorAll('h2, h3, h4')].find(node => node.textContent.trim() === jump.heading);
    target?.scrollIntoView({ block: 'start' });
  }, [topic, jump]);
  const open = (id, heading = null) => { setSelected(id); setJump(heading ? { heading, nonce: Date.now() } : null); };
  const searching = Boolean(query.trim());
  return <main className="page help-page" aria-label="Help">
    <PageHeader title="Help" description="The EDITH manual: commands, keyboard shortcuts and how each part works. Type to find a topic." />
    <div className="page-toolbar">
      <label className="session-search"><Icon name="search" size={15} />
        <input ref={search} type="search" value={query} onChange={event => setQuery(event.target.value)} maxLength={100}
          placeholder="Search Help (for example: schedule)" aria-label="Search Help" />
      </label>
    </div>
    <div className="help-layout">
      <nav className="help-topics" aria-label="Help topics">
        {topics && !topics.length && <p className="settings-empty">Nothing in Help mentions “{query.trim()}”.</p>}
        <ul>
          {(topics ?? []).map(item => <li key={item.id}>
            <button type="button" className="help-topic" aria-current={item.id === selected ? 'page' : undefined} onClick={() => open(item.id)}>{item.title}</button>
            {searching && item.headings?.length > 0 && <ul className="help-headings">
              {item.headings.slice(0, 8).map(heading => <li key={heading}>
                <button type="button" onClick={() => open(item.id, heading)}>{heading}</button>
              </li>)}
            </ul>}
          </li>)}
        </ul>
      </nav>
      <article className="help-article" ref={article} aria-label={topic?.title ?? 'Help topic'} tabIndex={-1}>
        {topic ? <><h2 className="help-title">{topic.title}</h2><Markdown key={topic.id} text={topic.markdown} /></>
          : <p className="page-note">Loading…</p>}
      </article>
    </div>
  </main>;
}
