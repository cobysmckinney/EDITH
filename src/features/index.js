// Feature modules add tools without editing the shared registries. Each one
// lives in its own file and is listed in FEATURES. A feature module exports:
//
//   name:        unique id, e.g. "ps-session"
//   definitions: tool definitions ({ type: "function", function: {...} }), optional
//   readOnly:    names of its tools that never change anything (may run in parallel)
//   handlers:    { toolName: (args, context) => result } where context has
//                { signal, state, agentId, featureStates, ui, headless }; state is
//                this chat's feature state, featureStates every feature's state,
//                ui the chat's UI (for secure prompts), headless() is true in
//                scheduled runs
//   assess:      { toolName: async (args, { headless, signal }) => assessment },
//                optional approval-time checks (see assessFeatureTool)
//   context():   optional { title, text } block for the model context, rebuilt
//                every request (empty text is left out)
//   guidance:    one line for the model's WORKFLOW FOCUS list, optional
//   createState({ agentId }):  per-chat (per-agent) state, optional
//   disposeState(state):       cleanup when that agent quits, optional (may be async)
//   resetState(state):         cleanup on /new (conversation reset), optional (may be async)
//
// Feature modules must not import tool-definitions.js or tools.js (cycle).
// A feature handler with a built-in tool's name (shell-session's run_shell)
// replaces the built-in handler for that agent; the definition stays built-in.
import shellSession from "./shell-session.js";
import scriptCheck from "./script-check.js";
import health from "./health.js";
import eventLog from "./event-log.js";
import remoteHosts from "./remote-hosts.js";

const FEATURES = [shellSession, scriptCheck, health, eventLog, remoteHosts];

export function featureList() { return FEATURES; }

export const FEATURE_TOOL_DEFINITIONS = FEATURES.flatMap((feature) => feature.definitions ?? []);
export const FEATURE_READ_ONLY_TOOLS = FEATURES.flatMap((feature) => feature.readOnly ?? []);
export const FEATURE_GUIDANCE = FEATURES.map((feature) => feature.guidance).filter(Boolean);

export function createFeatureStates(agentId) {
  const states = {};
  for (const feature of FEATURES) states[feature.name] = feature.createState?.({ agentId }) ?? {};
  return states;
}

export async function disposeFeatureStates(states = {}) {
  await Promise.allSettled(FEATURES.map((feature) =>
    Promise.resolve().then(() => feature.disposeState?.(states[feature.name]))));
}

export async function resetFeatureStates(states = {}) {
  await Promise.allSettled(FEATURES.map((feature) =>
    Promise.resolve().then(() => feature.resetState?.(states[feature.name]))));
}

// Handlers bound to one agent's feature state. extras: { ui, headless }.
export function bindFeatureHandlers(states, agentId, { ui = null, headless = () => false } = {}) {
  const bound = {};
  for (const feature of FEATURES) {
    for (const [name, handler] of Object.entries(feature.handlers ?? {})) {
      bound[name] = (args, context = {}) => handler(args, { ...context, state: states[feature.name], featureStates: states, agentId, ui, headless });
    }
  }
  return bound;
}

// Approval-time assessment of a feature tool call, or null. An assessment is
//   { blocked: result }            refuse with this result; nothing runs
//   { findings, policy, targets }  findings ask like a risky shell command,
//                                  policy ({ reasons }) always asks, targets
//                                  is shown on the approval card
export async function assessFeatureTool(tool, options = {}) {
  for (const feature of FEATURES) {
    const assess = feature.assess?.[tool?.name];
    if (assess) return assess(tool.args ?? {}, options);
  }
  return null;
}

// Context blocks from features ({ TITLE: text }), skipping empty ones.
export function featureContextCategories() {
  const categories = {};
  for (const feature of FEATURES) {
    if (typeof feature.context !== "function") continue;
    try {
      const block = feature.context();
      if (block?.title && String(block.text ?? "").trim()) categories[block.title] = block.text;
    } catch { /* context blocks are optional */ }
  }
  return categories;
}
