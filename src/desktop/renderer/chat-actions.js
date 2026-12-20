// What the window does with chats: open, make, rename, mark Done (settle),
// pin, delete and close them, resume and manage saved conversations, run and teach bots, switch
// models, and everything the shown chat's controls ask for. The chat view
// reads the per-chat actions from ChatActionsContext (useChatActions); the
// sidebar and pages get the window's handlers as props.
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { MAIN_BOT } from './bot-appearance.js';
import { reusableChat, reviewDraft, reviewDraftProblem } from './workspace-view.js';
import { chatTitle, undoShowsChat } from './chat-store.js';

const api = window.orion;

export const ChatActionsContext = createContext(null);
// The actions for the shown chat's controls (one object, one identity).
export const useChatActions = () => useContext(ChatActionsContext);

// How long the completed conversation notice offers Undo.
const DONE_NOTICE_MS = 10_000;

// storeRef: the chat store, current. layout: useWorkspaceLayout's; pages:
// usePageRequests'. Only their stable functions are used.
export function useChatHandlers({ store, storeRef, dispatch, report, setToast, layout, pages, reloadBots, setProviders }) {
  const { beginVisit, showChat, openPage, closeSidebarIfNarrow } = layout;
  const { navigate, compose, showBots, showMemory } = pages;
  const drafts = useRef(new Map());
  const scrolls = useRef(new Map());
  const savedDraft = useCallback(chatId => {
    const draft = drafts.current.get(chatId);
    return draft?.text || draft?.attachments?.length ? draft : storeRef.current.chats[chatId]?.restoreInput ?? draft;
  }, [store.draftRevision]);
  const [workspacePrompt, setWorkspacePrompt] = useState(null); // { sessionId }: resuming it asks first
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
  // "<title>" is Done, with Undo (board M2): { chatId, title,
  // byOrion } or null. byOrion: Orion marked it Done (#748).
  const [doneNotice, setDoneNotice] = useState(null);
  useEffect(() => {
    if (!doneNotice) return undefined;
    const timer = setTimeout(() => setDoneNotice(null), DONE_NOTICE_MS);
    return () => clearTimeout(timer);
  }, [doneNotice]);
  // Done (settled true) saves the conversation and Orion shows a new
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
    return api.chats.delete(chatId).catch(error => report(error, chatId));
  }, []);
  // From the sidebar and from a bot's chat.
  const closeChat = useCallback(chatId => {
    api.chats.close(chatId).catch(error => report(error, chatId));
  }, []);

  const resume = useCallback(async (sessionId, here = false) => {
    const stillHere = beginVisit();
    const current = reusableChat(storeRef.current, savedDraft(storeRef.current.selectedChatId));
    try {
      const chatId = current ? (await api.chats.resume(current.id, sessionId, here)).chatId : (await api.chats.openSession(sessionId, here)).id;
      if (!stillHere()) return;
      setWorkspacePrompt(null);
      showChat(chatId, false);
    } catch (error) {
      // A session from another workspace asks before resuming here.
      if (!here && error.message.includes('different workspace')) {
        if (stillHere()) setWorkspacePrompt({ sessionId });
      } else report(error);
    }
  }, []);
  const openSession = useCallback(id => resume(id), []);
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
  const openBot = useCallback(async (botId, { blank = false } = {}) => {
    closeSidebarIfNarrow();
    const current = botId === MAIN_BOT && (blank
      ? reusableChat(storeRef.current, savedDraft(storeRef.current.selectedChatId))?.id
      : layout.currentMain());
    if (current) { showChat(current); return current; }
    const stillHere = beginVisit();
    try {
      const opened = botId === MAIN_BOT ? await api.chats.create() : await api.bots.chat(botId);
      if (!stillHere()) return null;
      showChat(opened.id, false);
      return opened.id;
    } catch (error) { report(error); return null; }
  }, []);
  const openWork = useCallback(chatId => {
    closeSidebarIfNarrow();
    layout.showChatInView(chatId);
  }, []);
  const composeForBot = useCallback(async (botId, text) => {
    const chatId = await openBot(botId);
    if (chatId) compose(text, { chatId, append: true });
  }, []);
  // Orion can start a separate conversation. A specialist has just one,
  // which may still be restoring its previous task when openBot resolves.
  const [pendingReview, setPendingReview] = useState(null);
  const reviewRun = useCallback(async (item, started) => {
    const stillHere = beginVisit();
    const { sessionId } = await api.review.detail(item.id);
    if (!stillHere()) return;
    const chatId = await openBot(item.owner, { blank: true });
    if (chatId) setPendingReview({ chatId, stillHere: beginVisit(), text: reviewDraft(item.task, started, sessionId) });
  }, []);
  useEffect(() => {
    if (!pendingReview) return;
    const { chatId, stillHere, text } = pendingReview;
    if (!stillHere()) { setPendingReview(null); return; }
    const chat = store.chats[chatId];
    const summary = store.list.find(item => item.id === chatId);
    if (!chat?.hydrated || !summary?.ready || store.selectedChatId !== chatId) return;
    // Starting also reports 'working'. Wait for the restored continuation.
    if (summary.status === 'working' && !chat.busy && !summary.background) return;
    setPendingReview(null);
    const problem = reviewDraftProblem(chat, summary, savedDraft(chatId));
    if (problem) setToast(problem);
    else compose(text, { chatId });
  }, [pendingReview, store, savedDraft, layout.page]);
  const manageBot = useCallback((botId, section) => showBots(botId, section), []);
  const newBot = useCallback(() => showBots('new'), []);
  const runBot = useCallback(botId => { api.bots.action(botId, 'run').then(reloadBots, report); }, []);
  // A run on the welcome brief or a clicked notification: the bot's chat, or
  // the task's report, or the task in Orion's schedule.
  const openRun = useCallback(({ bot, jobId, session }) => {
    if (bot) return openBot(jobId);
    if (session) return resume(session);
    if (typeof jobId === 'string' && jobId) return showBots(null, 'tasks', jobId);
    return navigate('schedule');
  }, []);
  useEffect(() => api.chats.onEvent(event => {
    if (event?.type === 'open-run') openRun({ bot: event.botId, jobId: event.botId || event.jobId, session: event.sessionId });
  }), []);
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
    // The folder the chat works in; the main process shows the folder dialog.
    pickDirectory: chatId => { api.chats.pickDirectory(chatId).catch(error => report(error, chatId)); },
    openDirectory: chatId => { api.chats.openDirectory(chatId).catch(error => report(error, chatId)); },
    // "Show in folder" for a file a reply wrote (an id from its 'turn-files' event).
    revealFile: (chatId, fileId) => { api.chats.revealFile(chatId, fileId).catch(error => report(error, chatId)); },
    clearDirectory: chatId => { api.chats.clearDirectory(chatId).catch(error => report(error, chatId)); },
    settle, deleteChat, rename,
    answer: (chatId, requestId, value) => { api.chats.answer(chatId, requestId, value).catch(error => report(error, chatId)); },
    answerCredential: (chatId, requestId, value) => { api.chats.answerCredential(chatId, requestId, value).catch(error => report(error, chatId)); },
    keep: (chatId, kept) => api.chats.keep(chatId, kept).catch(error => report(error, chatId)),
    forceQuit: () => api.forceQuit().catch(report),
    attach: pages.requestAttach,
    navigate, report, restoreUnsent, useModel: switchModel, openRun,
    // The chat with a bot: run the bot unattended, open its page, close the chat.
    runBot, manageBot, closeChat, newBot,
    taskDraft: (botId, draft) => showBots(botId ?? MAIN_BOT, 'tasks', null, draft),
    briefDraft: (botId, text) => {
      const owner = botId ?? MAIN_BOT;
      const { selectedChatId, list } = storeRef.current;
      const current = list.find(item => item.id === selectedChatId);
      if (current && (current.botId ?? MAIN_BOT) === owner) compose(text, { chatId: current.id, append: true });
      else composeForBot(owner, text);
    },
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
    inputRestored: (chatId, nonce) => dispatch({ type: 'input-restored', chatId, nonce }),
    // View or Undo on a "learned" notice in a chat.
    // A bot's notebook update (kind 'notebook', name: the bot's id) opens
    // that bot's page, and Undo puts back the notebook it replaced (refused
    // once the notebook is no longer the one this notice produced). A saved
    // or suggested memory opens the Memory page on it, and Undo forgets it.
    learnedAction: async (chatId, entry, action) => {
      const notebook = entry.learned?.kind === 'notebook';
      const memory = entry.learned?.kind === 'memory';
      const chat = storeRef.current.list.find(item => item.id === chatId);
      if (!chat) return;
      const botId = Object.hasOwn(entry.learned, 'botId') ? entry.learned.botId : chat.botId ?? null;
      const owner = botId ?? MAIN_BOT;
      if (action === 'view') {
        if (notebook) showBots(entry.learned.name, 'notebook');
        else if (memory) showMemory(owner, entry.learned.name);
        else showBots(owner, 'skills');
        return;
      }
      if (action !== 'undo' || !entry.learned?.undoable) return;
      try {
        if (notebook) { await api.bots.action(entry.learned.name, 'restore-notebook', entry.learned.version); reloadBots(); }
        else if (memory) await api.undoMemory(botId, entry.learned.name, entry.learned.version);
        else await api.learning.undo(botId, entry.learned.name, entry.learned.version);
        dispatch({ type: 'learned-undone', chatId, entryId: entry.id });
      } catch (error) { report(error, chatId); }
    },
  }), []);

  return {
    chatActions, restoreUnsent, doneNotice, undoDone, dismissDone, showDoneByOrion,
    savedDraft, savedScroll: chatId => scrolls.current.get(chatId),
    resume, openSession,
    workspacePrompt, cancelWorkspacePrompt, switchModel, finishSetup, setReasoningVisible,
    openBot, composeForBot, reviewRun, manageBot, newBot, openWork, openRun,
  };
}
