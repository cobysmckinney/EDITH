// The words of the "Wingman closed unexpectedly" notice (#774;
// window.wingman.uncleanExit, src/desktop/unclean-exit.js).
import { formatDate } from './date-format.js';

const sameDay = (a, b) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();

// "Wingman closed unexpectedly at 14:02." Another day than today names the
// day too. notice.at: when the last run was last known to be alive.
export function uncleanExitHeadline(notice, now = new Date()) {
  const at = new Date(notice?.at ?? NaN);
  if (!Number.isFinite(at.getTime())) return 'Wingman closed unexpectedly.';
  const time = formatDate(at, { hour: 'numeric', minute: '2-digit' });
  if (sameDay(at, now)) return `Wingman closed unexpectedly at ${time}.`;
  return `Wingman closed unexpectedly on ${formatDate(at, { day: 'numeric', month: 'short' })} at ${time}.`;
}

// What follows the headline: only what is true of this launch.
export function uncleanExitDetail(notice) {
  return notice?.restored ? 'Your chats were restored.' : '';
}
