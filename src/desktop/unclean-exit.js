// "Orion closed unexpectedly" (#774). The boot guard's launch record
// (src/update/boot-guard.js) tells the next launch that the run before it
// ended without a clean quit: killed, crashed hard, or the computer lost
// power. The desktop then reports it once, as a previous_run_unclean event
// and incident pack, and shows one quiet notice with Details, which opens
// that pack. Nothing is sent anywhere and there is no report action.
//
// The pack holds the run's times, version and run id and the names of its
// last events (src/debug.js previousRunFacts), never their content.
import { basename } from 'node:path';
import { listDebugPacks } from '../debug.js';
import { recordDiagnostic } from '../diagnostics.js';
import { readRecentEvents } from '../event-log.js';
import { reportIncident } from '../incidents.js';

export const LAST_EVENTS = 10;

// The names of the last events the run with this id recorded, oldest first.
export function lastEventNames(run, events) {
  if (!run || !Array.isArray(events)) return [];
  return events.filter(event => event?.run === run && typeof event.event === 'string').slice(-LAST_EVENTS).map(event => event.event);
}

// How long the run was up, in milliseconds, by its launch record.
export function uptimeMs(previous) {
  const started = Date.parse(previous.started), seen = Date.parse(previous.seenAt ?? previous.started);
  return Number.isFinite(started) && Number.isFinite(seen) ? Math.max(0, seen - started) : 0;
}

// Reports `previous` (what takeUncleanExit returned) and returns the notice
// for the window: { at, pack, restored }. at: when the run was last known
// to be alive (ISO); pack: the incident pack's name, or the newest pack's
// when this one was not saved, or null; restored: chats were open, and
// they open again now.
export function reportUncleanExit(previous, { restored = false, events = () => readRecentEvents(LAST_EVENTS, { run: previous.run }), record = recordDiagnostic,
  report = reportIncident, packs = listDebugPacks } = {}) {
  let names = [];
  try { names = lastEventNames(previous.run, events()); } catch { /* none to name */ }
  record('previous_run_unclean', { phase: 'desktop', duration_ms: uptimeMs(previous), outcome: previous.healthy ? 'started' : 'starting', count: names.length });
  const path = report('previous_run_unclean', { phase: 'desktop', previousRun: { ...previous, lastEvents: names } });
  let pack = path ? basename(path) : null;
  try { pack ??= packs()[0]?.name ?? null; } catch { /* no pack to open */ }
  return { at: previous.seenAt ?? previous.started, pack, restored: restored === true };
}
