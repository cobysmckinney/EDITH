import React, { useEffect, useRef } from 'react';

// Asked before continuing a conversation saved in another folder. Agent
// questions are not dialogs: they appear inline in their chat (ApprovalCard).
export function WorkspacePrompt({ onCancel, onResumeHere }) {
  const cancel = useRef(null);
  useEffect(() => { cancel.current?.focus(); }, []);
  return <div className="modal-backdrop" onKeyDown={event => { if (event.key === 'Escape') onCancel(); }}>
    <dialog open className="workspace-prompt" aria-modal="true" aria-labelledby="workspace-prompt-title">
      <h2 id="workspace-prompt-title">Continue in this workspace?</h2>
      <p>This conversation was saved in a different folder. File paths and earlier results in it may not apply here.</p>
      <div className="modal-actions">
        <button ref={cancel} type="button" className="outline-button" onClick={onCancel}>Cancel</button>
        <button type="button" className="primary-button" onClick={onResumeHere}>Continue here</button>
      </div>
    </dialog>
  </div>;
}
