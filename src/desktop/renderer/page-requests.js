// What a page is asked to show when it opens: Settings on a tab, the Bots
// page on one bot or task or on its Upcoming view, the Memory and Help pages
// on one item, History with its search taking the
// keyboard, and for the chat a message to compose, a file to attach or a
// search match to reveal. Each request is { ..., nonce } and lasts one visit.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLoader, useStableCallback } from './ui.jsx';
import { orion } from './bots-view.js';
import { settingsTab } from './settings-tabs.js';
import { USAGE_SETTINGS_TAB, SCHEDULE_PLACE } from './nav-view.js';

const api = window.orion;
const DEFAULT_PREFERENCES = { autoDoneDays: 7, showUsage: false, modelDone: true, theme: 'system' };

const warningList = value => (Array.isArray(value) ? value.filter(item => typeof item === 'string') : []);

// page: what the window shows (useWorkspaceLayout); openPage shows a page;
// closeSidebarIfNarrow makes room for it; storeRef: the chat store, current.
export function usePageRequests({ page, report, openPage, closeSidebarIfNarrow, storeRef }) {
  const config = useLoader(api.getSettings);
  const appearance = useLoader(api.preferences);
  const zoom = useLoader(api.textSize);
  const loads = useMemo(() => ({ config, appearance, zoom }), [config, appearance, zoom]);
  const { data: settings, reload: readSettings } = config;
  const { data: preferences } = appearance;
  const { data: textSize, setData: setTextSize } = zoom;
  const [settingsError, setSettingsError] = useState('');
  const [pendingSettings, setPendingSettings] = useState([]);
  const [settingsSaved, setSettingsSaved] = useState(false);
  useEffect(() => {
    if (!settingsSaved || pendingSettings.length) return;
    const timer = setTimeout(() => setSettingsSaved(false), 2500);
    return () => clearTimeout(timer);
  }, [settingsSaved, pendingSettings]);
  const [settingsTarget, setSettingsTarget] = useState({ tab: 'general' });
  const setSettingsTab = useCallback((tab, anchor) => setSettingsTarget(previous => ({ tab: tab ?? previous.tab, anchor })), []);
  // Problems in the settings file (#756): from the settings Orion read
  // last, or from a chat's request that found them. The sidebar marks Settings.
  const [configWarnings, setConfigWarnings] = useState([]);
  useEffect(() => { if (settings) setConfigWarnings(warningList(settings.configWarnings)); }, [settings]);
  const [composeRequest, setComposeRequest] = useState(null);
  const [revealRequest, setRevealRequest] = useState(null); // { chatId, query, nonce }: a chat opened from History's search, shown at its match
  const [attachRequest, setAttachRequest] = useState(null);
  const newBotDraft = useRef(null); // Only this window, never an existing profile or a duplicate.
  const [botFocus, setBotFocus] = useState(null); // { view, target, section, fromList, nonce }
  const [memoryFocus, setMemoryFocus] = useState(null); // { name, nonce }: the Memory page, on one memory
  const [helpRequest, setHelpRequest] = useState(null); // { topic, query, nonce }: the Help page, on a topic or search
  const [historySearch, setHistorySearch] = useState(0); // changes when History's search should take the keyboard

  // navigate(place) opens a place in the main area (useWorkspaceLayout).
  // navigate('settings', tab, anchor) opens a Settings section; without one, the last
  // tab shown. Until setup is done Settings opens on Models (providers).
  // Usage, a page before Orion 27, is Settings, Usage; Schedule is the
  // Bots page's Upcoming view.
  const navigate = useCallback(async (requested, requestedTab, anchor) => {
    if (requested === SCHEDULE_PLACE) { showBots(null, 'upcoming'); return; }
    if (requested === 'bots') { showBots(null); return; }
    const [target, tab] = requested === 'usage' ? ['settings', USAGE_SETTINGS_TAB] : [requested, requestedTab];
    openPage(target);
    closeSidebarIfNarrow();
    if (target !== 'settings') return;
    setSettingsTab(tab ?? (storeRef.current.setupRequired ? 'models' : undefined), anchor);
    setSettingsError('');
    setSettingsSaved(false);
    return readSettings();
  }, [readSettings]);
  // A request can finish after the user leaves. Name the original section
  // without recording the field, its value or a service error in Activity.
  const saveFailed = useStableCallback((tab, edit, error) => {
    // Writes within a group finish in order. Let a newer edit speak for
    // these fields only if it replaces all of them. Keys have no preview.
    const index = pendingSettings.indexOf(edit);
    if (index >= 0 && pendingSettings.slice(index + 1).some(next =>
      next.group === edit.group && edit.fields.every(key => Object.hasOwn(next.preview, key)))) return;
    const label = settingsTab(tab)?.[1];
    if (page !== 'settings') report(new Error(`A change didn’t save. Try again in Settings${label ? ' → ' + label : ''}.`));
    else setSettingsError(`${label && tab !== settingsTarget.tab ? label + ' · ' : ''}${error?.message || 'Unable to save this change.'}`);
  });
  // Overlay edits in submission order until their own replies arrive.
  // A rejected edit then reveals only that field's last saved value.
  const commit = useStableCallback(async (group, values) => {
    const preview = { ...values };
    delete preview.searchKey; // Never keep credentials with the pending edits.
    const edit = { group, preview, fields: Object.keys(values) };
    setPendingSettings(pending => [...pending, edit]);
    setSettingsError('');
    try {
      if (group === 'preferences') appearance.setData(await api.setPreferences(values));
      else if (group === 'textSize') setTextSize(await api.setTextSize(values.size));
      else config.setData(await api.saveSettings(values));
      setSettingsSaved(true);
      return true;
    } catch (error) { saveFailed(settingsTarget.tab, edit, error); return false; }
    finally { setPendingSettings(pending => pending.filter(item => item !== edit)); }
  });
  const saveSettings = useCallback(values => commit('settings', values), [commit]);
  const savePreferences = useCallback(values => commit('preferences', values), [commit]);
  const chooseTextSize = useCallback(size => commit('textSize', { size }), [commit]);
  const displayed = useMemo(() => {
    const views = { settings, preferences: preferences ?? DEFAULT_PREFERENCES, textSize };
    for (const { group, preview } of pendingSettings) views[group] = { ...views[group], ...preview };
    return views;
  }, [settings, preferences, textSize, pendingSettings]);

  // The bot may have just opened, before the active id reaches the window.
  const compose = useCallback((text, { chatId = storeRef.current.selectedChatId, append = false } = {}) => {
    if (!chatId) return;
    setComposeRequest({ chatId, text, append });
    openPage('chat');
  }, []);
  const consumeCompose = useCallback(request => setComposeRequest(current => current === request ? null : current), []);
  // query: the words a History search found the chat by; it opens at them.
  const revealIn = useCallback((chatId, query) => setRevealRequest(query ? { chatId, query, nonce: Date.now() } : null), []);
  const consumeReveal = useCallback(nonce => setRevealRequest(current => (current?.nonce === nonce ? null : current)), []);
  const requestAttach = useCallback(chatId => setAttachRequest({ chatId, nonce: Date.now() }), []);

  // Select the list and its row together. Reopening the same notification
  // after browsing elsewhere must reveal its task again.
  const showBots = useStableCallback((target, view = 'all', section) => {
    closeSidebarIfNarrow();
    if (target === 'new' && page === 'bots' && botFocus?.target === target) return;
    const editing = botFocus?.section || botFocus?.target === 'new';
    const fromList = page === 'bots' && (editing ? botFocus.fromList : botFocus?.view ?? 'all');
    const fromSettings = page === 'settings' || Boolean(editing && botFocus.fromSettings);
    const draft = target === 'new' ? newBotDraft : null;
    setBotFocus({ target, view, section, fromList, fromSettings, draft, nonce: Date.now() });
    openPage('bots');
  });
  const showMemory = useCallback(name => { setMemoryFocus({ name, nonce: Date.now() }); navigate('memory'); }, []);
  // The Help page, on a topic (an id from its list) or searching for words.
  const showHelp = useCallback((topic = null, query = '') => { setHelpRequest({ topic, query, nonce: Date.now() }); navigate('help'); }, []);
  // History, with its search taking the keyboard.
  const searchHistory = useCallback(() => { navigate('history'); setHistorySearch(Date.now()); }, []);

  // A focus request applies to one visit of its page.
  useEffect(() => { if (page !== 'bots') setBotFocus(null); }, [page]);
  useEffect(() => { if (page !== 'help') setHelpRequest(null); }, [page]);
  useEffect(() => { if (page !== 'memory') setMemoryFocus(null); }, [page]);
  // /help and /docs in the shown chat open Help instead of filling the
  // conversation. /schedule opens Tasks for the selected bot.
  useEffect(() => api.chats.onEvent(event => {
    if (event?.type === 'config-warnings') { setConfigWarnings(warningList(event.warnings)); return; }
    if (event?.type === 'open-schedule' && event.chatId === storeRef.current.selectedChatId) {
      const selected = storeRef.current.list.find(item => item.id === event.chatId);
      showBots(selected?.botId ?? orion.id, 'all', 'tasks');
      return;
    }
    if (event?.type !== 'open-help' || event.chatId !== storeRef.current.selectedChatId) return;
    showHelp(typeof event.topic === 'string' ? event.topic : null, typeof event.query === 'string' ? event.query.slice(0, 100) : '');
  }), []);

  return {
    navigate, loads, displayed, settingsError, settingsSaved, configWarnings, saving: pendingSettings.length > 0,
    settingsTarget, setSettingsTab, saveSettings, savePreferences, setTextSize, chooseTextSize,
    composeRequest, compose, consumeCompose, revealRequest, revealIn, consumeReveal, attachRequest, requestAttach,
    botFocus, showBots, memoryFocus, showMemory, helpRequest, showHelp, historySearch, searchHistory,
  };
}
