import React, { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Icon, IconButton } from './Icons.jsx';
import { BotAvatar, BotOwner, SpeakingBot } from './BotAvatar.jsx';
import { botPresence, taskCountText, orion } from './bots-view.js';
import { SidebarOpener } from './Sidebar.jsx';
import { Composer } from './Composer.jsx';
import { PromptCard } from './ApprovalCard.jsx';
import { Greeting, Welcome } from './Welcome.jsx';
import { BotBar } from './BotChat.jsx';
import { Message } from './Message.jsx';
import { Turn, Spinner } from './Turn.jsx';
import { Markdown } from './Markdown.jsx';
import { SidePanel, SIDE_CLOSE_MS } from './SidePanel.jsx';
import { ErrorBoundary } from './ErrorBoundary.jsx';
import { BRAND } from './brand.js';
import { chatStatusView, chatTitle, canSettle, pendingRestore, livePhase } from './chat-store.js';
import { mayTakeFocus } from './focus-policy.js';
import { sentMessages } from './composer-input.js';
import { conversationMarkdown } from './copy-markdown.js';
import { copyText } from './clipboard.js';
import { Button, useChange, useCopied, useMenu, usePreferences, RenameField, onMenuKeys, MenuItem } from './ui.jsx';
import { DeleteChatPrompt } from './Dialogs.jsx';
import { ModelPicker } from './ModelPicker.jsx';
import { showsModelPicker } from './model-picker-view.js';
import { useChatActions } from './chat-actions.js';
import { withShortcut } from '../shortcuts.js';
import { IS_MAC } from './app-shortcuts.js';
import { findAnchor, scrollToAnchor, followsAfterScroll } from './scroll-anchor.js';
import { searchWords, bestMatch, revealMatch, highlightFor } from './history-search.js';

const PLAN_MARKS = { pending: '○', in_progress: '◐', done: '✓', blocked: '!' };
// After Stop, how long to wait before offering to force quit.
const STUCK_STOP_MS = 10_000;
// How close to the bottom counts as "at the bottom" for following output.
const FOLLOW_SLACK_PX = 80;

// Shown when a stop has not finished: the agent may be stuck in a tool or
// request that ignores cancellation.
function StuckStop({ phase, busy, onForceQuit }) {
  const [stuck, setStuck] = useState(false);
  const stopping = busy && phase === 'Stopping';
  useEffect(() => {
    setStuck(false);
    if (!stopping) return undefined;
    const timer = setTimeout(() => setStuck(true), STUCK_STOP_MS);
    return () => clearTimeout(timer);
  }, [stopping]);
  if (!stuck) return null;
  return <div className="force-quit wrap-row subtext" role="alert">
    <span>Stopping is taking longer than expected.</span>
    <Button variant="danger" small onClick={onForceQuit}>Force quit Orion</Button>
  </div>;
}

// The model's checklist for a multi-step task, kept above the composer so
// progress stays visible while the conversation scrolls. Once the chat is
// idle with every step done, the reply has reported it and the panel goes.
function PlanPanel({ plan, busy }) {
  const [open, setOpen] = useState(true);
  if (!plan.length) return null;
  const done = plan.filter(item => item.status === 'done').length;
  if (!busy && done === plan.length) return null;
  return <section id="plan" aria-label="Plan">
    <button type="button" className="plan-head hstack" aria-expanded={open} onClick={() => setOpen(value => !value)}>
      <Icon name="chevron" size={14} /> Plan <span>{done} of {plan.length} done</span>
    </button>
    {open && <ol className="plan-items">
      {plan.map((item, index) => <li key={index} className={`plan-item subtext plan-${item.status}`}>
        <span className="plan-mark" aria-label={String(item.status).replace('_', ' ')}>{PLAN_MARKS[item.status] ?? '•'}</span>{item.text}
      </li>)}
    </ol>}
  </section>;
}

// The conversation. Memoized on the chat's groups and turns, so a change
// elsewhere (the sidebar, the composer) does not re-render it; inside, only
// the active turn gets the changing phase.
const NO_ENTRIES = [];

// A notice in the middle of a run (a correction, an approved plan) splits
// its reply in two. Only the last part is the running one and carries the
// run's outcome, time and usage; an earlier part shows as finished work.
// Kept per group so a memoized Turn sees the same object while it is unchanged.
const earlierParts = new WeakMap();
function earlierPart(group, turn) {
  if (!earlierParts.has(group)) {
    earlierParts.set(group, { startedAt: group.entries[0].at, finishedAt: group.entries.at(-1).at, replayed: turn?.replayed === true });
  }
  return earlierParts.get(group);
}

// Show the latest messages immediately when switching bots. Fill earlier
// rows in small batches, reserving their usual offscreen height so the scroll
// anchor keeps its index. Searching or scrolling back needs the whole list.
function useFirstMessage(count, latest) {
  const [start, setStart] = useState(() => latest && count > 80 ? count - 32 : 0);
  const first = latest && count > start ? start : 0;
  useEffect(() => {
    if (!start) return;
    const timer = setTimeout(() => setStart(Math.max(0, first - 72)), 12);
    return () => clearTimeout(timer);
  }, [start, first]);
  return first;
}

// onRetry: Try again on the last message, when it is a failed request and
// the chat is idle (null otherwise). onHelp: opens a Help topic.
const Conversation = memo(function Conversation({ groups, latest, turns, currentTurn, phase, phaseSince, needsUser, reasoning, onLearnedAction, onRevealFile, onOpenArtifact, author, onRetry, onHelp }) {
  const first = useFirstMessage(groups.length, latest);
  // A run that has produced nothing yet still shows its live status.
  const waitingTurn = currentTurn && turns[currentTurn] && !turns[currentTurn].finishedAt &&
    !groups.some(group => group.turnId === currentTurn) ? turns[currentTurn] : null;
  const lastPart = new Map();
  groups.forEach((group, index) => { if (group.turnId) lastPart.set(group.turnId, index); });
  return <div id="messages" role="group" aria-label="Messages">
    {groups.map((group, index) => {
      if (index < first) return <div key={`earlier-${index}`} className="earlier-message" aria-hidden="true" />;
      if (!group.turnId) return <Message key={group.entry.id} entry={group.entry} onLearnedAction={onLearnedAction} author={author}
        onRetry={index === groups.length - 1 ? onRetry : null} onHelp={onHelp} />;
      const turn = lastPart.get(group.turnId) !== index ? earlierPart(group, turns[group.turnId])
        : turns[group.turnId] ?? { startedAt: group.entries[0].at, finishedAt: group.entries[0].at };
      const active = group.turnId === currentTurn && !turn.finishedAt;
      return <Turn key={`${group.turnId}-${group.entries[0].id}`} entries={group.entries} turn={turn}
        needsUser={active && needsUser} phase={active ? phase : null} phaseSince={active ? phaseSince : 0} showReasoning={reasoning} author={author} onRevealFile={onRevealFile} onOpenArtifact={onOpenArtifact} />;
    })}
    {waitingTurn && <Turn key={`${currentTurn}-waiting`} entries={NO_ENTRIES} turn={waitingTurn} needsUser={needsUser} phase={phase} phaseSince={phaseSince} showReasoning={reasoning} author={author} />}
  </div>;
});

// A follow-up sent while the task runs, until Orion reads it: it then joins
// the conversation as the user's message. If the task stops first, its text
// goes back to the message box. A note the user handed back with a browser
// tab while the chat was idle (next, #848) waits for their next message
// instead, and is shown as the plain text it is.
// reader: who reads it (a bot's name in the chat with that bot).
function QueuedFollowUp({ followUp, reader = BRAND }) {
  if (!followUp) return null;
  return <div className="queued-follow-up">
    <article className="message message-user message-queued" aria-label="Queued follow-up">
      {followUp.next
        ? <p className="queued-label hstack" role="status">Queued · {reader} reads this with your next message</p>
        : <p className="queued-label hstack" role="status"><Spinner />Queued · {reader} reads this before its next step</p>}
      {followUp.next ? <div className="message-content queued-note">{followUp.text}</div> : <Markdown text={followUp.text} />}
    </article>
  </div>;
}

// The unfinished task the next message continues, over the message box, with
// a way to start a new task instead (/task new).
function ContinuingChip({ continuation, onNewTask }) {
  if (!continuation) return null;
  return <div className="continuing-chip hstack" role="status">
    <span className="continuing-text" title={continuation.objective}>Continuing: {continuation.objective}</span>
    <button type="button" className="link-button" onClick={onNewTask}>Start a new task instead</button>
  </div>;
}

// A chat opened from History's search scrolls to the message with the most
// of the searched words and highlights them for a while. A resumed
// conversation arrives a moment after its chat opens, so this waits for the
// messages to stop arriving (and gives up after REVEAL_WAIT_MS).
const REVEAL_SETTLE_MS = 150;
const REVEAL_WAIT_MS = 10_000;
const REVEAL_HIGHLIGHT_MS = 6_000;
function useSearchReveal(request, groups, conversation, { onReveal, onDone }) {
  useEffect(() => {
    if (!request) return undefined;
    const expire = setTimeout(() => onDone(request.nonce), REVEAL_WAIT_MS);
    return () => clearTimeout(expire);
  }, [request]);
  useEffect(() => {
    if (!request) return undefined;
    const timer = setTimeout(() => {
      const scroller = conversation.current;
      const list = scroller?.querySelector('#messages');
      if (!list?.children.length) return;
      const words = searchWords(request.query);
      const index = bestMatch([...list.children].map(item => item.textContent), words);
      onDone(request.nonce);
      if (index < 0) return;
      onReveal();
      const shown = revealMatch(scroller, list, index, words);
      if (!shown) return;
      requestAnimationFrame(() => requestAnimationFrame(shown.release));
      highlightFor(shown.ranges, REVEAL_HIGHLIGHT_MS);
    }, REVEAL_SETTLE_MS);
    return () => clearTimeout(timer);
  }, [request, groups]);
}

// Which providers this chat's requests use (balancing, a provider off after
// a usage limit), refreshed when its model or the provider list changes.
function useRouting(chatId, selection, providers) {
  const [routing, setRouting] = useState(null);
  const key = selection ? `${selection.providerId}|${selection.model}` : '';
  useEffect(() => {
    if (!chatId) return undefined;
    let live = true;
    window.orion.chats.routing(chatId).then(value => { if (live) setRouting(value); }, () => { if (live) setRouting(null); });
    return () => { live = false; };
  }, [chatId, key, providers]);
  return routing;
}

// The model picker in the message box (board M4): hidden only while the one
// provider's full model list has one model (model-picker-view.js).
function ComposerModel({ summary, providers, busy, unknownWindow, onUse, onManage, onSetWindow, onError }) {
  const routing = useRouting(summary?.id, summary?.selection, providers);
  if (!showsModelPicker(providers)) return null;
  return <ModelPicker view={providers} selection={summary?.selection} routing={routing} busy={busy} unknownWindow={unknownWindow}
    onUse={(providerId, model) => onUse(providerId, model, summary?.id)} onError={onError} onManage={onManage} onSetWindow={onSetWindow} />;
}

// The header's "⋯" menu (board M4): Copy conversation, Pin, Rename,
// Activity and diagnostics, Usage and Delete. A bot's chat has no Pin,
// Rename or Delete: it stays with the bot.
function ChatMenu({ bot, summary, busy, usage, showUsage, activityOpen, conversation, onKeep, onRename, onToggleActivity, onOpenUsage, onDelete, onError }) {
  const { open, setOpen, root, trigger, act, close } = useMenu();
  const [copied, setCopied] = useCopied();
  const actions = useChatActions();
  const kept = summary?.kept === true;
  const copy = () => {
    const value = conversation();
    if (!value) { close(); onError(new Error('There are no messages to copy yet.')); return; }
    copyText(value).then(() => setCopied('Copied'), onError);
  };
  return <div className="chat-menu-root" ref={root}>
    <IconButton ref={trigger} id="chat-menu-toggle" icon="more" size={18} label="More bot actions" title="More actions"
      aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(value => !value)} />
    {open && <div className="header-menu" role="menu" aria-label="Bot actions" onKeyDown={onMenuKeys}>
      <MenuItem id="copy-conversation" autoFocus onClick={copy}>
        <Icon name={copied ? 'check' : 'copy'} size={16} /><span>{copied ? 'Copied' : 'Copy messages'}</span></MenuItem>
      <MenuItem onClick={act(actions.newBot)}><Icon name="bot" size={16} />New bot</MenuItem>
      {bot && !bot.runsDisabled && <MenuItem disabled={bot.lastStatus === 'running'} onClick={act(() => actions.runBot(bot.id))}>
        <Icon name="play" size={16} />Run instructions now</MenuItem>}
      {bot && <MenuItem onClick={act(() => actions.manageBot(bot.id, 'notebook'))}><Icon name="library" size={16} />Notebook</MenuItem>}
      <MenuItem onClick={act(() => actions.manageBot((bot ?? orion).id, 'skills'))}><Icon name="layers" size={16} />Skills</MenuItem>
      <MenuItem onClick={act(() => actions.manageBot((bot ?? orion).id, 'memory'))}><Icon name="memory" size={16} />Memory</MenuItem>
      {!bot && <MenuItem id="keep-conversation" role="menuitemcheckbox" aria-checked={kept}
        disabled={busy || !summary?.sessionId} onClick={act(() => onKeep(!kept))}>
        <Icon name="pin" size={16} /><span>{kept ? 'Unpin' : 'Pin'}<small>Protects these messages from automatic cleanup</small></span></MenuItem>}
      {!bot && <MenuItem id="rename-chat" onClick={act(onRename)}>
        <Icon name="pencil" size={16} /><span>Rename conversation</span></MenuItem>}
      <span className="header-menu-sep" role="separator" />
      <MenuItem id="activity-toggle" aria-controls="activity" aria-expanded={activityOpen}
        onClick={act(onToggleActivity)}><Icon name="pulse" size={16} /><span>Activity and diagnostics</span></MenuItem>
      <MenuItem id="usage-item" onClick={act(onOpenUsage)}>
        <Icon name="chart" size={16} /><span>Usage{showUsage && usage && <small>{usage} in this session</small>}</span></MenuItem>
      {bot && <MenuItem className="header-menu-item bot-bar-close" disabled={busy} onClick={act(() => actions.closeChat(summary.id))}>
        <Icon name="chat" size={16} /><span>End session<small>The bot keeps your messages and reports.</small></span></MenuItem>}
      {!bot && <>
        <span className="header-menu-sep" role="separator" />
        <MenuItem id="delete-chat" className="header-menu-item danger" disabled={busy} onClick={act(onDelete)}>
          <Icon name="trash" size={16} /><span>Delete…</span></MenuItem>
      </>}
    </div>}
  </div>;
}

// The chat's header (boards M2, M4): its title and state; Done (hidden
// while it works, and in a bot's chat: it stays with the bot), Browser,
// Files when the chat has documents, the "⋯" menu, and Stop while it works.
// Every control has a visible label or an accessible name of its own.
// bot: the chat is the one with this bot. conversation(): the conversation
// as Markdown, for Copy conversation. artifacts: how many documents this
// chat has; artifactOpen: the panel shows one.
function ChatHeader({ title, summary, bot, profile, presence, busy, usage, activityOpen, browserOpen, artifacts, artifactOpen, conversation,
  onKeep, onSettle, onRename, onDelete, onToggleActivity, onToggleBrowser, onToggleArtifacts, onOpenUsage, onStop, onCloseAdmin, onError }) {
  const status = chatStatusView(summary);
  const actions = useChatActions();
  const subtitle = presence.tone !== 'idle' ? presence.sub : bot ? bot.profileStatus || taskCountText(bot, 'Ready')
    : (summary?.sessionId || summary?.customTitle) && title !== profile.name ? title : 'Main bot';
  const settled = summary?.settled === true;
  const { showUsage } = usePreferences();
  const [renaming, setRenaming] = useState(false);
  return <header className="chat-header hstack">
    <SidebarOpener />
    <div className="chat-heading hstack">
      <button type="button" className="bot-identity" onClick={() => actions.manageBot(profile.id, 'appearance')}
        title="Change appearance" aria-label={`Change ${profile.name}’s appearance`}><BotAvatar id={profile.id} size={38} state={presence.state} /></button>
      {renaming
        ? <RenameField className="chat-rename header-rename" label="Conversation title" title={title} onDone={value => { setRenaming(false); if (value) onRename(value); }} />
        : <div className="bot-title"><h1 id="chat-title" title={profile.qualifiedName ?? profile.name}><BotOwner bot={profile} /></h1>
          {!status.label && subtitle && <span title={subtitle}>{subtitle}</span>}</div>}
      {status.label && <span className={`status-pill tone-${status.tone}`}>{status.label}</span>}
      {settled && <span className="status-pill tone-settled" title="Saved. Send a message to continue.">Done</span>}
      {summary?.admin === true && <span id="admin-session" className="admin-pill inline-row" title="PowerShell is running as administrator. Commands still ask before they run.">
        Admin session
        <button type="button" className="admin-close" onClick={onCloseAdmin} aria-label="Close admin session" title="Close admin session">×</button>
      </span>}
    </div>
    <div className="chat-tools hstack">
      {!bot && !settled && canSettle(summary) && <Button id="settle-chat" small className="settle-button inline-row" icon="check" onClick={() => onSettle(true)}
        title="Finish this task and save the conversation">Done</Button>}
      <button type="button" className="header-button header-new-bot" aria-label="New bot" title="New bot" onClick={actions.newBot}>
        <Icon name="plus" size={16} /><span>New bot</span></button>
      <button id="browser-toggle" type="button" className="header-button" onClick={onToggleBrowser} aria-pressed={browserOpen === true}
        aria-label="Browser" title={withShortcut("Watch the bot work on a site or sign in yourself", 'toggle-browser', { mac: IS_MAC })}>
        <Icon name="globe" size={19} /></button>
      <button id="artifact-toggle" type="button" className="header-button artifact-toggle" onClick={onToggleArtifacts} aria-pressed={artifactOpen === true}
        aria-label={artifacts ? `Files (${artifacts})` : 'Files'} title="Files from this bot">
        <Icon name="folder" size={19} />{artifacts > 0 && <span className="artifact-count" aria-hidden="true">{artifacts}</span>}</button>
      <BotBar bot={profile} onManage={section => actions.manageBot(profile.id, section)} />
      <ChatMenu bot={bot} summary={summary} busy={busy} usage={usage} showUsage={showUsage} activityOpen={activityOpen} conversation={conversation}
        onKeep={onKeep} onRename={() => setRenaming(true)} onToggleActivity={onToggleActivity} onOpenUsage={onOpenUsage} onDelete={onDelete} onError={onError} />
      <button id="stop" type="button" className="stop-button inline-row" onClick={onStop} hidden={!busy} title={withShortcut('Stop the task', 'stop', { mac: IS_MAC })}><Icon name="stop" size={14} /> Stop</button>
    </div>
  </header>;
}

// bot: set when this is the chat with one of the user's bots (bots view entry).
// Its controls act through the window's chat actions (chat-actions.js).
export const ChatView = memo(function ChatView({ chat, summary, bot = null, profiles, mainBot = orion, providers, overview, setupRequired, onGuidedSetup, tourOffer = null, activityOpen, browserOpen, artifactOpen, savedDraft, savedScroll,
  composeRequest, attachRequest, revealRequest = null }) {
  const actions = useChatActions();
  const conversation = useRef(null);
  const input = useRef(null);
  const following = useRef(savedScroll?.following ?? true);
  // The scroll position last seen, to tell the reader scrolling up from
  // content growing below.
  const lastTop = useRef(0);
  const messageList = () => conversation.current?.querySelector('#messages') ?? null;
  const pinToBottom = () => {
    const node = conversation.current;
    if (!node) return;
    node.scrollTop = node.scrollHeight;
    lastTop.current = node.scrollTop;
  };
  const [atBottom, setAtBottom] = useState(savedScroll?.following ?? true);
  const rememberScroll = node => actions.saveScroll(chat.id, following.current ? { following: true } :
    { following: false, top: node.scrollTop, anchor: findAnchor(node, messageList()) });
  // A follow-up handed back while this chat was not on screen is still owed
  // to its message box (a request to compose something else comes first).
  const [draft, setDraft] = useState(() => composeRequest ?? pendingRestore(chat));
  // A chat another Orion process is finishing: Stop works, input waits.
  const backgroundWork = summary?.background === true;
  const busy = chat.busy || backgroundWork;
  const waiting = Boolean(chat.prompt) || backgroundWork;
  const title = bot?.name || chatTitle(summary);
  const activeTurn = chat.currentTurn && chat.turns[chat.currentTurn] && !chat.turns[chat.currentTurn].finishedAt;
  // Stable per chat (ChatView is keyed by chat id), so the memoized conversation keeps its props.
  const onLearnedAction = useCallback((entry, action) => actions.learnedAction?.(chat.id, entry, action), [chat.id]);
  const onOpenArtifact = useCallback(id => actions.openArtifact?.(chat.id, id), [chat.id]);
  const onRevealFile = useCallback(fileId => actions.revealFile?.(chat.id, fileId), [chat.id]);
  // Try again repeats a failed task through /continue: the ordinary request
  // path, so its retries are the only ones (no second retry budget).
  const retry = useCallback(() => actions.submit(chat.id, '/continue', []).catch(error => actions.report(error, chat.id)), [chat.id]);
  const onHelp = useCallback(topic => actions.showHelp?.(topic), []);
  // Read when Copy conversation is clicked, not on every render.
  const groups = useRef(chat.groups);
  groups.current = chat.groups;
  const conversationText = useCallback(() => conversationMarkdown(groups.current, { author: bot?.name || BRAND }), [bot?.name]);
  // The side answer (/btw) slides away, then is discarded.
  const [closingSide, setClosingSide] = useState(null);
  const sideId = chat.side?.id ?? null;
  const closeSide = useCallback(() => {
    if (sideId === null) return;
    setClosingSide(sideId);
    setTimeout(() => actions.dismissSide(chat.id, sideId), SIDE_CLOSE_MS);
  }, [chat.id, sideId]);

  // Layout may have changed since the last scroll event. Record the actual
  // visible row when leaving, unless the full-width browser has hidden it.
  useLayoutEffect(() => () => {
    const node = conversation.current;
    if (node?.clientHeight) rememberScroll(node);
    actions.saveSelection(chat.id, input.current);
  }, []);

  // Restore this chat's scroll position (or follow its latest output).
  useLayoutEffect(() => {
    const node = conversation.current;
    if (!node) return undefined;
    if (following.current) { pinToBottom(); return undefined; }
    const release = scrollToAnchor(node, messageList(), savedScroll.anchor);
    if (!release) node.scrollTop = savedScroll.top ?? 0;
    lastTop.current = node.scrollTop;
    if (!release) return undefined;
    // Once the view has been drawn the item is on screen and stays laid out.
    let frame = requestAnimationFrame(() => { frame = requestAnimationFrame(release); });
    return () => { cancelAnimationFrame(frame); release(); };
  }, []);
  useEffect(() => {
    if (!chat.prompt) input.current?.focus();
    if (composeRequest) actions.consumeCompose(composeRequest);
    else if (chat.restoreInput) actions.inputRestored(chat.id, chat.restoreInput.nonce);
  }, []);
  // Keep scrolling with new output only while the reader is at the bottom.
  useLayoutEffect(() => { if (following.current) pinToBottom(); }, [chat.groups, chat.prompt, chat.plan, chat.followUp]);
  // The same when the conversation or its pane changes size without new
  // output: turns laid out as they come into view, the window resized.
  useEffect(() => {
    const node = conversation.current;
    if (!node) return undefined;
    const observer = new ResizeObserver(() => { if (following.current) pinToBottom(); });
    observer.observe(node);
    if (node.firstElementChild) observer.observe(node.firstElementChild);
    return () => observer.disconnect();
  }, []);
  useChange(chat.restoreInput, value => { if (value) { setDraft(value); actions.inputRestored(chat.id, value.nonce); } });
  useChange(composeRequest, value => { if (value) { setDraft(value); actions.consumeCompose(value); } });
  // A finished reply offers the message box focus; it is not taken from
  // another field the user is in (a chat being renamed, the address bar).
  useChange(chat.focusRequest, () => { if (mayTakeFocus(document.activeElement, { ownField: input.current })) input.current?.focus(); });
  useChange(chat.followRequest, () => { following.current = true; setAtBottom(true); });
  // Answering a prompt removes its card, which often had the keyboard, and
  // enables the message box again: the box gets focus back by the same rule,
  // so a follow-up can be typed without reaching for the mouse.
  useChange(Boolean(chat.prompt), shown => { if (!shown && mayTakeFocus(document.activeElement, { ownField: input.current })) input.current?.focus(); });
  useSearchReveal(revealRequest, chat.groups, conversation, {
    onReveal: () => { following.current = false; setAtBottom(false); },
    onDone: nonce => actions.consumeReveal(nonce),
  });

  const onScroll = event => {
    const node = event.currentTarget;
    const movedUp = node.scrollTop < lastTop.current - 1;
    lastTop.current = node.scrollTop;
    const bottom = followsAfterScroll({ following: following.current, movedUp, slack: FOLLOW_SLACK_PX,
      distance: node.scrollHeight - node.scrollTop - node.clientHeight });
    following.current = bottom;
    if (bottom !== atBottom) setAtBottom(bottom);
    rememberScroll(node);
  };
  const jumpToLatest = () => { following.current = true; setAtBottom(true); pinToBottom(); };
  const submit = (...args) => { following.current = true; setAtBottom(true); return actions.submit(chat.id, ...args); };
  const empty = !chat.entries.length && !busy && !waiting;
  const start = text => setDraft({ text, starter: true });
  // Up-arrow recall reads the sent messages when it is used (lazily, like
  // conversationText), not on every streamed frame.
  const entries = useRef(chat.entries);
  entries.current = chat.entries;
  const sentHistory = useCallback(() => sentMessages(entries.current), []);
  // Problems from this chat's controls go to this chat, also when another
  // chat is shown by the time they arrive.
  const report = useCallback(error => actions.report(error, chat.id), [chat.id]);
  // Paused while the user has one of this chat's browser tabs (#848).
  const phase = livePhase(chat.phase, summary, busy);
  const phaseText = phase === 'Ready' ? '' : phase;
  // Delete in the "⋯" menu asks first.
  const [deleting, setDeleting] = useState(false);
  const settled = summary?.settled === true;
  const profile = bot ?? mainBot;
  const presence = botPresence(profile, summary);

  return <main className="chat" aria-labelledby="chat-title">
    <ErrorBoundary area="chat-header">
    <ChatHeader title={title} summary={summary} bot={bot} profile={profile} presence={presence} busy={busy || waiting} usage={chat.sessionUsage} conversation={conversationText}
      activityOpen={activityOpen} browserOpen={browserOpen}
      artifacts={chat.artifacts.length} artifactOpen={artifactOpen} onToggleArtifacts={() => actions.toggleArtifacts?.(chat.id)}
      onKeep={value => actions.keep(chat.id, value)} onSettle={value => actions.settle(chat.id, value)} onRename={value => actions.rename(chat.id, value)}
      onDelete={() => setDeleting(true)} onToggleActivity={actions.toggleActivity} onToggleBrowser={actions.toggleBrowser} onOpenUsage={() => actions.navigate('usage')}
      onStop={() => actions.stop(chat.id)} onCloseAdmin={() => actions.closeAdmin(chat.id)} onError={report} />
    </ErrorBoundary>
    {deleting && <DeleteChatPrompt title={title} onCancel={() => setDeleting(false)} onDelete={() => { setDeleting(false); actions.deleteChat(chat.id); }} />}
    <div className={empty ? 'chat-body landing' : 'chat-body'}>
    <div id="conversation" ref={conversation} onScroll={onScroll} tabIndex={-1} aria-label="Messages">
      <div className="conversation-inner">
        {bot?.folderUnavailable && <div className="background-banner hstack" role="alert">
          <span>{bot.name} can’t open its working folder.</span>
          <Button small onClick={() => actions.manageBot(bot.id, 'computer')}>Check folder</Button>
        </div>}
        {summary?.background && <div className="background-banner hstack" role="status">
          <span className="spinner" aria-hidden="true" />
          <span>The bot is finishing work started before this window opened. The result will appear here. Select Stop to cancel.</span>
        </div>}
        {settled && !busy && <div className="done-banner hstack subtext" role="status">
          <span>This conversation is saved. Send a message to continue.</span>
        </div>}
        {setupRequired && <div className="setup-banner spread" role="alert">
          <span>Setup is not finished. Add a model provider to start.</span>
          <span className="setup-banner-actions">
            {onGuidedSetup && <Button id="setup-guided" small onClick={onGuidedSetup}>Set up step by step</Button>}
            <Button variant="primary" small onClick={() => actions.navigate('settings', 'models')}>Open Settings</Button>
          </span>
        </div>}
        {empty && <Greeting bot={bot} state={presence.state} />}
        {/* A reply that cannot be shown leaves the composer and the prompt working (#771). */}
        <ErrorBoundary area="conversation">
        <SpeakingBot.Provider value={bot?.id}>
        <Conversation key={chat.hydrated} latest={atBottom && !revealRequest}
          groups={chat.groups} turns={chat.turns} currentTurn={chat.currentTurn} phase={phase} phaseSince={chat.phaseSince} reasoning={chat.reasoning}
          needsUser={Boolean(chat.prompt || summary?.browserWait || summary?.browserPaused)} onLearnedAction={onLearnedAction} onRevealFile={onRevealFile} onOpenArtifact={onOpenArtifact} author={bot?.name}
          onRetry={busy || waiting ? null : retry} onHelp={onHelp} />
        </SpeakingBot.Provider>
        </ErrorBoundary>
        <QueuedFollowUp followUp={chat.followUp} reader={bot?.name} />
        {chat.prompt && <ErrorBoundary area="prompt"><PromptCard prompt={chat.prompt} onAnswer={value => actions.answer(chat.id, chat.prompt.id, value)}
          onCredential={value => actions.answerCredential(chat.id, chat.prompt.id, value)} /></ErrorBoundary>}
      </div>
    </div>
    <SidePanel key={sideId ?? 'none'} side={chat.side} closing={closingSide !== null && closingSide === sideId} onClose={closeSide} author={bot?.name} />
    <footer className="chat-footer">
      {!atBottom && <button type="button" className="jump-latest inline-row" onClick={jumpToLatest}><Icon name="chevron" size={14} /> Jump to latest</button>}
      <PlanPanel plan={chat.plan} busy={busy} />
      <StuckStop phase={chat.phase} busy={busy} onForceQuit={actions.forceQuit} />
      {/* Not a live region: the window's one (Announcer.jsx) says when a reply starts, needs an answer, ends or fails (#759). */}
      <div id="status" className={activeTurn || !phaseText ? 'sr-only' : 'status-line truncate'} aria-hidden={activeTurn ? 'true' : undefined}>{phaseText}</div>
      {!busy && !waiting && <ContinuingChip continuation={chat.continuation} onNewTask={() => actions.submit(chat.id, '/task new', []).catch(report)} />}
      <div className="composer-dock">
        <Composer key={chat.id} chatId={chat.id} busy={busy} waiting={waiting} answering={Boolean(chat.prompt)} commands={chat.commands} sentHistory={sentHistory} saved={savedDraft}
          onUnsent={(text, attached) => actions.restoreUnsent(chat.id, text, attached)}
          onDraft={value => actions.saveDraft(chat.id, value)} onSubmit={submit} onUpdate={text => actions.updateTask(chat.id, text)}
          onSide={question => actions.sideQuestion(chat.id, question)} sideOpen={sideId !== null} onCloseSide={closeSide}
          onStop={() => actions.stop(chat.id)} onError={report} draft={draft} attachRequest={attachRequest} inputRef={input}
          recipient={bot?.qualifiedName ? `@${bot.handle}` : bot?.name} botId={summary?.botId} profiles={profiles} done={settled}
          folder={{ directory: chat.meta?.directory, isDefault: chat.meta?.directory === bot?.workspace, ready: Boolean(chat.meta), onPick: () => actions.pickDirectory(chat.id),
            onClear: () => actions.clearDirectory(chat.id), onOpen: () => actions.openDirectory(chat.id) }}
          model={<ComposerModel summary={summary} providers={providers} busy={busy} unknownWindow={chat.unknownWindow} onUse={actions.useModel} onError={report}
            onManage={() => actions.navigate('settings', 'models')} onSetWindow={() => actions.navigate('settings', 'models')} />} />
      </div>
    </footer>
    {empty && <Welcome bot={bot} mainBot={mainBot} onTasks={() => actions.manageBot(mainBot.id, 'tasks')} overview={overview} tourOffer={setupRequired ? null : tourOffer} onStart={start}
      onNavigate={actions.navigate} onAttach={() => actions.attach(chat.id)} onOpenRun={actions.openRun} />}
    </div>
  </main>;
});
