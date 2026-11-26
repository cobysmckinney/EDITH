// Agent lifecycle: start (setup or load config, extensions, guidance), stop
// a request, start a new conversation, and quit.
import { runtimeKind } from "../model-runtimes/common.js";
import { makeSessionId, pruneRecoverySessions } from "../sessions.js";
import { CONFIG_PATH, SKILLS_DIR, TOOLS_DIR } from "../constants.js";
import { workspaceAgentsPath } from "../paths.js";
import { loadConfig, readSavedConfig, normalizeToolMode, readTunables } from "../config.js";
import { interactiveSetup } from "./setup.js";
import { disposeFeatureStates, resetFeatureStates, settleFeatureStates } from "../features/index.js";

export function installLifecycle(ctx) {
  const { ui, runtimeSessions, usage, publishUsage, computerSession } = ctx;
  let quitPromise;

  function quit() {
    if (quitPromise) return quitPromise;
    ctx.cancelPendingResume?.();
    ctx.cancelSideQuestion?.();
    ctx.stopForegroundUpdates?.();
    ctx.releaseCheckpoint();
    ctx.closed = true;
    ctx.operation?.controller.abort(new DOMException("EDITH is closing.", "AbortError"));
    runtimeSessions.close();
    ctx.unregisterComputerUser?.();
    quitPromise = Promise.allSettled([computerSession.shutdown(), disposeFeatureStates(ctx.featureStates)]).then(() => undefined);
    ui.close();
    return quitPromise;
  }

  // Waits, at most timeoutMs, for the work features started after a request
  // (the learning review) to end; resolves whether it ended in time. For
  // unattended runs: quit() cancels that work, so a run that is about to quit
  // gives it this long first. A chat that closes never waits.
  async function settleBackground(timeoutMs) {
    let timer;
    const expired = new Promise((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); });
    try { return await Promise.race([settleFeatureStates(ctx.featureStates).then(() => true), expired]); }
    finally { clearTimeout(timer); }
  }

  async function newConversation() {
    ctx.cancelPendingResume?.();
    ctx.cancelSideQuestion?.();
    ctx.skillAuthoringName = "";
    ctx.skillLearning = null;
    ctx.releaseCheckpoint();
    ctx.recoveryId = `recovery-${makeSessionId()}`;
    ctx.conversationId = makeSessionId();
    ctx.resumeNotice = "";
    ctx.generation++;
    const old = ctx.operation;
    ctx.operation = null;
    ctx.conversation = [];
    ctx.restoreTaskState();
    usage.reset();
    publishUsage();
    ctx.requestNumber = 0;
    old?.controller.abort(new DOMException("Conversation reset via /new.", "AbortError"));
    ui.reset();
    ctx.publishMeta();
    ui.setState("Ready");
    ui.focusInput();
    // A new conversation starts from a clean shell session too.
    await Promise.all([computerSession.reset(), resetFeatureStates(ctx.featureStates)]);
  }

  function cancel(quitWhenIdle = false, source = "/stop") {
    if (ctx.operation) {
      if (ctx.operation.controller.signal.aborted) return;
      ctx.operation.cancelSource = source;
      if (ctx.operation.pendingUpdate && ctx.latestTaskUpdate?.status === 'received') {
        const unread = ctx.operation.pendingUpdate.text;
        ctx.latestTaskUpdate = { ...ctx.latestTaskUpdate, status: 'cancelled' };
        ctx.operation.pendingUpdate = null;
        ctx.checkpoint(ctx.operation.tunables ?? readTunables().tunables);
        // The task stopped before reading it: the UI hands the text back.
        ctx.followUp('cancelled', unread);
      }
      ctx.operation.controller.abort(new DOMException(`Cancelled via ${source}.`, "AbortError"));
      ui.cancelModal();
      ui.setState("Stopping", true);
      ui.activity(`Request ${ctx.operation.id}: stop requested via ${source}`);
    } else if (ctx.cancelPendingResume?.()) {
      // Idle, with a paused task waiting: /stop cancels its continuation.
      ui.message("SYSTEM", "The paused task will not continue automatically. Send a message when you want to go on.");
    } else if (quitWhenIdle) {
      quit();
    }
  }

  // Runs first-time setup when the connection is not fully configured.
  async function loadOrSetupConfig() {
    const saved = readSavedConfig();
    const configured = (key) => process.env[key]?.trim() || saved[key];
    const kind = runtimeKind(configured('MODEL_RUNTIME') || 'api');
    if (!configured('MODEL') || (kind === 'api' && (!configured('API_KEY') || !configured('API_URL')))) {
      await interactiveSetup(ui);
    } else {
      await loadConfig(ui);
    }
  }

  function reportStartup(limitProblem) {
    ui.activity(`Workspace\n${process.cwd()}`, "detail");
    ui.activity(`Configuration\n${CONFIG_PATH}`, "detail");
    try { pruneRecoverySessions(); } catch (err) { ui.activity(`Recovery cleanup failed: ${err.message}`, "warning"); }
    ui.activity(`Sessions: /save, /sessions, /resume. Automatic recovery ${readTunables().tunables.recoveryEnabled ? "enabled" : "disabled"} (RECOVERY_ENABLED).`, "detail");
    ui.activity(`Skills\n${SKILLS_DIR} (${ctx.userSkills.length} active)`, "detail");
    ui.activity(`Tools\n${TOOLS_DIR} (${ctx.userTools.filter(t => !t.error).length} active)`, "detail");
    ui.activity(`AGENTS.md\n${workspaceAgentsPath()}`, "detail");
    ui.activity(`Tool rounds\n${ctx.maxToolRounds} max per request`, "detail");
    if (limitProblem) ui.activity(`MAX_TOOL_ROUNDS ignored: ${limitProblem}`, "warning");
  }

  async function start() {
    await loadOrSetupConfig();
    if (ctx.closed) return;
    ctx.toolMode = normalizeToolMode(process.env.TOOL_MODE);
    const limitProblem = ctx.refreshLimits();
    await ctx.refreshExtensions();
    if (ctx.closed) return;
    ctx.refreshGuidance();
    ctx.ready = true;

    ctx.publishMeta({ skillCount: ctx.userSkills.length });
    reportStartup(limitProblem);
    ui.setState("Ready");
    ui.showSplash();
    ui.focusInput();
  }

  Object.assign(ctx, { quit, settleBackground, newConversation, cancel, start: () => ctx.inWorkspace(start) });
}
