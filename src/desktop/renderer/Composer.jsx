import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Icon } from './Icons.jsx';
import { BRAND } from './brand.js';
import { BUSY_COMMAND_MESSAGE, busyInputAction } from './composer-input.js';

const api = window.edith;

function AttachmentChips({ attachments, onRemove }) {
  if (!attachments.length) return null;
  return <div className="attachment-chips" aria-label="Attachments">
    {attachments.map(item => <span className="attachment-chip" key={item.id}>
      <Icon name="clip" size={13} /><span className="attachment-name">{item.name}</span>
      <button type="button" className="icon-button" onClick={() => onRemove(item.id)} aria-label={`Remove ${item.name}`}>×</button>
    </span>)}
  </div>;
}

// draft: { text, nonce } replaces the text whenever nonce changes.
// attachRequest: opens the file picker whenever it changes.
export function Composer({ busy, prompt, commands, onSubmit, onUpdate, onStop, onError, draft, attachRequest }) {
  const [text, setText] = useState('');
  const [selected, setSelected] = useState(0);
  const [attachments, setAttachments] = useState([]);
  const [dragging, setDragging] = useState(false);
  const input = useRef(null);
  const addAttachments = promise => promise.then(added => setAttachments(previous => [...previous, ...added])).catch(onError);
  const removeAttachment = id => { setAttachments(previous => previous.filter(item => item.id !== id)); api.removeAttachment(id).catch(() => {}); };
  useEffect(() => {
    if (!draft) return;
    setText(draft.text);
    requestAnimationFrame(() => {
      input.current?.focus();
      input.current?.setSelectionRange(draft.text.length, draft.text.length);
    });
  }, [draft]);
  useEffect(() => { if (attachRequest) addAttachments(api.attachDialog()); }, [attachRequest]);
  useEffect(() => {
    const field = input.current;
    if (!field) return;
    field.style.height = 'auto';
    field.style.height = `${Math.min(field.scrollHeight, 180)}px`;
  }, [text]);

  // While a task runs only /stop applies, so only it is suggested.
  const suggestions = useMemo(() => text.startsWith('/') && !text.includes(' ')
    ? commands.filter(item => item.command.startsWith(text) && (!busy || item.command === '/stop')).slice(0, 8) : [], [busy, commands, text]);
  const choose = index => { setText(`${suggestions[index].command} `); setSelected(0); input.current?.focus(); };
  const pasteFiles = event => {
    const files = Array.from(event.clipboardData?.files ?? []);
    if (!files.length) return;
    event.preventDefault();
    for (const file of files) {
      addAttachments(file.arrayBuffer().then(buffer => api.attachData(file.name || 'pasted-image.png', new Uint8Array(buffer))).then(item => [item]));
    }
  };
  const send = event => {
    event.preventDefault();
    const value = text.trim();
    if ((!value && !attachments.length) || prompt || (busy && (!value || attachments.length))) return;
    if (busy) {
      const action = busyInputAction(value, commands);
      if (action === 'stop') { setText(''); setSelected(0); onStop(); return; }
      if (action === 'refuse') { onError(new Error(BUSY_COMMAND_MESSAGE)); return; }
    }
    const sent = attachments;
    setText(''); setSelected(0); if (!busy) setAttachments([]);
    const request = busy ? onUpdate(value) : onSubmit(value, sent.map(item => item.id));
    request.catch(error => { onError(error); setText(value); if (!busy) setAttachments(sent); });
  };
  const keyDown = event => {
    if (event.nativeEvent.isComposing) return;
    if (suggestions.length && ['ArrowDown', 'ArrowUp', 'Tab'].includes(event.key)) {
      event.preventDefault();
      if (event.key === 'Tab') choose(selected);
      else setSelected((selected + (event.key === 'ArrowDown' ? 1 : -1) + suggestions.length) % suggestions.length);
    } else if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      if (suggestions.length) choose(selected);
      else event.currentTarget.form?.requestSubmit();
    }
  };

  return <form id="composer" className={dragging ? 'dragging' : ''} onSubmit={send}
    onDragOver={event => { event.preventDefault(); setDragging(true); }} onDragLeave={() => setDragging(false)}
    onDrop={event => { event.preventDefault(); setDragging(false); if (event.dataTransfer.files.length) addAttachments(api.attachFiles(event.dataTransfer.files)); }}>
    {suggestions.length > 0 && <div id="suggestions" role="listbox" aria-label="Commands">
      {suggestions.map((item, index) => <button type="button" role="option" aria-selected={index === selected} key={item.command} onClick={() => choose(index)}>
        <strong>{item.command}</strong><span>{item.description}</span>
      </button>)}
    </div>}
    <AttachmentChips attachments={attachments} onRemove={removeAttachment} />
    <textarea id="input" ref={input} rows={1} maxLength={100000} value={text}
      onChange={event => { setText(event.target.value); setSelected(0); }} onKeyDown={keyDown} onPaste={pasteFiles}
      aria-label={busy ? 'Update running task' : `Message ${BRAND}`} aria-controls="suggestions" aria-autocomplete="list" placeholder={busy ? 'Correct the running task (no attachments)' : `Ask ${BRAND} anything. Type / for commands.`}
      disabled={Boolean(prompt)} />
    <button id="attach" type="button" className="icon-button attach-button" onClick={() => addAttachments(api.attachDialog())}
      aria-label="Attach files" title="Attach files, or drop them here" disabled={Boolean(prompt) || busy}><Icon name="clip" /></button>
    <button id="send" className="send-button" type="submit" aria-label="Send message" hidden={busy} disabled={!text.trim() && !attachments.length}><Icon name="arrow" /></button>
    <button id="update-task" className="send-button" type="submit" aria-label="Update running task" hidden={!busy} disabled={!text.trim() || attachments.length > 0}>Update task</button>
    <button id="stop" className="stop-button" type="button" onClick={onStop} hidden={!busy}><Icon name="stop" size={15} /> Stop</button>
  </form>;
}
