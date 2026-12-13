// The renderer's only bridge to the main process. See PROTOCOL.md.
// window.edith.chats.* addresses chats by id.
const { contextBridge, ipcRenderer, webUtils } = require('electron');

// Copies of src/desktop/ids.js (a sandboxed preload cannot import it);
// test/desktop-ipc-parity.test.js keeps them equal.
const CHAT_ID = /^chat-[0-9a-f]{12}$/;
const BOT_ID = /^[a-f0-9]{8}$/;
const SCRIPT_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const CHANGE_ID = /^CHG-\d{8}-\d{3,}$/;
const MAX_SIDE_QUESTION_CHARS = 4000;
const MAX_DICTATION_SAMPLES = 16000 * 300;
const validScriptName = name => typeof name === 'string' && SCRIPT_NAME.test(name);
// A refused call reaches the page with main's own sentence only: Electron
// wraps it as "Error invoking remote method 'edith:<channel>': <Name>Error: ...".
const ownErrorText = text => String(text).replace(/^Error invoking remote method '[^']*': (?:[A-Za-z]*Error: )?/, '');
const invoke = (channel, ...args) => ipcRenderer.invoke(`edith:${channel}`, ...args)
  .catch(error => { throw new Error(ownErrorText(error?.message ?? error)); });
// An error the window caught (src/desktop/renderer/error-report.js): where,
// the error's type, and frame names only; main checks every frame again.
const RENDERER_ERROR_KINDS = ['component', 'script', 'rejection'];
const validFrames = list => Array.isArray(list) && list.length <= 25 && list.every(frame => typeof frame === 'string' && frame.length <= 200);
const validErrorReport = report => Boolean(report) && typeof report === 'object' && RENDERER_ERROR_KINDS.includes(report.kind)
  && typeof report.area === 'string' && /^[a-z][a-z-]{0,29}$/.test(report.area)
  && typeof report.name === 'string' && report.name.length <= 40 && validFrames(report.frames) && validFrames(report.components);
// A sign-in request from Settings, Connections: a cloud, optionally a tenant,
// a method and whether to ask only for permissions already granted.
const validSignIn = options => Boolean(options) && typeof options === 'object' && !Array.isArray(options)
  && ['Global', 'USGov', 'USGovDoD'].includes(options.cloud)
  && (options.tenant === undefined || (typeof options.tenant === 'string' && options.tenant.length <= 253))
  && (options.method === undefined || ['browser', 'device_code'].includes(options.method))
  && (options.grantedOnly === undefined || typeof options.grantedOnly === 'boolean');
const checkChat = chatId => {
  if (typeof chatId !== 'string' || !CHAT_ID.test(chatId)) throw new Error('Invalid chat.');
  return chatId;
};
const callChat = (channel, chatId, ...args) => {
  try { return invoke(channel, checkChat(chatId), ...args); }
  catch (error) { return Promise.reject(error); }
};
// Wingman's browser (the Browser panel). Tab ids, addresses and bounds are
// checked here and again in main; a page in the browser has no bridge at all.
const TAB_ID = /^t[1-9][0-9]{0,5}$/;
const callTab = (channel, tabId, ...args) => (typeof tabId === 'string' && TAB_ID.test(tabId)
  ? invoke(channel, tabId, ...args) : Promise.reject(new Error('Invalid tab.')));
const validAddress = text => typeof text === 'string' && text.length <= 4096;
const validBookmark = id => typeof id === 'string' && /^b[1-9][0-9]{0,8}$/.test(id);
const BOUNDS_KEYS = ['x', 'y', 'width', 'height'];
const validBounds = bounds => bounds === null || (bounds && typeof bounds === 'object'
  && BOUNDS_KEYS.every(key => Number.isSafeInteger(bounds[key]) && bounds[key] >= 0 && bounds[key] <= 20000));
const validDownload = id => typeof id === 'string' && /^d[1-9][0-9]{0,8}$/.test(id);
const BOOKMARK_FIELDS = { title: 200, note: 300, folder: 60 };
const validBookmarkFields = fields => Boolean(fields) && typeof fields === 'object' && !Array.isArray(fields)
  && Object.entries(fields).every(([key, value]) => Object.hasOwn(BOOKMARK_FIELDS, key) && typeof value === 'string' && value.length <= BOOKMARK_FIELDS[key]);
const browser = Object.freeze({
  // { tabs: [{ id, title, url, loading, canGoBack, canGoForward, agent, crashed, bookmark, dialog, failed, certificate, handoff,
  //   byAgent, unloaded, link, zoom, loadStage }], activeTabId, downloads }
  state: () => invoke('browser:state'),
  // A new tab; an empty address opens a blank one. Resolves the tab id.
  open: (address = '') => (validAddress(address) ? invoke('browser:open', address) : Promise.reject(new Error('Invalid address.'))),
  // A web address, or text to search for.
  navigate: (tabId, address) => (validAddress(address) ? callTab('browser:navigate', tabId, address) : Promise.reject(new Error('Invalid address.'))),
  back: tabId => callTab('browser:back', tabId),
  forward: tabId => callTab('browser:forward', tabId),
  reload: tabId => callTab('browser:reload', tabId),
  stop: tabId => callTab('browser:stop', tabId),
  close: tabId => callTab('browser:close', tabId),
  activate: tabId => callTab('browser:activate', tabId),
  // Reloads without the browser's cache (Shift with Reload).
  reloadFresh: tabId => callTab('browser:reload-fresh', tabId),
  // Zooms the page ('in', 'out' or 'reset'); the level is kept per site. Resolves the percent.
  zoom: (tabId, direction) => (['in', 'out', 'reset'].includes(direction) ? callTab('browser:zoom', tabId, direction) : Promise.reject(new Error('Invalid page zoom.'))),
  // The tab's Back or Forward history as a native menu. Resolves how many pages it lists.
  historyMenu: (tabId, direction) => (direction === 'back' || direction === 'forward' ? callTab('browser:history-menu', tabId, direction) : Promise.reject(new Error('Invalid history direction.'))),
  // Every tab of the chat in view as a native menu (the "+n" past the strip's room).
  tabMenu: () => invoke('browser:tab-menu'),
  // Opens the tab closed last again. Resolves its tab id, or null.
  reopen: () => invoke('browser:reopen'),
  // Finds text in a tab's page: a new search (next false), or the next match
  // forward or back. Matches arrive as browser-find events.
  find: (tabId, text, forward = true, next = false) => (typeof text === 'string' && text.length > 0 && text.length <= 200 && typeof forward === 'boolean' && typeof next === 'boolean'
    ? callTab('browser:find', tabId, text, forward, next) : Promise.reject(new Error('Invalid find.'))),
  stopFind: tabId => callTab('browser:find-stop', tabId),
  // Where the panel shows the active tab, in window coordinates; null hides it.
  setBounds: bounds => (validBounds(bounds)
    ? invoke('browser:bounds', bounds === null ? null : { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height })
    : Promise.reject(new Error('Invalid browser bounds.'))),
  // Answers a page's alert, confirm or prompt: OK (true) or Cancel, with a
  // prompt's text. Resolves false when that dialog is no longer waiting.
  answerDialog: (tabId, accept, text = null) => (typeof accept === 'boolean' && (text === null || (typeof text === 'string' && text.length <= 2000))
    ? callTab('browser:dialog', tabId, accept, text) : Promise.reject(new Error('Invalid dialog answer.'))),
  // Answers a site's request for a client certificate (a smart card, or one
  // installed on this computer): the place of the chosen one among the
  // request's choices, or null to continue without one. Resolves false when
  // that request is no longer waiting.
  chooseCertificate: (tabId, requestId, index = null) => (typeof requestId === 'string' && /^c[1-9][0-9]{0,8}$/.test(requestId)
    && (index === null || (Number.isSafeInteger(index) && index >= 0 && index < 50))
    ? callTab('browser:certificate', tabId, requestId, index) : Promise.reject(new Error('Invalid certificate choice.'))),
  // Hands back a tab Wingman handed to the user: done (true) or "I can't do
  // this" (false). Resolves false when no hand-off is waiting there.
  handoff: (tabId, done) => (typeof done === 'boolean' ? callTab('browser:handoff', tabId, done) : Promise.reject(new Error('Invalid hand-off answer.'))),
  // The user takes a tab over: Wingman's operations there wait (#848).
  takeOver: tabId => callTab('browser:take-over', tabId),
  // The user hands it back, with an optional note for Wingman (at most 500 characters).
  handBack: (tabId, note = '') => (typeof note === 'string' && note.length <= 500 ? callTab('browser:hand-back', tabId, note) : Promise.reject(new Error('Invalid note.'))),
  // Wingman's list of visited pages, newest first: [{ url, title, at, by, here }] (#848).
  history: (query = '', limit = 50) => (typeof query === 'string' && query.length <= 200 && Number.isSafeInteger(limit) && limit >= 1 && limit <= 200
    ? invoke('browser:history', query, limit) : Promise.reject(new Error('Invalid history request.'))),
  // Forgets the visited pages.
  clearHistory: () => invoke('browser:history-clear'),
  // The chat in view's browsing, newest first: [{ at, kind, by, tab, url, title, open }].
  timeline: () => invoke('browser:timeline'),
  // Signs out of every site: clears the browser's cookies, site data and cache, and the visited pages.
  clearData: () => invoke('browser:clear-data'),
  showDownload: id => (validDownload(id) ? invoke('browser:show-download', id) : Promise.reject(new Error('Invalid download.'))),
  // Stops a download still in progress. Resolves false when it had already ended.
  cancelDownload: id => (validDownload(id) ? invoke('browser:cancel-download', id) : Promise.reject(new Error('Invalid download.'))),
  // Bookmarks: pages saved for later, by the user or by Wingman, newest first:
  // [{ id, url, title, note, folder, by: 'user'|'agent' }].
  bookmarks: () => invoke('browser:bookmarks'),
  // The star's editor: { title?, note?, folder? } as plain text. Resolves the bookmark.
  updateBookmark: (id, fields) => (validBookmark(id) && validBookmarkFields(fields) ? invoke('browser:bookmark-update', id, fields) : Promise.reject(new Error('Invalid bookmark change.'))),
  // Imports an exported bookmarks file the user chooses in Wingman's file
  // window. Resolves { added, existing, unusable, over_limit }, or null.
  importBookmarks: () => invoke('browser:bookmark-import'),
  // Saves the page a tab shows. Resolves the bookmark.
  addBookmark: tabId => callTab('browser:bookmark-add', tabId),
  // Resolves false when that bookmark is no longer saved.
  removeBookmark: id => (validBookmark(id) ? invoke('browser:bookmark-remove', id) : Promise.reject(new Error('Invalid bookmark.'))),
  // Opens a bookmark in the tab on display when that is blank, else in a new tab. Resolves the tab id.
  openBookmark: id => (validBookmark(id) ? invoke('browser:bookmark-open', id) : Promise.reject(new Error('Invalid bookmark.'))),
});

// Artifacts: the documents a chat created, for the Artifacts panel. One is
// named by its chat and id; a file's path is never sent from here.
const ARTIFACT_ID = /^a[1-9][0-9]{0,5}$/;
const artifactId = id => {
  if (typeof id !== 'string' || !ARTIFACT_ID.test(id)) throw new Error('Invalid artifact.');
  return id;
};
// A call that names an artifact: a malformed id rejects without reaching main.
const forArtifact = call => { try { return call(); } catch (error) { return Promise.reject(error); } };
const artifacts = Object.freeze({
  // Loads one into the panel's page. Resolves { chatId, id, kind, version, note, problem }.
  show: (chatId, id) => forArtifact(() => callChat('artifacts:show', chatId, artifactId(id))),
  // Reads the file of the artifact on display again.
  reload: () => invoke('artifacts:reload'),
  // The panel closed: the page holds nothing.
  clear: () => invoke('artifacts:clear'),
  // Where the panel shows the page, in window coordinates; null hides it.
  setBounds: bounds => (validBounds(bounds)
    ? invoke('artifacts:bounds', bounds === null ? null : { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height })
    : Promise.reject(new Error('Invalid artifact bounds.'))),
  // A copy where the user chooses (main shows the save dialog). Resolves the
  // saved file's name, or null when cancelled.
  saveAs: (chatId, id) => forArtifact(() => callChat('artifacts:save-as', chatId, artifactId(id))),
  // The file in its own app, and in its folder.
  open: (chatId, id) => forArtifact(() => callChat('artifacts:open', chatId, artifactId(id))),
  reveal: (chatId, id) => forArtifact(() => callChat('artifacts:reveal', chatId, artifactId(id))),
});

// Dropped files: only their paths cross into the main process.
const filePaths = files => Array.from(files, file => webUtils.getPathForFile(file)).filter(Boolean);

const allListeners = new Set();

// A running step's live output: a numeric step id and bounded plain text
// (the main process sends at most 8,192 characters per event).
const MAX_PROGRESS_CHARS = 8_192;
const validProgress = data => Number.isSafeInteger(data.id) && typeof data.text === 'string'
  && data.text.length > 0 && data.text.length <= MAX_PROGRESS_CHARS;

ipcRenderer.on('edith:event', (_event, data) => {
  if (data && typeof data === 'object' && data.type === 'step-progress' && !validProgress(data)) return;
  for (const listener of allListeners) listener(data);
});

const subscribe = (set, callback) => {
  if (typeof callback !== 'function') throw new Error('Invalid listener.');
  set.add(callback);
  return () => set.delete(callback);
};

const chats = Object.freeze({
  list: () => invoke('chats:list'),
  create: (options = {}) => invoke('chats:create', options),
  close: chatId => callChat('chats:close', chatId),
  rename: (chatId, title) => callChat('chats:rename', chatId, title),
  // The providers this chat's requests use (balancing, usage limits).
  routing: chatId => callChat('chats:routing', chatId),
  // Done: marks a chat's work complete and moves it to History (true), or
  // brings it back to Chats (false).
  settle: (chatId, settled = true) => (typeof settled === 'boolean' ? callChat('chats:settle', chatId, settled) : Promise.reject(new Error('Invalid settle request.'))),
  // Whether the chat on screen is in view (false while a page such as Settings
  // or History covers it): leaving it may let Wingman mark it Done.
  inView: showing => (typeof showing === 'boolean' ? invoke('chats:in-view', showing) : Promise.reject(new Error('Invalid view state.'))),
  // Delete in the chat's menu, once the user has confirmed: closes the chat
  // and deletes its conversation.
  delete: chatId => callChat('chats:delete', chatId),
  activate: chatId => callChat('chats:activate', chatId),
  snapshot: chatId => callChat('chats:snapshot', chatId),
  openSession: (sessionId, here = false) => invoke('chats:open-session', sessionId, here),
  submit: (chatId, text, attachmentIds = []) => callChat('chats:submit', chatId, text, attachmentIds),
  cancel: chatId => callChat('chats:cancel', chatId),
  // Ends that chat's elevated (Administrator) session.
  closeAdmin: chatId => callChat('chats:close-admin', chatId),
  // The chat's approval mode: 'ask', 'auto' or 'plan'.
  setMode: (chatId, mode) => (['ask', 'auto', 'plan'].includes(mode) ? callChat('chats:set-mode', chatId, mode) : Promise.reject(new Error('Invalid mode.'))),
  // "Show reasoning in replies": true or false; the chat's `reasoning-visible` event follows.
  setReasoning: (chatId, visible) => (typeof visible === 'boolean' ? callChat('chats:set-reasoning', chatId, visible) : Promise.reject(new Error('Invalid reasoning setting.'))),
  // The folder the chat works in. The main process shows the folder dialog;
  // no path is ever sent from here. Both resolve the folder now in use
  // (null: the default workspace).
  pickDirectory: chatId => callChat('chats:pick-directory', chatId),
  clearDirectory: chatId => callChat('chats:clear-directory', chatId),
  // Opens the chat's folder (or the default workspace) in the file manager.
  openDirectory: chatId => callChat('chats:open-directory', chatId),
  // Selects a file a reply wrote in the file manager. fileId comes from the
  // reply's 'turn-files' event; main resolves the path, never this page.
  revealFile: (chatId, fileId) => (Number.isSafeInteger(fileId) && fileId > 0 ? callChat('chats:reveal-file', chatId, fileId) : Promise.reject(new Error('Invalid file.'))),
  answer: (chatId, requestId, value) => callChat('chats:answer', chatId, requestId, value),
  // Secure credential prompt: { username, password } (strings) or null to
  // cancel. Resolves true/false only; nothing is echoed back.
  answerCredential: (chatId, requestId, value) => {
    if (value !== null && (!value || typeof value !== 'object' || typeof value.username !== 'string' || typeof value.password !== 'string')) {
      return Promise.reject(new Error('Invalid credential answer.'));
    }
    return callChat('chats:answer-credential', chatId, requestId, value === null ? null : { username: value.username, password: value.password });
  },
  taskState: chatId => callChat('chats:task-state', chatId),
  updateTask: (chatId, taskId, text) => callChat('chats:task-update', chatId, taskId, text),
  // A side question (/btw), answered in 'side' events while the task runs;
  // dismissSide stops the question whose panel was closed.
  sideQuestion: (chatId, text) => (typeof text === 'string' && text.trim() && text.length <= MAX_SIDE_QUESTION_CHARS
    ? callChat('chats:side-question', chatId, text) : Promise.reject(new Error('Type a question of at most 4,000 characters after /btw.'))),
  dismissSide: (chatId, id) => (Number.isSafeInteger(id) ? callChat('chats:side-dismiss', chatId, id) : Promise.reject(new Error('Invalid side question.'))),
  attachDialog: chatId => callChat('chats:attach-dialog', chatId),
  attachFiles: (chatId, files) => callChat('chats:attach-paths', chatId, filePaths(files)),
  attachData: (chatId, name, bytes) => callChat('chats:attach-data', chatId, name, bytes),
  removeAttachment: (chatId, id) => callChat('chats:remove-attachment', chatId, id),
  // Keep: History never removes this chat's conversation (true), or may again (false).
  keep: (chatId, kept) => (typeof kept === 'boolean' ? callChat('chats:keep', chatId, kept) : Promise.reject(new Error('Invalid keep request.'))),
  resume: (chatId, sessionId, here = false) => callChat('chats:resume', chatId, sessionId, here),
  deleteSession: (chatId, sessionId) => callChat('sessions:delete', chatId, sessionId),
  usage: chatId => callChat('chats:usage', chatId),
  context: chatId => callChat('chats:context', chatId),
  // Every event of every chat (chat events carry chatId and seq).
  onEvent: callback => subscribe(allListeners, callback),
});

contextBridge.exposeInMainWorld('edith', Object.freeze({
  chats,
  browser,
  artifacts,
  // Restores the open chats and starts the active one: { activeChatId }.
  ready: () => invoke('ready'),
  forceQuit: () => invoke('force-quit'),
  debug: () => invoke('debug'),
  openFolder: name => invoke('open-folder', name),
  // A link from a reply: opened in the system browser (http, https, mailto).
  openExternal: url => (typeof url === 'string' && url.length <= 2048 ? invoke('open-external', url) : Promise.reject(new Error('Invalid link.'))),
  // since: when the welcome brief was last seen (ISO time); its runs since then are listed.
  overview: (since = null) => invoke('overview', typeof since === 'string' && since.length <= 40 ? since : null),
  // "Run scheduled tasks and bots when Wingman is closed": status, and on/off.
  autostart: Object.freeze({
    status: () => invoke('autostart'),
    set: enabled => (typeof enabled === 'boolean' ? invoke('autostart-set', enabled) : Promise.reject(new Error('Invalid setting.'))),
  }),
  // The Help page: the manual's topics (optionally searched), and one topic
  // by an id from that list.
  help: Object.freeze({
    topics: (query = '') => (typeof query === 'string' && query.length <= 100 ? invoke('help:topics', query) : Promise.reject(new Error('Invalid help search.'))),
    topic: id => (typeof id === 'string' && /^[a-z0-9-]{1,64}$/.test(id) ? invoke('help:topic', id) : Promise.reject(new Error('Unknown help topic.'))),
  }),
  // Text size: 'in', 'out' or 'reset'. Resolves { level, percent, size }
  // (size: 'small', 'default', 'large', 'larger', or null between steps).
  zoom: direction => (['in', 'out', 'reset'].includes(direction) ? invoke('zoom', direction) : Promise.reject(new Error('Invalid text size change.'))),
  // Settings, General, Appearance: the text size now, and choosing a step.
  textSize: () => invoke('text-size:get'),
  setTextSize: size => (['small', 'default', 'large', 'larger'].includes(size) ? invoke('text-size:set', size) : Promise.reject(new Error('Choose a text size.'))),
  // Settings, Updates: status, check the release server (a newer release
  // downloads in the background), the channel, and restarting into it.
  updates: Object.freeze({
    status: () => invoke('update-status'),
    check: () => invoke('update-check'),
    setChannel: channel => (channel === 'stable' || channel === 'beta' ? invoke('update-channel', channel) : Promise.reject(new Error('Invalid channel.'))),
    restart: () => invoke('update-restart'),
    retry: () => invoke('update-retry'),
    dismissFallback: () => invoke('update-dismiss-fallback'),
    // Installs a release that needs an administrator: Windows asks first.
    install: () => invoke('update-install'),
  }),
  // Settings, Connections: the Microsoft 365 sign-in. signIn starts it and
  // resolves at once; poll status() while its phase is 'signing-in'. Every
  // method resolves the same view. Main re-validates the options.
  connections: Object.freeze({
    status: () => invoke('connections'),
    signIn: (options = {}) => (validSignIn(options) ? invoke('connection-sign-in', options) : Promise.reject(new Error('Invalid sign-in request.'))),
    cancelSignIn: () => invoke('connection-cancel'),
    signOut: () => invoke('connection-sign-out'),
    refresh: () => invoke('connection-refresh'),
  }),
  // Dictation: the speech model's one-time download (poll status() while its
  // phase is 'downloading') and transcribing a recording of 16 kHz mono
  // samples on this computer. Main re-checks the samples.
  dictation: Object.freeze({
    status: () => invoke('dictation-status'),
    download: () => invoke('dictation-download'),
    cancel: () => invoke('dictation-cancel'),
    remove: () => invoke('dictation-remove'),
    // A recording started: main loads the model while the user speaks.
    prepare: () => invoke('dictation-prepare'),
    // options.draft: a live preview of words still being spoken (dictation
    // decodes the utterance again when it ends).
    transcribe: (samples, options) => (samples instanceof Float32Array && samples.length > 0 && samples.length <= MAX_DICTATION_SAMPLES
      ? invoke('dictation-transcribe', samples, { draft: options?.draft === true }) : Promise.reject(new Error('Invalid recording.'))),
  }),
  // The feature tour: which release's tour was seen; markSeen() records the
  // installed release (main picks the version, the renderer cannot).
  tour: Object.freeze({
    status: () => invoke('tour-status'),
    markSeen: () => invoke('tour-seen'),
  }),
  usageReport: period => (['24h', '7d', '30d', '90d'].includes(period) ? invoke('usage-report', period) : Promise.reject(new Error('Invalid period.'))),
  memories: () => invoke('memories'),
  saveMemory: fields => invoke('memory-save', fields),
  deleteMemory: name => invoke('memory-delete', name),
  // Undo on a "saved a memory" notice; version is the notice's.
  undoMemory: (name, version) => (typeof name === 'string' && Number.isSafeInteger(version)
    ? invoke('memory-undo', name, version) : Promise.reject(new Error('Invalid memory.'))),
  schedule: () => invoke('schedule'),
  createScheduledTask: fields => invoke('schedule-create', fields),
  // action payload: the task's fields for 'edit'; main re-validates them.
  scheduleAction: (id, action, payload = null) => (typeof id === 'string' && typeof action === 'string'
    ? invoke('schedule-action', id, action, payload) : Promise.reject(new Error('Invalid scheduled task action.'))),
  // Task bots. Ids, actions and fields are re-validated in main.
  bots: Object.freeze({
    view: () => invoke('bots'),
    create: fields => invoke('bot-create', fields),
    action: (id, action, payload = null) => (typeof id === 'string' && typeof action === 'string'
      ? invoke('bot-action', id, action, payload) : Promise.reject(new Error('Invalid bot action.'))),
    // The bot's notebook versions, newest first, with diffs.
    notebookHistory: id => (typeof id === 'string' && BOT_ID.test(id) ? invoke('bot-notebook-history', id) : Promise.reject(new Error('Invalid bot.'))),
    // Shows the chat with a bot; resolves its ChatSummary.
    chat: id => (typeof id === 'string' && BOT_ID.test(id) ? invoke('bot-chat', id) : Promise.reject(new Error('Invalid bot.'))),
  }),
  skills: () => invoke('skills'),
  // The learning loop (Skills page, chat notices). Names/ids are re-validated in main.
  learning: Object.freeze({
    view: () => invoke('learning'),
    history: name => (typeof name === 'string' ? invoke('learning-history', name) : Promise.reject(new Error('Invalid skill.'))),
    undo: (name, version = null) => (typeof name === 'string' && (version === null || Number.isSafeInteger(version))
      ? invoke('learning-undo', name, version) : Promise.reject(new Error('Invalid skill.'))),
    restore: (name, version) => (typeof name === 'string' && Number.isSafeInteger(version) ? invoke('learning-restore', name, version) : Promise.reject(new Error('Invalid version.'))),
    archive: name => (typeof name === 'string' ? invoke('learning-archive', name) : Promise.reject(new Error('Invalid skill.'))),
    unarchive: name => (typeof name === 'string' ? invoke('learning-unarchive', name) : Promise.reject(new Error('Invalid skill.'))),
    // text: a suggested skill as the user edited it before approving.
    decide: (id, decision, text = null) => (typeof id === 'string' && ['approve', 'reject'].includes(decision)
      && (text === null || (decision === 'approve' && typeof text === 'string'))
      ? invoke('learning-suggestion', id, decision, text) : Promise.reject(new Error('Invalid suggestion.'))),
    // A personal skill's Markdown for the editor, and saving an edit of it as a new version.
    source: name => (typeof name === 'string' ? invoke('learning-source', name) : Promise.reject(new Error('Invalid skill.'))),
    edit: (name, text, version) => (typeof name === 'string' && typeof text === 'string' && Number.isSafeInteger(version)
      ? invoke('learning-edit', name, text, version) : Promise.reject(new Error('Invalid skill edit.'))),
  }),
  // Script library: list, show (with diff), delete, export (main shows the save dialog).
  scripts: () => invoke('scripts'),
  script: (name, version) => (validScriptName(name) && (version === undefined || Number.isInteger(version))
    ? invoke('script', name, version) : Promise.reject(new Error('Invalid script.'))),
  deleteScript: name => (validScriptName(name) ? invoke('script-delete', name) : Promise.reject(new Error('Invalid script.'))),
  exportScript: name => (validScriptName(name) ? invoke('script-export', name) : Promise.reject(new Error('Invalid script.'))),
  // Import: main shows the open dialog and keeps the path; the form sends back the token it was given.
  chooseScriptImport: () => invoke('script-import-choose'),
  importScript: (token, { name, description, overwrite } = {}) => (typeof token === 'string' && /^[0-9a-f]{32}$/.test(token) && validScriptName(name)
    && typeof description === 'string' && description.length <= 2000
    ? invoke('script-import', token, { name, description, overwrite: overwrite === true }) : Promise.reject(new Error('Invalid import.'))),
  restoreScript: (name, version) => (validScriptName(name) && Number.isInteger(version) && version >= 1
    ? invoke('script-restore', name, version) : Promise.reject(new Error('Invalid script.'))),
  // Recorded changes: list and show only. Verify and roll back are chat requests.
  changes: () => invoke('changes'),
  change: id => (typeof id === 'string' && CHANGE_ID.test(id) ? invoke('change', id) : Promise.reject(new Error('Invalid change.'))),
  openChangeFolder: id => (typeof id === 'string' && CHANGE_ID.test(id) ? invoke('change-folder', id) : Promise.reject(new Error('Invalid change.'))),
  permissions: () => invoke('permissions'),
  addPermission: rule => invoke('permission-add', rule),
  // Removes a rule; id is the rule's id as listed. Main re-validates.
  removePermission: (index, id) => (Number.isSafeInteger(index) && typeof id === 'string' && /^[0-9a-f]{16}$/.test(id)
    ? invoke('permission-remove', index, id) : Promise.reject(new Error('Invalid rule removal.'))),
  // Moves an allow or ask rule up or down; id is the rule's id as listed. Main re-validates.
  movePermission: (index, direction, id) => (Number.isSafeInteger(index) && ['up', 'down'].includes(direction)
    && typeof id === 'string' && /^[0-9a-f]{16}$/.test(id) ? invoke('permission-move', index, direction, id) : Promise.reject(new Error('Invalid rule move.'))),
  // Settings, Subagents. Main re-validates every field.
  subagents: Object.freeze({
    view: () => invoke('subagents'),
    save: settings => invoke('subagents-save', settings),
    create: fields => invoke('subagent-create', fields),
    remove: name => (typeof name === 'string' ? invoke('subagent-delete', name) : Promise.reject(new Error('Invalid subagent.'))),
  }),
  diagnostics: () => invoke('diagnostics'),
  reportRendererError: report => (validErrorReport(report)
    ? invoke('renderer-error', { kind: report.kind, area: report.area, name: report.name, frames: [...report.frames], components: [...report.components] })
    : Promise.reject(new Error('Invalid error report.'))),
  // A pack from diagnostics() by name: 'contents' (summary) or 'file' (its text).
  debugPack: (name, view) => (typeof name === 'string' && name.length <= 240 && (view === 'contents' || view === 'file')
    ? invoke('debug-pack', name, view) : Promise.reject(new Error('Invalid debug pack.'))),
  // "Wingman closed unexpectedly": the notice ({ at, pack, restored } or
  // null) and closing it. Takes no arguments.
  uncleanExit: Object.freeze({
    notice: () => invoke('unclean-exit'),
    dismiss: () => invoke('unclean-exit-dismiss'),
  }),
  customTools: () => invoke('custom-tools'),
  // Settings, Storage: main shows the folder dialogs; null when cancelled.
  dataExport: includeKeys => (typeof includeKeys === 'boolean' ? invoke('data-export', includeKeys) : Promise.reject(new Error('Invalid export.'))),
  dataImportPreview: () => invoke('data-import-preview'),
  sessions: () => invoke('sessions'),
  // History: words inside conversations ({ results: [{ id, snippet }], pending }),
  // a conversation's name, Keep, and the budget History keeps them within.
  searchSessions: query => (typeof query === 'string' && query.trim() && query.length <= 500
    ? invoke('sessions:search', query) : Promise.reject(new Error('Search for 1 to 500 characters.'))),
  renameSession: (id, title) => (typeof id === 'string' && typeof title === 'string' && title.length <= 200
    ? invoke('sessions:rename', id, title) : Promise.reject(new Error('Invalid name.'))),
  keepSession: (id, kept) => (typeof id === 'string' && typeof kept === 'boolean'
    ? invoke('sessions:keep', id, kept) : Promise.reject(new Error('Invalid keep request.'))),
  historyStorage: () => invoke('sessions:storage'),
  // The window's own preferences: { autoDoneDays, showUsage }.
  preferences: () => invoke('preferences:get'),
  setPreferences: changes => (changes && typeof changes === 'object' && !Array.isArray(changes)
    ? invoke('preferences:set', { ...changes }) : Promise.reject(new Error('Invalid preferences.'))),
  getSettings: () => invoke('get-settings'),
  saveSettings: values => invoke('save-settings', values),
  providers: () => invoke('providers'),
  saveProvider: fields => invoke('provider-save', fields),
  deleteProvider: id => invoke('provider-delete', id),
  enableProvider: id => invoke('provider-enable', id),
  // One model's context window in tokens (a whole number), or null to clear it.
  setModelWindow: (id, model, tokens) => (typeof id === 'string' && typeof model === 'string' && (tokens === null || Number.isSafeInteger(tokens))
    ? invoke('provider-window', id, model, tokens) : Promise.reject(new Error('Invalid context window.'))),
  providerModels: id => invoke('provider-models', id),
  checkProvider: fields => invoke('provider-check', fields),
  setBalancing: enabled => invoke('provider-balance', enabled),
  refreshProviderCatalogs: () => invoke('provider-refresh-catalogs'),
  // With a chat id: that chat's model (and the default for new chats).
  useModel: (providerId, model, chatId) => {
    if (chatId === undefined) return invoke('use-model', providerId, model);
    try { return invoke('use-model', providerId, model, checkChat(chatId)); } catch (error) { return Promise.reject(error); }
  },
}));
