import React, { useEffect, useRef, useState } from 'react';
import { approvalView } from './chat-store.js';
import { Markdown } from './Markdown.jsx';
import { SettingsLink } from './ui.jsx';
import { usePromptFocus } from './focus-policy.js';
import { MODE_NAMES } from '../../approval-wording.js';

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

// The hosts a remote command will run on: the count first, production hosts
// marked, and why this approval cannot be skipped.
function TargetHosts({ targets }) {
  return <div className={`target-hosts${targets.production ? ' target-production' : ''}`} aria-label="Target hosts">
    <strong className="target-count">Runs on {targets.count} host{targets.count === 1 ? '' : 's'}
      {targets.production ? ` · ${targets.production} production` : ''}</strong>
    <ul>
      {targets.hosts.map(host => <li key={host.name} className={host.production ? 'production' : ''}>
        {host.name}{host.production && <span className="host-badge">production</span>}{host.readOnly && <span className="host-badge">read-only</span>}
        {host.destination && <small>{host.destination}</small>}
      </li>)}
      {targets.count > targets.hosts.length && <li>+{targets.count - targets.hosts.length} more</li>}
    </ul>
    {targets.reasons.map((reason, index) => <p key={index} className="target-reason">Always asks: {reason}</p>)}
  </div>;
}

// What, Where, Undo and Why: written by Wingman's code from the call, except
// Why, the model's own reason, quoted and labelled as such. Plain text only.
function EffectLines({ lines, undoable }) {
  return <dl id="approval-effect" className="approval-effect" aria-label="What will happen">
    {lines.map(line => <React.Fragment key={line.label}>
      <dt>{line.label}</dt>
      <dd className={line.label === 'Undo' ? `undo-${undoable}` : line.note ? 'approval-why' : undefined}>
        {line.text}{line.note && <small>{line.note}</small>}
      </dd>
    </React.Fragment>)}
  </dl>;
}

// Username and password for a remote host. The password field is never
// pre-filled or echoed: the answer goes to the main process, which stores it
// encrypted (DPAPI) and never sends it back here or to the model.
function CredentialCard({ prompt, onCredential }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const cardRef = useRef(null);
  const first = useRef(null);
  usePromptFocus(prompt.id, cardRef, first);
  const cancel = () => { setPassword(''); onCredential(null); };
  const submit = event => {
    event.preventDefault();
    if (!username.trim() || !password) return;
    const value = { username, password };
    setPassword('');
    onCredential(value);
  };
  return <section id="prompt" ref={cardRef} tabIndex={-1} className="prompt-card" data-kind="credential" aria-labelledby="prompt-title"
    onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); cancel(); } }}>
    <form id="prompt-form" onSubmit={submit} autoComplete="off">
      <header className="prompt-head">
        <span className="prompt-icon" aria-hidden="true">•</span>
        <div><h2 id="prompt-title">{typeof prompt.title === 'string' ? prompt.title.slice(0, 200) : 'Credential'}</h2>
          <p id="prompt-label">{typeof prompt.host === 'string' && prompt.host ? `Host ${prompt.host.slice(0, 80)}${prompt.address ? ` (${String(prompt.address).slice(0, 253)})` : ''}. ` : ''}
            {typeof prompt.label === 'string' ? prompt.label.slice(0, 500) : ''}</p></div>
      </header>
      <label className="credential-field">User name
        <input ref={first} id="credential-username" type="text" value={username} onChange={event => setUsername(event.target.value)}
          maxLength={256} autoComplete="off" spellCheck={false} placeholder={'DOMAIN\\user or user@domain'} />
      </label>
      <label className="credential-field">Password
        <input id="credential-password" type="password" value={password} onChange={event => setPassword(event.target.value)}
          maxLength={1024} autoComplete="new-password" />
      </label>
      <div className="prompt-actions">
        <button id="cancel" type="button" className="outline-button" onClick={cancel}>Cancel</button>
        <button id="confirm" type="submit" className="primary-button" disabled={!username.trim() || !password}>Store securely</button>
      </div>
    </form>
  </section>;
}

function ApprovalCard({ prompt, onAnswer }) {
  const view = approvalView(prompt);
  const cardRef = useRef(null);
  const approveRef = useRef(null);
  const denyRef = useRef(null);
  // Deny is the default focus for risky and Administrator actions and for
  // required approvals (outbound mail, production hosts), so Enter never
  // approves one. No button gets focus while the user is typing, and Approve
  // accepts nothing for a moment after the prompt appears.
  const careful = view.defaultAction === 'deny';
  const armed = usePromptFocus(prompt.id, cardRef, careful ? denyRef : approveRef, !careful);
  const [always, setAlways] = useState(false);
  const alwaysRef = useRef(null);
  const returned = useRef(false);
  // Back from the "Always allow…" step puts the focus where it was.
  useEffect(() => {
    if (always || !returned.current) return;
    returned.current = false;
    alwaysRef.current?.focus();
  }, [always]);
  const affirm = value => { if (armed) onAnswer(value); };
  if (always) return <AlwaysAllowStep prompt={prompt} view={view} onAnswer={onAnswer} onBack={() => { returned.current = true; setAlways(false); }} />;
  // With What, Where and Undo the request itself is the evidence: the exact
  // command stays in view for risky and Administrator actions (on a managed
  // computer it is the record of what was approved) and goes under Details
  // for routine ones. Without them the card describes the call as before.
  const plain = view.lines.length > 0;
  const evidence = view.details && <pre id="prompt-label" className="prompt-details">{view.details}</pre>;
  const evidenceLabel = view.details.startsWith('$ ') ? 'Exact command' : 'Exact request';
  return <section id="prompt" ref={cardRef} tabIndex={-1} className={`prompt-card approval${view.risky ? ' approval-risky' : ''}${view.elevated ? ' approval-elevated' : ''}`} data-kind="confirm"
    role="alertdialog" aria-modal="false" aria-labelledby="prompt-title" aria-describedby={plain ? 'approval-effect' : 'prompt-description'}
    aria-details={careful && evidence ? 'prompt-label' : undefined} onKeyDown={useEscape(onAnswer)}>
    <header className="prompt-head">
      <span className="prompt-icon" aria-hidden="true">{careful ? '⚠' : '?'}</span>
      <div>
        {view.elevated && <p className="admin-badge">Runs as Administrator</p>}
        <h2 id="prompt-title">{view.title}</h2>
        {view.agent && <p className="agent-badge">Requested by the {view.agent} subagent</p>}
        {!plain && <p id="prompt-description">{view.description || view.tool || 'Wingman wants to take an action.'}</p>}
      </div>
      {!plain && view.tool && <code className="prompt-tool">{view.tool}</code>}
    </header>
    {plain && <EffectLines lines={view.lines} undoable={view.effect.undoable} />}
    {view.targets && <TargetHosts targets={view.targets} />}
    {view.risky && <ul className="risk-findings" aria-label="Why this needs care">
      {view.findings.map((finding, index) => <li key={index}>
        <strong>{finding.label || finding.categoryLabel}</strong>
        {finding.categoryLabel && finding.label && <span className="risk-category">{finding.categoryLabel}</span>}
        {finding.reason && <p>{finding.reason}</p>}
      </li>)}
    </ul>}
    {!plain && evidence}
    {plain && evidence && (careful || view.elevated)
      && <div className="approval-exact"><div className="approval-exact-label">{evidenceLabel}</div>{evidence}</div>}
    {plain && <details className="approval-more">
      <summary>Details</summary>
      {evidence && !(careful || view.elevated) && <><div className="approval-exact-label">{evidenceLabel}</div>{evidence}</>}
      {view.tool && <p>Tool: <code>{view.tool}</code></p>}
    </details>}
    {view.alwaysUnavailable && <p className="always-scope">Always allow is not offered: {view.alwaysUnavailable}</p>}
    <div className="prompt-actions">
      <button id="cancel" ref={denyRef} type="button" className={careful ? 'primary-button' : 'outline-button'} onClick={() => onAnswer(null)}>Don't allow</button>
      {view.allowAlways && <button id="always" ref={alwaysRef} type="button" className="outline-button" aria-disabled={!armed} aria-haspopup="dialog"
        onClick={() => { if (armed) setAlways(true); }} title="Shows what it would allow before saving anything">Always allow…</button>}
      <button id="confirm" ref={approveRef} type="button" className={careful ? 'danger-button' : 'primary-button'} aria-disabled={!armed} onClick={() => affirm('approve')}>
        Allow once
      </button>
    </div>
  </section>;
}

// "Always allow…" in its own step: what the saved rule covers, stated before
// anything is saved. Back returns to the request; Always allow accepts nothing
// for a moment after the step appears, and Back has the focus.
function AlwaysAllowStep({ prompt, view, onAnswer, onBack }) {
  const cardRef = useRef(null);
  const backRef = useRef(null);
  const armed = usePromptFocus(`${prompt.id}:always`, cardRef, backRef, false);
  const back = event => {
    if (event.key !== 'Escape') return;
    event.preventDefault(); event.stopPropagation();
    onBack();
  };
  return <section id="prompt" ref={cardRef} tabIndex={-1} className="prompt-card approval always-step" data-kind="confirm"
    role="alertdialog" aria-modal="false" aria-labelledby="prompt-title" aria-describedby="always-scope" onKeyDown={back}>
    <header className="prompt-head">
      <span className="prompt-icon" aria-hidden="true">!</span>
      <div><h2 id="prompt-title">Always allow this?</h2>
        <p>{view.effect ? view.effect.what : view.description || view.tool}</p></div>
    </header>
    <p id="always-scope" className="always-scope">Wingman will stop asking from now on, in every chat, for {view.alwaysScope || 'this'}.
      Anything else still asks. You can remove the rule any time in <SettingsLink tab="permissions" />.</p>
    <div className="prompt-actions">
      <button id="always-back" ref={backRef} type="button" className="outline-button" onClick={onBack}>Back</button>
      <button id="always-confirm" type="button" className="primary-button" aria-disabled={!armed} onClick={() => { if (armed) onAnswer('always'); }}>Always allow</button>
    </div>
  </section>;
}

// A question from Wingman in the middle of a task (ask_user): its choices, if
// any, and a line for an answer in the user's own words. Dismissing it tells
// Wingman the question was not answered; the task goes on either way.
function AskCard({ prompt, onAnswer }) {
  const [value, setValue] = useState('');
  const cardRef = useRef(null);
  const first = useRef(null);
  // Focus as for an approval (usePromptFocus): an answer half-typed into the
  // message box must not land in this field, and a choice accepts nothing
  // for a moment after the question appears.
  const armed = usePromptFocus(prompt.id, cardRef, first);
  const items = Array.isArray(prompt.items) ? prompt.items : [];
  const submit = event => { event.preventDefault(); if (value.trim()) onAnswer(value); };
  return <section id="prompt" ref={cardRef} tabIndex={-1} className="prompt-card ask-card" data-kind="question" aria-labelledby="prompt-title" onKeyDown={useEscape(onAnswer)}>
    <form id="prompt-form" onSubmit={submit}>
      <header className="prompt-head">
        <span className="prompt-icon" aria-hidden="true">?</span>
        <div><h2 id="prompt-title">{prompt.title || 'Wingman asks'}</h2>
          <p id="prompt-label" className="ask-question">{typeof prompt.label === 'string' ? prompt.label : ''}</p></div>
        <button id="dismiss" type="button" className="icon-button" onClick={() => onAnswer(null)} aria-label="Dismiss question">×</button>
      </header>
      {items.length > 0 && <div className="choices" role="group" aria-label="Choices">
        {items.map(item => <button type="button" className="choice" key={item.key} aria-disabled={!armed}
          onClick={() => { if (armed) onAnswer(String(item.key)); }}>{item.label}</button>)}
      </div>}
      <input ref={first} id="prompt-input" type="text" value={value} onChange={event => setValue(event.target.value)} maxLength={10000}
        autoComplete="off" aria-label="Your answer" placeholder={items.length ? 'Or type your own answer' : 'Your answer'} />
      <div className="prompt-actions">
        <button id="cancel" type="button" className="outline-button" onClick={() => onAnswer(null)}>Skip</button>
        <button id="confirm" type="submit" className="primary-button" disabled={!value.trim()}>Answer</button>
      </div>
    </form>
  </section>;
}

// Choice, text and editor prompts (setup, settings, workspace instructions).
function QuestionCard({ prompt, onAnswer }) {
  const [value, setValue] = useState(prompt.initial || '');
  const cardRef = useRef(null);
  const first = useRef(null);
  // The first choice or the field, by the same rule as AskCard.
  const armed = usePromptFocus(prompt.id, cardRef, first);
  const submit = event => { event.preventDefault(); onAnswer(value); };
  const change = event => setValue(event.target.value);
  return <section id="prompt" ref={cardRef} tabIndex={-1} className="prompt-card" data-kind={prompt.kind} aria-labelledby="prompt-title" onKeyDown={useEscape(onAnswer)}>
    <form id="prompt-form" onSubmit={submit}>
      <header className="prompt-head">
        <div><h2 id="prompt-title">{prompt.title || 'Wingman needs an answer'}</h2>
          {prompt.label && <p id="prompt-label">{prompt.label}</p>}</div>
        <button id="dismiss" type="button" className="icon-button" onClick={() => onAnswer(null)} aria-label="Dismiss question">×</button>
      </header>
      {prompt.kind === 'choice' && <div className="choices" role="group" aria-label={prompt.title || 'Choices'}>
        {(Array.isArray(prompt.items) ? prompt.items : []).map((item, index) => <button ref={index === 0 ? first : null} type="button" className="choice"
          key={item.key} aria-disabled={!armed} onClick={() => { if (armed) onAnswer(String(item.key)); }}>{item.label}</button>)}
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

// A plan from plan mode. Approving it switches this chat (only) to auto and runs it;
// "Change the plan" leaves it in plan mode for your feedback.
function PlanCard({ prompt, onAnswer }) {
  const cardRef = useRef(null);
  const approveRef = useRef(null);
  const armed = usePromptFocus(prompt.id, cardRef, approveRef);
  return <section id="prompt" ref={cardRef} tabIndex={-1} className="prompt-card approval plan-approval" data-kind="plan" role="alertdialog" aria-modal="false"
    aria-labelledby="prompt-title" onKeyDown={useEscape(onAnswer)}>
    <header className="prompt-head">
      <span className="prompt-icon" aria-hidden="true">?</span>
      <div><h2 id="prompt-title">Wingman's plan</h2>
        <p>Read-only so far. Nothing has changed.</p></div>
    </header>
    <div className="plan-body"><Markdown text={typeof prompt.planText === 'string' ? prompt.planText : ''} /></div>
    <p id="prompt-description" className="always-scope">Approving switches <strong>this chat only</strong> to {MODE_NAMES.auto.label}, and Wingman carries the plan out now.
      Other chats are not affected.</p>
    <div className="prompt-actions">
      <button id="cancel" type="button" className="outline-button" onClick={() => onAnswer(null)}>Change the plan</button>
      <button id="confirm" ref={approveRef} type="button" className="primary-button" aria-disabled={!armed} aria-describedby="prompt-description"
        onClick={() => { if (armed) onAnswer('approve'); }}>Approve for this chat</button>
    </div>
  </section>;
}

export function PromptCard({ prompt, onAnswer, onCredential }) {
  if (prompt.kind === 'credential') return <CredentialCard key={prompt.id} prompt={prompt} onCredential={onCredential} />;
  if (prompt.kind === 'confirm' && prompt.plan === true) return <PlanCard key={prompt.id} prompt={prompt} onAnswer={onAnswer} />;
  if (prompt.kind === 'question') return <AskCard key={prompt.id} prompt={prompt} onAnswer={onAnswer} />;
  return prompt.kind === 'confirm'
    ? <ApprovalCard key={prompt.id} prompt={prompt} onAnswer={onAnswer} />
    : <QuestionCard key={prompt.id} prompt={prompt} onAnswer={onAnswer} />;
}
