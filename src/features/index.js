// Feature modules add tools without editing the shared registries. Each one
// lives in its own file and is listed in FEATURES. A feature module exports:
//
//   name:        unique id, e.g. "ps-session"
//   platforms:   process.platform values the feature supports, e.g. ["win32"],
//                optional (default: every platform). On other platforms the
//                feature is left out entirely: no tools, group, catalog line,
//                handlers, state or context block.
//   definitions: tool definitions ({ type: "function", function: {...} }), optional.
//                Host-only flags beside `function`: alwaysConfirm (every call asks the
//                user, whatever CONFIRM_TOOLS or allow rules say; refused when unattended)
//                and elevated (the approval prompt says it runs as Administrator)
//   readOnly:    names of its tools that never change anything (may run in parallel)
//   handlers:    { toolName: (args, context) => result } where context has
//                { signal, state, featureStates, agentId, ui, headless }; state is
//                this chat's feature state, featureStates every feature's state,
//                ui the chat's UI (for secure prompts), headless() is true in
//                scheduled runs
//   preflight:   { toolName: async (args, { signal }) => null | { findings, details? }
//                  | { blocked: true, message, errors } }, optional. Runs before
//                the approval decision, like the run_shell parse preflight:
//                findings make the call ask (shown as risks), details are shown
//                in the approval text, blocked refuses the call unrun.
//   assess:      { toolName: async (args, { headless, signal }) => assessment },
//                optional approval-time checks (see assessFeatureTool)
//   context():   optional { title, text } block for the model context, rebuilt
//                every request (empty text is left out)
//   guidance:    one line for the model's WORKFLOW FOCUS list, optional
//   group:       { id, title, summary }, optional. Puts the feature's tools in an
//                on-demand tool group (src/toolsets.js): requests leave them
//                out and list one catalog line (title, summary, tool names)
//                until the model calls load_tools or one of the tools; the
//                guidance line is sent only while the group is loaded.
//                id: lowercase letters, digits and -, e.g. "health".
//                summary: one line saying when to load the group.
//                Several features may share an id; one of them gives the
//                title and summary. Without a group the tools are core
//                (always sent): to make a new feature on-demand, add a group.
//   createState({ agentId, ui }): per-chat (per-agent) state, optional; ui is
//                the agent's UI (read-only use: ui.headless, optional notifications)
//   disposeState(state):       cleanup when that agent quits, optional (may be async)
//   resetState(state):         cleanup on /new (conversation reset), optional (may be async)
//   onRequestFinished(event, { state, agentId }): after each request ends, optional;
//                must return quickly (start background work, do not await it)
//   turnNotes(state):          { title: text } added to EDITH TURN CONTEXT, optional
//   actions:     { actionName: (state, ...args) => result }, optional. Named
//                operations the host calls on a chat's feature state without
//                importing the feature (runFeatureAction), e.g. the desktop's
//                "close admin session" button.
//   jobKinds:    { kind: { run, keep, evidence, label } }, optional. Scheduled
//                jobs of this kind run directly in the scheduler, with no agent
//                or model: run(job, { writeOutput }) resolves to
//                { outcome, reply, notify, summary, result } (result: extra
//                fields for the run's result), keep(result) returns the
//                bounded fields stored on the job entry, evidence is the run
//                record's evidence line and label names the job in errors.
//
// Feature modules must not import tool-definitions.js or tools.js (cycle).
// A feature handler with a built-in tool's name (shell-session's run_shell)
// replaces the built-in handler for that agent; the definition stays built-in.
//
// The Windows admin pack (./windows-admin.js) is imported here only on the
// platforms it supports.
import shellSession from "./shell-session.js";
import learning from "./learning.js";
import bots from "./bots.js";
import { loadWindowsAdminPack } from "./windows-admin.js";

const admin = await loadWindowsAdminPack();

// Order is the tool definition order in requests; keep it stable.
const ALL_FEATURES = [shellSession, admin.scriptCheck, admin.health, admin.windowsEvents, admin.changes, learning,
  admin.scripts, admin.elevation, admin.remoteHosts, bots].filter(Boolean);

// Whether a feature declaration supports a platform (see `platforms` above).
export function supportsPlatform(feature, platform = process.platform) {
  return !Array.isArray(feature?.platforms) || feature.platforms.includes(platform);
}

export function featuresForPlatform(features, platform = process.platform) {
  return features.filter((feature) => supportsPlatform(feature, platform));
}

const FEATURES = featuresForPlatform(ALL_FEATURES);

export function featureList() { return FEATURES; }

// Runs a feature action (see `actions` above) on this chat's state of the
// feature that declares it; undefined when no loaded feature does.
export function runFeatureAction(states = {}, action, ...args) {
  for (const feature of FEATURES) {
    const run = feature.actions?.[action];
    if (typeof run === "function") return run(states[feature.name], ...args);
  }
  return undefined;
}

// The direct (model-free) job kind a feature declares, or null.
export function featureJobKind(kind) {
  if (typeof kind !== "string") return null;
  for (const feature of FEATURES) {
    const definition = feature.jobKinds?.[kind];
    if (definition && typeof definition.run === "function") return definition;
  }
  return null;
}

export const FEATURE_TOOL_DEFINITIONS = FEATURES.flatMap((feature) => feature.definitions ?? []);
export const FEATURE_READ_ONLY_TOOLS = FEATURES.flatMap((feature) => feature.readOnly ?? []);
// Guidance of features whose tools are always sent.
export const FEATURE_CORE_GUIDANCE = FEATURES.filter((feature) => !feature.group).map((feature) => feature.guidance).filter(Boolean);

const GROUP_ID = /^[a-z][a-z0-9-]{0,31}$/;
const text = (value) => typeof value === "string" && value.trim() ? value.trim() : "";

function addFeatureToGroup(groups, feature) {
  const { id, title, summary } = feature.group;
  if (typeof id !== "string" || !GROUP_ID.test(id)) throw new Error(`Feature ${feature.name} has an invalid tool group id.`);
  const group = groups.get(id) ?? { id, title: "", summary: "", tools: [], guidance: [] };
  group.title ||= text(title);
  group.summary ||= text(summary);
  group.tools.push(...(feature.definitions ?? []).map((definition) => definition.function.name));
  if (feature.guidance) group.guidance.push(feature.guidance);
  groups.set(id, group);
}

// On-demand tool groups declared by features: { id, title, summary, tools, guidance }.
export function collectFeatureGroups(features = FEATURES) {
  const groups = new Map();
  for (const feature of features) if (feature.group) addFeatureToGroup(groups, feature);
  for (const group of groups.values()) {
    if (!group.title || !group.summary) throw new Error(`Tool group ${group.id} needs a title and summary.`);
  }
  return [...groups.values()];
}

export const FEATURE_TOOL_GROUPS = collectFeatureGroups();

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

// A feature's failure never affects the request that just finished.
export function notifyRequestFinished(states = {}, agentId, event) {
  for (const feature of FEATURES) {
    if (typeof feature.onRequestFinished !== "function") continue;
    try { feature.onRequestFinished(event, { state: states[feature.name], agentId }); } catch { /* best effort */ }
  }
}

export function featureTurnNotes(states = {}) {
  const notes = {};
  for (const feature of FEATURES) {
    try { Object.assign(notes, feature.turnNotes?.(states[feature.name]) ?? {}); } catch { /* best effort */ }
  }
  return notes;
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

// The feature preflight for a tool call, or null when no feature has one.
export function featurePreflight(tool, context = {}) {
  for (const feature of FEATURES) {
    const preflight = feature.preflight?.[tool?.name];
    if (typeof preflight === "function") return preflight(tool.args ?? {}, context);
  }
  return null;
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
