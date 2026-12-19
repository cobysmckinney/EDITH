// The window and the app: startup, links and folders, Help, text size,
// usage, diagnostics, the unclean-exit notice, data export and the tour.
import { arg, method, methodsFor, v } from './declare.js';

const uncleanExit = methodsFor('unclean-exit', 'uncleanExit');
const tour = methodsFor('tour');

export default [
  // Restores the open chats and starts the active one: { activeChatId,
  // restore } (restore: what a restart into an update handed over, once, or null).
  method('ready', 'ready'),
  method('forceQuit', 'force-quit'),
  method('debug', 'debug'),
  method('openFolder', 'open-folder', {
    params: [arg('name', v.string()), arg('botId', v.nullOr(v.string({ pattern: 'BOT_ID' })), { default: null })],
    invalid: 'Invalid folder.',
  }),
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
  // "Orion closed unexpectedly": the notice ({ at, pack, restored } or null) and closing it.
  // Takes no arguments.
  uncleanExit('notice', 'unclean-exit', {
    returns: '`{ at, pack, restored }` or `null`',
    notes: '`at`: when the last run was last known to be alive (ISO time); `pack`: the name of the incident pack (or of the newest pack when it could not be saved), for `debugPack(pack, \'contents\')`, or `null`; `restored`: chats were open and opened again.',
  }),
  uncleanExit('dismiss', 'unclean-exit-dismiss', {
    returns: '`true`',
    notes: 'Closes the notice for the rest of this run.',
  }),
  // Settings, Data and transfer. Only main can choose or confirm a folder.
  method('dataExport', 'data-export', {
    params: [arg('includeKeys', v.boolean())],
    invalid: 'Invalid export.',
  }),
  method('dataImportPreview', 'data-import-preview', {
    returns: 'export summary, conflicts, a review id and a terminal command, or null on cancellation',
  }),
  method('dataImport', 'data-import', {
    params: [arg('id', v.string({ min: 36, max: 36 }))],
    invalid: 'Invalid import review.',
    returns: 'whether restart was requested',
    notes: 'Requires a current review and native confirmation. Rechecks other processes and the reviewed files before completing the import.',
  }),
  // The feature tour: which release's tour was seen; markSeen() records the installed release (main
  // picks the version, the renderer cannot).
  tour('status', 'tour-status', {
    returns: '`{ version, seenVersion, notes }`',
    notes: 'The installed release, the release whose tour or What\'s new was last finished or dismissed (`null` if none), from `{dataDir}/desktop-tour.json`, and the installed release\'s notes (`""` if none).',
  }),
  tour('markSeen', 'tour-seen', {
    returns: '`{ version, seenVersion }`',
    notes: 'Records the installed release as seen. Takes no arguments: the main process picks the version.',
  }),
];
