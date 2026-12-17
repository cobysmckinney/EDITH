// Agent configuration state: extensions (skills and custom tools), AGENTS.md
// guidance, the tool-round limit, and model/tool-mode/provider changes.
// Every model and tool-mode change goes through selectModel and setToolMode,
// so the saved provider list stays in step.
import { CONFIG_PATH } from "../constants.js";
import { machinePolicy, toolDisabled } from "../machine-policy.js";
import { parseSetting } from "../settings-registry.js";
import { TOOL_DEFINITIONS, isReadOnlyTool } from "../tool-definitions.js";
import { readSubagentProfiles, delegateTaskDefinition } from "../subagents/profiles.js";
import { readSubagentSettings, applySubagentSettings } from "../subagents/settings.js";
import {
  readSavedConfig, saveConfig, readAgentsContext, readWorkspaceGuidance, saveGuidance,
  normalizeConfigValue, normalizeModelId, normalizeToolMode, guidanceSharingEnabled, ensureExtensionDirs, freshConfigWarnings,
} from "../config.js";
import { apiDialect, checkEnvisionToken } from "../envision.js";
import { changeModel } from "../api.js";
import { readBuiltInSkills, readUserSkillFiles, skillLoadWarnings, loadCustomTools, customToolLoadWarnings, customToolDefinitions } from "../extensions.js";
import { TOOL_REGISTRY } from "../tools.js";
import { workspaceAgentsPath } from "../paths.js";
import { updateActiveProvider, findProvider, providerConfigValues, providerToolMode, sameEndpoint, keyNeededMessage, offeredEnvisionModel } from "../providers.js";
import { CLIPBOARD_TOOL_NAMES, clipboardAvailable } from "../clipboard.js";
import { bindFeatureHandlers } from "../features/index.js";
import { MARK_DONE_NAME, markDoneOffered } from "./mark-done.js";

export const OTHER_WORK_ACTIVE_MESSAGE = "Another chat is working. Wait for it or stop it before changing the model, provider or tool mode.";

export function installSettings(ctx) {
  const { ui, dependencies, agentToolHandlers, checkCurrent } = ctx;
  const managed = dependencies.machinePolicy ?? machinePolicy();

  async function refreshExtensions(current) {
    ensureExtensionDirs();
    const personal = readUserSkillFiles();
    const skills = [...readBuiltInSkills(), ...personal.skills];
    const tools = managed.disableCustomTools ? [] : await (dependencies.loadCustomTools ?? loadCustomTools)();
    if (current) checkCurrent(current);
    if (ctx.closed) return;
    ctx.userSkills = skills;
    ctx.userTools = tools;
    reportOncePerChange("skillWarnings", skillLoadWarnings(personal.failures));
    reportOncePerChange("customToolWarnings", customToolLoadWarnings(tools));
    refreshSubagents();
    // Scheduled runs leave some tools out; the clipboard tools exist only
    // where Electron's clipboard does (the desktop app).
    const excluded = new Set(dependencies.excludeTools ?? []);
    if (!clipboardAvailable()) for (const name of CLIPBOARD_TOOL_NAMES) excluded.add(name);
    // mark_done only where the host has a Done list for it: a desktop chat.
    if (!markDoneOffered(dependencies, ctx.isHeadless())) excluded.add(MARK_DONE_NAME);
    // delegate_task lists this agent's subagents, built in and personal; it
    // is left out when Settings switches delegation (or every subagent) off.
    const delegate = delegateTaskDefinition(ctx.subagentProfiles);
    if (!ctx.subagentProfiles.length) excluded.add(delegate.function.name);
    ctx.combinedToolDefinitions = [
      ...TOOL_DEFINITIONS.map((definition) => definition.function.name === delegate.function.name ? delegate : definition),
      ...customToolDefinitions(ctx.userTools),
    ].filter(({ function: fn }) => !excluded.has(fn.name) && !toolDisabled(fn.name, managed));
    ctx.combinedToolRegistry = { ...TOOL_REGISTRY, ...bindFeatureHandlers(ctx.featureStates, ctx.agentId, { ui, headless: () => ctx.isHeadless(),
      taskId: () => ctx.activeTaskEvidence?.taskId ?? null, prompt: (show, options) => ctx.promptSerially(show, options),
      // A call waiting on the user outside a prompt (a browser hand-off)
      // drops a Done signal given before it, as a prompt does.
      holdDeadline: () => { ctx.dropDoneSignal(); return ctx.operation?.deadline?.hold() ?? (() => {}); } }), ...agentToolHandlers,
      load_tools: (args) => ctx.loadToolsHandler(args), propose_plan: (args, context) => ctx.proposePlan(args, context),
      ask_user: (args, context) => ctx.askUser(args, context), mark_done: () => ctx.markDone() };
    for (const tool of ctx.userTools) {
      if (!tool.error) {
        ctx.combinedToolRegistry[tool.name] = tool.execute;
      }
    }
  }

  // A file in ~/.edith/skills, ~/.edith/tools or ~/.edith/subagents that
  // fails to load is left out. Its warning is shown in Activity when it first
  // appears and again only when the warnings change, not on every request;
  // ctx[field] keeps the text last shown.
  function reportOncePerChange(field, warnings) {
    const notice = warnings.join("\n");
    if (notice && notice !== ctx[field]) for (const warning of warnings) ui.activity(warning, "warning");
    ctx[field] = notice;
  }

  // Personal subagents in ~/.edith/subagents, with the overrides from
  // Settings applied. A file's problems are reported once, not on every turn.
  // subagentProfiles: the ones Wingman may delegate to; allSubagentProfiles:
  // every one defined, for /subagents. A listed custom tool counts as
  // read-only when its file says so, like a built-in one.
  function refreshSubagents() {
    const definitions = [...TOOL_DEFINITIONS, ...customToolDefinitions(ctx.userTools)];
    const { profiles, warnings } = readSubagentProfiles({ isReadOnlyTool: (name) => isReadOnlyTool(name, definitions) });
    const { settings, warning } = readSubagentSettings();
    if (warning) warnings.push(warning);
    ctx.allSubagentProfiles = profiles;
    ctx.subagentSettings = settings;
    ctx.subagentProfiles = applySubagentSettings(profiles, settings);
    reportOncePerChange("subagentWarnings", warnings);
  }

  function refreshGuidance() {
    const guidance = readAgentsContext();
    ctx.guidanceText = guidance.text;
    // Said once per change, not on every turn: a long file stays long.
    reportOncePerChange("guidanceWarnings", guidance.warnings.map((warning) => `Guidance warning: ${warning}`));
    ctx.guidanceEnabled = guidanceSharingEnabled();
    ctx.publishMeta();
  }

  // Re-read each request so editing ~/.edith/config takes effect without a
  // restart. Returns the problem with the saved value ("" when none); the
  // default is used then.
  function refreshLimits() {
    const warnings = [];
    let saved;
    try { saved = readSavedConfig().MAX_TOOL_ROUNDS; } catch (err) { warnings.push(err.message); }
    ctx.maxToolRounds = parseSetting("MAX_TOOL_ROUNDS", saved, { warnings });
    return warnings[0] ?? "";
  }

  // The configuration warnings of a request that this chat has not shown
  // yet: each problem is reported once, when it appears.
  const shownConfigWarnings = {};
  const newConfigWarnings = (warnings) => freshConfigWarnings(shownConfigWarnings, warnings);

  // Model, endpoint, key and tool mode live in process.env and are read by
  // every request, so they change only while no other agent is working.
  function assertNoOtherWork() {
    if (dependencies.otherWorkActive?.()) throw new Error(OTHER_WORK_ACTIVE_MESSAGE);
  }

  function settingsChanged() {
    try { dependencies.onSettingsChanged?.(); } catch (err) { ui.activity(`Settings sync failed: ${err.message}`, "warning"); }
  }

  // The model this agent's requests use: its own chat's choice, or the
  // process-wide default (terminal, scheduled runs, first-run setup).
  function currentModel() {
    return ctx.selection?.model ?? process.env.MODEL ?? "";
  }

  function publishMeta() {
    ctx.publishMeta();
  }

  // The saved provider a chat chose, or null when it was deleted since.
  function selectedProvider() {
    if (!ctx.selection) return null;
    try { return findProvider(ctx.selection.providerId); } catch { return null; }
  }

  // Re-reads the process-wide settings another agent may have changed. A
  // chat with its own provider keeps it; only that provider's tool mode is
  // re-read (it may have been edited in Settings).
  function syncSettings() {
    if (ctx.operation) return false;
    const provider = selectedProvider();
    if (ctx.selection && !provider) ctx.selection = null;
    ctx.toolMode = provider ? providerToolMode(provider) : normalizeToolMode(process.env.TOOL_MODE);
    ctx.guidanceEnabled = guidanceSharingEnabled();
    publishMeta();
    return true;
  }

  // This chat's own provider and model (desktop chats). Other chats and the
  // process-wide default are untouched, so only this chat must be idle.
  // within: the request making the change itself (/models picks a model
  // inside its own request), which must not count as the chat being busy.
  function useChatModel({ providerId, model }, { within = null } = {}) {
    if (ctx.operation && ctx.operation !== within) throw new Error("Finish or stop the current task in this chat first.");
    const provider = findProvider(providerId);
    if ((provider.kind ?? "api") === "api" && !provider.apiKey) throw new Error(`${provider.name} has no saved API key. Add one in Settings, AI model.`);
    const chosen = normalizeModelId(String(model ?? "").trim(), provider.dialect);
    if (provider.dialect === "envision") offeredEnvisionModel(provider, chosen);
    if (!chosen) throw new Error("Choose a model.");
    ctx.selection = { providerId: provider.id, model: chosen };
    ctx.toolMode = providerToolMode(provider);
    publishMeta();
    ui.activity(`This chat now uses ${chosen} via ${provider.name} (${ctx.toolMode} tool mode)`);
    return { ...ctx.selection };
  }

  // True when API_URL would move to an address the current key was not
  // entered for (sameEndpoint), so the change needs that address's key.
  function endpointNeedsKey(apiUrl) {
    return Boolean(process.env.API_KEY) && !sameEndpoint(process.env.API_URL, normalizeConfigValue("API_URL", apiUrl));
  }

  // Changes API_URL, with the key for it when the address is a new one. Both
  // are saved in one write, so no request pairs the old key with the new address.
  function updateEndpoint(apiUrl, apiKey = "") {
    assertNoOtherWork();
    const url = normalizeConfigValue("API_URL", apiUrl);
    if (!apiKey && endpointNeedsKey(url)) throw new Error(keyNeededMessage(url));
    const dialect = apiDialect(url, url === process.env.API_URL ? process.env.API_DIALECT : "openai");
    const values = { API_DIALECT: dialect, API_URL: url, ...(apiKey ? { API_KEY: normalizeConfigValue("API_KEY", apiKey) } : {}) };
    saveConfig(values);
    Object.assign(process.env, values);
    publishMeta();
    ui.activity(`${Object.keys(values).join(" and ")} updated in ${CONFIG_PATH}`);
    settingsChanged();
    return url;
  }

  function updateConfigValue(key, value) {
    assertNoOtherWork();
    if (process.env.API_DIALECT === "envision") {
      if (key === "API_KEY") checkEnvisionToken(value);
      if (key === "TOOL_MODE" && normalizeToolMode(value) !== "bridge") throw new Error("Envision uses the text bridge.");
    }
    if (key === 'TOOL_MODE' && process.env.MODEL_RUNTIME && process.env.MODEL_RUNTIME !== 'api' && normalizeToolMode(value) !== 'bridge') {
      throw new Error('Local sign-in providers use Wingman’s text bridge.');
    }
    const normalized =
      key === "TOOL_MODE"
        ? normalizeToolMode(value)
        : key === "MODEL" ? normalizeModelId(value, process.env.API_DIALECT) : normalizeConfigValue(key, value);

    saveConfig({ [key]: normalized });
    process.env[key] = normalized;

    if (key === "TOOL_MODE") {
      ctx.toolMode = normalized;
    }

    publishMeta();
    ui.activity(`${key} updated in ${CONFIG_PATH}`);
    settingsChanged();
    return normalized;
  }

  async function editAgents() {
    refreshGuidance();
    // The file of the folder this chat works in, named once: the save runs
    // after the editor closes.
    const path = workspaceAgentsPath();
    const original = readWorkspaceGuidance(path);
    const saved = await ui.editGuidance(original, (draft) => saveGuidance(draft, original, path));
    if (saved !== null) {
      refreshGuidance();
      ui.activity(`AGENTS.md saved (${saved.length} characters; ${ctx.guidanceEnabled ? "enabled" : "disabled"})`);
    }
  }

  // Model and tool-mode changes from /model, /models, /tools and Settings all
  // go through these two functions, so the saved provider list stays in step.
  function setToolMode(value) {
    const provider = selectedProvider();
    if (provider) {
      // A chat's own provider: its tool mode is a provider setting.
      if ((provider.kind ?? "api") !== "api" && normalizeToolMode(value) !== "bridge") throw new Error("Local sign-in providers use Wingman’s text bridge.");
      updateActiveProvider({ toolMode: value }, undefined, provider.id);
      ctx.toolMode = normalizeToolMode(value);
      publishMeta();
      ui.activity(`${provider.name} now uses ${ctx.toolMode} tool mode`);
      settingsChanged();
      return ctx.toolMode;
    }
    updateConfigValue("TOOL_MODE", value);
    try { updateActiveProvider({ toolMode: ctx.toolMode }); } catch (err) { ui.activity(`Provider list not updated: ${err.message}`, "warning"); }
    return ctx.toolMode;
  }

  function selectModel(id, { within = null } = {}) {
    if (selectedProvider()) {
      const { model } = useChatModel({ providerId: ctx.selection.providerId, model: id }, { within });
      try { updateActiveProvider({ model }, undefined, ctx.selection.providerId); } catch (err) { ui.activity(`Provider list not updated: ${err.message}`, "warning"); }
      if (ui.viewMode === "conversation") ui.message("SYSTEM", `Active model for this chat: ${model}`);
      return;
    }
    assertNoOtherWork();
    const model = changeModel(id);
    try { updateActiveProvider({ model }); } catch (err) { ui.activity(`Provider list not updated: ${err.message}`, "warning"); }
    publishMeta();
    ui.activity(`Model changed to ${model}`);
    if (ui.viewMode === "conversation") {
      ui.message("SYSTEM", `Active model: ${model}`);
    }
    settingsChanged();
  }

  // Switches endpoint, key, model and tool mode together (a saved provider).
  // The config file is updated too, since scheduled runs read it.
  function useProvider({ name, apiUrl, apiKey, model, toolMode: mode, kind = 'api', dialect }) {
    if (ctx.operation) throw new Error("Finish or stop the current task first.");
    assertNoOtherWork();
    const values = providerConfigValues({ kind, dialect, apiUrl, apiKey, model, toolMode: mode });
    saveConfig(values);
    Object.assign(process.env, values);
    ctx.toolMode = values.TOOL_MODE;
    publishMeta();
    ui.activity(`Now using ${values.MODEL} via ${name} (${ctx.toolMode} tool mode)`);
    settingsChanged();
  }

  return { refreshExtensions, refreshSubagents, refreshGuidance, refreshLimits, newConfigWarnings, settingsChanged, updateConfigValue, updateEndpoint, endpointNeedsKey, editAgents, setToolMode, selectModel, useProvider, useChatModel, currentModel, syncSettings, selectedProvider };
}
