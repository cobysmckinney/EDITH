// What the window does with chats: open, make, rename, mark Done (settle),
// pin, delete and close them, resume and manage saved conversations, run and teach bots, switch
// models, and everything the shown chat's controls ask for. The chat view
// reads the per-chat actions from ChatActionsContext (useChatActions); the
// sidebar and pages get the window's handlers as props.
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { MAIN_BOT } from './bot-appearance.js';
import { idleChatId, reusableChat } from './workspace-view.js';
import { chatTitle, undoShowsChat } from './chat-store.js';

const api = window.orion;

export const ChatActionsContext = createContext(null);
// The actions for the shown chat's controls (one object, one identity).
export const useChatActions = () => useContext(ChatActionsContext);

// How long "… is Done and in History" offers Undo.
const DONE_NOTICE_MS = 10_000;

// storeRef: the chat store, current. layout: useWorkspaceLayout's; pages:
// usePageRequests'. Only their stable functions are used.
export function useChatHandlers({ store, storeRef, dispatch, report, layout, pages, reloadBots, setProviders }) {
  const { beginVisit, showChat, openPage, closeSidebarIfNarrow } = layout;
  const { navigate, compose, showBots, showMemory } = pages;
  const drafts = useRef(new Map());
  const scrolls = useRef(new Map());
  const savedDraft = useCallback(chatId => {
    const draft = drafts.current.get(chatId);
    return draft?.text || draft?.attachments?.length ? draft : storeRef.current.chats[chatId]?.restoreInput ?? draft;
  }, [store.draftRevision]);
  const [workspacePrompt, setWorkspacePrompt] = useState(null); // { sessionId, query }: resuming it asks first
  // Discard only after a confirmed close, including a removed specialist.
  useEffect(() => {
    for (const map of [drafts.current, scrolls.current]) {
      for (const id of map.keys()) if (!store.chats[id]) map.delete(id);
    }
  }, [store.list]);

  // The composer went away before a send failed or files finished staging.
  // Deliver them to the right chat, including one already shown again.
  const restoreUnsent = useCallback((chatId, text, attachments = []) => {
    dispatch({ type: 'restore-unsent', chatId, text, attachments, nonce: Date.now() });
  }, []);
  const rename = useCallback((chatId, title) => { api.chats.rename(chatId, title).catch(error => report(error, chatId)); }, []);
  // "<title>" is Done and in History, with Undo (board M2): { chatId, title,
  // byOrion } or null. byOrion: Orion marked it Done (#748).
  const [doneNotice, setDoneNotice] = useState(null);
  useEffect(() => {
    if (!doneNotice) return undefined;
    const timer = setTimeout(() => setDoneNotice(null), DONE_NOTICE_MS);
    return () => clearTimeout(timer);
  }, [doneNotice]);
  // Done (settled true) moves the chat to History and Orion shows a new
  // chat, which the main process picks; false brings it back. From the
  // sidebar's menu and the chat's header.
  const settle = useCallback((chatId, settled) => {
    const summary = storeRef.current.list.find(item => item.id === chatId);
    api.chats.settle(chatId, settled)
      .then(() => setDoneNotice(settled ? { chatId, title: chatTitle(summary) } : null))
      .catch(error => report(error, chatId));
  }, []);
  // Only the user's own Done brings the item back into view on Undo,
  // and only if they haven't moved on while the change is saved.
  // Done made main show a new chat, so showing this one tells main too
  // (activate), or main would go on treating the new chat as shown (#996).
  const undoDone = useCallback(() => {
    const notice = doneNoticeRef.current;
    setDoneNotice(null);
    if (!notice) return;
    const stillHere = undoShowsChat(notice) ? beginVisit() : null;
    api.chats.settle(notice.chatId, false).then(() => { if (stillHere?.()) showChat(notice.chatId); }).catch(error => report(error, notice.chatId));
  }, []);
  const doneNoticeRef = useRef(null);
  doneNoticeRef.current = doneNotice;
  const dismissDone = useCallback(() => setDoneNotice(null), []);
  // Orion marked a chat Done after the user had seen it and left it.
  const showDoneByOrion = useCallback(({ chatId, title }) => setDoneNotice({ chatId, title, byOrion: true }), []);
  // Delete in the chat's menu, once its dialog has been confirmed.
  const deleteChat = useCallback(chatId => {
    return api.chats.delete(chatId).then(refreshSessions).catch(error => report(error, chatId));
  }, []);
  // From the sidebar and from a bot's chat.
  const closeChat = useCallback(chatId => {
    api.chats.close(chatId).catch(error => report(error, chatId));
  }, []);

  const refreshSessions = () => api.sessions().then(sessions => dispatch({ type: 'events', events: [{ type: 'sessions', sessions }], now: Date.now() }));
  // query: the words a History search found it by; the chat opens at them.
  const resume = useCallback(async (sessionId, here = false, query = '') => {
    const stillHere = beginVisit();
    const current = reusableChat(storeRef.current, savedDraft(storeRef.current.selectedChatId));
    try {
      const chatId = current ? (await api.chats.resume(current.id, sessionId, here)).chatId : (await api.chats.openSession(sessionId, here)).id;
      if (!stillHere()) return;
      setWorkspacePrompt(null);
      pages.revealIn(chatId, query);
      showChat(chatId, false);
      await refreshSessions();
    } catch (error) {
      // A session from another workspace asks before resuming here.
      if (!here && error.message.includes('different workspace')) {
        if (stillHere()) setWorkspacePrompt({ sessionId, query });
      } else report(error);
    }
  }, []);
  const openSession = useCallback(id => resume(id), []);
  const resumeFromHistory = useCallback((id, query, active) => {
    if (!active) return resume(id, false, query);
    pages.revealIn(active, query);
    showChat(active);
    closeSidebarIfNarrow();
  }, []);
  // Deleting runs as a command in an idle chat: the shown one if it is idle.
  const deleteSession = useCallback(async sessionId => {
    const chatId = idleChatId(storeRef.current);
    if (!chatId) { report(new Error('Finish or stop the running tasks before removing this item from History.')); return; }
    try { await api.chats.deleteSession(chatId, sessionId); await refreshSessions(); } catch (error) { report(error); }
  }, []);
  // History rows: a name, Keep, and words inside conversations.
  const renameSession = useCallback((sessionId, title) => api.renameSession(sessionId, title).then(refreshSessions).catch(report), []);
  const keepSession = useCallback((sessionId, kept) => api.keepSession(sessionId, kept).then(refreshSessions).catch(report), []);
  const searchSessions = useCallback(query => api.searchSessions(query), []);
  const cancelWorkspacePrompt = useCallback(() => setWorkspacePrompt(null), []);

  // Setup is done (Settings, Models or the first-run screens): the chat
  // starts. Resolves what ready() does ({ activeChatId }), or null when
  // setup was done already.
  const finishSetup = async () => {
    if (!storeRef.current.setupRequired) return null;
    dispatch({ type: 'setup-done' });
    openPage('chat');
    return api.ready();
  };
  // A chat's model (from its picker, or the shown chat from Settings), which
  // also becomes the default for new chats. During first-run setup there is
  // no chat yet: it sets the default and finishes setup.
  const switchModel = useCallback(async (providerId, modelId, chatId) => {
    const target = storeRef.current.setupRequired ? undefined : chatId ?? storeRef.current.selectedChatId ?? undefined;
    try { setProviders(await api.useModel(providerId, modelId, target)); await finishSetup(); } catch (error) { report(error, chatId); }
  }, []);
  // "Show reasoning in replies": shown at once; main owns the setting (#502)
  // and its reasoning-visible event confirms it, or the box goes back.
  const setReasoningVisible = useCallback((chatId, visible) => {
    dispatch({ type: 'reasoning', chatId, visible });
    api.chats.setReasoning(chatId, visible).catch(error => { dispatch({ type: 'reasoning', chatId, visible: !visible }); report(error, chatId); });
  }, []);

  // Orion reuses its current work. Only a specialist has a job id to
  // send to the bot service. Selecting it also delivers any new reports.
  const openBot = useCallback(async botId => {
    closeSidebarIfNarrow();
    const current = botId === MAIN_BOT && layout.currentMain();
    if (current) { showChat(current); return current; }
    const stillHere = beginVisit();
    try {
      const opened = botId === MAIN_BOT ? await api.chats.create() : await api.bots.chat(botId);
      if (!stillHere()) return null;
      showChat(opened.id, false);
      return opened.id;
    } catch (error) { report(error); return null; }
  }, []);
  // Teaching happens in the bot's own chat: open it with the request drafted.
  const teachBot = useCallback(async bot => {
    const chatId = await openBot(bot.id);
    if (chatId) compose(bot.teachPrompt, { chatId, append: true });
  }, []);
  const manageBot = useCallback((botId, section) => showBots(botId, 'all', section), []);
  const newBot = useCallback(() => showBots('new'), []);
  const runBot = useCallback(botId => { api.bots.action(botId, 'run').then(reloadBots, report); }, []);
  // A run on the welcome brief or a clicked notification: the bot's chat, or
  // the task's run, or else the task on the Bots page.
  const openRun = useCallback(({ bot, jobId, session }) => {
    if (bot) return openBot(jobId);
    if (session) return resume(session);
    if (typeof jobId === 'string' && jobId) return showBots(jobId, 'tasks');
    return navigate('schedule');
  }, []);
  useEffect(() => api.chats.onEvent(event => {
    if (event?.type === 'open-run') openRun({ bot: event.botId, jobId: event.botId || event.jobId, session: event.sessionId });
  }), []);
  // Settings, Bots and tasks: the instruction file opens for editing in the shown chat.
  const editGuidance = useCallback(() => {
    const chatId = storeRef.current.selectedChatId;
    if (!chatId) return;
    openPage('chat');
    api.chats.submit(chatId, '/agents edit').catch(error => report(error, chatId));
  }, []);

  // The shown chat's controls (ChatView), through ChatActionsContext.
  const chatActions = useMemo(() => ({
    submit: (...args) => api.chats.submit(...args),
    showHelp: topic => pages.showHelp(topic),
    updateTask: async (chatId, text) => {
      const state = await api.chats.taskState(chatId);
      if (!state.taskId || !(await api.chats.updateTask(chatId, state.taskId, text))) {
        throw new Error('Your follow-up did not reach the task (it may have just finished). It is back in the message box.');
      }
    },
    // A side question (/btw): its answer arrives as 'side' events. Closing
    // the panel discards the answer and stops a question still in flight.
    sideQuestion: (chatId, question) => api.chats.sideQuestion(chatId, question),
    dismissSide: (chatId, id) => {
      dispatch({ type: 'side-dismiss', chatId, id });
      api.chats.dismissSide(chatId, id).catch(() => { /* already answered or closed */ });
    },
    stop: chatId => { api.chats.cancel(chatId).catch(error => report(error, chatId)); },
    closeAdmin: chatId => { api.chats.closeAdmin(chatId).catch(error => report(error, chatId)); },
    setMode: (chatId, mode) => { api.chats.setMode(chatId, mode).catch(error => report(error, chatId)); },
    // The folder the chat works in; the main process shows the folder dialog.
    pickDirectory: chatId => { api.chats.pickDirectory(chatId).catch(error => report(error, chatId)); },
    openDirectory: chatId => { api.chats.openDirectory(chatId).catch(error => report(error, chatId)); },
    // "Show in folder" for a file a reply wrote (an id from its 'turn-files' event).
    revealFile: (chatId, fileId) => { api.chats.revealFile(chatId, fileId).catch(error => report(error, chatId)); },
    clearDirectory: chatId => { api.chats.clearDirectory(chatId).catch(error => report(error, chatId)); },
    settle, deleteChat, rename,
    answer: (chatId, requestId, value) => { api.chats.answer(chatId, requestId, value).catch(error => report(error, chatId)); },
    answerCredential: (chatId, requestId, value) => { api.chats.answerCredential(chatId, requestId, value).catch(error => report(error, chatId)); },
    keep: (chatId, kept) => api.chats.keep(chatId, kept).then(refreshSessions).catch(error => report(error, chatId)),
    forceQuit: () => api.forceQuit().catch(report),
    attach: pages.requestAttach,
    navigate, report, restoreUnsent, useModel: switchModel, openRun,
    // The chat with a bot: run the bot unattended, open its page, close the chat.
    runBot, manageBot, closeChat, newBot,
    toggleActivity: () => dispatch({ type: 'drawer' }),
    toggleBrowser: layout.toggleBrowser,
    // An artifact card: the document in the Files panel.
    openArtifact: layout.showArtifact,
    // The header's Files button (toggleArtifacts in workspace-layout.js).
    toggleArtifacts: layout.toggleArtifacts,
    saveDraft: (chatId, value) => drafts.current.set(chatId, value),
    saveSelection(chatId, field) {
      const draft = drafts.current.get(chatId);
      if (!draft?.text || draft.text !== field?.value) return;
      const selection = [field.selectionStart, field.selectionEnd, field.selectionDirection];
      drafts.current.set(chatId, { ...draft, selection, scrollTop: field.scrollTop });
    },
    saveScroll: (chatId, value) => scrolls.current.set(chatId, value),
    consumeCompose: pages.consumeCompose,
    consumeReveal: pages.consumeReveal,
    inputRestored: (chatId, nonce) => dispatch({ type: 'input-restored', chatId, nonce }),
    // View or Undo on a "learned" notice in a chat.
    // A bot's notebook update (kind 'notebook', name: the bot's id) opens
    // that bot's page, and Undo puts back the notebook it replaced (refused
    // once the notebook is no longer the one this notice produced). A saved
    // or suggested memory opens the Memory page on it, and Undo forgets it.
    learnedAction: async (chatId, entry, action) => {
      const notebook = entry.learned?.kind === 'notebook';
      const memory = entry.learned?.kind === 'memory';
      if (action === 'view') { if (notebook) showBots(entry.learned.name); else if (memory) showMemory(entry.learned.name); else navigate('skills'); return; }
      if (action !== 'undo' || !entry.learned?.undoable) return;
      try {
        if (notebook) { await api.bots.action(entry.learned.name, 'restore-notebook', entry.learned.version); reloadBots(); }
        else if (memory) await api.undoMemory(entry.learned.name, entry.learned.version);
        else await api.learning.undo(entry.learned.name, entry.learned.version);
        dispatch({ type: 'learned-undone', chatId, entryId: entry.id });
      } catch (error) { report(error, chatId); }
    },
  }), []);

  return {
    chatActions, restoreUnsent, doneNotice, undoDone, dismissDone, showDoneByOrion,
    savedDraft, savedScroll: chatId => scrolls.current.get(chatId),
    refreshSessions, resume, openSession, resumeFromHistory, deleteSession, renameSession, keepSession, searchSessions,
    workspacePrompt, cancelWorkspacePrompt, switchModel, finishSetup, setReasoningVisible,
    openBot, teachBot, manageBot, newBot, runBot, editGuidance,
  };
}
