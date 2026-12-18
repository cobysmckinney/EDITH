// Pure view helpers for the Memory page (tested in Node): where a memory came
// from, where it applies, filtering/sorting, validation and replacement links.

import { filterByWords } from './search-view.js';

export const MEMORY_SOURCES = [
  ['inferred', 'Wingman inferred'],
  ['user-explicit', 'You told Wingman'],
  ['legacy', 'Earlier (no source)'],
];

export const MEMORY_SORTS = [
  ['newest', 'Newest first'],
  ['oldest', 'Oldest first'],
  ['name', 'Summary A–Z'],
];

export const MAX_MEMORY_DESCRIPTION = 200;
export const MAX_MEMORY_CONTENT = 8_000;
const MAX_MEMORY_NAME = 64;

const listOf = memories => (Array.isArray(memories) ? memories : []);

// Normalized short name matching src/memory.js NAME_PATTERN (lowercase, digits, dashes).
export function memorySlug(text) {
  return String(text ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, MAX_MEMORY_NAME);
}

// Who stated the memory. Older files do not say, so they get no tag.
export function provenanceTag(memory) {
  if (memory?.provenance === 'user-explicit') return { label: 'You told Wingman', tone: 'tag-sage' };
  if (memory?.provenance === 'inferred') return { label: 'Wingman inferred', tone: 'tag-brass' };
  return null;
}

export function memorySourceOf(memory) {
  if (memory?.provenance === 'user-explicit') return 'user-explicit';
  if (memory?.provenance === 'inferred') return 'inferred';
  return 'legacy';
}

// "Project alpha", "App portal": where a scoped memory applies.
export function scopeTags(memory) {
  return [memory?.project && `Project ${memory.project}`, memory?.application && `App ${memory.application}`].filter(Boolean);
}

// Filter keys for a memory's scope: global when unscoped, else project:/app: keys.
export function memoryScopeKeys(memory) {
  const keys = [memory?.project && `project:${memory.project}`, memory?.application && `app:${memory.application}`].filter(Boolean);
  return keys.length ? keys : ['global'];
}

// Distinct sources present in the list, in review order (inferred first).
export function sourcesOf(memories = []) {
  const present = new Set(listOf(memories).map(memorySourceOf));
  return MEMORY_SOURCES.map(([id]) => id).filter(id => present.has(id));
}

// Distinct scopes offered as a filter when at least one scoped memory exists.
export function scopesOf(memories = []) {
  const list = listOf(memories);
  const projects = new Set();
  const apps = new Set();
  let hasGlobal = false;
  for (const memory of list) {
    if (memory?.project) projects.add(memory.project);
    if (memory?.application) apps.add(memory.application);
    if (!memory?.project && !memory?.application) hasGlobal = true;
  }
  if (!projects.size && !apps.size) return { choices: [], labels: {} };
  const choices = [];
  const labels = {};
  if (hasGlobal) { choices.push('global'); labels.global = 'Global (everywhere)'; }
  for (const project of [...projects].sort((a, b) => a.localeCompare(b))) {
    const key = `project:${project}`;
    choices.push(key);
    labels[key] = `Project ${project}`;
  }
  for (const app of [...apps].sort((a, b) => a.localeCompare(b))) {
    const key = `app:${app}`;
    choices.push(key);
    labels[key] = `App ${app}`;
  }
  return { choices, labels };
}

// Memories Wingman uses, and those a newer memory has replaced (kept, not used).
export function splitMemories(memories = []) {
  const list = listOf(memories);
  return { current: list.filter(memory => memory.status !== 'replaced'), replaced: list.filter(memory => memory.status === 'replaced') };
}

export function sortMemories(memories = [], sort = 'newest') {
  const list = [...listOf(memories)];
  if (sort === 'oldest') return list.sort((a, b) => String(a.updated ?? '').localeCompare(String(b.updated ?? '')));
  if (sort === 'name') {
    return list.sort((a, b) => String(a.description || a.name || '').localeCompare(String(b.description || b.name || ''), undefined, { sensitivity: 'base' }));
  }
  return list.sort((a, b) => String(b.updated ?? '').localeCompare(String(a.updated ?? '')));
}

// Count of active memories Wingman inferred and the user has not confirmed yet.
export function countInferredMemories(memories = []) {
  return listOf(memories).filter(memory => memory?.status !== 'replaced' && memory?.provenance === 'inferred').length;
}

const summaryOf = (memories, name) => {
  const memory = listOf(memories).find(item => item.name === name);
  return memory ? memory.description || memory.name : name;
};

// The facts under an open memory, as [label, text] pairs.
export function memoryFacts(memory, memories = [], when = value => value) {
  const list = listOf(memories);
  const facts = [];
  const origin = provenanceTag(memory);
  if (origin) facts.push(['Source', memory.provenance === 'inferred' ? 'Wingman inferred this; it may be wrong.' : 'You told Wingman this.']);
  const scope = scopeTags(memory);
  if (scope.length) facts.push(['Applies to', scope.join(', ')]);
  if (memory.learnedFrom) {
    facts.push(['Learned in', memory.learnedFrom.sessionId ? memory.learnedFrom.title || 'A saved conversation' : 'A conversation that is no longer saved']);
  }
  if (memory.observedAt) facts.push(['Observed', when(memory.observedAt)]);
  if (memory.replacedBy) facts.push(['Replaced by', `${summaryOf(list, memory.replacedBy)}. Wingman no longer uses this one.`]);
  else if (memory.replaces && list.some(item => item.name === memory.replaces && item.replacedBy === memory.name)) {
    facts.push(['Replaces', `${summaryOf(list, memory.replaces)}. Forgetting this memory makes that one current again.`]);
  }
  return facts;
}

// The memories the search box keeps: every word typed, in any order, in the
// name, summary, details or where the memory applies.
export function filterMemories(memories, query) {
  return filterByWords(memories, query, memory => [
    memory?.name, memory?.description, memory?.content, memory?.project, memory?.application, ...scopeTags(memory),
  ]);
}

// Applies search, kind, source, scope and sort, then splits into active vs replaced.
export function visibleMemories(memories, { query = '', type = 'all', source = '', scope = '', sort = 'newest' } = {}) {
  const filtered = filterMemories(memories, query).filter(memory =>
    (type === 'all' || memory.type === type)
    && (!source || memorySourceOf(memory) === source)
    && (!scope || memoryScopeKeys(memory).includes(scope)),
  );
  const { current, replaced } = splitMemories(filtered);
  return { current: sortMemories(current, sort), replaced: sortMemories(replaced, sort) };
}

// Semantic hits refer to the exact version that matched in the main
// process. Never show a changed note under an earlier version's match.
export function relatedRows(memories, hits, filters) {
  const { current } = visibleMemories(memories, filters);
  const eligible = new Map(current.map(memory => [memory.name, memory.revision]));
  const best = hits.filter(hit => hit.revision && eligible.get(hit.name) === hit.revision).slice(0, 3);
  return current.filter(memory => best.some(hit => hit.name === memory.name));
}

// The related memory in a replacement chain, for one-click navigation between them.
export function relatedMemory(memory, memories = []) {
  const list = listOf(memories);
  if (!memory) return null;
  if (memory.replacedBy) {
    const newer = list.find(item => item.name === memory.replacedBy) ?? null;
    return newer ? { kind: 'replacedBy', memory: newer } : null;
  }
  if (memory.replaces) {
    const older = list.find(item => item.name === memory.replaces && item.replacedBy === memory.name) ?? null;
    return older ? { kind: 'replaces', memory: older } : null;
  }
  return null;
}

// Predecessor that becomes active again if `memory` is forgotten (only when
// `memory` is itself active; deleting a middle link in A <- B <- C relinks C -> A).
export function willReactivateOnDelete(memory, memories = []) {
  if (!memory || memory.status === 'replaced' || memory.replacedBy || !memory.replaces) return null;
  return listOf(memories).find(item => item.name === memory.replaces && item.replacedBy === memory.name) ?? null;
}

// Detects the predecessor that became active again right after deleteMemory returned.
export function reactivatedAfterDelete(before = [], after = [], deletedName) {
  if (!deletedName) return null;
  const previouslyReplaced = listOf(before).find(item => item.status === 'replaced' && item.replacedBy === deletedName);
  if (!previouslyReplaced) return null;
  const current = listOf(after).find(item => item.name === previouslyReplaced.name);
  return current && current.status !== 'replaced' ? current : null;
}

// Whether an active inferred memory can be confirmed in one click via saveMemory.
export function canConfirmMemory(memory) {
  return Boolean(memory && memory.provenance === 'inferred' && memory.status !== 'replaced'
    && typeof memory.content === 'string' && memory.content.trim());
}

export function confirmMemoryPayload(memory) {
  return {
    name: memory.name,
    description: String(memory.description || memory.name).trim().slice(0, MAX_MEMORY_DESCRIPTION),
    type: memory.type,
    content: String(memory.content).trim(),
    create: false,
  };
}

// Validates and builds the saveMemory IPC payload before sending.
export function prepareMemorySave(fields, { editing = false, existingMemories = [], allowedTypes = [] } = {}) {
  const description = String(fields?.description ?? '').trim();
  const content = String(fields?.content ?? '').trim();
  const type = fields?.type;
  if (!description) return { error: 'Enter a one-line summary.' };
  if (description.length > MAX_MEMORY_DESCRIPTION) return { error: `Summary must be at most ${MAX_MEMORY_DESCRIPTION} characters.` };
  if (allowedTypes.length && !allowedTypes.includes(type)) return { error: 'Choose a memory kind.' };
  if (!content) return { error: 'Enter the details Wingman should remember.' };
  if (content.length > MAX_MEMORY_CONTENT) return { error: `Details must be at most ${MAX_MEMORY_CONTENT.toLocaleString()} characters.` };
  const name = editing ? String(fields?.name ?? '').trim() : memorySlug(String(fields?.name ?? '').trim() || description);
  if (!name) return { error: 'Enter a short name using lowercase letters, digits or dashes.' };
  if (!editing && listOf(existingMemories).some(memory => memory.name === name)) {
    return { error: `A memory named ${name} already exists. Edit it, or choose another short name.`, duplicateName: name };
  }
  return { payload: { name, description, type, content, create: !editing } };
}
