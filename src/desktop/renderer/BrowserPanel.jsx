import React, { useEffect, useRef, useState, memo } from 'react';
import { Icon } from './Icons.jsx';
import { ConfirmButton, SearchField } from './ui.jsx';
import { useStage } from './use-stage.js';
import { tabLabel, addressOf, securityOf, downloadLabel, hostOf, certificateDetail, defaultCertificate, bookmarkDetail, filterBookmarks, canBookmark, BOOKMARK_FILTER_FROM,
  loadFailure, findStatus, neighborTab } from './browser-panel-view.js';
import { mayTakeFocus, usePromptFocus } from './focus-policy.js';
import { IS_MAC } from './app-shortcuts.js';

const api = window.edith;

function TabStrip({ view, onError }) {
  return <div className="browser-tabs" role="tablist" aria-label="Browser tabs">
    {view.tabs.map(tab => {
      const label = tabLabel(tab);
      const selected = tab.id === view.activeTabId;
      // A middle click closes a tab, as in other browsers (and does not start autoscroll).
      return <div key={tab.id} className={`browser-tab${selected ? ' selected' : ''}`} data-tab-id={tab.id}
        onMouseDown={event => { if (event.button === 1) event.preventDefault(); }}
        onAuxClick={event => { if (event.button === 1) { event.preventDefault(); api.browser.close(tab.id).catch(onError); } }}>
        <button type="button" role="tab" aria-selected={selected} className="browser-tab-open" title={tab.agent ? `${label} — Wingman is working here` : label}
          onClick={() => api.browser.activate(tab.id).catch(onError)}>
          {tab.dialog || tab.certificate || tab.handoff?.waiting ? <span className="browser-tab-alert" title={tab.dialog ? 'This page is waiting for an answer' : tab.certificate ? 'This site is waiting for you to choose a certificate' : 'Wingman needs you in this tab'}>!</span>
            : tab.loading ? <span className="spinner" aria-hidden="true" /> : tab.agent ? <span className="browser-agent-dot" aria-hidden="true" /> : null}
          <span className="browser-tab-title">{label}</span>
        </button>
        <button type="button" className="icon-button browser-tab-close" aria-label={`Close ${label}`} title="Close tab"
          onClick={() => api.browser.close(tab.id).catch(onError)}>×</button>
      </div>;
    })}
    <button type="button" id="browser-new-tab" className="icon-button" aria-label="New tab" title="New tab"
      onClick={() => api.browser.open('').catch(onError)}><Icon name="plus" size={15} /></button>
  </div>;
}

// The address bar follows the shown tab, except while it is being edited.
// It suggests the bookmarks as the user types.
function AddressBar({ tab, bookmarks, focusRequest, onError }) {
  const [text, setText] = useState(addressOf(tab));
  const [editing, setEditing] = useState(false);
  const field = useRef(null);
  const url = tab?.url ?? '';
  useEffect(() => { if (!editing) setText(addressOf(tab)); }, [url, tab?.id, editing]);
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
  // another field (a follow-up in the message box while Wingman opens a tab):
  // the rest of their keys must not become a search in Wingman's tab.
  useEffect(() => {
    if (tab && !addressOf(tab) && !tab.loading && mayTakeFocus(document.activeElement, { ownField: field.current })) field.current?.focus();
  }, [tab?.id]);
  const go = event => {
    event.preventDefault();
    const address = text.trim();
    if (!address) return;
    field.current?.blur();
    (tab ? api.browser.navigate(tab.id, address) : api.browser.open(address)).catch(onError);
  };
  const security = securityOf(url);
  return <form className="browser-address" onSubmit={go} role="search">
    {security !== 'none' && <span className={`browser-security ${security}`} title={security === 'secure' ? 'Secure connection (HTTPS)' : 'Not secure: this page is not encrypted'}>
      <Icon name={security === 'secure' ? 'lock' : 'globe'} size={13} /><span className="sr-only">{security === 'secure' ? 'Secure connection' : 'Not secure'}</span>
    </span>}
    <input ref={field} id="browser-address" type="text" inputMode="url" spellCheck={false} autoComplete="off" maxLength={4096} list="browser-suggestions"
      aria-label="Web address or search" placeholder="Search or enter an address" value={text}
      onChange={event => setText(event.target.value)}
      onFocus={event => { setEditing(true); event.target.select(); }}
      onBlur={() => setEditing(false)}
      onKeyDown={event => { if (event.key === 'Escape') { setText(addressOf(tab)); event.currentTarget.blur(); } }} />
    <datalist id="browser-suggestions">
      {bookmarks.slice(0, 50).map(bookmark => <option key={bookmark.id} value={bookmark.url} label={bookmark.title} />)}
    </datalist>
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
  return <div className="browser-find" role="search">
    <input ref={field} type="text" aria-label="Find in page" placeholder="Find in page" maxLength={200} value={text} spellCheck={false}
      onChange={event => { setText(event.target.value); search(event.target.value, false); }}
      onKeyDown={event => {
        if (event.key === 'Enter') { event.preventDefault(); if (text) search(text, true, !event.shiftKey); }
        else if (event.key === 'Escape') { event.preventDefault(); onClose(); }
      }} />
    <span className="browser-find-status" role="status">{status}</span>
    <button type="button" className="icon-button browser-find-previous" aria-label="Previous match" title="Previous match (Shift+Enter)" disabled={!text} onClick={() => search(text, true, false)}><Icon name="chevron" size={16} /></button>
    <button type="button" className="icon-button" aria-label="Next match" title="Next match (Enter)" disabled={!text} onClick={() => search(text, true, true)}><Icon name="chevron" size={16} /></button>
    <button type="button" className="icon-button" aria-label="Close find" title="Close (Escape)" onClick={onClose}>×</button>
  </div>;
}

// A page that could not be loaded: what went wrong, and a way to try again.
// The page itself is out of view meanwhile (the main process holds it back).
function LoadFailed({ tab, onError }) {
  const { title, detail } = loadFailure(tab.failed);
  return <div className="browser-failed" role="alert">
    <Icon name="globe" size={28} />
    <h2>{title}</h2>
    <p>{detail}</p>
    {tab.failed.url && <p className="browser-failed-address">{tab.failed.url}</p>}
    <button type="button" className="primary-button small-button" onClick={() => api.browser.reload(tab.id).catch(onError)}>Try again</button>
  </div>;
}

// A page's alert, confirm or prompt, answered here instead of in a native
// window. The page waits until it is answered (by the user, or by Wingman).
// Focus follows the prompt rule (focus-policy.js): someone typing elsewhere
// keeps the keyboard, or it goes to the card where keys answer nothing, and
// OK accepts nothing for a moment after the question appears.
function PageDialog({ tab, onError }) {
  const { dialog } = tab;
  const [text, setText] = useState(dialog.defaultText);
  const card = useRef(null);
  const primary = useRef(null);
  const field = useRef(null);
  const armed = usePromptFocus(`${tab.id}:${dialog.message}`, card, dialog.type === 'prompt' ? field : primary);
  const answer = accept => api.browser.answerDialog(tab.id, accept, dialog.type === 'prompt' && accept ? text : null).catch(onError);
  return <form ref={card} tabIndex={-1} className="browser-dialog" role="alertdialog" aria-label="The page asks" onSubmit={event => { event.preventDefault(); if (armed) answer(true); }}
    onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); answer(dialog.type === 'alert'); } }}>
    <p className="browser-dialog-origin">{hostOf(tab.url) || 'This page'} says</p>
    <p className="browser-dialog-message">{dialog.message || '(no message)'}</p>
    {dialog.type === 'prompt' && <input ref={field} type="text" aria-label="Your answer" maxLength={2000} value={text} onChange={event => setText(event.target.value)} />}
    <div className="browser-dialog-actions">
      {dialog.type !== 'alert' && <button type="button" className="outline-button small-button" onClick={() => answer(false)}>Cancel</button>}
      <button ref={primary} type="submit" className="primary-button small-button" aria-disabled={!armed}>OK</button>
    </div>
  </form>;
}

// A site asks for a client certificate: a smart card's, or one installed on
// this computer. Only the user chooses; the computer then asks for a card's
// PIN in its own window, which Wingman never sees. A certificate is never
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
  return <form ref={card} tabIndex={-1} className="browser-dialog browser-certificate" role="alertdialog" aria-label="Choose a certificate" onSubmit={event => { event.preventDefault(); if (armed) answer(selected); }}>
    <p className="browser-dialog-origin">{certificate.site || 'This site'} asks for a certificate to identify you</p>
    <div className="browser-certificate-list" role="radiogroup" aria-label="Your certificates">
      {certificate.choices.map((choice, index) => <label key={index} className={`browser-certificate-choice${choice.expired ? ' expired' : ''}`}>
        <input type="radio" name={`certificate-${certificate.id}`} checked={selected === index} onChange={() => setSelected(index)} />
        <span className="browser-certificate-text">
          <span className="browser-certificate-name">{choice.name}</span>
          <span className="browser-certificate-detail">{certificateDetail(choice)}</span>
        </span>
      </label>)}
    </div>
    <p className="browser-certificate-note">For a smart card, your computer asks for the card's PIN in its own window. Wingman never sees the PIN and cannot choose for you.</p>
    <div className="browser-dialog-actions">
      <button type="button" className="outline-button small-button" title="The site is not sent a certificate. It will not ask again until Wingman restarts." onClick={() => answer(null)}>Continue without one</button>
      <button ref={primary} type="submit" className="primary-button small-button" aria-disabled={!armed}>Use this certificate</button>
    </div>
  </form>;
}

// Wingman handed this tab to the user (show with a reason, or waiting for
// them): what it needs, and the buttons that hand the tab back.
function Handoff({ tab, onError }) {
  const { handoff } = tab;
  const answer = done => api.browser.handoff(tab.id, done).catch(onError);
  return <div className="browser-handoff" role="alert">
    <p className="browser-handoff-text"><strong>Wingman needs you:</strong> {handoff.reason}</p>
    <div className="browser-handoff-actions">
      {handoff.waiting && <button type="button" className="outline-button small-button" onClick={() => answer(false)}>I can't do this</button>}
      <button type="button" className="primary-button small-button" onClick={() => answer(true)}>{handoff.waiting ? 'Done, continue' : 'OK'}</button>
    </div>
  </div>;
}

function Downloads({ downloads, onError }) {
  const [hidden, setHidden] = useState('');
  const latest = downloads[0];
  if (!latest || hidden === latest.id) return null;
  return <div className="browser-downloads" role="status">
    <span className="browser-download-name">{downloadLabel(latest)}</span>
    {latest.state === 'completed' && <button type="button" className="text-button small-button" onClick={() => api.browser.showDownload(latest.id).catch(onError)}>Show in folder</button>}
    <button type="button" className="icon-button" aria-label="Dismiss" onClick={() => setHidden(latest.id)}>×</button>
  </div>;
}

// The pages saved for later: by the user (the star) or by Wingman (the
// browser tool's bookmark). A title comes from a page or the model, so each
// row also says where it leads. onOpened() after one was opened.
function Bookmarks({ bookmarks, onOpened, onError }) {
  const [filter, setFilter] = useState('');
  if (!bookmarks.length) return <p className="browser-bookmarks-note">No bookmarks yet. Press the star to save the page you are on, or ask Wingman to bookmark a site.</p>;
  const shown = filterBookmarks(bookmarks, filter);
  return <>
    {bookmarks.length >= BOOKMARK_FILTER_FROM && <SearchField value={filter} onChange={setFilter} label="Find a bookmark" placeholder="Find a bookmark" maxLength={200} />}
    <ul className="browser-bookmark-list">
      {shown.map(bookmark => <li key={bookmark.id} className="browser-bookmark" data-bookmark-id={bookmark.id}>
        <button type="button" className="browser-bookmark-open" title={bookmark.url} onClick={() => api.browser.openBookmark(bookmark.id).then(onOpened, onError)}>
          <span className="browser-bookmark-title">{bookmark.title}</span>
          <span className="browser-bookmark-detail">{bookmarkDetail(bookmark)}</span>
        </button>
        {bookmark.byAgent && <span className="tag" title="Wingman saved this page">Wingman</span>}
        <button type="button" className="icon-button browser-bookmark-remove" aria-label={`Remove the bookmark ${bookmark.title}`} title="Remove bookmark"
          onClick={() => api.browser.removeBookmark(bookmark.id).catch(onError)}>×</button>
      </li>)}
    </ul>
    {!shown.length && <p className="browser-bookmarks-note">No bookmark matches.</p>}
  </>;
}

// A chat hidden behind a side pane (the browser or an artifact) waits on
// the user. waiting: { chatId, text } or null.
export function WaitingBar({ waiting, onShowChat }) {
  if (!waiting) return null;
  return <div className="browser-waiting-bar" role="alert">
    <span>{waiting.text}</span>
    <button type="button" className="primary-button small-button" onClick={() => onShowChat(waiting.chatId)}>Show the chat</button>
  </div>;
}

// The window's toast (a problem, the new text size) while a side pane has
// the whole place: the toast's own spot is in the main pane, which is not
// displayed then. A bar in the flow of the panel, above the page: the page
// is a native view and would cover anything drawn over it.
export function ToastBar({ text, onDismiss }) {
  if (!text) return null;
  return <div className="browser-toast-bar" role="alert">
    <span>{text}</span>
    <button type="button" className="icon-button" onClick={onDismiss} aria-label="Dismiss">×</button>
  </div>;
}

// solo: the browser has the whole pane (the chat is hidden behind it).
// waiting: { chatId, text } while a chat hidden that way waits on the user;
// onShowChat(chatId) brings that chat back into view.
// toast, onDismissToast: the window's toast while solo (ToastBar).
// shortcut: { action, count }, a browser key pressed while a page had the
// keyboard (new-tab, reopen, find, next-tab, previous-tab); findResult: the
// latest browser-find event ({ tab, active, matches }).
export const BrowserPanel = memo(function BrowserPanel({ view, bookmarks = [], solo, canSplit, wide, focusAddress, shortcut = null, findResult = null, waiting = null, toast = '',
  onDismissToast, onShowChat, onWide, onClose, onError }) {
  const stage = useRef(null);
  // What is open under the toolbar: 'bookmarks', 'more' (the options) or nothing.
  const [drawer, setDrawer] = useState(null);
  // Find in page: open or not, and how many times it was asked for (focus).
  const [finding, setFinding] = useState(false);
  const [findRequest, setFindRequest] = useState(0);
  const toggleDrawer = name => () => setDrawer(value => (value === name ? null : name));
  const tab = view.tabs.find(item => item.id === view.activeTabId) ?? null;
  const openFind = () => { setFinding(true); setFindRequest(value => value + 1); };
  // The browser's own keys: in a page they arrive as shortcut events, in the
  // panel as key presses (Ctrl, or Cmd on a Mac).
  const runShortcut = action => {
    if (action === 'new-tab') api.browser.open('').catch(onError);
    else if (action === 'reopen') api.browser.reopen().catch(onError);
    else if (action === 'find') { if (tab && !tab.failed) openFind(); }
    else if (action === 'next-tab' || action === 'previous-tab') {
      const next = neighborTab(view, action === 'next-tab' ? 1 : -1);
      if (next) api.browser.activate(next).catch(onError);
    }
  };
  // Only a key pressed while the panel is shown: the app keeps the count, so
  // the one the panel mounts with is left over from an earlier showing.
  const shortcutCount = shortcut?.count;
  const shownShortcut = useRef(shortcutCount);
  useEffect(() => {
    if (shortcutCount === shownShortcut.current) return;
    shownShortcut.current = shortcutCount;
    runShortcut(shortcut.action);
  }, [shortcutCount]);
  const onPanelKey = event => {
    const command = IS_MAC ? event.metaKey : event.ctrlKey && !event.metaKey;
    if (!command || event.altKey) return;
    const key = event.key.toLowerCase();
    const action = key === 'f' && !event.shiftKey ? 'find' : key === 't' ? (event.shiftKey ? 'reopen' : 'new-tab')
      : key === 'pagedown' ? 'next-tab' : key === 'pageup' ? 'previous-tab' : null;
    if (!action) return;
    event.preventDefault();
    runShortcut(action);
  };
  const covered = useStage(stage, Boolean(tab), api.browser.setBounds);
  const act = name => () => { if (tab) api.browser[name](tab.id).catch(onError); };
  const saved = Boolean(tab?.bookmark);
  const toggleBookmark = () => (saved ? api.browser.removeBookmark(tab.bookmark) : api.browser.addBookmark(tab.id)).catch(onError);
  return <section id="browser-panel" className="browser-panel" aria-label="Wingman's browser" onKeyDown={onPanelKey}>
    <header className="browser-head">
      <TabStrip view={view} onError={onError} />
      <div className="browser-head-actions">
        {canSplit && <button type="button" className="icon-button" onClick={onWide} aria-pressed={wide}
          aria-label={wide ? 'Show the chat beside the browser' : 'Give the browser the whole pane'} title={wide ? 'Show the chat beside the browser' : 'Hide the chat'}><Icon name="panel" size={16} /></button>}
        <button type="button" id="browser-close" className="icon-button" onClick={onClose} aria-label={solo ? 'Back to the chat' : 'Close the browser panel'}
          title={solo ? 'Back to the chat (tabs stay open)' : 'Close the panel (tabs stay open)'}>×</button>
      </div>
    </header>
    <div className="browser-toolbar">
      <button type="button" className="icon-button" onClick={act('back')} disabled={!tab?.canGoBack} aria-label="Back" title="Back"><Icon name="back" size={16} /></button>
      <button type="button" className="icon-button browser-forward" onClick={act('forward')} disabled={!tab?.canGoForward} aria-label="Forward" title="Forward"><Icon name="arrow" size={16} /></button>
      <button type="button" className="icon-button" onClick={act(tab?.loading ? 'stop' : 'reload')} disabled={!tab} aria-label={tab?.loading ? 'Stop loading' : 'Reload'} title={tab?.loading ? 'Stop loading' : 'Reload'}>
        <Icon name={tab?.loading ? 'stop' : 'reload'} size={16} /></button>
      <AddressBar tab={tab} bookmarks={bookmarks} focusRequest={focusAddress} onError={onError} />
      <button type="button" id="browser-find-toggle" className="icon-button" onClick={() => (finding ? setFinding(false) : openFind())} disabled={!tab || Boolean(tab.failed)}
        aria-pressed={finding} aria-label="Find in page" title={`Find in page (${IS_MAC ? 'Cmd' : 'Ctrl'}+F)`}><Icon name="search" size={15} /></button>
      <button type="button" id="browser-bookmark" className="icon-button browser-star" onClick={toggleBookmark} disabled={!canBookmark(tab)} aria-pressed={saved}
        aria-label={saved ? 'Remove this page from bookmarks' : 'Bookmark this page'} title={saved ? 'Bookmarked. Press to remove it' : 'Bookmark this page'}><Icon name="star" size={16} /></button>
      <button type="button" id="browser-bookmarks-toggle" className="icon-button" onClick={toggleDrawer('bookmarks')} aria-expanded={drawer === 'bookmarks'} aria-controls="browser-bookmarks" aria-label="Bookmarks" title="Bookmarks"><Icon name="bookmarks" size={16} /></button>
      <button type="button" className="icon-button" onClick={toggleDrawer('more')} aria-expanded={drawer === 'more'} aria-controls="browser-more" aria-label="Browser options" title="Browser options"><Icon name="settings" size={15} /></button>
    </div>
    {drawer === 'bookmarks' && <div id="browser-bookmarks" className="browser-bookmarks" role="region" aria-label="Bookmarks">
      <Bookmarks bookmarks={bookmarks} onOpened={() => setDrawer(null)} onError={onError} />
    </div>}
    {drawer === 'more' && <div id="browser-more" className="browser-more">
      <p>Sign-ins are kept in Wingman's own browser profile on this computer. Wingman works in these tabs with you: the model sees a page's content when Wingman reads that page, and is never given your cookies or what a password field holds. Clearing browsing data keeps your bookmarks.</p>
      <ConfirmButton confirmLabel="Sign out of every site?" onConfirm={() => api.browser.clearData().then(() => setDrawer(null), onError)}>Clear browsing data</ConfirmButton>
    </div>}
    {finding && tab && !tab.failed && <FindBar key={tab.id} tab={tab} result={findResult} request={findRequest} onClose={() => setFinding(false)} onError={onError} />}
    <ToastBar text={toast} onDismiss={onDismissToast} />
    <WaitingBar waiting={waiting} onShowChat={onShowChat} />
    {tab?.dialog && <PageDialog key={`${tab.id}:${tab.dialog.message}`} tab={tab} onError={onError} />}
    {tab?.certificate && <CertificatePrompt key={`${tab.id}:${tab.certificate.id}`} tab={tab} onError={onError} />}
    {tab?.handoff && <Handoff key={tab.id} tab={tab} onError={onError} />}
    {tab?.agent && !tab.handoff?.waiting && <div className="browser-agent-bar" role="status"><span className="browser-agent-dot" aria-hidden="true" />Wingman is working in this tab. You can still click and type.</div>}
    {tab
      ? <div ref={stage} id="browser-stage" className="browser-stage">
        {tab.failed ? <LoadFailed tab={tab} onError={onError} />
          : <p className="browser-stage-note">{covered ? 'The page is hidden while something is open over it.' : tab.crashed ? 'This page stopped working. Reload it to continue.' : ''}</p>}
      </div>
      : <div className="browser-empty">
        <Icon name="globe" size={30} />
        <h2>Wingman's browser</h2>
        <p>Open a site and sign in once; Wingman can then work there for you, and you can watch or take over at any time. Enter an address above, or ask Wingman to open a page.</p>
        {bookmarks.length > 0 && drawer !== 'bookmarks' && <div className="browser-empty-bookmarks" role="region" aria-label="Bookmarks">
          <Bookmarks bookmarks={bookmarks} onOpened={() => {}} onError={onError} />
        </div>}
      </div>}
    <Downloads downloads={view.downloads} onError={onError} />
  </section>;
});
