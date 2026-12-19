// The longer slash-command handlers: sessions, schedule, usage, debug packs,
// AGENTS.md, Settings, /tools status and test, /models, /author-skill, /learn
// and /attach. The command table in commands.js routes to them.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseResume } from "../message-input.js";
import { sameFile, workspaceAgentsPath } from "../paths.js";
import { saveSession, listSessions, loadSession, deleteSession, makeSessionId, saveRecovery, assertRecoveryAvailable, unreadableSessions } from "../sessions.js";
import { unreadableSessionsText } from "../unreadable-sessions.js";
import { notifyConversationRestored, runFeatureAction } from "../features/index.js";
import {
  CONFIG_PATH, LEGACY_NOTES_PATH, DEFAULT_MAX_TOOL_ROUNDS, HARD_MAX_TOOL_ROUNDS,
  SHELL_TOOL_NAME, SHELL_DESCRIPTION, DEFAULT_SHELL_TIMEOUT_MS, MAX_SHELL_TIMEOUT_MS, LOG_DIR, DEBUG_DIR,
} from "../constants.js";
import { TOOL_DEFINITIONS } from "../tool-definitions.js";
import { probeToolCalls, probeRequestOptions, probeDefinitions } from "../tool-probe.js";
import { toolGroupOf, toolGroupStatusLines } from "../toolsets.js";
import { saveConfig, saveGuidance, readTunables } from "../config.js";
import { configCommandText } from "./config-command.js";
import { fitRequestHistory, SUMMARY_PREFIX } from "../context.js";
import { describeContextBudget } from "../context-window.js";
import { buildRequestMessages } from "../protocol.js";
import { collectDebugPack, saveDebugPack, listDebugPacks } from "../debug.js";
import { formatUsage, usageReport, USAGE_PERIODS } from "../usage.js";
import { SHELL_HEAD_CHARS, SHELL_TAIL_CHARS } from "../shell.js";
import { readJobs, findJob, setJobEnabled, queueJobRun, isBotJob, describeJob, scheduleFileNotice } from "../schedule.js";
import { updateBot } from "../bots.js";
import { ownerOf } from "../bot-tasks.js";
import { botKnowledge } from "../bot-knowledge.js";
import { schedulerStatus, removeScheduledJob } from "../scheduler.js";
import { machinePolicy, SCHEDULE_BLOCKED } from "../machine-policy.js";
import { storeAttachmentFromPath, MAX_ATTACHMENTS } from "../attachments.js";
import { historyEntries, interruptedOperations, resumeSummary } from "./history-view.js";
import { DATA_DIR_LABEL } from "../data-dir.js";

export function installCommandHandlers(ctx) {
  const { ui, dependencies, callApi, getModels, recoveryOwner, usage, display, checkCurrent } = ctx;

  // quiet: a host button outside this conversation asked (deleting from the
  // desktop's History page), so success is noted in Activity, not here.
  async function sessionCommand(command, argument, { quiet = false } = {}) {
    if (ctx.operation) return display("Sessions", "A request is active. Use /stop and wait for completion before saving, resuming or managing sessions.");
    try {
      if (command === "/save") {
        if (argument) throw new Error("Usage: /save");
        // A save the user asks for pins the conversation (Pin; "kept" in stored data): History's
        // budget never removes it, and its later records are kept too.
        ctx.conversationKept = true;
        const saved = saveSession({ ...ctx.sessionState(), kept: true });
        // With recovery off, this save is the session a host reopens or
        // deletes the conversation by (reopenSessionId).
        ctx.noteConversationSaved(saved.id);
        ui.activity(`Conversation saved to ${saved.file}`);
        return display("Sessions", `Conversation saved as ${saved.id}.`);
      }
      if (command === "/sessions") {
        const parts = argument.split(/\s+/);
        if (parts[0] === "delete" && parts.length >= 2) {
          const ids = parts.slice(1);
          // Check every record first so a conversation is never half deleted.
          for (const id of ids) assertRecoveryAvailable(loadSession(id), recoveryOwner);
          for (const id of ids) deleteSession(id, recoveryOwner);
          const deleted = `Deleted ${ids.join(", ")}. Future turns may create new recovery checkpoints.`;
          return quiet ? ui.activity(deleted) : display("Sessions", deleted);
        }
        if (argument) throw new Error("Usage: /sessions [delete <id> [<id> ...]]");
        const entries = listSessions();
        const listing = entries.length ? entries.map((entry) =>
          `${entry.id}${entry.kept ? " [pinned]" : ""}${entry.recovery ? " [recovery]" : ""}\n  ${entry.title} | ${entry.model} | ${entry.toolMode}\n  ${entry.workspace} | ${entry.messageCount} messages`).join("\n\n") + "\n\n/resume <id> | /sessions delete <id>" : "No saved sessions. Use /save after a turn.";
        // Conversations the store layer set aside (#778): the line History shows.
        const unreadable = unreadableSessionsText(unreadableSessions());
        return display("Sessions", unreadable ? `${unreadable}.\n\n${listing}` : listing);
      }
      const { sessionId, here } = parseResume(argument);
      const saved = loadSession(sessionId);
      const mismatch = !saved.workspace || !sameFile(saved.workspace, process.cwd());
      if (mismatch && !here) {
        throw new Error(`Saved workspace: ${saved.workspace || "unknown"}\nCurrent workspace: ${process.cwd()}\nNothing changed. To explicitly continue in this workspace: /resume ${saved.id} --here`);
      }
      assertRecoveryAvailable(saved, recoveryOwner);
      const restored = saved.summary
        ? [{ role: "user", content: `${SUMMARY_PREFIX}\n${saved.summary}` }, ...saved.messages] : saved.messages;
      const nextRecoveryId = `recovery-${makeSessionId()}`;
      const checkpointed = readTunables().tunables.recoveryEnabled;
      if (checkpointed) {
        (dependencies.saveRecovery ?? saveRecovery)(ctx.savedSessionState(saved, restored), nextRecoveryId, recoveryOwner);
      }
      ctx.releaseCheckpoint();
      ctx.cancelSideQuestion();
      ctx.generation++;
      ctx.conversation = restored;
      ctx.restoreTaskState(saved);
      // The conversation continues in the folder it worked in (the default
      // workspace when it had none).
      const directoryWarning = ctx.restoreDirectory(saved.directory);
      ctx.skillAuthoringName = "";
      ctx.skillLearning = null;
      ctx.conversationId = saved.conversationId;
      ctx.recoveryId = nextRecoveryId;
      ctx.requestNumber = 0;
      // The totals belong to the conversation that was just replaced.
      usage.reset();
      ctx.publishUsage();
      const previousToolMode = ctx.toolMode;
      ctx.toolMode = saved.toolMode;
      // The conversation is, so far, what that session holds. A scheduled
      // run's session does not count: those are pruned per job.
      ctx.noteConversationSaved(saved.scheduled ? null : saved.id, { checkpointed });
      ctx.resumeNotice = "History was resumed, not executed. Saved host requests/results are historical; never replay them automatically. Unconfirmed/interrupted operations may already have had side effects. Inspect current state before retrying." +
        (mismatch ? ` Saved workspace was ${saved.workspace || "unknown"}; user explicitly chose current workspace ${process.cwd()}. Old paths/results may not apply.` : "");
      ui.reset();
      ui.enterConversation();
      ctx.publishMeta();
      // ui.reset() cleared the plan and the unfinished task that restoreTaskState published.
      ui.setPlan?.(ctx.plan);
      ctx.publishContinuation();
      // The reader sees the conversation and one short line; the caution
      // about saved requests (ctx.resumeNotice) is for the model.
      for (const entry of historyEntries(ctx.conversation, { bridge: ctx.toolMode === "bridge" })) ui.message(entry.role, entry.text);
      ui.message("SESSION", resumeSummary({ savedModel: saved.model, currentModel: ctx.currentModel(), savedWorkspace: saved.workspace,
        foreignWorkspace: mismatch, toolMode: ctx.toolMode, previousToolMode, interrupted: interruptedOperations(ctx.conversation) }));
      ui.activity(`Resumed ${saved.id}: tool mode ${ctx.toolMode} (in memory only); endpoint and key unchanged.`);
      if (directoryWarning) ui.message("SYSTEM", directoryWarning);
      // What features show beside the conversation (its artifacts) comes back.
      notifyConversationRestored(ctx.featureStates);
      ui.setState("Ready");
      ui.focusInput();
    } catch (err) { return display("Sessions", err.message); }
  }

  function schedulerRunnerText(status) {
    if (machinePolicy().disableScheduledRuns) return SCHEDULE_BLOCKED;
    if (status.blocked) return `Scheduling is blocked: ${status.reason ?? `the scheduler lock at ${DATA_DIR_LABEL}/scheduler.lock could not be checked.`}`;
    return status.running ? `Scheduler running (pid ${status.pid}${status.self ? ", this window" : ""}).`
      : "No scheduler is running; tasks run while Orion is open or `npm start scheduler` runs.";
  }

  // A damaged schedule.json that was set aside (#778): one line before the list.
  function scheduleFileText() {
    let notice = null;
    try { notice = scheduleFileNotice(); } catch { /* nothing to say */ }
    return notice ? "The scheduled tasks file could not be read, so Orion carried on from its last good copy. " +
      `The damaged file is kept as ${notice.kept} in ${DATA_DIR_LABEL}.\n\n` : "";
  }

  function scheduleListText(owner) {
    const runner = schedulerRunnerText(schedulerStatus());
    let jobs;
    try { jobs = readJobs().filter(job => owner === undefined || (ownerOf(job) === owner && (!isBotJob(job) || job.schedule))); }
    catch (err) { return `Scheduled tasks could not be read: ${err.message}\n\n${runner}`; }
    const listing = jobs.length ? jobs.map(describeJob).join("\n\n")
      : "No scheduled tasks. Ask Orion to schedule one, e.g. \"every weekday at 8, summarize my unread email\".";
    return `${scheduleFileText()}${listing}\n\n${runner}\n/schedule pause|resume|run|remove <id>`;
  }

  // Older profiles can have timing on their own instructions. Removing
  // that timing must never cascade to the profile, notebook or other tasks.
  function removeScheduled(job) {
    if (isBotJob(job)) {
      if (!job.schedule) return `${job.name} already runs on demand. Manage the bot from its profile.`;
      return `Removed the schedule for ${updateBot(job.id, { schedule: null }).name}. The bot can still run on demand.`;
    }
    const removed = removeScheduledJob(job.id, (_, target) => {
      if (isBotJob(target)) throw new Error("This task became a bot. Review its schedule again.");
    });
    return `Removed ${removed.name}.`;
  }

  // In the desktop the selected bot owns this list, including Orion
  // (null). The standalone terminal can manage tasks across all bots.
  function scheduleCommand(argument) {
    const [action = "list", id] = argument.split(/\s+/).filter(Boolean);
    try {
      if (!argument.trim() && ui.openSchedule) return ui.openSchedule();
      const owner = runFeatureAction(ctx.featureStates, "currentBotId") ?? (ui.openSchedule ? null : undefined);
      if (action === "list") return display("Schedule", scheduleListText(owner));
      if (!id) throw new Error("Usage: /schedule [list | pause <id> | resume <id> | run <id> | remove <id>]");
      const job = findJob(id);
      if (!job || (owner !== undefined && ownerOf(job) !== owner)) throw new Error("No such task here. Use /schedule list to see task ids.");
      if (action === "remove") return display("Schedule", removeScheduled(job));
      if (action === "pause") return display("Schedule", `Paused ${setJobEnabled(id, false).name}.`);
      if (action === "resume") return display("Schedule", `Resumed ${setJobEnabled(id, true).name}.`);
      if (action === "run") {
        const queued = queueJobRun(id);
        const status = schedulerStatus();
        const when = status.blocked ? ` once scheduling is unblocked (${status.reason ?? "scheduler lock could not be checked"})`
          : status.running ? "" : " once a scheduler is running";
        return display("Schedule", `${queued.name} is queued and starts within a minute${when}.${queued.pause_after_run ? " It is paused, so it runs this once and stays paused." : ""}`);
      }
      throw new Error("Usage: /schedule [list | pause <id> | resume <id> | run <id> | remove <id>]");
    } catch (err) { return display("Schedule", err.message); }
  }

  function usageCommand() {
    const line = (label, total) => `${label.padEnd(14)}${total.requests ? `${formatUsage(total)} · ${total.requests} requests` : "no usage recorded"}`;
    const prices = readTunables().tunables.prices;
    const notes = [];
    if (usage.session.requests === 0 && usage.turn.requests === 0) notes.push(`No token counts yet. If replies have finished, the endpoint may not report usage; set STREAM_USAGE=1 in ${DATA_DIR_LABEL}/config if it supports stream_options.`);
    notes.push(Number.isFinite(prices.input) && Number.isFinite(prices.output)
      ? "Costs are estimates from the PRICE_* settings."
      : `Set PRICE_INPUT_PER_MTOK and PRICE_OUTPUT_PER_MTOK (USD per million tokens) in ${DATA_DIR_LABEL}/config for cost estimates.`);
    if (usage.charsPerToken) notes.push(`Measured ${usage.charsPerToken.toFixed(2)} characters per token.`);
    notes.push(describeContextBudget(ctx.applyContextBudget(readTunables().tunables), ctx.currentModel()));
    return display("Usage", [
      line("Last request", usage.turn), line("Conversation", usage.session),
      ...Object.entries(USAGE_PERIODS).map(([id, period]) => line(period.label, usageReport(id).totals)),
      "", ...notes,
    ].join("\n"));
  }

  // /config (src/agent/config-command.js). A saved change reaches this chat
  // and the others the way a Settings change does.
  function configCommand(argument) {
    const text = configCommandText(argument, { busy: Boolean(ctx.operation), onSaved: (entry) => {
      if (entry.key === "AGENTS_ENABLED") ctx.refreshGuidance();
      ctx.settingsChanged();
    } });
    return display("Config", text);
  }

  async function debugCommand(argument) {
    if (argument === "save") {
      const path = saveDebugPack(await collectDebugPack());
      return display("Debug", `Debug pack saved:\n${path}`);
    }
    if (argument) return display("Debug", "Usage: /debug [save]");
    const packs = listDebugPacks().slice(0, 10);
    const listing = packs.length
      ? packs.map((pack) => `${pack.modified}  ${pack.trigger}${pack.kind ? ` (${pack.kind})` : ""}\n  ${pack.path}`).join("\n")
      : "No debug packs yet. Orion saves one automatically whenever something goes wrong.";
    return display("Debug", `${listing}\n\nDebug packs: ${DEBUG_DIR}\nEvent log: ${LOG_DIR}\n/debug save takes a snapshot now.`);
  }

  async function agentsCommand(argument) {
    const command = (argument || "status").toLowerCase();
    if (!["status", "edit", "on", "off", "path"].includes(command)) {
      return display("AGENTS", "Usage: /agents [status|edit|on|off|path]");
    }
    if (command === "edit") return ctx.editAgents();
    if (command === "on" || command === "off") {
      saveConfig({ AGENTS_ENABLED: command === "on" ? "1" : "0" });
      ctx.refreshGuidance();
      return display("AGENTS", `AGENTS.md sharing ${command.toUpperCase()}. This applies to subsequent requests.`);
    }
    // The file of the folder this chat works in, which is the one it reads.
    const agentsPath = workspaceAgentsPath();
    if (command === "path") return display("AGENTS", agentsPath);
    ctx.refreshGuidance();
    return display(
      "AGENTS",
      `Path: ${agentsPath}\n` +
      `Exists: ${existsSync(agentsPath) ? "yes" : "no"}\n` +
      `Included with requests: ${ctx.guidanceEnabled ? "yes" : "no"}\n` +
      `Characters: ${ctx.guidanceText.length}`,
    );
  }

  async function settingsCommand() {
    if (ctx.operation) {
      return display("Settings", "A request is active. Stop it or wait for completion before changing connection settings.");
    }

    while (!ctx.closed) {
      ctx.refreshGuidance();
      const agentsPath = workspaceAgentsPath();
      const legacyImportAvailable = existsSync(LEGACY_NOTES_PATH) && !existsSync(agentsPath);
      const items = [
        { key: "api_url", label: `API endpoint    ${process.env.API_URL}` },
        { key: "api_key", label: "API key         configured (hidden)" },
        { key: "model", label: `Model           ${process.env.MODEL}` },
        { key: "model_pick", label: "Select Model    (Browse available models)" },
        { key: "tool_mode", label: `Tool mode       ${ctx.toolMode}` },
        { key: "agents_edit", label: `Edit AGENTS.md   ${existsSync(agentsPath) ? "existing file" : "create file"}` },
        { key: "agents_toggle", label: `Use AGENTS.md    ${ctx.guidanceEnabled ? "ON" : "OFF"}` },
        { key: "agents_path", label: `AGENTS.md path  ${agentsPath}` },
      ];
      if (legacyImportAvailable) {
        items.push({ key: "legacy_import", label: `Import legacy ${DATA_DIR_LABEL}/notes.md into AGENTS.md` });
      }
      items.push({ key: "close", label: "Close settings" });

      const choice = await ui.pickSetting(items);
      if (!choice || choice === "close") return;

      try {
        if (choice === "api_url") {
          const value = (await ui.ask("API base URL (without /chat/completions)", false, {
            title: "Settings: API endpoint",
            initial: process.env.API_URL,
          })).trim();
          // The current key was entered for the current address and is not
          // sent to another one: a new address is saved together with its key.
          const needsKey = ctx.endpointNeedsKey(value);
          const key = needsKey
            ? (await ui.ask("API key for the new address (the current key is not sent there; leave empty to keep the current address)", true, {
              title: "Settings: API key",
            })).trim()
            : "";
          if (needsKey && !key) ui.activity("API endpoint unchanged");
          else ctx.updateEndpoint(value, key);
        } else if (choice === "api_key") {
          // No initial value: the current key may come from the environment,
          // and an empty answer means "keep it", never "save it to disk".
          const value = (await ui.ask("API key (leave empty to keep the current key)", true, {
            title: "Settings: API key",
          })).trim();
          if (value) ctx.updateConfigValue("API_KEY", value);
          else ui.activity("API key unchanged");
        } else if (choice === "model") {
          const value = await ui.ask("Model ID", false, {
            title: "Settings: model",
            initial: process.env.MODEL,
          });
          ctx.selectModel(value.trim());
        } else if (choice === "model_pick") {
          ui.setState("Fetching models", true);
          try {
            const models = await getModels(null);
            const selected = await ui.pickModel(models, models.length);
            if (selected) {
              ctx.selectModel(selected);
            }
          } catch (err) {
            await ui.notice("Models error", err.message);
          } finally {
            ui.setState("Ready");
          }
        } else if (choice === "tool_mode") {
          ctx.setToolMode(ctx.toolMode === "native" ? "bridge" : "native");
        } else if (choice === "agents_edit") {
          await ctx.editAgents();
        } else if (choice === "agents_toggle") {
          saveConfig({ AGENTS_ENABLED: ctx.guidanceEnabled ? "0" : "1" });
          ctx.refreshGuidance();
        } else if (choice === "agents_path") {
          await ui.notice("AGENTS.md", `Current workspace guidance file:\n\n${agentsPath}\n\nOrion reads this file before every request when AGENTS is enabled.`);
        } else if (choice === "legacy_import") {
          const legacy = readFileSync(LEGACY_NOTES_PATH, "utf8");
          if (existsSync(agentsPath)) {
            throw new Error("AGENTS.md was created before the import completed. Nothing was overwritten.");
          }
          saveGuidance(legacy, "", agentsPath);
          ctx.refreshGuidance();
          await ui.notice("Legacy notes imported", `Copied ${LEGACY_NOTES_PATH}\ninto\n${agentsPath}\n\nThe legacy file was left unchanged.`);
        }
      } catch (err) {
        if (err?.message !== "Cancelled.") {
          await ui.notice("Settings error", err.message);
        }
      }
    }
  }

  function toolsStatusText() {
    const builtInNames = TOOL_DEFINITIONS.filter((tool) => !toolGroupOf(tool.function.name)).map((tool) => tool.function.name).join(", ");
    const groups = toolGroupStatusLines(ctx.activeToolGroups).map((line) => `  ${line}`).join("\n");
    const customActive = ctx.userTools.filter((t) => !t.error).map((t) => t.name);
    const customErrors = ctx.userTools.filter((t) => t.error).map((t) => `${t.filename} (${t.error})`);
    return (
      `Mode: ${ctx.toolMode}\n` +
      `Model profile: ${ctx.requestProfile(ctx.toolMode, {}).label} (chosen per provider in the desktop app's Settings, AI model)\n` +
      `Built-in tools: ${builtInNames}\n` +
      (groups ? `Tool groups (sent once loaded with load_tools or by calling one of their tools; reset by /new):\n${groups}\n` : "") +
      `Shell (${SHELL_TOOL_NAME}): ${SHELL_DESCRIPTION}. ` +
      `Timeout ${DEFAULT_SHELL_TIMEOUT_MS / 1000}s default, ${MAX_SHELL_TIMEOUT_MS / 1000}s max; ` +
      `long output keeps the first ${SHELL_HEAD_CHARS.toLocaleString("en-US")} and last ` +
      `${SHELL_TAIL_CHARS.toLocaleString("en-US")} characters of each stream.\n` +
      `Custom tools (${DATA_DIR_LABEL}/tools): ${customActive.length ? customActive.join(", ") : "none installed"}\n` +
      `Tool rounds per request: ${ctx.maxToolRounds} (MAX_TOOL_ROUNDS in ${CONFIG_PATH}; default ${DEFAULT_MAX_TOOL_ROUNDS}, cap ${HARD_MAX_TOOL_ROUNDS})\n` +
      (customErrors.length ? `Tool load errors: ${customErrors.join("; ")}\n` : "") +
      `Skills (built in, plus ${DATA_DIR_LABEL}/skills): ${ctx.userSkills.length ? ctx.userSkills.map((s) => s.name).join(", ") : "none installed"}\n\n` +
      "Orion's instructions, the runtime environment, skills and AGENTS.md go in a system message " +
      "(a developer message for OpenAI's reasoning models; user text for a provider that refuses both), " +
      "and in the final message of a text-bridge request to an API address.\n\n" +
      "Bridge mode: the model emits machine-readable " +
      "orion: tool_name({JSON}) requests, and Orion executes them locally.\n\n" +
      "Native mode: Orion sends OpenAI-style tools/tool_choice and expects tool_calls.\n\n" +
      "/tools bridge | /tools native | /tools test | /skills"
    );
  }

  async function listModels(filter, current) {
    // A chat with its own provider lists that provider's models, not the
    // process-wide endpoint's.
    const provider = ctx.selectedProvider();
    // An Envision provider's models are its catalog: the query lists none.
    const models = provider?.dialect === "envision" ? [...provider.catalog] : provider
      ? await getModels(current.controller.signal, provider.apiUrl, provider.apiKey, undefined, provider.kind ?? "api", provider.dialect)
      : await getModels(current.controller.signal);
    checkCurrent(current);
    const matching = models.filter((id) => id.toLowerCase().includes(filter.toLowerCase()));
    if (!matching.length) {
      return display("Models", models.length ? `No models matched "${filter}".` : "The endpoint returned an empty model list.");
    }
    ui.setState("Select model", true);
    // Through the prompt queue: the request's deadline is held while the
    // picker is open, so a slow choice is not aborted and thrown away.
    const selected = await ctx.promptSerially(() => ui.pickModel(matching, models.length), { signal: current.controller.signal });
    checkCurrent(current);
    if (selected !== null) {
      ctx.selectModel(selected, { within: current });
    }
  }

  async function testTools(current) {
    const mode = ctx.toolMode;
    const tunables = ctx.readRequestTunables();
    const options = ctx.apiOptions(current, tunables);
    const definitions = probeDefinitions();
    // Laid out as this chat's requests are, without cache markers.
    const profile = ctx.requestProfile(mode, { ...tunables, promptCaching: false });
    // The probe's history, fitted to the budget, in Orion's request format.
    const probeMessages = (history, tools) => {
      const build = (items) => buildRequestMessages({ history: items, profile, guidance: "", guidanceEnabled: false, skills: [], toolDefinitions: definitions,
        categories: { "Tool approval": tunables.confirmTools ? "required" : "autonomous (no host confirmation)" } });
      const compaction = fitRequestHistory(history, build, tools, tunables.maxContextChars, tunables.keepRecentMessages);
      if (compaction) history.splice(0, history.length, ...compaction.history);
      return build(history);
    };
    const send = async (history, step) => {
      const stepOptions = { ...options, ...probeRequestOptions(mode, step) };
      const reply = await callApi(probeMessages(history, stepOptions.tools), () => {}, current.controller.signal, stepOptions);
      checkCurrent(current);
      return reply;
    };
    const execute = async (call) => {
      const result = await ctx.dispatchTool(call, ctx.createRootTurn(current, { tunables: { ...tunables, confirmTools: false } }));
      checkCurrent(current);
      if (!result.error) ui.activity("Tool check: list_files ran. Checking tool-result round trip.");
      return result;
    };
    const probe = await probeToolCalls({ mode, send, execute });
    if (!probe.ok && probe.step === "call") {
      const { reply } = probe;
      return display("Tool check", "The endpoint did not return the requested list_files('.') call. Nothing executed.\n\n" + (reply.text ? `Reply:\n${reply.text.slice(0, 1200)}\n\n` : "") + "This cannot distinguish a gateway that dropped the tool definition from a model that declined it.");
    }
    if (!probe.ok && probe.step === "execute") {
      throw new Error(`Tool invocation received, but the local listing failed: ${probe.error}`);
    }
    if (!probe.ok) {
      throw new Error("The listing worked, but the tool-result round trip did not return final text.");
    }
    return display("Tool check", `Passed (${mode}). The endpoint requested list_files, Orion listed ${probe.result.files.length} entries, and the endpoint accepted the result.\n\nReply:\n${probe.answer.text.slice(0, 1200)}`);
  }

  async function authorSkillCommand(argument, current, files) {
    // Presence and the name pattern are validated synchronously by the /author-skill handler (commands.js)
    // before this ever runs.
    const trimmed = argument.trim();
    const spaceIndex = trimmed.search(/\s/);
    const name = spaceIndex === -1 ? trimmed : trimmed.slice(0, spaceIndex);
    ctx.skillAuthoringName = name;
    const description = spaceIndex === -1 ? "" : trimmed.slice(spaceIndex + 1).trim();

    if (ui.viewMode === "splash") ui.enterConversation();
    const skillPath = join(botKnowledge().skills, `${name}.md`);

    const seedMessage =
      `I want to teach Orion a new reusable skill named "${name}", to be saved at ${skillPath}.` +
      (description ? ` Here is my first description of the task:\n\n${description}\n\n` : "\n\n") +
      "Interview me conversationally before writing anything: ask focused follow-up questions, " +
      "a couple at a time, about the exact goal, the concrete steps, which applications or " +
      "websites are involved, decision points and edge cases, what must be confirmed with me " +
      "before acting (anything irreversible), and what should vary between runs (parameters) " +
      "versus stay fixed. If the task involves a website, you may open it with the browser tool " +
      "(where it is available) to look around read-only and ground your questions in what you " +
      "actually see rather than only in my description - do not take any state-changing action " +
      "without asking first. Do not write " +
      "the skill file until you are confident you understand the whole task and I've confirmed it. " +
      "When ready, write a generalized, step-by-step skill (not a one-time transcript) in the same " +
      "structure as Orion's built-in workflows: a title, a first paragraph saying what it does " +
      "(Orion shows it in the skill index), then When to use (with Don't use for), Before starting " +
      "(inputs and what I authorize), a numbered Procedure where each step ends with how to tell " +
      "it is done, Pitfalls, Report, and Verification. Name Orion's real tools, keep it under " +
      `about 5,000 characters, and save it with save_skill for the name ${name}, then show ` +
      "me the result and ask if it looks right.";

    await ctx.runTurn(seedMessage, current, files);
  }

  // What the running /learn task learns from, or "". The authority to save
  // skills belongs to that task: /continue (and an automatic continuation)
  // keeps it, any other message starts a new task and ends it.
  function learningSource() {
    const learning = ctx.skillLearning;
    return learning && learning.taskId === ctx.activeTaskEvidence?.taskId ? learning.source : "";
  }

  // /learn <source>: an ordinary turn whose message is what the user typed.
  // The standards for reading the source and writing its skills travel in
  // ORION TURN CONTEXT while the task runs (src/learning/from-source.js).
  async function learnCommand(source, current, files) {
    ctx.skillAuthoringName = "";
    ctx.skillLearning = null;
    const previousTaskId = ctx.activeTaskEvidence?.taskId;
    const turn = ctx.runTurn(`/learn ${source}`, current, files);
    // runTurn starts the new task before its first await. Only that task
    // learns: if none started, nothing is authorized.
    const taskId = ctx.activeTaskEvidence?.taskId;
    if (taskId && taskId !== previousTaskId) ctx.skillLearning = { source, taskId };
    await turn;
  }

  function attachCommand(argument) {
    if (!argument) {
      return display("Attach", ctx.stagedAttachments.length
        ? `Attached to your next message:\n${ctx.stagedAttachments.map((attachment) => `- ${attachment.name} (${attachment.kind})`).join("\n")}\n/attach clear removes them.`
        : "Usage: /attach <path>  Attach a file to your next message. /attach clear removes staged files.");
    }
    if (argument === "clear") {
      ctx.stagedAttachments = [];
      return display("Attach", "Staged attachments removed.");
    }
    if (ctx.stagedAttachments.length >= MAX_ATTACHMENTS) return display("Attach", `At most ${MAX_ATTACHMENTS} attachments per message.`);
    try {
      const attachment = storeAttachmentFromPath(argument.replace(/^(["'])(.*)\1$/, "$2"));
      ctx.stagedAttachments.push(attachment);
      return display("Attach", `${attachment.name} will be attached to your next message.`);
    } catch (err) { return display("Attach", err.message); }
  }

  return { sessionCommand, scheduleCommand, usageCommand, configCommand, debugCommand, agentsCommand, settingsCommand, toolsStatusText, listModels, testTools, authorSkillCommand, learningSource, learnCommand, attachCommand };
}
