// How the renderer shows an outcome's tone, the same on every page and in
// the chat. Words and tones come from src/outcomes.js (good, warn, bad or
// stopped), as the terminal and run reports use them; only their classes
// live here.
import { outcomeTone } from '../../outcomes.js';

const TONE_TAG = Object.freeze({ good: 'tag tag-sage', warn: 'tag tag-brass', bad: 'tag tag-rose', stopped: 'tag' });
// The chat's reply badge and turn style (outcome-* and turn-* classes).
const TONE_BADGE = Object.freeze({ good: 'done', warn: 'warning', bad: 'error', stopped: 'stopped' });

// A reply's outcome as the chat styles it: done, warning, error or stopped.
export function outcomeBadgeTone(outcome) {
  return TONE_BADGE[outcomeTone(outcome)];
}

export function toneTagClass(tone) {
  return TONE_TAG[tone] ?? 'tag';
}

// A run's outcome ("Finished", "Failed", ...).
export function outcomeTagClass(outcome) {
  return toneTagClass(outcomeTone(outcome));
}

// A run in progress, and a paused task or bot.
export const RUNNING_TAG = toneTagClass('warn');
export const PAUSED_TAG = toneTagClass('stopped');
