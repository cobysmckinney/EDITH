import React, { useEffect, useRef, useState } from 'react';

const CONFIRM_LABELS = { confirm: 'Allow once', editor: 'Save' };

// The input for a prompt: a list of choices, a multi-line editor, a single
// line (masked for secrets), or nothing for a plain confirmation.
function PromptField({ prompt, value, setValue, first, onAnswer }) {
  if (prompt.kind === 'choice') {
    return prompt.items.map((item, index) =>
      <button ref={index === 0 ? first : null} type="button" className="choice" key={item.key} onClick={() => onAnswer(item.key)}>{item.label}</button>);
  }
  if (prompt.kind === 'confirm') return null;
  const change = event => setValue(event.target.value);
  if (prompt.kind === 'editor') return <textarea ref={first} id="prompt-input" value={value} onChange={change} maxLength={100000} />;
  return <input ref={first} id="prompt-input" type={prompt.secret ? 'password' : 'text'} value={value} onChange={change}
    maxLength={100000} autoComplete="off" />;
}

export function Prompt({ prompt, onAnswer }) {
  const [value, setValue] = useState(prompt.initial || '');
  const first = useRef(null);
  const confirmButton = useRef(null);
  // onAnswer is a fresh closure on every App render; read it through a ref so
  // the Escape listener is attached once per dialog.
  const answerRef = useRef(onAnswer);
  answerRef.current = onAnswer;
  useEffect(() => { (first.current ?? confirmButton.current)?.focus(); }, [prompt.id]);
  useEffect(() => {
    const escape = event => { if (event.key === 'Escape') answerRef.current(null); };
    window.addEventListener('keydown', escape);
    return () => window.removeEventListener('keydown', escape);
  }, []);
  return <div className="modal-backdrop"><dialog id="prompt" data-kind={prompt.kind} open aria-modal="true" aria-labelledby="prompt-title">
    <form id="prompt-form" onSubmit={event => { event.preventDefault(); onAnswer(prompt.kind === 'confirm' ? 'approve' : value); }}>
      <div className="modal-heading">
        <h2 id="prompt-title">{prompt.title}</h2>
        <button id="dismiss" type="button" className="icon-button" onClick={() => onAnswer(null)} aria-label="Close dialog">×</button>
      </div>
      {prompt.label && <p id="prompt-label">{prompt.label}</p>}
      <div id="prompt-body"><PromptField prompt={prompt} value={value} setValue={setValue} first={first} onAnswer={onAnswer} /></div>
      <div className="modal-actions">
        <button id="cancel" type="button" className="outline-button" onClick={() => onAnswer(null)}>{prompt.kind === 'confirm' ? 'Deny' : 'Cancel'}</button>
        {prompt.kind === 'confirm' && prompt.allowAlways && <button id="always" type="button" className="outline-button" onClick={() => onAnswer('always')}
          title="Saves a rule you can remove in Settings, Permissions">Always allow</button>}
        {prompt.kind !== 'choice' && <button id="confirm" ref={confirmButton} type="submit" className="primary-button">{CONFIRM_LABELS[prompt.kind] ?? 'Continue'}</button>}
      </div>
    </form>
  </dialog></div>;
}

export function WorkspacePrompt({ onCancel, onResumeHere }) {
  return <div className="modal-backdrop">
    <dialog open className="workspace-prompt" aria-modal="true" aria-labelledby="workspace-prompt-title">
      <h2 id="workspace-prompt-title">Continue in this workspace?</h2>
      <p>This conversation was saved in a different folder. File paths and earlier results in it may not apply here.</p>
      <div className="modal-actions">
        <button className="outline-button" onClick={onCancel}>Cancel</button>
        <button className="primary-button" onClick={onResumeHere}>Continue here</button>
      </div>
    </dialog>
  </div>;
}
