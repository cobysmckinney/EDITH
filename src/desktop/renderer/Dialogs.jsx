import React, { useEffect, useRef } from 'react';
import { trapTab } from './focus-policy.js';
import { useLatest } from './ui.jsx';

// Keeps the keyboard in a dialog while it is open, wherever focus is: Tab
// goes round the dialog's controls and Escape cancels. Listening on the
// document covers focus that has left the dialog (a click on the backdrop).
function useModalKeys(dialog, onCancel) {
  const cancel = useLatest(onCancel);
  useEffect(() => {
    const onKeyDown = event => {
      if (event.key === 'Escape') { event.preventDefault(); cancel.current(); return; }
      trapTab(event, dialog.current);
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, []);
}

// User-initiated confirmations start on Cancel. Agent questions stay inline.
function Confirmation({ id, title, children, onCancel, action, className = '' }) {
  const dialog = useRef(null);
  const cancel = useRef(null);
  useEffect(() => { cancel.current?.focus(); }, []);
  useModalKeys(dialog, onCancel);
  return <div className="modal-backdrop">
    <dialog ref={dialog} open className={`workspace-prompt ${className}`.trim()} aria-modal="true" aria-labelledby={`${id}-title`} aria-describedby={`${id}-text`}>
      <h2 id={`${id}-title`}>{title}</h2>
      <p id={`${id}-text`}>{children}</p>
      <div className="modal-actions">
        <button ref={cancel} type="button" className="outline-button" onClick={onCancel}>Cancel</button>
        {action}
      </div>
    </dialog>
  </div>;
}

export function WorkspacePrompt({ onCancel, onResumeHere }) {
  return <Confirmation id="workspace-prompt" title="Continue in this workspace?" onCancel={onCancel}
    action={<button type="button" className="primary-button" onClick={onResumeHere}>Continue here</button>}>
    This work was saved in a different folder. File paths and earlier results may not apply here.
  </Confirmation>;
}

export function DeleteChatPrompt({ title, onCancel, onDelete }) {
  return <Confirmation id="delete-chat" className="delete-chat-prompt" title={`Delete "${title}"?`} onCancel={onCancel}
    action={<button id="delete-chat-confirm" type="button" className="danger-button" onClick={onDelete}>Delete</button>}>
    This permanently deletes these messages and their History entry. Files Wingman saved in your folders stay where they are.
  </Confirmation>;
}
