// Orion's embedded browser: tabs the user and the agent share, inside the
// desktop app. The user opens the Browser panel to watch a tab and to click,
// type and sign in themselves; the agent works in the same tabs through the
// browser tool (src/features/browser.js), whether or not the panel is open.
//
// Each chat has a browser of its own (#808): a tab belongs to the chat that
// opened it (a tab the user opens belongs to the chat in view), and a chat
// sees, shows and acts on only its own tabs. A scheduled or bot run likewise
// sees only the tabs it opened. Who asks is decided here and in the main
// process (the chat an agent was created for, the run a channel serves,
// the chat the window shows), never by a tool argument or the renderer.
// The panel shows the tabs of the chat in view. Orion opens at most
// MAX_CHAT_TABS tabs in a chat (the user's own tabs do not count); past MAX_LOADED_TABS pages loaded in all, the least
// recently used tab of an idle chat out of view is unloaded (it keeps its
// address and title, and loads again when used or its chat is viewed), and
// a chat's tabs close when it is settled (Done) or closed (#810).
//
// A bot and its scheduled runs use the same profile for sign-ins. A
// specialist can have its own or use Orion's shared one. Bookmarks are
// shared across profiles. Cookies and site data stay in the browser.
// The model sees only the pages it is shown.
//
// Each tab is a WebContentsView. The tab on display sits in the main window
// at the bounds the renderer reports. Every other tab sits in a hidden
// holder window: a view outside any window (or in a minimized one) stops
// rendering and answering input, a view in a hidden window does not.
import { app, BrowserWindow, Menu, WebContentsView, clipboard, dialog, session, shell } from "electron";
import { mkdirSync, readFileSync, statSync } from "node:fs";
import { basename } from "node:path";
import { canGoBack, createPageDriver, PageRefusal } from "./browser-driver.js";
import { isWebUrl, isTabId, browserOperationEffect, MAX_WAIT_MS } from "../browser/operations.js";
import { pageRequestNotes } from "../browser/page-requests.js";
import { refuseBluetoothChoice, refuseDevicePermissions } from "../browser/devices.js";
import { hardenedPagePreferences } from "./page-hardening.js";
import { createScreenshotStore } from "../browser/screenshots.js";
import { claimProfile, refreshProfileClaim, releaseProfile, PROFILE_REFRESH_MS, PROFILE_HELD_BY_BACKGROUND, PROFILE_HELD_BY_WINDOW } from "../browser/profile-owner.js";
import { browserUserAgent, addressToUrl, safeFileName, uniquePath, downloadPathTaken, trimDownloads, nextPageZoom, linkAddress } from "../browser/addresses.js";
import { parseBookmarksHtml, looksLikeBookmarksFile, MAX_IMPORT_BYTES } from "../browser/bookmark-import.js";
import { certificateChoices, certificateSite, certificateWaitNote, checkCertificateAnswer, MAX_CERTIFICATE_CHOICES } from "../browser/client-certificates.js";
import { recordDiagnostic } from "../diagnostics.js";
import { browserShortcut, shortcutFor } from "./shortcuts.js";
import { validPanelBounds } from "./zoom.js";
import { fillApprovalText, typedText } from "../browser/fill-form.js";
import { uploadApprovalText } from "../browser/upload-approval.js";
import { pageMenuTemplate } from "../browser/page-menu.js";
import { createBookmarkStore, bookmarkMatches, MAX_LISTED_BOOKMARKS } from "../browser/bookmarks.js";
import { activityOf, targetName } from "../browser/activity.js";
import { createBrowserProfiles } from "./browser-profiles.js";
import { createVisitStore, visitUrl, MAX_LISTED_VISITS } from "../browser/visits.js";
import { writeOutputFile } from "../output-files.js";
import { notExecuted, outcomeUnknown } from "../tool-results.js";
import { abortableSleep, waitOrAbort } from "../abortable-sleep.js";

const HOLDER_SIZE = Object.freeze({ width: 1280, height: 800 });
// Tabs Orion may have open in one chat (or one run), loaded or not
// (#810). Tabs the user opens are not counted and never refused by it.
export const MAX_CHAT_TABS = 8;
// Pages loaded at once in every chat together. Past it, idle chats' tabs
// out of view are unloaded, least recently used first (#810).
export const MAX_LOADED_TABS = 24;
const MAX_DOWNLOADS = 20;
// Pages a Back or Forward history menu lists, nearest first.
const MAX_HISTORY_ITEMS = 15;
// The longest label a native menu row has (a page's title or address).
const MAX_MENU_LABEL = 70;
// Closed tabs the user can open again (Ctrl+Shift+T), newest last.
const MAX_CLOSED_TABS = 10;
// The longest text find in page looks for.
export const MAX_FIND_CHARS = 200;
// A load that did not fail: the page itself stopped it, or it was a download.
const LOAD_ABORTED = -3;
// Certificate requests one tab may have waiting; a later one is declined.
const MAX_CERTIFICATE_REQUESTS = 8;
const AGENT_ACTIVE_MS = 4_000;
const AGENT_POINTER_MS = 1_000;
// How long after one of Orion's actions in a tab what the page opens still
// counts as Orion's doing: as long as a browser lets a click open things.
const AGENT_GESTURE_MS = 5_000;
// The longest the first load of a window a page opened waits to be connected.
const FIRST_LOAD_HOLD_MS = 3_000;
const hostOf = (url) => { try { return new URL(url).host; } catch { return ""; } };
const safeCall = (work) => { try { return work(); } catch { return ""; } };
// A page's title or address as one row of a native menu: short, and with
// "&" doubled (a single one would underline the next letter on Windows).
const menuLabel = (text) => {
  const line = String(text ?? "").replace(/\s+/g, " ").trim();
  return (line.length > MAX_MENU_LABEL ? `${line.slice(0, MAX_MENU_LABEL - 1)}…` : line).replace(/&/g, "&&");
};
const BLANK = "about:blank";
// The longest show with wait holds a tab for the user (#234).
const HANDOFF_LIMIT_MS = 10 * 60 * 1000;
const HANDOFF_DEFAULT_REASON = "Take over this tab, then hand it back.";
// The longest note the user gives Orion when handing a tab back (#848).
export const MAX_HAND_BACK_NOTE_CHARS = 500;
// What a chat's timeline in the Library keeps (its newest entries), in memory only.
const MAX_TIMELINE = 60;
// Sites may copy to the clipboard and go fullscreen; nothing else (camera,
// microphone, location, notifications, ...) without a way to ask the user.
const ALLOWED_PERMISSIONS = new Set(["clipboard-sanitized-write", "fullscreen"]);
// Downloads extract_document reads once they are complete.
const DOCUMENT_DOWNLOAD = /\.(pdf|docx|xlsx|pptx|csv|tsv|txt|md)$/i;
const DOWNLOAD_POLL_MS = 250;
// Operations on the saved pages, not on a tab.
const BOOKMARK_OPERATIONS = new Set(["bookmarks", "bookmark", "remove_bookmark"]);
// Every tab's page, whoever opened it. disableDialogs: no native message
// boxes; page dialogs are held by the driver (src/browser/page-dialogs.js)
// and answered in the panel or by Orion. Web features Orion does not use
// are off (src/desktop/page-hardening.js).
const TAB_PREFERENCES = Object.freeze({ sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false,
  backgroundThrottling: false, disableDialogs: true, ...hardenedPagePreferences() });

// Whose a tab is: a run's ("run:<id>"), a chat's ("chat:<id>"), or "" for a
// caller that is neither (no desktop chat names it). A run never sees a
// chat's tabs, nor a chat another chat's.
const scopeKey = ({ run = null, chat = null } = {}) => (run ? `run:${run}` : typeof chat === "string" && chat ? `chat:${chat}` : "");

// options: profilePath (the browser's own profile folder), send(event) to the
// renderer, screenshots (where page screenshots are kept: src/browser/screenshots.js),
// onHandoff({ chatId, kind }) when a chat's tab needs the user,
// bookmarks (the pages saved for later: src/browser/bookmarks.js),
// chatWorking(chatId) whether a chat has a task running or waits on the user
// (its tabs are then never unloaded), maxChatTabs and maxLoadedTabs (#810),
// visits (Orion's own list of visited pages: src/browser/visits.js, #848),
// onHandBackNote({ chat, tab, note }) when the user hands a chat's tab back
// with a note and no operation of Orion's waits there for it: the note is
// then the user's message in that chat (src/desktop/chats.js handBackNote).
export function createBrowserManager({ profilePath, send = () => {}, screenshots = createScreenshotStore(), onHandoff = () => {}, handoffLimitMs = HANDOFF_LIMIT_MS,
  bookmarks = createBookmarkStore(), chatWorking = () => false, maxChatTabs = MAX_CHAT_TABS, maxLoadedTabs = MAX_LOADED_TABS, visits = createVisitStore(),
  onHandBackNote = () => {}, computerForChat = () => null } = {}) {
  const tabs = new Map();
  const downloads = [];
  // The downloads still in progress, by id: what Cancel stops.
  const downloadItems = new Map();
  // Addresses of the tabs closed lately, for reopen: { url, scope }.
  const closedTabs = [];
  // Each scope's active tab: the one its panel shows (#809 builds on it).
  const activeTabs = new Map();
  // The pages not destroyed yet, closed ones included: any of them may still
  // ask for a client certificate.
  const openPages = new Set();
  let mainWindow = null, holder = null, claimed = false;
  let panelBounds = null, nextTab = 1, nextDownload = 1, nextCertificateRequest = 1, disposed = false, stateTimer = null, choosingFiles = false;
  // The chat the window shows (decided in the main process); null: none yet.
  let chatInView = null;
  // A request from the panel can arrive after another bot took its place.
  // The id only confirms the selection. It cannot address an off-screen bot.
  function viewScope(chatId = chatInView) {
    if (chatId !== chatInView) throw new Error("The bot in view has changed. Try again.");
    return scopeKey({ chat: chatInView });
  }
  const activeIn = (scope) => activeTabs.get(scope) ?? null;
  // The window closed while chats keep working: nobody can see or hear a page.
  let windowless = false;

  const profiles = createBrowserProfiles({ root: profilePath, visits, computerForChat, open: openProfile, claim: claimRoot });
  function claimRoot() {
    if (claimed) return;
    mkdirSync(profilePath, { recursive: true, mode: 0o700 });
    // One Orion process at a time opens the profile (src/browser/profile-owner.js):
    // another one's browser has no tabs until this one has exited.
    if (!claimProfile(profilePath)) throw new PageRefusal(windowless ? PROFILE_HELD_BY_WINDOW : PROFILE_HELD_BY_BACKGROUND);
    // The profile stays open until this process exits, and so does the claim.
    setInterval(() => { try { refreshProfileClaim(profilePath); } catch { /* the next refresh tries again */ } }, PROFILE_REFRESH_MS).unref?.();
    process.once("exit", () => { try { releaseProfile(profilePath); } catch { /* replaced by the next owner */ } });
    claimed = true;
  }

  function openProfile(path) {
    const browserSession = session.fromPath(path);
    browserSession.setUserAgent(browserUserAgent(browserSession.getUserAgent()));
    browserSession.setPermissionRequestHandler((_contents, permission, callback) => callback(ALLOWED_PERMISSIONS.has(permission)));
    browserSession.setPermissionCheckHandler((_contents, permission) => ALLOWED_PERMISSIONS.has(permission));
    refuseDevicePermissions(browserSession);
    browserSession.on("will-download", trackDownload);
    browserSession.webRequest.onBeforeRequest({ urls: ["<all_urls>"], types: ["mainFrame"] }, holdFirstLoad);
    return browserSession;
  }

  // A window a page opened starts loading its page at once. That load waits
  // here, a moment, until the window is connected (see adopt): its first
  // page is then set up like every other before any of its scripts run.
  function holdFirstLoad(details, proceed) {
    const tab = [...tabs.values()].find((item) => item.connecting && !item.view.webContents.isDestroyed() && item.view.webContents.id === details.webContentsId);
    if (!tab) { proceed({}); return; }
    let timer;
    const limit = new Promise((resolve) => { timer = setTimeout(resolve, FIRST_LOAD_HOLD_MS); });
    Promise.race([tab.connecting, limit]).then(() => { clearTimeout(timer); proceed({}); });
  }

  // Downloads go straight to the Downloads folder under a name no file has;
  // no dialog interrupts the user or stalls the agent.
  function trackDownload(event, item, contents) {
    // A late or unowned response must never fall back to the shared profile.
    const from = contents && [...tabs.values()].find(tab => !tab.unloaded && tab.view.webContents === contents);
    if (disposed || !from || contents.isDestroyed()) { event.preventDefault(); return; }
    // Refuse the download if the bot's folder is unavailable. A different
    // bot's folder or the user's Downloads would be the wrong destination.
    let path;
    try {
      const folder = profiles.downloads(from.scope, app.getPath("downloads"));
      path = uniquePath(folder, safeFileName(item.getFilename()), candidate => downloadPathTaken(candidate, downloads));
      item.setSavePath(path);
    } catch { event.preventDefault(); return; }
    const sequence = nextDownload++;
    const entry = { id: `d${sequence}`, sequence, name: basename(path), path, state: "progressing", received: 0, total: item.getTotalBytes(),
      tab: from.id, scope: from.scope,
      // Where it came from (the site, for the panel's list), and whether
      // Orion's action started it.
      host: hostOf(linkAddress(safeCall(() => item.getURL()))), byAgent: Boolean(from.run || agentCaused(from)) };
    downloads.unshift(entry);
    trimDownloads(downloads, MAX_DOWNLOADS);
    downloadItems.set(entry.id, item);
    item.on("updated", () => { entry.received = item.getReceivedBytes(); entry.total = item.getTotalBytes(); publishSoon(); });
    item.once("done", (_done, state) => { downloadItems.delete(entry.id); entry.state = state; entry.received = item.getReceivedBytes(); publish(); });
    publish();
  }

  function holderWindow() {
    if (!holder || holder.isDestroyed()) {
      // Never shown and never loads a page of its own. It must not hold up
      // quitting: if it is closed, the next placement makes another.
      holder = new BrowserWindow({ ...HOLDER_SIZE, useContentSize: true, show: false, skipTaskbar: true, title: "Orion browser",
        webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } });
    }
    return holder;
  }

  const mainUsable = () => Boolean(mainWindow) && !mainWindow.isDestroyed() && mainWindow.isVisible() && !mainWindow.isMinimized();
  // Only the active tab of the chat in view is on display; a run's never is.
  const displayed = (tab) => !tab.run && tab.scope === viewScope() && tab.id === activeIn(tab.scope) && panelBounds !== null && mainUsable();

  // Closing a tab can outpace Chromium's close event. Conversely, a view
  // can lose its webContents while its unloaded tab stays in the list.
  function livePage(tab, view = tab.view) {
    return !disposed && tabs.get(tab.id) === tab && !tab.unloaded && tab.view === view &&
      Boolean(view.webContents) && !view.webContents.isDestroyed();
  }

  // Puts a tab's view where it belongs: on display in the main window, or
  // alive but out of sight in the holder. A page that failed to load leaves
  // the panel's own message about it in view, with a way to try again.
  function place(tab) {
    if (!livePage(tab)) return;
    const target = displayed(tab) && !tab.loadError && !tab.crashed ? mainWindow : holderWindow();
    if (tab.host !== target) {
      if (tab.host && !tab.host.isDestroyed()) tab.host.contentView.removeChildView(tab.view);
      target.contentView.addChildView(tab.view);
      tab.host = target;
    }
    tab.view.setBounds(target === mainWindow ? panelBounds : { x: 0, y: 0, ...HOLDER_SIZE });
  }
  const placeAll = () => { for (const tab of tabs.values()) place(tab); };

  function tabView(tab) {
    // An unloaded tab loads again as its chat comes into view; until then
    // the panel has its address and title.
    if (tab.unloaded) {
      return { id: tab.id, title: tab.unloaded.title, url: tab.unloaded.url, loading: true, canGoBack: false, canGoForward: false, agent: false, crashed: false,
        bookmark: bookmarks.find(tab.unloaded.url)?.id ?? null, dialog: null, failed: null, certificate: null, handoff: null,
        byAgent: tab.owner === "agent", unloaded: true, link: null, zoom: 100, loadStage: null, activity: null, takenOver: null, ...tabRecord(tab) };
    }
    const contents = tab.view.webContents;
    const history = contents.navigationHistory;
    const agent = Date.now() - tab.agentAt < AGENT_ACTIVE_MS;
    return {
      ...tabRecord(tab),
      // What Orion is doing here, for the line under the page: the
      // operation and its control's name (activityOf), shown while Orion is
      // shown working here.
      activity: agent && tab.activity ? { ...tab.activity } : null,
      // A tab opened for an address is loading from the start, not a blank
      // page waiting for one (the panel puts the keyboard in a blank tab's address bar).
      id: tab.id, title: String(contents.getTitle() || "").slice(0, 200), url: contents.getURL(), loading: tab.opening || contents.isLoadingMainFrame(),
      // Not back to the blank page every tab starts on: there is nothing there.
      canGoBack: canGoBack(history), canGoForward: history.canGoForward(),
      // Who opened it (Orion's count toward its limit), and whether its
      // page was unloaded to save memory (it loads again when shown).
      byAgent: tab.owner === "agent", unloaded: false,
      // The link under the pointer, the user's or Orion's: { url, agent },
      // or null. Orion's pointer stays where it last acted: its link is
      // shown as long as Orion is shown working here.
      link: tab.link && (!tab.link.agent || Date.now() - tab.agentAt < AGENT_ACTIVE_MS) ? { ...tab.link } : null,
      // The page's zoom in percent (per site; 100 is none).
      zoom: Math.round((Number(safeCall(() => contents.getZoomFactor())) || 1) * 100),
      // How far a load has come: "start", "response", "dom", or null when none runs.
      loadStage: tab.loadStage ?? null,
      // Orion acted in this tab moments ago.
      agent,
      crashed: tab.crashed === true,
      // The id of this page's bookmark, or null when it is not saved.
      bookmark: bookmarks.find(contents.getURL())?.id ?? null,
      // A page dialog (alert, confirm, prompt) waiting for an answer.
      dialog: tab.driver.pendingDialog(),
      // The page could not be loaded: { error (Chromium's code), url }, or null.
      failed: tab.loadError ? { ...tab.loadError } : null,
      // A site waiting for the user to choose a client certificate.
      certificate: certificateView(tab),
      // Orion handed this tab to the user: { reason, waiting } (waiting: it
      // holds its work until they hand it back), or null.
      handoff: tab.handoff ? { reason: tab.handoff.reason, waiting: tab.handoff.waiting, ...(tab.handoff.since ? { since: tab.handoff.since } : {}) } : null,
      // The user took this tab over: { since, waiting } (waiting: an
      // operation of Orion's waits for them to hand it back), or null.
      takenOver: tab.takenOver ? { since: tab.takenOver.since, waiting: tab.takenOver.waiting > 0 } : null,
    };
  }

  // A tab's own record, for its tooltip: when it was opened, and the last
  // operation Orion ran there and when ({ operation, at }), or null.
  function tabRecord(tab) {
    return { openedAt: tab.openedAt, lastAction: tab.lastAction ? { ...tab.lastAction } : null };
  }

  // --- Client certificates (src/browser/client-certificates.js) -------------

  // The oldest request of a tab, as the panel shows it; null when none waits.
  function certificateView(tab) {
    const request = tab.certificateRequests[0];
    return request ? { id: request.id, site: request.site, choices: request.choices } : null;
  }

  // Once disposed, the listener stays until the last page is gone: a page
  // still closing would otherwise get Electron's default.
  function stopAnsweringCertificates() {
    if (disposed && !openPages.size) app.removeListener("select-client-certificate", onCertificateRequest);
  }

  function needsUser(tab, kind) {
    if (windowless || tab.run || !tab.scope.startsWith("chat:")) return;
    try { onHandoff({ chatId: tab.scope.slice(5), kind }); } catch { /* attention only */ }
  }

  // A site asks one of the browser's tabs for a client certificate: the
  // request waits for the user's choice in the Browser panel.
  function onCertificateRequest(event, contents, url, list, callback) {
    // Never Electron's own handling: it sends the first certificate unasked.
    event.preventDefault();
    const tab = disposed ? null : [...tabs.values()].find((item) => !item.unloaded && item.view.webContents === contents);
    // Not a live tab (closed, unloaded, or Orion is quitting): no certificate.
    if (!tab) { callback(); return; }
    recordDiagnostic("browser_certificate_request", { count: list.length });
    if (tab.certificateRequests.length >= MAX_CERTIFICATE_REQUESTS) { callback(); return; }
    const offered = list.slice(0, MAX_CERTIFICATE_CHOICES);
    tab.certificateRequests.push({ id: `c${nextCertificateRequest++}`, site: certificateSite(url), list: offered, choices: certificateChoices(offered), callback });
    if (tab.certificateRequests.length === 1) needsUser(tab, "certificate");
    // The choice is made in the panel: it gets the keyboard when the tab is on display.
    if (displayed(tab)) mainWindow.webContents.focus();
    publish();
  }

  // Forgets a tab's waiting requests without answering them: the load that
  // asked is gone. (Answering "no certificate" would be remembered for the
  // site until Orion restarts.)
  function dropCertificateRequests(tab) {
    if (!tab.certificateRequests.length) return;
    tab.certificateRequests = [];
    if (!disposed) publish();
  }

  // The user's choice: a place in the request's list, or null for none.
  function answerCertificateRequest(tab, requestId, index) {
    const position = tab.certificateRequests.findIndex((request) => request.id === requestId);
    if (position < 0) return false;
    const request = tab.certificateRequests[position];
    const chosen = index === null ? null : request.list[index];
    if (chosen === undefined) throw new Error("That certificate is not one of the choices.");
    tab.certificateRequests.splice(position, 1);
    try { if (chosen) request.callback(chosen); else request.callback(); }
    catch { /* the load that asked is gone */ }
    recordDiagnostic("browser_certificate_answer", { kind: chosen ? "chosen" : "none" });
    publish();
    return true;
  }

  // What Orion is told about a tab that waits for the user's certificate.
  // In an unattended run, or once the window has closed, nobody can choose one.
  function certificateWait(tab, unattended = false) {
    const request = tab.certificateRequests[0];
    if (!request) return {};
    const note = unattended || windowless ? nobodyThereNote(request.site, "asks for the user's client certificate (a smart card or a certificate on this computer)", unattended)
      : certificateWaitNote(request.site);
    return { certificate_request: { site: request.site, answered_by: "the user" }, note };
  }

  // A step only the user can take, met where nobody can take it: an
  // unattended run (a scheduled or bot run), or a chat still working after
  // the window closed. It reports the site instead of waiting for nobody.
  function nobodyThereNote(site, need, unattended) {
    if (!unattended) {
      return `${site || "This site"} ${need}, and Orion's window is closed, so nobody can do it now. Do not wait or try to get around it: ` +
        "finish what you can without it and say in your reply which site needs the user, so they can do it in the Browser panel when they open Orion again.";
    }
    return `${site || "This site"} ${need}, and nobody is watching this unattended run to do it. Do not wait or try to get around it: ` +
      "end the run and report which site needs the user, so they can do it once in the Browser panel of Orion's desktop app before the next run.";
  }

  // A tab that is still there: loaded, or unloaded with its address kept.
  const present = (tab) => Boolean(tab.unloaded) || livePage(tab);
  const tabsIn = (scope) => [...tabs.values()].filter((tab) => tab.scope === scope && present(tab));

  // What a tab waits on the user for, or null: a client certificate to
  // choose, a hand-off to hand back, or a page's dialog to answer.
  function waitsFor(tab) {
    if (tab.certificateRequests.length) return "certificate";
    if (tab.handoff?.waiting) return "handoff";
    if (!tab.unloaded && !tab.view.webContents.isDestroyed() && tab.driver?.pendingDialog()) return "dialog";
    return null;
  }

  // The chats whose browser waits on the user (#809), each once with what
  // its first waiting tab needs: [{ chat, kind }]. The sidebar marks them
  // "Needs you"; the panel itself stays with the chat in view. A run's tabs
  // are never in a panel, so they are not listed.
  function waitingChats() {
    const found = new Map();
    for (const tab of tabs.values()) {
      if (tab.run || !tab.scope.startsWith("chat:") || found.has(tab.scope) || !present(tab)) continue;
      const kind = waitsFor(tab);
      if (kind) found.set(tab.scope, kind);
    }
    return [...found].map(([scope, kind]) => ({ chat: scope.slice(5), kind }));
  }

  // The chats with a tab the user has taken over (#848), each once: the chat
  // shows "Paused" while it works. A run's tabs cannot be taken over.
  function pausedChats() {
    const found = new Set();
    for (const tab of tabs.values()) if (tab.takenOver && !tab.run && tab.scope.startsWith("chat:") && present(tab)) found.add(tab.scope.slice(5));
    return [...found];
  }

  // What the Browser panel shows: the tabs of the chat in view.
  function view() {
    const scope = viewScope();
    const ownBrowser = profiles.ownBrowser(scope);
    return {
      chatId: chatInView, ...(ownBrowser === undefined ? {} : { ownBrowser }), tabs: tabsIn(scope).map(tabView),
      activeTabId: activeIn(scope),
      // The tabs Orion may open in a chat: its tabs on the strip count toward it.
      maxAgentTabs: maxChatTabs,
      // The chat's own downloads, as its tabs, newest first.
      downloads: downloads.filter((entry) => entry.scope === scope).map(({ id, name, state, received, total, host, byAgent }) => ({ id, name, state, received, total, host, byAgent })),
      // Every chat whose browser waits on the user, the one in view included.
      waiting: waitingChats(),
      // Every chat with a tab the user has taken over, the one in view included.
      paused: pausedChats(),
    };
  }

  function publish() {
    clearTimeout(stateTimer); stateTimer = null;
    if (!disposed) send({ type: "browser-state", view: view() });
  }
  // Title, loading and progress changes arrive in bursts.
  function publishSoon() {
    if (stateTimer || disposed) return;
    stateTimer = setTimeout(publish, 80);
  }

  // --- Visited pages and each chat's timeline (#848) --------------------------

  // Each chat's browsing in time order, for the Library's "This chat": pages
  // loaded and tabs closed, by the user or by Orion. In memory
  // only; it goes with the chat (endChat) and with browsing data.
  const timelines = new Map();
  // Who a tab's page change is by: Orion while its action there runs or
  // has just run, else the user.
  const doneBy = (tab) => (tab.agentRunning > 0 || agentCaused(tab) ? "agent" : "user");
  function remember(tab, kind, by, page = {}) {
    if (tab.run || !tab.scope.startsWith("chat:")) return;
    const url = visitUrl(page.url);
    if (kind === "visited" && !url) return;
    const entries = timelines.get(tab.scope) ?? [];
    entries.push({ at: Date.now(), kind, by, tab: tab.id, url: url ?? "", title: String(page.title ?? "").slice(0, 200) });
    timelines.set(tab.scope, entries.slice(-MAX_TIMELINE));
  }
  // A chat's tab loaded a page: on Orion's visited list and the chat's
  // timeline. A run's browsing is neither.
  function visited(tab, url) {
    if (tab.run || !tab.scope.startsWith("chat:")) return;
    const by = doneBy(tab);
    profiles.history(tab.scope).record({ url, title: "", by, chat: tab.scope.slice(5) });
    remember(tab, "visited", by, { url });
  }
  // The page's title arrived: the list and the timeline name the page.
  function retitled(tab) {
    if (tab.run || !tab.scope.startsWith("chat:") || tab.view.webContents.isDestroyed()) return;
    const contents = tab.view.webContents;
    const url = visitUrl(contents.getURL());
    const title = contents.getTitle();
    if (!url || !title) return;
    profiles.history(tab.scope).retitle(url, title);
    const last = timelines.get(tab.scope)?.findLast((entry) => entry.tab === tab.id && entry.kind === "visited");
    if (last?.url === url) last.title = String(title).slice(0, 200);
  }

  // --- Bookmarks (src/browser/bookmarks.js) ---------------------------------

  // A bookmark as the panel lists it. by: who saved it, "user" or "agent";
  // folder: "" for none.
  const bookmarkView = ({ id, url, title, note, folder, by }) => ({ id, url, title, note, folder, by });
  // A bookmark as Orion is told of it.
  const agentBookmark = ({ id, url, title, note, folder, by, savedAt }) => ({ id, title, url, ...(note ? { note } : {}), ...(folder ? { folder } : {}),
    saved_by: by === "agent" ? "Orion" : "the user", saved: savedAt.slice(0, 10) });

  // The list changed: the panel gets it, and each tab whether its page is saved.
  function bookmarksChanged(kind, by) {
    recordDiagnostic("browser_bookmark", { kind, origin: by });
    if (disposed) return;
    send({ type: "browser-bookmarks", bookmarks: bookmarks.list().map(bookmarkView) });
    publish();
  }

  // Saves a page for later; resolves null when its address is not one a
  // bookmark keeps. This is the desktop's main process: the bookmark file's
  // lock is waited for without holding up the window (saveAsync, removeAsync,
  // updateAsync, importManyAsync).
  async function saveBookmark(page, by) {
    const saved = await bookmarks.saveAsync({ ...page, by });
    if (saved) bookmarksChanged(saved.updated ? "updated" : "saved", by);
    return saved;
  }

  async function removeBookmark(id, by) {
    const removed = await bookmarks.removeAsync(id);
    if (removed) bookmarksChanged("removed", by);
    return removed;
  }

  // The browser tool's bookmark operations. They are the user's list, the
  // same for a chat and a run; a tab is still only the caller's own.
  async function bookmarkOperation(operation, args, scope) {
    if (operation === "bookmarks") {
      const all = bookmarks.list();
      const matching = args.query === undefined ? all : all.filter((bookmark) => bookmarkMatches(bookmark, args.query));
      return { ok: true, bookmarks: matching.slice(0, MAX_LISTED_BOOKMARKS).map(agentBookmark), total: all.length,
        ...(matching.length > MAX_LISTED_BOOKMARKS ? { note: `Showing the newest ${MAX_LISTED_BOOKMARKS} of ${matching.length}; narrow them with query.` } : {}) };
    }
    // A full list, or a file that cannot be written: the list is as it was.
    const unchanged = async (work) => { try { return await work(); } catch (error) { throw new PageRefusal(`${error.message} The bookmarks were not changed.`); } };
    if (operation === "remove_bookmark") {
      const removed = await unchanged(() => removeBookmark(args.bookmark_id, "agent"));
      if (!removed) throw new PageRefusal(`There is no bookmark ${args.bookmark_id}. Use operation bookmarks to list them.`);
      return { ok: true, removed: agentBookmark(removed) };
    }
    // The page's whole address: a result's is shortened for the model. An
    // unloaded tab is not loaded for it, and one loading again has a blank
    // page until its reload lands: both bookmark the address they kept (#995).
    const tab = args.tab === undefined ? null : agentTab(args.tab, scope, { wake: false });
    const kept = tab?.unloaded ?? tab?.reloading;
    const page = kept ? { url: kept.url, title: kept.title }
      : tab ? { url: tab.view.webContents.getURL(), title: tab.view.webContents.getTitle() } : { url: args.url };
    const saved = await unchanged(() => saveBookmark({ url: page.url, title: args.title ?? page.title, note: args.note }, "agent"));
    if (!saved) throw new PageRefusal(args.tab === undefined ? "That address cannot be bookmarked." : "This tab has no web page to bookmark.");
    return { ok: true, bookmark: agentBookmark(saved.bookmark), ...(saved.updated ? { already_saved: true } : {}),
      note: "The user sees it under Bookmarks in the Browser panel." };
  }

  // Only web pages: never file:, chrome: or another app's link scheme.
  const blockUnlessWeb = (event, url) => { if (!isWebUrl(url)) event.preventDefault(); };

  // Whether what a tab's page does now follows from Orion's action there
  // (a click that opens a link in a new tab) and not from the user's.
  const agentCaused = (tab) => tab.acting > 0 || Date.now() - tab.actedAt < AGENT_GESTURE_MS;

  // The page of a tab asked for something it does not get (a kind from
  // src/browser/page-requests.js). Orion is told with its next result in that
  // tab when its own action led to it; the user's own browsing is not reported.
  function refusePageRequest(tab, kind) {
    if (agentCaused(tab)) tab.refusedRequests.add(kind);
  }

  // owner: who opened the tab, "user" or "agent". Orion closes only its own.
  // scope: whose tab it is (scopeKey): the chat or run that opened it, the
  // only one that sees it. run: the scheduled or bot run, when it is a run's
  // (src/browser/run-channel.js). fromPage: the view is a window a page
  // opened, about to load its page.
  function adopt(viewInstance, { activate = true, owner = "user", scope = "", run = null, fromPage = false, opening = false } = {}) {
    const tab = { id: `t${nextTab++}`, view: viewInstance, host: null, owner, scope, run, handoff: null, agentAt: 0, agentRunning: 0, crashed: false, queue: Promise.resolve(), lastStatus: 0, opening,
      // Orion's actions running in the tab, and when the last one ended.
      acting: 0, actedAt: 0, refusedRequests: new Set(),
      // Page loads so far: what was asked of one page is not given to the next.
      loads: 0, certificateRequests: [],
      // When the user or Orion last used it, for unloading (#810); and
      // { url, title } while it is unloaded, and { url, title, landed } from
      // when it loads again until that reload lands.
      usedAt: Date.now(), unloaded: null, reloading: null,
      // For the panel: when it opened, what Orion is doing there (activityOf)
      // and the last operation it ran there ({ operation, at }).
      openedAt: Date.now(), activity: null, lastAction: null,
      // The user took the tab over (#848): { since, release(outcome, note) }
      // while Orion's operations there wait, or null.
      takenOver: null };
    connect(tab, viewInstance, { fromPage });
    tabs.set(tab.id, tab);
    // A run's tab never becomes the panel's: nobody asked to watch it.
    if (activate || (!activeIn(scope) && !run)) activeTabs.set(scope, tab.id);
    placeAll();
    publish();
    return tab;
  }

  // Gives a tab its page: when it is made, and again when an unloaded tab loads.
  function connect(tab, viewInstance, { fromPage = false } = {}) {
    tab.view = viewInstance;
    tab.host = null;
    const contents = viewInstance.webContents;
    // Waking a tab or signing out of sites reloads a page on Orion's
    // initiative. Follow that one navigation through server redirects,
    // without re-adding a cleared visit or changing who made it.
    let restoring = null;
    tab.restorePage = (url) => {
      restoring = { url: url ?? contents.getURL(), started: false };
      return url ? contents.loadURL(url) : contents.reload();
    };
    tab.driver = createPageDriver(contents, { isDisplayed: () => displayed(tab), saveImage: screenshots.save, saveTable, onDialogChange: () => dialogChanged(tab),
      waitingForUser: () => tab.certificateRequests.length > 0, onPageRequest: (request) => pageRequested(tab, request) });
    // The page connection needs a document to attach to. A new tab waits for
    // its blank page. A window a page opened has one from the start and is
    // connected as soon as it exists, while its first load waits
    // (holdFirstLoad): its first page too then finds no dialog, print or file
    // window of the system's. Not sooner: inside the call that creates the
    // window, Chromium answers nothing until that first page has loaded.
    // Everything else in the tab waits for the connection.
    const prepare = () => livePage(tab, viewInstance) ? tab.driver.prepare() : undefined;
    const firstDocument = () => new Promise((resolve) => { contents.once("dom-ready", resolve); setTimeout(resolve, 3_000).unref?.(); })
      .then(prepare);
    // Settles either way: whether the window was connected before its page.
    tab.connecting = fromPage ? new Promise((resolve) => { setImmediate(resolve); }).then(prepare).then(() => true, () => false) : null;
    tab.ready = (tab.connecting ? tab.connecting.then((connected) => { tab.connecting = null; return connected ? undefined : firstDocument(); }) : firstDocument()).catch(() => {});
    tab.queue = tab.ready;
    contents.setBackgroundThrottling(false);
    if (windowless) contents.setAudioMuted(true);
    contents.setWindowOpenHandler(({ url }) => {
      // The new tab belongs to whoever made the page open it: Orion when its
      // action here did, the user when their own click did. The opener's
      // owner says nothing about that (Orion also works in the user's tabs).
      // A run's tab is the exception: whatever its page opens, however long
      // after the run's last action (a slow sign-in popup), is the run's too,
      // out of the panel and closed when the run ends (#515). Either way it
      // is the opener's chat's or run's tab, never another's.
      const run = tab.run ?? null;
      const owner = run || agentCaused(tab) ? "agent" : "user";
      // Only what Orion opens counts toward its limit in the chat.
      const refused = !isWebUrl(url) ? "not_web" : owner === "agent" && agentOpened(tab.scope) >= maxChatTabs ? "tab_limit" : !makeRoom() ? "loaded_limit" : null;
      if (refused) { refusePageRequest(tab, refused); return { action: "deny" }; }
      // A link or popup the page opens becomes a tab, still tied to its opener
      // (sign-in popups report back to the page that opened them). Electron
      // hands a page's new window only the opener's security preferences:
      // the rest of a tab's are named again, or its dialogs would be native.
      return { action: "allow", overrideBrowserWindowOptions: { webPreferences: { ...TAB_PREFERENCES } },
        createWindow: (options) => adopt(new WebContentsView({ ...options,
          webPreferences: { ...options.webPreferences, session: profiles.session(tab.scope), ...TAB_PREFERENCES } }), { owner, scope: tab.scope, run, activate: !run, fromPage: true }).view.webContents };
    });
    // No Bluetooth device is chosen for a page (Electron would pick the first one found).
    refuseBluetoothChoice(contents, () => refusePageRequest(tab, "bluetooth"));
    contents.on("will-navigate", blockUnlessWeb);
    contents.on("will-redirect", blockUnlessWeb);
    // A page's "leave this page?" prompt must not strand a tab: leaving goes ahead.
    contents.on("will-prevent-unload", (event) => event.preventDefault());
    // A new page load replaces the one that was waiting for a certificate,
    // and the message about one that failed.
    contents.on("did-start-navigation", (details) => {
      if (!details.isMainFrame || details.isSameDocument) return;
      if (restoring && details.url !== BLANK) {
        if (restoring.started || details.url !== restoring.url) restoring = null;
        else restoring.started = true;
      }
      if (details.url !== BLANK) tab.opening = false;
      dropCertificateRequests(tab);
      tab.link = null;
      tab.lastStatus = 0;
      if (tab.loadError || tab.crashed) {
        tab.loadError = null;
        tab.crashed = false;
        place(tab);
        publishSoon();
      }
    });
    // The link under the pointer or keyboard focus, for the line under the
    // page. Orion's own pointer moves fire it too, while its action runs.
    tab.link = null;
    contents.on("update-target-url", (_event, url) => {
      const address = linkAddress(url);
      // The event can arrive just after Orion's action ended: a link that
      // shows up within a moment of it is still under Orion's pointer.
      const agent = tab.agentRunning > 0 || Date.now() - tab.agentAt < AGENT_POINTER_MS;
      const next = address ? { url: address, agent } : null;
      if (next?.url === tab.link?.url && next?.agent === tab.link?.agent) return;
      tab.link = next;
      publishSoon();
    });
    // How far the page's load has come, for the loading line in stages.
    tab.loadStage = null;
    const stage = (name) => () => { tab.loadStage = name; publishSoon(); };
    contents.on("did-start-loading", stage("start"));
    contents.on("dom-ready", () => { if (tab.loadStage) { tab.loadStage = "dom"; publishSoon(); } });
    contents.on("did-stop-loading", stage(null));
    // Ctrl and the mouse wheel in the page zoom it, as in other browsers.
    contents.on("zoom-changed", (_event, direction) => { if (direction === "in" || direction === "out") zoomTab(tab, direction); });
    // The page could not be loaded (no such site, no connection, a bad
    // certificate): the panel says so instead of showing an empty page.
    contents.on("did-fail-load", (_event, code, description, url, isMainFrame) => {
      if (isMainFrame && restoring?.url === url) restoring = null;
      if (!isMainFrame || code === LOAD_ABORTED) return;
      tab.opening = false;
      tab.crashed = false;
      tab.lastStatus = 0;
      tab.loadError = { error: String(description || `error ${code}`).slice(0, 80), url: isWebUrl(url) ? url.slice(0, 4_096) : "" };
      place(tab);
      publish();
    });
    contents.on("found-in-page", (_event, result) => foundInPage(tab, result));
    // The user's right-click in the page they are looking at.
    contents.on("context-menu", (_event, params) => showPageMenu(tab, params));
    contents.on("did-navigate", (_event, url, status) => {
      tab.loads++; tab.lastStatus = status; tab.crashed = false;
      if (url !== BLANK) {
        if (!restoring?.started && restoring?.url !== url) visited(tab, url);
        restoring = null;
      }
      if (tab.loadStage) tab.loadStage = "response";
      publishSoon();
    });
    contents.on("did-navigate-in-page", publishSoon);
    contents.on("page-title-updated", () => { retitled(tab); publishSoon(); });
    contents.on("render-process-gone", (_event, details) => {
      if (details.reason === "clean-exit" || disposed || tab.unloaded || tab.view !== viewInstance) return;
      tab.crashed = true;
      tab.opening = false;
      tab.loadStage = null;
      tab.lastStatus = 0;
      dropCertificateRequests(tab);
      place(tab);
      recordDiagnostic("browser_tab_gone", { kind: String(details.reason).slice(0, 40) });
      publish();
    });
    contents.on("before-input-event", (event, input) => { if (shortcut(tab, input)) event.preventDefault(); });
    openPages.add(contents);
    // A page unloaded here is not the tab going away.
    contents.once("destroyed", () => {
      openPages.delete(contents);
      if (tab.view === viewInstance && !tab.unloaded) forget(tab);
      stopAnsweringCertificates();
    });
  }

  // A tab of its own for a chat, a run or (scope "") a caller that is
  // neither. opening: the tab is for an address, loaded once it is ready.
  function createTab({ activate = true, owner = "user", scope = "", run = null, opening = false } = {}) {
    if (owner === "agent" && agentOpened(scope) >= maxChatTabs) throw new PageRefusal(atTabLimit(scope));
    if (!makeRoom()) throw new PageRefusal(LOADED_LIMIT);
    const tab = adopt(newTabView(scope), { activate, owner, scope, run, opening });
    tab.view.webContents.loadURL(BLANK).catch(() => {});
    return tab;
  }
  const newTabView = scope => new WebContentsView({ webPreferences: { session: profiles.session(scope), ...TAB_PREFERENCES } });

  // A pending address belongs only to the page that was opening when it
  // was requested. A tab woken after unloading has a different page.
  async function loadWhenReady(tab, url, { restore = false } = {}) {
    const view = tab.view;
    const pending = { url };
    tab.pendingAddress = pending;
    try {
      await tab.ready;
      if (tab.pendingAddress !== pending || !livePage(tab, view)) return;
      if (restore) await tab.restorePage(url);
      else await view.webContents.loadURL(url);
    } catch { /* a navigation can be cancelled; did-fail-load reports errors */ }
    finally { if (tab.pendingAddress === pending) tab.pendingAddress = null; }
  }

  // The tabs of a chat or run that Orion opened: what its limit counts.
  const agentOpened = (scope) => tabsIn(scope).filter((tab) => tab.owner === "agent").length;
  const atTabLimit = (scope) => `Orion has ${maxChatTabs} tabs open ${scope.startsWith("run:") ? "in this run" : "for this bot"}, the most allowed.`;
  const LOADED_LIMIT = `All ${maxLoadedTabs} browser pages are in use. Close a tab first.`;

  // --- Unloading idle chats' tabs (#810) -------------------------------------

  const loadedCount = () => [...tabs.values()].filter((tab) => !tab.unloaded && !tab.view.webContents.isDestroyed()).length;
  const downloading = (tab) => downloads.some((entry) => entry.state === "progressing" && (entry.tab === tab.id || entry.via === tab.id));

  function stopDownloads(scope) {
    for (let index = downloads.length - 1; index >= 0; index--) {
      const entry = downloads[index];
      if (entry.scope !== scope) continue;
      downloads.splice(index, 1);
      if (entry.state !== "progressing") continue;
      try { downloadItems.get(entry.id)?.cancel(); } catch { /* the item ended meanwhile */ }
    }
  }
  // A tab that may be unloaded: of a chat out of view that is not working,
  // and with nothing waiting in it. A run's tabs and the chat in view's never are.
  function unloadable(tab) {
    if (tab.unloaded || tab.run || tab.view.webContents.isDestroyed() || tab.scope === viewScope()) return false;
    if (tab.scope.startsWith("chat:") && chatWorking(tab.scope.slice(5))) return false;
    return !tab.agentRunning && !tab.connecting && !tab.reloading && !tab.handoff && !tab.takenOver && !tab.certificateRequests.length && !tab.driver.pendingDialog() && !downloading(tab);
  }

  // Makes room for one more loaded page: unloads the least recently used
  // tabs that may be unloaded. False when none may be and there is no room.
  function makeRoom() {
    let loaded = loadedCount();
    while (loaded >= maxLoadedTabs) {
      const oldest = [...tabs.values()].filter(unloadable).sort((a, b) => a.usedAt - b.usedAt)[0];
      if (!oldest) return false;
      unload(oldest);
      loaded--;
    }
    return true;
  }

  // Closes a tab's page but keeps the tab: its address and title stay, and
  // it loads again when used or its chat comes into view. What the page held
  // (typed text, its place in the page) is gone, which is why only idle
  // chats' tabs with nothing waiting in them are unloaded.
  function unload(tab) {
    const contents = tab.view.webContents;
    const url = tab.pendingAddress?.url || tab.loadError?.url || contents.getURL();
    tab.pendingAddress = null;
    tab.unloaded = { url: isWebUrl(url) ? url : BLANK, title: String(contents.getTitle() || "").slice(0, 200) };
    tab.loadError = null; tab.crashed = false; tab.opening = false;
    tab.driver.dispose();
    detachView(tab);
    try { contents.close({ waitForBeforeUnload: false }); } catch { /* already gone */ }
    recordDiagnostic("browser_tab_unloaded", { count: loadedCount() });
  }

  // Loads an unloaded tab again, at its address. What is asked of the tab
  // waits for the load (its queue). Past the loaded limit it still loads: a
  // tab in use or in view must work, and the next tab opened makes room.
  function wake(tab) {
    tab.usedAt = Date.now();
    if (!tab.unloaded) return tab;
    const { url, title } = tab.unloaded;
    makeRoom();
    tab.unloaded = null;
    connect(tab, newTabView(tab.scope));
    const contents = tab.view.webContents;
    contents.loadURL(BLANK).catch(() => {});
    if (url !== BLANK) {
      tab.opening = true;
      // The page can disappear without its load settling. Closing the tab
      // releases the queue too. Losing just the window ends only a show:
      // background work still needs the page to finish loading (#995).
      const reloading = { url, title, loaded: Promise.withResolvers(), show: Promise.withResolvers() };
      tab.reloading = reloading;
      tab.queue = reloading.loaded.promise.then(() => {
        reloading.show.resolve();
        if (tab.reloading === reloading) tab.reloading = null;
      });
      loadWhenReady(tab, url, { restore: true }).then(reloading.loaded.resolve);
    }
    placeAll();
    publishSoon();
    return tab;
  }

  // The chat the window shows: its tabs are the panel's, and load again if
  // they were unloaded. Called by the main process, never with an id from
  // the renderer it has not checked.
  function showChat(chatId) {
    const next = typeof chatId === "string" && chatId ? chatId : null;
    if (next === chatInView) return;
    chatInView = next;
    for (const tab of tabsIn(viewScope())) wake(tab);
    placeAll();
    publish();
  }

  // Keyboard shortcuts while the page has focus. Returns true when handled.
  // They are the user's: a key Orion presses in a page goes to the page.
  function shortcut(tab, input) {
    if (input.type !== "keyDown" || input.isAutoRepeat || input.isComposing || tab.agentRunning) return false;
    const command = input.control || input.meta;
    // Leave AltGr and other Control+Alt combinations to the page.
    if (command && input.alt) return false;
    const key = String(input.key).toLowerCase();
    // Shift reloads without the cache, as in other browsers.
    if ((command && key === "r") || key === "f5") { reloadTab(tab, { fresh: input.shift }); return true; }
    // Ctrl+= / Ctrl+- / Ctrl+0 zoom the page, not Orion's text.
    const browserAction = command ? browserShortcut(key, input.shift) : null;
    if (browserAction?.startsWith("zoom-")) { zoomTab(tab, browserAction.slice(5)); return true; }
    const history = tab.view.webContents.navigationHistory;
    if (input.alt && key === "arrowleft") { if (canGoBack(history)) history.goBack(); return true; }
    if (input.alt && key === "arrowright") { if (history.canGoForward()) history.goForward(); return true; }
    if (command && key === "w") { closeTab(tab.id); return true; }
    // The panel in the app's window handles the other browser commands.
    if (browserAction) {
      if (mainUsable()) mainWindow.webContents.focus();
      send({ type: "browser-shortcut", action: browserAction });
      return true;
    }
    // The app's own shortcuts (src/desktop/shortcuts.js) work here too: the
    // app's page gets the keyboard and runs the action.
    const app = shortcutFor(input, { mac: process.platform === "darwin" });
    if (app) {
      if (mainUsable()) mainWindow.webContents.focus();
      send({ type: "app-shortcut", action: app.id, ...(app.index !== undefined ? { index: app.index } : {}) });
      return true;
    }
    return false;
  }

  // A dialog on the tab the user is looking at takes the keyboard to the
  // panel, where its answer buttons are.
  function dialogChanged(tab) {
    if (disposed) return;
    if (tab.driver.pendingDialog() && displayed(tab)) mainWindow.webContents.focus();
    publish();
  }

  // The page asked for what would open a window of the system's: a file
  // chooser, printing or a color chooser. No such window opens for a page. What Orion's own
  // action led to is told with its result; the user's own click on a file
  // field gets Orion's file window instead.
  function pageRequested(tab, request) {
    if (disposed) return;
    if (agentCaused(tab)) { tab.refusedRequests.add(request.kind); return; }
    if (request.kind === "file_chooser") chooseFilesForUser(tab, request);
  }

  // The user clicked a file field in the page they are looking at: they
  // choose in a window Orion opens over its own, one at a time. A page out
  // of sight gets none.
  async function chooseFilesForUser(tab, request) {
    if (choosingFiles || !displayed(tab)) return;
    choosingFiles = true;
    const page = tab.loads, view = tab.view;
    try {
      const chosen = await dialog.showOpenDialog(mainWindow, { properties: ["openFile", ...(request.multiple ? ["multiSelections"] : [])] });
      const pageStillThere = livePage(tab, view) && tab.loads === page;
      if (!chosen.canceled && chosen.filePaths.length && pageStillThere) await request.setFiles(chosen.filePaths);
    } catch { /* the field went away while the user chose */ }
    finally { choosingFiles = false; }
  }

  // Takes a tab's view out of the window that holds it.
  function detachView(tab) {
    const host = tab.host;
    tab.host = null;
    if (!host || host.isDestroyed()) return;
    try { host.contentView.removeChildView(tab.view); } catch { /* the window is going */ }
  }

  // A tab is gone: closed here, or by its own page (a sign-in popup).
  function forget(tab) {
    if (!tabs.delete(tab.id)) return;
    tab.reloading?.loaded.resolve();
    detachView(tab);
    tab.handoff?.answer?.("closed");
    endTakeOver(tab, "closed");
    if (!tab.unloaded) tab.driver.dispose();
    // Its scope's panel falls back to the newest tab of that scope (a run's has none).
    if (activeIn(tab.scope) === tab.id) {
      const newest = tab.run ? null : tabsIn(tab.scope).at(-1)?.id ?? null;
      if (newest) activeTabs.set(tab.scope, newest); else activeTabs.delete(tab.scope);
    }
    if (!disposed) { placeAll(); publish(); }
  }

  const noTab = (id) => new PageRefusal(`There is no tab ${String(id).slice(0, 12)}. Use operation tabs to list the open tabs.`);

  // A tab that is still there, loaded or not, whoever's it is.
  function requireTab(id) {
    const tab = isTabId(id) ? tabs.get(id) : null;
    if (!tab || !present(tab)) throw noTab(id);
    return tab;
  }

  // remember: the user can open its page again (reopen).
  // by: who closed it, "user" or "agent", for the chat's timeline.
  function closeTab(id, { remember: reopenable = true, by = "user" } = {}) {
    const tab = requireTab(id);
    if (reopenable) {
      const url = tab.unloaded?.url || tab.pendingAddress?.url || tab.loadError?.url || safeCall(() => tab.view.webContents.getURL());
      rememberClosed(tab, url);
      remember(tab, "closed", by, { url, title: tab.unloaded?.title || safeCall(() => tab.view.webContents.getTitle()) });
    }
    detachView(tab);
    if (!tab.unloaded) tab.view.webContents.close({ waitForBeforeUnload: false });
    forget(tab);
    return true;
  }

  // The tab its scope's panel shows.
  function activate(id) {
    const tab = wake(requireTab(id));
    activeTabs.set(tab.scope, tab.id);
    placeAll();
    publish();
    return true;
  }

  // A tab the user can see is closed: its page can be opened again, in the
  // same chat. A run's tabs were never the user's to see.
  function rememberClosed(tab, url) {
    if (disposed || tab.run || !present(tab)) return;
    if (!isWebUrl(url) || url === BLANK) return;
    closedTabs.push({ url, scope: tab.scope });
    if (closedTabs.length > MAX_CLOSED_TABS) closedTabs.shift();
  }

  // --- Zoom, reload and the native lists (the user's) ------------------------

  // Zooms a tab's page a step (direction "in", "out" or "reset"). Chromium
  // keeps the level for the page's site, so every tab of that site follows
  // while Orion runs. Returns the new level in percent.
  function zoomTab(tab, direction) {
    if (tab.unloaded || tab.view.webContents.isDestroyed()) return 100;
    const contents = tab.view.webContents;
    const factor = nextPageZoom(Number(safeCall(() => contents.getZoomFactor())) || 1, direction);
    contents.setZoomFactor(factor);
    publishSoon();
    return Math.round(factor * 100);
  }

  // Reloads the page (fresh: without the browser's cache), or tries again
  // the address that failed to load.
  function reloadTab(tab, { fresh = false } = {}) {
    const contents = tab.view.webContents;
    if (tab.loadError?.url) contents.loadURL(tab.loadError.url).catch(() => {});
    else if (fresh) contents.reloadIgnoringCache();
    else contents.reload();
  }

  // The native menu of a tab's pages before (back) or after (forward) the
  // one shown, nearest first; choosing one goes there. A menu is drawn by
  // the system, over the page, so nothing of the app's covers it.
  function historyMenu(tab, direction) {
    const contents = tab.view.webContents;
    const history = contents.navigationHistory;
    const entries = history.getAllEntries();
    const active = history.getActiveIndex();
    const step = direction === "back" ? -1 : 1;
    const template = [];
    for (let index = active + step; index >= 0 && index < entries.length && template.length < MAX_HISTORY_ITEMS; index += step) {
      const { url, title } = entries[index];
      if (!isWebUrl(url) || url === BLANK) continue;
      template.push({ label: menuLabel(title || url), click: () => {
        // Only the page the row named: the history may have changed meanwhile.
        if (!contents.isDestroyed() && history.getAllEntries()[index]?.url === url) history.goToIndex(index);
      } });
    }
    if (template.length && mainUsable()) Menu.buildFromTemplate(template).popup({ window: mainWindow });
    return template.length;
  }

  // The native list of every tab of the chat in view, for the tabs the strip
  // has no room for ("+3"); choosing one shows it. The shown tab is checked.
  function tabMenu(chatId) {
    const scope = viewScope(chatId);
    const active = activeIn(scope);
    const template = tabsIn(scope).map((tab) => {
      const { title, url } = tabView(tab);
      const name = title || (url && url !== BLANK ? hostOf(url) : "") || "New tab";
      const host = hostOf(url);
      const label = `${name}${host && host !== name ? ` — ${host}` : ""}${tab.owner === "agent" ? " · Orion" : ""}${tab.unloaded ? " (reloads when opened)" : ""}`;
      return { label: menuLabel(label), type: "checkbox", checked: tab.id === active, click: () => {
        if (tabs.get(tab.id) === tab && present(tab) && tab.scope === viewScope()) activate(tab.id);
      } };
    });
    if (template.length && mainUsable()) Menu.buildFromTemplate(template).popup({ window: mainWindow });
    return template.length;
  }

  // --- Find in page and the page's menu (the user's) ------------------------

  // Chromium's answer to a find: how many matches, and which one is shown.
  function foundInPage(tab, { activeMatchOrdinal = 0, matches = 0 } = {}) {
    if (disposed) return;
    send({ type: "browser-find", tab: tab.id, active: Number(activeMatchOrdinal) || 0, matches: Number(matches) || 0 });
  }

  // The menu for the user's right-click on a page on display. Not for a
  // right-click Orion sent: that one is the page's.
  function showPageMenu(tab, params) {
    if (disposed || agentCaused(tab) || tab.agentRunning || !displayed(tab)) return;
    const contents = tab.view.webContents;
    const history = contents.navigationHistory;
    const live = (work) => () => { if (!contents.isDestroyed()) work(); };
    const template = pageMenuTemplate(params, { canGoBack: canGoBack(history), canGoForward: history.canGoForward() }, {
      openInNewTab: (url) => { try { user.open(url); } catch { /* the tab limit: nothing opens */ } },
      search: (text) => { try { user.open(text); } catch { /* the tab limit */ } },
      copyText: (text) => clipboard.writeText(text),
      copyImage: live(() => contents.copyImageAt(Math.round(params.x), Math.round(params.y))),
      replaceMisspelling: (word) => { if (!contents.isDestroyed()) contents.replaceMisspelling(word); },
      cut: live(() => contents.cut()), copy: live(() => contents.copy()), paste: live(() => contents.paste()), selectAll: live(() => contents.selectAll()),
      back: live(() => { if (canGoBack(history)) history.goBack(); }), forward: live(() => { if (history.canGoForward()) history.goForward(); }),
      reload: live(() => contents.reload()),
    });
    if (template.length) Menu.buildFromTemplate(template).popup({ window: mainWindow });
  }

  // --- The user's side (the Browser panel, over IPC) ------------------------

  function forgetHistory(scope) {
    timelines.delete(scope);
    for (let i = closedTabs.length - 1; i >= 0; i--) if (closedTabs[i].scope === scope) closedTabs.splice(i, 1);
  }

  // A tab of the chat in view, the only ones the panel shows: the renderer
  // cannot act on another chat's tab by its id. wake: an unloaded tab loads.
  function userTab(id, { wake: load = true } = {}) {
    const tab = isTabId(id) ? tabs.get(id) : null;
    if (!tab || !present(tab) || tab.scope !== viewScope()) throw new Error("That tab is not open for this bot.");
    if (load) wake(tab);
    return tab;
  }

  const user = {
    state: view,
    open(address, chatId) {
      const url = address === undefined || address === "" ? BLANK : addressToUrl(address);
      if (!url) throw new Error("Enter a web address.");
      // A tab the user opens belongs to the chat in view (owner decision 8 b).
      const tab = createTab({ scope: viewScope(chatId), opening: url !== BLANK });
      if (url !== BLANK) void loadWhenReady(tab, url);
      return tab.id;
    },
    navigate(id, address) {
      const url = addressToUrl(address);
      if (!url) throw new Error("Enter a web address or something to search for.");
      const tab = userTab(id);
      void loadWhenReady(tab, url);
      if (displayed(tab)) tab.view.webContents.focus();
      return url;
    },
    back: (id) => { const history = userTab(id).view.webContents.navigationHistory; if (canGoBack(history)) history.goBack(); return true; },
    forward: (id) => { const history = userTab(id).view.webContents.navigationHistory; if (history.canGoForward()) history.goForward(); return true; },
    // Reloads the page, or tries again the address that failed to load.
    reload: (id) => { reloadTab(userTab(id)); return true; },
    // Reloads it without the browser's cache (Shift with Reload).
    reloadFresh: (id) => { reloadTab(userTab(id), { fresh: true }); return true; },
    // Zooms the page a step: "in", "out" or "reset". Resolves the level in percent.
    zoom(id, direction) {
      if (!["in", "out", "reset"].includes(direction)) throw new Error("Invalid page zoom.");
      return zoomTab(userTab(id), direction);
    },
    // The tab's history before (back) or after (forward) its page, as a
    // native menu. Resolves how many pages it lists (0: no menu opened).
    historyMenu(id, direction) {
      if (direction !== "back" && direction !== "forward") throw new Error("Invalid history direction.");
      return historyMenu(userTab(id), direction);
    },
    // Every tab of the chat in view, as a native menu.
    tabMenu,
    // Finds text in the page: a new search, or the next (or previous) match.
    // Chromium reports the matches with a browser-find event.
    find(id, text, { forward = true, next = false } = {}) {
      if (typeof text !== "string" || !text || text.length > MAX_FIND_CHARS) throw new Error("Enter text to find.");
      userTab(id).view.webContents.findInPage(text, { forward: forward !== false, findNext: next !== true, matchCase: false });
      return true;
    },
    stopFind(id) { userTab(id).view.webContents.stopFindInPage("keepSelection"); return true; },
    // Opens the tab closed last again. Resolves its tab id, or null when none is left.
    // Only a tab of the chat in view: another chat's closed tabs are its own.
    reopen(chatId) {
      const scope = viewScope(chatId);
      const index = closedTabs.findLastIndex((closed) => closed.scope === scope);
      if (index < 0) return null;
      const id = user.open(closedTabs[index].url);
      closedTabs.splice(index, 1);
      return id;
    },
    stop(id) {
      const tab = userTab(id);
      tab.pendingAddress = null;
      tab.opening = false;
      tab.view.webContents.stop();
      dropCertificateRequests(tab);
      publishSoon();
      return true;
    },
    close: (id) => closeTab(userTab(id, { wake: false }).id),
    activate: (id) => activate(userTab(id).id),
    // The user's answer to a page dialog: OK or Cancel, with a prompt's text.
    async answerDialog(id, dialogId, accept, text) {
      const tab = userTab(id, { wake: false });
      if (tab.unloaded) return false;
      const answered = await tab.driver.answerDialog(dialogId, accept === true, typeof text === "string" ? text : undefined);
      if (answered && displayed(tab)) tab.view.webContents.focus();
      return answered;
    },
    // The user's certificate for a site that asked: its place among the
    // request's choices, or null to continue without one. False when that
    // request is no longer waiting.
    chooseCertificate(id, requestId, index) {
      const tab = userTab(id);
      checkCertificateAnswer(requestId, index);
      const answered = answerCertificateRequest(tab, requestId, index);
      if (answered && displayed(tab)) tab.view.webContents.focus();
      return answered;
    },
    // The user hands back a tab Orion handed them: done (true) or "I can't do
    // this" (false). False when no hand-off is waiting there.
    handoff(id, done) {
      const tab = userTab(id);
      if (!tab.handoff) return false;
      if (tab.handoff.answer) tab.handoff.answer(done === true ? "done" : "declined");
      else { tab.handoff = null; publish(); }
      return true;
    },
    // The user takes a tab over (#848): Orion's operations there wait until
    // they hand it back. False when it is already theirs (taken over, or
    // handed to them by Orion and not handed back).
    takeOver(id) {
      const tab = userTab(id);
      if (tab.takenOver || tab.handoff?.waiting) return false;
      tab.takenOver = { since: Date.now(), waiting: 0, waiters: new Set() };
      recordDiagnostic("browser_take_over", { kind: "taken" });
      publish();
      return true;
    },
    // The user hands a tab they took over back, with an optional note for
    // Orion. The note goes to the operation waiting there, or else into
    // the tab's own chat as the user's message (onHandBackNote); never to
    // diagnostics. False when the tab was not taken over.
    handBack(id, note = "") {
      const text = handBackNote(note);
      const tab = userTab(id, { wake: false });
      if (!tab.takenOver) return false;
      endTakeOver(tab, "handed_back", text);
      return true;
    },
    // Where the panel shows the active tab (in the main window's content
    // area), or null while the panel is closed or covered.
    setBounds(bounds) {
      if (!validPanelBounds(bounds)) throw new Error("Invalid browser bounds.");
      panelBounds = bounds === null ? null : { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height };
      placeAll();
      return true;
    },
    // Orion's list of visited pages, newest first, with every word of
    // query: [{ url, title, at, by, here }] (here: in the chat in view). For
    // the Library and the address bar only; the model is never given it.
    history({ query = "", limit = MAX_LISTED_VISITS, chatId } = {}) {
      if (typeof query !== "string" || query.length > 200 || !Number.isSafeInteger(limit) || limit < 1) throw new Error("Invalid history request.");
      return profiles.history(viewScope(chatId)).list({ query, limit, chat: chatInView ?? "" });
    },
    // Forgets the visited pages (the list and the chats' timelines), and nothing else.
    async clearHistory(chatId, expectedOwn) {
      await profiles.clear(viewScope(chatId), forgetHistory, tabs, false, expectedOwn);
      recordDiagnostic("browser_history_cleared");
      return true;
    },
    // The chat in view's browsing, newest first: [{ at, kind ("visited" or
    // "closed"), by ("user", "agent"), tab, url, title, open
    // (the tab is still open) }].
    timeline(chatId) {
      const scope = viewScope(chatId);
      return (timelines.get(scope) ?? []).map((entry) => ({ ...entry, open: tabs.get(entry.tab)?.scope === scope && present(tabs.get(entry.tab)) })).reverse();
    },
    // Signs out of every site: cookies, site storage and cache; and forgets
    // Orion's list of visited pages.
    async clearData(chatId, expectedOwn) {
      await profiles.clear(viewScope(chatId), forgetHistory, tabs, true, expectedOwn);
      return true;
    },
    showDownload(id) {
      const entry = downloads.find((item) => item.id === id && item.scope === viewScope());
      if (!entry || entry.state !== "completed") throw new Error("That download is not available.");
      shell.showItemInFolder(entry.path);
      return true;
    },
    // Stops a download of this chat's that is still in progress. False when
    // it has ended meanwhile.
    cancelDownload(id) {
      const entry = downloads.find((item) => item.id === id && item.scope === viewScope());
      if (!entry) throw new Error("That download is not available.");
      const item = downloadItems.get(id);
      if (entry.state !== "progressing" || !item) return false;
      item.cancel();
      return true;
    },
    // The pages saved for later, newest first.
    bookmarks: () => bookmarks.list().map(bookmarkView),
    // Saves the page a tab shows. Resolves the bookmark.
    async addBookmark(id) {
      const contents = userTab(id).view.webContents;
      const saved = await saveBookmark({ url: contents.getURL(), title: contents.getTitle() }, "user");
      if (!saved) throw new Error("This page cannot be bookmarked.");
      return bookmarkView(saved.bookmark);
    },
    // The user's edit of a bookmark (the star's editor): { title, note,
    // folder }, each optional. Resolves the bookmark.
    async updateBookmark(id, fields) {
      const updated = await bookmarks.updateAsync(id, fields);
      if (!updated) throw new Error("That bookmark is no longer saved.");
      bookmarksChanged("updated", "user");
      return bookmarkView(updated);
    },
    // Imports an exported bookmarks file (HTML, as every browser exports
    // them) that the user chooses here, in Orion's own file window. Only
    // that file is read, and only its addresses, titles and folders are kept.
    // Resolves { added, existing, unusable, over_limit }, or null when the
    // user chose no file.
    async importBookmarks() {
      const options = { title: "Import bookmarks", properties: ["openFile"], filters: [{ name: "Exported bookmarks (HTML)", extensions: ["html", "htm"] }] };
      const chosen = await (mainUsable() ? dialog.showOpenDialog(mainWindow, options) : dialog.showOpenDialog(options));
      const path = !chosen.canceled && chosen.filePaths[0];
      if (!path) return null;
      if (statSync(path).size > MAX_IMPORT_BYTES) throw new Error(`That file is larger than ${MAX_IMPORT_BYTES / 1024 / 1024} MB, so it is not an exported bookmarks file.`);
      const text = readFileSync(path, "utf8");
      if (!looksLikeBookmarksFile(text)) throw new Error("That file is not an exported bookmarks file. Export your bookmarks as HTML from the other browser, then import that file.");
      const counts = await bookmarks.importManyAsync(parseBookmarksHtml(text), { by: "user" });
      if (counts.added) bookmarksChanged("imported", "user");
      return counts;
    },
    // False when that bookmark is no longer saved.
    removeBookmark: async (id) => Boolean(await removeBookmark(id, "user")),
    // Opens a bookmark: in the shown tab while it is a blank one of the
    // user's, else in a new tab. Resolves the tab id.
    openBookmark(id, chatId) {
      const scope = viewScope(chatId);
      const bookmark = bookmarks.get(id);
      if (!bookmark) throw new Error("That bookmark is no longer saved.");
      const shown = tabs.get(activeIn(scope));
      const blank = shown && shown.owner === "user" && !shown.unloaded && !shown.view.webContents.isDestroyed() && [BLANK, ""].includes(shown.view.webContents.getURL());
      if (!blank) return user.open(bookmark.url);
      user.navigate(shown.id, bookmark.url);
      return shown.id;
    },
  };

  // --- The agent's side (the browser tool) ----------------------------------

  // Whether a tab's chat is the one the window shows.
  const inView = (tab) => !tab.run && tab.scope === viewScope();
  // An unloaded tab is described from what it kept; it loads when used.
  const describeTab = (tab) => ({ tab: tab.id, ...(tab.unloaded ? { url: tab.unloaded.url, title: tab.unloaded.title, unloaded: true } : tab.driver.location()),
    opened_by: tab.owner === "agent" ? "Orion" : "the user",
    ...(inView(tab) && tab.id === activeIn(tab.scope) ? { shown_in_panel: true } : {}),
    ...(tab.certificateRequests.length ? { waiting_for_user: "certificate choice" } : tab.handoff?.waiting ? { waiting_for_user: "hand-off" } : {}) });

  // A chat sees only its own tabs, and a run (src/browser/run-channel.js)
  // only the tabs it opened. Another's tab is "no tab" to the caller, refused
  // before anything is done.
  const agentTabs = (scope) => tabsIn(scope);
  // wake: an unloaded tab loads again for what is asked of it.
  function agentTab(id, scope, { wake: load = true } = {}) {
    const tab = requireTab(id);
    if (tab.scope !== scope) throw noTab(id);
    return load ? wake(tab) : tab;
  }

  // A turn in the queue, a reload or a take-over can outlast the call or
  // the tab. Never replace a waiting hand-off and strand its original caller.
  function unavailableTab(tab, signal) {
    signal?.throwIfAborted();
    if (!tabs.has(tab.id) || !present(tab)) return notExecuted("The tab closed before the operation started.", { tab: tab.id, tab_closed: true });
    if (tab.handoff?.waiting) return notExecuted("The user has this tab: it was handed to them and they have not handed it back yet. Nothing was done.", { tab: tab.id });
    return null;
  }

  // show: the tab goes to the Browser panel. With a reason the panel says
  // what Orion needs; with wait the call holds until the user hands the tab
  // back (or the time limit), and Orion does nothing in the tab meanwhile.
  // A chat out of view does not take the panel: its tab is the one the panel
  // shows when the user views that chat.
  async function showTab(tab, { reason, wait }, signal) {
    // A tab just loaded again: its address is the blank page's until the
    // reload lands, and a later load would read as the user navigating (#995).
    if (tab.reloading) await waitOrAbort(tab.reloading.show.promise, signal);
    const refused = unavailableTab(tab, signal);
    if (refused) return refused;
    if (windowless) return notExecuted("Orion's window closed before the tab could be shown.", { tab: tab.id, window_closed: true });
    activate(tab.id);
    const shown = inView(tab);
    if (shown) send({ type: "browser-show", tab: tab.id, requested: true });
    if (!wait) {
      tab.handoff = reason ? { reason, waiting: false } : null;
      publish();
      return { ok: true, ...describeTab(tab), note: shown ? "The Browser panel now shows this tab to the user."
        : "The user is working elsewhere. The Browser panel will show this tab when they return to this bot." };
    }
    signal?.throwIfAborted();
    const before = { url: tab.driver.location().url, loads: tab.loads };
    recordDiagnostic("browser_handoff", { kind: "asked" });
    const outcome = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => answer("timed_out"), handoffLimitMs);
      // Stopped from the chat: the banner goes and the call is cancelled.
      const onAbort = () => { if (end("cancelled")) reject(signal.reason); };
      function end(value) {
        if (tab.handoff?.answer !== answer) return false;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        tab.handoff = null;
        if (!disposed) publish();
        recordDiagnostic("browser_handoff", { kind: value });
        return true;
      }
      function answer(value) { if (end(value)) resolve(value); }
      // since: when it began waiting, for the line under the page.
      tab.handoff = { reason: reason ?? HANDOFF_DEFAULT_REASON, waiting: true, answer, since: Date.now() };
      signal?.addEventListener("abort", onAbort, { once: true });
      publish();
      needsUser(tab, "handoff");
    });
    if (outcome === "closed") return { handed_back: false, tab_closed: true, note: disposed ? "Orion's browser closed while the user had the tab." : "The user closed the tab." };
    // The window closed while the user had the tab: nobody can hand it back now.
    if (outcome === "window_closed") {
      const gone = !livePage(tab);
      return { handed_back: false, window_closed: true, ...(gone ? { tab_closed: true } : describeTab(tab)),
        note: nobodyThereNote(hostOf(before.url), "needed the user to take over this tab", false) };
    }
    const now = tab.driver.location();
    const result = { ok: true, handed_back: outcome === "done", ...describeTab(tab), navigated: tab.loads !== before.loads || now.url !== before.url };
    if (outcome === "timed_out") return { ...result, timed_out: true, note: `The user did not hand the tab back within ${Math.round(handoffLimitMs / 60_000)} minutes. Ask the user before trying again.` };
    if (outcome === "declined") return { ...result, note: "The user says they cannot do this. Ask them how to continue." };
    return result;
  }

  // Orion starts an operation in a tab: the line under the page says what,
  // and names the control it acts on once the page has said which (the same
  // description an approval shows). Never the text typed or a field's value.
  function startActivity(tab, operation, args) {
    const activity = activityOf(operation, args);
    if (!activity) return;
    tab.activity = activity;
    if (typeof args.ref !== "string") return;
    const view = tab.view;
    tab.ready.then(() => (livePage(tab, view) ? tab.driver.describeRef(args.ref) : null)).then((described) => {
      const name = targetName(described);
      if (name && tab.activity === activity && !disposed) { activity.target = name; publishSoon(); }
    }, () => { /* the page moved on: the line names no control */ });
  }

  // The operation ended: the tab's record keeps it, for its tooltip.
  function endActivity(tab, operation) {
    if (activityOf(operation)) tab.lastAction = { operation, at: Date.now() };
  }

  function markAgent(tab) {
    tab.agentAt = Date.now();
    publishSoon();
    setTimeout(publishSoon, AGENT_ACTIVE_MS + 50).unref?.();
  }

  // What the page asked for and did not get since the last result (a tab at
  // the limit, ...) is told with this one.
  function withRefusedRequests(tab, result) {
    if (!tab.refusedRequests.size) return result;
    const notes = pageRequestNotes(tab.refusedRequests, { maxTabs: maxChatTabs, maxLoaded: maxLoadedTabs });
    tab.refusedRequests.clear();
    return { ...result, page_requests_refused: notes };
  }

  // --- Take over and hand back (#848) ----------------------------------------

  // Ends a take-over: every operation waiting there learns how (outcome
  // "handed_back", "closed", "window_closed"). A note nobody waited for goes
  // into the tab's own chat as the user's message, and nowhere else.
  function endTakeOver(tab, outcome, note = "") {
    const takeOver = tab.takenOver;
    if (!takeOver) return;
    tab.takenOver = null;
    recordDiagnostic("browser_take_over", { kind: outcome, count: takeOver.waiters.size });
    if (takeOver.waiters.size) for (const waiter of takeOver.waiters) waiter(outcome, note);
    else if (note && outcome === "handed_back" && !tab.run && tab.scope.startsWith("chat:")) postNote(tab, note);
    if (!disposed) publish();
  }

  // The chat's own listener must not break the hand-back; a note it could
  // not take is not kept anywhere else (and never logged).
  function postNote(tab, note) {
    try { onHandBackNote({ chat: tab.scope.slice(5), tab: tab.id, note }); }
    catch { recordDiagnostic("browser_take_over", { kind: "note_not_posted" }); }
  }

  // A note as Orion is given it: one plain paragraph, at most MAX_HAND_BACK_NOTE_CHARS.
  function handBackNote(note) {
    if (note === null || note === undefined) return "";
    if (typeof note !== "string" || note.length > MAX_HAND_BACK_NOTE_CHARS) throw new Error("Invalid note.");
    return note.replace(/[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]+/gu, " ").replace(/\s+/g, " ").trim();
  }

  // Waits while the user has the tab taken over, until they hand it back
  // (or the time limit, the tab closing, the window closing, or a Stop).
  // Resolves null when the tab was not taken over, { paused_ms, note } when
  // it was handed back, or { refused } with a result for Orion.
  async function whileTakenOver(tab, signal, holdDeadline) {
    const takeOver = tab.takenOver;
    if (!takeOver) return null;
    const started = Date.now();
    const release = holdDeadline?.();
    takeOver.waiting++;
    let waiter, timer, onAbort;
    try {
      publish();
      const [outcome, note] = await new Promise((resolve, reject) => {
        waiter = (value, text) => resolve([value, text]);
        takeOver.waiters.add(waiter);
        timer = setTimeout(() => resolve(["timed_out", ""]), handoffLimitMs);
        onAbort = () => reject(signal.reason);
        signal?.addEventListener("abort", onAbort, { once: true });
        if (signal?.aborted) onAbort();
      });
      if (outcome === "handed_back") return { paused_ms: Date.now() - started, ...(note ? { note } : {}) };
      if (outcome === "closed") return { refused: notExecuted("The user closed the tab.", { tab: tab.id, tab_closed: true }) };
      if (outcome === "window_closed") return { refused: notExecuted("The user had taken over this tab when Orion's window closed. Nothing was done.", { tab: tab.id }) };
      return { refused: notExecuted(`The user has taken over this tab and did not hand it back within ${Math.round(handoffLimitMs / 60_000)} minutes. Nothing was done.`, { tab: tab.id }) };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      takeOver.waiters.delete(waiter);
      takeOver.waiting--;
      release?.();
      if (!disposed) publish();
    }
  }

  // What the user handed back, for Orion's result: how long the operation
  // waited (paused) and the note it was handed back with.
  function withHandBack(result, paused) {
    return paused ? { ...result, taken_over: { by: "the user", handed_back: true, ...paused } } : result;
  }

  // One operation at a time per tab, in the order asked. acts: the operation
  // can change the page, so what the page opens meanwhile is Orion's doing.
  // While the user has the tab taken over, the operation waits for them.
  // A stopped operation stops waiting for its turn at once (the tab's queue
  // can hold a page loading again), but the next one still waits for the
  // operation before it.
  function inTab(tab, signal, work, { acts = false, holdDeadline } = {}) {
    const before = tab.queue;
    const run = waitOrAbort(before, signal).then(async () => {
      signal?.throwIfAborted();
      const paused = await whileTakenOver(tab, signal, holdDeadline);
      if (paused?.refused) return paused.refused;
      const refused = unavailableTab(tab, signal);
      if (refused) return withHandBack(refused, paused);
      tab.agentRunning++;
      if (acts) {
        tab.acting++;
        // The response headers that start a download can come after the
        // action returns. A later wait must not pick up an earlier file.
        tab.firstDownload = nextDownload;
      }
      try { return withHandBack(withRefusedRequests(tab, await work()), paused); }
      catch (error) {
        // Failed after the user handed the tab back: the note still reaches Orion (run).
        if (paused && error && typeof error === "object") error.handedBack = paused;
        throw error;
      }
      finally {
        tab.agentRunning--;
        if (acts) { tab.acting--; tab.actedAt = Date.now(); }
      }
    });
    tab.queue = run.then(() => undefined, () => before);
    return run;
  }

  // A table read with save, as a CSV file among Orion's output files.
  function saveTable(csv) {
    return writeOutputFile({ kind: "browser-table", text: csv, extension: "csv" }).path;
  }

  // --- Downloads an action started -------------------------------------------

  // A download as the agent is told of it: its name, state and size, and
  // where it is once complete. Never its contents.
  const agentDownload = ({ name, path, state, received, total }) => ({ name, state, bytes: received, ...(total ? { total_bytes: total } : {}), ...(state === "completed" ? { path } : {}) });

  function downloadNote(entries) {
    const waiting = entries.some((entry) => entry.state === "progressing");
    const documents = entries.filter((entry) => entry.state === "completed" && DOCUMENT_DOWNLOAD.test(entry.name));
    return [
      waiting ? "Still downloading: wait_for with download: true waits until it is done." : "",
      documents.length ? `Read ${documents.map((entry) => entry.name).join(", ")} with extract_document (its path).` : "",
    ].filter(Boolean).join(" ");
  }

  // The downloads that began while an operation in `tab` ran; they count as
  // that tab's for wait_for download, also those a window it opened started.
  // Only the tab's own caller's (the same chat or run): another's downloads
  // are not this one's to see. Only from this tab, a tab that
  // opened during the operation (knownTabs: those open before it), or no
  // tab: the user's own download in another tab is not the operation's (#516).
  function downloadsSince(known, tab, knownTabs) {
    const fromHere = (entry) => entry.tab === null || entry.tab === tab.id || !knownTabs.has(entry.tab);
    const started = downloads.filter((entry) => !known.has(entry.id) && entry.scope === tab.scope && fromHere(entry));
    for (const entry of started) entry.via = tab.id;
    if (!started.length) return {};
    const note = downloadNote(started);
    return { downloads: started.map(agentDownload), ...(note ? { downloads_note: note } : {}) };
  }

  // wait_for download: this tab's newest download reaches its end (completed,
  // cancelled or interrupted) within the time limit.
  // A tab that closes meanwhile (a page that started a download and closed
  // itself) ends the wait with what is known; its page is not read then.
  async function waitForDownload(tab, { timeout_ms: timeoutMs = MAX_WAIT_MS }, signal) {
    const started = Date.now();
    const view = tab.view;
    const newest = () => downloads.find((entry) => entry.sequence >= (tab.firstDownload ?? 1) &&
      (entry.tab === tab.id || entry.via === tab.id));
    const where = () => (livePage(tab, view) ? tab.driver.location() : { tab_closed: true });
    for (;;) {
      const entry = newest();
      if (entry && entry.state !== "progressing") {
        const note = downloadNote([entry]);
        return { ok: true, satisfied: true, elapsed_ms: Date.now() - started, download: agentDownload(entry), ...(note ? { note } : {}), ...where() };
      }
      if (!livePage(tab, view)) {
        return { ok: true, satisfied: false, tab_closed: true, elapsed_ms: Date.now() - started, ...(entry ? { download: agentDownload(entry) } : {}),
          note: `This tab closed while waiting${entry ? "; the download goes on: use operation downloads to see when it is done" : ", and no download had started in it"}. Use operation tabs for the tabs still open.` };
      }
      if (Date.now() - started + DOWNLOAD_POLL_MS > timeoutMs) break;
      await abortableSleep(DOWNLOAD_POLL_MS, signal);
    }
    const entry = newest();
    return { ok: true, satisfied: false, timed_out: true, elapsed_ms: Date.now() - started, ...(entry ? { download: agentDownload(entry) } : {}), ...where(),
      note: entry ? "Still downloading. Wait again, or use operation downloads later." : "No download has started in this tab." };
  }

  const viewOf = ({ snapshot, query, links }) => ({ snapshot, query, links });
  const tabOperations = {
    navigate: (tab, { url, ...rest }, signal) => tab.driver.navigate(url, signal, viewOf(rest)),
    back: (tab, args, signal) => tab.driver.travel("back", signal, viewOf(args)),
    forward: (tab, args, signal) => tab.driver.travel("forward", signal, viewOf(args)),
    reload: (tab, args, signal) => tab.driver.travel("reload", signal, viewOf(args)),
  };

  // run: the scheduled or bot run asking (src/browser/run-channel.js); chat:
  // the desktop chat asking (its agent's, src/desktop/chats.js). Both are
  // assigned by the host, never taken from the call's arguments; with
  // neither, the caller has the tabs of no chat. unattended: nobody is
  // watching the caller.
  async function agentOperation(operation, args, { signal, run = null, chat = null, computer = null, unattended = false, holdDeadline, dialogId } = {}) {
    signal?.throwIfAborted();
    if (disposed) return notExecuted("Orion's browser is closed.");
    const scope = scopeKey({ run, chat });
    if (run) profiles.bindRun(scope, computer);
    // tabs: all the chat's tabs; opened_by_orion: those max_tabs limits.
    if (operation === "status") return { ok: true, available: true, tabs: agentTabs(scope).length, opened_by_orion: agentOpened(scope), max_tabs: maxChatTabs, panel_open: panelBounds !== null };
    if (operation === "tabs") return { ok: true, tabs: agentTabs(scope).map(describeTab) };
    if (operation === "downloads") {
      return { ok: true, downloads: downloads.filter((entry) => entry.scope === scope).map(({ name, path, state, received, total, tab }) => ({ name, path, state, bytes: received, ...(total ? { total_bytes: total } : {}), ...(tab ? { tab } : {}) })) };
    }
    if (BOOKMARK_OPERATIONS.has(operation)) return bookmarkOperation(operation, args, scope);
    const knownDownloads = new Set(downloads.map((entry) => entry.id));
    if (operation === "open") {
      const known = new Set(tabs.keys());
      // At the chat's limit: its own tabs, so one can be closed or reused.
      if (agentOpened(scope) >= maxChatTabs) return notExecuted(`${atTabLimit(scope)} Close one Orion opened (close_tab) or navigate one of these, then try again. Nothing was opened.`, { tabs: agentTabs(scope).map(describeTab) });
      // A run's tab opens out of the way: nobody asked to watch it.
      const tab = createTab({ owner: "agent", scope, run, activate: !run, opening: true });
      startActivity(tab, operation, args);
      markAgent(tab);
      // The user sees what Orion opened (unless they closed the panel),
      // when it is the chat they are looking at.
      if (inView(tab)) send({ type: "browser-show", tab: tab.id, requested: false });
      let result;
      try { result = await inTab(tab, signal, () => tab.driver.navigate(args.url, signal, viewOf(args)), { acts: true, holdDeadline }); }
      catch (error) {
        // Cancelled or failed while loading: no result names the tab, so it does not stay (#578).
        if (tabs.has(tab.id) && !tab.view.webContents.isDestroyed()) closeTab(tab.id);
        throw error;
      }
      endActivity(tab, operation);
      return { ...result, tab: tab.id, ...(tab.lastStatus >= 400 ? { http_status: tab.lastStatus } : {}), ...downloadsSince(knownDownloads, tab, known), ...certificateWait(tab, unattended) };
    }
    const tab = agentTab(args.tab, scope, { wake: operation !== "close_tab" });
    const refused = unavailableTab(tab, signal);
    if (refused) return refused;
    // A reason shown without waiting stays until Orion works in the tab again.
    if (tab.handoff) { tab.handoff = null; publish(); }
    if (operation === "close_tab" || operation === "show") {
      const paused = await whileTakenOver(tab, signal, holdDeadline);
      if (paused?.refused) return paused.refused;
      if (paused) return withHandBack(await agentOperation(operation, args, { signal, run, chat, unattended, holdDeadline }), paused);
    }
    if (operation === "close_tab") {
      const blocked = unavailableTab(tab, signal);
      if (blocked) return blocked;
      // A tab the user opened may hold their unsaved work.
      if (tab.owner !== "agent") return notExecuted("The user opened this tab, so Orion does not close it. Ask the user to close it, or leave it open.");
      closeTab(tab.id, { by: "agent" });
      return { ok: true, closed: tab.id, tabs: agentTabs(scope).map(describeTab) };
    }
    if (operation === "show") {
      // Nobody can take the tab over: not in an unattended run, nor once the window has closed.
      if (unattended || windowless) return notExecuted(`Not executed: ${nobodyThereNote(hostOf(tab.driver.location().url), "needs the user to take over this tab", unattended)}`, { tab: tab.id });
      return showTab(tab, args, signal);
    }
    if (tab.crashed) {
      if (operation !== "reload" && operation !== "navigate") return notExecuted("This tab's page crashed. Reload it (operation reload) or navigate somewhere, then continue.");
    }
    startActivity(tab, operation, args);
    markAgent(tab);
    const known = new Set(tabs.keys());
    const { tab: _tab, ...rest } = args;
    // Capture the approved question, or the one reported to Orion, before
    // waiting behind another action. An earlier answer can reveal a new one.
    if (operation === "dialog") rest.dialogId = dialogId ?? tab.driver.reportedDialogId();
    const waitsForDownload = operation === "wait_for" && rest.download === true;
    const work = waitsForDownload ? () => waitForDownload(tab, rest, signal)
      : tabOperations[operation] ? () => tabOperations[operation](tab, rest, signal) : () => tab.driver.run(operation, rest, signal);
    let result;
    try { result = await inTab(tab, signal, work, { acts: browserOperationEffect(operation) === "mutating", holdDeadline }); }
    finally { endActivity(tab, operation); }
    markAgent(tab);
    const opened = agentTabs(scope).filter((other) => !known.has(other.id)).map(describeTab);
    return {
      ...result, tab: tab.id,
      ...(tabOperations[operation] && tab.lastStatus >= 400 ? { http_status: tab.lastStatus } : {}),
      ...(opened.length ? { opened_tabs: opened } : {}),
      // (wait_for download reports its own.)
      ...(waitsForDownload ? {} : downloadsSince(knownDownloads, tab, known)),
      // The operation's own tab closed under it: the tabs that are left.
      ...(result.tab_closed ? { tabs: agentTabs(scope).map(describeTab) } : {}),
      ...certificateWait(tab, unattended),
    };
  }

  // The site (host name) of the page in the caller's own tab, for the
  // approval's Where line; "" when that tab is not open and loaded here.
  function pageSite(args, { run = null, chat = null } = {}) {
    const tab = typeof args?.tab === "string" ? tabs.get(args.tab) : null;
    if (!tab || tab.scope !== scopeKey({ run, chat }) || tab.unloaded || tab.view.webContents.isDestroyed()) return "";
    try { return new URL(tab.driver.location().url).host; } catch { return ""; }
  }

  // One call in words, for the approval prompt: the control behind a ref and
  // the page it is on, which a bare "click e12" would not tell the user.
  // Only the caller's own tab (run, chat: as for run) is described; another
  // chat's page is never named in this one's prompt.
  async function describe(operation, args, { run = null, chat = null, rememberDialog } = {}) {
    const tab = typeof args.tab === "string" ? tabs.get(args.tab) : null;
    const live = tab && tab.scope === scopeKey({ run, chat }) && !tab.unloaded && !tab.view.webContents.isDestroyed() ? tab : null;
    const { url, title } = live ? live.driver.location() : {};
    const page = live ? `\nPage: ${title || "(untitled)"} — ${url}` : "";
    const quoted = (text) => JSON.stringify(text.length > 200 ? `${text.slice(0, 199)}…` : text);
    const target = args.ref === undefined ? "" : (live && await live.driver.describeRef(args.ref)) || `${args.ref} (not on the page now)`;
    switch (operation) {
      case "open": return `Open ${args.url} in a new tab`;
      case "navigate": return `Go to ${args.url}${live ? `\nNow on: ${title || "(untitled)"} — ${url}` : ""}`;
      case "back": case "forward": return `Go ${operation} one page${page}`;
      case "reload": return `Reload the page${page}`;
      case "close_tab": return `Close the tab${page}`;
      case "click": return `${args.double ? "Double-click" : args.button === "right" ? "Right-click" : "Click"} ${target || `the point (${args.x}, ${args.y})`}${page}`;
      case "type": {
        // As fill does: the page says whether the field holds a secret, whose text is never shown.
        const seen = live ? (await live.driver.describeFill([{ ref: args.ref, text: args.text }]))?.fields?.[0] ?? null : null;
        const text = args.text ? typedText(args.text, seen) : quoted(args.text);
        return `Type ${text} into ${target}${args.replace ? ", replacing what it holds" : ""}${args.submit ? ", then press Enter" : ""}${page}`;
      }
      case "press": return `Press ${args.key}${target ? ` on ${target}` : ""}${page}`;
      case "select": return `Choose ${args.options.map(quoted).join(", ")} in ${target}${page}`;
      // Every field and its value, since one approval covers them all.
      case "fill": return `${fillApprovalText(args, live ? await live.driver.describeFill(args.fields, args.submit_ref) : null)}${page}`;
      case "upload": return `${uploadApprovalText(args.files, target)}${page}`;
      case "dialog": {
        const open = live?.driver.pendingDialog();
        rememberDialog?.(open?.id ?? 0);
        return `${args.accept ? "Accept" : "Dismiss"} the page's ${open ? `${open.type} dialog ${quoted(open.message)}` : "dialog"}${page}`;
      }
      case "bookmark": return live ? `Bookmark the page${page}` : `Bookmark ${args.url ?? "the page"}`;
      case "remove_bookmark": {
        const saved = bookmarks.get(args.bookmark_id);
        return saved ? `Remove the bookmark ${quoted(saved.title)} — ${saved.url}` : `Remove the bookmark ${args.bookmark_id} (not in the list now)`;
      }
      default: return `${operation}${page}`;
    }
  }

  // The browser host (src/browser/host.js): arguments arrive validated.
  async function run(operation, args, context = {}) {
    try { return await agentOperation(operation, args, context); }
    catch (error) {
      if (context.signal?.aborted) throw error;
      return withHandBack(failure(operation, error), error?.handedBack ?? null);
    }
  }

  // An operation that threw, as Orion's result.
  function failure(operation, error) {
    // A refusal happened before anything was sent to the page.
    if (error instanceof PageRefusal) return notExecuted(error.message);
    // It failed once input was on its way to the page (#482).
    if (error?.sentToPage && browserOperationEffect(operation) === "mutating") {
      return outcomeUnknown(`${error.message} The action was being sent, so it is not known whether the page received it; check the page before repeating it.`);
    }
    return { error: error.message };
  }

  app.on("select-client-certificate", onCertificateRequest);
  // Screenshots that processes which are gone left behind go soon after the
  // start, off its busiest moment. This process's own go when the browser
  // is disposed, and at the latest with the process, however it ends.
  setTimeout(() => { try { screenshots.prune(); } catch { /* the next start tries again */ } }, 5_000).unref?.();
  process.once("exit", () => screenshots.dispose());

  return {
    user, run, describe, pageSite, view, waitingChats, pausedChats, showChat,
    clearBotProfile: profiles.clearBot,
    // The window whose Browser panel shows the active tab (null: none).
    attachWindow(window) {
      mainWindow = window;
      if (!window) { panelBounds = null; placeAll(); return; }
      for (const name of ["minimize", "restore", "hide", "show"]) window.on(name, placeAll);
      window.once("closed", () => { if (mainWindow === window) { mainWindow = null; panelBounds = null; if (!disposed) placeAll(); } });
    },
    // A run ended (src/browser/run-channel.js): the tabs it opened close.
    endRun(run) {
      if (!run || disposed) return;
      for (const tab of [...tabs.values()]) if (tab.run === run && !tab.view.webContents.isDestroyed()) closeTab(tab.id);
      stopDownloads(scopeKey({ run }));
      profiles.end(scopeKey({ run }));
    },
    // A chat was settled (Done) or closed (src/desktop/chats.js): its tabs
    // close, loaded or not, and are not offered to reopen (#810).
    endChat(chatId, { closed = true } = {}) {
      if (typeof chatId !== "string" || !chatId || disposed) return;
      const scope = scopeKey({ chat: chatId });
      for (const tab of [...tabs.values()]) if (tab.scope === scope && present(tab)) closeTab(tab.id, { remember: false });
      activeTabs.delete(scope);
      forgetHistory(scope);
      // A Done chat can reopen with its downloads. Switching the browser
      // profile reuses the chat id, so remove the old list as well as its tabs.
      if (closed) { stopDownloads(scope); profiles.end(scope); publish(); }
    },
    // The window closed while chats keep working in this process
    // (src/desktop/background.js). Nobody can see, hear or stop a page now:
    // tabs only the user used close, as they do when Orion quits; the tabs
    // Orion opened or worked in stay for the chats still working, silenced.
    // A chat waiting for the user to hand a tab back stops waiting (#397).
    continueWithoutWindow() {
      windowless = true;
      for (const tab of [...tabs.values()]) {
        tab.reloading?.show.resolve();
        tab.handoff?.answer?.("window_closed");
        endTakeOver(tab, "window_closed");
        if (!present(tab)) continue;
        if (tab.owner !== "agent" && !tab.agentAt) closeTab(tab.id);
        else if (!tab.unloaded) tab.view.webContents.setAudioMuted(true);
      }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const item of downloadItems.values()) {
        try { item.cancel(); } catch { /* the item ended meanwhile */ }
      }
      clearTimeout(stateTimer);
      for (const tab of [...tabs.values()]) {
        tab.reloading?.loaded.resolve();
        tab.handoff?.answer?.("closed");
        endTakeOver(tab, "closed");
        if (!tab.unloaded) tab.driver.dispose();
        try { if (!tab.unloaded && !tab.view.webContents.isDestroyed()) tab.view.webContents.close({ waitForBeforeUnload: false }); } catch { /* already gone */ }
      }
      tabs.clear();
      stopAnsweringCertificates();
      if (holder && !holder.isDestroyed()) holder.destroy();
      holder = null;
      profiles.dispose(trackDownload);
      screenshots.dispose();
    },
  };
}
