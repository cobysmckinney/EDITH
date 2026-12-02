// Pure view helpers for the Memory page (tested in Node): where a memory came
// from, where it applies, and which memories a newer one has replaced.

import { filterByWords } from './search-view.js';

// Who stated the memory. Older files do not say, so they get no tag.
export function provenanceTag(memory) {
  if (memory?.provenance === 'user-explicit') return { label: 'You told Wingman', tone: 'tag-sage' };
  if (memory?.provenance === 'inferred') return { label: 'Wingman inferred', tone: 'tag-brass' };
  return null;
}

// "Project alpha", "App portal": where a scoped memory applies.
export function scopeTags(memory) {
  return [memory?.project && `Project ${memory.project}`, memory?.application && `App ${memory.application}`].filter(Boolean);
}

// Memories Wingman uses, and those a newer memory has replaced (kept, not used).
export function splitMemories(memories = []) {
  return { current: memories.filter(memory => memory.status !== 'replaced'), replaced: memories.filter(memory => memory.status === 'replaced') };
}

const summaryOf = (memories, name) => {
  const memory = memories.find(item => item.name === name);
  return memory ? memory.description || memory.name : name;
};

// The facts under an open memory, as [label, text] pairs.
export function memoryFacts(memory, memories = [], when = value => value) {
  const facts = [];
  const origin = provenanceTag(memory);
  if (origin) facts.push(['Source', memory.provenance === 'inferred' ? 'Wingman inferred this; it may be wrong.' : 'You told Wingman this.']);
  const scope = scopeTags(memory);
  if (scope.length) facts.push(['Applies to', scope.join(', ')]);
  if (memory.learnedFrom) {
    facts.push(['Learned in', memory.learnedFrom.sessionId ? memory.learnedFrom.title || 'A saved conversation' : 'A conversation that is no longer saved']);
  }
  if (memory.observedAt) facts.push(['Observed', when(memory.observedAt)]);
  if (memory.replacedBy) facts.push(['Replaced by', `${summaryOf(memories, memory.replacedBy)}. Wingman no longer uses this one.`]);
  else if (memory.replaces && memories.some(item => item.name === memory.replaces && item.replacedBy === memory.name)) {
    facts.push(['Replaces', `${summaryOf(memories, memory.replaces)}. Forgetting this memory makes that one current again.`]);
  }
  return facts;
}

// The memories the search box keeps: every word typed, in any order, in the
// name, summary, details or where the memory applies.
export function filterMemories(memories, query) {
  return filterByWords(memories, query, memory => [memory?.name, memory?.description, memory?.content, memory?.project, memory?.application]);
}
