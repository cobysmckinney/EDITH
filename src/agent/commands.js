// Input routing: the slash-command table and submit(). Command names, help
// and picker text come from command-catalog.js; this file maps each name to
// its handler and checks at startup that the two lists agree.
import { existsSync } from "node:fs";
import { allTopics, findTopic, MAX_HELP_QUERY_CHARS } from "../help-topics.js";
import { DOCS_DIR, SKILLS_DIR, CONFIG_PATH, SUBAGENTS_DIR } from "../constants.js";
import { findProfile, profileLine } from "../subagents/profiles.js";
import { cuaForegroundAllowed, setCuaForegroundAllowed } from "../computer/cua.js";
import { readTunables } from "../config.js";
import { readBuiltInSkills } from "../extensions.js";
import { createTaskEvidence, openActions, uncheckedActions, describeAction } from "../task-evidence.js";
import { MAX_ATTACHMENTS } from "../attachments.js";
import { undoSkillChange } from "../learning/skill-store.js";
import { LEARNED_NAME } from "../learning/safety.js";
import { createCustomToolFile } from "../custom-tool-template.js";
import { COMMANDS, HELP_TEXT } from "./command-catalog.js";
import { runFeatureAction } from "../features/index.js";
import { DATA_DIR_LABEL } from "../data-dir.js";

const MAX_TASK_TEXT_CHARS = 50000;
// A task id as Wingman makes them (randomUUID).
const TASK_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// What /continue sends when it is given no message.
const CONTINUE_TEXT = "Continue.";

// Splits "/name rest" into a lower-cased command word and its argument.
function parseInput(input) {
  const separator = input.search(/\s/);
  return {
    isCommand: input.startsWith("/"),
    command: (separator < 0 ? input : input.slice(0, separator)).toLowerCase(),
    argument: separator < 0 ? "" : input.slice(separator).trim(),
  };
}

export function installCommands(ctx) {
  const { ui, display } = ctx;

  // "[<task-id>] <message>" for the active task: the id is optional (the
  // active task), and a task id that is not the active one is refused.
  // Returns { message } or { error }.
  function activeTaskMessage(argument) {
    const taskId = ctx.activeTaskEvidence?.taskId;
    const [first = "", ...rest] = argument.trim().split(/(\s+)/);
    if (taskId && first === taskId) return { message: rest.join("").trim() };
    if (TASK_ID_PATTERN.test(first)) return { error: "That is not the active task's ID." };
    return { message: argument.trim() };
  }

  // A correction to the running task, applied before its next action. Only
  // a task turn (ctx.operation.turn: a message, /continue, /learn) applies
  // one; /models, /tools test or /skills curate would leave it queued.
  function updateCommand(argument) {
    const { message, error } = activeTaskMessage(argument);
    if (!ctx.operation?.turn || !ctx.activeTaskEvidence || error || !message || message.length > MAX_TASK_TEXT_CHARS ||
        ctx.operation.controller.signal.aborted) {
      return display('Task', 'Update requires a running task and a message of at most 50000 characters: /update <message>. Nothing queued.');
    }
    const taskId = ctx.activeTaskEvidence.taskId;
    const previousUpdate = ctx.latestTaskUpdate;
    const previousPending = ctx.operation.pendingUpdate;
    const previousRevision = ctx.operation.steeringRevision;
    ctx.operation.steeringRevision = (previousRevision ?? 0) + 1;
    ctx.operation.pendingUpdate = { taskId, text: message, status: 'received' };
    ctx.latestTaskUpdate = { taskId, text: message, status: 'received' };
    if (!ctx.checkpoint(ctx.operation.tunables ?? readTunables().tunables)) {
      ctx.operation.pendingUpdate = previousPending;
      ctx.operation.steeringRevision = previousRevision;
      ctx.latestTaskUpdate = previousUpdate;
      return display('Task', 'Your follow-up was not saved, so it was not queued. Try again.');
    }
    ui.activity(`Follow-up queued for task ${taskId}: applied before another action or the final reply. Effects already dispatched are not undone.`);
    return ctx.followUp('queued', message);
  }

  function newCommand(argument) {
    if (argument) return display("New", "Usage: /new");
    return ctx.newConversation();
  }

  // The active task's open actions, numbered as /scope-drop takes them.
  const STATE_LABELS = { outcome_unknown: "effect unknown", failed: "failed", not_executed: "did not run", submitted: "not checked yet" };
  const listActions = (actions) => actions.map((action, index) => `  ${index + 1}. ${describeAction(action)} (${STATE_LABELS[action.state] ?? action.state})`).join("\n");

  function taskCommand(argument) {
    if (argument.trim().toLowerCase() === "new") return newTaskCommand();
    if (argument) return display("Task", "Usage: /task  or  /task new");
    const task = ctx.activeTaskEvidence;
    if (!task) return display("Task", "No active task. A message starts one.");
    const open = openActions(task);
    const unchecked = uncheckedActions(task);
    const next = ctx.operation ? "/update <message> corrects it before its next step."
      : ctx.continuableTaskId() ? "Your next message continues this task; /task new starts a new task instead."
        : "Your next message starts a new task; /continue <message> continues this one.";
    return display("Task", `Active task: ${task.taskId}\nObjective: ${task.objective ?? '(legacy task; objective not recorded)'}\n` +
      `Update: ${ctx.latestTaskUpdate?.taskId === task.taskId ? ctx.latestTaskUpdate.status : 'none'}\n` +
      `Open: ${open.length ? `\n${listActions(open)}\n/scope-drop <number> or /scope-drop all stops counting them.` : 'none'}\n` +
      (unchecked.length ? `Done, not independently checked: ${unchecked.map(describeAction).join(', ')}\n` : "") + next);
  }

  // /task new: the next message starts a new task instead of continuing this one.
  function newTaskCommand() {
    if (ctx.operation) return display("Busy", "Stop the current request before starting a new task.");
    const closed = ctx.closeOpenTask();
    ctx.checkpoint(readTunables().tunables);
    return display("Task", closed ? "Your next message starts a new task." : "No unfinished task: your next message starts a new task anyway.");
  }

  // The chat's approval mode (src/agent/modes.js). Allowed while working.
  function modeCommand(argument) {
    if (!argument) return display("Mode", `Approval mode: ${ctx.currentMode()}. Use /mode ask, /mode auto or /mode plan.`);
    const problem = ctx.setApprovalMode(argument);
    if (problem) return display("Mode", problem);
    const notes = { ask: "Every change waits for your approval.", auto: "Changes run without asking; risky commands and Administrator actions still ask.",
      plan: "Read-only: Wingman investigates and presents a plan. Approving it switches to auto and runs it." };
    return display("Mode", `Approval mode: ${ctx.currentMode()}. ${notes[ctx.currentMode()]}`);
  }

  // Foreground Cua control (process-wide; src/computer/cua.js). A user
  // command only: nothing the model sends reaches it. Allowed while working.
  function foregroundCommand(argument) {
    const value = argument.trim().toLowerCase();
    if (value === "on" || value === "off") setCuaForegroundAllowed(value === "on");
    else if (value) return display("Foreground", "Usage: /foreground [on|off]");
    return display("Foreground", cuaForegroundAllowed()
      ? "Foreground control is on: Wingman may bring apps to the front, launch apps and use foreground input. /foreground off stops it."
      : "Foreground control is off: Wingman works in the background and asks you to open or focus apps. /foreground on allows it.");
  }

  // The subagents delegate_task can use, as of the last extension reload.
  function subagentsCommand(argument) {
    const [action = "list", ...rest] = argument.split(/\s+/).filter(Boolean);
    if (!ctx.operation) ctx.refreshSubagents();
    const profiles = ctx.subagentProfiles;
    if (action === "path") return display("Subagents", `Personal subagents: ${SUBAGENTS_DIR}`);
    if (action === "show") {
      const profile = findProfile(profiles, rest.join(" "));
      if (!rest.length || !profile) return display("Subagents", `Usage: /subagents show <name>. Subagents: ${profiles.map((entry) => entry.name).join(", ")}`);
      const tools = Array.isArray(profile.tools) ? profile.tools.join(", ") : profile.tools;
      return display(`Subagent: ${profile.name}`, `${profile.description}\n\n` +
        `Access: ${profile.readOnly ? "read-only (changes are refused)" : "can make changes (each one is approved as usual)"}\n` +
        `Tools: ${tools}\nBudget: ${profile.maxRounds} replies, ${profile.maxToolCalls} tool calls\n` +
        `${profile.model ? `Model: ${profile.model}\n` : ""}${profile.builtIn ? "Built in" : `File: ${profile.path}`}\n\n${profile.instructions}`);
    }
    if (action !== "list") return display("Subagents", "Usage: /subagents [list|show <name>|path]");
    const warnings = ctx.subagentWarnings ? `\n\nSkipped files:\n${ctx.subagentWarnings}` : "";
    const off = (ctx.allSubagentProfiles ?? profiles).filter((profile) => !profiles.some((entry) => entry.name === profile.name));
    const offNote = ctx.subagentSettings?.enabled === false ? "Delegation is off in Settings, Subagents.\n\n"
      : off.length ? `Off in Settings: ${off.map((profile) => profile.name).join(", ")}\n\n` : "";
    if (!profiles.length) return display("Subagents", `${offNote || "No subagents are on.\n\n"}Personal subagents: ${SUBAGENTS_DIR}${warnings}`);
    return display("Subagents", `${profiles.map((profile) => `${profileLine(profile)}${profile.builtIn ? "" : " [personal]"}`).join("\n")}\n\n${offNote}` +
      `/subagents show <name>   Read a subagent's role and tools\nPersonal subagents: ${SUBAGENTS_DIR}${warnings}`);
  }

  // The open actions /scope-drop names: a number from /task, "all", or an
  // exact action id. Returns the actions, or null when nothing matches.
  function droppedActions(argument) {
    const task = ctx.activeTaskEvidence;
    if (!task || !argument) return null;
    const open = openActions(task);
    if (argument.toLowerCase() === "all") return open.length ? open : null;
    if (/^\d+$/.test(argument)) return open[Number(argument) - 1] ? [open[Number(argument) - 1]] : null;
    const action = task.unresolved().find((item) => item.id === argument);
    return action ? [action] : null;
  }

  function scopeDropCommand(argument) {
    if (ctx.operation) return display("Busy", "Stop the current request before changing scope.");
    const actions = droppedActions(argument.trim());
    if (!actions) return display("Scope", "Name an open action of the active task by its number in /task, or all. Nothing changed.");
    const previous = ctx.activeTaskEvidence.snapshot();
    for (const action of actions) ctx.activeTaskEvidence.exclude(action.id);
    if (!ctx.checkpoint(readTunables().tunables)) {
      ctx.activeTaskEvidence = createTaskEvidence(previous.taskId, previous);
      return display("Scope", "Scope change was not saved; the actions remain open.");
    }
    return display("Scope", `No longer counted as open: ${actions.map(describeAction).join(", ")}. What happened is still recorded; ` +
      "an action whose effect is unknown still is not repeated automatically.");
  }

  // The staged attachments and those offered with this message, within the
  // limit; staging is emptied, since they now belong to this request.
  function takeAttachments(offered) {
    const attachments = [...ctx.stagedAttachments, ...offered].slice(0, MAX_ATTACHMENTS);
    ctx.stagedAttachments = [];
    return attachments;
  }

  // Runs text as a turn. linkedTaskId continues the active task (/continue);
  // without it the text starts a new task.
  function startTurn(text, offered, { linkedTaskId = null, userMessage }) {
    return ctx.startRequest({
      kind: "turn", state: "Thinking", taskTurn: true, checkpointAfter: true, userMessage,
      run: (current) => ctx.runTurn(text, current, takeAttachments(offered), linkedTaskId),
    });
  }

  // /continue [<task-id>] [message]: continues the active task, finished or
  // not. Without a message it says "Continue.".
  function continueCommand(argument, { raw, offered }) {
    const { message, error } = activeTaskMessage(argument);
    if (!ctx.activeTaskEvidence || error) return display("Task", `${error ? `${error} ` : "There is no task to continue. "}Nothing executed.`);
    if (message.length > MAX_TASK_TEXT_CHARS) return display("Task", "Follow-up message exceeds the 50000-character limit; nothing executed.");
    if (ctx.refuseWhenBusy(raw, true)) return;
    return startTurn(message || CONTINUE_TEXT, offered, { linkedTaskId: ctx.activeTaskEvidence.taskId, userMessage: false });
  }

  // /docs lists the manual's topics, /docs <topic> shows one. The desktop
  // opens its Help page instead (on that topic, or searching for the words).
  function docsCommand(argument) {
    const topic = findTopic(argument, { desktop: Boolean(ui.openHelp) });
    if (ui.openHelp) return ui.openHelp(topic?.id ?? null, topic ? "" : argument.slice(0, MAX_HELP_QUERY_CHARS));
    if (!existsSync(DOCS_DIR)) return display("Docs", "The manual (the docs folder) was not found next to the program.");
    if (topic) return ui.notice(topic.title, topic.raw);
    const index = allTopics({ desktop: false }).map((item) => `  ${item.id.padEnd(30)} ${item.title}`).join("\n");
    const unknown = argument ? `No topic matches "${argument}".\n\n` : "";
    return display("Docs", `${unknown}Manual topics:\n${index}\n\n/docs <topic> shows one (a name or its first letters).`);
  }

  function thinkingCommand() {
    if (ui.viewMode === "splash") {
      return ui.notice(
        "Reasoning",
        "Model reasoning appears as THINKING blocks once a conversation starts.\n\n" +
        "It is hidden by default. Use /thinking to show or hide it."
      );
    }
    return ui.toggleCollapsed();
  }

  function runSkillCommand(argument) {
    if (ctx.operation) return display("Busy", "Stop the current request before starting a workflow.");
    const [, name, task] = /^run\s+(\S+)\s*([\s\S]*)$/i.exec(argument) || [];
    const skill = ctx.userSkills.find((s) => s.name.toLowerCase() === name?.toLowerCase());
    if (!skill) return display("Skills", `Unknown workflow: ${name || ""}. Use /skills to list workflows.`);
    if (!task?.trim()) return display("Skills", `Usage: /skills run ${skill.name} <task>\n${skill.example || "Describe the outcome and application or files to use."}`);
    return submit(`Use the ${skill.name} skill for this task:\n${task.trim()}`);
  }

  // The learning curator on demand: merge near-duplicate learned skills and
  // retire unused ones (archived, never deleted). See src/learning/curator.js.
  function curateSkillsCommand(raw) {
    const curate = runFeatureAction(ctx.featureStates, "skillCurator");
    if (!curate) return display("Skills", "The learning loop is not available.");
    if (ctx.refuseWhenBusy(raw, true)) return;
    return ctx.startRequest({ kind: "curate", state: "Reviewing learned skills", run: async (current) => {
      const result = await curate({ ...ctx.learningEvent(), skills: ctx.userSkills, signal: current.controller.signal });
      ctx.checkCurrent(current);
      return display("Skills", result.text);
    } });
  }

  function undoSkillCommand(name) {
    if (!name) return display("Skills", "Usage: /skills undo <name>  Restores the previous version of a learned or updated skill.");
    try {
      const result = undoSkillChange(name);
      return display("Skills", result.action === "removed"
        ? `Removed the learned skill ${name}. Its text is kept in ${DATA_DIR_LABEL}/skills/.history/${name}.`
        : `Restored ${name} to version ${result.version}.`);
    } catch (err) { return display("Skills", err.message); }
  }

  async function skillsCommand(argument, { raw = argument } = {}) {
    await ctx.refreshExtensions();
    const arg = (argument || "list").toLowerCase();
    if (arg === "path") return display("Skills Path", `Built-in skills ship with Wingman. User skills: ${SKILLS_DIR}`);
    if (arg.startsWith("run ")) return runSkillCommand(argument);
    if (arg === "curate") return curateSkillsCommand(raw);
    if (arg === "undo" || arg.startsWith("undo ")) return undoSkillCommand(argument.slice(4).trim());
    // Files in ~/.edith/skills that did not load, with the reason.
    const skipped = ctx.skillWarnings ? `\n\nSkipped files:\n${ctx.skillWarnings}` : "";
    if (!ctx.userSkills.length) {
      return display("Skills", `No skills available.\n\nAdd .md or .txt files to ${DATA_DIR_LABEL}/skills/ to define domain skills and workflows.${skipped}`);
    }
    if (argument && arg !== "list") {
      const name = arg.replace(/^show\s+/, "");
      const matched = ctx.userSkills.find((s) => s.name.toLowerCase() === name || s.filename.toLowerCase() === name);
      if (matched) return ui.notice(`Skill: ${matched.name}`, matched.content);
      return display("Skills", `Skill not found: ${argument}. Available: ${ctx.userSkills.map(s => s.name).join(", ")}`);
    }
    const listing = ctx.userSkills.map((s) => `  ${s.name}${s.builtIn ? "  [built-in]" : s.learned ? `  [${s.learned.origin} v${s.learned.version}]` : "  [personal]"}\n    ${s.description || "Your custom workflow."}`).join("\n\n");
    return display("Workflows", `${listing}\n\n/skills show <name>             Read the workflow\n/skills run <name> <task>        Start a workflow\n\nPersonal skills: ${SKILLS_DIR}${skipped}`);
  }

  async function agentsCommandReportingErrors(argument) {
    try {
      return await ctx.agentsCommand(argument);
    } catch (err) {
      return display("AGENTS", err.message);
    }
  }

  function modelCommand(argument, { raw }) {
    if (!argument) return display("Model", `Active model: ${ctx.currentModel()}\n/model <id> switches; /models opens the picker.`);
    if (ctx.refuseWhenBusy(raw, true)) return;
    try { ctx.selectModel(argument); } catch (err) { display("Model", err.message); }
  }

  function modelsCommand(argument, { raw }) {
    if (ctx.refuseWhenBusy(raw, true)) return;
    return ctx.startRequest({ kind: "models", state: "Fetching models", run: (current) => ctx.listModels(argument, current) });
  }

  // /tools new <name>: a commented template in ~/.edith/tools, never over an existing file.
  async function newToolCommand(name) {
    try {
      const { path } = createCustomToolFile(name);
      await ctx.refreshExtensions();
      const loaded = ctx.userTools.find((tool) => tool.path === path);
      return display("Tools", `Created ${path}\nEdit its description, parameters and execute, then save; Wingman reloads it.` +
        (loaded?.error ? `\nIt did not load: ${loaded.error}` : `\nLoaded as ${loaded?.name ?? name}.`));
    } catch (err) { return display("Tools", err.message); }
  }

  function toolsCommand(argument, { raw }) {
    const arg = argument.toLowerCase();
    if (!argument || arg === "status") return display("Tools", ctx.toolsStatusText());
    if (arg === "new" || arg.startsWith("new ")) return newToolCommand(argument.slice(3).trim());
    if (!["native", "bridge", "text", "test"].includes(arg)) {
      return display("Tools", "Usage: /tools [bridge|native|test|status|new <name>]");
    }
    if (ctx.refuseWhenBusy(raw, true)) return;
    if (arg === "test") return ctx.startRequest({ kind: "tool_test", state: "Testing tools", run: (current) => ctx.testTools(current) });
    try {
      ctx.setToolMode(argument);
      return display("Tools", `Tool mode: ${ctx.toolMode}. Saved to ${CONFIG_PATH}.`);
    } catch (err) { return display("Tools", err.message); }
  }

  function startAuthorSkill(argument, { raw }) {
    const skillName = argument.trim().split(/\s+/)[0];
    if (!skillName) return display("Author skill", "Usage: /author-skill <name> [description]");
    // The names save_skill accepts: those of every learned skill.
    if (!LEARNED_NAME.test(skillName)) {
      return display("Author skill", "Skill name must be 2-64 lowercase letters, digits or dashes, starting with a letter or digit (for example weekly-report).");
    }
    if (readBuiltInSkills().some((skill) => skill.name.toLowerCase() === skillName.toLowerCase())) {
      return display("Author skill", "That name belongs to a built-in skill. Choose a different name.");
    }
    if (ctx.refuseWhenBusy(raw, true)) return;
    return ctx.startRequest({ kind: "author_skill", state: "Authoring skill", checkpointAfter: true,
      run: (current) => ctx.authorSkillCommand(argument, current) });
  }

  // /learn <source>: read a folder, document, page or described workflow and
  // save what it says as skills. Attached files count as the source too.
  function startLearn(argument, { raw, offered }) {
    const attached = ctx.stagedAttachments.length + offered.length > 0;
    const source = argument.trim() || (attached ? "the attached files" : "");
    if (!source) {
      return display("Learn", "Usage: /learn <what to learn from>\n" +
        "A folder of documents, a file, a web page, or a workflow you describe. For example:\n" +
        "  /learn the SOPs in C:\\Company\\SOPs\n" +
        "  /learn https://docs.example.com/returns-policy\n" +
        "  /learn how I just filed that expense report\n" +
        `Wingman reads the source and saves one skill per procedure in ${DATA_DIR_LABEL}/skills.`);
    }
    if (source.length > MAX_TASK_TEXT_CHARS) return display("Learn", "The /learn request exceeds the 50000-character limit; nothing was sent.");
    if (ctx.refuseWhenBusy(raw, true)) return;
    return ctx.startRequest({ kind: "learn", state: "Learning", taskTurn: true, checkpointAfter: true, userMessage: true,
      run: (current) => ctx.learnCommand(source, current, takeAttachments(offered)) });
  }

  // /exit ends this agent, unless its host decides whether Wingman closes
  // (requestExit, src/agent.js): the desktop may ask first, and a chat must
  // still work when the answer is to stay open.
  function exitCommand() {
    return ctx.dependencies.requestExit ? ctx.dependencies.requestExit() : ctx.quit();
  }

  // name -> handler(argument, { raw, offered, command, quiet }). beforeReady
  // handlers also run while Wingman is still starting.
  const HANDLERS = {
    "/help": () => (ui.openHelp ? ui.openHelp("commands") : ui.notice("Wingman help", HELP_TEXT)),
    "/new": newCommand,
    "/task": taskCommand,
    "/continue": continueCommand,
    "/update": updateCommand,
    "/btw": (argument) => ctx.btwCommand(argument),
    "/scope-drop": scopeDropCommand,
    "/save": (argument, { command }) => ctx.sessionCommand(command, argument),
    "/sessions": (argument, { command, quiet }) => ctx.sessionCommand(command, argument, { quiet }),
    "/resume": (argument, { command }) => ctx.sessionCommand(command, argument),
    "/settings": () => ctx.settingsCommand(),
    "/config": (argument) => ctx.configCommand(argument),
    "/model": modelCommand,
    "/models": modelsCommand,
    "/skills": skillsCommand,
    "/author-skill": startAuthorSkill,
    "/learn": startLearn,
    "/mode": modeCommand,
    "/foreground": foregroundCommand,
    "/subagents": subagentsCommand,
    "/agents": agentsCommandReportingErrors,
    "/tools": toolsCommand,
    "/activity": () => ui.toggleActivity(),
    "/attach": (argument) => ctx.attachCommand(argument),
    "/schedule": (argument) => ctx.scheduleCommand(argument),
    "/usage": () => ctx.usageCommand(),
    "/context": (argument) => ctx.contextCommand(argument),
    "/debug": (argument) => ctx.debugCommand(argument.toLowerCase()),
    "/thinking": thinkingCommand,
    "/status": () => ui.showStatus?.(),
    "/stop": Object.assign(() => ctx.cancel(false, "/stop"), { beforeReady: true }),
    "/docs": docsCommand,
    "/exit": Object.assign(exitCommand, { beforeReady: true }),
  };

  // Every catalog command (and alias) resolves to a handler, and every
  // handler is documented in the catalog.
  function buildCommandTable() {
    const table = new Map();
    for (const entry of COMMANDS) {
      const handler = HANDLERS[entry.name];
      if (!handler) throw new Error(`No handler for ${entry.name}.`);
      for (const name of [entry.name, ...(entry.aliases ?? [])]) table.set(name, handler);
    }
    const undocumented = Object.keys(HANDLERS).filter((name) => !COMMANDS.some((entry) => entry.name === name));
    if (undocumented.length) throw new Error(`Commands missing from the catalog: ${undocumented.join(", ")}`);
    return table;
  }
  const commandTable = buildCommandTable();

  function submitText(input, raw, offered) {
    if (ctx.refuseWhenBusy(raw, false)) return;
    if (input.length > MAX_TASK_TEXT_CHARS) {
      return display("Task", "Objective exceeds the 50000-character task metadata limit. Split the request into smaller explicitly linked steps; nothing was sent or executed.");
    }
    // An unfinished task (the host's own record of how it ended) continues.
    return startTurn(input, offered, { userMessage: true, linkedTaskId: ctx.continuableTaskId() });
  }

  // options.attachments: files already stored by storeAttachment*.
  async function submit(raw, options = {}) {
    const offered = Array.isArray(options.attachments) ? options.attachments : [];
    const input = raw.trim() || (offered.length ? "Please look at the attached files." : "");
    if (!input || ctx.closed) return;

    const { isCommand, command, argument } = parseInput(input);
    const handler = isCommand ? commandTable.get(command) : null;
    // The user acting replaces a paused task's automatic continuation
    // (/stop reports it itself). options.housekeeping: a host button that
    // does not act on the task (the desktop's Save, deleting a conversation
    // in History) leaves it waiting.
    // A side question (/btw) does not act on the task either.
    const leavesTask = isCommand && (command === "/stop" || command === "/btw");
    if (!leavesTask && options.housekeeping !== true && ctx.cancelPendingResume()) ui.activity("Automatic continuation cancelled.");
    // quiet: asked by a host button outside this conversation (see sessionCommand).
    const request = { raw, offered, command, quiet: options.housekeeping === true };
    if (handler?.beforeReady) return handler(argument, request);
    if (!ctx.ready) return;
    if (!isCommand) return submitText(input, raw, offered);
    if (!handler) return display("Error", `Unknown command: ${command}. Type /help.`);
    return handler(argument, request);
  }

  // Everything a message or command starts runs in the chat's working folder.
  return { submit: (raw, options) => ctx.inWorkspace(() => submit(raw, options)) };
}
