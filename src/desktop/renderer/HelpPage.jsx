import React, { useEffect, useLayoutEffect, useRef, useState, memo } from 'react';
import { Markdown } from './Markdown.jsx';
import { Icon } from './Icons.jsx';
import { PageHeader, SearchField } from './ui.jsx';
import { IS_MAC } from './app-shortcuts.js';
import { SHORTCUTS_TOPIC_ID, shortcutsTopic, withShortcutsTopic, helpHome, topicGroups } from './help-view.js';

const api = window.wingman;
const SEARCH_DELAY_MS = 150;

// A list of topics to open, each with its first headings as a hint.
function TopicLinks({ topics, onOpen }) {
  return <ul className="help-links">
    {topics.map(topic => <li key={topic.id}>
      <button type="button" className="help-link" data-topic={topic.id} onClick={() => onOpen(topic.id)}>
        <span>{topic.title}</span>
      </button>
    </li>)}
  </ul>;
}

// Help's first screen (#758, board M10): the "How do I…" cards, the other
// guides, the reference, and the pages for administrators and developers
// folded away at the end, so the maintainer's manual is not on it.
function HelpHome({ topics, onOpen }) {
  const home = helpHome(topics);
  return <div className="help-home" id="help-home">
    {home.cards.length > 0 && <section className="help-section" aria-labelledby="help-how-title">
      <h2 id="help-how-title">How do I…</h2>
      <div className="help-cards">
        {home.cards.map(card => <button key={card.id} type="button" className="help-card" data-topic={card.id} onClick={() => onOpen(card.id)}>
          <Icon name={card.icon} size={20} /><strong>{card.title}</strong><small>{card.text}</small>
        </button>)}
      </div>
    </section>}
    {home.guides.length > 0 && <section className="help-section" aria-labelledby="help-guides-title">
      <h2 id="help-guides-title">More guides</h2>
      <TopicLinks topics={home.guides} onOpen={onOpen} />
    </section>}
    {home.reference.length > 0 && <section className="help-section" aria-labelledby="help-reference-title">
      <h2 id="help-reference-title">Reference</h2>
      <TopicLinks topics={home.reference} onOpen={onOpen} />
    </section>}
    {home.admin.length > 0 && <details className="help-section help-admin">
      <summary><h2>For administrators and developers</h2></summary>
      <TopicLinks topics={home.admin} onOpen={onOpen} />
    </details>}
  </div>;
}

// The topics beside an open topic (in their groups) or a search's results
// (with the headings that mention the words).
function TopicList({ topics, selected, searching, query, onOpen }) {
  return <nav className="help-topics" aria-label="Help topics">
    {topics && !topics.length && <p className="settings-empty">Nothing in Help mentions “{query.trim()}”.</p>}
    {topicGroups(topics).map(group => <div key={group.section} className="help-group">
      <h2 className="help-group-title">{group.title}</h2>
      <ul>
        {group.topics.map(item => <li key={item.id}>
          <button type="button" className="help-topic" aria-current={item.id === selected ? 'page' : undefined} onClick={() => onOpen(item.id)}>{item.title}</button>
          {searching && item.headings?.length > 0 && <ul className="help-headings">
            {item.headings.slice(0, 8).map(heading => <li key={heading}>
              <button type="button" onClick={() => onOpen(item.id, heading)}>{heading}</button>
            </li>)}
          </ul>}
        </li>)}
      </ul>
    </div>)}
  </nav>;
}

// The manual, topic by topic: the user guide, the commands, the keyboard
// shortcuts and the files of docs/, rendered with the safe Markdown view
// (never raw HTML). It opens on its home; typing narrows the topics, and the
// headings that mention the words. Everything is read from the program's own
// docs folder, so Help works offline; nothing here goes to the model.
// request: { topic, query, nonce } from /help, /docs or Ctrl+/; each new
// nonce shows that topic or search (no topic: the home).
export const HelpPage = memo(function HelpPage({ request, onError }) {
  const [query, setQuery] = useState(request?.query ?? '');
  const [topics, setTopics] = useState(null);
  const [selected, setSelected] = useState(request?.topic ?? null);
  const [topic, setTopic] = useState(null);
  const [jump, setJump] = useState(null); // { heading, nonce }: scroll to it
  const search = useRef(null);
  const article = useRef(null);
  useEffect(() => {
    if (!request) return;
    setQuery(request.query ?? '');
    setSelected(request.topic ?? null); setJump(null);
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
    if (!selected) { setTopic(null); return undefined; }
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
  const home = () => { setSelected(null); setQuery(''); setJump(null); };
  const searching = Boolean(query.trim());
  const showHome = !selected && !searching;
  return <main className="page help-page" aria-label="Help">
    <PageHeader title="Help" description="How to get things done with Wingman, and the manual. Type to find a topic." />
    <div className="page-toolbar">
      <SearchField inputRef={search} value={query} onChange={setQuery} maxLength={100} placeholder="Search Help (for example: schedule)" label="Search Help" />
    </div>
    {showHome
      ? (topics ? <HelpHome topics={topics} onOpen={open} /> : <p className="page-note">Loading…</p>)
      : <>
        <button id="help-home-button" type="button" className="text-button small-button help-back" onClick={home}><Icon name="back" size={14} /> Help home</button>
        <div className="help-layout">
          <TopicList topics={topics} selected={selected} searching={searching} query={query} onOpen={open} />
          <article className="help-article" ref={article} aria-label={topic?.title ?? 'Help topic'} tabIndex={-1}>
            {topic ? <><h2 className="help-title">{topic.title}</h2><Markdown key={topic.id} text={topic.markdown} /></>
              : <p className="page-note">{selected ? 'Loading…' : 'Choose a topic.'}</p>}
          </article>
        </div>
      </>}
  </main>;
});
