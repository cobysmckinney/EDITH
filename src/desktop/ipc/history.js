// Conversation storage totals and window preferences.
import { arg, methodsFor, v } from './declare.js';

const history = methodsFor('history', '');

export default [
  history('historyStorage', 'sessions:storage', {
    returns: '`{ conversations, kept, bytes, unreadable: { count, folder }, limits: { conversations, bytes } }`',
    notes: 'Conversation storage and limits in Settings, Data and transfer. Scheduled results also count toward storage.',
  }),
  // The window's own preferences, including portable avatar choices.
  history('preferences', 'preferences:get', {
    returns: '`{ autoDoneDays, showUsage, modelDone, theme, botLooks, animateBots }`',
    notes: 'The window\'s own preferences, from `{dataDir}/desktop-preferences.json` (not the config, which 6.4 reads). `autoDoneDays`: a chat idle this many days becomes Done by itself, checked hourly (0: never; one of 0, 1, 3, 7, 14, 30; default 7). Never a chat that is working, waiting on the user, has an unread result, is pinned, is a bot\'s or is shown. `showUsage`: tokens and cost under replies and in the chat\'s menu; off for a new install, on for one used before. `theme`: `system`, `light` or `dark` (Settings, General, Appearance), applied by main through `nativeTheme.themeSource` before the window opens, so every page that follows `prefers-color-scheme` (the splash too) has it.',
  }),
  history('setPreferences', 'preferences:set', {
    params: [arg('changes', v.plainObject(), { shape: ['copy'] })],
    invalid: 'Invalid preferences.',
    returns: 'the same view',
    notes: 'Saves `{ autoDoneDays?, showUsage?, modelDone?, theme?, botLooks?, animateBots? }` after checking every value. Avatar choices in `botLooks` map a bot id or `main` to a shape and color. Motion uses a boolean. A read returns null for either field until set, so this window can migrate older choices.',
  }),
];
