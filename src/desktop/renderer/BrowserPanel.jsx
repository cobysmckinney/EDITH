import React, { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, memo } from 'react';
import { Icon, CloseButton, IconButton } from './Icons.jsx';
import { Button, ConfirmButton, SearchField, useChange, useClock } from './ui.jsx';
import { useStage } from './use-stage.js';
import { tabLabel, addressOf, securityOf, downloadLabel, hostOf, certificateDetail, defaultCertificate, bookmarkDetail, filterBookmarks, canBookmark, BOOKMARK_FILTER_FROM,
  loadFailure, findStatus, neighborTab, groupedTabs, MIN_TAB_WIDTH, TAB_STRIP_BUTTONS_WIDTH, TAB_GROUP_LABELS_WIDTH, statusOf, LOAD_STAGE_WIDTH, bookmarkFolders, bookmarkChips, bookmarksIn,
  importSummary, downloadDetail, downloadPercent, didYouMean, failureKind, activityText, tabTooltip, waitedFor, siteLetter, canTakeOver, MAX_HAND_BACK_NOTE_CHARS,
  LIBRARY_SECTIONS, visitsOf, timelineOf, timelineText, byDay, dayLabel, clockTime, suggestionRows, SUGGESTION_GROUPS, addressAtRest, addressParts } from './browser-panel-view.js';
import { latestOnly } from './latest-only.js';
import { mayTakeFocus, usePromptFocus } from './focus-policy.js';
import { IS_MAC } from './app-shortcuts.js';
import { browserShortcut } from '../shortcuts.js';
import { PanelHead } from './PanelHead.jsx';
import { BotAvatar } from './BotAvatar.jsx';

const BrowserBot = createContext(null);

const api = window.orion;
const COMMAND = IS_MAC ? 'Cmd' : 'Ctrl';
// How long a press on Back or Forward is held before its history opens.
const HOLD_MS = 450;
// How long a finished download stays in the line under the page.
const FINISHED_DOWNLOAD_MS = 8_000;

// A request stays reachable even when its tab overflows into the library.
function tabRequest(tab) {
  if (tab?.certificate) return 'Choose a certificate';
  if (tab?.dialog) return 'Answer a page prompt';
  if (tab?.handoff?.waiting) return 'Help needed';
  if (tab?.takenOver?.waiting) return 'Ready to hand back';
  return '';
}

// One tab on the strip: its site's letter (or what it waits for, or that it
// loads), its name, and a dot while Orion works there.
function Tab({ tab, selected, onSelect, onError }) {
  const { botName } = useContext(BrowserBot);
  const label = tabLabel(tab);
  const letter = siteLetter(tab.url);
  // What the "!" means, also for a screen reader (#759).
  const alert = tabRequest(tab);
  // A middle click closes a tab, as in other browsers (and does not start autoscroll).
  return <div className={`browser-tab hstack${selected ? ' selected' : ''}${tab.unloaded ? ' unloaded' : ''}`} data-tab-id={tab.id}
    onMouseDown={event => { if (event.button === 1) event.preventDefault(); }}
    onAuxClick={event => { if (event.button === 1) { event.preventDefault(); api.browser.close(tab.id).catch(onError); } }}>
    {/* A tab is a button marked current, not an ARIA tab: a tab list may hold only tabs, and each tab has its close button (#759). */}
    <button type="button" aria-current={selected ? 'true' : undefined} className="browser-tab-open hstack" title={tabTooltip(tab, label, botName)}
      onClick={() => onSelect(tab.id)}>
      {alert ? <span className="browser-tab-alert" title={alert} aria-hidden="true">!</span>
        : tab.loading && !tab.unloaded ? <span className="spinner" aria-hidden="true" /> : letter ? <span className="browser-site-letter" aria-hidden="true">{letter}</span> : null}
      <span className="browser-tab-title truncate">{label}</span>
      {alert && <span className="sr-only">, {alert.charAt(0).toLowerCase() + alert.slice(1)}</span>}
      {tab.agent && <span className="browser-agent-dot" aria-hidden="true" />}
    </button>
    <CloseButton className="browser-tab-close" label={`Close ${label}`} title="Close tab" onClick={() => api.browser.close(tab.id).catch(onError)} />
  </div>;
}

// The tabs in two groups (#848): Orion's, with how many of the tabs it may
// open it has, then the user's. Without a tab of Orion's the strip is one
// plain row. "+n" opens the Library on This chat, where every tab is
// (right-click lists them in a native menu instead).
function TabStrip({ view, onSelect, onAllTabs, onError }) {
  const { botName } = useContext(BrowserBot);
  const strip = useRef(null);
  const [width, setWidth] = useState(800);
  useLayoutEffect(() => {
    const node = strip.current;
    if (!node) return undefined;
    const measure = () => setWidth(node.clientWidth);
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    measure();
    return () => observer.disconnect();
  }, []);
  const agentCount = view.tabs.filter(tab => tab.byAgent).length;
  const grouped = agentCount > 0;
  const labels = grouped ? TAB_GROUP_LABELS_WIDTH.orion + (agentCount < view.tabs.length ? TAB_GROUP_LABELS_WIDTH.yours : 0) : 0;
  const room = Math.max(1, Math.floor((width - TAB_STRIP_BUTTONS_WIDTH - labels) / MIN_TAB_WIDTH));
  const { orion, yours, hidden } = groupedTabs(view.tabs, view.activeTabId, room);
  const tab = item => <Tab key={item.id} tab={item} selected={item.id === view.activeTabId} onSelect={onSelect} onError={onError} />;
  return <div ref={strip} className="browser-tabs hstack" role="group" aria-label="Browser tabs">
    {grouped && <span id="browser-group-orion" className="browser-tab-group inline-row caption" title={`Tabs opened by ${botName} (${agentCount} of ${view.maxAgentTabs})`}>
      <Icon name="bot" size={13} /><span className="sr-only">Tabs opened by {botName}</span> {agentCount}/{view.maxAgentTabs}</span>}
    {orion.map(tab)}
    {grouped && yours.length > 0 && <><span className="browser-tab-sep" aria-hidden="true" /><span id="browser-group-yours" className="browser-tab-group inline-row caption">Yours</span></>}
    {yours.map(tab)}
    {hidden > 0 && <button type="button" id="browser-more-tabs" className="browser-more-tabs" aria-label={`+${hidden} more. Show all ${view.tabs.length} tabs`}
      title={`See all tabs in the Library (${hidden} more)`} onClick={onAllTabs}
      onContextMenu={event => { event.preventDefault(); api.browser.tabMenu(view.chatId).catch(onError); }}>+{hidden}</button>}
    <IconButton id="browser-new-tab" icon="plus" size={15} label="New tab" title={`New tab (${COMMAND}+T)`} onClick={() => onSelect(null)} />
  </div>;
}

// Back or Forward: a click goes one page; right-click, or holding the
// button, lists the tab's pages that way in a native menu.
function HistoryButton({ tab, direction, onError }) {
  const timer = useRef(null);
  const held = useRef(false);
  const back = direction === 'back';
  const enabled = back ? tab?.canGoBack : tab?.canGoForward;
  const openMenu = () => { if (tab) api.browser.historyMenu(tab.id, direction).catch(onError); };
  const release = () => { clearTimeout(timer.current); timer.current = null; };
  useEffect(() => release, []);
  return <IconButton className={back ? '' : 'browser-forward'} icon={back ? 'back' : 'arrow'} disabled={!enabled} label={back ? 'Back' : 'Forward'}
    title={`${back ? 'Back (Alt+Left)' : 'Forward (Alt+Right)'}. Right-click or hold for this tab's history`}
    onPointerDown={event => {
      if (event.button !== 0) return;
      held.current = false;
      release();
      timer.current = setTimeout(() => { held.current = true; timer.current = null; openMenu(); }, HOLD_MS);
    }}
    onPointerUp={release} onPointerLeave={release}
    onContextMenu={event => { event.preventDefault(); release(); openMenu(); }}
    onClick={() => {
      if (held.current) { held.current = false; return; }
      if (tab) api.browser[direction](tab.id).catch(onError);
    }} />;
}

// The address bar follows the shown tab, except while it is being edited.
// At rest it shows the site plainly (the host, then the rest faintly).
// What the user types is searched in the Library: onTyped(text) as it
// changes, onTyped(null) when the bar is left. suggestions: the rows shown
// in the page's place; choice: the one ↑ and ↓ chose (-1: none, Enter goes
// to what was typed); onChoose(index), onPick(row). field: the input's ref.
// reset: a count that grows when a suggestion was picked (the bar shows the
// tab's address again).
function AddressBar({ chatId, tab, field, home, onNavigate, focusRequest, reset = 0, suggestions = [], choice = -1, onTyped, onChoose, onPick, onError }) {
  const [text, setText] = useState(addressOf(tab));
  const [editing, setEditing] = useState(false);
  const url = tab?.url ?? '';
  useEffect(() => { if (!editing) setText(addressOf(tab)); }, [url, tab?.id, editing]);
  useEffect(() => { if (reset) setText(addressOf(tab)); }, [reset]);
  const leave = () => { onTyped(null); field.current?.blur(); };
  // Ctrl+L in a page asks for the address bar. Only a request made while the
  // bar is shown takes the keyboard: the app keeps the count, so the one the
  // bar mounts with is left over from an earlier showing of the panel.
  const shownFocusRequest = useRef(focusRequest);
  useEffect(() => {
    if (focusRequest === shownFocusRequest.current) return;
    shownFocusRequest.current = focusRequest;
    field.current?.focus();
    field.current?.select();
  }, [focusRequest]);
  // A blank tab starts in the address bar, unless the user is typing in
  // another field (a follow-up in the message box while Orion opens a tab):
  // the rest of their keys must not become a search in Orion's tab.
  useEffect(() => {
    if (tab && !addressOf(tab) && !tab.loading && mayTakeFocus(document.activeElement, { ownField: field.current })) field.current?.focus();
  }, [tab?.id]);
  const go = event => {
    event.preventDefault();
    if (choice >= 0 && suggestions[choice]) { leave(); onPick(suggestions[choice]); return; }
    const address = text.trim();
    if (!address) return;
    leave();
    onNavigate();
    (tab ? api.browser.navigate(tab.id, address) : api.browser.open(address, chatId)).catch(onError);
  };
  const onKeyDown = event => {
    if (event.key === 'Escape') { event.preventDefault(); setText(addressOf(tab)); leave(); }
    else if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && suggestions.length) {
      event.preventDefault();
      const step = event.key === 'ArrowDown' ? 1 : -1;
      // From the field down into the list and around; up from the first row goes back to the field.
      onChoose(choice + step < -1 ? suggestions.length - 1 : choice + step >= suggestions.length ? -1 : choice + step);
    }
  };
  const security = securityOf(url);
  const rest = !editing && !tab?.failed ? addressAtRest(url) : null;
  return <form className={`browser-address hstack${tab && tab.zoom !== 100 && !editing ? ' zoomed' : ''}${rest ? ' at-rest' : ''}`} onSubmit={go} role="search"
    onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) { setEditing(false); onTyped(null); } }}>
    {home ? <Icon name="search" size={18} /> : security !== 'none' && <span className={`browser-security ${security}`} title={security === 'secure' ? 'Secure connection (HTTPS)' : 'Not secure: this page is not encrypted'}>
      <Icon name={security === 'secure' ? 'lock' : 'globe'} size={13} />{security === 'secure' ? <span className="sr-only">Secure connection</span> : <span className="browser-security-label">Not secure</span>}
    </span>}
    <input ref={field} id="browser-address" type="text" inputMode="url" spellCheck={false} autoComplete="off" maxLength={4096}
      role="combobox" aria-autocomplete="list" aria-expanded={suggestions.length > 0} aria-controls="browser-suggestions"
      aria-activedescendant={choice >= 0 && suggestions[choice] ? `browser-suggestion-${choice}` : undefined}
      aria-label="Web address or search" placeholder="Search or enter an address" value={text}
      onChange={event => { setText(event.target.value); onTyped(event.target.value); }}
      onFocus={event => { setEditing(true); event.target.select(); }}
      onKeyDown={onKeyDown} />
    {home && <IconButton icon="arrow" type="submit" label="Open address or search" disabled={!text.trim()} onMouseDown={event => event.preventDefault()} />}
    {rest && <span className="browser-address-rest hstack" aria-hidden="true"><span className="browser-address-host" dir="ltr">{rest.host}</span>{rest.rest}</span>}
    {!home && tab && tab.zoom !== 100 && !editing && <button type="button" id="browser-zoom" className="browser-zoom-chip"
      aria-label={`Zoom ${tab.zoom} %. Reset to 100 percent`} title={`Zoom for this site. Press to reset (${COMMAND}+0)`}
      onClick={() => api.browser.zoom(tab.id, 'reset').catch(onError)}>{tab.zoom} %</button>}
  </form>;
}

// Find in page: the matches are highlighted in the page; Enter goes to the
// next one, Shift+Enter to the one before, Escape closes the bar.
// request: a count that grows each time find is asked for again (Ctrl+F).
function FindBar({ tab, result, request, onClose, onError }) {
  const [text, setText] = useState('');
  const field = useRef(null);
  useEffect(() => { field.current?.focus(); field.current?.select(); }, [request]);
  // The highlights go when the bar does (or the tab it searched changes).
  useEffect(() => () => { api.browser.stopFind(tab.id).catch(() => { /* the tab closed */ }); }, [tab.id]);
  const search = (value, next, forward = true) => (value
    ? api.browser.find(tab.id, value, forward, next) : api.browser.stopFind(tab.id)).catch(onError);
  const status = findStatus(result, tab.id, text);
  return <div className="browser-find hstack" role="search">
    <input ref={field} type="text" aria-label="Find in page" placeholder="Find in page" maxLength={200} value={text} spellCheck={false}
      onChange={event => { setText(event.target.value); search(event.target.value, false); }}
      onKeyDown={event => {
        if (event.key === 'Enter') { event.preventDefault(); if (text) search(text, true, !event.shiftKey); }
        else if (event.key === 'Escape') { event.preventDefault(); onClose(); }
      }} />
    <span className="browser-find-status" role="status">{status}</span>
    <IconButton className="browser-find-previous" icon="chevron" label="Previous match" title="Previous match (Shift+Enter)" disabled={!text}
      onClick={() => search(text, true, false)} />
    <IconButton icon="chevron" label="Next match" title="Next match (Enter)" disabled={!text} onClick={() => search(text, true, true)} />
    <CloseButton label="Close find" title="Close (Escape)" onClick={onClose} />
  </div>;
}

// A page that could not be loaded: what went wrong, the site in large type,
// a way back and a way to try again; for a site that does not exist, the one
// the user probably meant (from this chat's tabs and the bookmarks). A
// certificate error never offers to go on anyway. The page itself is out of
// view meanwhile (the main process holds it back).
function LoadFailed({ tab, suggestions, onError }) {
  const { title, detail } = loadFailure(tab.failed);
  const kind = failureKind(tab.failed);
  const host = hostOf(tab.failed.url);
  const meant = kind === 'not-found' ? didYouMean(tab.failed.url, suggestions) : '';
  return <div className={`browser-failed vstack${kind === 'insecure' || kind === 'blocked' ? ' danger' : ''}`} role="alert">
    <Icon name={kind === 'insecure' ? 'shield' : kind === 'blocked' ? 'stop' : 'globe'} size={28} />
    <h2>{title}</h2>
    {host && <p className="browser-failed-host">{host}</p>}
    <p>{detail}</p>
    {meant && <p className="browser-failed-meant">Did you mean <Button variant="text" className="browser-failed-suggestion"
      onClick={() => api.browser.navigate(tab.id, meant).catch(onError)}>{hostOf(meant)}</Button>?</p>}
    {tab.failed.url && <p className="browser-failed-address">{tab.failed.url}</p>}
    <div className="browser-failed-actions">
      {tab.canGoBack && <Button small onClick={() => api.browser.back(tab.id).catch(onError)}>Go back</Button>}
      <Button variant="primary" small onClick={() => api.browser.reload(tab.id).catch(onError)}>Try again</Button>
    </div>
  </div>;
}

function BrowserPrompt({ card, label, className = '', armed, onAccept, onKeyDown, children }) {
  return <div ref={card} tabIndex={-1} className={`browser-dialog ${className}`} role="alertdialog" aria-label={label} onKeyDown={onKeyDown}>
    <form className="vstack" onSubmit={event => { event.preventDefault(); if (armed) onAccept(); }}>{children}</form>
  </div>;
}

// A page's alert, confirm or prompt, answered here instead of in a native
// window. The page waits until it is answered (by the user, or by Orion).
// Focus follows the prompt rule (focus-policy.js): someone typing elsewhere
// keeps the keyboard, or it goes to the card where keys answer nothing, and
// OK accepts nothing for a moment after the question appears.
function PageDialog({ tab, onError }) {
  const { dialog } = tab;
  const [text, setText] = useState(dialog.defaultText);
  const card = useRef(null);
  const primary = useRef(null);
  const field = useRef(null);
  // Keyed on the dialog's id: the same question asked again is a new card, unarmed (#997).
  const armed = usePromptFocus(`${tab.id}:${dialog.id}`, card, dialog.type === 'prompt' ? field : primary);
  const answer = accept => api.browser.answerDialog(tab.id, accept, dialog.type === 'prompt' && accept ? text : null).catch(onError);
  return <BrowserPrompt card={card} label="The page asks" armed={armed} onAccept={() => answer(true)}
    onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); answer(dialog.type === 'alert'); } }}>
    <p className="browser-dialog-origin caption">{hostOf(tab.url) || 'This page'} says</p>
    <p className="browser-dialog-message">{dialog.message || '(no message)'}</p>
    {dialog.type === 'prompt' && <input ref={field} type="text" aria-label="Your answer" maxLength={2000} value={text} onChange={event => setText(event.target.value)} />}
    <div className="browser-dialog-actions">
      {dialog.type !== 'alert' && <Button small onClick={() => answer(false)}>Cancel</Button>}
      <Button ref={primary} type="submit" variant="primary" small aria-disabled={!armed}>OK</Button>
    </div>
  </BrowserPrompt>;
}

// A site asks for a client certificate: a smart card's, or one installed on
// this computer. Only the user chooses; the computer then asks for a card's
// PIN in its own window, which Orion never sees. A certificate is never
// sent by a key meant for something else: while the user is typing, focus
// stays put or goes to the card, and "Use this certificate" accepts nothing
// for a moment after the request appears (focus-policy.js).
function CertificatePrompt({ tab, onError }) {
  const { certificate } = tab;
  const [selected, setSelected] = useState(() => defaultCertificate(certificate.choices));
  const card = useRef(null);
  const primary = useRef(null);
  const armed = usePromptFocus(`${tab.id}:${certificate.id}`, card, primary);
  const answer = index => api.browser.chooseCertificate(tab.id, certificate.id, index).catch(onError);
  return <BrowserPrompt card={card} className="browser-certificate" label="Choose a certificate" armed={armed} onAccept={() => answer(selected)}>
    <p className="browser-dialog-origin caption">{certificate.site || 'This site'} asks for a certificate to identify you</p>
    <div className="browser-certificate-list vstack" role="radiogroup" aria-label="Your certificates">
      {certificate.choices.map((choice, index) => <label key={index} className={`browser-certificate-choice${choice.expired ? ' expired' : ''}`}>
        <input type="radio" name={`certificate-${certificate.id}`} checked={selected === index} onChange={() => setSelected(index)} />
        <span className="browser-certificate-text vstack">
          <span className="browser-certificate-name">{choice.name}</span>
          <span className="browser-certificate-detail">{certificateDetail(choice)}</span>
        </span>
      </label>)}
    </div>
    <p className="browser-certificate-note">For a smart card, your computer asks for the card's PIN in its own window. Orion never sees the PIN and cannot choose for you.</p>
    <div className="browser-dialog-actions">
      <Button small title="The site is not sent a certificate. It will not ask again until Orion restarts." onClick={() => answer(null)}>Continue without one</Button>
      <Button ref={primary} type="submit" variant="primary" small aria-disabled={!armed}>Use this certificate</Button>
    </div>
  </BrowserPrompt>;
}

// Orion handed this tab to the user (show with a reason, or waiting for
// them): what it needs, and the buttons that hand the tab back.
function Handoff({ tab, onError }) {
  const { botName } = useContext(BrowserBot);
  const { handoff } = tab;
  const answer = done => api.browser.handoff(tab.id, done).catch(onError);
  return <div className="browser-handoff wrap-row" role="alert">
    <p className="browser-handoff-text"><strong>{botName} needs you</strong> <span>{handoff.reason}</span></p>
    <div className="browser-handoff-actions">
      {handoff.waiting && <Button small onClick={() => answer(false)}>I can't do this</Button>}
      <Button variant="primary" small onClick={() => answer(true)}>{handoff.waiting ? 'Done, continue' : 'OK'}</Button>
    </div>
  </div>;
}

// This chat's downloads, newest first: how far each is, where it came from,
// Cancel while it runs and Show in folder once it is saved.
function DownloadList({ downloads, onError }) {
  const { botName } = useContext(BrowserBot);
  if (!downloads.length) return <p className="browser-bookmarks-note">No downloads in this session yet.</p>;
  return <ul className="browser-download-list">
    {downloads.map(download => {
      const percent = download.state === 'progressing' ? downloadPercent(download) : null;
      return <li key={download.id} className={`browser-download hstack ${download.state}`} data-download-id={download.id}>
        <Icon name="download" size={16} />
        <span className="browser-download-text vstack">
          <span className="browser-download-name">{download.name}</span>
          <span className="browser-download-detail">{downloadDetail(download, botName)}</span>
          {download.state === 'progressing' && <span className="browser-download-meter" role="progressbar" aria-label={`Downloading ${download.name}`}
            aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent ?? undefined}><span style={{ width: `${percent ?? 30}%` }} /></span>}
        </span>
        {download.state === 'progressing' && <Button small className="browser-download-cancel"
          onClick={() => api.browser.cancelDownload(download.id).catch(onError)}>Cancel</Button>}
        {download.state === 'completed' && <Button variant="text" small onClick={() => api.browser.showDownload(download.id).catch(onError)}>Show in folder</Button>}
      </li>;
    })}
  </ul>;
}

// The star's editor: a strip under the toolbar (it pushes the page down;
// nothing is drawn over the page). Name, folder (one level) and the note
// Orion reads when it looks for a site. Done saves; Escape closes without
// changing anything; Remove takes the bookmark away.
function BookmarkEditor({ bookmark, folders, onClose, onError }) {
  const [title, setTitle] = useState(bookmark.title);
  const [folder, setFolder] = useState(bookmark.folder);
  const [note, setNote] = useState(bookmark.note);
  const first = useRef(null);
  // Closing gives the keyboard back to what had it before (the composer, or
  // the star), as the tour does, unless the user has moved on elsewhere.
  useEffect(() => {
    const returnFocus = document.activeElement;
    const form = first.current?.form;
    return () => {
      const lost = !document.activeElement || document.activeElement === document.body || form?.contains(document.activeElement);
      if (lost && returnFocus?.isConnected && returnFocus !== document.body) returnFocus.focus?.();
    };
  }, []);
  useEffect(() => { first.current?.focus(); first.current?.select(); }, [bookmark.id]);
  const save = event => {
    event.preventDefault();
    api.browser.updateBookmark(bookmark.id, { title: title.slice(0, 200), folder: folder.slice(0, 60), note: note.slice(0, 300) }).then(onClose, onError);
  };
  return <form id="browser-bookmark-editor" className="browser-bookmark-editor" aria-label="Edit bookmark" onSubmit={save}
    onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); onClose(); } }}>
    <p className="browser-editor-head hstack"><Icon name="star" size={14} /> Bookmark saved <span>{hostOf(bookmark.url)} · shared with all your bots</span></p>
    <label className="browser-editor-field vstack"><span>Name</span>
      <input ref={first} type="text" maxLength={200} value={title} onChange={event => setTitle(event.target.value)} /></label>
    <label className="browser-editor-field vstack"><span>Folder</span>
      <input type="text" maxLength={60} value={folder} placeholder="No folder" list="browser-bookmark-folders" onChange={event => setFolder(event.target.value)} /></label>
    <datalist id="browser-bookmark-folders">{folders.map(name => <option key={name} value={name} />)}</datalist>
    <label className="browser-editor-field vstack wide"><span>Note for your bots</span>
      <input type="text" maxLength={300} value={note} placeholder="When to use this site, or what to know about it" onChange={event => setNote(event.target.value)} /></label>
    <div className="browser-editor-actions">
      <Button variant="text" small className="browser-editor-remove" onClick={() => api.browser.removeBookmark(bookmark.id).then(onClose, onError)}>Remove</Button>
      <Button type="submit" variant="primary" small>Done</Button>
    </div>
  </form>;
}

// The pages saved for later: by the user (the star) or by Orion (the
// browser tool's bookmark). A title comes from a page or the model, so each
// row also says where it leads. Chips narrow the list to a folder or to
// Orion's. onOpened() after one was opened; onEdit(id) opens the editor.
// query: the Library's search, in place of the list's own field.
function Bookmarks({ chatId, bookmarks, query, onOpened, onEdit, onError }) {
  const [ownFilter, setFilter] = useState('');
  const filter = query ?? ownFilter;
  const [chip, setChip] = useState('all');
  if (!bookmarks.length) return <p className="browser-bookmarks-note">Use the star to save a page here, or ask a bot to bookmark a site.</p>;
  const chips = bookmarkChips(bookmarks);
  const current = chips.some(([key]) => key === chip) ? chip : 'all';
  const shown = filterBookmarks(bookmarksIn(bookmarks, current), filter);
  return <>
    {query === undefined && bookmarks.length >= BOOKMARK_FILTER_FROM && <SearchField value={filter} onChange={setFilter} label="Find a bookmark" placeholder="Find a bookmark" maxLength={200} />}
    {chips.length > 1 && <div className="browser-bookmark-chips" role="group" aria-label="Folders">
      {chips.map(([key, label]) => <button key={key} type="button" className="chip inline-row" aria-pressed={key === current} onClick={() => setChip(key)}>{label}</button>)}
    </div>}
    <ul className="browser-bookmark-list">
      {shown.map(bookmark => <li key={bookmark.id} className="browser-bookmark hstack" data-bookmark-id={bookmark.id}>
        <button type="button" className="browser-bookmark-open vstack" title={bookmark.url} onClick={() => api.browser.openBookmark(bookmark.id, chatId).then(onOpened, onError)}>
          <span className="browser-bookmark-title">{bookmark.title}</span>
          <span className="browser-bookmark-detail">{bookmarkDetail(bookmark)}</span>
        </button>
        {bookmark.byAgent && <span className="tag" title="Saved by a bot">Bot</span>}
        {onEdit && <IconButton className="browser-bookmark-edit" icon="pencil" size={13} label={`Edit the bookmark ${bookmark.title}`}
          title="Edit name, folder and note" onClick={() => onEdit(bookmark.id)} />}
        <CloseButton className="browser-bookmark-remove" label={`Remove the bookmark ${bookmark.title}`} title="Remove bookmark"
          onClick={() => api.browser.removeBookmark(bookmark.id).catch(onError)} />
      </li>)}
    </ul>
    {!shown.length && <p className="browser-bookmarks-note">No bookmark matches.</p>}
  </>;
}

// Import from a bookmarks file another browser exported (HTML). The file is
// chosen in Orion's own file window; only its links, titles and folders
// are kept. Says what was added.
function ImportBookmarks({ onError }) {
  const [summary, setSummary] = useState('');
  const [busy, setBusy] = useState(false);
  const run = () => {
    setBusy(true);
    api.browser.importBookmarks().then(counts => { if (counts) setSummary(importSummary(counts)); }, onError).finally(() => setBusy(false));
  };
  return <div className="browser-bookmarks-foot wrap-row">
    <Button id="browser-bookmarks-import" variant="text" small disabled={busy} onClick={run}
      title="Export your bookmarks as an HTML file from Chrome, Edge, Firefox or Safari, then choose that file">Import from a file…</Button>
    {summary && <span className="browser-bookmarks-note" role="status">{summary}</span>}
  </div>;
}

// One row of the Library or the suggestions: a lead (the site's letter or
// an icon), a title with the line under it saying where it leads, and what
// is at its end (a button of its own, beside the row's).
function Row({ id, lead, title, detail, end, selected, option, onOpen, onHover, label }) {
  const body = <>
    {lead}
    <span className="browser-row-text vstack"><span className="browser-row-title">{title}</span>{detail && <small>{detail}</small>}</span>
  </>;
  if (option) {
    // An address bar suggestion: the field keeps the keyboard (mousedown
    // does not take it), the click picks.
    return <li id={id} role="option" aria-selected={selected} className={`browser-row hstack${selected ? ' selected' : ''}`}
      onMouseDown={event => event.preventDefault()} onMouseEnter={onHover} onClick={onOpen}>{body}{end && <span className="browser-row-end inline-row caption">{end}</span>}</li>;
  }
  return <li className={`browser-row hstack${selected ? ' selected' : ''}`}>
    <button type="button" className="browser-row-open hstack" title={label} onClick={onOpen}>{body}</button>
    {end && <span className="browser-row-end inline-row caption">{end}</span>}
  </li>;
}

const SiteLead = ({ url }) => <span className="browser-site-letter" aria-hidden="true">{siteLetter(url) || '·'}</span>;

// What the address bar found for the text typed, in the page's place (the
// page is out of view meanwhile): this chat's tabs, bookmarks, visited
// pages, a web search, and asking Orion, which only fills the message box.
function Suggestions({ rows, choice, onChoose, onPick }) {
  const { botName, botId } = useContext(BrowserBot);
  let heading = '';
  return <div id="browser-suggest" className="browser-library vstack browser-suggestions" role="region" aria-label="Suggestions">
    <ul id="browser-suggestions" className="browser-lib-body" role="listbox" aria-label="Suggestions">
      {rows.map((row, index) => {
        const group = SUGGESTION_GROUPS[row.kind];
        const head = group !== heading ? <li role="presentation" className="browser-group">{group}</li> : null;
        heading = group;
        const parts = row.url ? addressParts(row.url) : null;
        const where = parts ? `${parts.host}${parts.rest}` : '';
        const props = { id: `browser-suggestion-${index}`, option: true, selected: index === choice, onHover: () => onChoose(index), onOpen: () => onPick(row) };
        let item;
        if (row.kind === 'tab') item = <Row {...props} lead={<SiteLead url={row.url} />} title={row.title} detail={`${where}${row.byAgent ? ` · Opened by ${botName}` : ''}`} end={<>Switch <Icon name="arrow" size={13} /></>} />;
        else if (row.kind === 'bookmark') item = <Row {...props} lead={<SiteLead url={row.url} />} title={row.title} detail={[hostOf(row.url), row.note].filter(Boolean).join(' · ')} end={row.byAgent ? <span className="tag">Bot</span> : null} />;
        else if (row.kind === 'visited') item = <Row {...props} lead={<Icon name="history" size={15} />} title={row.title} detail={`${where} · ${dayLabel(row.at).toLowerCase()}, ${row.here ? 'in this session' : 'in another session'}`} />;
        else if (row.kind === 'search') item = <Row {...props} lead={<Icon name="search" size={15} />} title={`Search the web for "${row.text}"`} />;
        else item = <Row {...props} lead={<BotAvatar id={botId} size={21} />} title={`Ask ${botName} about “${row.text}”`} detail="Review your message before sending." />;
        return <React.Fragment key={row.key}>{head}{item}</React.Fragment>;
      })}
    </ul>
    <p className="browser-lib-foot caption">↑ ↓ choose · Enter opens · Esc returns to the page</p>
  </div>;
}

// Replies from the main process for the shown list, newest request only,
// fetched again when deps change (after a short pause while typing).
function useFetched(fetch, deps, { delay = 0, initial = [] } = {}) {
  const [value, setValue] = useState(initial);
  const [requests] = useState(latestOnly);
  const [again, setAgain] = useState(0);
  useEffect(() => {
    const current = requests.start();
    const timer = setTimeout(() => {
      Promise.resolve().then(fetch).then(result => { if (current()) setValue(result); }, () => { /* the list stays as it was */ });
    }, delay);
    return () => clearTimeout(timer);
  }, [...deps, again]);
  return [value, () => setAgain(count => count + 1)];
}

// The Library's This chat: the chat's tabs by group (Orion's, with how
// many of the tabs it may open it has, then the user's), then what was
// browsed in this chat, newest first, by the user and by Orion, with
// Reopen for a tab that was closed.
function LibraryChat({ view, query, onDone, onError }) {
  const { botName } = useContext(BrowserBot);
  const [timeline] = useFetched(() => api.browser.timeline(view.chatId).then(timelineOf), [view.tabs]);
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const matches = (...fields) => words.every(word => fields.join('\n').toLowerCase().includes(word));
  const tabs = view.tabs.filter(tab => matches(tabLabel(tab), tab.url));
  const orion = tabs.filter(tab => tab.byAgent);
  const yours = tabs.filter(tab => !tab.byAgent);
  const agentCount = view.tabs.filter(tab => tab.byAgent).length;
  const entries = timeline.filter(entry => matches(entry.title, entry.url));
  const tabRow = tab => {
    const shown = tab.id === view.activeTabId;
    return <Row key={tab.id} lead={<SiteLead url={tab.url} />} selected={shown} label={tab.url}
      title={tab.unloaded ? <i>{tabLabel(tab)}</i> : tabLabel(tab)}
      detail={[hostOf(tab.url), tab.unloaded ? 'unloaded, reloads when opened' : '', tab.agent ? `${botName} is working here` : ''].filter(Boolean).join(' · ')}
      onOpen={() => api.browser.activate(tab.id).then(onDone, onError)}
      end={shown ? 'shown' : <CloseButton className="browser-row-close" label={`Close ${tabLabel(tab)}`} title="Close tab"
        onClick={() => api.browser.close(tab.id).catch(onError)} />} />;
  };
  return <>
    {orion.length > 0 && <><h3 className="browser-group">{botName} · {agentCount} of {view.maxAgentTabs}</h3><ul className="browser-rows">{orion.map(tabRow)}</ul></>}
    {yours.length > 0 && <><h3 className="browser-group">{orion.length ? `Yours · ${yours.length}` : `Tabs · ${yours.length}`}</h3><ul className="browser-rows">{yours.map(tabRow)}</ul></>}
    {!tabs.length && <p className="browser-bookmarks-note">{view.tabs.length ? 'No tab matches.' : 'No tabs open.'}</p>}
    {entries.length > 0 && <><h3 className="browser-group">Timeline</h3><ul className="browser-rows" id="browser-timeline">
      {entries.map((entry, index) => <Row key={`${entry.at}:${index}`} lead={<span className="browser-row-time caption">{clockTime(entry.at)}</span>} label={entry.url}
        title={timelineText(entry, { botName })} detail={hostOf(entry.url)}
        onOpen={entry.url ? () => api.browser.open(entry.url, view.chatId).then(onDone, onError) : undefined}
        end={entry.kind === 'closed' && entry.url && !entry.open ? <Button variant="text" small className="browser-reopen"
          onClick={() => api.browser.open(entry.url, view.chatId).then(onDone, onError)}>Reopen</Button> : null} />)}
    </ul></>}
  </>;
}

// The Library's History: Orion's own list of the pages visited in its
// browser (not the profile's), by day, newest first; kept 90 days, never
// given to the model. Clear history forgets it.
function LibraryHistory({ chatId, query, onDone, onError }) {
  const { ownBrowser } = useContext(BrowserBot);
  const [visits, refresh] = useFetched(() => api.browser.history(query.trim(), 200, chatId).then(visitsOf), [chatId, query], { delay: query ? 150 : 0 });
  const clear = () => api.browser.clearHistory(chatId, ownBrowser).then(refresh, onError);
  return <>
    {visits.length ? byDay(visits).map(group => <React.Fragment key={group.day}>
      <h3 className="browser-group">{group.day}</h3>
      <ul className="browser-rows">{group.items.map(visit => <Row key={visit.url} lead={<SiteLead url={visit.url} />} label={visit.url} title={visit.title}
        detail={[hostOf(visit.url), clockTime(visit.at), visit.here ? 'in this session' : 'in another session', visit.byAgent ? 'by a bot' : ''].filter(Boolean).join(' · ')}
        onOpen={() => api.browser.open(visit.url, chatId).then(onDone, onError)} />)}</ul>
    </React.Fragment>)
      : <p className="browser-bookmarks-note">{query.trim() ? 'No visited page matches.' : 'No visited pages yet.'}</p>}
    <div className="browser-bookmarks-foot wrap-row">
      <span className="browser-bookmarks-note">Pages visited with this profile stay here for 90 days. The list is never given to the model.</span>
      <ConfirmButton key={String(ownBrowser)} disabled={ownBrowser == null} confirmLabel={ownBrowser ? "Clear this bot’s history?" : "Clear shared history?"} onConfirm={clear}>Clear history</ConfirmButton>
    </div>
  </>;
}

// The Library, in the page's place while it is open (the page is out of
// view; Escape or "Page" brings it back): this chat's pages, the bookmarks,
// the history and this chat's downloads.
function Library({ section, onSection, view, bookmarks, onEdit, onClose, onError }) {
  const [query, setQuery] = useState('');
  const counts = { chat: view.tabs.length, bookmarks: bookmarks.length, history: 0, downloads: view.downloads.length };
  const placeholder = { chat: "Find a tab or page", bookmarks: 'Find a bookmark', history: 'Search the history', downloads: '' }[section];
  return <div id="browser-library" className="browser-library vstack" role="region" aria-label="Library"
    onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); onClose(); } }}>
    <h2 className="sr-only">Browser library</h2>
    <div className="browser-lib-head hstack">
      {section !== 'downloads' ? <SearchField autoFocus value={query} onChange={setQuery} label={placeholder} placeholder={placeholder} maxLength={200} />
        : <h3>Downloads in this session</h3>}
      <Button id="browser-library-page" variant="text" small icon="back" title="Back to the page (Escape)" onClick={onClose}> Page</Button>
    </div>
    <div className="browser-lib-tabs" role="group" aria-label="Library sections">
      {LIBRARY_SECTIONS.map(([name, label]) => <button key={name} type="button" data-section={name} aria-pressed={name === section} onClick={() => { setQuery(''); onSection(name); }}>
        {label}{counts[name] ? <span className="browser-lib-count">{counts[name]}</span> : null}</button>)}
    </div>
    <div className="browser-lib-body">
      {section === 'chat' && <LibraryChat view={view} query={query} onDone={onClose} onError={onError} />}
      {section === 'bookmarks' && <>
        <Bookmarks chatId={view.chatId} bookmarks={bookmarks} query={query} onOpened={onClose} onEdit={onEdit} onError={onError} />
        <ImportBookmarks onError={onError} />
      </>}
      {section === 'history' && <LibraryHistory chatId={view.chatId} query={query} onDone={onClose} onError={onError} />}
      {section === 'downloads' && <DownloadList downloads={view.downloads} onError={onError} />}
    </div>
  </div>;
}

// The line under the page (always there while a tab is shown, so the page
// never jumps): the link under the pointer, the user's or Orion's own, what
// Orion is doing, a load, a download, the page's zoom. Nothing is drawn
// over the page itself.
// While Orion works in the tab it has Take over; while the user has the
// tab, Hand back (onHandBack opens the strip for a note).
function StatusLine({ tab, downloads, onHandBack, onAsk, onError }) {
  const { botName } = useContext(BrowserBot);
  const finished = useFinishedDownload(downloads);
  const status = statusOf(tab, downloads) ?? (finished ? { kind: 'download', download: finished } : null);
  const address = (host, rest) => <><span className="browser-status-host">{host}</span><span className="browser-status-path">{rest}</span></>;
  let body = null;
  if (status?.kind === 'yours') {
    body = <>
      <Icon name="pause" size={13} />
      {status.link ? <><span className="browser-status-lead">{status.link.host !== hostOf(tab.url) ? 'Other site' : 'Link'} →</span>{address(status.link.host, status.link.rest)}</>
        : <span className="browser-status-text">{status.waiting ? `${botName} is waiting for you.` : `You have control. ${botName} is paused.`}</span>}
      <Button id="browser-hand-back" variant="primary" small title={`Let ${botName} continue in this tab, with an optional note (${COMMAND}+Shift+P)`}
        onClick={onHandBack}>Hand back</Button>
    </>;
  } else if (status?.kind === 'link') body = <><span className="browser-status-lead">{status.other ? 'Other site' : 'Link'} →</span>{address(status.host, status.rest)}</>;
  else if (status?.kind === 'agent-link') body = <><span className="browser-agent-dot" aria-hidden="true" /><span className="browser-status-lead agent">{botName} →</span>{address(status.host, status.rest)}</>;
  else if (status?.kind === 'working') body = <><span className="browser-agent-dot" aria-hidden="true" /><span className="browser-status-text">{activityText(status.activity, botName)}</span></>;
  else if (status?.kind === 'waiting') body = <span className="browser-status-text">{botName} is waiting for you{status.since ? <> · <WaitClock since={status.since} /></> : null}</span>;
  else if (status?.kind === 'loading') body = <span className="browser-status-text">{status.host ? `Loading ${status.host}…` : 'Loading…'}</span>;
  else if (status?.kind === 'download') {
    const { download } = status;
    body = <>
      <Icon name={download.state === 'completed' ? 'check' : 'download'} size={13} />
      <span className="browser-status-text">{downloadLabel(download)}</span>
      {download.state === 'completed' && <Button variant="text" small onClick={() => api.browser.showDownload(download.id).catch(onError)}>Show in folder</Button>}
    </>;
  } else if (status?.kind === 'zoom') {
    body = <>
      <span className="browser-status-text">Zoom {status.percent} %{status.host ? ` for ${status.host}` : ''}</span>
      <Button variant="text" small onClick={() => api.browser.zoom(tab.id, 'reset').catch(onError)}>Reset</Button>
    </>;
  }
  if (!status && onAsk && canBookmark(tab) && !tab.certificate && !tab.dialog && !tab.handoff) {
    // A page title or URL may contain instructions or secrets. Draft only
    // a reference to this tab, which the bot already has access to.
    body = <Button id="browser-ask" variant="text" small icon="chat" title={`Draft a message to ${botName} about this page`}
      onClick={() => onAsk(`In browser tab ${tab.id}, `)}>Ask about this page</Button>;
  }
  const takeOver = canTakeOver(tab) && (status?.kind === 'working' || status?.kind === 'agent-link');
  return <div id="browser-status" className={`browser-status hstack${status ? ` ${status.kind}` : ''}`} data-kind={status?.kind ?? ''}>
    {body}
    {takeOver && <Button id="browser-take-over" small title={`Pause ${botName} in this tab and take it (${COMMAND}+Shift+P)`}
      onClick={() => api.browser.takeOver(tab.id).catch(onError)}>Take over</Button>}
  </div>;
}

// Handing a taken-over tab back: a strip in the line's place (it pushes the
// page; nothing is drawn over it), with a note Orion gets with its next
// step in the tab. Enter hands back, Escape keeps the tab.
function HandBack({ tab, onClose, onError }) {
  const { botName } = useContext(BrowserBot);
  const [note, setNote] = useState('');
  const field = useRef(null);
  useEffect(() => { field.current?.focus(); }, []);
  const handBack = event => {
    event.preventDefault();
    api.browser.handBack(tab.id, note.trim()).then(onClose, onError);
  };
  return <form id="browser-hand-back-strip" className="browser-hand-back wrap-row" aria-label={`Hand back to ${botName}`} onSubmit={handBack}
    onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); onClose(); } }}>
    <label htmlFor="browser-hand-back-note" className="browser-hand-back-label">Hand back to {botName}</label>
    <input ref={field} id="browser-hand-back-note" type="text" maxLength={MAX_HAND_BACK_NOTE_CHARS} value={note} placeholder="Add a note (optional)"
      onChange={event => setNote(event.target.value)} />
    <Button variant="text" small onClick={onClose}>Keep it</Button>
    <Button type="submit" variant="primary" small>Hand back</Button>
  </form>;
}

// How long Orion has waited, counting up each second.
function WaitClock({ since }) {
  const now = useClock(1000);
  return <span className="browser-status-clock">{waitedFor(since, now)}</span>;
}

// The download of this chat's that finished in the last few seconds, for the
// line under the page; null when none did.
function useFinishedDownload(downloads) {
  const [finishedId, setFinishedId] = useState(null);
  const seen = useRef(new Map(downloads.map(download => [download.id, download.state])));
  const timer = useRef(null);
  useEffect(() => () => clearTimeout(timer.current), []);
  useEffect(() => {
    const done = downloads.find(download => download.state !== 'progressing' && seen.current.get(download.id) === 'progressing');
    seen.current = new Map(downloads.map(download => [download.id, download.state]));
    if (!done) return;
    setFinishedId(done.id);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setFinishedId(null), FINISHED_DOWNLOAD_MS);
  }, [downloads]);
  return finishedId ? downloads.find(download => download.id === finishedId) ?? null : null;
}

// Put the bot's own sign-ins and work within reach before opening a page.
function BrowserStart({ view, bookmarks, address, results, onOpen, onEdit, onError }) {
  const { botName, botId, solo } = useContext(BrowserBot);
  const downloading = view.downloads.some(file => file.state === 'progressing');
  return <div className={`browser-empty vstack${results ? ' searching' : ''}`}>
    <div className="browser-launcher vstack">
      {!results && <div className="browser-intro vstack">
        {solo && <BotAvatar id={botId} size={54} state="idle" />}
        <h2>Browse with {botName}</h2>
      </div>}
      {address}
      {!results && <div className="browser-places wrap-row">
        <Button id="browser-library-toggle" icon="star" variant="text" small onClick={() => onOpen('bookmarks')}>Bookmarks</Button>
        <Button icon="history" variant="text" small onClick={() => onOpen('history')}>History</Button>
        <Button icon="download" variant="text" small className={downloading ? 'browser-downloading' : ''} onClick={() => onOpen('downloads')}>
          Downloads{downloading && <span className="sr-only"> in progress</span>}
        </Button>
      </div>}
    </div>
    {results ?? (bookmarks.length > 0 && <div className="browser-empty-bookmarks vstack" role="region" aria-label="Bookmarks">
      <Bookmarks chatId={view.chatId} bookmarks={bookmarks} onOpened={() => {}} onEdit={onEdit} onError={onError} />
    </div>)}
  </div>;
}

function ProfileOptions({ chatId, onClose, onError }) {
  const { botId, botName, ownBrowser, onManage } = useContext(BrowserBot);
  const [clearing, setClearing] = useState(false);
  const clear = async () => {
    setClearing(true);
    try { await api.browser.clearData(chatId, ownBrowser); onClose(); }
    catch (error) { setClearing(false); onError(error); }
  };
  return <section id="browser-more" className="browser-more vstack" aria-label="Browser options">
    <div className="hstack">
      <h2 className="truncate">{ownBrowser == null ? 'Checking profile…' : ownBrowser ? `Only ${botName} and its tasks` : 'Shared with other bots'}</h2>
      <CloseButton label="Close browser options" onClick={onClose} />
    </div>
    <p>{ownBrowser
      ? 'Sign-ins and history stay in this bot’s profile. Bookmarks are shared.'
      : 'Bots using this profile share sign-ins and browsing history. Each bot keeps its own tabs.'}</p>
    <p>Bots can read pages you sign into. Password fields and cookies stay out of model requests.</p>
    <div className="wrap-row">
      <Button variant="outline" small icon="sliders" onClick={() => onManage(botId, 'computer')}>Computer settings</Button>
      <ConfirmButton disabled={clearing || ownBrowser == null} confirmLabel={ownBrowser ? 'Sign out and clear this bot’s history?' : 'Sign out and clear shared history?'}
        onConfirm={clear}>{clearing ? 'Clearing…' : 'Clear browsing data'}</ConfirmButton>
    </div>
  </section>;
}

const browserScope = (view, name) => `${name}${view.tabs.length ? ` · ${view.tabs.length} ${view.tabs.length === 1 ? 'tab' : 'tabs'}` : ''}`;

// head: the switch and buttons in PanelHead. In solo mode the browser
// fills the workspace and the chat stays open behind it.
// shortcut: { action, count }, a browser key pressed while a page had the
// keyboard (new-tab, reopen, find, bookmark, next-tab, previous-tab,
// take-over, library);
// findResult: the latest browser-find event ({ tab, active, matches }).
// onAsk(text): "Ask Orion" in the address bar's suggestions puts the text
// in the chat's message box (it sends nothing).
export const BrowserPanel = memo(function BrowserPanel({ view, bookmarks = [], head, focusAddress, shortcut = null, findResult = null, onAsk, onError }) {
  const stage = useRef(null);
  const [profileOpen, setProfileOpen] = useState(false);
  const closeProfile = () => {
    setProfileOpen(false);
    document.getElementById('browser-profile')?.focus();
  };
  // The Library's section while it is open in the page's place, or null.
  const [library, setLibrary] = useState(null);
  // What is typed in the address bar (null: it is not being edited), and the
  // suggestion ↑ and ↓ chose.
  const [typed, setTyped] = useState(null);
  const [choice, setChoice] = useState(-1);
  const onTyped = value => { setTyped(value); setChoice(-1); };
  const searching = typed?.trim() ?? '';
  const [visits] = useFetched(() => (searching ? api.browser.history(searching, 20, view.chatId).then(visitsOf) : Promise.resolve([])), [view.chatId, searching], { delay: searching ? 120 : 0 });
  // The bookmark the star's editor shows (its id), or null.
  const [editing, setEditing] = useState(null);
  // The tab whose hand-back strip is open (its id), or null.
  const [handingBack, setHandingBack] = useState(null);
  // Find in page: open or not, and how many times it was asked for (focus).
  const [finding, setFinding] = useState(false);
  const [findRequest, setFindRequest] = useState(0);
  const tab = view.tabs.find(item => item.id === view.activeTabId) ?? null;
  const attention = !tabRequest(tab) && view.tabs.find(tabRequest);
  const revealPage = () => { setLibrary(null); setProfileOpen(false); };
  const selectTab = id => {
    revealPage();
    (id ? api.browser.activate(id) : api.browser.open('', view.chatId)).catch(onError);
  };
  const openFind = () => { revealPage(); setFinding(true); setFindRequest(value => value + 1); };
  const editBookmark = id => { setProfileOpen(false); setEditing(id); };
  const toggleLibrary = (section = 'chat') => { setProfileOpen(false); setLibrary(value => value ? null : section); };
  // The star, and Ctrl+D: saves the page and opens its editor; on a saved
  // page it opens (or, from the star, closes) the editor.
  const bookmarkPage = ({ toggle = false } = {}) => {
    if (!canBookmark(tab)) return;
    if (tab.bookmark) setEditing(value => (toggle && value === tab.bookmark ? null : tab.bookmark));
    else api.browser.addBookmark(tab.id).then(saved => editBookmark(saved.id), onError);
  };
  // The browser's own keys: in a page they arrive as shortcut events, in the
  // panel as key presses (Ctrl, or Cmd on a Mac).
  const runShortcut = action => {
    if (action === 'new-tab') selectTab(null);
    else if (action === 'reopen') { revealPage(); api.browser.reopen(view.chatId).catch(onError); }
    else if (action === 'find') { if (tab && !tab.failed) openFind(); }
    else if (action === 'bookmark') bookmarkPage();
    else if (action === 'library') toggleLibrary();
    else if (action === 'take-over') {
      if (canTakeOver(tab)) api.browser.takeOver(tab.id).catch(onError);
      else if (tab?.takenOver) setHandingBack(tab.id);
    } else if (action === 'next-tab' || action === 'previous-tab') {
      const next = neighborTab(view, action === 'next-tab' ? 1 : -1);
      if (next) selectTab(next);
    }
  };
  // Only a key pressed while the panel is shown: the app keeps the count, so
  // the one the panel mounts with is left over from an earlier showing.
  useChange(shortcut?.count, () => { if (shortcut) runShortcut(shortcut.action); });
  const onPanelKey = event => {
    if (event.key === 'Escape' && profileOpen && !event.defaultPrevented && !event.isComposing) {
      event.preventDefault();
      closeProfile();
      return;
    }
    const command = IS_MAC ? event.metaKey : event.ctrlKey && !event.metaKey;
    if (!command || event.altKey || event.defaultPrevented || event.isComposing) return;
    const action = browserShortcut(event.key.toLowerCase(), event.shiftKey);
    if (!action) return;
    if (action.startsWith('zoom-')) {
      // Without a loaded page, let the app handle text size.
      if (!tab || tab.unloaded) return;
      event.preventDefault();
      api.browser.zoom(tab.id, action.slice(5)).catch(onError);
    } else {
      event.preventDefault();
      runShortcut(action);
    }
  };
  const rows = searching ? suggestionRows(searching, { tabs: view.tabs.filter(item => item.id !== tab?.id), bookmarks, visits }) : [];
  // The suggestions, and the Library, take the page's place: it is out of view meanwhile.
  const suggesting = rows.length > 0;
  const home = !library && (!tab || (!addressOf(tab) && !tab.loading && !tab.canGoBack && !tab.canGoForward &&
    !tab.agent && !tab.takenOver && !tab.failed && !tab.crashed && !tab.dialog && !tab.certificate && !tab.handoff));
  const covered = useStage(stage, !home && !suggesting && !library, api.browser.setBounds);
  const addressField = useRef(null);
  const [addressReset, setAddressReset] = useState(0);
  const pick = row => {
    onTyped(null);
    addressField.current?.blur();
    setAddressReset(count => count + 1);
    if (row.kind === 'tab') selectTab(row.id);
    else if (row.kind === 'ask') onAsk?.(row.text);
    else {
      revealPage();
      const address = row.kind === 'search' ? row.text : row.url;
      (tab ? api.browser.navigate(tab.id, address) : api.browser.open(address, view.chatId)).catch(onError);
    }
  };
  const act = name => () => { if (tab) api.browser[name](tab.id).catch(onError); };
  const saved = Boolean(tab?.bookmark);
  // The bookmark in the editor; it closes when that bookmark is removed.
  const edited = editing ? bookmarks.find(bookmark => bookmark.id === editing) ?? null : null;
  const folders = bookmarkFolders(bookmarks);
  const downloading = view.downloads.some(download => download.state === 'progressing');
  // Where "Did you mean" looks: this chat's tabs and the bookmarks.
  const suggestions = [...view.tabs.map(item => item.url), ...bookmarks.map(bookmark => bookmark.url)];
  const address = <AddressBar chatId={view.chatId} tab={tab} field={addressField} home={home} onNavigate={revealPage} reset={addressReset} focusRequest={focusAddress}
    suggestions={rows} choice={choice} onTyped={onTyped} onChoose={setChoice} onPick={pick} onError={onError} />;
  const results = suggesting ? <Suggestions rows={rows} choice={choice} onChoose={setChoice} onPick={pick} /> : null;
  const profile = head.ownBrowser == null ? 'Checking profile…' : head.ownBrowser ? 'Separate sign-ins' : 'Shared sign-ins';
  return <BrowserBot.Provider value={head}><section id="browser-panel" className="browser-panel vstack" role={head.solo ? 'main' : undefined} aria-label={`Browser for ${head.botName}`} onKeyDown={onPanelKey}>
    {head.solo && <h1 className="sr-only">Browser for {head.botName}</h1>}
    <PanelHead head={head} scope={browserScope(view, head.botName)} profile={profile} working={view.tabs.some(item => item.agent)}
      expanded={profileOpen} onProfile={() => { setEditing(null); setProfileOpen(open => !open); }} />
    {profileOpen && <ProfileOptions key={profile} chatId={view.chatId} onClose={closeProfile} onError={onError} />}
    {view.tabs.length > 0 && <TabStrip view={view} onSelect={selectTab} onAllTabs={() => setLibrary('chat')} onError={onError} />}
    {!home && <div className="browser-toolbar hstack">
      <HistoryButton tab={tab} direction="back" onError={onError} />
      <HistoryButton tab={tab} direction="forward" onError={onError} />
      <IconButton icon={tab?.loading ? 'stop' : 'reload'} label={tab?.loading ? 'Stop loading' : 'Reload'}
        title={tab?.loading ? 'Stop loading' : `Reload (${COMMAND}+R). Shift: without the cache`} disabled={!tab}
        onClick={event => (tab?.loading || !event.shiftKey ? act(tab?.loading ? 'stop' : 'reload')() : api.browser.reloadFresh(tab.id).catch(onError))} />
      {address}
      <IconButton id="browser-find-toggle" icon="search" size={15} label="Find in page" title={`Find in page (${COMMAND}+F)`}
        onClick={() => (finding ? setFinding(false) : openFind())} disabled={!tab || Boolean(tab.failed)} aria-pressed={finding} />
      <IconButton id="browser-bookmark" className="browser-star" icon="star" label={saved ? 'Edit this bookmark' : 'Bookmark this page'}
        title={saved ? `Bookmarked. Press to edit it (${COMMAND}+D)` : `Bookmark this page (${COMMAND}+D)`} onClick={() => bookmarkPage({ toggle: true })}
        disabled={!canBookmark(tab)} aria-pressed={saved} aria-expanded={Boolean(edited)} aria-controls="browser-bookmark-editor" />
      <IconButton id="browser-library-toggle" icon="library" className={downloading ? 'browser-downloading' : ''} onClick={() => toggleLibrary()} aria-pressed={Boolean(library)}
        label={downloading ? 'Library (a download is in progress)' : 'Library'} title={`Open tabs, bookmarks, history and downloads (${COMMAND}+H)`} />
      {tab?.loading && tab.loadStage && !tab.failed && <span className="browser-progress" aria-hidden="true"><span style={{ width: `${LOAD_STAGE_WIDTH[tab.loadStage]}%` }} /></span>}
    </div>}
    {edited && <BookmarkEditor key={edited.id} bookmark={edited} folders={folders} onClose={() => setEditing(null)} onError={onError} />}
    {finding && tab && !tab.failed && <FindBar key={tab.id} tab={tab} result={findResult} request={findRequest} onClose={() => setFinding(false)} onError={onError} />}
    {attention && <div className="browser-attention" role="status">
      <button type="button" id="browser-attention" className="hstack" onClick={() => selectTab(attention.id)}>
        <span className="browser-tab-alert" aria-hidden="true">!</span>
        <strong>{tabRequest(attention)}</strong>
        <bdi className="truncate">{hostOf(attention.url) || 'Another tab'}</bdi>
        <Icon name="arrow" size={16} />
      </button>
    </div>}
    {tab?.dialog && <PageDialog key={`${tab.id}:${tab.dialog.id}`} tab={tab} onError={onError} />}
    {tab?.certificate && <CertificatePrompt key={`${tab.id}:${tab.certificate.id}`} tab={tab} onError={onError} />}
    {tab?.handoff && <Handoff key={tab.id} tab={tab} onError={onError} />}
    {home ? <BrowserStart view={view} bookmarks={bookmarks} address={address} results={results} onOpen={toggleLibrary} onEdit={editBookmark} onError={onError} />
      : results ?? (library
        ? <Library section={library} onSection={setLibrary} view={view} bookmarks={bookmarks} onEdit={editBookmark} onClose={() => setLibrary(null)} onError={onError} />
        : <div ref={stage} id="browser-stage" className="browser-stage">
        {tab.failed ? <LoadFailed tab={tab} suggestions={suggestions} onError={onError} />
          : <p className="browser-stage-note caption">{covered ? 'The page is hidden while something is open over it.' : tab.crashed ? 'This page stopped working. Reload it to continue.' : ''}</p>}
        </div>)}
    {!home && tab && (handingBack === tab.id && tab.takenOver
      ? <HandBack key={tab.id} tab={tab} onClose={() => setHandingBack(null)} onError={onError} />
      : <StatusLine tab={tab} downloads={view.downloads} onAsk={library || suggesting ? null : onAsk} onHandBack={() => setHandingBack(tab.id)} onError={onError} />)}
  </section></BrowserBot.Provider>;
});
