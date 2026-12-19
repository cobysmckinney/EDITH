import React, { useEffect, useLayoutEffect, useRef, useState, memo } from 'react';
import { Markdown } from './Markdown.jsx';
import { Icon } from './Icons.jsx';
import { LoadError } from './LoadError.jsx';
import { Button, SearchField, useLoader } from './ui.jsx';
import { IS_MAC } from './app-shortcuts.js';
import { SHORTCUTS_TOPIC_ID, shortcutsTopic, withShortcutsTopic, helpHome, topicGroups } from './help-view.js';

const api = window.orion;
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
        {home.cards.map(card => <button key={card.id} type="button" className="help-card vstack" data-topic={card.id} onClick={() => onOpen(card.id)}>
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
      <h2 className="help-group-title caption">{group.title}</h2>
      <ul>
        {group.topics.map(item => <li key={item.id}>
          <button type="button" className="help-topic subtext" aria-current={item.id === selected ? 'page' : undefined} onClick={() => onOpen(item.id)}>{item.title}</button>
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
export const HelpPage = memo(function HelpPage({ request }) {
  const [query, setQuery] = useState(request?.query ?? '');
  const [selected, setSelected] = useState(request?.topic ?? null);
  const [jump, setJump] = useState(null); // { heading, nonce }: scroll to it
  const search = useRef(null);
  const article = useRef(null);
  useEffect(() => {
    if (!request) return;
    setQuery(request.query ?? '');
    setSelected(request.topic ?? null); setJump(null);
    if (request.query || !request.topic) search.current?.focus();
  }, [request?.nonce]);
  const words = query.trim();
  const matches = useLoader(async () => withShortcutsTopic(await api.help.topics(words), words, { mac: IS_MAC }),
    null, words, words ? SEARCH_DELAY_MS : 0);
  const content = useLoader(() => {
    if (!selected) return null;
    return selected === SHORTCUTS_TOPIC_ID ? shortcutsTopic({ mac: IS_MAC }) : api.help.topic(selected);
  }, null, selected);
  const topic = content.data;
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
  const searching = Boolean(words);
  const showHome = !selected && !searching;
  return <main className="page help-page" aria-label="Help">
    <div className="page-toolbar">
      <SearchField inputRef={search} value={query} onChange={setQuery} maxLength={100} placeholder="Search Help (for example: schedule)" label="Search Help" />
    </div>
    <LoadError request={matches} label="Help topics" loading={showHome} />
    {showHome
      ? matches.data && <HelpHome topics={matches.data} onOpen={open} />
      : <>
        <Button id="help-home-button" variant="text" small className="help-back" icon="back" onClick={home}> Help home</Button>
        <div className="help-layout">
          <TopicList topics={matches.data} selected={selected} searching={searching} query={query} onOpen={open} />
          <article className="help-article" ref={article} aria-label={topic?.title ?? 'Help topic'} tabIndex={-1}>
            {topic ? <><h2 className="help-title">{topic.title}</h2><Markdown key={topic.id} text={topic.markdown} /></>
              : selected ? <LoadError request={content} label="this Help topic" loading /> : <p className="page-note">Choose a topic.</p>}
          </article>
        </div>
      </>}
  </main>;
});
