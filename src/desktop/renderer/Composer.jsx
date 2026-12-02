import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Icon } from './Icons.jsx';
import { BRAND } from './brand.js';
import { DictationButton } from './Dictation.jsx';
import { insertDictation } from './dictation-recorder.js';
import { BUSY_ATTACH_MESSAGE, BUSY_COMMAND_MESSAGE, EMPTY_SIDE_QUESTION_MESSAGE, STAGED_ATTACHMENTS_NOTE, busyInputAction, canSend, commandSuggestions, pasteAction, recallStep, sendsAsTyped, sideQuestion } from './composer-input.js';

const api = window.edith;

// note: said under the chips while they cannot be sent (a task is running).
function AttachmentChips({ attachments, note, onRemove }) {
  if (!attachments.length) return null;
  return <>
    <ul className="attachment-chips" aria-label="Attachments">
      {attachments.map(item => <li className="attachment-chip" key={item.id}>
        <Icon name="clip" size={13} /><span className="attachment-name">{item.name}</span>
        <button type="button" className="icon-button" onClick={() => onRemove(item.id)} aria-label={`Remove ${item.name}`}>×</button>
      </li>)}
    </ul>
    {note && <p className="attachment-note">{note}</p>}
  </>;
}

// The message box of one chat. It is keyed by chat, so its text and staged
// attachments start from `saved` and report every change back through
// onDraft; switching chats keeps each chat's draft.
// draft: { text, nonce, ifEmpty? } replaces the text whenever nonce changes
// (with ifEmpty, only when nothing is typed: a follow-up handed back).
// attachRequest: opens the file picker whenever it changes.
// While a task runs, plain text is a follow-up for it (onUpdate); "/btw
// question" asks a side question at any time (onSide), answered in the side
// panel: sideOpen says it is showing, and Escape closes it (onCloseSide).
// How the chat approves changes; switchable while a task runs.
const MODES = [
  { id: 'ask', label: 'Ask', title: 'Every change waits for your approval' },
  { id: 'auto', label: 'Auto', title: 'Changes run without asking (risky commands and Administrator actions still ask)' },
  { id: 'plan', label: 'Plan', title: 'Read-only: Wingman presents a plan first; approving it switches to Auto and runs it' },
];
function ModeSwitch({ mode, onMode }) {
  if (!mode) return null;
  return <div className="mode-switch" role="radiogroup" aria-label="Approval mode">
    {MODES.map(item => <button key={item.id} type="button" role="radio" aria-checked={mode === item.id} title={item.title}
      className={'mode-option mode-' + item.id + (mode === item.id ? ' selected' : '')} onClick={() => mode !== item.id && onMode(item.id)}>{item.label}</button>)}
  </div>;
}

// Foreground control for the whole app: lets the computer tool bring apps
// to the front and take focus. Only the user can switch it.
function ForegroundSwitch({ foreground, onForeground }) {
  if (typeof foreground !== 'boolean') return null;
  return <button type="button" role="switch" aria-checked={foreground} className={'mode-switch foreground-switch' + (foreground ? ' on' : '')}
    title={foreground ? 'Wingman may bring apps to the front and take focus (all chats). Click to turn off.'
      : 'Wingman works in the background. Click to let it bring apps to the front (all chats).'}
    onClick={() => onForeground(!foreground)}>
    <span className="mode-option selected">{foreground ? 'Foreground on' : 'Foreground off'}</span>
  </button>;
}

// The last part of a folder path ("C:" for a drive root).
function folderName(path) {
  const parts = String(path ?? '').split(/[\\/]+/).filter(Boolean);
  return parts.at(-1) ?? String(path ?? '');
}

// The folder this chat works in, shown just above the message box. Without
// one Wingman works in its default workspace. The main process shows the
// folder dialog; this only asks for it.
// ready: the chat has started (its meta arrived). disabled: a task is
// running or a question is waiting, when the folder cannot change.
// onOpen: shows the folder (or the default workspace) in the file manager.
export function FolderBar({ directory, ready, disabled, onPick, onClear, onOpen }) {
  if (!ready) return null;
  const locked = disabled ? ' Finish or stop the current task to change it.' : '';
  if (!directory) {
    return <div className="folder-bar">
      <button id="folder-pick" type="button" className="folder-button" onClick={onPick} disabled={disabled}
        title={`Choose a folder for Wingman to work in. Without one it works in its default workspace.${locked}`}>
        <Icon name="folder" size={14} /><span>Work in a folder…</span>
      </button>
      {onOpen && <button id="folder-open" type="button" className="text-button small-button folder-open" onClick={onOpen}
        title="Open the default workspace, where Wingman saves files when no folder is chosen">Open workspace</button>}
    </div>;
  }
  return <div className="folder-bar chosen">
    <button id="folder-pick" type="button" className="folder-button" onClick={onPick} disabled={disabled}
      aria-label={`Working in ${directory}. Choose a different folder`} title={`Wingman works in ${directory}. Click to choose a different folder.${locked}`}>
      <Icon name="folder" size={14} /><span className="folder-name">{folderName(directory)}</span><span className="folder-path">{directory}</span>
    </button>
    <button id="folder-clear" type="button" className="icon-button folder-clear" onClick={onClear} disabled={disabled}
      aria-label="Stop working in this folder" title="Stop working in this folder (back to the default workspace)">×</button>
    {onOpen && <button id="folder-open" type="button" className="text-button small-button folder-open" onClick={onOpen}
      title={`Open ${directory} in the file manager`}>Open folder</button>}
  </div>;
}

// recipient: who the message goes to (a bot's name in the chat with that bot).
// sentHistory(): this chat's own sent messages, oldest first, for Up-arrow
// recall; read when an arrow is pressed, not on every streamed frame.
// onUnsent(text, attachments): a send that failed after this box went away
// (another chat was shown) hands its message back that way.
export function Composer({ chatId, busy, waiting, commands, sentHistory = () => [], saved, onDraft, onUnsent, onSubmit, onUpdate, onSide, sideOpen = false, onCloseSide, onStop, onError, draft, attachRequest, inputRef, mode, onMode, foreground, onForeground, recipient = BRAND }) {
  const [text, setText] = useState(saved?.text ?? '');
  const [attachments, setAttachments] = useState(saved?.attachments ?? []);
  const [selected, setSelected] = useState(0);
  const [dragging, setDragging] = useState(false);
  // Which sent message Up/Down shows in the box (null: the box's own text).
  const recalled = useRef(null);
  const input = inputRef;
  // Whether this box is still on screen, for a send that fails later.
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => { onDraft({ text, attachments }); }, [text, attachments]);
  const addAttachments = promise => promise.then(added => setAttachments(previous => [...previous, ...added])).catch(onError);
  const removeAttachment = id => { setAttachments(previous => previous.filter(item => item.id !== id)); api.chats.removeAttachment(chatId, id).catch(() => {}); };
  useEffect(() => {
    if (!draft) return;
    setText(current => (draft.ifEmpty && current.trim() ? current : draft.text));
    if (draft.ifEmpty) return;
    requestAnimationFrame(() => {
      input.current?.focus();
      input.current?.setSelectionRange(draft.text.length, draft.text.length);
    });
  }, [draft]);
  // Only a request made while this composer is shown opens the picker, not
  // one left over from an earlier showing of the chat.
  const shownAttachRequest = useRef(attachRequest);
  useEffect(() => {
    if (!attachRequest || attachRequest === shownAttachRequest.current) return;
    shownAttachRequest.current = attachRequest;
    addAttachments(api.chats.attachDialog(chatId));
  }, [attachRequest]);
  useEffect(() => {
    const field = input.current;
    if (!field) return;
    field.style.height = 'auto';
    field.style.height = `${Math.min(field.scrollHeight, 200)}px`;
  }, [text]);

  // While a task runs only /stop and /btw apply, so only they are suggested.
  const suggestions = useMemo(() => commandSuggestions(text, commands, busy), [busy, commands, text]);
  // The highlighted command stays in view while the arrows move through a long list.
  useEffect(() => { document.getElementById(`suggestion-${selected}`)?.scrollIntoView?.({ block: 'nearest' }); }, [selected, suggestions.length]);
  const choose = index => { setText(`${suggestions[index].command} `); setSelected(0); input.current?.focus(); };
  const pasteFiles = event => {
    const files = Array.from(event.clipboardData?.files ?? []);
    const action = pasteAction({ hasFiles: files.length > 0, text: event.clipboardData?.getData('text/plain'), busy });
    if (action === 'text') return;
    event.preventDefault();
    if (action === 'refuse') { onError(new Error(BUSY_ATTACH_MESSAGE)); return; }
    for (const file of files) {
      addAttachments(file.arrayBuffer().then(buffer => api.chats.attachData(chatId, file.name || 'pasted-image.png', new Uint8Array(buffer))).then(item => [item]));
    }
  };
  // Dictated words go where the cursor was when dictation started (or
  // replace the selection), and appear there while the user speaks. The
  // message box is read-only meanwhile, so nothing typed is overwritten.
  const dictationBase = useRef(null);
  const [dictating, setDictating] = useState(false);
  const dictation = {
    start() {
      const field = input.current;
      const value = field?.value ?? text;
      dictationBase.current = { text: value, start: field?.selectionStart ?? value.length, end: field?.selectionEnd ?? value.length };
      setDictating(true);
    },
    show(words) {
      const base = dictationBase.current;
      if (!base) return;
      setText(insertDictation(base.text, base.start, base.end, words).text);
      const field = input.current;
      if (field && base.end >= base.text.length) requestAnimationFrame(() => { field.scrollTop = field.scrollHeight; });
    },
    // words: the final text, or null when the recording was thrown away.
    end(words) {
      const base = dictationBase.current;
      dictationBase.current = null;
      setDictating(false);
      if (!base) return;
      const result = insertDictation(base.text, base.start, base.end, words ?? '');
      setText(result.text);
      const field = input.current;
      requestAnimationFrame(() => { if (!field) return; field.focus(); field.setSelectionRange(result.caret, result.caret); });
    },
  };
  // A side question leaves the task and any staged attachments as they are.
  const askAside = (value, question) => {
    if (!question) { onError(new Error(EMPTY_SIDE_QUESTION_MESSAGE)); return; }
    setText(''); setSelected(0);
    onSide(question).catch(error => { onError(error); setText(current => current || value); });
  };
  const send = event => {
    event.preventDefault();
    if (dictating) return;
    const value = text.trim();
    const question = sideQuestion(value);
    if (question !== null && !waiting) { askAside(value, question); return; }
    if (!canSend({ text: value, attachments: attachments.length, busy, waiting })) return;
    if (busy) {
      const action = busyInputAction(value, commands);
      if (action === 'stop') { setText(''); setSelected(0); onStop(); return; }
      if (action === 'refuse') { onError(new Error(BUSY_COMMAND_MESSAGE)); return; }
    }
    const sent = attachments;
    setText(''); setSelected(0); recalled.current = null; if (!busy) setAttachments([]);
    const request = busy ? onUpdate(value) : onSubmit(value, sent.map(item => item.id));
    request.catch(error => {
      onError(error);
      // What was typed since stays; an empty box gets the message back.
      const attached = busy ? [] : sent;
      if (!mounted.current) { onUnsent?.(value, attached); return; }
      setText(current => (current.trim() ? current : value));
      if (attached.length) setAttachments(current => (current.length ? current : attached));
    });
  };
  // Up in an empty box shows the previous message sent in this chat, Down the
  // next; not while the box holds other text (recallStep), where the arrows
  // move the caret. A recalled message of several lines steps like any other.
  const recall = event => {
    if (suggestions.length || dictating || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return false;
    const step = recallStep({ key: event.key, text, sent: sentHistory(), position: recalled.current });
    if (!step) return false;
    event.preventDefault();
    recalled.current = step.position;
    setText(step.text);
    const field = input.current;
    requestAnimationFrame(() => field?.setSelectionRange(step.text.length, step.text.length));
    return true;
  };
  const keyDown = event => {
    if (event.nativeEvent.isComposing) return;
    if ((event.key === 'ArrowUp' || event.key === 'ArrowDown') && recall(event)) return;
    if (suggestions.length && ['ArrowDown', 'ArrowUp', 'Tab'].includes(event.key)) {
      event.preventDefault();
      if (event.key === 'Tab') choose(selected);
      else setSelected((selected + (event.key === 'ArrowDown' ? 1 : -1) + suggestions.length) % suggestions.length);
    } else if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      if (suggestions.length && !sendsAsTyped(text, suggestions[selected])) choose(selected);
      else event.currentTarget.form?.requestSubmit();
    } else if (event.key === 'Escape' && suggestions.length) {
      event.preventDefault(); setText('');
    } else if (event.key === 'Escape' && sideOpen) {
      event.preventDefault(); onCloseSide?.();
    }
  };
  const aside = sideQuestion(text) !== null;
  const placeholder = dictating ? 'Listening… your words appear here as you speak' : waiting ? 'Answer the question above first' : busy ? 'Send a follow-up, or /btw to ask a side question' : `Message ${recipient}…  Type / for commands`;
  const inputLabel = aside ? 'Ask a side question' : busy ? 'Follow up on the running task' : `Message ${recipient}`;

  return <form id="composer" className={`composer${dragging ? ' dragging' : ''}${busy ? ' composer-busy' : ''}`} onSubmit={send} aria-label="Message composer"
    onDragOver={event => { event.preventDefault(); setDragging(true); }} onDragLeave={() => setDragging(false)}
    onDrop={event => {
      event.preventDefault(); setDragging(false);
      if (!event.dataTransfer.files.length) return;
      if (busy) onError(new Error(BUSY_ATTACH_MESSAGE));
      else addAttachments(api.chats.attachFiles(chatId, Array.from(event.dataTransfer.files)));
    }}>
    {suggestions.length > 0 && <div id="suggestions" role="listbox" aria-label="Commands">
      {suggestions.map((item, index) => <button type="button" role="option" id={`suggestion-${index}`} aria-selected={index === selected} key={item.command} onClick={() => choose(index)}>
        <strong>{item.command}</strong>{item.usage && <code className="suggestion-usage">{item.usage}</code>}<span>{item.description}</span>
      </button>)}
    </div>}
    <AttachmentChips attachments={attachments} note={busy ? STAGED_ATTACHMENTS_NOTE : ''} onRemove={removeAttachment} />
    <div className="composer-row">
      <button id="attach" type="button" className="icon-button attach-button" onClick={() => addAttachments(api.chats.attachDialog(chatId))}
        aria-label="Attach files" title="Attach files, or drop or paste them here" disabled={waiting || busy}><Icon name="clip" /></button>
      <textarea id="input" ref={input} rows={1} maxLength={100000} value={text}
        onChange={event => { setText(event.target.value); setSelected(0); recalled.current = null; }} onKeyDown={keyDown} onPaste={pasteFiles}
        aria-label={inputLabel} aria-controls={suggestions.length ? 'suggestions' : undefined} aria-autocomplete="list"
        aria-activedescendant={suggestions.length ? `suggestion-${selected}` : undefined} placeholder={placeholder} disabled={waiting} readOnly={dictating} />
      <DictationButton disabled={waiting} field={input} onStart={dictation.start} onText={dictation.show} onEnd={dictation.end} onError={onError} />
      <button id="send" className="send-button" type="submit" aria-label="Send message" hidden={busy} disabled={dictating || (!text.trim() && !attachments.length)}><Icon name="arrow" /></button>
      <button id="update-task" className="send-button update-button" type="submit" hidden={!busy} disabled={dictating || !text.trim()}
        aria-label={aside ? 'Ask the side question' : 'Send follow-up'}
        title={aside ? `${recipient} answers beside the conversation while the task keeps running` : `${recipient} reads your follow-up before its next step`}>{aside ? 'Ask' : 'Follow up'}</button>
    </div>
    <div className="composer-switches">
      <ModeSwitch mode={mode} onMode={onMode} />
      <ForegroundSwitch foreground={foreground} onForeground={onForeground} />
    </div>
  </form>;
}
