// Memories, skills and the learning loop. Main revalidates names and ids.
import { arg, method, methodsFor, v } from './declare.js';

const learning = methodsFor('learning');
// Explicit null for the main Orion bot. An omitted owner is a stale or
// incomplete request and must never save a different bot's knowledge.
const bot = arg('botId', v.nullOr(v.string({ pattern: 'BOT_ID' })), { message: 'Invalid bot.' });

export default [
  method('memories', 'memories', { params: [bot] }),
  method('relatedMemories', 'memory-related', {
    params: [bot, arg('query', v.string({ nonBlank: true, max: 512 }))],
    invalid: 'Invalid memory query.',
  }),
  method('saveMemory', 'memory-save', { params: [bot, arg('fields', v.plainObject())], invalid: 'Invalid memory.' }),
  method('deleteMemory', 'memory-delete', {
    params: [bot, arg('name', v.string({ min: 1, max: 64 })), arg('revision', v.string({ min: 64, max: 64 }), { optional: true })],
    invalid: 'Invalid memory.',
  }),
  // Undo on a "saved a memory" notice; version is the notice's.
  method('undoMemory', 'memory-undo', {
    params: [bot, arg('name', v.string()), arg('version', v.integer())],
    invalid: 'Invalid memory.',
  }),
  method('skills', 'skills', { params: [bot] }),
  learning('pstackCatalog', 'pstack-catalog', {
    returns: 'skill names',
    notes: 'Only on request, from the public Cursor pstack repository.',
  }),
  learning('pstackPreview', 'pstack-preview', {
    params: [bot, arg('name', v.string({ min: 1, max: 57 }))],
    invalid: 'Invalid pstack skill.',
    returns: 'review',
    notes: 'Checks the Markdown and returns the source, text, any problem and a one-use review id. Never executes plugin code.',
  }),
  learning('pstackInstall', 'pstack-install', {
    params: [bot, arg('id', v.string({ min: 36, max: 36 }))],
    invalid: 'Invalid pstack review.',
    returns: 'skill name and version',
    notes: 'Creates only the reviewed skill for its original bot. Refuses an existing name.',
  }),
  learning('view', 'learning', {
    params: [bot],
    returns: '`{ mode, dailyLimit, suggestions, memorySuggestions, archived, skillWarnings }`',
    notes: '`mode`: `auto`, `suggest` or `off` (`LEARNING` in `{dataDir}/config`). `suggestions` are for the Skills page; suggested memories are in `memorySuggestions` (`{ id, kind: \'memory\', createdAt, reason, name, title, preview }`), reviewed on the Memory page with `decide`. `skillWarnings`: `[{ file, reason }]`, one per file in this bot\'s skills folder that did not load (too long, a malformed metadata block, unreadable): the file\'s name and the reason, never its text. The same lines go to Activity once per change; the Skills page does not show them yet.',
  }),
  learning('history', 'learning-history', {
    params: [bot, arg('name', v.string())],
    invalid: 'Invalid skill.',
    returns: '`[{ version, current, updated, text, diff }]`',
    notes: 'Newest first; `diff` is plain text against the version it replaced.',
  }),
  learning('undo', 'learning-undo', {
    params: [bot, arg('name', v.string()), arg('version', v.nullOr(v.integer()), { default: null })],
    invalid: 'Invalid skill.',
    returns: '`{ action, name, version }`',
    notes: 'Restores the version that change replaced (after an earlier undo that is not always the number below), or removes a newly learned skill (its text stays in `.history`). Rejects when the skill changed since `version`.',
    signature: 'undo(botId, name, version?)',
  }),
  learning('restore', 'learning-restore', {
    params: [bot, arg('name', v.string()), arg('version', v.integer())],
    invalid: 'Invalid version.',
    returns: '`{ action, name, version }`',
    notes: 'An earlier version\'s text becomes a new version. Version numbers are never reused and no history file is written over.',
  }),
  learning('archive', 'learning-archive', {
    params: [bot, arg('name', v.string()), arg('version', v.integer({ min: 1 }), { optional: true })],
    invalid: 'Invalid skill.',
    returns: '`{ action, name }`',
    notes: 'Moves to or from `.archive` in this bot\'s skills folder; never deletes. `unarchive` takes a `name` from the view\'s `archived` list: the skill\'s name, or `<name>.<number>` for a further archived skill of the same name (it comes back as `<name>`).',
  }),
  learning('unarchive', 'learning-unarchive', {
    params: [bot, arg('name', v.string())],
    invalid: 'Invalid skill.',
    joinPrevious: true,
  }),
  // text: a suggested skill as the user edited it before approving.
  learning('decide', 'learning-suggestion', {
    params: [bot, arg('suggestionId', v.string()), arg('decision', v.oneOf('approve', 'reject')), arg('text', v.nullOr(v.string()), { default: null }),
      arg('revision', v.string({ min: 64, max: 64 }), { optional: true })],
    invalid: 'Invalid suggestion.',
    rules: [['nullUnless', 'text', 'decision', 'approve']],
    returns: 'view',
    notes: 'Use `approve` or `reject` for a queued suggestion. With `approve`, pass the `revision` from the skill comparison. If the skill changed, approval is refused and stays pending. An optional `text` for an editable suggestion replaces the proposal after the usual checks. Check `warning` in the returned view for an incomplete archive.',
    signature: 'decide(botId, suggestionId, decision, text?, revision?)',
  }),
  // A personal skill's Markdown for the editor, and saving an edit of it as a new version.
  learning('source', 'learning-source', {
    params: [bot, arg('name', v.string())],
    invalid: 'Invalid skill.',
    returns: '`{ name, version, text, revision }`',
    notes: 'A personal skill\'s Markdown for the editor, without the learning front matter. Rejects for built-in skills.',
  }),
  learning('edit', 'learning-edit', {
    params: [bot, arg('name', v.string()), arg('text', v.string()), arg('version', v.integer()),
      arg('revision', v.string({ min: 64, max: 64 }), { optional: true })],
    invalid: 'Invalid skill edit.',
    returns: '`{ action, name, version, previousVersion }`',
    notes: 'Saves the edited Markdown as the skill\'s next version (Versions and Undo work as for any change). `version` is the one `source` returned; the edit is refused when the skill changed since. Main refuses text a learned skill may not contain (a credential, instructions to skip approvals, changes to Orion\'s settings), text over the size limit, and an `edith-skill-metadata` block added to a skill that had none. The renderer never writes skill files.',
  }),
];
