// Feature module: persistent task bots (src/bots.js). Tools to create, run,
// teach and change bots from a conversation, and the bot_notebook tool each
// bot run uses to record what it learned. A BOTS context block lists the
// user's bots so "tell my inbox bot to ..." finds the right one.
//
// Unattended runs (scheduled tasks and bots) cannot create, change, run or
// delete bots; a bot run may read bots and write only its own notebook.
import {
  listBots, findBot, createBot, updateBot, queueBotRun, deleteBot, readNotebook, writeNotebook,
  recentRuns, getActiveBotRun, MAX_NOTEBOOK_CHARS,
} from "../bots.js";
import { SCHEDULE_TOOL_DEFINITIONS, scheduleTaskTool, listScheduledTasksTool, cancelScheduledTaskTool } from "../schedule.js";

const SCHEDULE_HELP = "Local time. Cron \"minute hour day month weekday\" (\"0 8 * * 1-5\" = weekdays 8:00), " +
  "\"every 30m\"/\"every 2h\"/\"every 1d\", \"at 2026-09-26 09:00\" for once, or \"manual\" to run only when asked.";

const definition = (name, description, properties = {}, required = [], extra = {}) => ({
  type: "function", ...extra,
  function: { name, description, parameters: { type: "object", properties, required, additionalProperties: false } },
});

const ID = { id: { type: "string", description: "Bot id (from bot_list or the BOTS section)." } };

const definitions = [
  definition("bot_create",
    "Create a persistent bot for one recurring task, e.g. triaging the inbox each weekday morning or checking a supplier's " +
    "portal for new orders. The bot runs unattended on its schedule (or when asked), keeps a notebook of what it learns, " +
    "and gets better at the task each run. Agree the mission and schedule with the user first.",
    {
      name: { type: "string", description: "Short name, e.g. \"Inbox triage\"." },
      mission: { type: "string", description: "The complete, self-contained task: what to do, where, what to skip, and what to report. Nobody watches a run." },
      schedule: { type: "string", description: SCHEDULE_HELP },
      allow_computer: { type: "boolean", description: "Allow graphical computer and clipboard use during runs (signed-in apps and sites). Default false." },
    }, ["name", "mission"]),
  definition("bot_list", "List the user's bots: id, name, schedule, status, runs and notebook size."),
  definition("bot_get", "Read one bot in full: its mission, notebook and recent runs with their reports.", ID, ["id"]),
  definition("bot_update",
    "Change a bot's name, mission, schedule, computer access, or pause/resume it. Use bot_notebook for what it has learned.",
    {
      ...ID,
      name: { type: "string" },
      mission: { type: "string", description: "Replaces the whole mission." },
      schedule: { type: "string", description: SCHEDULE_HELP },
      allow_computer: { type: "boolean" },
      enabled: { type: "boolean", description: "false pauses the bot; true resumes it." },
    }, ["id"]),
  definition("bot_run", "Run a bot now, unattended, in the background. Its report arrives as a notification and on the Bots page.", ID, ["id"]),
  definition("bot_notebook",
    "Replace a bot's notebook: the knowledge its future runs start from (locations, working steps, pitfalls, the user's " +
    "preferences and corrections, and where the last run left off). Send the complete new text; keep what is still true. " +
    `At most ${MAX_NOTEBOOK_CHARS} characters, never secrets. The previous version is kept for undo.`,
    { ...ID, notebook: { type: "string", description: "The complete notebook, as short Markdown headings and bullets." } },
    ["id", "notebook"], { approval: "never" }),
  definition("bot_delete", "Delete a bot with its notebook and run records. Its saved run conversations stay in history. Confirm with the user first.", ID, ["id"]),
];

const refuse = (error) => ({ blocked: { error, not_executed: true } });

// Unattended runs: nobody can confirm a new or changed bot.
function assessUnattended(name, args, { headless } = {}) {
  if (!headless) return null;
  if (name === "bot_notebook") {
    const running = getActiveBotRun();
    if (running && args?.id === running) return null;
    return refuse(running ? "A bot run may only update its own notebook." : "Bot notebooks cannot be changed from a scheduled task.");
  }
  return refuse(`${name} is not available in unattended runs; nothing was changed.`);
}

const MANAGING_TOOLS = ["bot_create", "bot_update", "bot_run", "bot_delete", "bot_notebook"];

function botSummary(bot) {
  const notebook = readNotebook(bot.id);
  return {
    id: bot.id, name: bot.name, schedule: bot.schedule ?? "manual", enabled: bot.enabled, allow_computer: Boolean(bot.allow_computer),
    next_run_at: bot.next_run_at, last_run_at: bot.last_run_at, last_status: bot.last_status, runs: bot.runs ?? 0,
    notebook_chars: notebook.length,
  };
}

function guarded(handler) {
  return (args = {}, context = {}) => {
    try { return handler(args, context); }
    catch (error) { return { error: error.message }; }
  };
}

function requireBot(id) {
  const bot = typeof id === "string" ? findBot(id) : null;
  if (!bot) throw new Error(`No bot with id ${id}. Use bot_list.`);
  return bot;
}

const handlers = {
  bot_create: guarded((args) => {
    const bot = createBot({ name: args.name, mission: args.mission, schedule: args.schedule, allowComputer: args.allow_computer === true });
    return { action: "bot_created", ...botSummary(bot),
      note: "Runs while EDITH is open or `npm start scheduler` is running. Offer to teach it now in this chat, or run it with bot_run." };
  }),
  bot_list: guarded(() => {
    const bots = listBots().map(botSummary);
    return { count: bots.length, bots };
  }),
  bot_get: guarded((args) => {
    const bot = requireBot(args.id);
    return { ...botSummary(bot), mission: bot.prompt, workspace: bot.workspace, notebook: readNotebook(bot.id) || "(empty)",
      recent_runs: recentRuns(bot.id, 5).map(({ started, outcome, report }) => ({ started, outcome, report: report.slice(0, 600) })) };
  }),
  bot_update: guarded((args) => {
    requireBot(args.id);
    const bot = updateBot(args.id, { name: args.name, mission: args.mission, schedule: args.schedule,
      allowComputer: args.allow_computer, enabled: args.enabled });
    return { action: "bot_updated", ...botSummary(bot) };
  }),
  bot_run: guarded((args) => {
    requireBot(args.id);
    const bot = queueBotRun(args.id);
    return { action: "bot_queued", id: bot.id, name: bot.name,
      note: "Starts within a minute while a scheduler is running (the desktop app or `npm start scheduler`)." };
  }),
  bot_notebook: guarded((args) => {
    requireBot(args.id);
    const result = writeNotebook(args.id, args.notebook);
    return { action: result.changed ? "notebook_saved" : "notebook_unchanged", id: args.id, chars: result.chars };
  }),
  bot_delete: guarded((args) => {
    requireBot(args.id);
    const bot = deleteBot(args.id);
    return { action: "bot_deleted", id: bot.id, name: bot.name };
  }),
};

// Defense in depth: the dispatcher already assessed the call.
for (const name of MANAGING_TOOLS) {
  const handler = handlers[name];
  handlers[name] = (args = {}, context = {}) => assessUnattended(name, args, { headless: context.headless?.() === true })?.blocked ?? handler(args, context);
}

function botsContext() {
  let bots;
  try { bots = listBots(); } catch { return { title: "Bots", text: "" }; }
  if (!bots.length) return { title: "Bots", text: "" };
  // No run counts here: this block sits in the cached request prefix, which
  // would change for every open chat each time any bot ran (bot_get has them).
  const lines = bots.map((bot) => `- ${bot.id} ${bot.name} (${bot.schedule ?? "manual"}${bot.enabled ? "" : ", paused"})`);
  return { title: "Bots", text: `The user's task bots (details: bot_get; load_tools bots):\n${lines.join("\n")}\n` };
}

export default {
  name: "bots",
  group: {
    id: "bots",
    title: "Task bots and scheduled tasks",
    summary: "Load to create, run, teach or change persistent bots (named tasks EDITH repeats on a schedule or on demand, " +
      "learning in a notebook each run), or to schedule, list or cancel a one-off or repeating task.",
  },
  // One-off scheduled tasks share the bots' schedule store and tool group.
  definitions: [...definitions, ...SCHEDULE_TOOL_DEFINITIONS],
  readOnly: ["bot_list", "bot_get", "list_scheduled_tasks"],
  handlers: { ...handlers, schedule_task: scheduleTaskTool, list_scheduled_tasks: listScheduledTasksTool, cancel_scheduled_task: cancelScheduledTaskTool },
  assess: Object.fromEntries(MANAGING_TOOLS.map((name) => [name, (args, options) => assessUnattended(name, args, options)])),
  context: botsContext,
  guidance: "Bots: when the user wants a task done repeatedly or kept up over time, offer a bot (bot_create) instead of a " +
    "one-off schedule (schedule_task); confirm the mission and schedule with the user first. When the user corrects how a bot works or teaches it in chat, " +
    "record the lesson with bot_notebook (bot_get first, then send the full updated notebook).",
};
