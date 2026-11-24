import { app, BrowserWindow, ipcMain, dialog, Menu, shell } from 'electron';
import { fileURLToPath } from 'node:url';
import { mkdirSync } from 'node:fs';
import { createAgent } from '../agent.js';
import { createDesktopUI } from './ui.js';
import { collectDebugPack, saveDebugPack } from '../debug.js';
import { installCrashReporting, reportIncident } from '../incidents.js';
import { startScheduler } from '../scheduler.js';
import * as data from './data.js';
import { storeAttachmentFromPath, storeAttachmentFromBytes, MAX_ATTACHMENTS, MAX_ATTACHMENT_BYTES } from '../attachments.js';
import { listSessions, loadSession, groupSessionsByConversation } from '../sessions.js';
import { saveConfig, readSavedConfig, guidanceSharingEnabled } from '../config.js';
import { fetchAvailableModels } from '../api.js';
import { desktopSettingsSnapshot, desktopSettingsChanges } from './settings.js';
import { sameFile } from '../paths.js';
import { validateTaskCorrection } from './task-update.js';
import { setCuaExcludedPids } from '../computer/cua.js';
import { providersView, saveProvider, deleteProvider, activateProvider, findProvider } from '../providers.js';

const page = new URL('./dist/index.html', import.meta.url).href;
let window, agent, ui, started = false, ready = false, submitting = false, closing = false;
function handle(name, handler) {
  ipcMain.handle(`edith:${name}`, (event, ...args) => {
    if (event.sender !== window?.webContents || event.senderFrame !== window.webContents.mainFrame || event.senderFrame.url !== page) {
      throw new Error('Untrusted desktop request.');
    }
    return handler(...args);
  });
}

installCrashReporting();
app.on('child-process-gone', (_event, details) => {
  if (details.reason !== 'clean-exit') reportIncident('child_process_gone', { error: `${details.type} ${details.reason}`, phase: 'desktop' });
});

app.whenReady().then(async () => {
  Menu.setApplicationMenu(null);
  window = new BrowserWindow({
    width: 1100, height: 800, minWidth: 480, minHeight: 480, title: 'EDITH',
    backgroundColor: '#161819', show: false,
    webPreferences: { preload: fileURLToPath(new URL('./preload.cjs', import.meta.url)),
      nodeIntegration: false, contextIsolation: true, sandbox: true, webviewTag: false },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('render-process-gone', (_event, details) => {
    reportIncident('renderer_gone', { error: details.reason, phase: 'desktop' });
  });
  window.webContents.on('will-navigate', event => event.preventDefault());
  window.webContents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  window.webContents.session.setPermissionCheckHandler(() => false);
  ui = createDesktopUI(event => { if (!window.isDestroyed()) window.webContents.send('edith:event', event); },
    () => { if (!closing && !window.isDestroyed()) window.close(); });
  agent = createAgent(ui);
  const scheduler = startScheduler({ onEvent: ({ type, job, result }) => {
    ui.activity(type === 'started' ? `Scheduled task started: ${job.name}` : `Scheduled task ${job.name}: ${result.outcome}`);
    if (!window.isDestroyed()) window.webContents.send('edith:event', { type: 'schedule-changed' });
    if (type === 'finished' && !window.isDestroyed()) sendSessions();
  } });
  app.on('before-quit', () => scheduler.stop());
  handle('ready', () => {
    if (started) return;
    started = true;
    ui.initialize();
    // Do not hold IPC open during setup: its dialogs need their own IPC replies.
    agent.start().then(() => { ready = true; ui.setState('Ready'); sendSessions(); }).catch(error => {
      if (ui.closed || window.isDestroyed()) return;
      ui.message('ERROR', error.message);
      ui.setState('Setup incomplete');
      started = false;
      window.webContents.send('edith:event', { type: 'setup-required' });
    });
  });
  // Attachments are stored in the main process; the renderer only ever
  // holds their ids and display names.
  const staged = new Map();
  const stagedView = attachment => ({ id: attachment.id, name: attachment.name, kind: attachment.kind, size: attachment.size });
  const stage = attachment => {
    if (staged.size >= MAX_ATTACHMENTS) throw new Error(`At most ${MAX_ATTACHMENTS} attachments per message.`);
    staged.set(attachment.id, attachment);
    return stagedView(attachment);
  };
  handle('attach-dialog', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog(window, { title: 'Attach files', properties: ['openFile', 'multiSelections'] });
    if (canceled) return [];
    return filePaths.slice(0, MAX_ATTACHMENTS).map(path => stage(storeAttachmentFromPath(path)));
  });
  handle('attach-paths', paths => {
    if (!Array.isArray(paths) || paths.length > MAX_ATTACHMENTS || paths.some(path => typeof path !== 'string' || !path || path.length > 4096)) {
      throw new Error('Invalid attachment request.');
    }
    return paths.map(path => stage(storeAttachmentFromPath(path)));
  });
  handle('attach-data', (name, bytes) => {
    if (typeof name !== 'string' || name.length > 200 || !(bytes instanceof Uint8Array) || bytes.length > MAX_ATTACHMENT_BYTES) {
      throw new Error('Invalid attachment data.');
    }
    return stage(storeAttachmentFromBytes(name, bytes));
  });
  handle('remove-attachment', id => staged.delete(id));
  handle('submit', (text, attachmentIds = []) => {
    if (typeof text !== 'string' || text.length > 100_000) throw new Error('Enter a message under 100,000 characters.');
    if (!Array.isArray(attachmentIds) || attachmentIds.some(id => !staged.has(id))) throw new Error('An attachment is no longer available; attach it again.');
    if (!text.trim() && !attachmentIds.length) throw new Error('Enter a message.');
    if (!ready) throw new Error('Finish setup before sending a message.');
    if (submitting || ui.prompting) throw new Error('Finish or stop the current task first.');
    const attachments = attachmentIds.map(id => staged.get(id));
    for (const id of attachmentIds) staged.delete(id);
    submitting = true;
    agent.submit(text, { attachments }).catch(error => ui.message('ERROR', error.message)).finally(() => { submitting = false; sendSessions(); });
  });
  handle('task-state', () => {
    const { taskEvidence, taskUpdate } = agent.sessionSnapshot();
    return { taskId: agent.busy ? taskEvidence?.taskId ?? null : null,
      status: taskEvidence && taskUpdate?.taskId === taskEvidence.taskId ? taskUpdate.status : 'none' };
  });
  handle('task-update', async (taskId, text) => {
    if (!ready || !submitting) throw new Error('No in-flight task update is available.');
    const activeId = agent.sessionSnapshot().taskEvidence?.taskId;
    const correction = validateTaskCorrection(taskId, text, activeId, agent.busy);
    await agent.submit(`/update ${taskId} ${correction}`);
    return ['received', 'applied'].includes(agent.sessionSnapshot().taskUpdate?.status);
  });
  handle('stop', () => { ui.cancelModal(); agent.cancel(false, 'Stop button'); });
  handle('answer', (id, value) => {
    if (!Number.isSafeInteger(id) || (value !== null && (typeof value !== 'string' || value.length > 100_000))) return false;
    return ui.answer(id, value);
  });
  // Packs go to ~/.edith/debug like automatic ones; the path is reported
  // in Activity instead of interrupting with a save dialog.
  handle('debug', async () => {
    const path = saveDebugPack(await collectDebugPack());
    ui.activity(`Debug pack saved: ${path}`);
    return path;
  });
  handle('open-debug-folder', () => openFolder('debug'));
  // Only EDITH's own folders can be opened, by name.
  const openFolder = async name => {
    if (!Object.hasOwn(data.FOLDERS, name)) throw new Error('Unknown folder.');
    mkdirSync(data.FOLDERS[name], { recursive: true, mode: 0o700 });
    const problem = await shell.openPath(data.FOLDERS[name]);
    if (problem) throw new Error(problem);
    return true;
  };
  handle('open-folder', openFolder);
  handle('overview', () => data.overviewView());
  handle('memories', () => data.memoriesView());
  handle('memory-save', fields => data.saveMemoryFromDesktop(fields));
  handle('memory-delete', name => data.deleteMemoryFromDesktop(name));
  handle('schedule', () => data.scheduleView());
  handle('schedule-create', fields => data.createJobFromDesktop(fields, process.cwd()));
  handle('schedule-action', (id, action) => data.jobActionFromDesktop(id, action));
  handle('skills', () => data.skillsView());
  handle('permissions', () => data.permissionsView());
  handle('permission-add', rule => data.addPermissionFromDesktop(rule));
  handle('permission-remove', index => data.removePermissionFromDesktop(index));
  handle('usage', () => data.usageView(agent.usageSnapshot().session));
  handle('diagnostics', () => data.diagnosticsView());
  const sessionList = () => groupSessionsByConversation(listSessions()).map(({ id, ids, title, savedAt, model, messageCount, recovery, workspace }) =>
    ({ id, ids, title, savedAt, model, messageCount, recovery, workspace }));
  const sendSessions = () => window.webContents.send('edith:event', { type: 'sessions', sessions: sessionList() });
  const checkIdle = () => {
    if (!ready || submitting || agent.busy || ui.prompting) throw new Error('Finish or stop the current task first.');
  };
  const checkSessionId = id => {
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,96}$/.test(id)) throw new Error('Invalid session ID.');
  };
  handle('sessions', sessionList);
  handle('save-session', async () => {
    checkIdle();
    const before = new Set(sessionList().map(item => item.id));
    await agent.submit('/save');
    const saved = sessionList().find(item => !before.has(item.id));
    sendSessions();
    if (!saved) throw new Error('The conversation was not saved. See the message in the conversation for details.');
    return saved.id;
  });
  handle('resume-session', async (id, here) => {
    checkIdle(); checkSessionId(id);
    if (typeof here !== 'boolean') throw new Error('Invalid resume option.');
    const saved = loadSession(id);
    if (!here && (!saved.workspace || !sameFile(saved.workspace, process.cwd()))) {
      throw new Error('This session belongs to a different workspace. Choose Resume here to continue it in the current workspace.');
    }
    const previousConversation = agent.conversation;
    await agent.submit(`/resume ${id}${here ? ' --here' : ''}`);
    if (agent.conversation === previousConversation) throw new Error('The session was not resumed. See the conversation for details.');
    sendSessions(); return true;
  });
  // Deleting a conversation removes every record of it: the manual save and
  // the recovery record that continued it.
  handle('delete-session', async id => {
    checkIdle(); checkSessionId(id);
    const ids = sessionList().find(item => item.ids.includes(id))?.ids ?? [id];
    await agent.submit(`/sessions delete ${ids.join(' ')}`);
    if (sessionList().some(item => item.ids.some(existing => ids.includes(existing)))) {
      throw new Error('The conversation was not deleted. See the conversation for details.');
    }
    sendSessions(); return true;
  });
  const settingsSnapshot = () => {
    const saved = readSavedConfig();
    return { ...desktopSettingsSnapshot(saved, process.env, guidanceSharingEnabled()),
      ...(ready ? { toolMode: agent.toolMode } : {}) };
  };
  handle('get-settings', settingsSnapshot);
  handle('models', async () => {
    if (!ready || agent.busy) throw new Error('Finish setup or the current task before browsing models.');
    return (await fetchAvailableModels(null)).filter(value => typeof value === 'string' && value.length <= 200).slice(0, 200);
  });
  handle('save-settings', async values => {
    if (submitting || agent.busy || ui.prompting) throw new Error('Finish or stop the current task first.');
    const changes = desktopSettingsChanges(values);
    if (!Object.keys(changes).length) return settingsSnapshot();
    if (process.env.MODEL_RUNTIME && process.env.MODEL_RUNTIME !== 'api' && changes.TOOL_MODE && changes.TOOL_MODE !== 'bridge') {
      throw new Error('Local sign-in providers use EDITH’s text bridge.');
    }
    saveConfig(changes);
    for (const key of ['API_URL', 'API_KEY']) if (changes[key]) process.env[key] = changes[key];
    if (changes.MODEL && ready) await agent.submit(`/model ${changes.MODEL}`);
    else if (changes.MODEL) process.env.MODEL = changes.MODEL;
    if (changes.TOOL_MODE && ready) await agent.submit(`/tools ${changes.TOOL_MODE}`);
    else if (changes.TOOL_MODE) process.env.TOOL_MODE = changes.TOOL_MODE;
    return settingsSnapshot();
  });
  // Providers: the renderer sees names, endpoints and models, never keys.
  const PROVIDER_FIELDS = new Set(['id', 'name', 'kind', 'apiUrl', 'apiKey', 'toolMode', 'model']);
  const checkProviderId = id => {
    if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(id)) throw new Error('Invalid provider.');
  };
  const checkModelId = model => {
    if (typeof model !== 'string' || !model.trim() || model.length > 200) throw new Error('Choose a model.');
  };
  const checkNotBusy = () => {
    if (submitting || agent.busy || ui.prompting) throw new Error('Finish or stop the current task first.');
  };
  handle('providers', () => providersView());
  handle('provider-save', fields => {
    if (!fields || typeof fields !== 'object' || Array.isArray(fields) || Object.keys(fields).some(key => !PROVIDER_FIELDS.has(key)) ||
        Object.values(fields).some(value => typeof value !== 'string' || value.length > 4096)) throw new Error('Invalid provider.');
    if (fields.id) checkProviderId(fields.id);
    const { active } = providersView();
    if (fields.id === active) {
      checkNotBusy();
      if (fields.kind && fields.kind !== (findProvider(active).kind || 'api') && !fields.model?.trim()) {
        throw new Error('Choose a model when changing the active provider’s connection type.');
      }
    }
    const saved = saveProvider(fields);
    // Edits to the provider in use (endpoint, key, tool mode) apply at once.
    if (saved.id === active && process.env.MODEL) agent.useProvider({ ...saved, model: fields.model || process.env.MODEL });
    return providersView();
  });
  handle('provider-delete', id => { checkProviderId(id); deleteProvider(id); return providersView(); });
  handle('provider-models', async id => {
    checkProviderId(id);
    const provider = findProvider(id);
    return (await fetchAvailableModels(null, provider.apiUrl, provider.apiKey, 15000, provider.kind ?? 'api')).filter(value => typeof value === 'string' && value.length <= 200).slice(0, 500);
  });
  // Switches provider and model together, from the chat picker or Settings.
  handle('use-model', (id, model) => {
    checkProviderId(id); checkModelId(model); checkNotBusy();
    const saved = findProvider(id);
    if ((!saved.kind || saved.kind === 'api') && !saved.apiKey) throw new Error(`${saved.name} has no saved API key. Add one in Settings, Providers.`);
    agent.useProvider(activateProvider(id, model.trim()));
    return providersView();
  });
  window.on('close', event => {
    if (closing) return;
    event.preventDefault();
    closing = true;
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(deadline);
      if (!window.isDestroyed()) window.destroy();
    };
    const deadline = setTimeout(finish, 15_000);
    agent.quit().then(finish, finish);
  });
  app.on('window-all-closed', () => app.quit());
  window.once('ready-to-show', () => window.show());
  await window.loadURL(page);
  setCuaExcludedPids([window.webContents.getOSProcessId()]);

}).catch(error => {
  dialog.showErrorBox('EDITH could not start', error.message);
  app.exit(1);
});
