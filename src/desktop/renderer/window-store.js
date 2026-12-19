// The window's chat store (chat-store.js) kept in step with the main
// process, the data the window loads for it, and how a problem is shown.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLoader } from './ui.jsx';
import { botRoster, welcomeSchedule } from './bots-view.js';
import { scheduleLoadError } from './schedule-view.js';
import { readStoredText, writeStoredText } from './stored-flag.js';
import { receiveEvents, hydrate, selectChat, localError, setReasoning, chatsNeedingSnapshot, snapshotTargets, markLearnedUndone, dismissSide, inputRestored, unsentInput,
  errorNeedsToast } from './chat-store.js';

const api = window.orion;
const TOAST_MS = 6000;

export function storeReducer(store, action) {
  switch (action.type) {
    case 'events': return receiveEvents(store, action.events, action.now);
    case 'hydrate': return hydrate(store, action.chatId, action.snapshot, action.now);
    case 'select': return selectChat(store, action.chatId);
    case 'error': return localError(store, action.chatId, action.text, action.now);
    case 'reasoning': return setReasoning(store, action.chatId, action.visible);
    case 'drawer': return { ...store, drawerOpen: action.open ?? !store.drawerOpen };
    case 'setup-done': return { ...store, setupRequired: false };
    case 'learned-undone': return markLearnedUndone(store, action.chatId, action.entryId);
    case 'side-dismiss': return dismissSide(store, action.chatId, action.id);
    case 'input-restored': return inputRestored(store, action.chatId, action.nonce);
    case 'restore-unsent': return unsentInput(store, action.chatId, action.text, action.nonce, action.attachments);
    default: return store;
  }
}

// Subscribes to every chat's events. Streamed text is batched to at most one
// store update per frame; any other event flushes the batch first, so events
// still apply in order.
export function useChatEvents(dispatch, setToast) {
  useEffect(() => {
    let queue = [], frame = 0;
    const flush = () => {
      cancelAnimationFrame(frame); frame = 0;
      if (!queue.length) return;
      const events = queue; queue = [];
      dispatch({ type: 'events', events, now: Date.now() });
    };
    const unsubscribe = api.chats.onEvent(event => {
      if (event?.type === 'transfer-closing') { setToast('Orion will close when the setup transfer finishes.'); return; }
      queue.push(event);
      if (event?.type === 'append') { if (!frame) frame = requestAnimationFrame(flush); return; }
      flush();
    });
    return () => { cancelAnimationFrame(frame); unsubscribe(); };
  }, []);
}

// Fetches the snapshot of every chat the store has not rebuilt yet (new
// chats, and all chats after a reload): the shown chat at once, then the
// others one at a time while the page is idle, so a start with many open
// chats shows the first one without waiting for the rest.
const IDLE_SNAPSHOT_MS = 2000;
// Runs `run` when the page is idle; returns a function that cancels it. The
// website's demo also runs in browsers without requestIdleCallback.
function whenIdle(run) {
  if (typeof requestIdleCallback !== 'function') { const timer = setTimeout(run, 50); return () => clearTimeout(timer); }
  const handle = requestIdleCallback(run, { timeout: IDLE_SNAPSHOT_MS });
  return () => cancelIdleCallback(handle);
}
// A chat whose snapshot fails is left for a while, then asked again; picking
// it asks at once.
const SNAPSHOT_RETRY_MS = 30_000;
function useFailedChats() {
  const [failed, setFailed] = useState(() => new Set());
  const mark = useCallback((chatId, isFailed) => setFailed(previous => {
    if (previous.has(chatId) === isFailed) return previous;
    const next = new Set(previous);
    if (isFailed) next.add(chatId); else next.delete(chatId);
    return next;
  }), []);
  return [failed, mark];
}
export function useSnapshots(store, dispatch) {
  const pending = useRef(new Set());
  const [failed, markFailed] = useFailedChats();
  const fetchSnapshot = chatId => {
    if (pending.current.has(chatId)) return;
    pending.current.add(chatId);
    api.chats.snapshot(chatId)
      .then(snapshot => dispatch({ type: 'hydrate', chatId, snapshot, now: Date.now() }))
      // Closed meanwhile (its status update removes it), or it did not answer.
      .catch(() => { markFailed(chatId, true); setTimeout(() => markFailed(chatId, false), SNAPSHOT_RETRY_MS); })
      .finally(() => pending.current.delete(chatId));
  };
  useEffect(() => { markFailed(store.selectedChatId, false); }, [store.selectedChatId]);
  const { shown, next } = snapshotTargets(chatsNeedingSnapshot(store), store.selectedChatId, failed);
  useEffect(() => { if (shown) fetchSnapshot(shown); }, [shown]);
  useEffect(() => (next ? whenIdle(() => fetchSnapshot(next)) : undefined), [next]);
}

// Bot actions name their own work even after a switch. App errors and
// failures for closed work go to Activity and a toast (localError), so
// an update failure can't become a message from an unrelated bot.
// A problem's toast stays until it is dismissed; a notice (setToast: text
// size and the like) goes away by itself (toastTimesOut).
export const toastTimesOut = kind => kind !== 'error';
export function useProblems(storeRef, dispatch) {
  const [shown, setShown] = useState({ text: '', kind: 'info' });
  const shownRef = useRef({ page: 'none', solo: false });
  const setToast = useCallback(text => setShown({ text: String(text ?? ''), kind: 'info' }), []);
  const report = useCallback((error, chatId) => {
    const text = error?.message || String(error);
    dispatch({ type: 'error', chatId, text, now: Date.now() });
    if (errorNeedsToast(storeRef.current, chatId, shownRef.current)) setShown({ text, kind: 'error' });
  }, []);
  const dismissToast = useCallback(() => setShown({ text: '', kind: 'info' }), []);
  useEffect(() => {
    if (!shown.text || !toastTimesOut(shown.kind)) return undefined;
    const timer = setTimeout(dismissToast, TOAST_MS);
    return () => clearTimeout(timer);
  }, [shown]);
  return { toast: shown.text, toastKind: shown.kind, setToast, dismissToast, report, shownRef };
}

const WELCOME_SINCE_KEY = 'orion.welcomeSince';
const readWelcomeSince = () => readStoredText(WELCOME_SINCE_KEY);
const writeWelcomeSince = value => writeStoredText(WELCOME_SINCE_KEY, value);

// The welcome brief, which lists the runs since the user last left this window.
export function useOverview(refresh, { entries, profiles }) {
  const [overviewSince, setOverviewSince] = useState(readWelcomeSince);
  useEffect(() => {
    const leave = () => writeWelcomeSince(new Date().toISOString());
    const back = () => setOverviewSince(readWelcomeSince());
    window.addEventListener('blur', leave);
    window.addEventListener('beforeunload', leave);
    window.addEventListener('focus', back);
    return () => { window.removeEventListener('blur', leave); window.removeEventListener('beforeunload', leave); window.removeEventListener('focus', back); };
  }, []);
  const { data, reload } = useLoader(api.overview, refresh, overviewSince);
  const overview = useMemo(() => data && { ...data, ...welcomeSchedule({ entries, profiles }, overviewSince) },
    [data, entries, profiles, overviewSince]);
  return { overview, reloadOverview: reload };
}

// A locked schedule returns empty lists with an error. A failed read must
// not turn a specialist into Orion or make its scheduled work disappear.
function useScheduleView(fetcher, refresh) {
  const request = useLoader(async () => {
    const view = await fetcher();
    const error = scheduleLoadError(view);
    if (error) throw new Error(error);
    return view;
  }, refresh);
  // A successful edit may also carry a failed follow-up read. Only retry
  // the view in that case. The edit itself has already been committed.
  return useMemo(() => ({ ...request,
    setData: view => scheduleLoadError(view) ? request.reload() : request.setData(view),
  }), [request]);
}

// Bots pinned in the sidebar, and the scheduled tasks listed with them
// (#757); each null until loaded. A bot's row opens the chat with that bot.
// reloadBots reads both again.
export function useBots(refresh) {
  const directory = useScheduleView(api.bots.view, refresh);
  const timetable = useScheduleView(api.schedule, refresh);
  const { data, reload } = directory;
  const { data: schedule, reload: reloadSchedule } = timetable;
  const tasks = Array.isArray(schedule?.jobs) ? schedule.jobs : null;
  const members = useMemo(() => botRoster(data, tasks), [data, tasks]);
  const roster = useMemo(() => ({ ...directory, ...members }), [directory, members]);
  const reloadBots = useCallback(() => Promise.all([reload(), reloadSchedule()]), [reload, reloadSchedule]);
  return { bots: roster.bots, mainBot: roster.mainBot, reloadBots, directory: roster, timetable };
}

// A model change or a finished run can change the active provider.
export function useProviders(report, model, refresh) {
  const { data: providers, setData: setProviders, error } = useLoader(api.providers, `${refresh}:${model ?? ''}`);
  useEffect(() => { if (error) report(error); }, [error, report]);
  return { providers, setProviders };
}
