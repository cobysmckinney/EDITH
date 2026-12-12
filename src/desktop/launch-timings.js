// How long the desktop app takes to start, in the event log (~/.edith/logs):
// one desktop_launch event per phase, with the milliseconds since the
// launcher started (WINGMAN_LAUNCHED_AT, set by src/desktop/launch.js) or,
// without it, since this process started. Content-free: a phase name and a
// number. Each phase is recorded once per process.
import { recordDiagnostic } from '../diagnostics.js';

export const LAUNCHED_AT_ENV = 'WINGMAN_LAUNCHED_AT';
// The name a release before 27.1 sets, read too.
const LEGACY_LAUNCHED_AT_ENV = 'EDITH_LAUNCHED_AT';
// A launcher time older than this is not this launch's (an inherited value).
const MAX_LAUNCH_MS = 10 * 60_000;

export function launchOrigin(env = process.env, now = Date.now(), processStart = performance.timeOrigin) {
  const launched = Number(env[LAUNCHED_AT_ENV] ?? env[LEGACY_LAUNCHED_AT_ENV]);
  return Number.isFinite(launched) && launched <= now && now - launched <= MAX_LAUNCH_MS ? launched : processStart;
}

// The origin is read once; the variable is removed so a window this process
// starts later (startNewWindow) does not count from this launch.
export function createLaunchTimings({ env = process.env, now = Date.now, record = recordDiagnostic } = {}) {
  const origin = launchOrigin(env, now());
  delete env[LAUNCHED_AT_ENV];
  delete env[LEGACY_LAUNCHED_AT_ENV];
  const recorded = new Set();
  return function markLaunch(phase) {
    if (recorded.has(phase)) return;
    recorded.add(phase);
    record('desktop_launch', { phase, duration_ms: Math.max(0, Math.round(now() - origin)) });
  };
}
