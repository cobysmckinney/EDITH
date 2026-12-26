import React, { useContext, useMemo, useState } from 'react';
import { Markdown } from './Markdown.jsx';
import { Button, CopyButton } from './ui.jsx';
import { useChatActions } from './chat-actions.js';
import { SpeakingBot } from './BotAvatar.jsx';
import { briefDraft, briefParts } from './briefing.js';

// Keep dismissals when switching chats or closing a report. Their lifetime
// is the original message in this window. No mail content is stored.
const dismissals = new WeakMap();

export function Briefing({ text, owner, entry, active = false }) {
  const speaker = useContext(SpeakingBot);
  const actions = useChatActions();
  const parts = useMemo(() => active ? null : briefParts(text), [active, text]);
  const [hidden, setHidden] = useState(() => dismissals.get(entry) ?? []);
  const [shown, setShown] = useState(null);
  if (!parts) return <Markdown text={text} />;
  const bot = owner ?? speaker;
  function hide(next) {
    if (entry) dismissals.set(entry, next);
    setHidden(next);
  }
  return <section className="decision-brief" aria-label="Daily brief">
    {parts.map(({ heading, item, draft, source, checked, text }, index) => {
      if (heading) return <h3 key={index}>{heading}</h3>;
      if (!item) return <Markdown key={index} text={text} />;
      if (hidden.includes(index)) return <div className="subtext" key={index}>Dismissed
        <Button small variant="text" onClick={() => hide(hidden.filter(id => id !== index))}>Undo</Button></div>;
      return <div className="brief-item" key={index}>
        <Markdown text={item} />
        {(!source || !checked) && <p className="caption">{[!source && 'No source link', !checked && 'Check date or time unavailable'].filter(Boolean).join(' · ')}</p>}
        <div className="row-actions">
          {draft ? <Button small aria-expanded={shown === index} onClick={() => setShown(shown === index ? null : index)}>
            {shown === index ? 'Hide draft' : 'Draft in chat'}
          </Button> : <Button small onClick={() => actions.briefDraft(bot, briefDraft(item))}>Draft in chat</Button>}
          <Button small onClick={() => actions.taskDraft(bot, { watch: true, context: item })}>Watch for a reply</Button>
          <Button small variant="text" onClick={() => hide([...hidden, index])}>Dismiss</Button>
        </div>
        {draft && shown === index && <div className="brief-reply">
          <p>{draft}</p>
          <div className="row-actions">
            <CopyButton text={draft} label="Copy draft" />
            <Button small onClick={() => actions.briefDraft(bot, briefDraft(item, draft))}>Revise in chat</Button>
          </div>
        </div>}
      </div>;
    })}
  </section>;
}
