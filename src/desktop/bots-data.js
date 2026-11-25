// Data for the desktop Bots page, kept apart from Electron so it can be
// tested directly. Every write validates its input here; the renderer is
// never trusted.
import {
  listBots, findBot, createBot, updateBot, queueBotRun, deleteBot, writeNotebook, restorePreviousNotebook,
  notebookInfo, recentRuns, botTeachPrompt, MAX_NOTEBOOK_CHARS, MAX_MISSION_CHARS,
} from '../bots.js';
import { scheduleView } from './data.js';

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const shortText = (value, limit) => typeof value === 'string' && value.length <= limit;
const BOT_ID = /^[a-f0-9]{8}$/;

function botView(bot) {
  const notebook = notebookInfo(bot.id);
  return {
    id: bot.id, name: bot.name, mission: bot.prompt, schedule: bot.schedule ?? null, workspace: bot.workspace,
    enabled: bot.enabled, allowComputer: Boolean(bot.allow_computer), nextRunAt: bot.next_run_at, lastRunAt: bot.last_run_at,
    lastStatus: bot.last_status, lastError: typeof bot.last_error === 'string' ? bot.last_error : null,
    lastSession: bot.last_session ?? null, runs: bot.runs ?? 0, createdAt: bot.created_at ?? null,
    notebook: notebook.text, notebookUpdated: notebook.updated, notebookHasPrevious: notebook.hasPrevious,
    recentRuns: recentRuns(bot.id, 8), teachPrompt: botTeachPrompt(bot),
  };
}

// A corrupt or locked schedule file yields an empty list plus an `error`.
export function botsView() {
  const { scheduler } = scheduleView();
  try { return { scheduler, bots: listBots().map(botView), limits: { notebook: MAX_NOTEBOOK_CHARS, mission: MAX_MISSION_CHARS } }; }
  catch (error) { return { scheduler, bots: [], error: error.message, limits: { notebook: MAX_NOTEBOOK_CHARS, mission: MAX_MISSION_CHARS } }; }
}

function checkFields(fields) {
  if (!record(fields) || !shortText(fields.name, 200) || !shortText(fields.mission, MAX_MISSION_CHARS) ||
      !(fields.schedule === null || shortText(fields.schedule, 200)) || typeof fields.allowComputer !== 'boolean') {
    throw new Error('Invalid bot.');
  }
}

export function createBotFromDesktop(fields, workspace) {
  checkFields(fields);
  const bot = createBot({ name: fields.name, mission: fields.mission, schedule: fields.schedule, allowComputer: fields.allowComputer, workspace });
  return { ...botsView(), created: bot.id };
}

// action: run | pause | resume | remove | edit (payload: fields) |
// notebook (payload: text) | restore-notebook
export function botActionFromDesktop(id, action, payload) {
  if (typeof id !== 'string' || !BOT_ID.test(id) || !findBot(id)) throw new Error('That bot no longer exists.');
  if (action === 'run') queueBotRun(id);
  else if (action === 'pause') updateBot(id, { enabled: false });
  else if (action === 'resume') updateBot(id, { enabled: true });
  else if (action === 'remove') deleteBot(id);
  else if (action === 'edit') {
    checkFields(payload);
    updateBot(id, { name: payload.name, mission: payload.mission, schedule: payload.schedule, allowComputer: payload.allowComputer });
  } else if (action === 'notebook') {
    if (!shortText(payload, MAX_NOTEBOOK_CHARS + 1_000)) throw new Error('Invalid notebook.');
    writeNotebook(id, payload);
  } else if (action === 'restore-notebook') restorePreviousNotebook(id);
  else throw new Error('Unknown bot action.');
  return botsView();
}
