// Feature module: persistent bots (src/bots.js). Tools to create, run,
// teach and change bots from a conversation, and the bot_notebook tool each
// bot run uses to record what it learned. A BOTS context block lists the
// user's bots so "tell my inbox bot to ..." finds the right one.
//
// Unattended runs (scheduled tasks and bots) cannot create, change, run or
// delete bots; a bot run may read bots and write only its own notebook.
//
// A bot's chat: the host binds a chat's agent to one bot (the bindBotChat
// action). Each of that chat's turns then carries the bot's brief
// (botChatBrief), the bots tools stay loaded, and the bot's id is saved with
// the conversation so the bot's chat can reopen it. What is said there is
// queued and, once the chat goes quiet, reviewed into the bot's notebook.
import {
  listBots, tasksOf, botRemovalCheck, findBot, createBot, updateBot, queueBotRun, deleteBot, readNotebook, writeNotebook, writeRunNotebook,
  recentRuns, getActiveBotRun, botChatBrief, recordChatExchange, pendingChat, MAX_NOTEBOOK_CHARS, isBotId,
} from "../bots.js";
import { createChatReviewer } from "../bot-chat-review.js";
import { readJobs, SCHEDULE_TOOL_DEFINITIONS, scheduleTaskTool, listScheduledTasksTool, cancelScheduledTaskTool, updateScheduledTaskTool, jobModeFromChat, newJobApproval } from "../schedule.js";
import { removeScheduledJob } from "../scheduler.js";
import { toolDefinition as definition } from "./tool-definition.js";

const SCHEDULE_HELP = "Local time. Cron \"minute hour day month weekday\" (\"0 8 * * 1-5\" = weekdays 8:00), " +
  "\"every 30m\"/\"every 2h\"/\"every 1d\", \"at 2026-09-26 09:00\" for once, or \"manual\" to run only when asked.";

const ID = { id: { type: "string", description: "Bot id (from bot_list or the BOTS section)." } };

// Approval and execution receive the same call's argument object. Keep
// the review there only, out of history and out of the model's control.
const deletionReviews = new WeakMap();

const definitions = [
  definition("bot_create",
    "Create a specialist with its own instructions, notebook and scheduled tasks. Agree its role with the user. " +
    "Omit schedule unless the user wants the whole mission to run automatically.",
    {
      name: { type: "string", description: "Short name, e.g. \"Inbox triage\"." },
      mission: { type: "string", description: "The bot’s role, standing instructions, preferences and limits." },
      schedule: { type: "string", description: SCHEDULE_HELP },
    }, ["name", "mission"]),
  definition("bot_list", "List bots with their mission schedule, task count, browser profile, status and notebook size."),
  definition("bot_get", "Read a bot’s instructions, notebook, scheduled tasks and recent reports.", ID, ["id"]),
  definition("bot_update",
    "Change a bot’s name, mission or mission schedule. Pausing the mission leaves its other scheduled tasks alone.",
    {
      ...ID,
      name: { type: "string" },
      mission: { type: "string", description: "Replaces the whole mission." },
      schedule: { type: "string", description: SCHEDULE_HELP },
      enabled: { type: "boolean", description: "Pause (false) or resume (true) the mission schedule only." },
    }, ["id"]),
  definition("bot_run", "Run a bot’s mission unattended now. Its report goes to the bot and sends a notification.", ID, ["id"]),
  definition("bot_notebook",
    "Replace a bot's notebook: the knowledge its future runs start from (locations, working steps, pitfalls, the user's " +
    "preferences and corrections, and where the last run left off). Send the complete new text; keep what is still true. " +
    `At most ${MAX_NOTEBOOK_CHARS} characters, never secrets. The previous version is kept for undo.`,
    { ...ID, notebook: { type: "string", description: "The complete notebook, as short Markdown headings and bullets." } },
    // The notebook is Orion's own validated record of the bot's lessons, not a
    // task effect: writing it must not leave a bot run Partial. A bot run
    // saves its own notebook without asking; anywhere else the notebook is
    // the steps a bot will follow unattended, so a write follows the chat's
    // approval mode (#993). Unattended runs other than the bot's own are
    // refused (assessUnattended).
    ["id", "notebook"], { approval: (args) => (isBotId(args?.id) && getActiveBotRun() === args.id ? "never" : undefined), evidence: false }),
  definition("bot_delete", "Delete a bot, its scheduled tasks, notebook and run records. Saved conversations move to History. Confirm first.", ID, ["id"], {
    approval: "always",
    approvalDetail: args => {
      const bot = requireBot(args.id);
      const check = botRemovalCheck(bot);
      const count = check();
      deletionReviews.set(args, check);
      return { approval_text: `Delete ${bot.name} and its ${count} scheduled ${count === 1 ? "task" : "tasks"}? Its notebook and run records will also be removed. Saved messages stay in History.` };
    },
  }),
];
// The approval of a new bot shows the mode its runs will work in.
definitions[0].approvalDetail = (args = {}, context) => newJobApproval({ name: args.name, schedule: args.schedule, instruction: args.mission }, context);
// Subagents never create, change, run or delete bots (src/features/index.js).
for (const entry of definitions) if (entry.function.name !== "bot_list" && entry.function.name !== "bot_get") entry.subagents = false;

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
// Unattended runs do not change schedules either.
const UNATTENDED_REFUSED = [...MANAGING_TOOLS, "schedule_task", "update_scheduled_task", "cancel_scheduled_task"];

function botSummary(bot, tasks = tasksOf(bot.id)) {
  const notebook = readNotebook(bot.id);
  return {
    id: bot.id, name: bot.name, schedule: bot.schedule ?? "manual", enabled: bot.enabled,
    next_run_at: bot.next_run_at, last_run_at: bot.last_run_at, last_status: bot.last_status, runs: bot.runs ?? 0,
    task_count: tasks.length + Number(Boolean(bot.schedule)), browser_profile: bot.computer?.ownBrowser ? "separate" : "shared",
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

// A run's save refused because the notebook changed while it worked.
const notebookConflict = (id, current) => ({
  action: "notebook_not_saved", id, not_executed: true,
  error: "Not saved: the notebook changed while this run was working (saved from the bot's chat or the Bots page). " +
    "Merge what you learned into current_notebook, keeping what was changed there, and call bot_notebook again with the result.",
  current_notebook: current || "(empty)",
});

const handlers = {
  // The bot works in the mode of the chat that created it (jobModeFromChat):
  // the model has no say in it, and only the Bots page changes it.
  bot_create: guarded((args, context) => {
    const bot = createBot({ name: args.name, mission: args.mission, schedule: args.schedule,
      computer: { ownFolder: true, ownBrowser: true }, approvalMode: jobModeFromChat(context.approvalMode?.()) });
    return { action: "bot_created", ...botSummary(bot),
      note: "Open the new bot to teach it. It has its own folder and browser. For sites that require sign-in, ask the user to sign in from that bot’s Browser before scheduling work. Website tasks need the desktop app running." };
  }),
  bot_list: guarded(() => {
    const jobs = readJobs();
    const bots = listBots(jobs).map(bot => botSummary(bot, tasksOf(bot.id, jobs)));
    return { count: bots.length, bots };
  }),
  bot_get: guarded((args) => {
    const bot = requireBot(args.id);
    const tasks = tasksOf(bot.id);
    return { ...botSummary(bot, tasks), mission: bot.prompt, workspace: bot.workspace, notebook: readNotebook(bot.id) || "(empty)",
      tasks: tasks.map(({ id, name, schedule, enabled, next_run_at }) => ({ id, name, schedule, enabled, next_run_at })),
      recent_runs: recentRuns(bot.id, 5).map(({ started, outcome, report, taskName }) => ({ started, outcome,
        ...(taskName ? { task: taskName } : {}), report: report.slice(0, 600) })) };
  }),
  bot_update: guarded((args) => {
    requireBot(args.id);
    const bot = updateBot(args.id, { name: args.name, mission: args.mission, schedule: args.schedule, enabled: args.enabled });
    return { action: "bot_updated", ...botSummary(bot) };
  }),
  bot_run: guarded((args) => {
    requireBot(args.id);
    const bot = queueBotRun(args.id);
    return { action: "bot_queued", id: bot.id, name: bot.name,
      note: "Starts within a minute while Orion is open, or while it is closed when \"Run when Orion is closed\" is on. Its report is announced with a notification and placed in the chat with this bot." };
  }),
  bot_notebook: guarded((args) => {
    requireBot(args.id);
    // A bot run writes its own notebook as that run; anything else is a chat turn.
    const result = getActiveBotRun() === args.id ? writeRunNotebook(args.id, args.notebook)
      : writeNotebook(args.id, args.notebook, { by: "chat" });
    if (result.conflict !== undefined) return notebookConflict(args.id, result.conflict);
    return { action: result.changed ? "notebook_saved" : "notebook_unchanged", id: args.id, chars: result.chars };
  }),
  bot_delete: guarded((args) => {
    const check = deletionReviews.get(args);
    if (!check) return { error: "Review the bot and its tasks before deleting.", not_executed: true };
    deletionReviews.delete(args);
    const bot = deleteBot(args.id, check);
    return { action: "bot_deleted", id: bot.id, name: bot.name };
  }),
};

// A specialist manages its own schedule. Orion can manage every task.
handlers.schedule_task = scheduleTaskTool;
handlers.update_scheduled_task = (args, context) => updateScheduledTaskTool(args, context.state?.botId);
handlers.cancel_scheduled_task = (args, context) => cancelScheduledTaskTool(args, removeScheduledJob, context.state?.botId);

// Defense in depth: the dispatcher already assessed the call.
for (const name of UNATTENDED_REFUSED) {
  const handler = handlers[name];
  handlers[name] = (args = {}, context = {}) => assessUnattended(name, args, { headless: context.headless?.() === true })?.blocked ?? handler(args, context);
}

function botsContext() {
  let jobs;
  try { jobs = readJobs(); } catch { return { title: "Bots", text: "" }; }
  const bots = listBots(jobs);
  if (!bots.length) return { title: "Bots", text: "" };
  // No run counts here: this block sits in the cached request prefix, which
  // would change for every open chat each time any bot ran (bot_get has them).
  const lines = bots.map(bot => {
    const count = tasksOf(bot.id, jobs).length;
    const extra = count ? ` + ${count} separate ${count === 1 ? "task" : "tasks"}` : "";
    return `- ${bot.id} ${bot.name} (${bot.schedule ?? "manual"}${bot.enabled ? "" : ", paused"})${extra}`;
  });
  return { title: "Bots", text: `The user's bots (details: bot_get; load_tools bots):\n${lines.join("\n")}\n` };
}

// --- A bot's chat -----------------------------------------------------------

// The bot this chat is bound to, while that bot still exists.
function chatBot(state) {
  if (!state?.botId) return null;
  try { return findBot(state.botId); } catch { return null; }
}

// Binds this chat to a bot, or unbinds it (null). Returns the bound id.
function bindBotChat(state, id) {
  if (id !== null && !isBotId(id)) throw new Error("Invalid bot id.");
  state.botId = id;
  return state.botId;
}

// Called once as each turn starts: a notebook review never runs alongside
// a turn of its own chat.
function botChatNotes(state) {
  state?.reviewer?.pause();
  const bot = chatBot(state);
  return bot ? { "Bot chat": botChatBrief(bot) } : {};
}

const savedNotebook = (info, botId) => (info.toolLog ?? []).some((call) => call.name === "bot_notebook" && !call.failed && call.args?.id === botId);

// A turn of a bot's chat ended: queue what was said for the notebook review
// (src/bot-chat-review.js), which runs once the chat has gone quiet. A turn
// in which the bot saved its notebook itself has already been taken in.
function chatTurnFinished(event, state) {
  if (event.kind !== "turn" || event.headless) return;
  const bot = chatBot(state);
  const info = event.info ?? {};
  if (!bot || !String(info.userText ?? "").trim()) return;
  try {
    if (!savedNotebook(info, bot.id)) recordChatExchange(bot.id, { user: info.userText, reply: info.finalText });
    if (pendingChat(bot.id).length) state.reviewer.schedule(bot.id, { callModel: event.callModel, notify: event.notify, activity: event.activity });
  } catch { /* the review is a convenience; the turn already ended */ }
}

export default {
  name: "bots",
  present: {
    bot_create: { label: "Creating bot" }, bot_list: { label: "Checking bots" }, bot_get: { label: "Reading bot" },
    bot_update: { label: "Updating bot" }, bot_run: { label: "Starting bot" }, bot_notebook: { label: "Updating bot notebook" },
    bot_delete: { label: "Deleting bot" }, schedule_task: { label: "Scheduling" }, list_scheduled_tasks: { label: "Checking schedule" },
    cancel_scheduled_task: { label: "Cancelling schedule" }, update_scheduled_task: { label: "Updating schedule" },
  },
  createState: () => ({ botId: null, reviewer: createChatReviewer() }),
  disposeState: (state) => state?.reviewer?.close(),
  onRequestFinished: (event, { state }) => chatTurnFinished(event, state),
  actions: { bindBotChat, currentBotId: state => state?.botId },
  turnNotes: botChatNotes,
  // A bot's chat talks about and changes its bot: its tools stay loaded.
  requiredGroups: (state) => (chatBot(state) ? ["bots"] : []),
  // The bound bot's id is saved with the conversation. The binding itself
  // belongs to the chat (the host sets it), so nothing is restored from it.
  session: {
    field: "botChat",
    // A pointer, not history: a malformed one is dropped, and the
    // conversation still loads.
    validate: (value) => (isBotId(value) ? value : null),
    save: (state) => state?.botId ?? null,
    restore() {},
    // The newest conversation of an existing bot's chat is never pruned.
    keepNewest(value) { try { return Boolean(findBot(value)); } catch { return true; } },
  },
  group: {
    id: "bots",
    title: "Bots and scheduled tasks",
    summary: "Create, teach and manage bots. Schedule, list, edit or cancel one-time and repeating tasks for the current bot.",
  },
  // One-off scheduled tasks share the bots' schedule store and tool group.
  definitions: [...definitions, ...SCHEDULE_TOOL_DEFINITIONS],
  readOnly: ["bot_list", "bot_get", "list_scheduled_tasks"],
  handlers: { ...handlers, list_scheduled_tasks: listScheduledTasksTool },
  assess: Object.fromEntries(UNATTENDED_REFUSED.map((name) => [name, (args, options) => assessUnattended(name, args, options)])),
  context: botsContext,
  guidance: "Schedule work for the current bot with schedule_task after confirming the timing and instructions. " +
    "Use bot_create when the user wants a separate specialist. Save lessons with bot_notebook (bot_get first, then send the full updated notebook).",
};
