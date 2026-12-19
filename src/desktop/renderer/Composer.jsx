import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Icon, CloseButton, IconButton } from './Icons.jsx';
import { BRAND } from './brand.js';
import { BotAvatar } from './BotAvatar.jsx';
import { MAX_INVITES, ORION_BOT, botRosterHandles, botMentions, insertMention, matchingBots, removeMention } from '../../bot-mentions.js';
import { DictationButton } from './Dictation.jsx';
import { useMenu, onMenuKeys, MenuItem } from './ui.jsx';
import { mayTakeFocus } from './focus-policy.js';
import { finishDictation, insertDictation } from './dictation-recorder.js';
import { ANSWER_PLACEHOLDER, MODE_NAMES } from '../../approval-wording.js';
import { acceptsAttachments } from '../../message-input.js';
import { BUSY_ATTACH_MESSAGE, BUSY_COMMAND_MESSAGE, EMPTY_SIDE_QUESTION_MESSAGE, STAGED_ATTACHMENTS_NOTE, activeSuggestion, busyInputAction, canSend, commandSuggestions, mergeAttachments, pasteAction, recallStep, sendsAsTyped, sideQuestion } from './composer-input.js';

const api = window.orion;

// note: said under the chips while they cannot be sent (a task is running).
function AttachmentChips({ attachments, note, onRemove }) {
  if (!attachments.length) return null;
  return <>
    <ul className="attachment-chips" aria-label="Attachments">
      {attachments.map(item => <li className="attachment-chip inline-row" key={item.id}>
        <Icon name="clip" size={13} /><span className="attachment-name truncate">{item.name}</span>
        <CloseButton label={`Remove ${item.name}`} onClick={() => onRemove(item.id)} />
      </li>)}
    </ul>
    {note && <p className="attachment-note caption">{note}</p>}
  </>;
}

// A selected bot is part of this draft. Removing the chip also removes
// each occurrence of its handle, so it stays removed after switching bots.
function Invitations({ invited, attachments, recipient, onRemove }) {
  if (!invited.length) return null;
  return <div className="invitation-bar">
    <ul className="invited-bots" aria-label="Invited bots">
      {invited.map(bot => <li key={bot.id} className="inline-row">
        <BotAvatar id={bot.id} size={19} />
        <span className="truncate" title={`@${bot.handle}`}>{bot.name}</span>
        <CloseButton label={`Remove @${bot.handle}`} onClick={() => onRemove(bot)} />
      </li>)}
    </ul>
    <p className="caption" id="invite-scope" role="status">{invited.length > MAX_INVITES
      ? `Choose up to ${MAX_INVITES} other bots per message.`
      : attachments ? `Only ${recipient} gets your files. Invited bots see this message and board posts.`
        : 'Invited bots see this message and board posts.'}</p>
  </div>;
}

function Suggestions({ items, highlighted, choose }) {
  if (!items.length) return null;
  const bots = Boolean(items[0].handle);
  return <div id="suggestions" role="listbox" aria-label={bots ? 'Invite a bot' : 'Commands'} className={bots ? 'bot-options' : undefined}>
    {items.map((item, index) => <button type="button" role="option" id={`suggestion-${index}`} tabIndex={-1} aria-selected={index === highlighted}
      key={item.id ?? item.command} onMouseDown={event => event.preventDefault()} onClick={() => choose(index)}>
      {bots ? <>
        <BotAvatar id={item.id} size={28} />
        <strong className="truncate">{item.name}</strong>
        <span className="truncate">{item.name !== item.handle ? '@' + item.handle : item.about}</span>
      </> : <>
        <strong>{item.command}</strong>{item.usage && <code className="suggestion-usage">{item.usage}</code>}<span>{item.description}</span>
      </>}
    </button>)}
  </div>;
}

// The message box of one chat. It is keyed by chat, so its text and staged
// attachments start from `saved` and report every change back through
// onDraft; switching chats keeps each chat's draft.
// Draft requests fill an empty box (returned follow-ups), append to the
// existing draft (teaching and panel suggestions), or insert a starter.
// attachRequest: opens the file picker whenever it changes.
// While a task runs, plain text is a follow-up for it (onUpdate); "/btw
// question" asks a side question at any time (onSide), answered in the side
// panel: sideOpen says it is showing, and Escape closes it (onCloseSide).
// How the chat approves changes; switchable while a task runs. One name
// for each, here and in Settings, with what it does (board M4); the names
// live in src/approval-wording.js.
export const MODES = Object.entries(MODE_NAMES).map(([id, { label, description }]) => ({ id, label, description }));

// The mode chip: the chat's mode by name, and a menu that says what each does.
function ModeChip({ mode, onMode }) {
  const { open, setOpen, root, trigger, act } = useMenu();
  if (!mode) return null;
  const current = MODES.find(item => item.id === mode) ?? MODES[0];
  return <div className="tool-menu-root" ref={root}>
    <button ref={trigger} id="mode-chip" type="button" className={`mode-chip mode-${current.id}`} aria-haspopup="menu" aria-expanded={open}
      aria-label={`How much Orion asks: ${current.label}`} onClick={() => setOpen(value => !value)}>
      <Icon name="shield" size={16} />{current.label}<Icon name="chevron" size={14} /></button>
    {open && <div className="tool-menu mode-menu" role="menu" aria-label="How often the bot asks before acting" onKeyDown={onMenuKeys}>
      <p className="tool-menu-head caption">This session</p>
      {MODES.map(item => <MenuItem key={item.id} role="menuitemradio" aria-checked={item.id === current.id} autoFocus={item.id === current.id}
        className={`header-menu-item mode-option mode-${item.id}`} onClick={act(() => { if (item.id !== current.id) onMode(item.id); })}>
        <span>{item.label}<small>{item.description}</small></span>{item.id === current.id && <Icon name="check" size={16} />}
      </MenuItem>)}
    </div>}
  </div>;
}

// The last part of a folder path ("C:" for a drive root).
function folderName(path) {
  const parts = String(path ?? '').split(/[\\/]+/).filter(Boolean);
  return parts.at(-1) ?? String(path ?? '');
}

// The paperclip's menu: attach files, or choose the folder Orion works in
// (without one it works in its default workspace), or open that folder.
// The main process shows the dialogs; this only asks for them.
// folder: { directory, ready, onPick, onClear, onOpen }. locked: a task runs
// or a question waits, when neither files nor the folder can change.
function AttachMenu({ folder, locked, onAttach }) {
  const { open, setOpen, root, trigger, act } = useMenu();
  const lockedNote = locked ? 'Finish or stop the current task first' : '';
  return <div className="tool-menu-root" ref={root}>
    <IconButton ref={trigger} id="attach" icon="clip" size={18} label="Attach files or work in a folder" title="Attach files, or choose a folder to work in"
      aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(value => !value)} />
    {open && <div className="tool-menu attach-menu" role="menu" aria-label="Attach" onKeyDown={onMenuKeys}>
      <MenuItem id="attach-files" autoFocus disabled={locked} onClick={act(onAttach)}>
        <Icon name="clip" size={16} /><span>Attach files…<small>{lockedNote || 'Or drop or paste them on the message box'}</small></span></MenuItem>
      {folder?.ready && <MenuItem id="folder-pick" disabled={locked} onClick={act(folder.onPick)}>
        <Icon name="folder" size={16} /><span>{folder.directory ? 'Work in a different folder…' : 'Work in a folder…'}<small>{lockedNote || 'Orion reads and saves files there'}</small></span></MenuItem>}
      {folder?.ready && folder.onOpen && <MenuItem id="folder-open" autoFocus={locked} onClick={act(folder.onOpen)}>
        <Icon name="external" size={16} /><span>{folder.directory ? `Open ${folderName(folder.directory)}` : "Open Orion's workspace"}</span></MenuItem>}
    </div>}
  </div>;
}

// The folder the chat works in, as a chip beside the mode; × goes back to
// the default workspace.
function FolderChip({ folder, locked }) {
  if (!folder?.ready || !folder.directory || folder.isDefault) return null;
  return <span className="folder-chip" title={`Orion works in ${folder.directory}`}>
    <Icon name="folder" size={14} /><span className="folder-name">{folderName(folder.directory)}</span>
    <CloseButton id="folder-clear" label={`Stop working in ${folder.directory}`}
      title={locked ? 'Finish or stop the current task to change the folder' : 'Stop working in this folder (back to the default workspace)'}
      onClick={folder.onClear} disabled={locked} />
  </span>;
}

// recipient: who the message goes to (a bot's name in the chat with that bot).
// Sending a message resumes work marked Done.
// folder: the chat's folder and its actions (AttachMenu, FolderChip).
// model: the model picker, or null when there is nothing to choose.
// sentHistory(): this chat's own sent messages, oldest first, for Up-arrow
// recall; read when an arrow is pressed, not on every streamed frame.
// onUnsent(text, attachments): a send that failed after this box went away
// (another chat was shown) hands its message back that way.
export function Composer({ chatId, busy, waiting, answering = false, commands, sentHistory = () => [], saved, onDraft, onUnsent, onSubmit, onUpdate, onSide, sideOpen = false, onCloseSide, onStop, onError, draft, attachRequest, inputRef, mode, onMode, recipient = BRAND, bots, botId,
  done = false, folder = null, model = null }) {
  const [text, setText] = useState(saved?.text ?? '');
  // Live words are a preview. Only a finished recording changes the draft
  // kept across chat switches and navigation.
  const [preview, setPreview] = useState(null);
  const dictationBase = useRef(null);
  const dictating = preview !== null;
  const displayedText = preview ?? text;
  const [attachments, setAttachments] = useState(saved?.attachments ?? []);
  const [selected, setSelected] = useState(0);
  const [dragging, setDragging] = useState(false);
  // Which sent message Up/Down shows in the box (null: the box's own text).
  const recalled = useRef(null);
  const lastStarter = useRef(saved?.starter ?? null);
  const input = inputRef;
  // Whether this box is still on screen, for a send that fails later.
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const marker = useRef(null);
  // The @ button previews an insertion. Leaving by shortcut may unmount
  // this field without a blur, so save the draft before that insertion.
  useLayoutEffect(() => {
    const invite = marker.current?.text === text ? marker.current : null;
    const value = invite?.before ?? text;
    if (lastStarter.current?.value !== value) lastStarter.current = null;
    onDraft({ text: value, attachments, starter: lastStarter.current, selection: invite?.selection, scrollTop: invite?.scrollTop });
  }, [text, attachments]);
  const addAttachments = promise => promise.then(added => {
    if (!added.length) return;
    if (!mounted.current) { onUnsent?.('', added); return; }
    setAttachments(previous => mergeAttachments(previous, added));
  }).catch(onError);
  const removeAttachment = id => { setAttachments(previous => previous.filter(item => item.id !== id)); api.chats.removeAttachment(chatId, id).catch(() => {}); };
  const restoreIfEmpty = value => {
    const base = dictationBase.current;
    if (base && !base.text.trim() && value.trim()) base.fallback ??= value;
    setText(current => (current.trim() ? current : value));
  };
  useLayoutEffect(() => {
    if (!draft) return;
    if (draft.attachments?.length) setAttachments(current => mergeAttachments(current, draft.attachments));
    if (draft.ifEmpty) { restoreIfEmpty(draft.text); return; }
    // Stop the preview first. Only use the last committed words.
    const recording = dictationBase.current;
    dictationBase.current = null;
    recording?.discard();
    // Cycling through starters changes only the suggestion. Keep anything
    // the user wrote, including invitations and completed dictation.
    const prior = lastStarter.current;
    const base = draft.starter && prior?.value === text ? prior.base : text;
    const next = (draft.append || draft.starter) && base.trim() ? `${base}\n\n${draft.text}` : draft.text;
    lastStarter.current = draft.starter ? { base, value: next } : null;
    setText(next);
    // Focus while applying the starter. A later frame can steal focus
    // from a menu or another bot the user has just opened.
    const field = input.current;
    if (field && mayTakeFocus(document.activeElement, { ownField: field })) {
      field.focus();
      field.setSelectionRange(next.length, next.length);
    }
  }, [draft]);
  // Only a request made while this composer is shown opens the picker, not
  // one left over from an earlier showing of the chat.
  const shownAttachRequest = useRef(attachRequest);
  useEffect(() => {
    if (!attachRequest || attachRequest === shownAttachRequest.current) return;
    shownAttachRequest.current = attachRequest;
    addAttachments(api.chats.attachDialog(chatId));
  }, [attachRequest]);
  // The desktop sizes the draft as lines wrap, including on resize. Keep
  // the demo usable in browsers without field-sizing.
  useEffect(() => {
    const field = input.current;
    if (!field || CSS.supports('field-sizing: content')) return;
    field.style.height = 'auto';
    field.style.height = `${Math.min(field.scrollHeight, 200)}px`;
  }, [displayedText]);

  useLayoutEffect(() => {
    const field = input.current;
    if (field && saved?.selection && !draft) {
      field.setSelectionRange(...saved.selection);
      field.scrollTop = saved.scrollTop;
    }
  }, []);

  const [cursor, setCursor] = useState(-1);
  const pendingCaret = useRef(null);
  const dismissBots = () => {
    if (marker.current?.text === text) {
      pendingCaret.current = marker.current.selection;
      setText(marker.current.before);
    }
    marker.current = null;
    setCursor(-1);
  };
  const peers = useMemo(() => botRosterHandles(bots).filter(member => member.id !== (botId ?? ORION_BOT.id))
    .map(member => ({ ...member, about: member.id === ORION_BOT.id ? 'Main bot' : bots?.find(bot => bot.id === member.id)?.mission?.slice(0, 100) })), [bots, botId]);
  const canInvite = peers.length > 0 && !busy && !waiting && !dictating && !text.trimStart().startsWith('/');
  const mentions = useMemo(() => botMentions(text, canInvite ? peers : [], cursor), [text, peers, canInvite, cursor]);
  const { invited, active } = mentions;
  const tooMany = invited.length > MAX_INVITES;
  const suggestions = useMemo(() => dictating ? [] : active ? matchingBots(peers, mentions) : commandSuggestions(text, commands, busy),
    [busy, commands, text, dictating, active, peers, mentions]);
  // Set the caret only after React has written the replacement. Never
  // steal focus when a later render restores a different draft.
  useLayoutEffect(() => {
    if (pendingCaret.current === null) return;
    input.current?.setSelectionRange(...pendingCaret.current);
    pendingCaret.current = null;
  }, [text, cursor]);
  const insertBot = bot => {
    const field = input.current;
    const at = field.selectionStart;
    const replacement = insertMention(text, active ?? { start: at, end: at }, bot?.handle);
    if (replacement.text.length > field.maxLength) { onError(new Error('Shorten your message to invite this bot.')); return; }
    field.focus();
    marker.current = bot ? null : { before: text, text: replacement.text, scrollTop: field.scrollTop, selection: [at, field.selectionEnd, field.selectionDirection] };
    pendingCaret.current = [replacement.caret, replacement.caret];
    setText(replacement.text);
    setCursor(bot ? -1 : replacement.caret);
    setSelected(0);
    recalled.current = null;
  };
  const removeBot = bot => {
    const field = input.current;
    const edit = removeMention(text, bot, field.selectionStart, field.selectionEnd);
    pendingCaret.current = [edit.start, edit.end, field.selectionDirection];
    marker.current = null;
    recalled.current = null;
    setText(edit.text);
    setCursor(-1);
    field.focus();
  };
  const trackCursor = field => {
    setCursor(field.selectionStart === field.selectionEnd ? field.selectionStart : -1);
    setSelected(0);
  };
  // The list can shrink under the highlight (a task starts, the commands change).
  const highlighted = activeSuggestion(selected, suggestions.length);
  // The highlighted command stays in view while the arrows move through a long list.
  useEffect(() => { document.getElementById(`suggestion-${highlighted}`)?.scrollIntoView?.({ block: 'nearest' }); }, [highlighted, suggestions.length]);
  const choose = index => {
    const item = suggestions[index];
    if (!item) return;
    if (item.handle) { insertBot(item); return; }
    setText(`${item.command} `); setSelected(0); input.current?.focus();
  };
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
  const dictation = {
    start(discard) {
      const field = input.current;
      const value = field?.value ?? text;
      dictationBase.current = { text: value, start: field?.selectionStart ?? value.length, end: field?.selectionEnd ?? value.length, discard };
      setPreview(value);
    },
    show(words) {
      const base = dictationBase.current;
      if (!base) return;
      setPreview(insertDictation(base.text, base.start, base.end, words).text);
      const field = input.current;
      if (field && base.end >= base.text.length) requestAnimationFrame(() => { field.scrollTop = field.scrollHeight; });
    },
    // words: the final text, or null when the recording was thrown away.
    end(words) {
      const base = dictationBase.current;
      dictationBase.current = null;
      setPreview(null);
      const result = finishDictation(base, text, words);
      if (!result) return;
      if (words?.trim()) setText(result.text);
      const field = input.current;
      requestAnimationFrame(() => {
        if (!field || field !== input.current || dictationBase.current || !mayTakeFocus(document.activeElement, { ownField: field })) return;
        field.focus();
        field.setSelectionRange(result.start, result.end);
      });
    },
  };
  // A side question leaves the task and any staged attachments as they are.
  const askAside = (value, question) => {
    if (!question) { onError(new Error(EMPTY_SIDE_QUESTION_MESSAGE)); return; }
    setText(''); setSelected(0);
    onSide(question).catch(error => { onError(error); restoreIfEmpty(value); });
  };
  const send = event => {
    event.preventDefault();
    if (dictating || tooMany) return;
    const value = text.trim();
    const question = sideQuestion(value);
    if (question !== null && !waiting) { askAside(value, question); return; }
    if (!canSend({ text: value, attachments: attachments.length, busy, waiting })) return;
    if (busy) {
      const action = busyInputAction(value, commands);
      if (action === 'stop') { setText(''); setSelected(0); onStop(); return; }
      if (action === 'refuse') { onError(new Error(BUSY_COMMAND_MESSAGE)); return; }
    }
    const attached = !busy && acceptsAttachments(value) ? attachments : [];
    setText(''); setSelected(0); recalled.current = null; if (attached.length) setAttachments([]);
    marker.current = null;
    setCursor(-1);
    const request = busy ? onUpdate(value) : onSubmit(value, attached.map(item => item.id), invited.length ? invited.map(member => member.id) : undefined);
    request.catch(error => {
      onError(error);
      // What was typed since stays; an empty box gets the message back.
      if (!mounted.current) { onUnsent?.(value, attached); return; }
      restoreIfEmpty(value);
      if (attached.length) setAttachments(current => mergeAttachments(attached, current));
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
    if (event.nativeEvent.isComposing || dictating) return;
    if ((event.key === 'ArrowUp' || event.key === 'ArrowDown') && recall(event)) return;
    if (suggestions.length && !event.shiftKey && ['ArrowDown', 'ArrowUp', 'Tab'].includes(event.key)) {
      event.preventDefault();
      if (event.key === 'Tab') choose(highlighted);
      else setSelected((highlighted + (event.key === 'ArrowDown' ? 1 : -1) + suggestions.length) % suggestions.length);
    } else if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      if (suggestions.length && !sendsAsTyped(text, suggestions[highlighted])) choose(highlighted);
      else event.currentTarget.form?.requestSubmit();
    } else if (event.key === 'Escape' && suggestions.length) {
      event.preventDefault(); event.stopPropagation();
      if (active) dismissBots();
      else setText('');
    } else if (event.key === 'Escape' && sideOpen) {
      event.preventDefault(); onCloseSide?.();
    }
  };
  const aside = sideQuestion(text) !== null;
  const placeholder = dictating ? 'Listening… your words appear here as you speak' : answering ? ANSWER_PLACEHOLDER : waiting ? `${recipient} is finishing this task in the background…` : busy ? 'Send a follow-up, or /btw to ask a side question'
    : done ? `Message ${recipient} to continue…` : `Message ${recipient}…`;
  const inputLabel = aside ? 'Ask a side question' : busy ? 'Follow up on the running task' : `Message ${recipient}`;

  return <form id="composer" className={`composer${dragging ? ' dragging' : ''}${busy ? ' composer-busy' : ''}`} onSubmit={send} aria-label="Message composer"
    onDragOver={event => { event.preventDefault(); setDragging(true); }} onDragLeave={() => setDragging(false)}
    onDrop={event => {
      event.preventDefault(); setDragging(false);
      if (!event.dataTransfer.files.length) return;
      if (busy) onError(new Error(BUSY_ATTACH_MESSAGE));
      else addAttachments(api.chats.attachFiles(chatId, Array.from(event.dataTransfer.files)));
    }}>
    <Suggestions items={suggestions} highlighted={highlighted} choose={choose} />
    <Invitations invited={invited} attachments={attachments.length} recipient={recipient} onRemove={removeBot} />
    <AttachmentChips attachments={attachments} note={busy ? STAGED_ATTACHMENTS_NOTE : ''} onRemove={removeAttachment} />
    <textarea id="input" ref={input} rows={1} maxLength={100000} value={displayedText}
        onChange={event => { marker.current = null; setText(event.target.value); trackCursor(event.target); recalled.current = null; }} onKeyDown={keyDown} onPaste={pasteFiles}
        onClick={event => trackCursor(event.target)} onBlur={dismissBots} aria-describedby={invited.length ? 'invite-scope' : undefined}
        onKeyUp={event => { if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) trackCursor(event.target); }}
        aria-label={inputLabel} aria-controls={suggestions.length ? 'suggestions' : undefined} aria-autocomplete="list"
        aria-activedescendant={suggestions.length ? `suggestion-${highlighted}` : undefined} placeholder={placeholder} disabled={waiting} readOnly={dictating} />
    <div className="composer-tools">
      <AttachMenu folder={folder} locked={waiting || busy} onAttach={() => addAttachments(api.chats.attachDialog(chatId))} />
      {canInvite && <IconButton id="invite-bot" label="Invite a bot" title="Invite a bot to this message (type @)" aria-haspopup="listbox"
        aria-expanded={Boolean(active && suggestions.length)} disabled={invited.length >= Math.min(MAX_INVITES, peers.length)}
        onMouseDown={event => event.preventDefault()} onClick={() => active ? dismissBots() : insertBot()}>@</IconButton>}
      <ModeChip mode={mode} onMode={onMode} />
      <FolderChip folder={folder} locked={waiting || busy} />
      <div className="composer-actions hstack">
        {model}
        <DictationButton disabled={waiting} field={input} onStart={dictation.start} onText={dictation.show} onEnd={dictation.end} onError={onError} />
        <button id="send" className="send-button" type="submit" aria-label="Send message" hidden={busy || answering} disabled={dictating || tooMany || (!text.trim() && !attachments.length)}><Icon name="arrow" /></button>
        <button id="update-task" className="send-button update-button" type="submit" hidden={!busy || answering} disabled={dictating || !text.trim()}
          aria-label={aside ? 'Ask the side question' : 'Send follow-up'}
          title={aside ? `${recipient} answers separately while the task keeps running` : `${recipient} reads your follow-up before its next step`}>{aside ? 'Ask' : 'Follow up'}</button>
      </div>
    </div>
  </form>;
}
