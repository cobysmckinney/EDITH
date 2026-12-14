// On-demand tool groups (progressive disclosure). Core tools are sent with
// every model request; a grouped tool is sent only after its group is loaded
// for the conversation, by load_tools or by calling one of its tools. Until
// then the request carries one catalog line per group instead of the tools'
// full JSON schemas.
//
// Feature modules declare the groups (src/features/index.js), the batch
// ledger's included. Must not import tool-definitions.js, which imports
// LOAD_TOOLS_DEFINITION from here.
import { FEATURE_TOOL_GROUPS, FEATURE_CORE_GUIDANCE } from "./features/index.js";

export const LOAD_TOOLS_NAME = "load_tools";

export const TOOL_GROUPS = Object.freeze([...FEATURE_TOOL_GROUPS]);

const GROUP_BY_ID = new Map(TOOL_GROUPS.map((group) => [group.id, group]));
const GROUP_BY_TOOL = new Map(TOOL_GROUPS.flatMap((group) => group.tools.map((tool) => [tool, group.id])));

export const LOAD_TOOLS_DEFINITION = {
  type: "function",
  function: {
    name: LOAD_TOOLS_NAME,
    description: "Load on-demand tool groups listed under TOOL GROUPS. Their tools become available from your next " +
      "step and stay loaded for this conversation. Calling a listed tool directly also loads its group.",
    parameters: {
      type: "object",
      properties: {
        groups: {
          type: "array", minItems: 1, maxItems: TOOL_GROUPS.length || 1,
          items: { type: "string", enum: TOOL_GROUPS.length ? TOOL_GROUPS.map((group) => group.id) : ["none"] },
          description: "Group ids, e.g. [\"health\"].",
        },
      },
      required: ["groups"],
      additionalProperties: false,
    },
  },
};

// The group id a tool belongs to, or null for a core tool.
export function toolGroupOf(name) {
  return GROUP_BY_TOOL.get(name) ?? null;
}

export function toolGroup(id) {
  return GROUP_BY_ID.get(id) ?? null;
}

// Known group ids from untrusted input (saved sessions), deduplicated, in
// catalog order.
export function normalizeToolGroups(ids) {
  const wanted = new Set(Array.isArray(ids) ? ids : []);
  return TOOL_GROUPS.map((group) => group.id).filter((id) => wanted.has(id));
}

function activeSet(active) {
  return active instanceof Set ? active : new Set(active ?? []);
}

function hasGroupedTools(definitions) {
  return definitions.some((definition) => GROUP_BY_TOOL.has(definition.function?.name));
}

// The definitions a request sends: core tools, tools of active groups, and
// load_tools while some grouped tool is present at all (helpers and probes
// with a fixed tool list never see it).
export function visibleToolDefinitions(definitions, active) {
  const loaded = activeSet(active);
  const offerLoader = hasGroupedTools(definitions);
  return definitions.filter((definition) => {
    const name = definition.function?.name;
    if (name === LOAD_TOOLS_NAME) return offerLoader;
    const group = GROUP_BY_TOOL.get(name);
    return !group || loaded.has(group);
  });
}

// Groups that are not loaded and have at least one tool among definitions.
export function inactiveToolGroups(definitions, active) {
  const loaded = activeSet(active);
  const present = new Set(definitions.map((definition) => definition.function?.name));
  if (!present.has(LOAD_TOOLS_NAME)) return [];
  return TOOL_GROUPS
    .filter((group) => !loaded.has(group.id))
    .map((group) => ({ ...group, tools: group.tools.filter((tool) => present.has(tool)) }))
    .filter((group) => group.tools.length);
}

// The compact system-prompt catalog of groups that are not loaded yet.
// inResult: every group is listed whether loaded or not, and a loaded
// group's tools come with its load result (src/protocol.js, deliveries), so
// the catalog stays the same when one is loaded (#789).
export function toolGroupCatalog(definitions, active, { inResult = false } = {}) {
  const groups = inactiveToolGroups(definitions, active);
  if (!groups.length) return "";
  return "TOOL GROUPS (load on demand)\n" +
    (inResult
      ? "More tools are available than are listed. load_tools({\"groups\":[\"id\"]}) loads a group for the rest of this " +
        "conversation: its tools and their arguments come with the result, for use from your next step. Calling one of " +
        "its tools directly also loads it.\n"
      : "More tools are available than are listed. load_tools({\"groups\":[\"id\"]}) adds a group's tools from your " +
        "next step for the rest of this conversation; calling one of its tools directly also loads it.\n") +
    groups.map((group) => `- ${group.id}: ${group.title}. ${group.summary} Tools: ${group.tools.join(", ")}.`).join("\n");
}

// WORKFLOW FOCUS lines: core features always, a group's only while loaded.
export function toolGuidanceLines(active) {
  const loaded = activeSet(active);
  return [...FEATURE_CORE_GUIDANCE, ...TOOL_GROUPS.filter((group) => loaded.has(group.id)).flatMap((group) => group.guidance)];
}

// One line per group for /tools: id, state and tool names.
export function toolGroupStatusLines(active) {
  const loaded = activeSet(active);
  return TOOL_GROUPS.map((group) =>
    `${group.id} [${loaded.has(group.id) ? "loaded" : "on demand"}] ${group.title}: ${group.tools.join(", ")}`);
}
