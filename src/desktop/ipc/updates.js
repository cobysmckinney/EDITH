// window.edith.updates: Settings, Updates. Status, checking for a release
// (a newer one downloads in the background), the channel, and restarting
// into it.
import { arg, method, v } from './declare.js';

export default [
  method('updates.status', 'update-status', { doc: { table: 'updates', notes: 'The current view.' } }),
  method('updates.check', 'update-check', {
    doc: {
      table: 'updates',
      notes: 'Checks the chosen channel now and resolves at once. A newer release is downloaded in the background (`phase: \'downloading\'`, `progress`); follow `update-status`. While a check or download runs it only resolves the view.',
    },
  }),
  method('updates.setChannel', 'update-channel', {
    params: [arg('channel', v.oneOf('stable', 'beta'))],
    invalid: 'Invalid channel.',
    doc: {
      table: 'updates',
      notes: '`\'stable\'` or `\'beta\'`; anything else is rejected in the preload. Rejects while a check or download runs, or with `blocker`. A channel whose release is already on disk is `ready` at once.',
    },
  }),
  // Installs a release that needs an administrator: Windows asks first.
  method('updates.install', 'update-install', {
    doc: {
      table: 'updates',
      notes: 'Only while `available` and `needsAdmin` are set; rejects otherwise. Runs the install folder\'s `src/main.js update` as an administrator (Windows asks first; `phase: \'installing\'`) and resolves when it ends: then `ready`, or `error` (also when nobody approved).',
    },
  }),
  method('updates.restart', 'update-restart', {
    doc: {
      table: 'updates',
      notes: 'Rejects unless `ready` is set. Otherwise closes this window as a user would (see Closing the window) and starts the new release.',
    },
  }),
  method('updates.retry', 'update-retry', {
    doc: {
      table: 'updates',
      notes: 'Rejects unless `fallback` is set. Otherwise forgets that the active release did not start, closes this window as `restart()` does and starts that release again.',
    },
  }),
  method('updates.dismissFallback', 'update-dismiss-fallback', {
    doc: {
      table: 'updates',
      notes: 'Closes the fallback notice (`fallback.notice` becomes false); Settings, Updates still offers `retry()`.',
    },
  }),
];
