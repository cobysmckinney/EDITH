// The conversation's loaded on-demand tool groups (src/toolsets.js): the
// load_tools handler, auto-loading when the model calls a grouped tool
// directly, and the tool definitions each model request sends. Groups stay
// loaded for the conversation, are saved with it, and reset on /new.
import { providerToolDefinitions } from "../tool-definitions.js";
import { LOAD_TOOLS_NAME, normalizeToolGroups, toolGroup, toolGroupOf, visibleToolDefinitions } from "../toolsets.js";

export function installToolGroups(ctx) {
  const { ui } = ctx;
  // Rebuilt only when the definitions or the loaded groups change.
  let cached = { definitions: null, key: null, visible: null, provider: null };

  function activeToolGroups() {
    return normalizeToolGroups([...ctx.activeToolGroups]);
  }

  function setToolGroups(ids) {
    ctx.activeToolGroups = new Set(normalizeToolGroups(ids));
  }

  // Loads known groups; returns the ids that were not loaded before.
  function activateToolGroups(ids) {
    const added = normalizeToolGroups(ids).filter((id) => !ctx.activeToolGroups.has(id));
    for (const id of added) ctx.activeToolGroups.add(id);
    if (added.length) ui.activity(`Tool groups loaded: ${added.join(", ")}`);
    return added;
  }

  // The definitions and provider tool JSON for the next request.
  function requestTools() {
    const key = activeToolGroups().join(",");
    if (cached.definitions !== ctx.combinedToolDefinitions || cached.key !== key) {
      const visible = visibleToolDefinitions(ctx.combinedToolDefinitions, ctx.activeToolGroups);
      cached = { definitions: ctx.combinedToolDefinitions, key, visible, provider: providerToolDefinitions(visible) };
    }
    return cached;
  }

  function describeGroup(id) {
    const group = toolGroup(id);
    return { id, title: group.title, tools: group.tools, ...(group.guidance.length ? { guidance: group.guidance.join(" ") } : {}) };
  }

  function loadToolsHandler(args = {}) {
    const requested = normalizeToolGroups(args.groups);
    if (!requested.length) return { error: "No known tool group was named. Use ids from TOOL GROUPS." };
    const added = activateToolGroups(requested);
    return {
      action: "tools_loaded",
      loaded: added.map(describeGroup),
      ...(requested.length > added.length ? { already_loaded: requested.filter((id) => !added.includes(id)) } : {}),
      note: "These tools are available from your next step until the conversation is reset.",
    };
  }

  // A call to a tool of an unloaded group loads that group, so the call runs
  // (its arguments were already checked against the real schema) and later
  // requests declare the tool. Returns tool -> loaded group id.
  function autoActivateToolGroups(tools) {
    const loadedFor = new Map();
    for (const tool of tools) {
      const id = tool.invalid || tool.name === LOAD_TOOLS_NAME ? null : toolGroupOf(tool.name);
      if (!id || ctx.activeToolGroups.has(id)) continue;
      if (!ctx.combinedToolDefinitions.some((definition) => definition.function?.name === tool.name)) continue;
      activateToolGroups([id]);
      loadedFor.set(tool, id);
    }
    return loadedFor;
  }

  Object.assign(ctx, { activeToolGroups: ctx.activeToolGroups ?? new Set(), getActiveToolGroups: activeToolGroups,
    setToolGroups, activateToolGroups, requestTools, loadToolsHandler, autoActivateToolGroups });
}
