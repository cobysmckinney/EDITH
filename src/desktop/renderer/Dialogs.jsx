import React, { useEffect, useRef } from 'react';
import { trappedTabTarget } from './focus-policy.js';

// Keeps the keyboard in a dialog while it is open, wherever focus is: Tab
// goes round the dialog's controls and Escape cancels. Listening on the
// document covers focus that has left the dialog (a click on the backdrop).
function useModalKeys(dialog, onCancel) {
  const cancel = useRef(onCancel);
  cancel.current = onCancel;
  useEffect(() => {
    const onKeyDown = event => {
      if (event.key === 'Escape') { event.preventDefault(); cancel.current(); return; }
      if (event.key !== 'Tab' || !dialog.current) return;
      const focusable = [...dialog.current.querySelectorAll('button:not(:disabled)')];
      const target = trappedTabTarget(focusable, document.activeElement, event.shiftKey);
      if (target) { event.preventDefault(); target.focus(); }
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, []);
}

// Asked before continuing a conversation saved in another folder. Agent
// questions are not dialogs: they appear inline in their chat (ApprovalCard).
export function WorkspacePrompt({ onCancel, onResumeHere }) {
  const dialog = useRef(null);
  const cancel = useRef(null);
  useEffect(() => { cancel.current?.focus(); }, []);
  useModalKeys(dialog, onCancel);
  return <div className="modal-backdrop">
    <dialog ref={dialog} open className="workspace-prompt" aria-modal="true" aria-labelledby="workspace-prompt-title">
      <h2 id="workspace-prompt-title">Continue in this workspace?</h2>
      <p>This conversation was saved in a different folder. File paths and earlier results in it may not apply here.</p>
      <div className="modal-actions">
        <button ref={cancel} type="button" className="outline-button" onClick={onCancel}>Cancel</button>
        <button type="button" className="primary-button" onClick={onResumeHere}>Continue here</button>
      </div>
    </dialog>
  </div>;
}

// Delete in a chat's "⋯" menu asks first (board M2): the conversation goes
// for good; files saved in the user's folders stay.
export function DeleteChatPrompt({ title, onCancel, onDelete }) {
  const dialog = useRef(null);
  const cancel = useRef(null);
  useEffect(() => { cancel.current?.focus(); }, []);
  useModalKeys(dialog, onCancel);
  return <div className="modal-backdrop">
    <dialog ref={dialog} open className="workspace-prompt delete-chat-prompt" aria-modal="true" aria-labelledby="delete-chat-title" aria-describedby="delete-chat-text">
      <h2 id="delete-chat-title">Delete "{title}"?</h2>
      <p id="delete-chat-text">The conversation is removed from Chats and History for good. Files Wingman saved in your folders stay where they are.</p>
      <div className="modal-actions">
        <button ref={cancel} type="button" className="outline-button" onClick={onCancel}>Cancel</button>
        <button id="delete-chat-confirm" type="button" className="danger-button" onClick={onDelete}>Delete</button>
      </div>
    </dialog>
  </div>;
}
