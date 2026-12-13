// History: saved conversations (on History's rows, so never a bot's), and
// the window's own preferences (PROTOCOL.md, Bot chats).
import { arg, method, v } from './declare.js';

export default [
  method('sessions', 'sessions', {
    doc: {
      table: 'history',
      returns: 'rows',
      notes: 'One per conversation, newest first: `{ id, ids, title, customTitle, savedAt, model, messageCount, recovery, workspace, directory, kept, bytes }`. `id` is its newest record, `ids` all of them. Every conversation stays until deleted, within History\'s budget (`historyStorage`): past it the oldest that are not kept are removed.',
    },
  }),
  // History: words inside conversations ({ results: [{ id, snippet }], pending }).
  method('searchSessions', 'sessions:search', {
    params: [arg('query', v.string({ nonBlank: true, max: 500 }))],
    invalid: 'Search for 1 to 500 characters.',
    doc: {
      table: 'history',
      returns: '`{ results: [{ id, snippet }], pending }`',
      notes: 'Conversations whose saved text holds every word of `query` (1 to 500 characters; a word of 4+ letters also matches as a prefix), best first, at most 20. `id` is a row\'s id; `snippet` is plain, redacted text: render it as text. Each call indexes a bounded number of changed sessions; `pending > 0` means older ones are not indexed yet and searching again includes more.',
    },
  }),
  method('renameSession', 'sessions:rename', {
    params: [arg('id', v.string()), arg('title', v.string({ max: 200 }))],
    invalid: 'Invalid name.',
    doc: {
      table: 'history',
      returns: '`true`',
      notes: 'Names the conversation (1 to 80 characters). A conversation open in a chat is renamed through that chat. Rejects when another Wingman process holds it.',
    },
  }),
  method('keepSession', 'sessions:keep', {
    params: [arg('id', v.string()), arg('kept', v.boolean())],
    invalid: 'Invalid keep request.',
    doc: {
      table: 'history',
      returns: '`true`',
      notes: 'Keep or let go, for every record of the conversation (through its chat when one has it open). Rejects when another Wingman process holds it.',
    },
  }),
  // The budget History keeps conversations within.
  method('historyStorage', 'sessions:storage', {
    doc: {
      table: 'history',
      returns: '`{ conversations, kept, bytes, limits: { conversations, bytes } }`',
      notes: 'What History holds and its budget (Settings, Tools and folders). A scheduled run\'s session takes space but is not a conversation.',
    },
  }),
  // The window's own preferences: { autoDoneDays, showUsage, modelDone, theme }.
  method('preferences', 'preferences:get', {
    doc: {
      table: 'history',
      returns: '`{ autoDoneDays, showUsage, modelDone, theme }`',
      notes: 'The window\'s own preferences, from `{dataDir}/desktop-preferences.json` (not the config, which 6.4 reads). `autoDoneDays`: a chat idle this many days becomes Done by itself, checked hourly (0: never; one of 0, 1, 3, 7, 14, 30; default 7). Never a chat that is working, waiting on the user, has an unread result, is pinned, is a bot\'s or is shown. `showUsage`: tokens and cost under replies and in the chat\'s menu; off for a new install, on for one used before. `theme`: `system`, `light` or `dark` (Settings, General, Appearance), applied by main through `nativeTheme.themeSource` before the window opens, so every page that follows `prefers-color-scheme` (the splash too) has it.',
    },
  }),
  method('setPreferences', 'preferences:set', {
    params: [arg('changes', v.plainObject(), { shape: ['copy'] })],
    invalid: 'Invalid preferences.',
    doc: {
      table: 'history',
      returns: 'the same view',
      notes: 'Saves `{ autoDoneDays?, showUsage?, modelDone?, theme? }` after checking every value; a shorter `autoDoneDays` and a new `theme` apply at once.',
    },
  }),
];
