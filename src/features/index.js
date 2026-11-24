// Feature modules add tools without editing the shared registries. Each one
// lives in its own file and is listed in FEATURES. A feature module exports:
//
//   name:        unique id, e.g. "ps-session"
//   definitions: tool definitions ({ type: "function", function: {...} }), optional.
//                Host-only flags beside `function`: alwaysConfirm (every call asks the
//                user, whatever CONFIRM_TOOLS or allow rules say; refused when unattended)
//                and elevated (the approval prompt says it runs as Administrator)
//   readOnly:    names of its tools that never change anything (may run in parallel)
//   handlers:    { toolName: (args, context) => result } where context has
//                { signal, state, agentId }; state is this chat's feature state
//   guidance:    one line for the model's WORKFLOW FOCUS list, optional
//   createState({ agentId, ui }): per-chat (per-agent) state, optional; ui is
//                the agent's UI (read-only use: ui.headless, optional notifications)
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
import elevation from "./elevation.js";

const FEATURES = [shellSession, scriptCheck, health, eventLog, elevation];

export function featureList() { return FEATURES; }

export const FEATURE_TOOL_DEFINITIONS = FEATURES.flatMap((feature) => feature.definitions ?? []);
export const FEATURE_READ_ONLY_TOOLS = FEATURES.flatMap((feature) => feature.readOnly ?? []);
export const FEATURE_GUIDANCE = FEATURES.map((feature) => feature.guidance).filter(Boolean);

export function createFeatureStates(agentId, { ui } = {}) {
  const states = {};
  for (const feature of FEATURES) states[feature.name] = feature.createState?.({ agentId, ui }) ?? {};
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

// Handlers bound to one agent's feature state.
export function bindFeatureHandlers(states, agentId) {
  const bound = {};
  for (const feature of FEATURES) {
    for (const [name, handler] of Object.entries(feature.handlers ?? {})) {
      bound[name] = (args, context = {}) => handler(args, { ...context, state: states[feature.name], agentId });
    }
  }
  return bound;
}
