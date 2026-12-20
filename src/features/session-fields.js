// Saved field rules are also needed by processes that only read or prune
// sessions. Keep them independent of tool registration and the agent. Each
// feature adds its live save/restore hooks to the same descriptor.
import { validateBatch } from "./batch-accounting.js";
import { windowsAdminAvailable } from "./windows-admin.js";
import { isBotId, isBotJob } from "../bot-tasks.js";
import { findJob } from "../schedule.js";
import { validateSavedArtifacts } from "../artifacts/store.js";

export const batchField = {
  field: "taskBatch",
  validate(value, { taskId }) {
    const ledger = validateBatch(value);
    if (ledger.taskId !== taskId) throw new Error("Batch task ID does not match task evidence.");
    return ledger;
  },
};

export const remoteTargetField = {
  field: "remoteTarget",
  validate(value, { taskId }) {
    if (!taskId || value?.taskId !== taskId || typeof value.target !== "string" || !value.target || value.target.length > 512) {
      throw new Error("Invalid remote target for this task.");
    }
    return { taskId, target: value.target };
  },
};

// Malformed bot and artifact pointers can be dropped without losing history.
export const botChatField = {
  field: "botChat",
  validate: value => isBotId(value) ? value : null,
  keepNewest(value) {
    // Only prune when we can tell the bot no longer exists.
    try { return !isBotId(value) || isBotJob(findJob(value)); } catch { return true; }
  },
};

export const artifactsField = { field: "artifacts", validate: validateSavedArtifacts };

// Follow the feature order and the Windows pack's platform selection without
// loading its tools. The feature hook tests compare these to the live hooks.
export const sessionFields = Object.freeze([
  batchField, ...(windowsAdminAvailable() ? [remoteTargetField] : []), botChatField, artifactsField,
]);

// Validate a present field against its task. Missing fields stay null.
export function validateFeatureSessionFields(payload = {}, taskId) {
  const fields = {};
  for (const session of sessionFields) {
    const value = payload[session.field];
    fields[session.field] = value == null ? null : session.validate(value, { taskId });
  }
  return fields;
}

// The features' fields copied from a loaded session, as they were saved.
export function pickFeatureSessionFields(saved = {}) {
  const fields = {};
  for (const { field } of sessionFields) fields[field] = saved[field];
  return fields;
}

// Only fields with a retention rule need space in the session listing.
const keptFields = sessionFields.filter(session => typeof session.keepNewest === "function");
export function featureSessionKeepFields() {
  return keptFields.map(session => session.field);
}

// The newest recovery record for each key is kept. Accept a session or its
// listed metadata.
export function featureSessionKeepKey(saved = {}) {
  for (const session of keptFields) {
    const value = saved[session.field];
    if (value == null) continue;
    try { if (session.keepNewest(value)) return `${session.field}:${JSON.stringify(value)}`; } catch { /* not kept */ }
  }
  return null;
}
