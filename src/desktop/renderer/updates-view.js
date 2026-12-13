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

// The bar above the conversation (UpdateBars.jsx UpdateBar), until the sidebar's
// update line replaces it (#736). One of, or null for no bar:
//   ready        a downloaded release, ready to start (Restart to update)
//   needs-admin  a newer release that an administrator needs to install
//                (Install…; the Settings button in the sidebar has a dot)
//   installing   that install, or the update task's, under way: "Updating… 40%"
// key: what dismissing the bar hides it for: that state of that release
// (dismissing "needs an administrator" still shows "ready" later).
export function updateBar(view) {
  if (!view) return null;
  const { phase, latest, ready } = view;
  if ((phase === 'installing' && !turningOn(view)) || phase === 'updating') {
    const percent = progressPercent(view.progress);
    const step = view.progress?.step;
    const waiting = phase === 'updating' ? (view.progress?.phase === 'downloading' ? progressText(view.progress) : 'Starting the Wingman Update task…') : APPROVE_PROMPT;
    return { state: 'installing', key: `installing:${latest?.commit ?? ''}`, percent,
      title: latest ? `Updating to ${version(latest)}…` : 'Updating…',
      detail: step ? `${step}${percent === null ? '' : ` · ${percent}%`}` : waiting };
  }
  if (ready) return { state: 'ready', key: ready.commit, title: `${version(ready)} is ready.`,
    detail: 'Restart to use it; running tasks keep going and open here when they finish.' };
  if (view.available && latest && view.needsAdmin && !view.blocker) {
    return { state: 'needs-admin', key: `needs-admin:${latest.commit}`, title: `${version(latest)} is available.`,
      detail: phase === 'error' && view.error ? `${NEEDS_ADMIN_DETAIL} ${view.error}` : NEEDS_ADMIN_DETAIL };
  }
  return null;
}

// Whether the sidebar's Settings button shows a dot: an update is waiting
// for an administrator (Settings, Updates installs it too).
export function settingsDot(view) {
  return updateBar(view)?.state === 'needs-admin';
}
