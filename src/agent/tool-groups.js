// On-demand tool groups (src/toolsets.js) for one run of the engine: the
// load_tools handler, auto-loading when the model calls a grouped tool
// directly, and the tool definitions each model request sends.
//
// createToolset() is the unit every frame of the engine works with (see
// turn-loop.js): the conversation's root toolset is built here from the
// agent's combined definitions; each subagent gets its own toolset with a
// fixed definition list and its own loaded groups (src/agent/subagents.js).
// Groups stay loaded for the conversation, are saved with it, and reset on /new.
import { providerToolDefinitions } from "../tool-definitions.js";
import { LOAD_TOOLS_NAME, normalizeToolGroups, toolGroup, toolGroupOf, visibleToolDefinitions } from "../toolsets.js";

function describeGroup(id) {
  const group = toolGroup(id);
  return { id, title: group.title, tools: group.tools, ...(group.guidance.length ? { guidance: group.guidance.join(" ") } : {}) };
}

// toolset: { definitions, registry, groups, activeGroups(), activateGroups(ids),
//            requestTools(), loadToolsHandler(args), autoActivate(tools) }
//   getDefinitions/getRegistry: read on every use, so the root toolset follows
//   extension reloads; a subagent passes fixed lists.
//   groups: the Set of loaded group ids (shared with the caller).
//   onLoaded(ids): called with newly loaded group ids.
export function createToolset({ getDefinitions, getRegistry, groups = new Set(), onLoaded = () => {} }) {
  // Rebuilt only when the definitions or the loaded groups change.
  let cached = { definitions: null, key: null, visible: null, provider: null };

  const activeGroups = () => normalizeToolGroups([...groups]);

  // Loads known groups; returns the ids that were not loaded before.
  function activateGroups(ids) {
    const added = normalizeToolGroups(ids).filter((id) => !groups.has(id));
    for (const id of added) groups.add(id);
    if (added.length) onLoaded(added);
    return added;
  }

  // The definitions and provider tool JSON for the next request.
  function requestTools() {
    const definitions = getDefinitions();
    const key = activeGroups().join(",");
    if (cached.definitions !== definitions || cached.key !== key) {
      const visible = visibleToolDefinitions(definitions, groups);
      cached = { definitions, key, visible, provider: providerToolDefinitions(visible) };
    }
    return cached;
  }

  function loadToolsHandler(args = {}) {
    const requested = normalizeToolGroups(args.groups);
    if (!requested.length) return { error: "No known tool group was named. Use ids from TOOL GROUPS." };
    const added = activateGroups(requested);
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
  function autoActivate(tools) {
    const loadedFor = new Map();
    const definitions = getDefinitions();
    for (const tool of tools) {
      const id = tool.invalid || tool.name === LOAD_TOOLS_NAME ? null : toolGroupOf(tool.name);
      if (!id || groups.has(id)) continue;
      if (!definitions.some((definition) => definition.function?.name === tool.name)) continue;
      activateGroups([id]);
      loadedFor.set(tool, id);
    }
    return loadedFor;
  }

  return {
    get definitions() { return getDefinitions(); },
    get registry() { return getRegistry(); },
    groups, activeGroups, activateGroups, requestTools, loadToolsHandler, autoActivate,
  };
}

export function installToolGroups(ctx) {
  const { ui } = ctx;
  ctx.activeToolGroups = ctx.activeToolGroups ?? new Set();

  // The conversation's own toolset. Rebuilt when the loaded-group Set is
  // replaced (setToolGroups on resume or /new).
  let root = null;
  function rootToolset(extra) {
    // A turn-local tool (asking an invited bot) goes away with the turn.
    // Keep the conversation's groups and any change of approval mode.
    if (extra) {
      const name = extra.definition.function.name;
      const definitions = [...ctx.combinedToolDefinitions.filter(tool => tool.function.name !== name), extra.definition];
      return createToolset({
        getDefinitions: () => ctx.modeDefinitions(definitions),
        getRegistry: () => ({ ...ctx.combinedToolRegistry, [name]: extra.handler }),
        groups: ctx.activeToolGroups,
        onLoaded: added => ui.activity(`Tool groups loaded: ${added.join(", ")}`),
      });
    }
    if (root?.groups !== ctx.activeToolGroups) {
      root = createToolset({
        // Plan mode adds propose_plan (src/agent/modes.js).
        getDefinitions: () => ctx.modeDefinitions(ctx.combinedToolDefinitions),
        getRegistry: () => ctx.combinedToolRegistry,
        groups: ctx.activeToolGroups,
        onLoaded: (added) => ui.activity(`Tool groups loaded: ${added.join(", ")}`),
      });
    }
    return root;
  }

  function setToolGroups(ids) {
    ctx.activeToolGroups = new Set(normalizeToolGroups(ids));
  }

  return {
    rootToolset,
    getActiveToolGroups: () => rootToolset().activeGroups(),
    setToolGroups,
    loadToolsHandler: (args) => rootToolset().loadToolsHandler(args),
  };
}
