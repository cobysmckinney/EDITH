// The window and the app: startup, links and folders, Help, text size,
// usage, diagnostics, the unclean-exit notice, data export and the tour.
import { arg, method, v } from './declare.js';

export default [
  // Restores the open chats and starts the active one: { activeChatId,
  // restore } (restore: what a restart into an update handed over, once, or null).
  method('ready', 'ready'),
  method('forceQuit', 'force-quit'),
  method('debug', 'debug'),
  method('openFolder', 'open-folder', { params: [arg('name')] }),
  // A link from a reply: opened in the system browser (http, https, mailto).
  method('openExternal', 'open-external', {
    params: [arg('url', v.string({ max: 2048 }))],
    invalid: 'Invalid link.',
  }),
  // since: when the welcome brief was last seen (ISO time); its runs since then are listed.
  method('overview', 'overview', {
    params: [arg('since', null, { default: null, shape: ['textOrNull', { max: 40 }] })],
  }),
  // The Help page: the manual's topics (optionally searched), and one topic by an id from that
  // list.
  method('help.topics', 'help:topics', {
    params: [arg('query', v.string({ max: 100 }), { default: '' })],
    invalid: 'Invalid help search.',
  }),
  method('help.topic', 'help:topic', {
    params: [arg('id', v.string({ pattern: 'HELP_TOPIC_ID' }))],
    invalid: 'Unknown help topic.',
  }),
  // Text size: 'in', 'out' or 'reset'. Resolves { level, percent, size }
  // (size: 'small', 'default', 'large', 'larger', or null between steps).
  method('zoom', 'zoom', {
    params: [arg('direction', v.oneOf('in', 'out', 'reset'))],
    invalid: 'Invalid text size change.',
  }),
  // Settings, General, Appearance: the text size now, and choosing a step.
  method('textSize', 'text-size:get'),
  method('setTextSize', 'text-size:set', {
    params: [arg('size', v.oneOf('small', 'default', 'large', 'larger'))],
    invalid: 'Choose a text size.',
  }),
  method('usageReport', 'usage-report', {
    params: [arg('period', v.oneOf('24h', '7d', '30d', '90d'))],
    invalid: 'Invalid period.',
  }),
  method('diagnostics', 'diagnostics'),
  method('reportRendererError', 'renderer-error', {
    params: [arg('report', v.errorReport(), { shape: ['errorReport'] })],
    invalid: 'Invalid error report.',
  }),
  // A pack from diagnostics() by name: 'contents' (summary) or 'file' (its text).
  method('debugPack', 'debug-pack', {
    params: [arg('name', v.string({ max: 240 })), arg('view', v.oneOf('contents', 'file'))],
    invalid: 'Invalid debug pack.',
  }),
  // "Wingman closed unexpectedly": the notice ({ at, pack, restored } or null) and closing it.
  // Takes no arguments.
  method('uncleanExit.notice', 'unclean-exit', {
    doc: {
      table: 'unclean-exit',
      returns: '`{ at, pack, restored }` or `null`',
      notes: '`at`: when the last run was last known to be alive (ISO time); `pack`: the name of the incident pack (or of the newest pack when it could not be saved), for `debugPack(pack, \'contents\')`, or `null`; `restored`: chats were open and opened again.',
    },
  }),
  method('uncleanExit.dismiss', 'unclean-exit-dismiss', {
    doc: { table: 'unclean-exit', returns: '`true`', notes: 'Closes the notice for the rest of this run.' },
  }),
  // Settings, Tools and folders: main shows the folder dialogs; null when cancelled.
  method('dataExport', 'data-export', {
    params: [arg('includeKeys', v.boolean())],
    invalid: 'Invalid export.',
  }),
  method('dataImportPreview', 'data-import-preview'),
  // The feature tour: which release's tour was seen; markSeen() records the installed release (main
  // picks the version, the renderer cannot).
  method('tour.status', 'tour-status', {
    doc: {
      table: 'tour',
      returns: '`{ version, seenVersion, notes }`',
      notes: 'The installed release, the release whose tour or What\'s new was last finished or dismissed (`null` if none), from `{dataDir}/desktop-tour.json`, and the installed release\'s notes (`""` if none).',
    },
  }),
  method('tour.markSeen', 'tour-seen', {
    doc: {
      table: 'tour',
      returns: '`{ version, seenVersion }`',
      notes: 'Records the installed release as seen. Takes no arguments: the main process picks the version.',
    },
  }),
];
