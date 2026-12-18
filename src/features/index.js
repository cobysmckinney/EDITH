// Feature modules add tools without editing the shared registries. Each one
// lives in its own file and is listed in FEATURES. A feature module exports:
//
//   name:        unique id, e.g. "ps-session"
//   platforms:   process.platform values the feature supports, e.g. ["win32"],
//                optional (default: every platform). On other platforms the
//                feature is left out entirely: no tools, group, catalog line,
//                handlers, state or context block.
//   available(): optional. false leaves the feature out entirely, like an
//                unsupported platform (the embedded browser exists only in the
//                desktop app). Checked once, when the process starts.
//   definitions: tool definitions ({ type: "function", function: {...} }), optional.
//                Host-only fields beside `function` (never sent to the model):
//                alwaysConfirm: true  every call asks the user, whatever CONFIRM_TOOLS
//                                     or allow rules say; refused when unattended.
//                elevated: true       the approval prompt says it runs as Administrator.
//                                     A subagent's call is refused (an assessment that
//                                     returns elevated: true marks one call the same way).
//                approval: "always"   every call asks (no Always allow); only a deny
//                                     rule wins. "never": allowed unless a rule or a
//                                     risk finding says otherwise. Or (args) => one
//                                     of those or nothing, for a tool whose operations
//                                     differ (the browser's bookmark never asks).
//                approvalDetail(args, context) → { approval_text, risk? } | null: the
//                                     text an approval shows for this call (the change
//                                     record behind an id); null keeps the usual text.
//                formatApproval(request, color) → text: the approval text, built from
//                                     the request the dispatcher asks with ({ name, args,
//                                     risk, targets, details }: preflight details and
//                                     assessment targets included). color is the
//                                     terminal's colorizer (src/ui-helpers.js exports
//                                     the shared risk and target lines).
//                shellCommand: "local" the `command` argument is a shell command run on
//                                     this computer: classified, parsed and approved like
//                                     run_shell's (rules may name its folder and scripts),
//                                     and shown like one.
//                shellCommand: "remote" the `command` argument runs on other hosts:
//                                     Always allow saves that exact command, on any host.
//                subagents: false     subagents never get the tool (it changes Wingman
//                                     itself: its configuration, hosts, scripts, bots).
//                effect: (args) => "read-only" | "mutating" computes one call's effect
//                from its arguments (a tool with looking and acting operations);
//                such a tool is not listed in readOnly.
//                inspectionKey(args) → string: optional resource identity for
//                retrying an interrupted write. A read must return the same
//                key to count as an inspection. Only a digest survives.
//                evidence: false keeps a tool's calls out of the task record: they are
//                Wingman's own validated bookkeeping, not an effect of the task (a bot's
//                notebook), so they never leave a task with an unverified action.
//   readOnly:   names of its tools that never change anything (may run in parallel)
//   handlers:    { toolName: (args, context) => result } where context has
//                { signal, state, featureStates, agentId, ui, headless, prompt, holdDeadline, subagent, chatId };
//                state is this chat's feature state, featureStates every
//                feature's state, ui the chat's UI (for secure prompts),
//                headless() is true in scheduled runs, subagent is true when
//                a subagent's frame makes the call (it runs nothing
//                elevated: the dispatcher refuses a call that is marked
//                elevated, and a handler must not elevate one either), and
//                prompt(show, { signal }) shows a ui prompt through the chat's
//                prompt queue with the request's deadline held (never call a
//                ui prompt method directly); holdDeadline() holds the
//                deadline while a call waits on the user outside a ui
//                prompt (a browser hand-off) and returns its release;
//                chatId is the desktop chat the call is for (assigned by
//                the host; null outside the desktop), for state kept per
//                chat such as the browser's tabs
//   preflight:   { toolName: async (args, { signal }) => null | { findings, details? }
//                  | { blocked: true, message, errors } }, optional. Runs before
//                the approval decision, like the run_shell parse preflight:
//                findings make the call ask (shown as risks), details are shown
//                in the approval text, blocked refuses the call unrun.
//   assess:      { toolName: async (args, { headless, signal }) => assessment },
//                optional approval-time checks (see assessFeatureTool)
//   location:    { toolName: (args, { state }) => path | null | undefined },
//                optional. For a tool that keeps a current directory of its
//                own (the persistent session of run_shell): where this call's
//                relative paths start. The approval checks of a shell command
//                resolve its paths there instead of in the workspace.
//                undefined: the workspace, as for every other tool. null: the
//                tool has a current directory but it is not known; relative
//                paths then count as outside the workspace.
//   context():   optional { title, text } block for the model context, read
//                once per turn (empty text is left out)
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
//   workspaceChanged(state):   the chat's working folder changed (src/workspace.js), optional
//                (may be async). End anything that started in the old folder, such as a
//                shell session; the next call then starts in the new one.
//   onRequestFinished(event, { state, agentId }): after each request ends, optional;
//                must return quickly (start background work, do not await it)
//   settle(state):             resolves when the background work this state started has
//                ended, optional (may be async). An unattended run awaits it, for a
//                bounded time, before its agent quits (settleFeatureStates); a chat
//                that closes does not wait, and disposeState cancels the work.
//   turnNotes(state, turn):    { title: text } added to WINGMAN TURN CONTEXT, optional;
//                turn is { userText, skills } (the current message, the chat's skills).
//                Turn notes go at the end of the request, never in its cached prefix.
//   memoryNotes(state, turn):  like turnNotes, with { userText, memories }.
//                Runs again when saved memories change during the turn.
//   parameters:  { toolName: { property: schema } }, optional. Extra optional
//                parameters for another tool's definition (the batch
//                ledger's batch_link on edit_file, browser, graph_request);
//                the feature's dispatch hooks give them meaning. The tool's
//                own preflight, assess, approval detail and handler get the
//                arguments without them (ownToolArgs).
//   dispatch:    optional hooks that bind any tool call (including built-in
//                ones) to the feature's state around dispatch. Each `ctx` is
//                { state, featureStates, taskId, signal }; a hook that returns
//                { refuse: result } stops the call unrun with that result
//                (which should say not_executed). A prepare or bind refusal
//                leaves the call out of task evidence, like any call refused
//                before dispatch.
//     prepare(tool, ctx) → null | { claim } | { refuse }: before the batch is
//                checkpointed and before the call's task-evidence action
//                begins. The claim is kept for the hooks below.
//     bind(tool, claim, action, ctx) → null | { refuse }: right after the
//                call's task-evidence action began (mutating calls only;
//                nothing in the batch has been dispatched yet).
//     beforeRun(tool, claim, { ...ctx, actionId }) → null | { refuse }: after
//                approval, immediately before the handler runs. Called for
//                every call; claim is undefined when prepare made none. This
//                refusal is the call's result and is recorded in task
//                evidence like any other not-executed result.
//     afterEvidence(evidence, ctx): after a call's outcome was recorded in
//                the frame's task evidence.
//   session:     per-task state saved with sessions and recovery checkpoints,
//                optional: { field, validate, save, restore }.
//     field:     top-level session field name, e.g. "taskBatch"
//     validate(value, { taskId }) → normalized value; throws when invalid.
//                Only called for a present (non-null) value; taskId is the
//                saved task evidence's id (undefined without evidence).
//     save(state) → value or null
//     restore(state, value, { taskId }): on resume, recovery and a new task
//                (value is then undefined). Keep the value only when it
//                belongs to taskId.
//     userMessage(state, { taskId, userText }): optional. Apply task restrictions
//                on new messages, including continuations and in-turn updates.
//     keepNewest(value) → boolean, optional: true keeps the newest recovery
//                record carrying this value out of recovery pruning (a bot's
//                chat reopens its last conversation, however old).
//   requiredGroups(state, turn): ids of on-demand tool groups this chat's turns
//                need loaded (a bot's chat needs the bots tools), optional.
//                turn is { userText }: the message that starts the turn, so a
//                feature can load its group on cues in it (the browser's
//                tools for a website task).
//   conversationRestored(state): a saved conversation was restored into the
//                chat (/resume) and its history is on screen, optional. For
//                what a feature shows beside the conversation: the session
//                hook above restored its state before the view was cleared.
//   webRoute:    { tool, label, group }, optional. Declares the feature's tool
//                as where websites that need a sign-in or interaction go in
//                this process (Wingman's browser in the desktop app). The
//                always-sent prompt and web_fetch then name it; without
//                one they say such pages cannot be read (src/web-routing.js).
// Handler and hook contexts carry taskId: the active task's id, or null.
//   resultImage: { toolName: (args, result) => path | null }, optional. A PNG or
//                JPEG file the call produced for the model to look at (a page
//                screenshot). It is sent with the next model request only and
//                never stored in the conversation.
//   observation: { toolName: (args, result) => key | null }, optional. A call
//                that looks at something that changes (a browser tab's
//                outline or text) names what it looked at; a later
//                successful call with the same key supersedes it, and
//                requests then carry the older result as a one-line stub
//                (src/stale-observations.js, #795). The key is plain text
//                the stub names, e.g. "browser tab t1 outline".
//   actions:     { actionName: (state, ...args) => result }, optional. Named
//                operations the host calls on a chat's feature state without
//                importing the feature (runFeatureAction), e.g. the desktop's
//                "close admin session" button.
//   jobKinds:    { kind: { run, keep, evidence, label, listed?, view? } }, optional.
//                Scheduled jobs of this kind run directly in the scheduler, with
//                no agent or model: run(job, { writeOutput }) resolves to
//                { outcome, reply, notify, summary, result } (result: extra
//                fields for the run's result), keep(result) returns the
//                bounded fields stored on the job entry, evidence is the run
//                record's evidence line and label names the job in errors.
//                A job's options (validated by the feature before it calls
//                addJob) are stored under the kind's own name: job[kind].
//                Only its name and schedule can be edited.
//                listed(job): extra fields list_scheduled_tasks shows for it;
//                view(job): extra fields of the desktop Schedule page's view.
//                Both return plain, bounded data.
//   present:     { toolName: { label, target?, summary?, detail? } }, optional.
//                How the feature's tool calls read in the step rows, the
//                terminal and the activity line (src/tool-presentation.js):
//                label is text or (args) => text, target(args) the text after
//                it, summary(result, args) one line, detail(result, args) the
//                expanded plain text. Plain text only, never HTML.
//   background(): optional. Periodic work that belongs to no chat (Microsoft
//                365 keeps its sign-in fresh). The long-lived Wingman processes
//                (desktop, terminal, scheduler daemon) call it once after
//                startup through startFeatureBackground; a job's child
//                process never does. Returns a function that stops the work.
//                It must return at once and must not keep the process alive
//                (unref its timers).
//
// Feature modules must not import tool-definitions.js or tools.js (cycle).
// A feature handler with a built-in tool's name (shell-session's run_shell)
// replaces the built-in handler for that agent; the definition stays built-in.
//
// The Windows admin pack (./windows-admin.js) is imported here only on the
// platforms it supports.
import batchLedger from "./batch-ledger.js";
import shellSession from "./shell-session.js";
import learning from "./learning.js";
import bots from "./bots.js";
import browser from "./browser.js";
import msgraph from "./msgraph.js";
import skillEdit from "./skill-edit.js";
import documents from "./documents.js";
import artifacts from "./artifacts.js";
import { loadWindowsAdminPack } from "./windows-admin.js";
import { declareInteractiveWebRoute } from "../web-routing.js";
import { declareToolPresentations } from "../tool-presentation.js";
import { declareApprovalFormats } from "../ui-helpers.js";
import { declareCommandTools } from "../approvals.js";
import { declareJobKinds } from "../schedule.js";

const admin = await loadWindowsAdminPack();

// Order is the tool definition order in requests; keep it stable. batchLedger
// is first: its "batch" group keeps its place at the top of the catalog.
// New features go last, so the tools before them keep their place.
const ALL_FEATURES = [batchLedger, shellSession, admin.scriptCheck, admin.health, admin.windowsEvents, admin.changes, learning,
  admin.scripts, admin.elevation, admin.remoteHosts, bots, browser, msgraph, skillEdit, documents, artifacts].filter(Boolean);

// Whether a feature declaration supports a platform (see `platforms` above).
export function supportsPlatform(feature, platform = process.platform) {
  return !Array.isArray(feature?.platforms) || feature.platforms.includes(platform);
}

export function featuresForPlatform(features, platform = process.platform) {
  return features.filter((feature) => supportsPlatform(feature, platform));
}

// Features that can work in this process (see `available` above).
export function availableFeatures(features) {
  return features.filter((feature) => typeof feature.available !== "function" || feature.available() === true);
}

const FEATURES = availableFeatures(featuresForPlatform(ALL_FEATURES));

// For tests only: production code reaches features through the hooks below.
export function featureList() { return FEATURES; }

// Core wording about interactive web pages follows the feature that owns them.
declareInteractiveWebRoute(FEATURES.find((feature) => feature.webRoute)?.webRoute ?? null);

// How each feature's tool calls read (see `present` above). Declared for every
// feature imported here, even one unavailable in this process: a label is
// plain metadata, and a saved conversation may show that feature's steps.
for (const feature of ALL_FEATURES) declareToolPresentations(feature.present);

// How the approvals of feature tools read and are decided (formatApproval and
// shellCommand on their definitions), and what list_scheduled_tasks shows of
// a direct job kind: core modules never name a feature tool or kind.
for (const feature of ALL_FEATURES) {
  declareApprovalFormats(feature.definitions ?? []);
  declareCommandTools(feature.definitions ?? []);
}
for (const feature of FEATURES) declareJobKinds(feature.jobKinds);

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

// Starts every feature's background work (see `background` above). Returns a
// function that stops it all. One feature failing to start or stop never
// affects another, or the process that called this.
export function startFeatureBackground(features = FEATURES) {
  const stops = [];
  for (const feature of features) {
    if (typeof feature.background !== "function") continue;
    try {
      const stop = feature.background();
      if (typeof stop === "function") stops.push(stop);
    } catch { /* best effort */ }
  }
  return () => { for (const stop of stops.splice(0)) { try { stop(); } catch { /* best effort */ } } };
}

export const FEATURE_TOOL_DEFINITIONS = FEATURES.flatMap((feature) => feature.definitions ?? []);
export const FEATURE_READ_ONLY_TOOLS = FEATURES.flatMap((feature) => feature.readOnly ?? []);
// Names of feature tools declared with `evidence: false` (see `definitions` above).
export const unrecordedTools = (features) => new Set(features.flatMap((feature) => feature.definitions ?? [])
  .filter((definition) => definition.evidence === false).map((definition) => definition.function.name));
export const FEATURE_UNRECORDED_TOOLS = unrecordedTools(FEATURES);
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

// Resolves once every feature's background work for these states has ended.
export async function settleFeatureStates(states = {}) {
  await Promise.allSettled(FEATURES.map((feature) =>
    Promise.resolve().then(() => feature.settle?.(states[feature.name]))));
}

export async function resetFeatureStates(states = {}) {
  await Promise.allSettled(FEATURES.map((feature) =>
    Promise.resolve().then(() => feature.resetState?.(states[feature.name]))));
}

// Tells every feature that the chat's working folder changed. Not awaited by
// callers: a feature's cleanup must not delay or fail the change.
export function notifyWorkspaceChanged(states = {}) {
  return Promise.allSettled(FEATURES.map((feature) =>
    Promise.resolve().then(() => feature.workspaceChanged?.(states[feature.name]))));
}

// Tells every feature that a saved conversation is back on screen. A
// feature's failure never affects the resume.
export function notifyConversationRestored(states = {}) {
  for (const feature of FEATURES) {
    try { feature.conversationRestored?.(states[feature.name]); } catch { /* best effort */ }
  }
}

// A feature's failure never affects the request that just finished.
export function notifyRequestFinished(states = {}, agentId, event) {
  for (const feature of FEATURES) {
    if (typeof feature.onRequestFinished !== "function") continue;
    try { feature.onRequestFinished(event, { state: states[feature.name], agentId }); } catch { /* best effort */ }
  }
}

function collectNotes(hook, states, turn) {
  const notes = {};
  for (const feature of FEATURES) {
    try { Object.assign(notes, feature[hook]?.(states[feature.name], turn) ?? {}); } catch { /* best effort */ }
  }
  return notes;
}

export const featureTurnNotes = (states = {}, turn = {}) => collectNotes("turnNotes", states, turn);
export const featureMemoryNotes = (states, turn) => collectNotes("memoryNotes", states, turn);

// On-demand tool group ids the features need loaded for this chat's turns.
export function featureRequiredGroups(states = {}, turn = {}, features = FEATURES) {
  const ids = [];
  for (const feature of features) {
    try { ids.push(...(feature.requiredGroups?.(states[feature.name], turn) ?? [])); } catch { /* best effort */ }
  }
  return ids;
}

// Handlers bound to one agent's feature state. extras: { ui, headless, taskId,
// prompt, holdDeadline } where taskId() returns the active task's id (or null) at call time
// and prompt is the agent's promptSerially (src/agent/agent-state.js).
export function bindFeatureHandlers(states, agentId, { ui = null, headless = () => false, taskId = () => null, prompt = (show) => show(), holdDeadline = () => () => {} } = {}) {
  const bound = {};
  for (const feature of FEATURES) {
    for (const [name, handler] of Object.entries(feature.handlers ?? {})) {
      bound[name] = (args, context = {}) => handler(args, { ...context, state: states[feature.name], featureStates: states, agentId, ui, headless, prompt, holdDeadline, taskId: taskId() });
    }
  }
  return bound;
}

// Built-in definitions with the parameters features add to them.
export function withFeatureParameters(definitions) {
  return definitions.map((definition) => {
    const added = FEATURES.reduce((properties, feature) =>
      ({ ...properties, ...(feature.parameters?.[definition.function?.name] ?? {}) }), {});
    if (!Object.keys(added).length) return definition;
    const parameters = definition.function.parameters;
    return { ...definition, function: { ...definition.function,
      parameters: { ...parameters, properties: { ...parameters.properties, ...added } } } };
  });
}

// A call's arguments as the tool's own code sees them: without the
// parameters features added to its definition (see `parameters` above), which
// belong to those features' dispatch hooks. The same object when it has none,
// and the same copy every time for one call's args: preflight, assess and
// handler must see one object, because what a call was approved against
// (script_run's script hash, change_*'s elevation) is keyed by it.
const ownArgsCopies = new WeakMap();
export function ownToolArgs(name, args) {
  if (!args || typeof args !== "object") return args;
  const added = FEATURES.flatMap((feature) => Object.keys(feature.parameters?.[name] ?? {})).filter((key) => Object.hasOwn(args, key));
  if (!added.length) return args;
  const cached = ownArgsCopies.get(args);
  if (cached?.name === name) return cached.own;
  const own = { ...args };
  for (const key of added) delete own[key];
  ownArgsCopies.set(args, { name, own });
  return own;
}

// --- Dispatch hooks (see `dispatch` above) ---------------------------------
// context: { signal, taskId }. Each helper calls every feature's hook in
// FEATURES order and stops at the first refusal.

const hookContext = (states, feature, context) => ({ ...context, state: states[feature.name], featureStates: states });

// { claims } with each feature's claim by feature name, or { refused: result }.
export function prepareFeatureCall(states = {}, tool, context = {}) {
  const claims = {};
  for (const feature of FEATURES) {
    const outcome = feature.dispatch?.prepare?.(tool, hookContext(states, feature, context));
    if (outcome?.refuse) return { refused: outcome.refuse };
    if (outcome && "claim" in outcome) claims[feature.name] = outcome.claim;
  }
  return { claims };
}

// A refusal result, or null, once the call's task-evidence action began.
export function bindFeatureCall(states = {}, tool, claims = {}, action, context = {}) {
  for (const feature of FEATURES) {
    const outcome = feature.dispatch?.bind?.(tool, claims[feature.name], action, hookContext(states, feature, context));
    if (outcome?.refuse) return outcome.refuse;
  }
  return null;
}

// A refusal result, or null, immediately before the handler runs.
export function checkFeatureCall(states = {}, tool, claims = {}, context = {}) {
  for (const feature of FEATURES) {
    const outcome = feature.dispatch?.beforeRun?.(tool, claims[feature.name], hookContext(states, feature, context));
    if (outcome?.refuse) return outcome.refuse;
  }
  return null;
}

export function notifyFeatureEvidence(states = {}, evidence, context = {}) {
  for (const feature of FEATURES) feature.dispatch?.afterEvidence?.(evidence, hookContext(states, feature, context));
}

// --- Per-task session state (see `session` above) --------------------------

const sessionFeatures = () => FEATURES.filter((feature) => feature.session);

// The features' validated session fields from an untrusted payload
// ({ field: value | null }); throws when a present value is invalid.
export function validateFeatureSessionFields(payload = {}, taskId) {
  const fields = {};
  for (const { session } of sessionFeatures()) {
    const value = payload[session.field];
    fields[session.field] = value == null ? null : session.validate(value, { taskId });
  }
  return fields;
}

// The features' session fields of one agent ({ field: value | null }).
export function featureSessionFields(states = {}) {
  const fields = {};
  for (const feature of sessionFeatures()) fields[feature.session.field] = feature.session.save(states[feature.name]) ?? null;
  return fields;
}

// The features' fields copied from a loaded session, as they were saved.
export function pickFeatureSessionFields(saved = {}) {
  const fields = {};
  for (const { session } of sessionFeatures()) fields[session.field] = saved[session.field];
  return fields;
}

// The session fields featureSessionKeepKey reads: a listing carries them.
export function featureSessionKeepFields() {
  return sessionFeatures().filter(({ session }) => typeof session.keepNewest === "function").map(({ session }) => session.field);
}

// A key for a saved session whose newest recovery record must be kept (see
// `keepNewest` above), or null. saved: a session or its listed metadata.
export function featureSessionKeepKey(saved = {}) {
  for (const { session } of sessionFeatures()) {
    const value = saved[session.field];
    if (value == null || typeof session.keepNewest !== "function") continue;
    try { if (session.keepNewest(value)) return `${session.field}:${JSON.stringify(value)}`; } catch { /* not kept */ }
  }
  return null;
}

// Restores (or, with no saved fields, clears) each feature's per-task state.
export function restoreFeatureSessionFields(states = {}, saved = {}, taskId) {
  for (const feature of sessionFeatures()) feature.session.restore(states[feature.name], saved[feature.session.field], { taskId });
}

export function applyFeatureMessage(states, taskId, userText) {
  for (const feature of sessionFeatures()) feature.session.userMessage?.(states[feature.name], { taskId, userText });
}

// The feature preflight for a tool call, or null when no feature has one.
export function featurePreflight(tool, context = {}) {
  for (const feature of FEATURES) {
    const preflight = feature.preflight?.[tool?.name];
    if (typeof preflight === "function") return preflight(ownToolArgs(tool.name, tool.args ?? {}), context);
  }
  return null;
}
// Where a tool call's relative paths start (see `location` above): a path,
// null when the tool's current directory is not known, or undefined when no
// feature says (the workspace).
export function featureToolLocation(states = {}, tool) {
  for (const feature of FEATURES) {
    const locate = feature.location?.[tool?.name];
    if (typeof locate !== "function") continue;
    try { return locate(tool.args ?? {}, { state: states[feature.name] }); } catch { return null; }
  }
  return undefined;
}

// Approval-time assessment of a feature tool call, or null. An assessment is
//   { blocked: result }            refuse with this result; nothing runs
//   { findings, policy, targets }  findings ask like a risky shell command,
//                                  policy ({ reasons }) always asks, targets
//                                  is shown on the approval card
export async function assessFeatureTool(tool, options = {}) {
  for (const feature of FEATURES) {
    const assess = feature.assess?.[tool?.name];
    if (assess) return assess(ownToolArgs(tool.name, tool.args ?? {}), options);
  }
  return null;
}

// The image file a feature tool's result carries for the model (see
// `resultImage` above), or null.
export function featureResultImage(tool, result) {
  for (const feature of FEATURES) {
    const pick = feature.resultImage?.[tool?.name];
    if (typeof pick !== "function") continue;
    try {
      const path = pick(tool.args ?? {}, result);
      return typeof path === "string" && path ? path : null;
    } catch { return null; }
  }
  return null;
}

// What a feature tool's call looked at (see `observation` above), or null.
export function featureObservationKey(name, args, result) {
  for (const feature of FEATURES) {
    const pick = feature.observation?.[name];
    if (typeof pick !== "function") continue;
    try {
      const key = pick(args ?? {}, result);
      return typeof key === "string" && key ? key.slice(0, 200) : null;
    } catch { return null; }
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
