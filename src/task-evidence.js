import { canonicalPath, resolveAbsPath } from './paths.js';
import { createHash } from 'node:crypto';
import { isAbsolute, normalize } from 'node:path';
import { CUA_OBSERVING_OPERATIONS } from './computer/operations.js';
import { toolOperationKey } from './tool-results.js';

// Canonical digest, not an expected value: session evidence and diagnostics must
// never serialize the predicate's raw text. Session metadata is still private.
function predicateHash(expect) {
  const canonical = value => Array.isArray(value) ? value.map(canonical)
    : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
  return createHash('sha256').update(JSON.stringify(canonical(expect))).digest('hex');
}

const FILE_OBSERVATIONS = new Set(['read_file', 'file_info']);
const FILE_MUTATIONS = new Set(['edit_file', 'delete_path', 'move_path', 'make_directory']);
const NON_TARGET_OBSERVATIONS = new Set(['status', 'wait', 'get_screen_size', 'list_apps', 'list_windows']);
// Read-only calls that keep Wingman's own notes and look at nothing.
export const BOOKKEEPING_TOOLS = new Set(['update_plan', 'task_notes', 'use_skill', 'load_tools']);
// file_info on a path that is not there: a definite answer about the target.
const confirmsAbsence = result => result.exists === false && /ENOENT/.test(String(result.error));
function computerTarget(args = {}) {
  const inner = args.arguments ?? {};
  if (inner.target_id && inner.tab_id) return `browser:${inner.target_id}:${inner.tab_id}`;
  if (inner.window) return `window:${inner.window}`;
  if (args.operation?.startsWith('clipboard_')) return 'clipboard';
  return null;
}
function actionTarget(name, args) {
  return name === 'computer' ? computerTarget(args) : FILE_MUTATIONS.has(name) ? fileTarget(args.path ?? args.file_path) : null;
}
// Untargeted actions (run_shell, custom tools, memory_save, ...) are matched
// by their exact operation. Only a digest is kept: sessions never store arguments.
const operationHash = (name, args) => createHash('sha256').update(toolOperationKey({ name, args })).digest('hex');

// Whether a host check can ever verify this action: a file write with a
// returned revision, or a Cua action bound to an expected predicate.
export function isVerifiable(action) {
  return action?.name === 'computer' ? Boolean(action.expectedPredicateHash)
    : FILE_MUTATIONS.has(action?.name) && Boolean(action.expectedRevision);
}
const revision = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value) ? value : null;
const safeFileUri = uri => typeof uri === 'string' && uri.length <= 4096 && isAbsolute(uri) &&
  normalize(uri) === uri && !/[\x00-\x1f\x7f]/.test(uri);
const safeRecordUri = uri => {
  if (typeof uri !== 'string' || uri.length > 2048 || !/^https:\/\/[^\s?#%]+\/[^\s?#%]+$/.test(uri)) return false;
  try { const url = new URL(uri); return url.href === uri && !url.username && !url.password && !url.search && !url.hash; }
  catch { return false; }
};
function validArtifact(artifact, action) {
  return artifact && artifact.version === 1 && artifact.sourceActionId === action.id &&
    artifact.privacy === 'private' && revision(artifact.revision) &&
    typeof artifact.observedAt === 'string' && !Number.isNaN(Date.parse(artifact.observedAt)) &&
    (artifact.kind === 'file' && action.name === 'edit_file' && safeFileUri(artifact.uri) &&
      artifact.uri === action.target && artifact.revision === action.expectedRevision ||
      artifact.kind === 'saved_record' && action.name !== 'computer' && !FILE_MUTATIONS.has(action.name) &&
      safeRecordUri(artifact.uri));
}
const copyArtifact = artifact => ({ version: 1, sourceActionId: artifact.sourceActionId, kind: artifact.kind,
  uri: artifact.uri, revision: artifact.revision, observedAt: artifact.observedAt, privacy: 'private' });
const fileTarget = value => typeof value === 'string' && value.length ? canonicalPath(resolveAbsPath(value)) : null;
const ACTION_STATES = new Set(['not_executed', 'failed', 'outcome_unknown', 'submitted', 'verified']);
export class TaskEvidenceCapacityError extends Error {}

// An unresolved action is one of three kinds:
//   open        it failed, did not run, or its effect is unknown; or it ran
//               and a host check could verify it but has not yet;
//   unchecked   it ran successfully and nothing can verify it (a shell
//               command, memory_save, notify, a custom tool, a delete or
//               move): done, but not independently checked;
// (verified actions are resolved). A change on screen (computer) stays open
// until verified: verify_state can always check one. Only open actions keep
// a task from finishing; unchecked ones never make it Verified.
export const isUnchecked = action => action.state === 'submitted' && action.name !== 'computer' && !isVerifiable(action);

// A failed or refused action that a later call of the same tool on the same
// target then carried out (a shell script fixed and run again, an edit
// redone) was retried: the record keeps it, but it no longer holds the task
// open. Untargeted tools (run_shell, custom tools) match by tool alone, since
// a corrected command never repeats the failed one's exact text.
const serialOf = action => Number(String(action.id).slice(String(action.id).lastIndexOf(':') + 1));
const RETRIED_STATES = new Set(['failed', 'not_executed']);
export function wasRetried(action, actions) {
  if (!RETRIED_STATES.has(action.state)) return false;
  const serial = serialOf(action);
  return actions.some(later => (later.state === 'submitted' || later.state === 'verified') &&
    later.name === action.name && later.target === action.target && serialOf(later) > serial);
}
// A file change that a later successful change to the same file replaced
// (an edit, then another edit): the file never holds its revision again, so
// no read can verify it. The later change carries the obligation. Archived
// actions were verified.
const LATER_SETTLED_STATES = new Set(['submitted', 'verified']);
export function wasSuperseded(action, actions, archived = []) {
  if (action.state !== 'submitted' || !FILE_MUTATIONS.has(action.name) || !action.target) return false;
  const serial = serialOf(action);
  return [...actions, ...archived].some(later => FILE_MUTATIONS.has(later.name) && later.target === action.target &&
    LATER_SETTLED_STATES.has(later.state ?? 'verified') && serialOf(later) > serial);
}
export const openActions = evidence => evidence.unresolved().filter(action => !isUnchecked(action) &&
  !wasRetried(action, evidence.actions) && !wasSuperseded(action, evidence.actions, evidence.archived));
export const uncheckedActions = evidence => evidence.unresolved().filter(isUnchecked);

export function taskOutcome(evidence) {
  const open = openActions(evidence);
  if (open.some(action => action.state === 'outcome_unknown')) return 'Unknown';
  if (open.some(action => action.state === 'failed' || action.state === 'not_executed')) return 'Blocked';
  if (open.length) return 'Partial';
  if (uncheckedActions(evidence).length) return 'Finished';
  return evidence.actions.some(action => action.state === 'verified') || evidence.snapshot?.().verifiedCount > 0 ? 'Verified' : 'Finished';
}

// What an action was, for the user: its tool and target, never its arguments.
// A file is named by its file name; a command by its kind.
export function describeAction(action) {
  const target = typeof action?.target === 'string' ? action.target : '';
  const name = String(action?.name ?? 'action');
  if (name === 'run_shell') return 'a shell command';
  if (FILE_MUTATIONS.has(name) && target) return `${name} on ${target.split(/[\\/]/).filter(Boolean).at(-1) ?? target}`;
  if (name === 'computer') {
    const place = target.startsWith('window:') ? ` in window ${target.slice(7, 40)}` : target.startsWith('browser:') ? ' in a browser tab'
      : target === 'clipboard' ? ' on the clipboard' : '';
    return `${action.operation ? `computer ${action.operation}` : 'a computer action'}${place}`;
  }
  return name;
}

// "a, b and 2 more": at most `limit` descriptions.
export function describeActions(actions, limit = 3) {
  const names = actions.slice(0, limit).map(describeAction);
  const more = actions.length - names.length;
  if (more > 0) return `${names.join(', ')} and ${more} more`;
  return names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0] ?? '';
}

// Report only host IDs/states. Targets, revisions and predicates remain in the
// private session record, never in notifications or run-log summaries.
export function taskReceiptReport(task) {
  const verified = [...(task.archived ?? []).map(item => item.id),
    ...task.actions.filter(item => item.state === 'verified').map(item => item.id)];
  const unresolved = task.actions.filter(item => item.state !== 'verified' && !task.excludedActionIds?.includes(item.id));
  const legacy = (task.verifiedCount ?? 0) - (task.archived?.length ?? 0);
  return `task ${task.taskId}; verified ${verified.length + Math.max(0, legacy)}${verified.length ? ` [verified ${verified.join(', ')}]` : ''}` +
    `${legacy > 0 ? ` (${legacy} legacy receipts retired without references)` : ''}; ` +
    `unresolved ${unresolved.length ? unresolved.map(item => `${item.id} (${item.state})`).join(', ') : 'none'}`;
}

// Fail closed on malformed or future records. Sessions keep only bounded,
// host-authored metadata, never tool arguments or file contents.
export function validTaskEvidence(value) {
  if (!value || value.version !== 1 || typeof value.taskId !== 'string' || !/^[a-zA-Z0-9-]{1,64}$/.test(value.taskId) ||
      !Array.isArray(value.actions) || value.actions.length > 100 || !Array.isArray(value.observations) || value.observations.length > 100) return null;
  const actions = [];
  for (const action of value.actions) {
    if (!action || typeof action.id !== 'string' || !action.id.startsWith(`${value.taskId}:`) ||
        typeof action.name !== 'string' || !/^[a-zA-Z0-9_]{1,64}$/.test(action.name) ||
        !ACTION_STATES.has(action.state) || (action.target !== null && (typeof action.target !== 'string' || action.target.length > 4096)) ||
        (action.expectedRevision !== null && !revision(action.expectedRevision)) || typeof action.observedAt !== 'string' ||
        (action.expectedPredicateHash !== undefined && (!revision(action.expectedPredicateHash) || action.name !== 'computer' ||
          !action.target?.startsWith('window:') || typeof action.operation !== 'string' || action.operation.length > 64)) ||
        (action.operationHash !== undefined && (!revision(action.operationHash) || action.target !== null)) ||
        (action.inspectedAt !== undefined && (action.state !== 'outcome_unknown' || typeof action.inspectedAt !== 'string' ||
          action.inspectedAt.length > 40 || Number.isNaN(Date.parse(action.inspectedAt)))) ||
        (action.artifact !== undefined && (action.state !== 'submitted' && action.state !== 'verified' ||
          !validArtifact(action.artifact, action) || action.artifact.observedAt !== action.observedAt))) return null;
    actions.push({ id: action.id, name: action.name, target: action.target, state: action.state,
      expectedRevision: action.expectedRevision, observedAt: action.observedAt,
      ...(action.expectedPredicateHash ? { expectedPredicateHash: action.expectedPredicateHash, operation: action.operation } : {}),
      ...(action.operationHash ? { operationHash: action.operationHash } : {}),
      ...(action.inspectedAt ? { inspectedAt: action.inspectedAt } : {}),
      ...(action.artifact ? { artifact: copyArtifact(action.artifact) } : {}),
      ...(action.state === 'verified' && action.verification ? { verification: action.verification } : {}) });
  }
  // Verification claims must never be accepted from malformed provenance.
  if (actions.some(action => action.state === 'verified' && (action.name === 'computer'
    ? !action.expectedPredicateHash || action.verification?.predicate !== 'cua_verify_state' ||
      action.verification.observation?.kind !== 'computer_verified' ||
      action.verification.observation?.actionId !== action.id ||
      action.verification.observation?.target !== action.target ||
      action.verification.observation?.predicateHash !== action.expectedPredicateHash
    : !FILE_MUTATIONS.has(action.name) || !action.expectedRevision || !action.verification ||
      action.verification.predicate !== 'revision_equal' || action.verification.observation?.target !== action.target ||
      action.verification.observation?.revision !== action.expectedRevision))) return null;
  const observations = value.observations.filter(item => item && (item.target === null || typeof item.target === 'string' && item.target.length <= 4096) &&
    (item.revision === null || revision(item.revision)) && typeof item.observedAt === 'string' &&
    (item.kind === undefined || (item.kind === 'computer_state' && item.revision === null &&
      (item.actionId === null || typeof item.actionId === 'string' && actions.some(action =>
        action.id === item.actionId && action.name === 'computer' && action.target === item.target))) ||
      (item.kind === 'computer_verified' && item.revision === null && revision(item.predicateHash) &&
        actions.some(action => action.id === item.actionId && action.name === 'computer' &&
          action.target === item.target && action.expectedPredicateHash === item.predicateHash)))).map(item =>
    ({ target: item.target, revision: item.revision, observedAt: item.observedAt,
      ...(item.kind ? { kind: item.kind, actionId: item.actionId } : {}),
      ...(item.kind === 'computer_verified' ? { predicateHash: item.predicateHash } : {}) }));
  if (observations.length !== value.observations.length) return null;
  if (actions.some(action => action.state === 'verified' && !observations.some(observation =>
    observation.target === action.target && observation.observedAt === action.verification.observation.observedAt &&
    observation.observedAt >= action.observedAt && (action.name === 'computer'
      ? observation.kind === 'computer_verified' && observation.actionId === action.id &&
        observation.predicateHash === action.expectedPredicateHash
      : observation.revision === action.expectedRevision)))) return null;
  const nextSerial = value.nextSerial ?? actions.length;
  const verifiedCount = value.verifiedCount ?? 0;
  const archived = value.archived ?? [];
  if (!Array.isArray(archived) || archived.length > 100 || archived.some(item =>
    !item || typeof item.id !== 'string' || !/^\d+$/.test(item.id.slice(value.taskId.length + 1)) ||
    !item.id.startsWith(`${value.taskId}:`) || Number(item.id.slice(value.taskId.length + 1)) > nextSerial ||
    !['revision_equal', 'cua_verify_state'].includes(item.predicate) ||
    typeof item.name !== 'string' || !/^[a-zA-Z0-9_]{1,64}$/.test(item.name) ||
    (item.target !== null && (typeof item.target !== 'string' || item.target.length > 4096)) ||
    typeof item.verifiedAt !== 'string' ||
    (item.predicate === 'revision_equal' ? !FILE_MUTATIONS.has(item.name) || !revision(item.expectedRevision)
      : item.name !== 'computer' || !item.target?.startsWith('window:') || !revision(item.expectedPredicateHash)) ||
    (item.artifact !== undefined && (!validArtifact(item.artifact, { ...item, expectedRevision: item.expectedRevision }) ||
      item.artifact.observedAt > item.verifiedAt))) ||
    new Set(archived.map(item => item.id)).size !== archived.length ||
    archived.some(item => actions.some(action => action.id === item.id)) || archived.length > verifiedCount) return null;
  if (!Number.isSafeInteger(nextSerial) || nextSerial < actions.length ||
      !Number.isSafeInteger(verifiedCount) || verifiedCount < 0 ||
      actions.some(action => !/^\d+$/.test(action.id.slice(value.taskId.length + 1)) ||
        Number(action.id.slice(value.taskId.length + 1)) > nextSerial) ||
      new Set(actions.map(action => action.id)).size !== actions.length) return null;
  const objective = value.objective;
  const excludedActionIds = value.excludedActionIds ?? [];
  if (objective !== undefined && (typeof objective !== 'string' || !objective.trim() || objective.length > 50000) ||
      !Array.isArray(excludedActionIds) || excludedActionIds.length > 100 ||
      new Set(excludedActionIds).size !== excludedActionIds.length ||
      excludedActionIds.some(id => typeof id !== 'string' || !actions.some(action => action.id === id))) return null;
  return { version: 1, taskId: value.taskId, actions, observations,
    ...(value.archived !== undefined ? { archived: archived.map(item => ({ id: item.id, name: item.name, target: item.target,
      verifiedAt: item.verifiedAt, predicate: item.predicate,
      ...(item.artifact ? { artifact: copyArtifact(item.artifact) } : {}),
      ...(item.predicate === 'revision_equal' ? { expectedRevision: item.expectedRevision } : { expectedPredicateHash: item.expectedPredicateHash }) })) } : {}),
    ...(objective !== undefined ? { objective } : {}),
    ...(value.excludedActionIds !== undefined ? { excludedActionIds } : {}),
    ...(value.nextSerial !== undefined ? { nextSerial } : {}),
    ...(value.verifiedCount !== undefined ? { verifiedCount } : {}) };
}

// Host-authored observations never inherit a model's assertion of completion.
export function createTaskEvidence(taskId, saved = null, objective = undefined) {
  const restored = validTaskEvidence(saved);
  const actions = restored?.taskId === taskId ? restored.actions : [];
  const observations = restored?.taskId === taskId ? restored.observations : [];
  let serial = restored?.nextSerial ?? actions.length;
  let verifiedCount = restored?.verifiedCount ?? 0;
  const archived = restored?.archived ?? [];
  const taskObjective = restored?.objective ?? objective;
  const excludedActionIds = restored?.excludedActionIds ?? [];
  function compact() {
    // Retain unresolved obligations, not unbounded completed history. A count
    // records retired verified receipts without pretending they can be replayed.
    for (let i = actions.length - 1; i >= 0; i--) {
      if (archived.length < 100 && actions[i].state === 'verified' && !excludedActionIds.includes(actions[i].id) && observations.some(observation =>
        observation.target === actions[i].target && observation.observedAt === actions[i].verification?.observation?.observedAt &&
        (actions[i].name === 'computer' ? observation.kind === 'computer_verified' && observation.actionId === actions[i].id
          : observation.revision === actions[i].expectedRevision))) {
        const action = actions.splice(i, 1)[0];
        archived.push({ id: action.id, name: action.name, target: action.target,
          verifiedAt: action.verification.observation.observedAt, predicate: action.verification.predicate,
          ...(action.artifact ? { artifact: action.artifact } : {}),
          ...(action.name === 'computer' ? { expectedPredicateHash: action.expectedPredicateHash }
            : { expectedRevision: action.expectedRevision }) });
        verifiedCount++;
      }
    }
    archived.sort((a, b) => Number(a.id.slice(taskId.length + 1)) - Number(b.id.slice(taskId.length + 1)));
    const referenced = new Set(actions.filter(action => action.state === 'verified').map(action => action.verification?.observation?.observedAt));
    for (let i = observations.length - 1; i >= 0; i--) if (observations[i].kind !== 'computer_state' && !referenced.has(observations[i].observedAt)) observations.splice(i, 1);
    // A plain screen state outlives the action it followed: once that action
    // is archived the reference names nothing in `actions`, and a saved record
    // with a dangling reference is refused whole (validTaskEvidence).
    const retained = new Set(actions.map(action => action.id));
    for (const observation of observations) {
      if (observation.kind === 'computer_state' && observation.actionId !== null && !retained.has(observation.actionId)) observation.actionId = null;
    }
  }
  function reserve() {
    if (actions.length >= 100) compact();
    if (actions.length >= 100) throw new TaskEvidenceCapacityError('Task evidence capacity reached: the record of this task is full, so nothing more was dispatched. Your next message starts a new task; /continue returns to this one. Archived and unresolved receipts cannot be evicted.');
  }
  // The saved record holds at most 100 observations: plain screen states go
  // first, then observations no retained verification refers to.
  function trimObservations() {
    while (observations.length > 100) {
      const firstComputer = observations.findIndex(item => item.kind === 'computer_state');
      if (firstComputer < 0) { compact(); break; }
      observations.splice(firstComputer, 1);
    }
  }
  // "Inspect, then retry": a successful look at an unknown action's target is
  // noted on the action, and unknownFor then lets a matching call through.
  // The receipt stays outcome_unknown: looking proves nothing about the effect.
  // A look taken while the call is still running (begun here, result not yet
  // recorded) says nothing about its result and is not noted.
  const inFlight = new Set();
  function noteInspection(inspects, observedAt) {
    for (const action of actions) {
      if (action.state === 'outcome_unknown' && !action.inspectedAt && !inFlight.has(action.id) && inspects(action)) action.inspectedAt = observedAt;
    }
  }
  return {
    taskId,
    objective: taskObjective,
    actions,
    observations,
    archived,
    snapshot() { if (actions.length > 90) compact(); return { version: 1, taskId, actions, observations, archived, nextSerial: serial, verifiedCount,
      ...(taskObjective !== undefined ? { objective: taskObjective } : {}), excludedActionIds: [...excludedActionIds] }; },
    exclude(actionId) {
      const action = actions.find(item => item.id === actionId);
      if (!action || action.state === 'verified' || excludedActionIds.includes(actionId)) return false;
      excludedActionIds.push(actionId);
      return true;
    },
    begin(name, args = {}) {
      reserve();
      const target = actionTarget(name, args);
      const action = { id: `${taskId}:${++serial}`, name, target,
        state: 'outcome_unknown', expectedRevision: null, observedAt: new Date().toISOString(),
        ...(target === null ? { operationHash: operationHash(name, args) } : {}),
        ...(name === 'computer' && args.expect !== undefined ? {
          operation: args.operation, expectedPredicateHash: predicateHash(args.expect) } : {}) };
      actions.push(action);
      inFlight.add(action.id);
      return action;
    },
    record(name, args = {}, result = {}, effect = 'read-only', actionId = null) {
      const observedAt = new Date().toISOString();
      if (effect === 'read-only') {
        if (name === 'computer' && CUA_OBSERVING_OPERATIONS.has(args.operation) &&
            !NON_TARGET_OBSERVATIONS.has(args.operation) && result.ok === true && result.complete !== false) {
          const target = computerTarget(args);
          if (target) {
            const action = [...actions].reverse().find(item => item.name === 'computer' && item.target === target);
            if (args.operation === 'verify_state' && result.verified === true && action?.state === 'submitted' &&
                action.expectedPredicateHash && action.expectedPredicateHash === predicateHash(args.arguments.expect) &&
                observedAt >= action.observedAt) {
              const observation = { target, revision: null, observedAt, kind: 'computer_verified', actionId: action.id,
                predicateHash: action.expectedPredicateHash };
              action.state = 'verified';
              action.verification = { predicate: 'cua_verify_state', observation };
              observations.push(observation);
            } else {
              observations.push({ target, revision: null, observedAt, kind: 'computer_state', actionId: action?.id ?? null });
            }
            trimObservations();
            noteInspection(item => item.name === 'computer' && item.target === target, observedAt);
          }
        }
        if (FILE_OBSERVATIONS.has(name) && result.complete !== false && (!result.error || confirmsAbsence(result))) {
          const target = fileTarget(args.filename ?? args.path ?? args.file_path);
          if (target) noteInspection(item => FILE_MUTATIONS.has(item.name) && item.target === target, observedAt);
        }
        // An action without a target has nothing the host can match a look
        // to, so any successful look at something counts for it.
        if (!result.error && result.ok !== false && result.complete !== false && !BOOKKEEPING_TOOLS.has(name)) {
          noteInspection(item => item.target === null, observedAt);
        }
        if (FILE_OBSERVATIONS.has(name) && !result.error && result.complete !== false) {
          const target = fileTarget(args.filename ?? args.path ?? args.file_path);
          const observedRevision = revision(result.revision);
          const observation = { target, revision: observedRevision, observedAt };
          // Only observations linked to a retained verification are persisted.
          if (target && observedRevision) {
            // A current value can attest only the latest eligible write to a target.
            // It cannot prove that earlier writes ever took effect.
            const action = [...actions].reverse().find(item => item.target === target);
            if (action?.state === 'submitted' && action.expectedRevision === observedRevision) {
              action.state = 'verified';
              action.verification = { observation, predicate: 'revision_equal' };
              observations.push(observation);
              trimObservations();
            }
          }
        }
        return null;
      }
      const target = name === 'computer' ? computerTarget(args) : FILE_MUTATIONS.has(name) ? fileTarget(args.path ?? args.file_path ?? result.path) : null;
      const state = result.not_executed || result.denied ? 'not_executed'
        : result.outcome_unknown || result.cancelled || result.timeout || result.timed_out ? 'outcome_unknown'
        : result.error || result.ok === false || (typeof result.exit_code === 'number' && result.exit_code !== 0) ? 'failed' : 'submitted';
      const existing = actionId ? actions.find(item => item.id === actionId && item.name === name) : null;
      if (!existing) reserve();
      const action = existing ?? { id: `${taskId}:${++serial}` };
      Object.assign(action, { name, target, state, expectedRevision: revision(result.revision), observedAt });
      delete action.artifact;
      // Only an unknown action carries an inspection mark (validTaskEvidence).
      delete action.inspectedAt;
      inFlight.delete(action.id);
      if (target !== null) delete action.operationHash;
      else action.operationHash ??= operationHash(name, args);
      if (state === 'submitted') {
        const candidate = name === 'edit_file' && target && revision(result.revision)
          ? { version: 1, sourceActionId: action.id, kind: 'file', uri: target,
            revision: result.revision, observedAt, privacy: 'private' }
          : result.artifact?.kind === 'saved_record' ? {
            version: 1, sourceActionId: action.id, kind: 'saved_record', uri: result.artifact.uri,
            revision: result.artifact.revision, observedAt, privacy: 'private' } : null;
        if (candidate && validArtifact(candidate, action)) action.artifact = candidate;
      }
      if (!existing && name === 'computer' && args.expect !== undefined) {
        action.operation = args.operation;
        action.expectedPredicateHash = predicateHash(args.expect);
      }
      if (!existing) actions.push(action);
      return action;
    },
    unresolved() { return actions.filter(action => action.state !== 'verified' && !excludedActionIds.includes(action.id)); },
    // An earlier matching action whose effect is unknown. One still running
    // (another subagent's call in flight) is not unknown: see runningFor.
    unknownFor(name, args = {}) {
      return matching(name, args, action => !inFlight.has(action.id) && !action.inspectedAt);
    },
    // A matching action begun and not yet recorded: the same change running
    // now in a parallel subagent.
    runningFor(name, args = {}) {
      return matching(name, args, action => inFlight.has(action.id));
    },
    // An action begun for a call that was then refused before dispatch (a
    // feature's bind hook): the call stays out of the record.
    discard(actionId) {
      if (!inFlight.delete(actionId)) return false;
      const index = actions.findIndex(action => action.id === actionId);
      if (index >= 0 && actions[index].state === 'outcome_unknown') actions.splice(index, 1);
      return true;
    },
  };
  function matching(name, args, accept) {
    const target = actionTarget(name, args);
    // Without a target, one unknown command must not block unrelated calls
    // of the same tool. Legacy records without a digest still block by name.
    // An action whose target was inspected since (noteInspection) no longer blocks.
    const operation = target === null ? operationHash(name, args) : null;
    return actions.find(action => action.state === 'outcome_unknown' && action.name === name && action.target === target &&
      (target !== null || !action.operationHash || action.operationHash === operation) && accept(action)) ?? null;
  }
}
