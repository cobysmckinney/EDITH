// A chat's artifacts: the documents Orion created or showed in it. The list
// belongs to the conversation: it is saved with the session and comes back
// when the conversation is resumed. The files themselves stay where they
// were written; a record only points at one.
import { basename, isAbsolute } from "node:path";
import { artifactKindOf, isArtifactType, MAX_VIEW_BYTES } from "./kinds.js";
import { canonicalPath } from "../paths.js";
import { withoutUnsupportedCharacters } from "../documents/xml.js";

export const MAX_ARTIFACTS = 50;
export const MAX_TITLE_CHARS = 120;
export const ARTIFACT_ID = /^a[1-9][0-9]{0,5}$/;
const MAX_PATH_CHARS = 4096;

export function createArtifactState({ ui = null } = {}) {
  return { ui, items: [], nextId: 1 };
}

// A title also names a presentation inside its file, so a character XML
// cannot hold (U+FFFE, U+FFFF, an unpaired surrogate, as when the length
// limit splits a pair) becomes a space, as a control character does.
const tidyTitle = (text) => withoutUnsupportedCharacters(text).replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim();

export function cleanTitle(value, fallback = "Untitled") {
  const title = typeof value === "string" ? tidyTitle(value) : "";
  return tidyTitle((title || fallback).slice(0, MAX_TITLE_CHARS));
}

// What the user interface is told about an artifact: no path, only its name.
function artifactView(record) {
  return { id: record.id, kind: record.kind, title: record.title, name: basename(record.path), bytes: record.bytes,
    version: record.version, updatedAt: record.updatedAt };
}

export function findArtifact(state, id) {
  if (typeof id !== "string" || !ARTIFACT_ID.test(id)) return null;
  return state?.items.find((item) => item.id === id) ?? null;
}

export function listArtifacts(state) {
  return (state?.items ?? []).map(artifactView);
}

const samePath = (a, b) => { try { return canonicalPath(a) === canonicalPath(b); } catch { return a === b; } };

// Adds an artifact, or records a new version of the one already at this
// path. The oldest record is dropped past MAX_ARTIFACTS (its file stays).
export function registerArtifact(state, { kind, title, path, bytes = 0 }, now = Date.now()) {
  const existing = state.items.find((item) => samePath(item.path, path));
  if (existing) {
    Object.assign(existing, { kind, title: title ? cleanTitle(title, existing.title) : existing.title, bytes, version: existing.version + 1, updatedAt: now });
    return existing;
  }
  const record = { id: `a${state.nextId++}`, kind, title: title ? cleanTitle(title, basename(path)) : basename(path).slice(0, MAX_TITLE_CHARS), path, bytes, version: 1, createdAt: now, updatedAt: now };
  state.items.push(record);
  while (state.items.length > MAX_ARTIFACTS) state.items.shift();
  return record;
}

// A card asks the desktop to open the file. Only the viewer can say it
// loaded. The card is still useful for a file too large to preview.
export async function announceArtifact(state, record, { show = true, card = true } = {}) {
  if (typeof state.ui?.artifact !== "function") return "unavailable";
  const tooLarge = record.bytes > MAX_VIEW_BYTES;
  try {
    const sent = await state.ui.artifact(artifactView(record), { show: show && !tooLarge, card });
    if (sent === false) return "failed";
    return tooLarge ? "too_large" : "requested";
  } catch { return "failed"; }
}

// A file another tool of this chat wrote (write_document's workbook): when
// it is a kind the panel shows, it becomes an artifact of the chat and is
// shown. featureStates: the chat's feature states. Returns its record, or
// null when the file is not a kind Orion shows.
export function offerArtifact(featureStates, { path, bytes = 0 } = {}) {
  const state = featureStates?.artifacts;
  const kind = artifactKindOf(path);
  if (!state || !kind || typeof path !== "string" || !isAbsolute(path)) return null;
  const record = registerArtifact(state, { kind, title: null, path, bytes });
  // Keep transient display state out of the saved record.
  return { ...record, preview: announceArtifact(state, record) };
}

// --- Saved with the session ---------------------------------------------------

const number = (value, fallback) => (Number.isFinite(value) && value >= 0 ? value : fallback);

function savedRecord(entry) {
  if (!entry || typeof entry !== "object" || !ARTIFACT_ID.test(entry.id ?? "") || !isArtifactType(entry.kind)) return null;
  if (typeof entry.path !== "string" || !entry.path || entry.path.length > MAX_PATH_CHARS || !isAbsolute(entry.path)) return null;
  // The file's extension must be the kind's: a record never names another sort of file.
  if (artifactKindOf(entry.path) !== entry.kind) return null;
  return { id: entry.id, kind: entry.kind, title: cleanTitle(entry.title, basename(entry.path)), path: entry.path, bytes: number(entry.bytes, 0),
    version: Number.isSafeInteger(entry.version) && entry.version > 0 ? entry.version : 1,
    createdAt: number(entry.createdAt, 0), updatedAt: number(entry.updatedAt, 0) };
}

// A saved list from an untrusted session file. A malformed entry is dropped;
// the conversation still loads.
export function validateSavedArtifacts(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const items = [];
  for (const entry of value.slice(-MAX_ARTIFACTS)) {
    const record = savedRecord(entry);
    if (!record || seen.has(record.id)) continue;
    seen.add(record.id);
    items.push(record);
  }
  return items;
}

export function saveArtifacts(state) {
  return state?.items.length ? state.items.map((item) => ({ ...item })) : null;
}

// value: a validated list (a resumed conversation), null (a conversation
// saved without artifacts) or undefined (a new task: the list is kept).
export function restoreArtifacts(state, value) {
  if (!state || value === undefined) return;
  state.items = Array.isArray(value) ? value.map((item) => ({ ...item })) : [];
  state.nextId = state.items.reduce((next, item) => Math.max(next, Number(item.id.slice(1)) + 1), 1);
}

export function resetArtifacts(state) {
  if (!state) return;
  state.items = [];
  state.nextId = 1;
}
