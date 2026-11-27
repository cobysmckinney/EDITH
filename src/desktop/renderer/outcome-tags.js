// The tag class each tone is shown with, the same on every page. Tones are
// those of src/outcomes.js: good, warn, bad or stopped.
import { outcomeTone } from '../../outcomes.js';

const TONE_TAG = Object.freeze({ good: 'tag tag-sage', warn: 'tag tag-brass', bad: 'tag tag-rose', stopped: 'tag' });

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
