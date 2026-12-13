// What Settings, Updates says about the update service's view
// (src/desktop/updates.js): one state, its headline and the next step.
// Plain functions so they can be tested without a window.
import { byteLabel } from './text-format.js';
import { displayVersion } from '../../update/version-scheme.js';

const PHASES = {
  downloading: 'Downloading changed files',
  'downloading dependencies': 'Downloading dependencies',
  'unpacking dependencies': 'Unpacking dependencies',
  'installing dependencies': 'Installing dependencies with npm',
  'downloading runtime': 'Downloading the desktop runtime',
  unpacking: 'Unpacking',
  installing: 'Installing as an administrator',
  // The Wingman Update task's run (src/update/system-task.js).
  updating: 'Installing',
  'turning-on': 'Turning on automatic updates',
};

// Waiting for Windows to ask (UAC) before the elevated update starts.
const APPROVE_PROMPT = 'Approve the Windows administrator prompt.';
const TASK_DETAIL = 'Windows installs it with the Wingman Update task, with no administrator prompt. You can keep working; it will be ready after a restart.';

// Turning on the update task, not installing a release.
const turningOn = view => view.phase === 'installing' && view.progress?.phase === 'turning-on';

// 0-100, or null while the size is not known. An update run as an
// administrator reports its step and percent only ({ step, percent }).
export function progressPercent(progress) {
  if (Number.isInteger(progress?.percent)) return Math.max(0, Math.min(100, progress.percent));
  if (!progress?.total) return null;
  return Math.max(0, Math.min(100, Math.floor((progress.received / progress.total) * 100)));
}

export function progressText(progress) {
  const label = PHASES[progress?.phase] ?? 'Preparing';
  const step = progress?.step ? `: ${progress.step}` : '';
  const percent = progressPercent(progress);
  if (percent === null) return `${label}${step}…`;
  return progress.total ? `${label}… ${percent}% of ${byteLabel(progress.total)}` : `${label}${step}… ${percent}%`;
}

// "Wingman 27.1", "Wingman 27.2 beta (Apr 15)" (src/update/version-scheme.js).
export const releaseName = release => `Wingman ${displayVersion(release.version, release)}`;
const version = releaseName;

// Everything about the running release on one line, as Settings, Updates
// shows under its name: "27.1.2 · stable · ebf3893fa462".
export function releaseDetails(release, channel = null) {
  return [release?.version, release?.channel ?? channel, release?.commit ? release.commit.slice(0, 12) : null].filter(Boolean).join(' · ');
}

// The release notes worth showing: the newest release's, while it is the
// one on its way or the one ready to start.
function notesFor(view, state) {
  const { latest, ready } = view;
  if (!latest?.notes) return null;
  const relevant = state === 'ready' ? latest.commit === ready.commit : ['downloading', 'installing', 'updating', 'available', 'needs-admin', 'blocked', 'held'].includes(state);
  return relevant ? { version: displayVersion(latest.version), text: latest.notes } : null;
}

// The boot guard started this release because the active one did not
// start (view.fallback; src/update/boot-guard.js).
export function fallbackHeadline(view) {
  const from = view.fallback.from.version && displayVersion(view.fallback.from.version);
  return `Wingman${from ? ` ${from}` : ''} did not start, so you are on ${version(view.current)}`;
}

function describe(view) {
  const { phase, latest, ready, blocker, available, current } = view;
  if (phase === 'checking') return { state: 'checking', tone: 'working', icon: 'reload', title: 'Checking for updates…', detail: '' };
  if (phase === 'downloading') return { state: 'downloading', tone: 'working', icon: 'download',
    title: latest ? `Downloading ${version(latest)}` : 'Downloading an update', detail: 'You can keep working; it will be ready after a restart.' };
  if (turningOn(view)) return { state: 'turning-on', tone: 'working', icon: 'shield', title: 'Turning on automatic updates', detail: APPROVE_PROMPT };
  if (phase === 'installing') return { state: 'installing', tone: 'working', icon: 'shield',
    title: latest ? `Installing ${version(latest)}` : 'Installing an update',
    detail: `${APPROVE_PROMPT} You can keep working; it will be ready after a restart.` };
  if (phase === 'updating') return { state: 'updating', tone: 'working', icon: 'download',
    title: latest ? `Updating to ${version(latest)}` : 'Updating', detail: TASK_DETAIL };
  if (view.fallback) return { state: 'fallback', tone: 'attention', icon: 'reload', title: fallbackHeadline(view),
    detail: 'It starts again when a newer release is installed, or when you try it again now.' };
  if (ready) return { state: 'ready', tone: 'success', icon: 'download', title: `${version(ready)} is ready`,
    detail: phase === 'error' && view.error ? `Restart to start using it. The last check did not finish: ${view.error}` : 'Restart to start using it.' };
  if (phase === 'error') return { state: 'error', tone: 'danger', icon: 'reload', title: 'The update did not finish', detail: view.error };
  if (available && latest && blocker) return { state: 'blocked', tone: 'attention', icon: 'shield', title: `${version(latest)} is available`, detail: blocker };
  if (available && latest && view.needsAdmin) return { state: 'needs-admin', tone: 'attention', icon: 'shield', title: `${version(latest)} is available`,
    detail: 'Wingman is installed under Program Files, so installing it needs an administrator. Windows asks first.' +
      (view.automatic === 'missing' ? ' With automatic updates on, Windows installs updates without asking.' : '') };
  if (available && latest) return { state: 'available', tone: 'attention', icon: 'download', title: `${version(latest)} is available`,
    detail: 'It downloads in the background.' };
  // A newer release that needs a newer Node.js than Wingman starts on (#833).
  if (view.held && latest) return { state: 'held', tone: 'attention', icon: 'shield', title: `${version(latest)} is available`, detail: view.held };
  // macOS and Linux on a Node.js the next release will not start on.
  const notice = view.nodeNotice ? ` ${view.nodeNotice}` : '';
  if (latest) return { state: 'current', tone: 'success', icon: 'check', title: 'Wingman is up to date',
    detail: `${version(current)} is the newest ${view.channel === 'beta' ? 'beta' : 'stable'} release.${notice}` };
  return { state: 'unchecked', tone: 'neutral', icon: 'clock', title: version(current),
    detail: blocker || `Wingman checks for updates shortly after it starts.${notice}` };
}

export function updateStatus(view) {
  const status = describe(view);
  return { ...status, notes: notesFor(view, status.state) };
}

// Settings, Updates' "Automatic updates" group (the Wingman Update task,
// where Wingman is installed under Program Files), or null elsewhere.
//   on       Windows installs updates by itself
//   off      an administrator turned the task off
//   missing  offer "Turn on automatic updates" (Windows asks once)
export function automaticUpdates(view) {
  if (!view?.automatic || view.blocker) return null;
  if (view.automatic === 'on') return { state: 'on', detail: 'Windows installs new releases with the Wingman Update task, with no administrator prompt.' };
  if (view.automatic === 'off') return { state: 'off', detail: 'An administrator turned off the Wingman Update task, so each update needs an administrator.' };
  return { state: 'missing', detail: 'Wingman is installed under Program Files, so each update needs an administrator. Turn on automatic updates once, as an administrator, and Windows installs them without asking.' };
}

const NEEDS_ADMIN_DETAIL = 'An administrator needs to install it.';
const KEEP_GOING = 'Working chats keep going.';
const DAY_MS = 24 * 60 * 60 * 1000;
// The update line (#736, board M7): × hides it for SNOOZE_MS; a release
// ready for INSIST_AFTER_MS turns amber, and after FIRM_AFTER_MS it has no ×.
export const SNOOZE_MS = 3 * DAY_MS;
export const INSIST_AFTER_MS = 2 * DAY_MS;
export const FIRM_AFTER_MS = 7 * DAY_MS;

// How insistent a release ready since `since` (ISO) is at `now`: 0 quiet,
// 1 amber, 2 amber without ×.
export function readyLevel(since, now = Date.now()) {
  const at = Date.parse(since ?? '');
  if (!Number.isFinite(at)) return 0;
  const age = now - at;
  return age >= FIRM_AFTER_MS ? 2 : age >= INSIST_AFTER_MS ? 1 : 0;
}

function readyDetail(level, since, now) {
  if (level === 0) return KEEP_GOING;
  const days = Math.floor((now - Date.parse(since)) / DAY_MS);
  return `Ready for ${days} days. ${KEEP_GOING}`;
}

// The update line at the foot of the sidebar (UpdateLine.jsx, #736, board
// M7). It replaces the bar above the conversation. One of, or null for none:
//   ready        a downloaded release, ready to start (Restart); level 1
//                after two days (amber), 2 after seven (no ×)
//   needs-admin  a newer release that an administrator needs to install
//                (Install…; the Settings button in the sidebar has a dot)
//   installing   that install, or the update task's, under way: "Updating… 40%"
// key: what × snoozes: that state of that release, so dismissing "needs an
// administrator" still shows "ready" later. snooze: { key, until } (the
// line's stored snooze, updateSnooze); a snoozed line is null until then,
// except a release ready for seven days, which no longer waits.
// With a window open Wingman restarts only on a click (decision D4); with
// none, the tray host restarts into a ready release by itself (#776).
export function updateLine(view, { now = Date.now(), snooze = null } = {}) {
  const line = lineFor(view, now);
  if (!line || !line.dismissible) return line;
  const snoozed = snooze?.key === line.key && Number.isFinite(snooze.until) && now < snooze.until;
  return snoozed ? null : line;
}

function lineFor(view, now) {
  if (!view) return null;
  const { phase, latest, ready } = view;
  if ((phase === 'installing' && !turningOn(view)) || phase === 'updating') {
    const percent = progressPercent(view.progress);
    const step = view.progress?.step;
    const waiting = phase === 'updating' ? (view.progress?.phase === 'downloading' ? progressText(view.progress) : 'Starting the Wingman Update task…') : APPROVE_PROMPT;
    return { state: 'installing', key: `installing:${latest?.commit ?? ''}`, percent, level: 0, dismissible: false,
      title: latest ? `Updating to ${version(latest)}…` : 'Updating…',
      detail: step ? `${step}${percent === null ? '' : ` · ${percent}%`}` : waiting };
  }
  if (ready) {
    const level = readyLevel(ready.since, now);
    return { state: 'ready', key: ready.commit, level, dismissible: level < 2,
      title: `${version(ready)} is ready`, detail: readyDetail(level, ready.since, now) };
  }
  if (view.available && latest && view.needsAdmin && !view.blocker) {
    return { state: 'needs-admin', key: `needs-admin:${latest.commit}`, level: 0, dismissible: true,
      title: `${version(latest)} is available`,
      detail: phase === 'error' && view.error ? `${NEEDS_ADMIN_DETAIL} ${view.error}` : NEEDS_ADMIN_DETAIL };
  }
  return null;
}

// The snooze × sets for a line: hidden for SNOOZE_MS from now.
export const snoozeFor = (line, now = Date.now()) => ({ key: line.key, until: now + SNOOZE_MS });

// A stored snooze ({ key, until }) read back, or null when it is not one.
export function readSnooze(text) {
  try {
    const value = JSON.parse(text ?? 'null');
    return typeof value?.key === 'string' && Number.isFinite(value.until) ? { key: value.key.slice(0, 120), until: value.until } : null;
  } catch { return null; }
}

// Whether the sidebar's Settings button shows a dot: an update is waiting
// for an administrator (Settings, Updates installs it too), snoozed or not.
export function settingsDot(view) {
  return lineFor(view, Date.now())?.state === 'needs-admin';
}

// Why the sidebar marks Settings, or '': a problem in the settings file
// (#756), or an update that waits for an administrator.
export function settingsMark(configWarnings, view) {
  if (Array.isArray(configWarnings) && configWarnings.length) return 'your settings file has a problem';
  return settingsDot(view) ? 'an update needs an administrator' : '';
}
