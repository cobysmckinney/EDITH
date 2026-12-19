import { app, BrowserWindow, ipcMain, dialog, Menu, shell, clipboard, crashReporter, powerMonitor, powerSaveBlocker, net, utilityProcess, Notification, screen, session, Tray, nativeImage, nativeTheme } from 'electron';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { homedir } from 'node:os';
import { createAgent } from '../agent.js';
import { collectDebugPack, listDebugPacks, saveDebugPack, savedDebugPackText, setDebugStateProvider } from '../debug.js';
import { installCrashReporting, reportIncident, onIncidentSaved } from '../incidents.js';
import { keepRunningOnUncaughtErrors } from './uncaught-errors.js';
import { startScheduler, sendRunNotification, spawnJobProcess } from '../scheduler.js';
import { providerReachable } from '../provider-reachable.js';
import * as data from './data.js';
import { windowsAdminAvailable } from '../features/windows-admin.js';
import { machinePolicy } from '../machine-policy.js';
import * as learning from './learning-data.js';
import * as bots from './bots-data.js';
import { ownerOf } from '../bot-tasks.js';
import * as subagents from './subagents-data.js';
import { createSignInStart } from './autostart.js';
import { stageAttachmentsFromPaths, stageAttachmentFromBytes, unstageAttachment, MAX_ATTACHMENTS, MAX_ATTACHMENT_BYTES } from '../attachments.js';
import { listSessions, groupSessionsByConversation } from '../sessions.js';
import { installHistoryHandlers } from './history.js';
import { createPreferences } from './preferences.js';
import { createLaunchTimings } from './launch-timings.js';
import { saveConfigAsync, readSavedConfig, readTunables, guidanceSharingEnabled } from '../config.js';
import { BROWSER_PROFILE_DIR, CONFIG_DIR, OPEN_CHATS_PATH, PACKAGE_ROOT } from '../constants.js';
import { recordDiagnostic, RUN_ID } from '../diagnostics.js';
import { flushEventLog } from '../event-log.js';
import { flushLedger } from '../usage.js';
import { installRoot, registerThisRelease, releaseCommitOf, runningCommits } from '../update/versions.js';
import { adoptOwnProfile } from './profile.js';
import { BEFORE_ORION } from '../legacy-names.js';
import { attachLaunch, closeLaunch, markLaunchHealthy, noteLaunchAlive, takeUncleanExit, HEALTHY_AFTER_MS } from '../update/boot-guard.js';
import { pruneCrashDumps, startCrashDumps } from '../crash-dumps.js';
import { reportUncleanExit } from './unclean-exit.js';
import { createBackgroundRegistry } from './background.js';
import { machineRuntimeDirectory, prepareElectronRuntime, pruneElectronRuntimes, relaunchCommand } from './launch.js';
import { loadModelSdk } from '../api.js';
import { desktopSettingsSnapshot, desktopSettingsChanges, changesNeedIdleChats } from './settings.js';
import { withSearchKeyOwner } from '../search-key.js';
import { validateTaskCorrection, combineFollowUps, validateSideQuestion } from './task-update.js';
import { useClipboard } from '../clipboard.js';
import { pruneRetiredCuaFolders } from '../image-store.js';
import { readProviders } from '../providers.js';
import { routingView } from '../load-balancer.js';
import { createDesktopUI } from './ui.js';
import { createChatManager, createChatListStore } from './chats.js';
import { windowInFront } from './chats/model-done.js';
import { SESSION_ID_PATTERN } from './ids.js';
import { activityFields } from './activity-event.js';
import { createUpdateController, updateDownloads } from './updates.js';
import { saveRestartRestore, takeRestartRestore, restartWaitsMessage } from './restart-restore-store.js';
import { createTourStore } from './tour.js';
import { releaseNotesOf } from '../update/release.js';
import { createConnectionsController } from './connections.js';
import { createProvidersController, settingsGuards } from './providers-controller.js';
import { startFeatureBackground } from '../features/index.js';
import { trustSystemCertificates } from '../system-ca.js';
import { createRemoteDesktop, startControl } from './remote-desktop.js';
import { createBrowserManager, MAX_FIND_CHARS, MAX_HAND_BACK_NOTE_CHARS } from './browser-view.js';
import { hardenRendererProcesses } from './page-hardening.js';
import { isTabId } from '../browser/operations.js';
import { checkCertificateAnswer } from '../browser/client-certificates.js';
import { setBrowserHost, browserHost } from '../browser/host.js';
import { createArtifactManager } from './artifact-view.js';
import { requireArtifactFile, saveArtifactCopy } from './artifact-files.js';
import { setArtifactHost } from '../artifacts/host.js';
import { ARTIFACT_KINDS, artifactKindOf, opensInOwnApp } from '../artifacts/kinds.js';
import { ARTIFACT_ID } from '../artifacts/store.js';
import { CHANNEL_PREFIX, EVENT_CHANNEL, checkArguments } from './ipc/contract.js';
import { methodForChannel } from './ipc/index.js';
import { browserRunServer } from '../browser/run-channel.js';
import { createDictationController, microphonePermissions, workerEnvironment } from './dictation.js';
import { WORKER_PATH as DICTATION_WORKER } from '../dictation/transcriber.js';
import { isExistingDirectory } from '../workspace.js';
import { helpTopics, helpTopic, MAX_HELP_QUERY_CHARS } from '../help-topics.js';
import { createZoomStore, nextZoomLevel, scaleBounds, textSizeLevel, textSizeView, validPanelBounds } from './zoom.js';
import { applyTheme, windowBackground } from './theme.js';
import { contextMenuTemplate } from './context-menu.js';
import { createAttentionNotifier } from './attention.js';
import { closePromptOptions, closePromptAnswer, onCloseSetting } from './close-prompt.js';
import { createWindowStateStore } from './window-state.js';
import { APP_USER_MODEL_ID, ICON_ICO, ICON_PNG, STABLE_PNG_NAME, stableIconPath, refreshShortcuts, refreshMenuEntry, refreshLauncherCommands, refreshTerminalCommand, relaunchCommandLine, terminalCommandPath, terminalCommandText, addWingmanCommand, posixCommandPath } from './app-identity.js';
import { readEnv } from '../env-names.js';
import { isElectronExecutable } from '../launcher-executable.js';
import { notifyExecute } from '../notify.js';
import { createQuitTeardown, trackQuitRequests } from './quit-teardown.js';
import { HOST_CHECK_MS, closeOutcome, createHostCheck, createTrayIcon, firstCloseToTray, hasScheduledWork, hasTray, quitPromptOptions,
  createResidentClaim, startsHidden, trayExplanation, trayMenuTemplate, trayPlace } from './tray-host.js';
import { backgroundWanted, holdDaemon } from '../scheduler-daemon.js';
import { readJobs } from '../schedule.js';
import { coalesced } from './coalesce.js';
import { checkRendererError, crashLoop, crashPageAction, createReportGate, rendererIncidentError } from './renderer-errors.js';
import { startWatchdog } from '../watchdog.js';
import { livePowerShellHosts } from '../ps-session.js';

// Company root certificates from the Windows store, for HTTPS on work networks
// (model APIs and updates), as a browser would trust them.
trustSystemCertificates();
import { installPowerAwareness } from '../desktop-power.js';
import { disposeScriptCheck } from '../script-check.js';

const page = new URL('./dist/index.html', import.meta.url).href;
// What the window shows after three crashes in a minute (./renderer-errors.js).
const crashPage = new URL('./crashed.html', import.meta.url).href;
// The app icon (scripts/make-icon.js draws it): Windows takes the .ico, with
// a size for each scaling; Linux and the macOS dock take the PNG. Without it
// the window and taskbar show the Electron runtime's own icon.
const appIcon = process.platform === 'win32' ? ICON_ICO : ICON_PNG;
// inBackground: the window closed while chats were working; they finish
// here, then Wingman exits. stopEverything: a quit that must not leave work
// running (Ctrl+C, the launcher, Force quit).
let window, chats, updates, browser, artifacts, dictation, closing = false, inBackground = false, stopEverything = false, relaunchRequested = false;
// The tray host (./tray-host.js), on Windows and macOS: inTray while the
// window is hidden and Wingman goes on in the tray. STARTED_HIDDEN: the
// sign-in entry (or a hidden restart into an update) started it so.
// relaunchHidden: the restart into an update starts the new release hidden.
// trayIcon and hostCheck are set once Electron is ready. resident: the
// background scheduler's place, held while in the tray (its claim takes a
// lease first, #779).
const TRAY = hasTray();
const STARTED_HIDDEN = TRAY && startsHidden();
let inTray = false, relaunchHidden = false, restoreMaximized = false, trayIcon = null, hostCheck = null;
// What the next window brings back after Restart (#998): set by the window's
// Restart or Try again just before the restart (restoreForNextWindow), and
// taken once from the file by this process's first ready() (restoreTaken).
let restoreForNextWindow = null, restoreTaken = false;
const resident = createResidentClaim(() => holdDaemon());
// A quit asked for from outside the window: its close quits, never hides.
const quitRequests = trackQuitRequests(app);
// The release this process runs, as the boot guard's launch record names it.
const LAUNCHED_RELEASE = { install: installRoot(PACKAGE_ROOT), commit: releaseCommitOf(PACKAGE_ROOT) };
// "Wingman closed unexpectedly" (#774): the window's notice, when the run
// before this one ended without a clean quit (./unclean-exit.js).
let uncleanNotice = null;
// How often this process tells its launch record it is alive, so the next
// launch can say when an unclean exit happened.
const ALIVE_EVERY_MS = 60_000;
const noteAlive = () => { try { noteLaunchAlive('desktop', { ...LAUNCHED_RELEASE, run: RUN_ID }); } catch { /* the record is best effort */ } };
// A clean quit: the next launch does not report this run.
const closeLaunchRecord = () => { try { closeLaunch('desktop', LAUNCHED_RELEASE); } catch { /* the record is best effort */ } };
// Teardown on quit, held back while the open window may still cancel it (#499).
const onQuit = createQuitTeardown({ app, decided: () => !window || window.isDestroyed() || closing || stopEverything });
// A channel's handler. Its declaration (src/desktop/ipc/) checks every call
// with the same checks the preload ran before the handler sees it.
function handle(name, handler) {
  const method = methodForChannel(name);
  ipcMain.handle(`${CHANNEL_PREFIX}${name}`, (event, ...args) => {
    // A request that arrives while the window closes runs nothing: its
    // answer has nowhere to go, and a destroyed window cannot be read.
    if (!window || window.isDestroyed()) return undefined;
    if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame || event.senderFrame.url !== page) {
      throw new Error('Untrusted desktop request.');
    }
    return handler(...checkArguments(method, args));
  });
}

// The Scripts page's data module, imported only where the Windows admin
// pack (and its script library) is available.
function scriptsData() {
  if (!windowsAdminAvailable()) return Promise.reject(new Error('The script library is not available on this platform.'));
  return import('./scripts-data.js');
}

// The Changes page's data module (recorded changes), imported only where the
// Windows admin pack is available. It only reads records.
function changesData() {
  if (!windowsAdminAvailable()) return Promise.reject(new Error('Recorded changes are not available on this platform.'));
  return import('./changes-data.js');
}

// Sends to the renderer only while the window and its contents are alive.
function sendEvent(event) {
  if (!window || window.isDestroyed()) return;
  const contents = window.webContents;
  // A crash can itself emit activity while the dead frame is being replaced.
  if (!contents.isDestroyed() && !contents.isCrashed()) contents.send(EVENT_CHANNEL, event);
}
// Events that belong to no chat (scheduler, incidents, debug packs).
const globalActivity = (text, level) => sendEvent({ type: 'activity', ...activityFields(text, level) });

// "Run when Wingman is closed" (src/desktop/autostart.js): the sign-in entry
// runs the install folder's launcher, so it survives updates. Its status is
// read from the system at most every STATUS_TTL_MS (the Schedule and Bots
// views show it) and again after every change.
const signInStart = createSignInStart({ root: installRoot(PACKAGE_ROOT) });
const STATUS_TTL_MS = 30_000;
let signInStatus = null;
function backgroundStatus({ fresh = false } = {}) {
  if (fresh || !signInStatus || Date.now() - signInStatus.at > STATUS_TTL_MS) {
    signInStatus = { at: Date.now(), value: signInStart.status().catch(() => ({ supported: false, enabled: false, running: false, reason: 'Could not be read.' })) };
  }
  return signInStatus.value;
}
const withBackground = async view => ({ ...view, background: await backgroundStatus() });

// A run's notification, raised here while this window runs the scheduler, so
// that a click brings Wingman forward on that bot's chat or that task's run
// (the 'open-run' event). Where the system cannot show it, the run's own
// kind of notification is shown instead, without the click: also on Windows
// while no Start Menu shortcut carries Wingman's ID (nativeNotifications).
const shownNotices = new Set();
async function notifyRun({ title, message, job, result }) {
  if (!nativeNotifications || !Notification.isSupported()) return sendRunNotification({ title, message });
  const notice = new Notification({ title, body: message });
  shownNotices.add(notice);
  const forget = () => shownNotices.delete(notice);
  notice.on('click', () => {
    forget();
    if (!bringWindowForward()) return;
    const botId = bots.validBotId(ownerOf(job)) ? ownerOf(job) : null;
    sendEvent({ type: 'open-run', jobId: job?.id ?? null, botId, sessionId: botId ? null : result?.sessionId ?? null });
  });
  notice.on('close', forget);
  notice.on('failed', () => { forget(); sendRunNotification({ title, message }).catch(() => {}); });
  notice.show();
  return { ok: true };
}

// Wingman's own name and Electron profile (./profile.js, #763), before the
// single-instance lock, which follows the profile. A desktop of another
// release still running from this install (a 6.x finishing chats) keeps the
// old profile for this start, so the lock still finds it.
adoptOwnProfile(app, {
  otherReleaseRunning: () => [...runningCommits(LAUNCHED_RELEASE.install)].some(commit => commit !== LAUNCHED_RELEASE.commit),
  record: (outcome, error) => recordDiagnostic('desktop_profile', { outcome, ...(error ? { error } : {}) }),
});
// A second Wingman desktop would run its own agent and scheduler against the
// same data folder; it quits and the existing window comes forward.
const primaryInstance = app.requestSingleInstanceLock();
if (!primaryInstance) app.quit();
// The release this process runs stays installed until it exits, also after
// its launcher has exited and while chats finish in the background (#381).
// Its launch record (src/update/boot-guard.js) now names this process, and
// says whether the run before it ended cleanly.
else {
  registerThisRelease(PACKAGE_ROOT);
  attachLaunch('desktop', LAUNCHED_RELEASE);
  noteAlive();
  setInterval(noteAlive, ALIVE_EVERY_MS).unref();
  // Native crashes of any of the app's processes leave a dump in
  // <data>/crashes, never uploaded (../crash-dumps.js). Before the app is
  // ready, so every process it starts is covered.
  startCrashDumps({ app, crashReporter, record: error => recordDiagnostic('crash_reporter_failed', { phase: 'desktop', error }) });
}
// Starting Wingman again brings this window forward, also out of the tray.
// Another sign-in start (--hidden) leaves it as it is.
app.on('second-instance', (_event, argv) => {
  if (startsHidden(argv)) return;
  bringWindowForward();
});

// Shows the window, out of the tray when it was there. False without one.
function bringWindowForward() {
  if (!window || window.isDestroyed()) return false;
  if (inTray) leaveTray();
  if (window.isMinimized()) window.restore();
  if (restoreMaximized) { restoreMaximized = false; window.maximize(); }
  window.show();
  window.focus();
  return true;
}

// The window is shown again: the tray icon goes, and the background
// scheduler's place is given up (an open window is not one).
function leaveTray() {
  inTray = false;
  app.dock?.show();
  trayIcon?.destroy();
  resident.release();
  hostCheck?.reset();
  recordDiagnostic('desktop_tray', { outcome: 'opened' });
}

// The window goes for good (a quit, or chats finishing without it), also
// while it is hidden in the tray: the tray icon goes with it, since there is
// no window left to open and its Quit could no longer act, and the
// background scheduler's place is given up. Resolves once it is free (#914).
function closeTray() {
  inTray = false;
  trayIcon?.destroy();
  hostCheck?.reset();
  return resident.release();
}

installCrashReporting();
// Less for a page to attack on the pinned, older Chromium (#827). Before
// Electron is ready, as these modules load (src/main.js).
hardenRendererProcesses(app, { record: outcome => recordDiagnostic('page_hardening', { outcome }) });
// Without this, Electron answers an uncaught error with a modal box that
// stops the main process until someone dismisses it (#342).
keepRunningOnUncaughtErrors();
// A crash's dump is written by the reporter's own process a moment later;
// the oldest beyond the ten kept go after that.
const CRASH_DUMP_SETTLE_MS = 10_000;
const pruneDumpsSoon = () => setTimeout(() => pruneCrashDumps(), CRASH_DUMP_SETTLE_MS).unref?.();
app.on('child-process-gone', (_event, details) => {
  if (details.reason === 'clean-exit') return;
  reportIncident('child_process_gone', { error: `${details.type} ${details.reason}`, phase: 'desktop' });
  pruneDumpsSoon();
});
// app.exit ends the process without Node's 'exit' event (app.quit raises it),
// and that event is what writes the event-log lines and usage replies still
// waiting to be written together. They are written here first.
function exitApp(code = 0) {
  dictation?.dispose();
  closeLaunchRecord();
  flushEventLog();
  flushLedger();
  app.exit(code);
}
// Signals (and the launcher's quit request) take the normal quit path, so
// before-quit stops the scheduler and the close handler quits every chat.
// Work continuing in the background is stopped too.
const quitGracefully = () => {
  stopEverything = true;
  if (!inBackground) { app.quit(); return; }
  const exit = () => exitApp(0);
  chats.quitAll({ timeoutMs: 5000 }).then(exit, exit);
};
process.on('SIGINT', quitGracefully);
process.on('SIGTERM', quitGracefully);
process.on('message', message => { if (message?.type === 'orion:quit' || message?.type === BEFORE_ORION.launcherQuit) quitGracefully(); });
// Node removes these once it owns the launcher's IPC channel; never pass them
// on to tool subprocesses.
delete process.env.NODE_CHANNEL_FD;
delete process.env.NODE_CHANNEL_SERIALIZATION_MODE;

// MAX_WORKING_CHATS in ~/.edith/config limits how many chats work at once.
function configuredMaxWorking() {
  try { return readSavedConfig().MAX_WORKING_CHATS; } catch { return undefined; }
}

// Windows: Wingman's identity for the taskbar, pins and notifications, set
// before any window exists (src/desktop/app-identity.js).
if (process.platform === 'win32') app.setAppUserModelId(APP_USER_MODEL_ID);
// Whether Windows will show Electron's notifications: only once a Start Menu
// shortcut carries Wingman's ID (set in installAppIdentity).
let nativeNotifications = process.platform !== 'win32';

// A notification was clicked: bring the window forward on that chat. With
// no window (chats finishing after it closed), open Wingman again.
function showChat(chatId) {
  if (!window || window.isDestroyed()) {
    const node = readEnv(process.env, 'NODE');
    if (node) spawn(...relaunchCommand({ node, root: installRoot(PACKAGE_ROOT) })).unref();
    return;
  }
  bringWindowForward();
  try { chats.activate(chatId); sendEvent({ type: 'show-chat', id: chatId }); } catch { /* the chat was closed */ }
}

// Content-free launch timings (./launch-timings.js): this process started,
// the window was shown, the renderer asked for its chats, the shown chat is ready.
const markLaunch = createLaunchTimings();
markLaunch('main_started');

// The boot guard (src/update/boot-guard.js) falls back to the previous
// release after starts that never became healthy: healthy is the renderer
// mounted and this process up HEALTHY_AFTER_MS after that, or a clean quit
// after it mounted.
let rendererMounted = false;
const markHealthy = () => { try { markLaunchHealthy('desktop', LAUNCHED_RELEASE); } catch { /* the record is best effort */ } };
function rendererDidMount() {
  if (rendererMounted) return;
  rendererMounted = true;
  setTimeout(markHealthy, HEALTHY_AFTER_MS).unref?.();
}
app.on('will-quit', () => { if (rendererMounted) markHealthy(); });
// 'quit' comes once nothing can cancel the quit any more.
app.on('quit', closeLaunchRecord);

// One OS notification: a chat's title and how its task ended, nothing more.
const shownNotifications = new Set();
function raiseNotification({ title, body, chatId }) {
  if (!nativeNotifications || !Notification.isSupported()) { notifyExecute({ title, message: body }).catch(() => {}); return; }
  const notice = new Notification({ title, body, icon: ICON_PNG });
  // Kept referenced until it is gone, so its click still arrives.
  shownNotifications.add(notice);
  const forget = () => shownNotifications.delete(notice);
  notice.on('click', () => { forget(); showChat(chatId); });
  notice.on('close', forget);
  notice.on('failed', () => { forget(); notifyExecute({ title, message: body }).catch(() => {}); });
  notice.show();
}

// Flashes the taskbar entry and notifies when a chat finishes or needs the
// user while Wingman is not in front (Settings, General can turn it off).
const attention = createAttentionNotifier({
  attending: () => windowInFront(window),
  flash: () => { if (window && !window.isDestroyed()) window.flashFrame(true); },
  notify: notice => { raiseNotification(notice); recordDiagnostic('desktop_notification', { outcome: 'shown' }); },
  enabled: () => readTunables().tunables.notifyChats !== false,
  windowless: () => inBackground,
});

// The window's own preferences (./preferences.js): automatic Done and
// whether usage figures show.
const preferences = createPreferences();
// How often idle chats are checked for automatic Done (Settings, General).
const AUTO_DONE_CHECK_MS = 60 * 60 * 1000;
let autoDoneTimer = null;

// Makes the chats left idle long enough Done; never one at work, waiting
// on the user (in the chat or in its browser), pinned or shown (chats.js
// autoDone). Best effort.
function runAutoDone() {
  try { chats?.autoDone(preferences.read().autoDoneDays, { browserWaiting: browser?.waitingChats().map(entry => entry.chat) ?? [] }); }
  catch (error) { recordDiagnostic('auto_done_failed', { error }); }
}

function createChats() {
  const manager = createChatManager({
    createAgent, send: sendEvent,
    createUI: (send, close) => Object.assign(createDesktopUI(send, close), {
      requestRemoteDesktop(chatId, address, port, signal) {
        if (!windowsAdminAvailable() || machinePolicy().disableRemoteDesktop || closing || !windowInFront(window) || chats.activeChatId !== chatId) return 'unavailable';
        return remoteDesktop.request(chatId, address, port, signal);
      },
    }),
    store: createChatListStore(OPEN_CHATS_PATH),
    background: createBackgroundRegistry(),
    maxWorking: configuredMaxWorking,
    onExitRequest: () => { if (!closing && window && !window.isDestroyed()) window.close(); },
    onSessionsChanged: () => sendSessions(),
    // Save and Delete find their conversations here (History's grouping).
    conversations: { history: () => sessionList() },
    // The Browser panel shows the tabs of the chat in view (#808): which chat
    // that is comes from here, never from the renderer's browser calls.
    onStatus: view => { attention.status(view); remoteDesktop.showChat(view.activeChatId); browser?.showChat(view.activeChatId); },
    // A chat made Done (settled) or closed: its browser tabs close (#810).
    onChatEnd: (chatId, options) => { remoteDesktop.endChat(chatId); browser?.endChat(chatId, options); },
    resetBrowser: chatId => browser?.endChat(chatId),
    // Done by Wingman (./chats/model-done.js): the setting, whether the
    // window is on screen (visible, not minimized, and focused), and the
    // chats whose browser waits on the user:
    // a hand-off, a dialog or certificate, or a tab the user has taken over.
    modelDone: () => preferences.read().modelDone,
    onScreen: () => windowInFront(window),
    browserWaiting: () => browser ? [...browser.waitingChats().map(entry => entry.chat), ...browser.pausedChats()] : [],
    onRun: event => attention.run(event),
    // A report placed in a bot's chat no longer waits: the bots view changed.
    bots: { ...bots.botChatDirectory, reported(id, started) { return bots.botChatDirectory.reported(id, started).then(() => sendEvent({ type: 'schedule-changed' })); } },
    // New chats start on the default: the provider and model last chosen.
    defaultSelection: () => {
      try { const { active } = readProviders(); return active && process.env.MODEL ? { providerId: active, model: process.env.MODEL } : null; }
      catch { return null; }
    },
  });
  // Several agents share this process: debug packs and incident notices
  // cover all chats instead of whichever agent was created last.
  setDebugStateProvider(() => manager.debugState());
  onIncidentSaved(path => globalActivity(`Debug pack saved automatically: ${path}`, 'error'));
  return manager;
}

// Numbers for the watchdog's process_health record: chats, PowerShell hosts
// and the totals of every process of the app (renderers, GPU, utilities).
function desktopHealthFacts() {
  const view = chats?.list();
  const metrics = app.getAppMetrics();
  return { open_chats: view?.chats.length, working_chats: view?.working, shell_hosts: livePowerShellHosts(),
    app_processes: metrics.length,
    app_memory_mb: metrics.reduce((sum, metric) => sum + (metric.memory?.workingSetSize ?? 0), 0) / 1024,
    app_cpu_percent: metrics.reduce((sum, metric) => sum + (metric.cpu?.percentCPUUsage ?? 0), 0) };
}

// bytes: what the conversation takes on disk, every record of it together.
// kept: History's budget never removes it. customTitle: the title is a name
// the user gave it. directory: the folder it worked in, when one was chosen.
const groupedSessions = sessions => groupSessionsByConversation(sessions).map(({ id, ids, conversationId, title, customTitle, savedAt, model, messageCount, recovery, workspace, directory, kept, bytes }) =>
  ({ id, ids, conversationId, title, customTitle: customTitle === true, savedAt, model, messageCount, recovery, workspace, directory: directory ?? null, kept, bytes }));
// History. A bot's chat and the sessions of its runs are left out: they are
// reached from the bot.
const sessionList = () => groupedSessions(bots.withoutBotSessions(listSessions()));
// Once per turn of the event loop, however many changes asked for it (#527).
const sendSessions = coalesced(() => sendEvent({ type: 'sessions', sessions: sessionList() }));
const checkSessionId = id => {
  if (typeof id !== 'string' || !SESSION_ID_PATTERN.test(id)) throw new Error('Invalid session ID.');
};

// What the window that restarted into this release handed over (the open
// chat and its message box's text), once per process: { chatId, text } for a
// chat still open, or null (#998).
function restoreAfterRestart() {
  if (restoreTaken) return null;
  restoreTaken = true;
  const restore = takeRestartRestore();
  return restore && chats.list().chats.some(item => item.id === restore.chatId) ? restore : null;
}

// Chat lifecycle, input, approvals and per-chat views. Every handler takes
// the chat id first; the manager validates it (format and existence).
async function openWorkingFolder(folder) {
  if (!isExistingDirectory(folder)) throw new Error('That folder is no longer there.');
  const problem = await shell.openPath(folder);
  if (problem) throw new Error(problem);
  return true;
}

function installChatHandlers() {
  handle('ready', () => {
    markLaunch('renderer_ready');
    rendererDidMount();
    const activeChatId = chats.start({
      onReady: () => { markLaunch('active_chat_ready'); sendSessions(); },
      onSetupRequired: error => {
        let chat;
        try { chat = chats.get(chats.activeChatId); } catch { return; }
        if (chat.ui.closed || window.isDestroyed()) return;
        // Setup that belongs in Settings is not an error: the banner asks for it.
        if (!error.setupInSettings) chat.ui.message('ERROR', error.message);
        chat.ui.setState('Setup incomplete');
        sendEvent({ type: 'setup-required' });
      },
    });
    // Chats left idle become Done now and then; the first check waits
    // until the list is restored.
    if (!autoDoneTimer) {
      setTimeout(runAutoDone, 0);
      autoDoneTimer = setInterval(runAutoDone, AUTO_DONE_CHECK_MS);
      autoDoneTimer.unref?.();
    }
    return { activeChatId, restore: restoreAfterRestart() };
  });
  handle('chats:list', () => chats.list());
  handle('chats:create', (options = {}) => {
    if (!options || typeof options !== 'object' || Array.isArray(options) || Object.keys(options).some(key => !['title', 'activate'].includes(key)) ||
        (options.activate !== undefined && typeof options.activate !== 'boolean')) throw new Error('Invalid chat options.');
    return chats.create(options);
  });
  // The manager reports its own History changes (onSessionsChanged).
  handle('chats:close', chatId => chats.close(chatId));
  handle('chats:rename', (chatId, title) => chats.rename(chatId, title));
  // Which providers this chat's requests use (balancing, usage limits). No keys.
  handle('chats:routing', chatId => routingView(chats.get(chatId).agent.selection));
  handle('chats:settle', (chatId, settled = true) => chats.settle(chatId, settled));
  // The renderer shows the chat (true) or a page over it (false).
  handle('chats:in-view', showing => {
    if (typeof showing !== 'boolean') throw new Error('Invalid view state.');
    return chats.setInView(showing);
  });
  // Delete in the chat's menu: the renderer has asked the user first.
  handle('chats:delete', chatId => chats.deleteChat(chatId));
  // The window's own preferences; a shorter automatic Done applies at once.
  handle('preferences:get', () => preferences.read());
  handle('preferences:set', async changes => {
    const view = await preferences.set(changes);
    if (changes?.autoDoneDays !== undefined) runAutoDone();
    if (changes?.theme !== undefined) showTheme(view.theme);
    return view;
  });
  handle('chats:activate', chatId => chats.activate(chatId));
  handle('chats:snapshot', chatId => chats.snapshot(chatId));
  handle('chats:open-session', async (id, here = false) => { checkSessionId(id); const chat = await chats.openSession(id, { here }); sendSessions(); return chat; });
  handle('chats:submit', (chatId, text, attachmentIds) => chats.submitDraft(chatId, text, attachmentIds));
  handle('chats:cancel', chatId => chats.cancel(chatId));
  handle('chats:answer', (chatId, id, value) => chats.answer(chatId, id, value));
  handle('chats:close-admin', chatId => chats.closeAdmin(chatId));
  handle('chats:set-mode', (chatId, mode) => chats.setMode(chatId, mode));
  handle('chats:set-reasoning', (chatId, visible) => {
    if (typeof visible !== 'boolean') throw new Error('Invalid reasoning setting.');
    return chats.get(chatId).ui.setReasoningVisible(visible);
  });
  // The folder a chat works in. The path comes from a folder dialog shown
  // here, never from the renderer. Resolves the folder now in use (null: the
  // default workspace); a cancelled dialog changes nothing.
  handle('chats:pick-directory', async chatId => {
    const current = chats.get(chatId).agent.directory;
    const { canceled, filePaths } = await dialog.showOpenDialog(window, {
      title: 'Choose a folder for this bot', buttonLabel: 'Work in this folder',
      defaultPath: current ?? undefined, properties: ['openDirectory', 'createDirectory'],
    });
    if (canceled || !filePaths[0]) return chats.get(chatId).agent.directory;
    await chats.whenStarted(chatId);
    return chats.setDirectory(chatId, filePaths[0]);
  });
  handle('chats:clear-directory', async chatId => { await chats.whenStarted(chatId); return chats.setDirectory(chatId, null); });
  // The folder bar's Open folder: the chat's folder (or the default workspace)
  // in the file manager. The folder is the chat's own, never one from the renderer.
  handle('chats:open-directory', chatId => openWorkingFolder(chats.get(chatId).agent.directory || process.cwd()));
  // "Show in folder" under a reply: selects a file that reply wrote. The
  // renderer names it by the id from the reply's 'turn-files' event; the path
  // comes from the chat's own record, and it is shown, never opened.
  handle('chats:reveal-file', (chatId, fileId) => {
    if (!Number.isSafeInteger(fileId) || fileId < 1) throw new Error('Invalid file.');
    const path = chats.get(chatId).ui.recordedFile?.(fileId);
    if (!path) throw new Error('That file is not one this chat recorded.');
    if (!existsSync(path)) throw new Error('That file is no longer there. It may have been moved or deleted.');
    shell.showItemInFolder(path);
    return true;
  });
  // Secure credential prompt: { username, password } strings or null. The
  // value is validated here and in the chat UI and never sent back.
  handle('chats:answer-credential', (chatId, id, value) => {
    if (value !== null && (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 2 ||
        typeof value.username !== 'string' || typeof value.password !== 'string' || value.username.length > 256 || value.password.length > 1024)) {
      throw new Error('Invalid credential answer.');
    }
    return chats.answerCredential(chatId, id, value === null ? null : { username: value.username, password: value.password });
  });
  handle('chats:task-state', chatId => {
    const { agent } = chats.get(chatId);
    const { taskEvidence, taskUpdate } = agent.sessionSnapshot();
    return { taskId: agent.busy ? taskEvidence?.taskId ?? null : null,
      status: taskEvidence && taskUpdate?.taskId === taskEvidence.taskId ? taskUpdate.status : 'none' };
  });
  handle('chats:task-update', async (chatId, taskId, text) => {
    const { agent } = chats.get(chatId);
    const { taskEvidence, taskUpdate } = agent.sessionSnapshot();
    const correction = combineFollowUps(taskUpdate, taskId, validateTaskCorrection(taskId, text, taskEvidence?.taskId, agent.busy));
    await chats.updateTask(chatId, taskId, correction);
    // Accepted only when this correction is the one on record: an earlier
    // one's status must not report a refused correction as received.
    const update = agent.sessionSnapshot().taskUpdate;
    return update?.text?.trim() === correction.trim() && ['received', 'applied'].includes(update.status);
  });
  // A side question (/btw): answered in the chat's side panel ('side' events)
  // while its task keeps running. Dismissing the panel stops the question.
  handle('chats:side-question', async (chatId, text) => {
    await chats.whenStarted(chatId);
    return chats.sideQuestion(chatId, validateSideQuestion(text));
  });
  handle('chats:side-dismiss', (chatId, id) => chats.dismissSide(chatId, id));
  handle('chats:usage', chatId => data.usageView(chats.get(chatId).agent.usageSnapshot().session));
  // Numbers only (src/agent/context-report.js); no conversation content.
  handle('chats:context', chatId => chats.get(chatId).agent.contextSnapshot());
}

// Attachments are stored in the main process, staged per chat; the renderer
// only ever holds their ids and display names.
function installAttachmentHandlers() {
  const stagedView = attachment => ({ id: attachment.id, name: attachment.name, kind: attachment.kind, size: attachment.size });
  // Several files are staged together or not at all (src/attachments.js): a
  // call that fails leaves nothing staged that the renderer was not told of.
  handle('chats:attach-dialog', async chatId => {
    const files = await chats.pickAttachments(chatId, () => dialog.showOpenDialog(window,
      { title: 'Attach files', properties: ['openFile', 'multiSelections'] }));
    return files.map(stagedView);
  });
  handle('chats:attach-paths', (chatId, paths) => {
    const chat = chats.get(chatId);
    if (Array.isArray(paths) && paths.length > MAX_ATTACHMENTS) throw new Error(`At most ${MAX_ATTACHMENTS} attachments per message.`);
    if (!Array.isArray(paths) || paths.some(path => typeof path !== 'string' || !path || path.length > 4096)) {
      throw new Error('Invalid attachment request.');
    }
    return stageAttachmentsFromPaths(chat.staged, paths).map(stagedView);
  });
  handle('chats:attach-data', (chatId, name, bytes) => {
    const chat = chats.get(chatId);
    if (typeof name !== 'string' || name.length > 200 || !(bytes instanceof Uint8Array) || bytes.length > MAX_ATTACHMENT_BYTES) {
      throw new Error('Invalid attachment data.');
    }
    return stagedView(stageAttachmentFromBytes(chat.staged, name, bytes));
  });
  // The removed file's copy goes with it (#501).
  handle('chats:remove-attachment', (chatId, id) => unstageAttachment(chats.get(chatId).staged, id));
}

// Saved sessions. Saving, resuming and deleting run as commands in a chat,
// which must be idle; a session already open in another chat is focused there.
function installSessionHandlers() {
  handle('sessions', sessionList);
  // Search inside conversations, rename, Keep and the budget (./history.js).
  installHistoryHandlers({ handle, chats, sessionList, sendSessions, checkSessionId });
  // The rules are the chat manager's (resumeInto, deleteConversation).
  handle('chats:resume', (chatId, id, here = false) => chats.resumeInto(chatId, id, { here }));
  handle('sessions:delete', (chatId, id) => chats.deleteConversation(chatId, id));
}

// Model, provider, endpoint and tool mode are process-wide: they change only
// while no chat is working, then apply to every chat. Provider switches and
// settings are also allowed during first-run setup.
function installSettingsHandlers() {
  const { assertIdle, settingsChat } = settingsGuards(chats);
  const settingsSnapshot = () => {
    const saved = readSavedConfig();
    const chat = chats.configured ? chats.settingsChat() : null;
    return { ...desktopSettingsSnapshot(saved, process.env, guidanceSharingEnabled()),
      ...(machinePolicy().disableScheduledRuns ? { runsDisabled: true } : {}),
      ...(chat?.agent.ready ? { toolMode: chat.agent.toolMode } : {}) };
  };
  handle('get-settings', settingsSnapshot);
  // Endpoint, key and tool mode belong to providers (provider-save/use-model).
  handle('save-settings', async values => {
    const changes = desktopSettingsChanges(values);
    // The window's own settings (chats at once, keep awake, notifications,
    // closing) also change while chats work: raising the limit is how a
    // chat that was refused starts.
    if (changesNeedIdleChats(changes)) assertIdle({ requireReady: false });
    if (!Object.keys(changes).length) return settingsSnapshot();
    // Another process's lock on the settings file is waited for without holding up the window.
    await saveConfigAsync(withSearchKeyOwner(changes, readSavedConfig()));
    if (changes.MODEL && chats.configured) await chats.command(settingsChat().id, `/model ${changes.MODEL}`);
    else if (changes.MODEL) process.env.MODEL = changes.MODEL;
    chats.afterSettingsChange();
    return settingsSnapshot();
  });
  // Providers, load balancing and the model in use (./providers-controller.js).
  const providers = createProvidersController({ chats });
  handle('providers', () => providers.view());
  handle('provider-save', fields => providers.save(fields));
  handle('provider-delete', id => providers.remove(id));
  handle('provider-enable', id => providers.enable(id));
  handle('provider-window', (id, model, tokens) => providers.setWindow(id, model, tokens));
  handle('provider-models', id => providers.models(id));
  handle('provider-check', fields => providers.check(fields));
  handle('provider-balance', enabled => providers.setBalancing(enabled));
  handle('provider-refresh-catalogs', () => providers.refreshCatalogs());
  handle('use-model', (id, model, chatId) => providers.useModel(id, model, chatId));
}

// Starts the active release in a new window, then closes this one (see the
// close handler). What the window handed over is written first, for the next
// window (#998).
function restartIntoUpdate(scheduler) {
  relaunchRequested = true;
  // The update is ready and the restart accepted. Don't let a pending
  // schedule check start a run while we save the window's draft.
  scheduler.stop();
  const restore = restoreForNextWindow;
  const close = () => { if (window && !window.isDestroyed()) window.close(); };
  if (!restore) { close(); return; }
  saveRestartRestore(restore).catch(() => { /* the window's own copy may still bring it back */ }).finally(close);
}

// Restart and Try again from the window. A chat still working (or waiting
// for the user) would go on in this process beside the new release, which
// then could not open the window's storage or the browser's sign-ins this
// one holds (#998): the restart waits for the user to let it finish or stop it.
// restore: what the next window brings back ({ chatId, text } or null).
function restartFromWindow(scheduler, restore, start) {
  const wait = restartWaitsMessage(chats.runningTasks().length, scheduler.runInFlight);
  if (wait) throw new Error(wait);
  restoreForNextWindow = restore;
  try { return start(); } finally { restoreForNextWindow = null; }
}

// Whether closing this window starts the new release (startNewWindow).
const relaunchPending = () => relaunchRequested && Boolean(readEnv(process.env, 'NODE'));

// After this window's chats were saved and released: the new window may
// start (it takes the single-instance lock and reads the saved chat list).
// From the tray (relaunchHidden), the new one starts hidden in the tray too,
// and takes over the background scheduler's place this one gives up.
function startNewWindow() {
  if (!relaunchPending()) return;
  const node = readEnv(process.env, 'NODE');
  relaunchRequested = false;
  // What the window stored (Local Storage: its layout, notices, the restore's
  // own copy) is on disk before the new release opens the same profile.
  try { session.defaultSession.flushStorageData(); } catch { /* best effort */ }
  app.releaseSingleInstanceLock();
  resident.release();
  spawn(...relaunchCommand({ node, root: installRoot(PACKAGE_ROOT), hidden: relaunchHidden })).unref();
}

// Settings, Updates: background checks and downloads, the release channel,
// and restarting into a downloaded release.
function installUpdateHandlers(scheduler) {
  // curl.exe on Windows; without it, Chromium's network stack (certificates, proxy).
  const downloads = updateDownloads({ transport: { fetchImpl: (url, init) => net.fetch(String(url), init), followsRedirects: true } });
  updates = createUpdateController({ restart: () => restartIntoUpdate(scheduler), downloads,
    onChange: view => sendEvent({ type: 'update-status', view }),
    prepareRuntime: (manifestPath, options) => prepareElectronRuntime(manifestPath, { ...options, downloads }),
    pruneRuntimes: manifestPaths => pruneElectronRuntimes(manifestPaths),
    // Where a new runtime goes when Wingman is installed under Program Files.
    machineRuntime: machineRuntimeDirectory() });
  handle('update-status', () => updates.view());
  handle('update-check', () => updates.checkNow());
  handle('update-channel', channel => updates.setChannel(channel));
  handle('update-restart', restore => restartFromWindow(scheduler, restore, () => updates.restart()));
  // The active release did not start (src/update/boot-guard.js): start it again, or close the notice.
  handle('update-retry', restore => restartFromWindow(scheduler, restore, () => updates.retryRelease()));
  handle('update-dismiss-fallback', () => updates.dismissFallbackNotice());
  handle('update-install', () => updates.install());
  // Turns on the Wingman Update task (src/update/system-task.js): Windows asks once.
  handle('update-automatic', () => updates.turnOnAutomatic());
  // The feature tour: which release's tour was seen; marking records the installed one.
  const tour = createTourStore(join(CONFIG_DIR, 'desktop-tour.json'), updates.view().current.version, releaseNotesOf(PACKAGE_ROOT));
  handle('tour-status', () => tour.view());
  handle('tour-seen', () => tour.markSeen());
}

// Settings, Accounts: the Microsoft 365 sign-in. Options are checked in
// the controller; the renderer only ever receives its plain view.
function installConnectionHandlers() {
  const connections = createConnectionsController();
  handle('connections', () => connections.view());
  handle('connection-sign-in', options => connections.signIn(options));
  handle('connection-cancel', () => connections.cancelSignIn());
  handle('connection-sign-out', () => connections.signOut());
  handle('connection-refresh', () => connections.refresh());
}

// Where a native page (a browser tab, an artifact) is drawn: an area inside
// the window's own content, or null to hide it. A panel measures in page
// pixels, which the text size (zoom) scales.
function panelBounds(input, panel) {
  if (input === null) return null;
  if (!validPanelBounds(input, 50)) throw new Error(`Invalid ${panel} bounds.`);
  const value = scaleBounds(input, window.webContents.getZoomFactor());
  const [contentWidth, contentHeight] = window.getContentSize();
  // Rounding at a zoom level may reach one pixel past the edge.
  if (value.x + value.width > contentWidth + 1 || value.y + value.height > contentHeight + 1) throw new Error(`Invalid ${panel} bounds.`);
  return { ...value, width: Math.min(value.width, contentWidth - value.x), height: Math.min(value.height, contentHeight - value.y) };
}

const remoteDesktop = createRemoteDesktop({
  confirm: async ({ address, port }, signal) => {
    const result = await dialog.showMessageBox(window, {
      signal, type: 'question', buttons: ['Cancel', 'Connect'], defaultId: 0, cancelId: 0,
      message: `Connect to ${address} on port ${port}?`,
      detail: 'This computer can use your redirected smart card while connected. Only connect to a computer you trust. Choose your CAC in Windows Security. Switching bots or opening other work disconnects this session.',
    });
    return result.response === 1;
  },
  launch: target => startControl(target, window.getNativeWindowHandle().readUInt32LE()),
  notify: (chatId, view) => sendEvent({ type: 'rdp-state', chatId, view }),
});

function installRemoteDesktopHandlers() {
  const active = chatId => {
    if (machinePolicy().disableRemoteDesktop) throw new Error('Remote Desktop is disabled by your administrator.');
    if (!windowsAdminAvailable() || closing || !window.isVisible() || chats.activeChatId !== chatId) {
      throw new Error('Open the bot on this Windows computer before starting Remote Desktop.');
    }
    return chats.get(chatId);
  };
  handle('rdp:hosts', chatId => active(chatId).agent?.featureAction('remoteDesktopHosts') ?? []);
  handle('rdp:connect', (chatId, address, port) => {
    active(chatId);
    return remoteDesktop.connect(chatId, address, port);
  });
  handle('rdp:disconnect', (chatId, id) => remoteDesktop.disconnect(chatId, id));
  handle('rdp:bounds', (chatId, id, value) => {
    if (value !== null) active(chatId);
    const box = panelBounds(value, 'remote desktop');
    return remoteDesktop.bounds(chatId, id, box, screen.getDisplayMatching(window.getBounds()).scaleFactor);
  });
}

// Artifacts: the documents a chat created, shown in the Artifacts panel
// (src/desktop/artifact-view.js). The renderer names one by chat and id; its
// path stays here. Printing HTML to PDF for create_artifact runs here too.
function installArtifactHandlers() {
  const record = (chatId, id) => {
    const found = typeof id === 'string' && ARTIFACT_ID.test(id) ? chats.get(chatId).agent?.featureAction('artifactRecord', id) : null;
    // A record names a file of its own kind, and nothing else is ever opened.
    return found && artifactKindOf(found.path) === found.kind ? found : null;
  };
  const required = async (chatId, id) => {
    const found = record(chatId, id);
    if (!found) throw new Error('That artifact is no longer listed in this chat.');
    await requireArtifactFile(found.path);
    return found;
  };
  artifacts = createArtifactManager({ send: sendEvent, lookup: record });
  artifacts.attachWindow(window);
  setArtifactHost({ printPdf: artifacts.printPdf });
  onQuit(() => { setArtifactHost(null); artifacts.dispose(); });
  handle('artifacts:show', (chatId, id) => { chats.get(chatId); return artifacts.user.show(chatId, id); });
  handle('artifacts:reload', () => artifacts.user.reload());
  handle('artifacts:clear', () => artifacts.user.clear());
  handle('artifacts:bounds', value => artifacts.user.setBounds(panelBounds(value, 'artifact')));
  // A copy where the user chooses: the save dialog is shown here.
  handle('artifacts:save-as', async (chatId, id) => {
    const found = await required(chatId, id);
    if (window.isDestroyed()) return null;
    const kind = ARTIFACT_KINDS[found.kind];
    const { canceled, filePath } = await dialog.showSaveDialog(window, {
      title: `Save a copy of ${found.title}`, defaultPath: join(app.getPath('documents'), basename(found.path)),
      filters: [{ name: kind.label, extensions: kind.extensions.map(extension => extension.slice(1)) }],
    });
    if (canceled || !filePath) return null;
    return saveArtifactCopy(found.path, filePath);
  });
  // The file in its own app (PowerPoint, Excel, the PDF reader). Never an
  // HTML page: the user's browser would run it with network access (#398).
  handle('artifacts:open', async (chatId, id) => {
    const found = await required(chatId, id);
    if (!opensInOwnApp(found.kind)) throw new Error('This page is shown only in the Files panel. Use Show in its folder or Save a copy instead.');
    const problem = await shell.openPath(found.path);
    if (problem) throw new Error(problem);
    return true;
  });
  handle('artifacts:reveal', async (chatId, id) => { shell.showItemInFolder((await required(chatId, id)).path); return true; });
}

// Dictation (the composer's microphone): the model download in Settings and
// transcribing recordings. The speech model runs in a utility process, so
// its native code and memory stay out of this one. Main re-checks the audio.
function forkDictationWorker() {
  const child = utilityProcess.fork(DICTATION_WORKER, [], { serviceName: 'Wingman dictation', stdio: 'ignore', env: workerEnvironment() });
  return { send: message => child.postMessage(message), onMessage: handler => child.on('message', handler),
    onExit: handler => child.on('exit', handler), kill: () => child.kill() };
}
function installDictationHandlers() {
  const downloads = updateDownloads({ transport: { fetchImpl: (url, init) => net.fetch(String(url), init), followsRedirects: true } });
  dictation = createDictationController({ downloads, fork: forkDictationWorker });
  handle('dictation-status', () => dictation.view());
  handle('dictation-download', () => dictation.download());
  handle('dictation-cancel', () => dictation.cancel());
  handle('dictation-remove', () => dictation.remove());
  handle('dictation-prepare', () => dictation.prepare());
  handle('dictation-transcribe', (samples, options) => dictation.transcribe(samples, { draft: options?.draft === true }));
  app.on('will-quit', () => dictation.dispose());
}

// Wingman's own browser: the Browser panel (the user's side) and the browser
// tool's host (the agent's side). Its pages never reach these handlers: only
// the main window's own page passes `handle`.
function installBrowserHandlers() {
  browser = createBrowserManager({ profilePath: BROWSER_PROFILE_DIR, send: sendEvent,
    computerForChat: chatId => bots.computerFor(chats.get(chatId).botId),
    onHandoff: ({ chatId, kind }) => attention.browser({ chatId, kind, title: chats.get(chatId).title }),
    // A chat at work keeps its tabs loaded (#810).
    chatWorking: chatId => chats.busy(chatId),
    // A tab handed back with a note nothing waited for (#848): the note is
    // the user's message in the tab's own chat. Never logged.
    onHandBackNote: ({ chat, note }) => {
      chats.handBackNote(chat, note).catch(() => recordDiagnostic('browser_take_over', { kind: 'note_not_posted' }));
    } });
  browser.attachWindow(window);
  browser.showChat(chats.list().activeChatId);
  setBrowserHost({ run: browser.run, describe: browser.describe, pageSite: browser.pageSite, endRun: browser.endRun });
  onQuit(() => { setBrowserHost(null); browser.dispose(); });
  const tab = id => {
    if (!isTabId(id)) throw new Error('Invalid tab.');
    return id;
  };
  const address = text => {
    if (typeof text !== 'string' || text.length > 4096) throw new Error('Invalid address.');
    return text;
  };
  handle('browser:state', () => browser.user.state());
  handle('browser:open', (text = '', chatId) => browser.user.open(address(text), chatId));
  handle('browser:navigate', (id, text) => browser.user.navigate(tab(id), address(text)));
  for (const action of ['back', 'forward', 'reload', 'stop', 'close', 'activate']) handle(`browser:${action}`, id => browser.user[action](tab(id)));
  handle('browser:reload-fresh', id => browser.user.reloadFresh(tab(id)));
  // Page zoom, per site: a step in or out, or back to 100 %.
  handle('browser:zoom', (id, direction) => {
    if (!['in', 'out', 'reset'].includes(direction)) throw new Error('Invalid page zoom.');
    return browser.user.zoom(tab(id), direction);
  });
  // Native menus: a tab's Back or Forward history, and all of the chat's tabs.
  handle('browser:history-menu', (id, direction) => {
    if (direction !== 'back' && direction !== 'forward') throw new Error('Invalid history direction.');
    return browser.user.historyMenu(tab(id), direction);
  });
  handle('browser:tab-menu', chatId => browser.user.tabMenu(chatId));
  handle('browser:bounds', value => browser.user.setBounds(panelBounds(value, 'browser')));
  // Find in page: a new search, or the next (forward) or previous match.
  handle('browser:find', (id, text, forward = true, next = false) => {
    if (typeof text !== 'string' || !text || text.length > MAX_FIND_CHARS || typeof forward !== 'boolean' || typeof next !== 'boolean') throw new Error('Invalid find.');
    return browser.user.find(tab(id), text, { forward, next });
  });
  handle('browser:find-stop', id => browser.user.stopFind(tab(id)));
  handle('browser:reopen', chatId => browser.user.reopen(chatId));
  // The user's answer to a page's alert, confirm or prompt.
  handle('browser:dialog', (id, accept, text = null) => {
    if (typeof accept !== 'boolean' || (text !== null && (typeof text !== 'string' || text.length > 2000))) throw new Error('Invalid dialog answer.');
    return browser.user.answerDialog(tab(id), accept, text ?? undefined);
  });
  // The user's client certificate for a site that asked: a place among the
  // request's choices, or null for none. Certificates never cross to the page.
  handle('browser:certificate', (id, requestId, index = null) => {
    checkCertificateAnswer(requestId, index);
    return browser.user.chooseCertificate(tab(id), requestId, index);
  });
  // The user hands back a tab Wingman handed them: done, or "I can't do this".
  handle('browser:handoff', (id, done) => {
    if (typeof done !== 'boolean') throw new Error('Invalid hand-off answer.');
    return browser.user.handoff(tab(id), done);
  });
  // Take over and hand back (#848): the note is plain text for Wingman.
  handle('browser:take-over', id => browser.user.takeOver(tab(id)));
  handle('browser:hand-back', (id, note = '') => {
    if (typeof note !== 'string' || note.length > MAX_HAND_BACK_NOTE_CHARS) throw new Error('Invalid note.');
    return browser.user.handBack(tab(id), note);
  });
  // Wingman's own list of visited pages and the chat's timeline (#848): for
  // the Library and the address bar's suggestions.
  handle('browser:history', (query = '', limit = 50, chatId) => {
    if (typeof query !== 'string' || query.length > 200 || !Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw new Error('Invalid history request.');
    return browser.user.history({ query, limit, chatId });
  });
  handle('browser:history-clear', chatId => browser.user.clearHistory(chatId));
  handle('browser:timeline', chatId => browser.user.timeline(chatId));
  handle('browser:clear-data', chatId => browser.user.clearData(chatId));
  const download = id => {
    if (typeof id !== 'string' || !/^d[1-9][0-9]{0,8}$/.test(id)) throw new Error('Invalid download.');
    return id;
  };
  handle('browser:show-download', id => browser.user.showDownload(download(id)));
  handle('browser:cancel-download', id => browser.user.cancelDownload(download(id)));
  // Bookmarks: pages saved for later, by the user here or by Wingman. One is
  // named by its id; the address to open comes from the saved list.
  const bookmark = id => {
    if (typeof id !== 'string' || !/^b[1-9][0-9]{0,8}$/.test(id)) throw new Error('Invalid bookmark.');
    return id;
  };
  const BOOKMARK_FIELDS = { title: 200, note: 300, folder: 60 };
  const bookmarkFields = fields => {
    const valid = fields && typeof fields === 'object' && !Array.isArray(fields)
      && Object.entries(fields).every(([key, value]) => Object.hasOwn(BOOKMARK_FIELDS, key) && typeof value === 'string' && value.length <= BOOKMARK_FIELDS[key]);
    if (!valid) throw new Error('Invalid bookmark change.');
    return { title: fields.title, note: fields.note, folder: fields.folder };
  };
  handle('browser:bookmarks', () => browser.user.bookmarks());
  handle('browser:bookmark-add', id => browser.user.addBookmark(tab(id)));
  handle('browser:bookmark-remove', id => browser.user.removeBookmark(bookmark(id)));
  handle('browser:bookmark-open', (id, chatId) => browser.user.openBookmark(bookmark(id), chatId));
  // The star's editor: a new title, note or folder (plain text, each optional).
  handle('browser:bookmark-update', (id, fields) => browser.user.updateBookmark(bookmark(id), bookmarkFields(fields)));
  // Import from an exported bookmarks file the user chooses in main's file
  // window: no path comes from the renderer.
  handle('browser:bookmark-import', () => browser.user.importBookmarks());
}

// Memory, schedule, skills, permissions, folders and diagnostics: shared
// by every chat.
function installDataHandlers() {
  // Packs go to ~/.edith/debug like automatic ones; the path is reported
  // in Activity instead of interrupting with a save dialog.
  handle('debug', async () => {
    const path = saveDebugPack(await collectDebugPack());
    globalActivity(`Debug pack saved: ${path}`);
    return path;
  });
  // Only Wingman's own folders can be opened, by name.
  const openFolder = async name => {
    if (!Object.hasOwn(data.FOLDERS, name)) throw new Error('Unknown folder.');
    mkdirSync(data.FOLDERS[name], { recursive: true, mode: 0o700 });
    const problem = await shell.openPath(data.FOLDERS[name]);
    if (problem) throw new Error(problem);
    return true;
  };
  handle('open-folder', openFolder);
  // Links in replies open in the system browser; only web and mail links.
  handle('open-external', async url => {
    let parsed;
    try { parsed = new URL(url); } catch { throw new Error('Invalid link.'); }
    if (typeof url !== 'string' || url.length > 2048 || !['http:', 'https:', 'mailto:'].includes(parsed.protocol) || parsed.username || parsed.password) {
      throw new Error('Only web and mail links can be opened.');
    }
    await shell.openExternal(parsed.href);
    return true;
  });
  // Help: the manual's topics (with a search), and one topic by a name from
  // that list. Only the program's own docs folder is read (src/help-topics.js).
  handle('help:topics', (query = '') => {
    if (typeof query !== 'string' || query.length > MAX_HELP_QUERY_CHARS) throw new Error('Invalid help search.');
    return helpTopics(query);
  });
  handle('help:topic', id => helpTopic(id));
  // since: when the renderer last showed the welcome brief (data.overviewView checks it).
  handle('overview', since => data.overviewView(since));
  // "Run when Wingman is closed": the renderer sends only a boolean.
  handle('autostart', () => backgroundStatus({ fresh: true }));
  handle('autostart-set', async enabled => {
    if (typeof enabled !== 'boolean') throw new Error('Invalid setting.');
    await (enabled ? signInStart.enable() : signInStart.disable());
    sendEvent({ type: 'schedule-changed' });
    return backgroundStatus({ fresh: true });
  });
  handle('usage-report', period => data.usageReportView(period));
  // A memory's "learned in" conversation is one History can open: not a bot's.
  const openableSessions = () => bots.withoutBotSessions(listSessions());
  handle('memories', () => data.memoriesView(openableSessions()));
  handle('memory-save', fields => data.saveMemoryFromDesktop(fields, openableSessions()));
  handle('memory-delete', (name, revision) => data.deleteMemoryFromDesktop(name, openableSessions(), revision));
  handle('memory-undo', (name, version) => data.undoLearnedMemoryFromDesktop(name, version));
  handle('schedule', () => withBackground(data.scheduleView()));
  handle('schedule-create', async fields => withBackground(await data.createJobFromDesktop(fields, process.cwd())));
  handle('schedule-action', async (id, action, payload = null) => {
    const view = await data.jobActionFromDesktop(id, action, payload);
    // The task is a bot now: its runs leave History with it.
    if (action === 'make-bot' || action === 'remove') sendSessions();
    return withBackground(view);
  });
  // A bot deleted from a chat (bot_delete) leaves its own chat an ordinary
  // one, with its conversation back in History. Open bot chats are given any
  // run report they are still owed.
  handle('bots', () => {
    if (chats.forgetMissingBots()) sendSessions();
    chats.deliverBotReports();
    return withBackground(bots.botsView());
  });
  handle('bot-create', async fields => withBackground(await bots.createBotFromDesktop(fields, process.cwd())));
  handle('bot-notebook-history', id => bots.notebookHistoryView(id));
  handle('bot-folder', id => openWorkingFolder(bots.botFolder(id)));
  handle('bot-action', async (id, action, payload) => {
    // Deleting a bot closes its chat first; its conversations move to History.
    if (action === 'remove' && bots.validBotId(id)) await chats.closeBot(id);
    const view = await bots.botActionFromDesktop(id, action, payload, action === 'computer' ? chats.computerChange(id) : undefined);
    if (action === 'remove') sendSessions();
    return withBackground(view);
  });
  // Shows the chat with a bot (its last conversation, or a new one).
  handle('bot-chat', id => { const chat = chats.openBot(id); sendSessions(); return chat; });
  handle('skills', () => data.skillsView());
  // Learning loop: suggestions, history, undo/restore, mode. See learning-data.js.
  handle('learning', () => learning.learningView());
  handle('learning-history', name => learning.historyView(name));
  handle('learning-undo', (name, version = null) => learning.undoFromDesktop(name, version));
  handle('learning-restore', (name, version) => learning.restoreVersionFromDesktop(name, version));
  handle('learning-archive', name => learning.archiveFromDesktop(name));
  handle('learning-unarchive', name => learning.unarchiveFromDesktop(name));
  handle('learning-suggestion', (id, decision, text = null) => learning.suggestionFromDesktop(id, decision, text));
  handle('learning-source', name => learning.sourceFromDesktop(name));
  handle('learning-edit', (name, text, version) => learning.editFromDesktop(name, text, version));
  // Script library (Windows admin pack): loaded on first use, refused elsewhere.
  handle('scripts', async () => (await scriptsData()).scriptsView());
  handle('script', async (name, version) => (await scriptsData()).scriptView(name, version));
  handle('script-delete', async name => (await scriptsData()).deleteScriptFromDesktop(name));
  // The export path comes from a save dialog shown here, never from the renderer.
  handle('script-export', async name => {
    const scripts = await scriptsData();
    const detail = scripts.scriptView(name);
    const { canceled, filePath } = await dialog.showSaveDialog(window, {
      title: `Export ${detail.name}`, defaultPath: `${detail.name}.ps1`,
      filters: [{ name: 'PowerShell script', extensions: ['ps1'] }],
    });
    return canceled || !filePath ? null : scripts.exportScriptFromDesktop(name, filePath);
  });
  // Import: the file is chosen in an open dialog shown here. The renderer gets
  // what the file holds and a one-time token; it never supplies a path.
  handle('script-import-choose', async () => {
    const scripts = await scriptsData();
    const { canceled, filePaths } = await dialog.showOpenDialog(window, {
      title: 'Import a PowerShell script', buttonLabel: 'Review', properties: ['openFile'],
      filters: [{ name: 'PowerShell script', extensions: ['ps1'] }],
    });
    return canceled || !filePaths[0] ? null : scripts.previewScriptImport(filePaths[0]);
  });
  handle('script-import', async (token, fields) => (await scriptsData()).importScriptFromDesktop(token, fields));
  handle('script-restore', async (name, version) => (await scriptsData()).restoreScriptFromDesktop(name, version));
  // Recorded changes (Windows admin pack): read-only, refused elsewhere.
  handle('changes', async () => (await changesData()).changesView());
  handle('change', async id => (await changesData()).changeView(id));
  // One record's folder; the path comes from the validated id, never the renderer.
  handle('change-folder', async id => {
    const problem = await shell.openPath((await changesData()).changeFolder(id));
    if (problem) throw new Error(problem);
    return true;
  });
  handle('permissions', () => data.permissionsView());
  handle('permission-add', rule => data.addPermissionFromDesktop(rule));
  handle('permission-remove', (index, id) => data.removePermissionFromDesktop(index, id));
  handle('permission-move', (index, direction, id) => data.movePermissionFromDesktop(index, direction, id));
  handle('diagnostics', () => data.diagnosticsView());
  // An error the window caught: names and bundle positions only, checked
  // again here, saved as a renderer_error incident (./renderer-errors.js).
  const rendererReports = createReportGate();
  handle('renderer-error', report => {
    const checked = checkRendererError(report);
    if (!checked) throw new Error('Invalid error report.');
    if (!rendererReports()) return false;
    reportIncident('renderer_error', { error: rendererIncidentError(checked), phase: 'desktop' });
    return true;
  });
  // A listed pack, by name: its plain-text summary or its file's text.
  handle('debug-pack', (name, view) => savedDebugPackText(name, view));
  // "Wingman closed unexpectedly" (./unclean-exit.js): the notice, until
  // it is closed. Details opens its pack through debug-pack.
  handle('unclean-exit', () => uncleanNotice);
  handle('unclean-exit-dismiss', () => {
    if (uncleanNotice) recordDiagnostic('previous_run_notice', { outcome: 'dismissed' });
    uncleanNotice = null;
    return true;
  });
  // Settings, Custom tools: a plain view of ~/.edith/tools.
  handle('custom-tools', () => data.customToolsSettingsView());
  // Settings, Tools and folders: moving Wingman's data to another computer. Folders come
  // from dialogs shown here, never from the renderer; null when cancelled.
  handle('data-export', async includeKeys => {
    if (typeof includeKeys !== 'boolean') throw new Error('Invalid export.');
    const { canceled, filePaths } = await dialog.showOpenDialog(window, { title: 'Choose where to save the export',
      buttonLabel: 'Export here', properties: ['openDirectory', 'createDirectory'] });
    if (canceled || !filePaths[0]) return null;
    const { exportForDesktop } = await import('../data-transfer.js');
    return exportForDesktop(filePaths[0], includeKeys);
  });
  handle('data-import-preview', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog(window, { title: 'Choose a Wingman export', properties: ['openDirectory'] });
    if (canceled || !filePaths[0]) return null;
    const { importPreviewForDesktop } = await import('../data-transfer.js');
    return importPreviewForDesktop(filePaths[0]);
  });
  // Subagent overrides apply from each chat's next model round.
  // A personal subagent's access can depend on a custom tool it lists.
  handle('subagents', async () => subagents.subagentsView(undefined, await data.loadedCustomToolDefinitions()));
  handle('subagents-save', async settings => subagents.saveSubagentsFromDesktop(settings, undefined, await data.loadedCustomToolDefinitions()));
  handle('subagent-create', async fields => subagents.createSubagentFromDesktop(fields, undefined, await data.loadedCustomToolDefinitions()));
  handle('subagent-delete', async name => subagents.deleteSubagentFromDesktop(name, undefined, await data.loadedCustomToolDefinitions()));
}

// Text size (Ctrl+= / Ctrl+- / Ctrl+0, and Settings, General, Appearance):
// the window's zoom level, remembered in desktop-zoom.json (the same file
// and format 6.4 reads), set as the window's first zoom factor and applied
// again whenever the page loads.
const textZoom = createZoomStore(join(CONFIG_DIR, 'desktop-zoom.json'));
function installZoomHandlers() {
  window.webContents.on('did-finish-load', () => { if (!window.isDestroyed()) window.webContents.setZoomLevel(textZoom.level()); });
  const show = level => { window.webContents.setZoomLevel(level); return textSizeView(level); };
  handle('zoom', direction => {
    if (!['in', 'out', 'reset'].includes(direction)) throw new Error('Invalid text size change.');
    return show(textZoom.save(nextZoomLevel(window.webContents.getZoomLevel(), direction)));
  });
  handle('text-size:get', () => textSizeView(textZoom.level()));
  handle('text-size:set', size => show(textZoom.save(textSizeLevel(size))));
}

// The theme chosen in Settings (System, Light or Dark), and the window's
// background to match it.
function showTheme(theme) {
  applyTheme(nativeTheme, theme);
  if (window && !window.isDestroyed()) window.setBackgroundColor(windowBackground(nativeTheme));
}

// Right-click in the app's own page (Wingman's browser pages are other
// contents and keep their rules): copy, paste, spelling suggestions and Copy
// link address (src/desktop/context-menu.js). Nothing in it navigates.
function installContextMenu() {
  window.webContents.on('context-menu', (_event, params) => {
    const template = contextMenuTemplate(params, {
      replaceMisspelling: word => window.webContents.replaceMisspelling(word),
      addToDictionary: word => window.webContents.session.addWordToSpellCheckerDictionary(word),
      copyText: text => clipboard.writeText(text),
    });
    if (template.length) Menu.buildFromTemplate(template).popup({ window });
  });
}

// Linux: the menu entry scripts/install-wingman.sh made shows Wingman's name
// and icon (an entry from before the rename said EDITH). Best effort.
function refreshLinuxMenuEntry() {
  const applications = join(process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'applications');
  const icon = stableIconPath({ configDir: CONFIG_DIR, source: ICON_PNG, name: STABLE_PNG_NAME });
  if (refreshMenuEntry({ path: join(applications, 'edith.desktop'), launcherRoot: installRoot(PACKAGE_ROOT), icon })) {
    recordDiagnostic('desktop_identity', { outcome: 'menu_entry_updated' });
  }
}

// macOS and Linux: the `wingman` command beside an `edith` command the
// website's install.sh wrote for this install (#762). Best effort.
function addPosixWingmanCommand() {
  const paths = { wingman: posixCommandPath(process.env, homedir(), 'wingman'), edith: posixCommandPath(process.env, homedir(), 'edith') };
  if (addWingmanCommand({ paths, launcherRoot: installRoot(PACKAGE_ROOT) })) recordDiagnostic('desktop_identity', { outcome: 'terminal_command_added' });
}

// Windows: the taskbar pin starts Wingman again (this install's launcher,
// run by the desktop runtime), with Wingman's icon; the current user's
// shortcuts get the ID and icon (so Windows shows Wingman's notifications),
// those an earlier version named EDITH.lnk are renamed, and those, a pin, the
// wingman and edith commands and the installer's .cmd launchers that start
// node.exe or an older runtime are pointed at this one (#565, #680); a
// wingman command is added beside this install's edith (#762). Best effort.
function installAppIdentity() {
  if (process.platform === 'linux') refreshLinuxMenuEntry();
  if (process.platform !== 'win32') return addPosixWingmanCommand();
  const launcherRoot = installRoot(PACKAGE_ROOT);
  const icon = stableIconPath({ configDir: CONFIG_DIR });
  const node = readEnv(process.env, 'NODE');
  try {
    window.setAppDetails({ appId: APP_USER_MODEL_ID, ...(icon ? { appIconPath: icon, appIconIndex: 0 } : {}),
      ...(node ? { relaunchCommand: relaunchCommandLine({ node, root: launcherRoot }), relaunchDisplayName: 'Wingman' } : {}) });
  } catch (error) { recordDiagnostic('desktop_identity_failed', { phase: 'app_details', error }); }
  const roaming = process.env.APPDATA ? join(process.env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs') : null;
  const common = process.env.ProgramData ? join(process.env.ProgramData, 'Microsoft', 'Windows', 'Start Menu', 'Programs') : null;
  const pinned = process.env.APPDATA ? join(process.env.APPDATA, 'Microsoft', 'Internet Explorer', 'Quick Launch', 'User Pinned', 'TaskBar') : null;
  // The runtime this desktop runs on, which runs the launcher from now on.
  const launcher = isElectronExecutable(process.execPath) ? process.execPath : null;
  try {
    const startMenu = roaming ? [roaming] : [];
    const folders = [app.getPath('desktop'), ...startMenu];
    const { registered, updated } = refreshShortcuts({ shell, folders, startMenuFolders: startMenu,
      otherFolders: common ? [common] : [], pinFolders: pinned ? [pinned] : [], launcherRoot, icon, launcher });
    nativeNotifications = registered;
    // The .cmd launchers the installer wrote where it could not make a shortcut.
    const launchers = launcher ? refreshLauncherCommands({ folders, launcherRoot, executable: launcher }) : 0;
    recordDiagnostic('desktop_identity', { outcome: registered ? 'registered' : 'unregistered', count: updated + launchers });
  } catch (error) { recordDiagnostic('desktop_identity_failed', { phase: 'shortcuts', error }); }
  if (!launcher) return;
  const paths = { wingman: terminalCommandPath(process.env, 'wingman'), edith: terminalCommandPath(process.env, 'edith') };
  for (const path of [paths.edith, paths.wingman]) {
    if (path && refreshTerminalCommand({ path, launcherRoot, executable: launcher })) recordDiagnostic('desktop_identity', { outcome: 'terminal_command_updated' });
  }
  if (addWingmanCommand({ paths, launcherRoot, text: terminalCommandText({ executable: launcher, launcherRoot }) })) {
    recordDiagnostic('desktop_identity', { outcome: 'terminal_command_added' });
  }
}

// Closing the window while chats work: ask, unless the answer was saved
// (Settings, General) or the close must not ask (quitting, restarting into
// an update). Resolves "background", "stop" or null (cancelled).
async function closeChoice() {
  if (stopEverything) return 'stop';
  if (relaunchRequested || !chats.anyTaskRunning()) return 'background';
  let saved = 'ask';
  try { saved = onCloseSetting(readSavedConfig()); } catch { /* ask */ }
  if (saved !== 'ask') return saved;
  // A quit from the Dock while in the tray: the question needs the window.
  if (inTray) bringWindowForward();
  if (window.isMinimized()) window.restore();
  const tray = TRAY && !quitRequests.asked() ? { trayPlace: trayPlace() } : {};
  const { choice, remember } = closePromptAnswer(await dialog.showMessageBox(window, closePromptOptions(chats.runningTasks(), tray)));
  // Saved without holding up the window on another process's lock (#915).
  if (remember) saveConfigAsync({ ON_CLOSE: remember }).catch(() => { /* asks again next time */ });
  recordDiagnostic('desktop_close_choice', { outcome: choice ?? 'cancel', mode: remember ? 'remembered' : 'once' });
  return choice;
}

// The page that placed the Browser and Artifacts panels is gone, and its
// replacement starts with them closed: take their native views out (#500).
function hideNativePanels() {
  remoteDesktop.reset();
  try { browser?.user.setBounds(null); } catch { /* not created yet */ }
  try { artifacts?.user.setBounds(null); artifacts?.user.clear(); } catch { /* not created yet */ }
}

// Whether a scheduled task or bot will run by itself. An unreadable schedule
// runs nothing, so it keeps nothing in the tray.
function scheduledWorkExists() {
  try { return hasScheduledWork(readJobs()); } catch { return false; }
}

// Hides the window in the tray (closing it while Wingman has work, or a
// hidden start). Its chats, the scheduler, the browser and the updater go on
// here. Meanwhile this process holds the background scheduler's place
// (src/scheduler-daemon.js, #769's atomic claim), so the Node scheduler an
// older sign-in entry starts exits at once; the scheduler lock decides who
// runs tasks either way. explain: the window was closed, and the first such
// close says where Wingman went.
function enterTray({ explain = false } = {}) {
  inTray = true;
  hostCheck?.reset();
  // Hiding the window leaves the composer mounted. End live dictation as
  // closing it would, without interrupting a requested model download.
  if (explain) sendEvent({ type: 'dictation-stop' });
  if (window && !window.isDestroyed()) window.hide();
  app.dock?.hide();
  trayIcon?.show();
  resident.take();
  if (explain && firstCloseToTray()) trayIcon?.explain(trayExplanation());
  recordDiagnostic('desktop_tray', { outcome: explain ? 'closed' : 'started' });
}

// "Pause scheduling" in the tray menu is Settings' Scheduled tasks switch.
const schedulingPaused = () => readTunables().tunables.schedulerEnabled === false;

// The tray icon, its menu and the hidden host's check (./tray-host.js).
function installTrayHost(scheduler) {
  trayIcon = createTrayIcon({ electron: { Tray, Menu, nativeImage }, iconPath: appIcon, open: bringWindowForward,
    notify: ({ title, body }) => raiseNotification({ title, body, chatId: null }),
    menu: () => trayMenuTemplate({ paused: schedulingPaused(), runsDisabled: machinePolicy().disableScheduledRuns,
      open: bringWindowForward, togglePause: () => { togglePause().catch(() => {}); }, quit: () => { quitFromTray().catch(() => {}); } }) });
  async function togglePause() {
    try { await saveConfigAsync({ SCHEDULER_ENABLED: schedulingPaused() ? '1' : '0' }); }
    catch (error) { recordDiagnostic('desktop_tray_failed', { phase: 'desktop', error }); }
    trayIcon.refresh();
    sendEvent({ type: 'schedule-changed' });
  }
  // Quit asks only while chats are working. It stops every chat and a run in
  // progress, and the scheduler lock is released before the window goes.
  async function quitFromTray({ ask = true } = {}) {
    if (closing || stopEverything) return;
    const working = chats.runningTasks().length;
    if (ask && working && (await dialog.showMessageBox(quitPromptOptions(working))).response !== 0) return;
    stopEverything = true;
    recordDiagnostic('desktop_tray', { outcome: ask ? 'quit' : 'idle_quit' });
    scheduler.stop({ endRun: true });
    await scheduler.idle({ timeoutMs: 10_000 });
    await resident.release();
    if (window && !window.isDestroyed()) window.close();
  }
  // Hidden with nothing working: restart into a staged update through the
  // same path as Restart to update (the launcher and its boot guard start
  // the active release), hidden; or quit when nothing keeps Wingman here.
  // Never while the window is shown.
  hostCheck = createHostCheck({
    hidden: () => inTray && !closing,
    chatsWorking: () => chats.anyWorking(),
    runInFlight: () => scheduler.running,
    updateReady: () => Boolean(updates?.view().ready),
    scheduledWork: scheduledWorkExists,
    residentByChoice: () => STARTED_HIDDEN && backgroundWanted(),
    restart: () => {
      relaunchHidden = true;
      recordDiagnostic('desktop_tray', { outcome: 'idle_restart' });
      try { updates.restart(); } catch (error) { relaunchHidden = false; hostCheck.reset(); recordDiagnostic('desktop_tray_failed', { phase: 'update', error }); }
    },
    quit: () => { quitFromTray({ ask: false }).catch(() => {}); },
  });
  const checking = setInterval(() => hostCheck.check(), HOST_CHECK_MS);
  checking.unref?.();
  onQuit(() => { clearInterval(checking); trayIcon.destroy(); resident.release(); });
  if (STARTED_HIDDEN) enterTray();
}

app.whenReady().then(async () => {
  if (!primaryInstance) return;
  // Written once, before anything makes this install look used (setup, a
  // conversation): whether a new install shows usage figures (./preferences.js).
  await preferences.ensure().catch(error => recordDiagnostic('store_write_failed', { store: 'desktop-preferences', error }));
  // The clipboard tools use Electron's clipboard, which only this process has.
  useClipboard(clipboard);
  Menu.setApplicationMenu(null);
  app.dock?.setIcon(appIcon);
  // The theme and text size chosen in Settings, General, from the first frame
  // (the splash too).
  try { applyTheme(nativeTheme, preferences.read().theme); } catch { /* follows the system */ }
  nativeTheme.on('updated', () => { if (window && !window.isDestroyed()) window.setBackgroundColor(windowBackground(nativeTheme)); });
  // The size and place it had when it last closed, if still on a display.
  const windowState = createWindowStateStore(join(CONFIG_DIR, 'desktop-window.json'));
  const { maximized, ...placement } = windowState.load(screen.getAllDisplays());
  window = new BrowserWindow({
    ...placement, minWidth: 480, minHeight: 480, title: 'Wingman',
    backgroundColor: windowBackground(nativeTheme), show: false, icon: appIcon,
    webPreferences: { preload: fileURLToPath(new URL('./preload.cjs', import.meta.url)),
      nodeIntegration: false, contextIsolation: true, sandbox: true, webviewTag: false, zoomFactor: 1.2 ** textZoom.level() },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  // A crashed renderer leaves a dead window: reload it, and 'ready' plus each
  // chat's replay buffer restore the view in the new page. The third crash
  // in a minute shows the crash page instead, so a crash loop cannot spin;
  // its Reload starts counting again.
  const recentCrashes = [];
  const reloadPage = () => {
    hideNativePanels();
    window.loadURL(page).catch(error => reportIncident('renderer_reload_failed', { error, phase: 'desktop' }));
  };
  window.webContents.on('render-process-gone', (_event, details) => {
    const saved = reportIncident('renderer_gone', { error: details.reason, phase: 'desktop' });
    if (details.reason !== 'clean-exit') pruneDumpsSoon();
    if (closing || window.isDestroyed() || details.reason === 'clean-exit') return;
    if (!crashLoop(recentCrashes)) { reloadPage(); return; }
    hideNativePanels();
    recordDiagnostic('renderer_crash_loop', { phase: 'desktop', count: recentCrashes.length });
    // The newest pack, also when this crash's was not saved (one a minute).
    let pack = saved;
    try { pack ??= listDebugPacks()[0]?.path ?? null; } catch { /* none to name */ }
    window.loadURL(`${crashPage}${pack ? `?pack=${encodeURIComponent(pack)}` : ''}`)
      .catch(error => reportIncident('renderer_reload_failed', { error, phase: 'desktop' }));
  });
  // Nothing navigates the window, apart from the crash page's two links.
  window.webContents.on('will-navigate', (event, url) => {
    event.preventDefault();
    const action = crashPageAction(url, window.webContents.getURL(), crashPage);
    if (action) recordDiagnostic('renderer_crash_page', { outcome: action });
    if (action === 'reload') { recentCrashes.length = 0; reloadPage(); }
    else if (action === 'quit') quitGracefully();
  });
  // Only the microphone, for dictation; every other permission is refused.
  const permissions = microphonePermissions({ contents: () => window?.webContents, page,
    allowed: () => !inTray && !closing && Boolean(dictation?.installed()) });
  window.webContents.session.setPermissionRequestHandler(permissions.request);
  window.webContents.session.setPermissionCheckHandler(permissions.check);
  window.webContents.on('did-start-loading', () => remoteDesktop.reset());
  window.on('closed', () => remoteDesktop.reset());
  window.on('focus', () => { window.flashFrame(false); attention.focused(); chats?.windowShown(); });
  // Back on screen: the shown chat's finished reply is seen (Done by Wingman).
  for (const name of ['show', 'restore']) window.on(name, () => chats?.windowShown());
  windowState.track(window);
  window.on('close', () => windowState.saveNow(window));
  // Windows is ending the session: nothing can finish in the background.
  // Windows may end the process before it quits: a shutdown or sign-out is
  // not an unexpected close, so the launch record says closed now.
  window.on('session-end', () => { stopEverything = true; closeLaunchRecord(); });
  // The same on Linux and macOS, where the system announces a shutdown.
  powerMonitor.on('shutdown', closeLaunchRecord);
  // The page starts loading now (#537). Everything it can ask for is
  // registered below in this same tick, before any request of it arrives;
  // the load is awaited at the end.
  const loaded = window.loadURL(page);
  loaded.catch(() => {}); // Reported where it is awaited, or by the start's own failure.
  // The run before this one, when it ended without a clean quit: taken from
  // the launch record once, now that it can be reported. Whether chats were
  // open then is read before the chat manager opens them again.
  const uncleanExit = takeUncleanExit('desktop', LAUNCHED_RELEASE);
  const hadOpenChats = Boolean(uncleanExit) && (() => { try { return (createChatListStore(OPEN_CHATS_PATH).load()?.chats.length ?? 0) > 0; } catch { return false; } })();
  chats = createChats();
  if (uncleanExit) uncleanNotice = reportUncleanExit(uncleanExit, { restored: hadOpenChats });
  // A run this app starts may use its browser (src/browser/run-channel.js).
  const runJob = (job, options) => spawnJobProcess(job, { ...options, serve: browserRunServer(browserHost, bots.computerFor(ownerOf(job))) });
  // A run that needs the model waits for the network after sleep (#777).
  const scheduler = startScheduler({ notify: notifyRun, ownerNotifies: true, role: 'desktop', runJob, networkReady: providerReachable, onEvent: ({ type, job, result, removed }) => {
    globalActivity(type === 'started' ? `Scheduled task started: ${job.name}` : `Scheduled task ${job.name}: ${result.outcome}`);
    sendEvent({ type: 'schedule-changed' });
    if (type === 'finished') sendSessions();
    // A bot's run reports back in the chat with that bot: now when the chat
    // is open, otherwise when it next opens (the bot's row shows it waiting).
    // A bot deleted while it ran has no chat left to report to.
    const botId = ownerOf(job);
    if (type === 'finished' && !removed && bots.validBotId(botId)) {
      chats.botRunFinished(botId, { taskName: job.ownerBotId ? job.name : undefined,
        outcome: result.outcome, report: result.reply || result.error, recorded: Boolean(result.runRecord) });
    }
  } });
  onQuit(() => scheduler.stop());
  // Waking from sleep: a run waiting for the network counts its wait from now.
  const schedulerResumed = () => scheduler.resumed();
  powerMonitor.on('resume', schedulerResumed);
  onQuit(() => powerMonitor.removeListener('resume', schedulerResumed));
  // With "Run when Wingman is closed" on, the background scheduler takes over
  // when this window goes (Linux; on Windows and macOS Wingman stays in the
  // tray instead); an entry left pointing elsewhere, or an older release's
  // `scheduler --sign-in` entry, is rewritten now.
  const handOverScheduler = () => { try { signInStart.startNow(); } catch (error) { recordDiagnostic('background_scheduler_start_failed', { phase: 'desktop', error }); } };
  signInStart.repair().catch(() => {});
  if (TRAY) installTrayHost(scheduler);
  // Keep the PC from idle-sleeping while work runs; desktop actions pause while the screen is locked.
  const power = installPowerAwareness({ powerMonitor, powerSaveBlocker,
    isBusy: () => chats.anyWorking() || scheduler.running,
    onLockChange: (locked) => globalActivity(locked
      ? 'Screen locked: Wingman keeps working on non-screen steps; desktop actions wait until you unlock.'
      : 'Screen unlocked.') });
  onQuit(() => power.dispose());
  // Stalls and process health of this process (../watchdog.js). A computer
  // waking from sleep makes every timer late: that is not a stall.
  const sleeps = [];
  for (const name of ['suspend', 'resume']) powerMonitor.on(name, () => { sleeps.push(Date.now()); if (sleeps.length > 4) sleeps.shift(); });
  const watchdog = startWatchdog({ phase: 'desktop', slept: (from, to) => sleeps.some(at => at >= from && at <= to), facts: desktopHealthFacts });
  onQuit(() => watchdog.stop());
  // The shared PowerShell parse worker (check_script, run_shell syntax checks).
  app.on('will-quit', () => disposeScriptCheck());
  installChatHandlers();
  installAttachmentHandlers();
  installSessionHandlers();
  installSettingsHandlers();
  installUpdateHandlers(scheduler);
  installConnectionHandlers();
  installDataHandlers();
  installBrowserHandlers();
  installArtifactHandlers();
  installRemoteDesktopHandlers();
  installDictationHandlers();
  installZoomHandlers();
  installContextMenu();
  // Offered when a stop does not finish: release the scheduler lock and every
  // chat's checkpoint (agent.quit does that first, synchronously), then exit
  // without waiting on the stuck work.
  handle('force-quit', () => {
    scheduler.stop();
    closing = true;
    stopEverything = true;
    const exit = () => exitApp(0);
    chats.quitAll({ timeoutMs: 1500 }).then(exit, exit);
    return true;
  });
  // Closing the window while chats work keeps them going without a window
  // when the user chooses so (closeChoice), and always when restarting into
  // an update; Wingman exits once they finish. On Windows and macOS the
  // window is hidden in the tray instead while Wingman has work (closeOutcome).
  // Opening Wingman again shows them as finishing in the background.
  // relaunching: Restart to update starts the new release, whose window runs
  // the scheduler; the background scheduler is not started besides it (#914).
  // Restart waits while chats work (restartFromWindow), so this is only a
  // chat that started working as the window closed: the new release starts
  // once it has finished, never beside this process while it still holds the
  // window's storage and the browser's profile (#998).
  const continueInBackground = ({ relaunching = false } = {}) => {
    inBackground = true;
    scheduler.stop();
    if (!relaunching) handOverScheduler();
    // Another window may now start and take over the scheduler and updates.
    app.releaseSingleInstanceLock();
    const count = chats.drain({ onDone: () => { if (relaunching) startNewWindow(); app.quit(); } });
    recordDiagnostic('desktop_background', { count });
    // Pages nobody can see any more: the user's close, Wingman's go quiet.
    browser.continueWithoutWindow();
    window.destroy();
  };
  let choosing = false;
  window.on('close', event => {
    if (closing) return;
    event.preventDefault();
    // A quit (Ctrl+C, the launcher) does not wait for an open question.
    if (stopEverything) { closeWindow('stop'); return; }
    if (choosing) return;
    choosing = true;
    closeChoice().catch(() => 'background').then(choice => {
      choosing = false;
      if (!choice) quitRequests.reset();
      if (choice && !closing && !window.isDestroyed()) closeWindow(choice);
    });
  });
  // choice: "background" keeps chats with a task working without the
  // window (in the tray where there is one); "stop" stops them and quits.
  const closeWindow = choice => {
    remoteDesktop.reset();
    // The user left the shown chat: Wingman may mark it Done now, before
    // the chats quit (./chats/model-done.js).
    try { chats.windowLeft(); } catch { /* best effort */ }
    // Only a task goes on without the window; an open picker or setup prompt does not.
    const outcome = closeOutcome({ tray: TRAY && !quitRequests.asked(), choice: stopEverything ? 'stop' : choice, relaunching: relaunchRequested,
      tasksRunning: chats.anyTaskRunning(), scheduledWork: scheduledWorkExists() });
    if (outcome === 'tray') { enterTray({ explain: true }); return; }
    closing = true;
    if (choice === 'stop') stopEverything = true;
    const relaunching = relaunchPending();
    // Closed while hidden in the tray (a quit from outside the window): the
    // icon and the background scheduler's place go now (#914).
    const trayClosed = closeTray();
    updates.dispose();
    // The composer is going away, even if chats continue in this process.
    dictation.dispose();
    if (outcome === 'background') { continueInBackground({ relaunching }); return; }
    // Restart to update starts the new release only once this one has let go
    // of what the two would share: its chats, the scheduler lock, the
    // background scheduler's place and the browser profile (#914). The
    // browser's hidden window goes first, so closing this one ends Wingman.
    const finish = async () => {
      try {
        if (relaunching) await scheduler.idle({ timeoutMs: 10_000 });
        await trayClosed;
        browser.dispose();
        artifacts.dispose();
      } finally {
        startNewWindow();
        if (!window.isDestroyed()) window.destroy();
      }
    };
    scheduler.stop();
    if (!relaunching) handOverScheduler();
    chats.quitAll({ timeoutMs: 15_000 }).then(finish, finish).catch(() => {});
  };
  app.on('window-all-closed', () => { if (!inBackground) app.quit(); });
  window.once('ready-to-show', () => {
    // Started in the tray: shown, as it was, when the user opens it.
    if (inTray) { restoreMaximized = maximized; return; }
    if (maximized) window.maximize();
    window.show();
    markLaunch('window_shown');
  });
  await loaded;
  // Shortcuts and taskbar identity: file reads that need not hold up the page.
  installAppIdentity();
  // The model SDK loads now that the window is up, ahead of the first
  // request; a failure is reported by the request that needs it.
  loadModelSdk().catch(() => {});
  updates.start();
  // Periodic work of features, such as keeping the Microsoft 365 sign-in fresh.
  onQuit(startFeatureBackground());
  // Screenshot folders 6.4's computer tool may have left in the temporary folder.
  setTimeout(() => { try { pruneRetiredCuaFolders(); } catch { /* the next start tries again */ } }, 5_000).unref?.();

}).catch(error => {
  dialog.showErrorBox('Wingman could not start', error.message);
  exitApp(1);
});
