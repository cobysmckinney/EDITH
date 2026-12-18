// What Wingman keeps and learns: memories, skills and the learning loop,
// the script library and recorded changes. Names and ids are re-validated
// in main.
import { arg, method, v } from './declare.js';

export default [
  method('memories', 'memories'),
  method('relatedMemories', 'memory-related', {
    params: [arg('query', v.string({ nonBlank: true, max: 512 }))],
    invalid: 'Invalid memory query.',
  }),
  method('saveMemory', 'memory-save', { params: [arg('fields', v.plainObject())], invalid: 'Invalid memory.' }),
  method('deleteMemory', 'memory-delete', {
    params: [arg('name', v.string({ min: 1, max: 64 })), arg('revision', v.string({ min: 64, max: 64 }), { optional: true })],
    invalid: 'Invalid memory.',
  }),
  // Undo on a "saved a memory" notice; version is the notice's.
  method('undoMemory', 'memory-undo', {
    params: [arg('name', v.string()), arg('version', v.integer())],
    invalid: 'Invalid memory.',
  }),
  method('skills', 'skills'),
  method('learning.view', 'learning', {
    doc: {
      table: 'learning',
      returns: '`{ mode, dailyLimit, suggestions, memorySuggestions, archived, skillWarnings }`',
      notes: '`mode`: `auto`, `suggest` or `off` (`LEARNING` in `{dataDir}/config`). `suggestions` are for the Skills page; suggested memories are in `memorySuggestions` (`{ id, kind: \'memory\', createdAt, reason, name, title, preview }`), reviewed on the Memory page with `decide`. `skillWarnings`: `[{ file, reason }]`, one per file in `{dataDir}/skills` that did not load (too long, a malformed metadata block, unreadable): the file\'s name and the reason, never its text. The same lines go to Activity once per change; the Skills page does not show them yet.',
    },
  }),
  method('learning.history', 'learning-history', {
    params: [arg('name', v.string())],
    invalid: 'Invalid skill.',
    doc: {
      table: 'learning',
      returns: '`[{ version, current, updated, text, diff }]`',
      notes: 'Newest first; `diff` is plain text against the version it replaced.',
    },
  }),
  method('learning.undo', 'learning-undo', {
    params: [arg('name', v.string()), arg('version', v.nullOr(v.integer()), { default: null })],
    invalid: 'Invalid skill.',
    doc: {
      table: 'learning',
      returns: '`{ action, name, version }`',
      notes: 'Restores the version that change replaced (after an earlier undo that is not always the number below), or removes a newly learned skill (its text stays in `.history`). Rejects when the skill changed since `version`.',
      signature: 'undo(name, version?)',
    },
  }),
  method('learning.restore', 'learning-restore', {
    params: [arg('name', v.string()), arg('version', v.integer())],
    invalid: 'Invalid version.',
    doc: {
      table: 'learning',
      returns: '`{ action, name, version }`',
      notes: 'An earlier version\'s text becomes a new version. Version numbers are never reused and no history file is written over.',
    },
  }),
  method('learning.archive', 'learning-archive', {
    params: [arg('name', v.string())],
    invalid: 'Invalid skill.',
    doc: {
      table: 'learning',
      returns: '`{ action, name }`',
      notes: 'Moves to or from `{dataDir}/skills/.archive`; never deletes. `unarchive` takes a `name` from the view\'s `archived` list: the skill\'s name, or `<name>.<number>` for a further archived skill of the same name (it comes back as `<name>`).',
    },
  }),
  method('learning.unarchive', 'learning-unarchive', {
    params: [arg('name', v.string())],
    invalid: 'Invalid skill.',
    doc: { table: 'learning', joinPrevious: true },
  }),
  // text: a suggested skill as the user edited it before approving.
  method('learning.decide', 'learning-suggestion', {
    params: [arg('suggestionId', v.string()), arg('decision', v.oneOf('approve', 'reject')), arg('text', v.nullOr(v.string()), { default: null })],
    invalid: 'Invalid suggestion.',
    rules: [['nullUnless', 'text', 'decision', 'approve']],
    doc: {
      table: 'learning',
      returns: 'view',
      notes: '`decision`: `approve` or `reject` (suggest-mode review queue). With `approve`, `text` is a suggested skill as the user edited it ("Edit, then approve"): it is checked like a learned skill before the suggestion leaves the queue, so a refusal leaves it pending, and it is saved instead of the suggested text. Only suggestions with `editable: true` take it.',
      signature: 'decide(suggestionId, decision, text?)',
    },
  }),
  // A personal skill's Markdown for the editor, and saving an edit of it as a new version.
  method('learning.source', 'learning-source', {
    params: [arg('name', v.string())],
    invalid: 'Invalid skill.',
    doc: {
      table: 'learning',
      returns: '`{ name, version, text }`',
      notes: 'A personal skill\'s Markdown for the editor, without the learning front matter. Rejects for built-in skills.',
    },
  }),
  method('learning.edit', 'learning-edit', {
    params: [arg('name', v.string()), arg('text', v.string()), arg('version', v.integer())],
    invalid: 'Invalid skill edit.',
    doc: {
      table: 'learning',
      returns: '`{ action, name, version, previousVersion }`',
      notes: 'Saves the edited Markdown as the skill\'s next version (History and Undo work as for any change). `version` is the one `source` returned; the edit is refused when the skill changed since. Main refuses text a learned skill may not contain (a credential, instructions to skip approvals, changes to Wingman\'s settings), text over the size limit, and an `edith-skill-metadata` block added to a skill that had none. The renderer never writes skill files.',
    },
  }),
  // Script library: list, show (with diff), delete, export (main shows the save dialog).
  method('scripts', 'scripts', {
    doc: {
      table: 'scripts',
      returns: '`{ scripts, total, folder }`',
      notes: 'Summaries: name, description, tags, version, parameters, admin, risks, runs, failures, last_run, has_tests.',
    },
  }),
  method('script', 'script', {
    params: [arg('name', v.string({ pattern: 'SCRIPT_NAME' })), arg('version', v.integer({ safe: false }), { optional: true })],
    invalid: 'Invalid script.',
    doc: {
      table: 'scripts',
      returns: 'script detail',
      notes: 'Text (show as plain text only), parameters, requires, risks, versions, run stats, and `diff` against the previous version. `version` is a positive integer.',
    },
  }),
  method('deleteScript', 'script-delete', {
    params: [arg('name', v.string({ pattern: 'SCRIPT_NAME' }))],
    invalid: 'Invalid script.',
    doc: {
      table: 'scripts',
      returns: '`scripts()` result',
      notes: 'Moves the script to `{dataDir}/scripts/.archive`.',
    },
  }),
  method('exportScript', 'script-export', {
    params: [arg('name', v.string({ pattern: 'SCRIPT_NAME' }))],
    invalid: 'Invalid script.',
    doc: {
      table: 'scripts',
      returns: '`{ path, ... }` or `null`',
      notes: 'The main process shows a save dialog and writes the current version there; `null` when cancelled. The renderer never supplies a path.',
    },
  }),
  // Import: main shows the open dialog and keeps the path; the form sends back the token it was
  // given.
  method('chooseScriptImport', 'script-import-choose', {
    doc: {
      table: 'scripts',
      returns: 'import preview or `null`',
      notes: 'The main process shows an open dialog for a `.ps1` file and checks it like `script_save` (syntax, risks, admin). Resolves `{ token, path, file, bytes, lines, encoding, text, name, exists, description, errors, risks, admin }`; `token` is `null` when the file has syntax errors. A file Wingman may not import (its own files, not UTF-8/UTF-16 text, too large) rejects.',
    },
  }),
  method('importScript', 'script-import', {
    params: [arg('token', v.string({ pattern: 'IMPORT_TOKEN' })), arg('fields', v.scriptImport(), { default: {}, shape: ['scriptImport'] })],
    invalid: 'Invalid import.',
    doc: {
      table: 'scripts',
      returns: '`script_save` result',
      notes: 'Saves the chosen file under that name; `token` is a 32-hex string from the preview, valid once. A taken name without `overwrite` resolves `{ exists: true }` and keeps the token. A file changed since the preview is not saved.',
      signature: 'importScript(token, { name, description, overwrite })',
    },
  }),
  method('restoreScript', 'script-restore', {
    params: [arg('name', v.string({ pattern: 'SCRIPT_NAME' })), arg('version', v.integer({ safe: false, min: 1 }))],
    invalid: 'Invalid script.',
    doc: {
      table: 'scripts',
      returns: 'script detail',
      notes: 'Saves stored version `version` (earlier than the current one) as the next version; nothing is removed.',
    },
  }),
  // Recorded changes: list and show only. Verify and roll back are chat requests.
  method('changes', 'changes', {
    doc: {
      table: 'changes',
      returns: '`{ changes, total, folder }`',
      notes: 'Newest first (at most 1000): id, title, host, status, created_at, updated_at, targets (labels), requires_admin.',
    },
  }),
  method('change', 'change', {
    params: [arg('id', v.string({ pattern: 'CHANGE_ID' }))],
    invalid: 'Invalid change.',
    doc: {
      table: 'changes',
      returns: 'change detail',
      notes: 'Reason, targets, full apply/verify/rollback scripts (`rollback` null when it is generated from the before snapshot; show as plain text only), snapshots, preview/apply/verify/rollback outcome, `diff` (before → after, at most 200 changes per target, values clipped to 2000 characters) or null, history, record_path, can_verify, can_rollback.',
    },
  }),
  method('openChangeFolder', 'change-folder', {
    params: [arg('id', v.string({ pattern: 'CHANGE_ID' }))],
    invalid: 'Invalid change.',
    doc: { table: 'changes', returns: '`true`', notes: 'Opens that record\'s folder.' },
  }),
];
