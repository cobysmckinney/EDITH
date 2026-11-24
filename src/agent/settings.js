// Agent configuration state: extensions (skills and custom tools), AGENTS.md
// guidance, the tool-round limit, and model/tool-mode/provider changes.
// Every model and tool-mode change goes through selectModel and setToolMode,
// so the saved provider list stays in step.
import { runtimeKind } from "../model-runtimes/common.js";
import { CONFIG_PATH, DEFAULT_MAX_TOOL_ROUNDS, HARD_MAX_TOOL_ROUNDS } from "../constants.js";
import { TOOL_DEFINITIONS } from "../tool-definitions.js";
import {
  readSavedConfig, saveConfig, readAgentsContext, readWorkspaceGuidance, saveGuidance,
  normalizeConfigValue, normalizeToolMode, guidanceSharingEnabled, ensureExtensionDirs,
} from "../config.js";
import { changeModel } from "../api.js";
import { readBuiltInSkills, readUserSkills, loadCustomTools } from "../extensions.js";
import { TOOL_REGISTRY } from "../tools.js";
import { updateActiveProvider } from "../providers.js";
import { leaseComputerTools } from "./computer-lease.js";
import { bindFeatureHandlers } from "../features/index.js";

export const OTHER_WORK_ACTIVE_MESSAGE = "Another chat is working. Wait for it or stop it before changing the model, provider or tool mode.";

export function normalizeMaxToolRounds(value) {
  if (value === undefined || value === null || value === "") {
    return DEFAULT_MAX_TOOL_ROUNDS;
  }

  const numeric = typeof value === "string" ? Number(value.trim()) : value;
  if (!Number.isInteger(numeric) || numeric < 1) {
    throw new Error(
      `MAX_TOOL_ROUNDS must be a whole number of at least 1 (got ${JSON.stringify(value)}).`
    );
  }

  return Math.min(numeric, HARD_MAX_TOOL_ROUNDS);
}

export function installSettings(ctx) {
  const { ui, dependencies, agentToolHandlers, checkCurrent } = ctx;

  async function refreshExtensions(current) {
    ensureExtensionDirs();
    const skills = [...readBuiltInSkills(), ...readUserSkills()];
    const tools = await (dependencies.loadCustomTools ?? loadCustomTools)();
    if (current) checkCurrent(current);
    if (ctx.closed) return;
    ctx.userSkills = skills;
    ctx.userTools = tools;
    // Scheduled runs without computer permission never see those tools.
    const excluded = new Set(dependencies.excludeTools ?? []);
    ctx.combinedToolDefinitions = [
      ...TOOL_DEFINITIONS,
      ...ctx.userTools.filter((t) => !t.error).map((t) => t.definition),
    ].filter((definition) => !excluded.has(definition.function.name));
    ctx.combinedToolRegistry = leaseComputerTools(ctx, { ...TOOL_REGISTRY, ...bindFeatureHandlers(ctx.featureStates, ctx.agentId, { ui, headless: () => dependencies?.headless === true || ui.headless === true }), ...agentToolHandlers, ...ctx.batchHandlers,
      load_tools: (args) => ctx.loadToolsHandler(args) });
    for (const tool of ctx.userTools) {
      if (!tool.error) {
        ctx.combinedToolRegistry[tool.name] = tool.execute;
      }
    }
  }

  function refreshGuidance() {
    const guidance = readAgentsContext();
    ctx.guidanceText = guidance.text;
    for (const warning of guidance.warnings) ui.activity(`Guidance warning: ${warning}`);
    ctx.guidanceEnabled = guidanceSharingEnabled();
    ui.setMeta({ guidanceEnabled: ctx.guidanceEnabled, toolMode: ctx.toolMode });
  }

  // Re-read each request so editing ~/.edith/config takes effect without a restart.
  function refreshLimits() {
    try {
      ctx.maxToolRounds = normalizeMaxToolRounds(readSavedConfig().MAX_TOOL_ROUNDS);
      return "";
    } catch (err) {
      ctx.maxToolRounds = DEFAULT_MAX_TOOL_ROUNDS;
      return err.message;
    }
  }

  // Model, endpoint, key and tool mode live in process.env and are read by
  // every request, so they change only while no other agent is working.
  function assertNoOtherWork() {
    if (dependencies.otherWorkActive?.()) throw new Error(OTHER_WORK_ACTIVE_MESSAGE);
  }

  function settingsChanged() {
    try { dependencies.onSettingsChanged?.(); } catch (err) { ui.activity(`Settings sync failed: ${err.message}`); }
  }

  // Re-reads the process-wide settings another agent may have changed.
  function syncSettings() {
    if (ctx.operation) return false;
    ctx.toolMode = normalizeToolMode(process.env.TOOL_MODE);
    ctx.guidanceEnabled = guidanceSharingEnabled();
    ui.setMeta({ guidanceEnabled: ctx.guidanceEnabled, toolMode: ctx.toolMode });
    return true;
  }

  function updateConfigValue(key, value) {
    assertNoOtherWork();
    if (key === 'TOOL_MODE' && process.env.MODEL_RUNTIME && process.env.MODEL_RUNTIME !== 'api' && normalizeToolMode(value) !== 'bridge') {
      throw new Error('Local sign-in providers use EDITH’s text bridge.');
    }
    const normalized =
      key === "TOOL_MODE"
        ? normalizeToolMode(value)
        : normalizeConfigValue(key, value);

    saveConfig({ [key]: normalized });
    process.env[key] = normalized;

    if (key === "TOOL_MODE") {
      ctx.toolMode = normalized;
    }

    ui.setMeta({ guidanceEnabled: ctx.guidanceEnabled, toolMode: ctx.toolMode });
    ui.activity(`${key} updated in ${CONFIG_PATH}`);
    settingsChanged();
    return normalized;
  }

  async function editAgents() {
    refreshGuidance();
    const original = readWorkspaceGuidance();
    const saved = await ui.editGuidance(original, (draft) => saveGuidance(draft, original));
    if (saved !== null) {
      refreshGuidance();
      ui.activity(`AGENTS.md saved (${saved.length} characters; ${ctx.guidanceEnabled ? "enabled" : "disabled"})`);
    }
  }

  // Model and tool-mode changes from /model, /models, /tools and Settings all
  // go through these two functions, so the saved provider list stays in step.
  function setToolMode(value) {
    updateConfigValue("TOOL_MODE", value);
    try { updateActiveProvider({ toolMode: ctx.toolMode }); } catch (err) { ui.activity(`Provider list not updated: ${err.message}`); }
    return ctx.toolMode;
  }

  function selectModel(id) {
    assertNoOtherWork();
    const model = changeModel(id);
    try { updateActiveProvider({ model }); } catch (err) { ui.activity(`Provider list not updated: ${err.message}`); }
    ui.setMeta({ guidanceEnabled: ctx.guidanceEnabled, toolMode: ctx.toolMode });
    ui.activity(`Model changed to ${model}`);
    if (ui.viewMode === "conversation") {
      ui.message("SYSTEM", `Active model: ${model}`);
    }
    settingsChanged();
  }

  // Switches endpoint, key, model and tool mode together (a saved provider).
  // The config file is updated too, since scheduled runs read it.
  function useProvider({ name, apiUrl, apiKey, model, toolMode: mode, kind = 'api' }) {
    if (ctx.operation) throw new Error("Finish or stop the current task first.");
    assertNoOtherWork();
    runtimeKind(kind);
    const values = {
      MODEL_RUNTIME: kind,
      ...(kind === 'api' ? { API_URL: normalizeConfigValue('API_URL', apiUrl), API_KEY: normalizeConfigValue('API_KEY', apiKey) } : { API_URL: '', API_KEY: '' }),
      MODEL: normalizeConfigValue('MODEL', model), TOOL_MODE: kind === 'api' ? normalizeToolMode(mode) : 'bridge',
    };
    saveConfig(values);
    Object.assign(process.env, values);
    ctx.toolMode = values.TOOL_MODE;
    ui.setMeta({ guidanceEnabled: ctx.guidanceEnabled, toolMode: ctx.toolMode });
    ui.activity(`Now using ${values.MODEL} via ${name} (${ctx.toolMode} tool mode)`);
    settingsChanged();
  }

  Object.assign(ctx, { refreshExtensions, refreshGuidance, refreshLimits, updateConfigValue, editAgents, setToolMode, selectModel, useProvider, syncSettings });
}
