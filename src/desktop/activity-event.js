// The `activity` event (a line of the Activity log), shared by the main
// process, which sends it, and the renderer, which reads it. Pure: no Node or
// DOM APIs.

// How much a line matters: `detail` is folded away (startup paths, tool
// calls, raw usage), `warning` and `error` are counted as problems, anything
// else is `info`.
export const ACTIVITY_LEVELS = Object.freeze(['detail', 'info', 'warning', 'error']);

export const activityLevel = level => (ACTIVITY_LEVELS.includes(level) ? level : 'info');

// The event's payload: the text, its level and when it happened (the time a
// replayed event arrives says nothing about that).
export function activityFields(text, level, at = Date.now()) {
  return { text: String(text), level: activityLevel(level), at };
}
