// What the window does with chats: open, make, rename, mark Done (settle),
// pin, delete and close them, resume and manage saved conversations, run and teach bots, switch
// models, and everything the shown chat's controls ask for. The chat view
// reads the per-chat actions from ChatActionsContext (useChatActions); the
// sidebar and pages get the window's handlers as props.
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { idleChatId, reusableChat } from './workspace-view.js';
import { chatTitle, undoShowsChat } from './chat-store.js';

const api = window.wingman;

export const ChatActionsContext = createContext(null);
// The actions for the shown chat's controls (one object, one identity).
export const useChatActions = () => useContext(ChatActionsContext);

const focusMessageBox = () => requestAnimationFrame(() => document.getElementById('input')?.focus());
// How long "… is Done and in History" offers Undo.
const DONE_NOTICE_MS = 10_000;

// storeRef: the chat store, current. layout: useWorkspaceLayout's; pages:
// usePageRequests'. Only their stable functions are used.
export function useChatHandlers({ storeRef, dispatch, report, layout, pages, reloadBots, setProviders }) {
  const { showChat, openPage, closeSidebarIfNarrow } = layout;
  const { navigate, compose, showBots, showMemory } = pages;
  const drafts = useRef(new Map());
  const scrolls = useRef(new Map());
  const [workspacePrompt, setWorkspacePrompt] = useState(null); // { sessionId, query }: resuming it asks first
  const forget = chatId => { drafts.current.delete(chatId); scrolls.current.delete(chatId); };

  // A message that could not be sent after its chat's message box went
  // away (the user switched chats): its text goes back to that box when it
  // is next shown, and its attachments to the saved draft, unless the user
  // has typed or attached something there since.
  const restoreUnsent = useCallback((chatId, text, attachments = []) => {
    if (text) dispatch({ type: 'restore-unsent', chatId, text, nonce: Date.now() });
    const saved = drafts.current.get(chatId);
    if (attachments.length && !saved?.attachments?.length) drafts.current.set(chatId, { text: saved?.text ?? '', attachments });
  }, []);
  const newChat = useCallback(async () => {
    const current = reusableChat(storeRef.current);
    closeSidebarIfNarrow();
    // The shown chat is still empty: use it rather than open another.
    if (current) { showChat(current.id, false); focusMessageBox(); return; }
    try { const created = await api.chats.create(); showChat(created.id, false); }
    catch (error) { report(error); }
  }, []);
  const rename = useCallback((chatId, title) => { api.chats.rename(chatId, title).catch(report); }, []);
  // "<title>" is Done and in History, with Undo (board M2): { chatId, title,
  // byWingman } or null. byWingman: Wingman marked it Done (#748).
  const [doneNotice, setDoneNotice] = useState(null);
  useEffect(() => {
    if (!doneNotice) return undefined;
    const timer = setTimeout(() => setDoneNotice(null), DONE_NOTICE_MS);
    return () => clearTimeout(timer);
  }, [doneNotice]);
  // Done (settled true) moves the chat to History and Wingman shows a new
  // chat, which the main process picks; false brings it back. From the
  // sidebar's menu and the chat's header.
  const settle = useCallback((chatId, settled) => {
    const summary = storeRef.current.list.find(item => item.id === chatId);
    api.chats.settle(chatId, settled)
      .then(() => setDoneNotice(settled ? { chatId, title: chatTitle(summary) } : null))
      .catch(error => report(error, chatId));
  }, []);
  // Undo on the notice: the chat comes back to Chats, and is shown after
  // the user's own Done; after Done by Wingman the user stays where they are.
  // Done made main show a new chat, so showing this one tells main too
  // (activate), or main would go on treating the new chat as shown (#996).
  const undoDone = useCallback(() => {
    const notice = doneNoticeRef.current;
    setDoneNotice(null);
    if (!notice) return;
    api.chats.settle(notice.chatId, false).then(() => { if (undoShowsChat(notice)) showChat(notice.chatId); }).catch(report);
  }, []);
  const doneNoticeRef = useRef(null);
  doneNoticeRef.current = doneNotice;
  const dismissDone = useCallback(() => setDoneNotice(null), []);
  // Wingman marked a chat Done after the user had seen it and left it.
  const showDoneByWingman = useCallback(({ chatId, title }) => setDoneNotice({ chatId, title, byWingman: true }), []);
  // Pin from the sidebar's menu: first in Chats and never removed from History.
  const pin = useCallback((chatId, kept) => { api.chats.keep(chatId, kept).then(refreshSessions).catch(error => report(error, chatId)); }, []);
  // Delete in the chat's menu, once its dialog has been confirmed.
  const deleteChat = useCallback(chatId => {
    forget(chatId);
    return api.chats.delete(chatId).then(refreshSessions).catch(error => report(error, chatId));
  }, []);
  // From the sidebar and from a bot's chat.
  const closeChat = useCallback(chatId => {
    forget(chatId);
    api.chats.close(chatId).catch(report);
  }, []);

  const refreshSessions = () => api.sessions().then(sessions => dispatch({ type: 'events', events: [{ type: 'sessions', sessions }], now: Date.now() }));
  // query: the words a History search found it by; the chat opens at them.
  const resume = useCallback(async (sessionId, here = false, query = '') => {
    const current = reusableChat(storeRef.current);
    try {
      const chatId = current ? (await api.chats.resume(current.id, sessionId, here)).chatId : (await api.chats.openSession(sessionId, here)).id;
      setWorkspacePrompt(null);
      pages.revealIn(chatId, query);
      showChat(chatId, false);
      await refreshSessions();
    } catch (error) {
      // A session from another workspace asks before resuming here.
      if (!here && error.message.includes('different workspace')) setWorkspacePrompt({ sessionId, query });
      else report(error);
    }
  }, []);
  const openSession = useCallback(id => resume(id), []);
  const resumeFromHistory = useCallback((id, query) => resume(id, false, query), []);
  // Deleting runs as a command in an idle chat: the shown one if it is idle.
  const deleteSession = useCallback(async sessionId => {
    const chatId = idleChatId(storeRef.current);
    if (!chatId) { report(new Error('Finish or stop the running tasks first, then delete the conversation.')); return; }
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
    try { setProviders(await api.useModel(providerId, modelId, target)); await finishSetup(); } catch (error) { report(error); }
  }, []);
  // "Show reasoning in replies": shown at once; main owns the setting (#502)
  // and its reasoning-visible event confirms it, or the box goes back.
  const setReasoningVisible = useCallback((chatId, visible) => {
    dispatch({ type: 'reasoning', chatId, visible });
    api.chats.setReasoning(chatId, visible).catch(error => { dispatch({ type: 'reasoning', chatId, visible: !visible }); report(error); });
  }, []);

  // Shows the chat with a bot (its last conversation, or a new one).
  // Resolves the chat's id, or null when it could not be opened.
  const openBot = useCallback(async botId => {
    try {
      const opened = await api.bots.chat(botId);
      showChat(opened.id, false);
      closeSidebarIfNarrow();
      return opened.id;
    } catch (error) { report(error); return null; }
  }, []);
  // Teaching happens in the bot's own chat: open it with the request drafted.
  const teachBot = useCallback(async bot => { if (await openBot(bot.id)) compose(bot.teachPrompt); }, []);
  const manageBot = useCallback(botId => showBots(botId), []);
  const newBot = useCallback(() => showBots('new'), []);
  const runBot = useCallback(botId => { api.bots.action(botId, 'run').then(reloadBots, report); }, []);
  // A scheduled task's Run now, from its row in the sidebar.
  const runTask = useCallback(jobId => { api.scheduleAction(jobId, 'run').then(reloadBots, report); }, []);
  // A run on the welcome brief or a clicked notification: the bot's chat, or
  // the task's run, or else the task on the Bots page.
  const openRun = useCallback(run => (run.bot ? openBot(run.jobId) : run.session ? resume(run.session) : run.jobId ? showBots(run.jobId) : navigate('schedule')), []);
  useEffect(() => api.chats.onEvent(event => {
    if (event?.type !== 'open-run') return;
    if (event.botId) openBot(event.botId);
    else if (event.sessionId) resume(event.sessionId);
    else if (typeof event.jobId === 'string' && event.jobId) showBots(event.jobId);
    else navigate('schedule');
  }), []);
  // Settings, General: the instruction file opens for editing in the shown chat.
  const editGuidance = useCallback(() => {
    const chatId = storeRef.current.selectedChatId;
    if (!chatId) return;
    openPage('chat');
    api.chats.submit(chatId, '/agents edit').catch(error => report(error, chatId));
  }, []);

  // The shown chat's controls (ChatView), through ChatActionsContext.
  const chatActions = useMemo(() => ({
    submit: (chatId, text, attachmentIds) => api.chats.submit(chatId, text, attachmentIds),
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
    runBot, manageBot, closeChat,
    toggleActivity: () => dispatch({ type: 'drawer' }),
    toggleRdp: layout.toggleRdp,
    toggleBrowser: layout.toggleBrowser,
    // An artifact card: the document in the Files panel.
    openArtifact: layout.showArtifact,
    // The header's Files button (toggleArtifacts in workspace-layout.js).
    toggleArtifacts: layout.toggleArtifacts,
    saveDraft: (chatId, value) => drafts.current.set(chatId, value),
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
    chatActions, newChat, rename, settle, pin, closeChat, restoreUnsent, doneNotice, undoDone, dismissDone, showDoneByWingman,
    savedDraft: chatId => drafts.current.get(chatId), savedScroll: chatId => scrolls.current.get(chatId),
    refreshSessions, resume, openSession, resumeFromHistory, deleteSession, renameSession, keepSession, searchSessions,
    workspacePrompt, cancelWorkspacePrompt, switchModel, finishSetup, setReasoningVisible,
    openBot, teachBot, manageBot, newBot, runBot, runTask, editGuidance,
  };
}
