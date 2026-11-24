import React, { useEffect, useRef, useState } from 'react';
import { approvalView } from './chat-store.js';

// A question from the agent, shown inline in the chat that asked it: an
// approval for a tool call, a choice, a line of text (masked for secrets) or
// a multi-line editor. Other chats keep working while it waits.

function useEscape(onAnswer) {
  return event => {
    if (event.key !== 'Escape') return;
    event.preventDefault(); event.stopPropagation();
    onAnswer(null);
  };
}

function ApprovalCard({ prompt, onAnswer }) {
  const view = approvalView(prompt);
  const approveRef = useRef(null);
  const denyRef = useRef(null);
  // Deny is the default focus for risky and Administrator actions, so Enter
  // never approves one.
  const careful = view.risky || view.elevated;
  useEffect(() => { (careful ? denyRef : approveRef).current?.focus(); }, [prompt.id]);
  return <section id="prompt" className={`prompt-card approval${view.risky ? ' approval-risky' : ''}${view.elevated ? ' approval-elevated' : ''}`} data-kind="confirm"
    role="alertdialog" aria-modal="false" aria-labelledby="prompt-title" aria-describedby="prompt-description" onKeyDown={useEscape(onAnswer)}>
    <header className="prompt-head">
      <span className="prompt-icon" aria-hidden="true">{careful ? '⚠' : '?'}</span>
      <div>
        <h2 id="prompt-title">{view.title}</h2>
        {view.elevated && <p className="admin-badge">Runs as Administrator</p>}
        <p id="prompt-description">{view.description || view.tool || 'EDITH wants to take an action.'}</p>
      </div>
      {view.tool && <code className="prompt-tool">{view.tool}</code>}
    </header>
    {view.risky && <ul className="risk-findings" aria-label="Why this needs care">
      {view.findings.map((finding, index) => <li key={index}>
        <strong>{finding.label || finding.categoryLabel}</strong>
        {finding.categoryLabel && finding.label && <span className="risk-category">{finding.categoryLabel}</span>}
        {finding.reason && <p>{finding.reason}</p>}
      </li>)}
    </ul>}
    {view.details && <pre id="prompt-label" className="prompt-details">{view.details}</pre>}
    <div className="prompt-actions">
      <button id="cancel" ref={denyRef} type="button" className={careful ? 'primary-button' : 'outline-button'} onClick={() => onAnswer(null)}>Deny</button>
      {view.allowAlways && <button id="always" type="button" className="outline-button" onClick={() => onAnswer('always')}
        title="Saves a rule you can remove in Settings, Permissions">Always allow</button>}
      <button id="confirm" ref={approveRef} type="button" className={careful ? 'danger-button' : 'primary-button'} onClick={() => onAnswer('approve')}>
        {view.elevated ? 'Run as Administrator' : view.risky ? 'Approve anyway' : 'Approve'}
      </button>
    </div>
  </section>;
}

// Choice, text and editor prompts (setup, settings, workspace instructions).
function QuestionCard({ prompt, onAnswer }) {
  const [value, setValue] = useState(prompt.initial || '');
  const first = useRef(null);
  useEffect(() => { first.current?.focus(); }, [prompt.id]);
  const submit = event => { event.preventDefault(); onAnswer(value); };
  const change = event => setValue(event.target.value);
  return <section id="prompt" className="prompt-card" data-kind={prompt.kind} aria-labelledby="prompt-title" onKeyDown={useEscape(onAnswer)}>
    <form id="prompt-form" onSubmit={submit}>
      <header className="prompt-head">
        <div><h2 id="prompt-title">{prompt.title || 'EDITH needs an answer'}</h2>
          {prompt.label && <p id="prompt-label">{prompt.label}</p>}</div>
        <button id="dismiss" type="button" className="icon-button" onClick={() => onAnswer(null)} aria-label="Dismiss question">×</button>
      </header>
      {prompt.kind === 'choice' && <div className="choices" role="group" aria-label={prompt.title || 'Choices'}>
        {(Array.isArray(prompt.items) ? prompt.items : []).map((item, index) => <button ref={index === 0 ? first : null} type="button" className="choice"
          key={item.key} onClick={() => onAnswer(String(item.key))}>{item.label}</button>)}
      </div>}
      {prompt.kind === 'editor' && <textarea ref={first} id="prompt-input" value={value} onChange={change} maxLength={100000} aria-label={prompt.label || 'Text'} />}
      {prompt.kind === 'input' && <input ref={first} id="prompt-input" type={prompt.secret ? 'password' : 'text'} value={value} onChange={change}
        maxLength={100000} autoComplete="off" aria-label={prompt.label || 'Answer'} />}
      {prompt.kind !== 'choice' && <div className="prompt-actions">
        <button id="cancel" type="button" className="outline-button" onClick={() => onAnswer(null)}>Cancel</button>
        <button id="confirm" type="submit" className="primary-button">{prompt.kind === 'editor' ? 'Save' : 'Continue'}</button>
      </div>}
    </form>
  </section>;
}

export function PromptCard({ prompt, onAnswer }) {
  return prompt.kind === 'confirm'
    ? <ApprovalCard key={prompt.id} prompt={prompt} onAnswer={onAnswer} />
    : <QuestionCard key={prompt.id} prompt={prompt} onAnswer={onAnswer} />;
}
