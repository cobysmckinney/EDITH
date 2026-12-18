// Offline regression tests for the Memory page controls: finding, filtering,
// sorting, inline editing, confirming inferred facts, and forgetting with
// replacement/reactivation awareness. Uses fixtures only (no network/Electron).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { markup } from "./fixtures/renderer-components.js";

const {
  MEMORY_SOURCES, MEMORY_SORTS, memorySlug, splitMemories, memoryFacts,
  filterMemories, sourcesOf, scopesOf, visibleMemories, sortMemories, relatedRows,
  countInferredMemories, relatedMemory, willReactivateOnDelete,
  reactivatedAfterDelete, canConfirmMemory, confirmMemoryPayload, prepareMemorySave,
} = await import("../src/desktop/renderer/memory-view.js");

const {
  MEMORY_TYPES, MemoryPage, MemoryEditor, MemoryDetails, MemoryRow,
  MemoryNotice, MemoryFilters, SuggestedMemory,
} = await import("../src/desktop/renderer/MemoryPage.jsx");

const NOOP = () => {};

const FIXTURES = [
  {
    name: "prefers-short-replies",
    description: "Prefers short, direct replies",
    type: "preference",
    updated: "2026-09-20T10:00:00.000Z",
    content: "Keep answers under ten lines unless asked for detail.",
    provenance: "legacy",
    project: null,
    application: null,
    observedAt: null,
    status: "active",
    replaces: null,
    replacedBy: null,
    learnedFrom: null,
  },
  {
    name: "uses-helix",
    description: "Edits in Helix",
    type: "preference",
    updated: "2026-09-19T10:00:00.000Z",
    content: "Seems to edit files in Helix.",
    provenance: "inferred",
    project: null,
    application: "terminal",
    observedAt: null,
    status: "active",
    replaces: null,
    replacedBy: null,
    learnedFrom: { sessionId: null, title: "" },
  },
  {
    name: "office-city-2",
    description: "Office is in Austin",
    type: "fact",
    updated: "2026-09-18T10:00:00.000Z",
    content: "The office moved to Austin.",
    provenance: "user-explicit",
    project: "ops",
    application: null,
    observedAt: null,
    status: "active",
    replaces: "office-city",
    replacedBy: null,
    learnedFrom: { sessionId: "sess-1", title: "Office move" },
  },
  {
    name: "office-city",
    description: "Office is in Berlin",
    type: "fact",
    updated: "2026-09-10T10:00:00.000Z",
    content: "The office is in Berlin.",
    provenance: "inferred",
    project: "ops",
    application: null,
    observedAt: "2026-09-10T09:00:00.000Z",
    status: "replaced",
    replaces: null,
    replacedBy: "office-city-2",
    learnedFrom: null,
  },
];

test("memory-view: filtering by source, scope, kind, scope phrases and sorting", () => {
  assert.deepEqual(sourcesOf(FIXTURES), ["inferred", "user-explicit", "legacy"]);
  assert.deepEqual(scopesOf(FIXTURES), {
    choices: ["global", "project:ops", "app:terminal"],
    labels: { global: "Global (everywhere)", "project:ops": "Project ops", "app:terminal": "App terminal" },
  });
  assert.deepEqual(scopesOf([FIXTURES[0]]), { choices: [], labels: {} });
  assert.equal(countInferredMemories(FIXTURES), 1, "only active inferred memories count for review");

  // Scope tag phrases match in search.
  assert.deepEqual(filterMemories(FIXTURES, "app terminal").map((m) => m.name), ["uses-helix"]);
  assert.deepEqual(filterMemories(FIXTURES, "project ops berlin").map((m) => m.name), ["office-city"]);

  // Combined filters and sort orders.
  const inferred = visibleMemories(FIXTURES, { source: "inferred" });
  assert.deepEqual(inferred.current.map((m) => m.name), ["uses-helix"]);
  assert.deepEqual(inferred.replaced.map((m) => m.name), ["office-city"]);

  const globalOnly = visibleMemories(FIXTURES, { scope: "global" });
  assert.deepEqual(globalOnly.current.map((m) => m.name), ["prefers-short-replies"]);
  assert.deepEqual(globalOnly.replaced, []);

  const oldest = visibleMemories(FIXTURES, { sort: "oldest" });
  assert.deepEqual(oldest.current.map((m) => m.name), ["office-city-2", "uses-helix", "prefers-short-replies"]);

  const alphabetical = visibleMemories(FIXTURES, { sort: "name" });
  assert.deepEqual(alphabetical.current.map((m) => m.name), ["uses-helix", "office-city-2", "prefers-short-replies"]);

  // Null-safe guards on splitMemories, memoryFacts, sortMemories.
  assert.deepEqual(splitMemories(null), { current: [], replaced: [] });
  assert.deepEqual(memoryFacts(FIXTURES[0], null), []);
  assert.deepEqual(sortMemories(null, "newest"), []);
  assert.equal(MEMORY_SOURCES.length, 3);
  assert.equal(MEMORY_SORTS.length, 3);
});

test("related memories must still be active, unchanged and inside the selected filters", () => {
  const rows = FIXTURES.map(memory => ({ ...memory, revision: "seen" }));
  const hits = rows.map(({ name, revision }) => ({ name, revision }));
  assert.equal(relatedRows(rows, hits, {}).length, 3);
  assert.deepEqual(relatedRows(rows, hits, { scope: "app:terminal" }).map(row => row.name), ["uses-helix"]);
  assert.deepEqual(relatedRows(rows, hits, { source: "inferred", type: "fact" }), []);
  rows.find(row => row.name === "uses-helix").revision = "changed";
  assert.deepEqual(relatedRows(rows, hits, { scope: "app:terminal" }), []);
  assert.deepEqual(relatedRows(rows, [], {}), []);
});

test("memory-view: save validation rejects blank/unsluggable inputs and detects duplicates", () => {
  const allowedTypes = MEMORY_TYPES.map(([id]) => id);
  assert.equal(memorySlug("  My Prefs!  "), "my-prefs");
  assert.equal(memorySlug("???"), "");

  assert.match(prepareMemorySave({ description: "   ", type: "fact", content: "Details" }, { allowedTypes }).error, /summary/i);
  assert.match(prepareMemorySave({ description: "Good summary", type: "bogus", content: "Details" }, { allowedTypes }).error, /kind/i);
  assert.match(prepareMemorySave({ description: "Good summary", type: "fact", content: "   " }, { allowedTypes }).error, /details/i);
  assert.match(prepareMemorySave({ name: "", description: "日本語 ???", type: "fact", content: "Details" }, { allowedTypes }).error, /short name/i);

  const dupFromSummary = prepareMemorySave(
    { name: "", description: "Uses Helix", type: "preference", content: "Updated details" },
    { editing: false, existingMemories: FIXTURES, allowedTypes },
  );
  assert.equal(dupFromSummary.duplicateName, "uses-helix");
  assert.match(dupFromSummary.error, /already exists/);

  const dupFromName = prepareMemorySave(
    { name: "Office-City", description: "Different summary", type: "fact", content: "Updated details" },
    { editing: false, existingMemories: FIXTURES, allowedTypes },
  );
  assert.equal(dupFromName.duplicateName, "office-city");
  assert.match(dupFromName.error, /already exists/);

  const created = prepareMemorySave(
    { name: "  Custom Name! ", description: "  Prefers dark mode  ", type: "preference", content: "  Use dark theme.  " },
    { editing: false, existingMemories: FIXTURES, allowedTypes },
  );
  assert.deepEqual(created, {
    payload: { name: "custom-name", description: "Prefers dark mode", type: "preference", content: "Use dark theme.", create: true },
  });

  const edited = prepareMemorySave(
    { name: "uses-helix", description: "Edits in Helix", type: "preference", content: "Uses Helix daily." },
    { editing: true, existingMemories: FIXTURES, allowedTypes },
  );
  assert.deepEqual(edited, {
    payload: { name: "uses-helix", description: "Edits in Helix", type: "preference", content: "Uses Helix daily.", create: false },
  });
});

test("memory-view: confirming inferred memories and replacement/reactivation tracking", () => {
  assert.equal(canConfirmMemory(FIXTURES[1]), true, "active inferred memory can be confirmed");
  assert.equal(canConfirmMemory(FIXTURES[0]), false, "legacy memory is not inferred");
  assert.equal(canConfirmMemory(FIXTURES[2]), false, "explicit memory is already confirmed");
  assert.equal(canConfirmMemory(FIXTURES[3]), false, "replaced inferred memory cannot be confirmed active");
  assert.deepEqual(confirmMemoryPayload(FIXTURES[1]), {
    name: "uses-helix",
    description: "Edits in Helix",
    type: "preference",
    content: "Seems to edit files in Helix.",
    create: false,
  });

  // Replacement navigation and reactivation detection.
  assert.equal(relatedMemory(FIXTURES[2], FIXTURES)?.kind, "replaces");
  assert.equal(relatedMemory(FIXTURES[2], FIXTURES)?.memory.name, "office-city");
  assert.equal(relatedMemory(FIXTURES[3], FIXTURES)?.kind, "replacedBy");
  assert.equal(relatedMemory(FIXTURES[3], FIXTURES)?.memory.name, "office-city-2");
  assert.equal(willReactivateOnDelete(FIXTURES[2], FIXTURES)?.name, "office-city");
  assert.equal(willReactivateOnDelete(FIXTURES[3], FIXTURES), null);

  // Deleting middle link B in A <- B <- C relinks C -> A and does NOT reactivate A.
  const chain = [
    { name: "a", status: "replaced", replacedBy: "b" },
    { name: "b", status: "replaced", replaces: "a", replacedBy: "c" },
    { name: "c", status: "active", replaces: "b", replacedBy: null },
  ];
  assert.equal(willReactivateOnDelete(chain[1], chain), null);
  assert.equal(willReactivateOnDelete(chain[2], chain)?.name, "b");

  // Reactivation detected when before/after shows predecessor returned to active.
  const afterDelete = FIXTURES
    .filter((m) => m.name !== "office-city-2")
    .map((m) => (m.name === "office-city" ? { ...m, status: "active", replacedBy: null } : m));
  assert.equal(reactivatedAfterDelete(FIXTURES, afterDelete, "office-city-2")?.name, "office-city");
  assert.equal(reactivatedAfterDelete(FIXTURES, FIXTURES.filter((m) => m.name !== "uses-helix"), "uses-helix"), null);
});

test("MemoryDetails, MemoryEditor, MemoryNotice, MemoryFilters and SuggestedMemory markup & XSS safety", () => {
  // Active inferred memory shows Confirm button, file name, Copy, Edit, Forget.
  const inferredHtml = markup(MemoryDetails, {
    memory: FIXTURES[1], memories: FIXTURES, onEdit: NOOP, onConfirm: NOOP, onDelete: NOOP, onOpenSession: NOOP, onJump: NOOP,
  });
  assert.match(inferredHtml, /Saved as <code>uses-helix\.md<\/code>/);
  assert.match(inferredHtml, /> Confirm<\/button>/);
  assert.match(inferredHtml, />Copy<\/button>/);
  assert.match(inferredHtml, />Forget<\/button>/);

  // Explicit replacement memory does not show Confirm, does show View replaced memory & Open the conversation.
  const explicitHtml = markup(MemoryDetails, {
    memory: FIXTURES[2], memories: FIXTURES, onEdit: NOOP, onConfirm: NOOP, onDelete: NOOP, onOpenSession: NOOP, onJump: NOOP,
  });
  assert.doesNotMatch(explicitHtml, /> Confirm<\/button>/);
  assert.match(explicitHtml, />View replaced memory<\/button>/);
  assert.match(explicitHtml, />Open the conversation<\/button>/);

  // Replaced memory shows View newer memory and no Confirm button.
  const replacedHtml = markup(MemoryDetails, {
    memory: FIXTURES[3], memories: FIXTURES, onEdit: NOOP, onConfirm: NOOP, onDelete: NOOP, onOpenSession: NOOP, onJump: NOOP,
  });
  assert.doesNotMatch(replacedHtml, /> Confirm<\/button>/);
  assert.match(replacedHtml, />View newer memory<\/button>/);

  // Inline editor on a replaced + inferred + scoped memory shows all three context notes.
  const editorHtml = markup(MemoryEditor, {
    memory: FIXTURES[3], memories: FIXTURES, inline: true, onSave: NOOP, onCancel: NOOP,
  });
  assert.match(editorHtml, /class="editor memory-inline-editor"/);
  assert.match(editorHtml, /Wingman inferred this memory\. Saving your edit marks it as something you told Wingman\./);
  assert.match(editorHtml, /Replaced by Office is in Austin/);
  assert.match(editorHtml, /Applies to Project ops\. Scope stays unchanged when editing\./);

  const conflict = markup(MemoryEditor, { memory: FIXTURES[1], changed: true, onReview: NOOP,
    draft: { ...FIXTURES[1], content: "A draft to keep" }, onSave: NOOP, onCancel: NOOP });
  assert.match(conflict, /A draft to keep/);
  assert.match(conflict, /Seems to edit files in Helix/);
  assert.match(conflict, /Keep editing my draft/);
  assert.match(conflict, /type="submit"[^>]*disabled/);

  // Reactivation notice offers Review it, Forget it too, and Dismiss.
  const noticeHtml = markup(MemoryNotice, {
    notice: {
      kind: "reactivated",
      text: 'Forgot "Office is in Austin". "Office is in Berlin" is active again.',
      targetName: "office-city",
      targetLabel: "Review it",
      forgetName: "office-city",
    },
    onJump: NOOP, onDelete: NOOP, onDismiss: NOOP,
  });
  assert.match(noticeHtml, /role="status"/);
  assert.match(noticeHtml, /memory-notice-attention/);
  assert.match(noticeHtml, />Review it<\/button>/);
  assert.match(noticeHtml, />Forget it too<\/button>/);
  assert.match(noticeHtml, />Dismiss<\/button>/);

  // Filter bar gives every select an accessible label and offers Review inferred + Clear filters.
  const filtersHtml = markup(MemoryFilters, {
    sources: ["inferred", "user-explicit"], source: "", onSource: NOOP,
    scopes: { choices: ["global", "app:terminal"], labels: { global: "Global (everywhere)", "app:terminal": "App terminal" } },
    scope: "", onScope: NOOP, sort: "newest", onSort: NOOP,
    totalActive: 3, shownActive: 1, shownReplaced: 1, inferredCount: 1, hasFilters: true,
    onReviewInferred: NOOP, onClear: NOOP,
  });
  assert.match(filtersHtml, /aria-label="Filter by source"/);
  assert.match(filtersHtml, /aria-label="Filter by scope"/);
  assert.match(filtersHtml, /aria-label="Sort memories"/);
  assert.match(filtersHtml, />Review inferred \(1\)<\/button>/);
  assert.match(filtersHtml, />Clear filters<\/button>/);
  assert.match(filtersHtml, /Showing 1 of 3 active memories · 1 replaced/);

  // Suggested memory disables actions while pending and keeps exact title structure.
  const pendingSuggestion = markup(SuggestedMemory, {
    item: { id: "s-1", name: "prefers-tea", title: "Prefers green tea", preview: "Green tea.", createdAt: "2026-09-20T09:00:00.000Z" },
    pending: true, onDecide: NOOP,
  });
  assert.match(pendingSuggestion, /disabled="">Remember this<\/button>/);
  assert.match(pendingSuggestion, /disabled="">Reject<\/button>/);

  // Hostile HTML in memory fields stays text, never markup.
  const hostile = '<img src=x onerror="alert(1)"><b>bad</b>';
  const rowHtml = markup(MemoryRow, {
    memory: { ...FIXTURES[0], description: hostile, content: hostile },
    memories: FIXTURES, focused: 0, onEdit: NOOP, onSave: NOOP, onCancelEdit: NOOP,
    onConfirm: NOOP, onDelete: NOOP, onOpenSession: NOOP, onJump: NOOP,
  });
  assert.doesNotMatch(rowHtml, /<img|<b>/);
  assert.match(rowHtml, /&lt;img src=x onerror=&quot;alert\(1\)&quot;&gt;/);

  // MemoryPage renders its main landmark and uses useOfferedFilter + safe state cleanup.
  const pageHtml = markup(MemoryPage, { refresh: 0, focus: null, onError: NOOP, onChanged: NOOP, onOpenSession: NOOP });
  assert.match(pageHtml, /<main class="page" aria-label="Memory">/);
  const source = readFileSync(new URL("../src/desktop/renderer/MemoryPage.jsx", import.meta.url), "utf8");
  assert.match(source, /useOfferedFilter\(/);
  assert.doesNotMatch(source, /dangerouslySetInnerHTML/);
});
